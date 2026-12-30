import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { GET as listEssays } from "@/app/api/essays/route";
import { GET as getEssay } from "@/app/api/essays/[id]/route";
import { EntrySchema, type Essay } from "@/lib/types";
import { entries, essays } from "@/server/db";
import { HttpError } from "@/server/errors";
import { createEssay, setQuestionStatus } from "@/server/essays";
import { newId, nowIso } from "@/server/store";
import { useTempDataDir } from "./helpers/temp-data";

/* Essays whose files, or whose notes, are damaged or missing. */

let data = await useTempDataDir();
beforeEach(async (t) => {
	(t as unknown as { mock: { method: typeof import("node:test").mock.method } }).mock.method(console, "error", () => undefined);
	await data.cleanup();
	data = await useTempDataDir();
});
after(() => data.cleanup());

const request = () => new Request("http://localhost/api");
const newEssay = (title: string) =>
	createEssay({ title, scholarship: "", parts: [{ prompt: "Why you?", limit: null }], criteria: "", criteriaResearch: false, notes: "" });

/** An essay with one answered question and one chat message, both pointing at a note. */
async function answeredBy(entryId: string): Promise<{ id: string; qid: string }> {
	const { id } = await newEssay("Essay");
	const qid = newId("q");
	await essays.update(id, "Essay", (e) => ({
		...e,
		parts: e.parts.map((p) => ({
			...p,
			questions: [{ id: qid, question: "How many came?", why: "", priority: "helpful" as const, status: "answered" as const, entryId, createdAt: nowIso(), answeredAt: nowIso() }],
		})),
		messages: [{ id: newId("m"), createdAt: nowIso(), role: "user", text: "Forty.", entryId }] as unknown as Essay["messages"],
	}));
	return { id, qid };
}

const open = async (id: string) => {
	const res = await getEssay(request(), { params: Promise.resolve({ id }) });
	assert.equal(res.status, 200);
	return ((await res.json()) as { essay: Essay }).essay;
};

test("the essay list names the files it could not read", async () => {
	const good = await newEssay("Good");
	const bad = newId("ess");
	await fs.writeFile(path.join(data.dir, "essays", `${bad}.json`), "{");
	const body = (await (await listEssays(request(), {})).json()) as { essays: { id: string }[]; unreadable: string[] };
	assert.deepEqual(body.essays.map((e) => e.id), [good.id]);
	assert.deepEqual(body.unreadable, [`essays/${bad}.json`]);
});

test("a question whose note is gone can be reopened", async () => {
	const { id, qid } = await answeredBy(newId("ent"));
	const question = (await setQuestionStatus(id, qid, "open")).questions[0]!;
	assert.deepEqual([question.status, question.entryId, question.answeredAt], ["open", null, null]);
});

test("opening an essay reopens questions whose note is gone", async () => {
	const { id } = await answeredBy(newId("ent"));
	const before = (await essays.get(id))!;
	const essay = await open(id);
	assert.deepEqual([essay.questions[0]!.status, essay.questions[0]!.entryId], ["open", null]);
	assert.equal(essay.messages[0]!.noteDeleted, true);
	assert.equal(essay.updatedAt, before.updatedAt);
	assert.equal((await essays.get(id))!.questions[0]!.status, "open", "the repair is saved");
});

test("a note that exists, even damaged, keeps its question answered", async () => {
	const entryId = newId("ent");
	const { id, qid } = await answeredBy(entryId);
	await entries.put(EntrySchema.parse({ id: entryId, createdAt: nowIso(), updatedAt: nowIso(), source: "chat", text: "Forty.", extraction: { status: "done" } }));
	const check = async () => {
		assert.equal((await open(id)).questions[0]!.status, "answered");
		await assert.rejects(setQuestionStatus(id, qid, "open"), (err: unknown) => err instanceof HttpError && err.status === 409);
	};
	await check();
	await fs.writeFile(path.join(data.dir, "entries", `${entryId}.json`), "{");
	await check();
});
