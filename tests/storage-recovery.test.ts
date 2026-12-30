import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { GET as exportBank } from "@/app/api/bank/export/route";
import { GET as listExperiences } from "@/app/api/experiences/route";
import { GET as getProfile } from "@/app/api/profile/route";
import { GET, PUT } from "@/app/api/settings/route";
import type { SettingsView } from "@/lib/types";
import { createExperience } from "@/server/bank";
import { getCredential, getSettings, saveSettings, setCredential } from "@/server/db";
import { newId } from "@/server/store";
import { useTempDataDir } from "./helpers/temp-data";

let data = await useTempDataDir();
beforeEach(async (t) => {
	(t as unknown as { mock: { method: typeof import("node:test").mock.method } }).mock.method(console, "error", () => undefined);
	await data.cleanup();
	data = await useTempDataDir();
});
after(() => data.cleanup());

const request = (method = "GET", body?: unknown) => new Request("http://localhost/api", { method, body: body === undefined ? undefined : JSON.stringify(body) });
const view = async () => {
	const res = await GET(request(), {});
	assert.equal(res.status, 200);
	return (await res.json()) as SettingsView;
};
const write = (name: string, text: string) => fs.writeFile(path.join(data.dir, name), text);
const aside = async (name: string) => (await fs.readdir(data.dir)).filter((n) => n.startsWith(`${name}.json.corrupt-`));

test("one setting this version does not know resets only that setting", async () => {
	await saveSettings({ customName: "My server", maxQuestions: 3 });
	const file = path.join(data.dir, "settings.json");
	const stored = JSON.parse(await fs.readFile(file, "utf8"));
	const text = JSON.stringify({ ...stored, mainModel: { provider: "from-the-future", model: "x" } });
	await write("settings.json", text);
	const seen = await view();
	assert.equal(seen.settings.customName, "My server");
	assert.equal(seen.settings.maxQuestions, 3);
	assert.equal(seen.settings.mainModel.provider, "anthropic");
	assert.equal(seen.notices.length, 1);
	assert.match(seen.notices[0]!, /main model/);
	assert.equal(await fs.readFile(file, "utf8"), text, "reading changes nothing");

	const saved = await PUT(request("PUT", { ...seen.settings, maxQuestions: 4 }), {});
	assert.equal(saved.status, 200);
	assert.deepEqual((await view()).notices, []);
	assert.equal((await getSettings()).maxQuestions, 4);
});

test("a damaged settings file is kept aside and can be replaced from Settings", async () => {
	await write("settings.json", "{ broken");
	const seen = await view();
	assert.equal(seen.settings.customName, "Local model");
	const kept = await aside("settings");
	assert.equal(kept.length, 1);
	assert.equal(await fs.readFile(path.join(data.dir, kept[0]!), "utf8"), "{ broken");
	assert.ok(seen.notices.some((n) => n.includes(kept[0]!)));
	assert.equal((await PUT(request("PUT", seen.settings), {})).status, 200);
});

test("damaged API keys are never thrown away, even by saving a new one", async () => {
	await write("credentials.json", '{"anthropic": "sk-old-secret-key"');
	await setCredential("openai", "sk-new-secret-key");
	assert.equal(await getCredential("openai"), "sk-new-secret-key");
	const kept = await aside("credentials");
	assert.equal(kept.length, 1);
	assert.match(await fs.readFile(path.join(data.dir, kept[0]!), "utf8"), /sk-old-secret-key/);
	const seen = await view();
	assert.match(seen.notices.join(), /API keys could not be read/);
	assert.doesNotMatch(JSON.stringify(seen), /secret/);
});

test("a damaged profile does not block the page, and reading twice keeps one copy", async () => {
	await write("profile.json", "[]");
	const both = await Promise.all([getProfile(request(), {}), getProfile(request(), {})]);
	assert.deepEqual(both.map((r) => r.status), [200, 200]);
	assert.equal((await aside("profile")).length, 1);
	assert.match((await view()).notices.join(), /About you/);
});

test("lists and the bank export name the records they could not read", async () => {
	const good = await createExperience({ title: "Good", category: "work", timeframe: "", summary: "", role: "", details: "", actions: "", outcomes: "", reflections: "", skills: [], people: [], quotes: [] });
	const bad = newId("exp");
	await write(`experiences/${bad}.json`, "{");
	for (const route of [listExperiences, exportBank]) {
		const body = (await (await route(request(), {})).json()) as { experiences: { id: string }[]; unreadable: string[] };
		assert.deepEqual(body.experiences.map((e) => e.id), [good.id]);
		assert.deepEqual(body.unreadable, [`experiences/${bad}.json`]);
	}
});
