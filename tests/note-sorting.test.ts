import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { GET as listEntries } from "@/app/api/entries/route";
import { DELETE as deleteRoute, PATCH } from "@/app/api/entries/[id]/route";
import { POST as extractRoute } from "@/app/api/entries/[id]/extract/route";
import { POST as stopRoute } from "@/app/api/entries/[id]/stop/route";
import { POST as sortPending } from "@/app/api/entries/sort-pending/route";
import { PUT as putExperience } from "@/app/api/experiences/[id]/route";
import type { EntryView, Experience } from "@/lib/types";
import { appendField, createEntry, createExperience, extractEntry, mergeOperation, planBankImport, queueUnsorted, updateEntry, type ExtractOperation } from "@/server/bank";
import { entries, experiences, saveSettings } from "@/server/db";
import { jobState } from "@/server/jobs";
import { emptyReview, processUpload, reviewEntry } from "@/server/uploads";
import { chatCompletion, startFakeLlm, userText, type FakeServer, type Reply } from "./helpers/fake-llm";
import { useTempDataDir } from "./helpers/temp-data";

let server: FakeServer;
let data = await useTempDataDir();

const op = (overrides: Partial<ExtractOperation> = {}): ExtractOperation => ({
	action: "create",
	experienceId: "",
	title: "Ran a fundraiser",
	category: "service",
	timeframe: "",
	summary: "",
	role: "",
	details: "",
	actions: "",
	outcomes: "",
	reflections: "",
	skills: [],
	people: [],
	quotes: [],
	...overrides,
});
const answer = (...operations: ExtractOperation[]): Reply => ({ json: chatCompletion(JSON.stringify({ operations })) });
const input = (overrides: Partial<Experience> = {}) => {
	const { title, category, timeframe, summary, role, details, actions, outcomes, reflections, skills, people, quotes } = { ...op(), ...overrides };
	return { title, category, timeframe, summary, role, details, actions, outcomes, reflections, skills, people, quotes };
};

before(async () => {
	server = await startFakeLlm(() => answer());
});
beforeEach(async (t) => {
	(t as unknown as { mock: { method: typeof import("node:test").mock.method } }).mock.method(console, "error", () => undefined);
	await data.cleanup();
	data = await useTempDataDir();
	await saveSettings({ mainModel: { provider: "custom", model: "fake-model" }, customBaseUrl: `${server.url}/v1` });
	server.calls.length = 0;
	server.respond(() => answer());
});
after(async () => {
	delete process.env.SE_JOB_TIMEOUT_MS;
	await server.close();
	await data.cleanup();
});

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (method: string, body?: unknown) => new Request("http://localhost/api", { method, body: body === undefined ? undefined : JSON.stringify(body) });
const list = async () => ((await (await listEntries(request("GET"), {})).json()) as { entries: EntryView[] }).entries;
const seen = async (id: string) => (await list()).find((e) => e.id === id)!;
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
	for (let i = 0; i < 300; i++) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.fail("timed out waiting");
}
const note = (text: string) => createEntry({ text, source: "typed" });

test("a save based on an older version is refused, with the current one", async () => {
	const exp = await createExperience(input({ details: "old" }));
	const entry = await note("More about the fundraiser.");
	server.respond(() => answer(op({ action: "update", experienceId: exp.id, details: "NEW" })));
	await extractEntry(entry.id);

	const stale = await putExperience(request("PUT", { ...input({ details: "old, edited" }), baseUpdatedAt: exp.updatedAt }), ctx(exp.id));
	assert.equal(stale.status, 409);
	const body = (await stale.json()) as { kind: string; current: Experience };
	assert.equal(body.kind, "stale");
	assert.equal(body.current.details, "old\n\nNEW");
	assert.equal((await experiences.get(exp.id))!.details, "old\n\nNEW");

	const saved = await putExperience(request("PUT", { ...input({ details: "merged" }), baseUpdatedAt: body.current.updatedAt }), ctx(exp.id));
	assert.equal(saved.status, 200);
	const stored = (await experiences.get(exp.id))!;
	assert.equal(stored.details, "merged");
	assert.ok(stored.updatedAt > body.current.updatedAt);
	assert.ok(!("baseUpdatedAt" in ((await saved.json()) as { experience: object }).experience));
	assert.equal((await putExperience(request("PUT", input()), ctx(exp.id))).status, 200, "the base is optional");
});

