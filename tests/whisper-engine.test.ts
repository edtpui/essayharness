import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { POST } from "@/app/api/stt/whisper/route";
import { modelDownloaded, modelPath, startModelDownload, stopWhisperServer, transcribePcm, unsupportedProcessor, whisperConfig, whisperStatus } from "@/server/whisper";
import { useTempDataDir } from "./helpers/temp-data";

/* The local engine's life cycle, with a small Node script in place of
 * whisper-server and a few bytes in place of the model. */

const MODEL = Buffer.from("a tiny stand-in for the speech model");
let served = MODEL;
let downloads = 0;
const host = http.createServer((_req, res) => {
	downloads++;
	res.end(served);
});
await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));

let data = await useTempDataDir();
process.env.SE_WHISPER_BIN = process.execPath;
Object.assign(whisperConfig, {
	modelUrl: `http://127.0.0.1:${(host.address() as AddressInfo).port}/model`,
	modelSha256: createHash("sha256").update(MODEL).digest("hex"),
	modelBytes: MODEL.length,
	leadingArgs: [path.resolve("tests/helpers/fake-whisper.mjs")],
});

const setMode = (mode: string) => fs.writeFile(path.join(data.dir, "mode"), mode);
const lines = async (name: string) => (await fs.readFile(path.join(data.dir, name), "utf8").catch(() => "")).split("\n").filter(Boolean);
const putModel = async (bytes: Buffer) => {
	await fs.mkdir(path.dirname(modelPath()), { recursive: true });
	await fs.writeFile(modelPath(), bytes);
};
const speak = (language = "en") => transcribePcm(Buffer.alloc(320), 16000, language);

beforeEach(async () => {
	await data.cleanup();
	data = await useTempDataDir();
	process.env.FAKE_WHISPER_DIR = data.dir;
	Object.assign(whisperConfig, { startTimeoutMs: 20_000, inferenceTimeoutMs: 20_000 });
	served = MODEL;
	downloads = 0;
	await setMode("ok");
	await putModel(MODEL);
});
afterEach(() => stopWhisperServer());
after(async () => {
	host.close();
	await data.cleanup();
});

test("the engine is always told the language, in its own codes", async () => {
	for (const code of ["en-US", "fr-CA", "zh-TW", "multi", "auto", "es"]) assert.equal(await speak(code), "Hello there.");
	assert.deepEqual(await lines("languages"), ["en", "fr", "zh", "auto", "auto", "es"]);
	assert.equal((await lines("starts")).length, 1, "one engine serves every phrase");
});

test("a phrase sent while the engine is loading waits for it", async () => {
	assert.deepEqual(await Promise.all([speak(), speak()]), ["Hello there.", "Hello there."]);
	assert.equal((await lines("starts")).length, 1);
});

test("a truncated model counts as missing and can be downloaded again", async () => {
	await putModel(MODEL.subarray(0, 5));
	assert.equal(modelDownloaded(), false);
	await assert.rejects(speak(), /Download the local dictation model/);
	await startModelDownload();
	assert.equal(modelDownloaded(), true);
	assert.equal(await speak(), "Hello there.");
});

test("a corrupted model is set aside when the engine cannot load it", async () => {
	const bad = Buffer.from(MODEL);
	bad[3] = 0;
	await putModel(bad);
	await setMode("die");
	assert.equal(modelDownloaded(), true, "the size alone looks right");
	await assert.rejects(speak(), /was damaged/);
	assert.equal(whisperStatus().modelDownloaded, false);
	assert.ok(existsSync(`${modelPath()}.damaged`));
	await setMode("ok");
	await startModelDownload();
	assert.equal(await speak(), "Hello there.");
	assert.equal(existsSync(`${modelPath()}.damaged`), false, "the bad copy goes once a good one is in place");
});

test("a good model stays put when the engine fails for another reason", async () => {
	await setMode("die");
	await assert.rejects(speak(), /stopped while starting/);
	assert.equal(modelDownloaded(), true);
});

test("an engine that hangs is replaced on the next try", async () => {
	await setMode("hang-inference");
	whisperConfig.inferenceTimeoutMs = 1500;
	await assert.rejects(speak(), /did not answer/);
	await setMode("ok");
	whisperConfig.inferenceTimeoutMs = 20_000;
	assert.equal(await speak(), "Hello there.");

	stopWhisperServer();
	await setMode("hang-start");
	whisperConfig.startTimeoutMs = 1500;
	await assert.rejects(speak(), /did not start/);
	await setMode("ok");
	whisperConfig.startTimeoutMs = 20_000;
	assert.equal(await speak(), "Hello there.");
	const pids = (await lines("starts")).map(Number);
	assert.equal(pids.length, 4);
	await new Promise((r) => setTimeout(r, 300));
	for (const pid of pids.slice(0, 3)) assert.throws(() => process.kill(pid, 0), "the old engine is gone");
});

test("the model can be replaced on request, and a bad download changes nothing", async () => {
	const post = (body?: string) => POST(new Request("http://localhost/api/stt/whisper", { method: "POST", body }), {});
	const settle = async () => {
		while (whisperStatus().download?.active) await new Promise((r) => setTimeout(r, 20));
	};
	assert.equal((await post()).status, 200);
	await settle();
	assert.equal(downloads, 0, "a model that is there is not fetched again unasked");

	served = Buffer.from("not the model");
	assert.equal((await post(JSON.stringify({ again: true }))).status, 200);
	await settle();
	assert.equal(downloads, 1);
	assert.match(whisperStatus().download?.error ?? "", /integrity check/);
	assert.deepEqual(await fs.readFile(modelPath()), MODEL);

	served = MODEL;
	await post(JSON.stringify({ again: true }));
	await settle();
	assert.equal(downloads, 2);
	assert.equal(whisperStatus().download, null);
});

test("a processor without the needed instructions is recognised", () => {
	assert.equal(unsupportedProcessor(null, "SIGILL"), true);
	assert.equal(unsupportedProcessor(3221225501, null), true);
	assert.equal(unsupportedProcessor(1, null), false);
	assert.equal(unsupportedProcessor(null, "SIGTERM"), false);
});
