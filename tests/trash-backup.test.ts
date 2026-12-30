import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { after, beforeEach, test } from "node:test";
import { GET as downloadBackup, POST as restoreBackup } from "@/app/api/backup/route";
import { GET as listTrash } from "@/app/api/trash/route";
import { POST as restore } from "@/app/api/trash/restore/route";
import { InterviewSchema, type Backup, type RestoreResult, type TrashItem } from "@/lib/types";
import { createEntry, createExperience, deleteEntry, deleteExperience, importBank } from "@/server/bank";
import { entries, essays, experiences, getInterview, getSettings, saveProfile, saveSettings, setCredential, updateInterview } from "@/server/db";
import { createEssay, deleteEssay } from "@/server/essays";
import { replacePart } from "@/server/parts";
import { newId, nowIso, purgeTrash } from "@/server/store";
import { ChatMessageSchema, QuestionSchema } from "@/lib/types";
import { useTempDataDir } from "./helpers/temp-data";

let data = await useTempDataDir();
beforeEach(async () => {
	await data.cleanup();
	data = await useTempDataDir();
});
after(() => data.cleanup());

const request = (method = "GET", body?: unknown) => new Request("http://localhost/api", { method, body: body === undefined ? undefined : JSON.stringify(body) });
const undo = (collection: string, id: string) => restore(request("POST", { collection, id }), {});
const trash = async () => ((await (await listTrash(request(), {})).json()) as { items: TrashItem[] }).items;

/** An essay whose gap question was answered in the chat, an experience and an interview answer from the same install. */
async function seed() {
	const essay = await createEssay({ title: "Award", scholarship: "", parts: [{ prompt: "Why?", limit: null }], criteria: "", criteriaResearch: false, notes: "" });
	await updateInterview(() => InterviewSchema.parse({ createdAt: nowIso(), questions: [{ id: "iq_aaaaaaaaaaaa", question: "Who?", status: "open" }] }));
	const note = await createEntry({ text: "I raised 500 dollars.", source: "chat", essayId: essay.id });
	const spoken = await createEntry({ text: "My aunt.", source: "interview", interviewQuestionId: "iq_aaaaaaaaaaaa" });
	const questionId = newId("q");
	const messageId = newId("m");
	await essays.update(essay.id, "Essay", (e) => ({
		...replacePart(e, {
			...e.parts[0]!,
			questions: [QuestionSchema.parse({ id: questionId, createdAt: nowIso(), question: "How much?", priority: "critical", status: "answered", entryId: note.id, answeredAt: "2026-12-01T00:00:00.000Z" })],
		}),
		messages: [ChatMessageSchema.parse({ id: messageId, createdAt: nowIso(), role: "user", text: note.text, entryId: note.id })],
	}));
	const exp = await createExperience({ title: "Bake sale", category: "service", timeframe: "", summary: "", role: "", details: "", actions: "", outcomes: "", reflections: "", skills: [], people: [], quotes: [] });
	await experiences.update(exp.id, "Experience", (e) => ({ ...e, sourceEntryIds: [note.id] }));
	return { essayId: essay.id, noteId: note.id, spokenId: spoken.id, expId: exp.id };
}

test("deleting a chat answer reopens its question, and undo puts everything back", async () => {
	const { essayId, noteId, expId } = await seed();
	const before = await essays.get(essayId);
	await deleteEntry(noteId);
	const essay = (await essays.get(essayId))!;
	assert.equal(essay.questions[0]!.status, "open");
	assert.equal(essay.questions[0]!.entryId, null);
	assert.equal(essay.messages[0]!.noteDeleted, true);
	assert.deepEqual((await experiences.get(expId))!.sourceEntryIds, []);

	const items = await trash();
	assert.equal(items.length, 1);
	assert.equal(items[0]!.title, "I raised 500 dollars.");
	assert.equal((await undo("entries", noteId)).status, 200);
	assert.equal((await entries.get(noteId))!.text, "I raised 500 dollars.");
	assert.deepEqual(await essays.get(essayId), before);
	assert.deepEqual((await experiences.get(expId))!.sourceEntryIds, [noteId]);
	assert.deepEqual(await trash(), []);
	assert.equal((await undo("entries", noteId)).status, 404);
});

