import assert from "node:assert/strict";
import { test } from "node:test";
import { GET } from "@/app/api/health/route";
import { linkAction, waitForFreePort, waitForOwnServer } from "../electron/helpers.mjs";

const HOME = "http://127.0.0.1:3400/";

test("only the app's own pages load in the app window", () => {
	assert.equal(linkAction("http://127.0.0.1:3400/bank", HOME), "app");
	assert.equal(linkAction("blob:http://127.0.0.1:3400/5f1c", HOME), "app");
	assert.equal(linkAction("https://github.com/edtpui/essayharness/releases/tag/v0.6.2", HOME), "browser");
	assert.equal(linkAction("http://127.0.0.1:3401/", HOME), "browser");
	assert.equal(linkAction("http://127.0.0.1.example.com:3400/", HOME), "browser");
	assert.equal(linkAction("file:///C:/Windows/system32/calc.exe", HOME), "block");
	assert.equal(linkAction("javascript:alert(1)", HOME), "block");
	assert.equal(linkAction("not a url", HOME), "block");
});

test("only this app's release installers are downloaded in place", () => {
	const release = "https://github.com/edtpui/essayharness/releases/download/v0.6.2/";
	assert.equal(linkAction(`${release}EssayHarness.Setup.0.6.2.exe`, HOME), "download");
	assert.equal(linkAction(`${release}EssayHarness-0.6.2-arm64.dmg`, HOME), "download");
	assert.equal(linkAction("https://example.com/EssayHarness.Setup.0.6.2.exe", HOME), "browser");
	assert.equal(linkAction("https://github.com/someone/else/releases/download/v1/setup.exe", HOME), "browser");
});

const wait = (probe: () => Promise<unknown>, exited = () => false, timeoutMs = 1000) =>
	waitForOwnServer({ token: "mine", port: 3400, probe, exited, timeoutMs, intervalMs: 5 });

test("the window waits for the server this launch started", async () => {
	let calls = 0;
	await wait(async () => {
		if (++calls < 3) throw new Error("connection refused");
		return "mine";
	});
	assert.equal(calls, 3);
});

test("another server on the port is reported, never shown", async () => {
	let calls = 0;
	await assert.rejects(wait(async () => "someone else's", () => ++calls > 2), /Port 3400 .* already in use/);
	await assert.rejects(wait(async () => null, () => false, 30), /already in use/);
	const refused = async () => {
		throw new Error("connection refused");
	};
	await assert.rejects(wait(refused, () => true), /stopped while starting/);
	await assert.rejects(wait(refused, () => false, 30), /did not start within/);
});

test("a port that frees up in time is used", async () => {
	let calls = 0;
	assert.equal(await waitForFreePort(async () => ++calls === 3, { attempts: 4, intervalMs: 1 }), true);
	assert.equal(await waitForFreePort(async () => false, { attempts: 2, intervalMs: 1 }), false);
});

test("the server says which launch it belongs to", async () => {
	process.env.SE_INSTANCE_TOKEN = "abc";
	assert.deepEqual(await GET().json(), { app: "essayharness", instance: "abc" });
	delete process.env.SE_INSTANCE_TOKEN;
	assert.equal(((await GET().json()) as { instance: unknown }).instance, null);
});