test("merging never shrinks what a person wrote", async () => {
	const many = (n: number, word: string) => Array.from({ length: n }, (_, i) => `${word} ${i}`);
	const long = "I led the drive. ".repeat(30).trim();
	const exp = await createExperience(input({ summary: long, people: many(45, "person"), skills: many(50, "skill"), quotes: many(28, "quote") }));
	const merged = mergeOperation(
		exp,
		op({ summary: "short", people: many(9, "new person"), skills: ["one more"], quotes: many(5, "new quote") }),
		"ent_aaaaaaaaaaaa",
		"2027-01-01T00:00:00.000Z",
	);
	assert.equal(merged.summary, long);
	assert.deepEqual(merged.people.slice(0, 45), exp.people);
	assert.equal(merged.people.length, 50);
	assert.deepEqual(merged.skills, exp.skills);
	assert.deepEqual(merged.quotes.slice(0, 28), exp.quotes);
	assert.equal(merged.quotes.length, 30);
});

test("a summary edited while the model was working is kept", async () => {
	const exp = await createExperience(input({ summary: "First." }));
	const entry = await note("More.");
	server.respond(() => ({ ...answer(op({ action: "update", experienceId: exp.id, summary: "Fresh." })), delayMs: 100 }));
	const sorting = extractEntry(entry.id);
	await until(() => server.calls.length === 1);
	await putExperience(request("PUT", input({ summary: "Edited by hand." })), ctx(exp.id));
	await sorting;
	assert.equal((await experiences.get(exp.id))!.summary, "Edited by hand.");
});

async function sortedFundraiser() {
	const entry = await note("I raised 5000 dollars at the bake sale.");
	server.respond(() => answer(op({ outcomes: "Raised 5000 dollars.", quotes: ["We raised 5000 dollars!"] })));
	const { experiences: made } = await extractEntry(entry.id);
	return { entry, exp: made[0]! };
}
const fix = (id: string) =>
	op({
		action: "update",
		experienceId: id,
		replacements: [
			{ field: "outcomes", outdated: "5000", corrected: "500" },
			{ field: "quotes", outdated: "We raised 5000 dollars!", corrected: "We raised 500 dollars!" },
		],
	});

test("sorting a corrected note replaces the wording that note added", async () => {
	const { entry, exp } = await sortedFundraiser();
	await updateEntry(entry.id, { text: "I raised 500 dollars at the bake sale." });
	server.respond(() => answer(fix(exp.id)));
	await extractEntry(entry.id);
	const material = userText(server.calls.at(-1)!);
	assert.match(material, /<already_sorted[^>]*>[\s\S]*Outcomes: Raised 5000 dollars\.[\s\S]*<\/already_sorted>/);
	let after = (await experiences.get(exp.id))!;
	assert.equal(after.outcomes, "Raised 500 dollars.");
	assert.deepEqual(after.quotes, ["We raised 500 dollars!"]);

	// The corrected wording is still known to be this note's.
	server.respond(() => answer(op({ action: "update", experienceId: exp.id, replacements: [{ field: "outcomes", outdated: "500 dollars", corrected: "550 dollars" }] })));
	await extractEntry(entry.id);
	after = (await experiences.get(exp.id))!;
	assert.equal(after.outcomes, "Raised 550 dollars.");
});

test("a correction leaves other notes' and hand-written wording alone", async () => {
	const { entry, exp } = await sortedFundraiser();
	const second = await note("Later we raised 5000 dollars again, plus 15000 in pledges.");
	server.respond(() => answer(op({ action: "update", experienceId: exp.id, outcomes: "Then 15000 in pledges and 5000 dollars more." })));
	await extractEntry(second.id);
	server.respond(() => answer(fix(exp.id)));
	await extractEntry(entry.id);
	assert.equal(
		(await experiences.get(exp.id))!.outcomes,
		"Raised 5000 dollars.\n\nThen 15000 in pledges and 5000 dollars more.\n\nRaised 500 dollars.",
		"another note says 5000 too, so that stays and the correction is added",
	);

	const mine = await createExperience(input({ outcomes: "Raised 5000 dollars." }));
	const third = await note("I raised 5000 dollars.");
	server.respond(() => answer(op({ action: "update", experienceId: mine.id, outcomes: "Raised 5000 dollars.", details: "At a bake sale." })));
	await extractEntry(third.id);
	server.respond(() => answer(fix(mine.id)));
	await extractEntry(third.id);
	assert.equal((await experiences.get(mine.id))!.outcomes, "Raised 5000 dollars.\n\nRaised 500 dollars.");
});

test("sorting again with nothing new keeps the links to earlier experiences", async () => {
	const { entry, exp } = await sortedFundraiser();
	server.respond(() => answer());
	const { entry: again } = await extractEntry(entry.id);
	assert.deepEqual(again.extraction.experienceIds, [exp.id]);
});