test("undo works for interview answers, experiences and essays", async () => {
	const { essayId, noteId, spokenId, expId } = await seed();
	await deleteEntry(spokenId);
	assert.equal((await getInterview()).questions[0]!.status, "open");
	await undo("entries", spokenId);
	assert.equal((await getInterview()).questions[0]!.entryId, spokenId);

	const exp = await experiences.get(expId);
	await deleteExperience(expId);
	assert.equal(await experiences.get(expId), null);
	await undo("experiences", expId);
	assert.deepEqual(await experiences.get(expId), exp);

	const essay = await essays.get(essayId);
	await deleteEssay(essayId);
	assert.equal((await entries.get(noteId))!.essayId, null);
	await undo("essays", essayId);
	assert.deepEqual(await essays.get(essayId), essay);
	assert.equal((await entries.get(noteId))!.essayId, essayId);

	await deleteEssay(essayId);
	await deleteEntry(noteId);
	await undo("essays", essayId);
	assert.equal((await essays.get(essayId))!.questions[0]!.status, "open", "its answer is gone");
});

test("the trash refuses bad requests and empties itself after 30 days", async () => {
	const { expId } = await seed();
	assert.equal((await undo("settings", expId)).status, 400);
	assert.equal((await undo("experiences", "../../settings")).status, 400);
	await deleteExperience(expId);
	await purgeTrash(Date.now() + 29 * 86_400_000);
	assert.equal((await trash()).length, 1);
	await purgeTrash(Date.now() + 31 * 86_400_000);
	assert.equal((await trash()).length, 0);
});

test("a backup moves everything except keys to another install, and only adds", async () => {
	const ids = await seed();
	await setCredential("anthropic", "sk-very-secret");
	await saveSettings({ customName: "Mine", customBaseUrl: "https://user:hunter2@example.test/v1" });
	await saveProfile({ name: "Sam", education: "", field: "", goals: "", location: "", other: "" });
	const essay = await essays.get(ids.essayId);
	const text = await (await downloadBackup(request(), {})).text();
	assert.doesNotMatch(text, /sk-very-secret|hunter2/);
	const backup = JSON.parse(text) as Backup;

	await data.cleanup();
	data = await useTempDataDir();
	const send = async (body: unknown) => {
		const res = await restoreBackup(request("POST", body), {});
		assert.equal(res.status, 200);
		return ((await res.json()) as { result: RestoreResult }).result;
	};
	const first = await send({ ...backup, essays: [...backup.essays, { id: "broken" }] });
	assert.deepEqual(first, {
		entries: { added: 2, skipped: 0, invalid: 0 },
		experiences: { added: 1, skipped: 0, invalid: 0 },
		essays: { added: 1, skipped: 0, invalid: 1 },
		interviewQuestionsAdded: 1,
		profileRestored: true,
		settingsRestored: true,
	});
	assert.deepEqual(await essays.get(ids.essayId), essay);
	assert.equal((await entries.get(ids.noteId))!.essayId, ids.essayId);
	assert.equal((await getInterview()).questions[0]!.entryId, ids.spokenId);
	assert.equal((await getSettings()).customName, "Mine");

	await experiences.update(ids.expId, "Experience", (e) => ({ ...e, title: "Renamed here" }));
	await saveSettings({ customName: "Changed here" });
	const second = await send(backup);
	assert.equal(second.experiences.skipped, 1);
	assert.equal(second.settingsRestored, false);
	assert.equal((await experiences.get(ids.expId))!.title, "Renamed here");
	assert.equal((await getSettings()).customName, "Changed here");
	assert.ok(!(await fs.readdir(data.dir)).includes("credentials.json"));
});

test("restoring an essay does not treat a damaged note as deleted", async () => {
	const { essayId, noteId, expId } = await seed();
	const backup = JSON.parse(await (await downloadBackup(request(), {})).text()) as Backup;
	const file = `${data.dir}/entries/${noteId}.json`;
	const essay = await essays.get(essayId);

	await deleteEssay(essayId);
	const whole = await fs.readFile(file, "utf8");
	await fs.writeFile(file, "{ damaged");
	assert.equal((await restoreBackup(request("POST", backup), {})).status, 200);
	assert.deepEqual(await essays.get(essayId), essay);
	assert.equal(await fs.readFile(file, "utf8"), "{ damaged", "kept for repair");

	await importBank({ app: "essayharness", kind: "experience-bank", version: 1, exportedAt: "", profile: null, entries: [JSON.parse(whole)], experiences: [], unreadable: [] });
	assert.equal(await fs.readFile(file, "utf8"), "{ damaged", "an import does not write over it either");
	assert.ok(await experiences.get(expId));

	await fs.rm(`${data.dir}/essays/${essayId}.json`);
	assert.equal((await undo("essays", essayId)).status, 200);
	assert.deepEqual(await essays.get(essayId), essay);
});