test("sorting is queued and answered at once; waiting notes can be edited or deleted", async () => {
	server.respond((req) => {
		const details = /<note[^>]*>\n([\s\S]*?)\n<\/note>/.exec(userText(req))![1]!;
		return { ...answer(op({ details })), delayMs: details === "first" ? 2000 : 0 };
	});
	const [a, b, c] = [await note("first"), await note("second"), await note("third")];
	for (const e of [a, b, c]) {
		const res = await extractRoute(request("POST"), ctx(e.id));
		assert.equal(res.status, 202);
		assert.equal(((await res.json()) as { entry: EntryView }).entry.id, e.id);
	}
	assert.equal((await extractRoute(request("POST"), ctx(b.id))).status, 202, "asking twice is harmless");
	await until(() => server.calls.length === 1);
	const waiting = await seen(b.id);
	assert.equal(waiting.queued, true);
	assert.equal(waiting.extraction.status, "pending");
	assert.equal((await seen(a.id)).queued, false);
	assert.equal((await seen(a.id)).extraction.status, "running");

	assert.equal((await PATCH(request("PATCH", { text: "changed" }), ctx(a.id))).status, 409, "text of a running note");
	assert.equal((await PATCH(request("PATCH", { writingSample: true }), ctx(a.id))).status, 200);
	assert.equal((await PATCH(request("PATCH", { text: "second, edited" }), ctx(b.id))).status, 200);
	assert.equal((await deleteRoute(request("DELETE"), ctx(c.id))).status, 200);
	await until(async () => (await seen(b.id)).extraction.status === "done");
	assert.equal(await entries.get(c.id), null);
	assert.deepEqual((await experiences.list()).map((e) => e.details).sort(), ["first", "second, edited"]);
	assert.equal(server.calls.length, 2, "the deleted note was never sent");
});

test("Stop frees the queue from a stalled model", async () => {
	server.respond((req) => (userText(req).includes("stalls") ? { ...answer(), delayMs: 3000 } : answer(op())));
	const stalled = await note("this one stalls");
	const next = await note("next");
	await extractRoute(request("POST"), ctx(stalled.id));
	await extractRoute(request("POST"), ctx(next.id));
	await until(() => server.calls.length === 1);
	const res = (await (await stopRoute(request("POST"), ctx(stalled.id))).json()) as { stopped: boolean; entry: EntryView };
	assert.equal(res.stopped, true);
	assert.equal(res.entry.extraction.status, "failed");
	assert.equal(res.entry.extraction.error, "Stopped.");
	await until(async () => (await seen(next.id)).extraction.status === "done");
	assert.equal(((await (await stopRoute(request("POST"), ctx(next.id))).json()) as { stopped: boolean }).stopped, false);
});

test("a sort that takes too long is stopped with a reason", async () => {
	process.env.SE_JOB_TIMEOUT_MS = "60";
	try {
		server.respond(() => ({ ...answer(), delayMs: 2000 }));
		const { entry } = await extractEntry((await note("slow")).id);
		assert.equal(entry.extraction.status, "failed");
		assert.match(entry.extraction.error, /took more than 1 second, so it was stopped/);
	} finally {
		delete process.env.SE_JOB_TIMEOUT_MS;
	}
});

test("work that a restart interrupted can be retried", async () => {
	const upload = await createEntry({ text: "essay", source: "import", review: emptyReview() });
	const typed = await note("typed");
	const view = await seen(upload.id);
	assert.equal(view.extraction.status, "failed");
	assert.equal(view.review!.status, "failed");
	assert.match(view.review!.error, /interrupted/);
	assert.equal((await seen(typed.id)).extraction.status, "pending", "a typed note may simply not have been sorted yet");

	server.respond(() => ({ ...answer(), delayMs: 500 }));
	processUpload(upload.id);
	assert.equal((await seen(upload.id)).review!.status, "pending", "really waiting");
	await until(() => !jobState("extraction", upload.id) && !jobState("review", upload.id));

	const plan = planBankImport(
		{ app: "essayharness", kind: "experience-bank", version: 1, exportedAt: "", profile: null, experiences: [], entries: [upload], unreadable: [] },
		{ entryIds: new Set(), experienceIds: new Set() },
	);
	assert.equal(plan.entriesToAdd[0]!.review!.status, "failed");
});

test("every unsorted note can be queued at once", async () => {
	const done = await note("done");
	await extractEntry(done.id);
	await note("pending");
	server.respond(() => ({ status: 400, json: { error: { message: "no" } } }));
	await extractEntry((await note("failed")).id);
	server.respond(() => answer(op()));
	const res = await sortPending(request("POST"), {});
	assert.equal(res.status, 202);
	assert.deepEqual(await res.json(), { count: 2 });
	await until(async () => (await list()).every((e) => e.extraction.status === "done"));
});

test("a correction that can't replace the old wording is added beside it", async () => {
	// Sorted before contributions were recorded, and changed since.
	const { entry: older, exp: old } = await sortedFundraiser();
	await entries.update(older.id, "Note", (e) => ({ ...e, contributions: [] }));
	await experiences.update(old.id, "Experience", (e) => ({ ...e, updatedAt: "2099-01-01T00:00:00.000Z" }));
	server.respond(() => answer(fix(old.id)));
	await extractEntry(older.id);
	const first = (await experiences.get(old.id))!;
	assert.equal(first.outcomes, "Raised 5000 dollars.\n\nRaised 500 dollars.");
	assert.deepEqual(first.quotes, ["We raised 5000 dollars!", "We raised 500 dollars!"]);
	await extractEntry(older.id);
	assert.equal((await experiences.get(old.id))!.outcomes, first.outcomes, "not added twice");
	server.respond(() => answer(op({ action: "update", experienceId: old.id, replacements: [{ field: "outcomes", outdated: "Raised 500 dollars.", corrected: "Raised 550 dollars." }] })));
	await extractEntry(older.id);
	assert.equal((await experiences.get(old.id))!.outcomes, "Raised 5000 dollars.\n\nRaised 550 dollars.", "the added correction is this note's own");

	const { entry, exp } = await sortedFundraiser();
	await putExperience(request("PUT", input({ role: "Helper", outcomes: "It rained. We raised about 5000 dollars in all." })), ctx(exp.id));
	server.respond(() =>
		answer(
			op({
				action: "update",
				experienceId: exp.id,
				replacements: [
					{ field: "outcomes", outdated: "about 5000 dollars", corrected: "about 500 dollars" },
					{ field: "role", outdated: "Helper", corrected: "Treasurer" },
				],
			}),
		),
	);
	await extractEntry(entry.id);
	const edited = (await experiences.get(exp.id))!;
	assert.equal(edited.outcomes, "It rained. We raised about 5000 dollars in all.\n\nWe raised about 500 dollars in all.");
	assert.equal(edited.role, "Helper");
	assert.equal(edited.details, "Role: Treasurer");
});

test("a number is not taken for part of a longer one", () => {
	assert.equal(appendField("I raised 5000 dollars", "I raised 500"), "I raised 5000 dollars\n\nI raised 500");
	assert.equal(appendField("Raised 1,500.", "500"), "Raised 1,500.\n\n500");
	assert.equal(appendField("我籌了500元。", "籌了500元"), "我籌了500元。");
});

test("a small context size shortens the index but never the note or its own experiences", async () => {
	const { entry, exp } = await sortedFundraiser();
	const summary = "We ran it every week for the whole neighbourhood. ".repeat(5).trim();
	const others: Experience[] = [];
	for (let i = 0; i < 150; i++) others.push(await createExperience(input({ title: `Project number ${i}`, summary })));
	await saveSettings({ contextTokens: 8192 });
	const newest = others.at(-1)!;
	const small = others.find((e) => e.id !== newest.id)!;
	server.respond(() => answer(op({ action: "update", experienceId: small.id, summary: "Written blind.", details: "New." })));
	const { entry: done } = await extractEntry(entry.id);
	const material = userText(server.calls.at(-1)!);
	assert.ok(material.length < 14_000, `${material.length} characters`);
	assert.match(material, /I raised 5000 dollars at the bake sale\./);
	assert.match(material, /<already_sorted[^>]*>[\s\S]*Outcomes: Raised 5000 dollars\./);
	assert.ok(material.includes(newest.id));
	assert.equal((await experiences.get(small.id))!.summary, summary, "a summary the model did not see is kept");
	assert.equal(done.extraction.status, "done");

	await saveSettings({ contextTokens: 5000 });
	const tight = (await extractEntry(entry.id)).entry.extraction.warning;
	assert.match(tight, /context size in Settings left room/);

	await saveSettings({ contextTokens: null });
	const roomy = (await extractEntry(entry.id)).entry.extraction.warning;
	assert.equal(roomy, "");
	assert.ok(userText(server.calls.at(-1)!).includes(exp.id));
});

test("a warning from the model server is kept on the note and its review", async () => {
	const reply = (content: unknown): Reply => ({ json: { ...(chatCompletion(JSON.stringify(content)) as object), usage: { prompt_tokens: 1200, completion_tokens: 5, total_tokens: 1205 } } });
	const long = await createEntry({ text: "I helped at the library every week. ".repeat(1200), source: "import", review: emptyReview() });
	server.respond(() => reply({ operations: [] }));
	assert.notEqual((await extractEntry(long.id)).entry.extraction.warning, "");
	server.respond(() => reply({ kind: "essay", summary: "ok", strengths: [], weaknesses: [], suggestions: [], goodFor: [] }));
	assert.notEqual((await reviewEntry(long.id)).review!.warning, "");
});

test("a note that was sorted while the others were read is not queued again", async (t) => {
	const entry = await note("once");
	const before = await entries.list();
	await extractEntry(entry.id);
	t.mock.method(entries, "list", async () => before);
	assert.equal(await queueUnsorted(), 0);
});
