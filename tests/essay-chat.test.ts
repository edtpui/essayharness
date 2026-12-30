import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createEntry, createExperience, deleteEntry, updateEntry } from "@/server/bank";
import { chatTurn } from "@/server/chat";
import { entries, essays, experiences, saveProfile, saveSettings } from "@/server/db";
import { HttpError, LlmError } from "@/server/errors";
import { auditEssay, createEssay, deleteEssay, generateVersion, planEssay, saveManualVersion, updateBrief } from "@/server/essays";
import { stopRun } from "@/server/runs";
import { restoreFromTrash } from "@/server/trash";
import type { ChatEvent, Essay, EssayBriefInput, ExperienceInput } from "@/lib/types";
import { chatCompletion, chatStream, startFakeLlm, userText, type Captured, type FakeServer, type Reply } from "./helpers/fake-llm";
import { useTempDataDir } from "./helpers/temp-data";

/* What the coach, the writer and the fact checker are told, and what a chat turn leaves behind. */

let server: FakeServer;
let cleanup: () => Promise<void>;
let turn: Record<string, unknown> = {};
let audit: Record<string, unknown> = {};
let drafts: string[] = [];
let robotics = "";
let bakery = "";

const nameOf = (req: Captured): string | undefined => req.body?.response_format?.json_schema?.name;

function scripted(req: Captured): Reply {
	const reply = (value: unknown) => ({ json: chatCompletion(JSON.stringify(value)) });
	switch (nameOf(req)) {
		case "chat_turn":
			return reply({ reply: "On it.", action: "none", instruction: "", saveAsNote: false, answeredQuestionIds: [], ...turn });
		case "essay_plan":
			return reply({
				assessment: "Fine.",
				angles: [
					{ title: "Baker", pitch: "Early mornings.", experienceIds: [bakery], outline: [{ beat: "Open at the oven", experienceIds: [bakery] }] },
					{ title: "Builder", pitch: "Robots.", experienceIds: [robotics], outline: [] },
				],
				recommendedAngle: 0,
				gaps: [{ question: "How many students came to the first session?", why: "", priority: "helpful" }],
				ready: true,
			});
		case "fact_check":
			return reply({ summary: "Checked.", issues: [], ...audit });
		case "extraction":
			return reply({ operations: [] });
	}
	return { sse: chatStream([drafts.shift() ?? "A finished draft."]) };
}

const lastCall = (name: string) => userText(server.calls.findLast((c) => nameOf(c) === name)!);
const writes = () => server.calls.filter((c) => c.body?.stream && !nameOf(c));
const lastWrite = () => userText(writes().at(-1)!);
const story = (title: string, details: string): ExperienceInput => ({
	title,
	category: "work",
	timeframe: "",
	summary: `${title} summary`,
	role: "",
	details,
	actions: "",
	outcomes: "",
	reflections: "",
	skills: [],
	people: [],
	quotes: [],
});
const brief = (extra: Partial<EssayBriefInput> = {}): EssayBriefInput => ({
	title: "Essay",
	scholarship: "",
	parts: [{ prompt: "Why you?", limit: null }],
	criteria: "",
	criteriaResearch: false,
	notes: "",
	...extra,
});
const quiet = () => undefined;
const say = (essay: Essay, text: string, emit: (e: ChatEvent) => void = quiet) => chatTurn(essay.id, text, undefined, emit);

before(async () => {
	({ cleanup } = await useTempDataDir());
	server = await startFakeLlm(scripted);
	await saveSettings({ mainModel: { provider: "custom", model: "fake-model" }, customBaseUrl: `${server.url}/v1` });
	robotics = (await createExperience(story("Robotics club", "The arm snapped at regionals."))).id;
	bakery = (await createExperience(story("Bakery job", "I started at 4 a.m."))).id;
});

beforeEach(() => {
	turn = {};
	audit = {};
	drafts = [];
	server.respond(scripted);
});

after(async () => {
	await server.close();
	await cleanup();
});

test("stopping while a draft streams saves nothing", async () => {
	const essay = await createEssay(brief());
	server.respond(() => ({ sse: chatStream(["Half an"]).slice(0, 1), then: "hang" }));
	await assert.rejects(
		generateVersion(essay.id, { mode: "draft" }, () => setTimeout(() => stopRun(essay.id), 20)),
		(err: unknown) => err instanceof LlmError && err.kind === "aborted",
	);
	assert.equal((await essays.get(essay.id))!.versions.length, 0);
});

test("the writer gets experiences the applicant asks for, and later revisions keep them", async () => {
	const essay = await createEssay(brief());
	await planEssay(essay.id);
	turn = { action: "draft" };
	await say(essay, "Write it");
	assert.match(lastWrite(), /<other_experiences[\s\S]*Robotics club summary/, "the writer knows the others exist");
	assert.doesNotMatch(lastWrite(), /The arm snapped/);

	turn = { action: "revise", instruction: "Use the club.", experienceIds: [robotics, "exp_000000000000"] };
	const state = await say(essay, "Work in my robotics club story");
	assert.match(lastWrite(), /The arm snapped at regionals/);
	assert.deepEqual(state.versions.at(-1)!.experienceIds, [robotics]);

	turn = { action: "revise", instruction: "Shorter." };
	await say(essay, "Shorter please");
	assert.match(lastWrite(), /The arm snapped at regionals/);

	const edited = await saveManualVersion(essay.id, undefined, "My own wording.");
	assert.deepEqual(edited.versions.at(-1)!.experienceIds, [robotics]);
	await say(essay, "Shorter again");
	assert.match(lastWrite(), /The arm snapped at regionals/, "a hand edit keeps them too");
});

test("asking for another angle in chat switches to it before drafting", async () => {
	const essay = await createEssay(brief());
	await planEssay(essay.id);
	turn = { action: "draft", angle: 2 };
	const state = await say(essay, "Use the second angle, write it");
	assert.match(lastCall("chat_turn"), /1\. Baker \(chosen\)[\s\S]*2\. Builder/);
	assert.equal(state.selectedAngle, 1);
	assert.equal(state.versions[0]!.angle, "Builder");
	assert.match(lastWrite(), /The arm snapped/);
	turn = { action: "none", angle: 9 };
	assert.equal((await say(essay, "And the ninth?")).selectedAngle, 1, "an unknown number changes nothing");
});

test("confirmed criteria are saved to the brief once and reach the writer", async () => {
	const essay = await createEssay(brief({ criteriaResearch: true }));
	turn = { action: "draft", confirmedCriteria: "Leadership\nThrift" };
	let state = await say(essay, "Yes, those are right, write it");
	assert.equal(state.criteria, "Leadership\nThrift");
	assert.match(lastWrite(), /Selection criteria and values:\nLeadership\nThrift/);
	assert.doesNotMatch(lastWrite(), /get their confirmation/);
	turn = { confirmedCriteria: "Something else" };
	state = await say(essay, "Thanks");
	assert.equal(state.criteria, "Leadership\nThrift", "criteria already in the brief are not replaced");
	const plain = await createEssay(brief());
	assert.equal((await say(plain, "Hi")).criteria, "", "only when research was asked for");
});

test("an answer in chat keeps the question it answers", async () => {
	const essay = await createEssay(brief());
	const question = (await planEssay(essay.id)).questions[0]!;
	turn = { saveAsNote: true, answeredQuestionIds: [question.id, "q_000000000000"] };
	const state = await say(essay, "About 40.");
	const note = (await entries.get(state.messages[0]!.entryId!))!;
	assert.equal(note.prompt, question.question);
	assert.equal(note.questionId, question.id);
	assert.equal(state.questions[0]!.entryId, note.id);
	await auditEssay((await saveManualVersion(essay.id, undefined, "Forty came.")).id);
	assert.match(lastCall("fact_check"), /\(asked: How many students came to the first session\?\) About 40\./);
});

test("a short reply to the coach's own question keeps that question too", async () => {
	const essay = await createEssay(brief());
	turn = { reply: "Lovely. How long did you work there?" };
	await say(essay, "I worked at a bakery");
	turn = { saveAsNote: true };
	const state = await say(essay, "Two years.");
	assert.equal((await entries.get(state.messages.at(-2)!.entryId!))!.prompt, "How long did you work there?");
	await planEssay(essay.id);
	assert.match(lastCall("essay_plan"), /\(asked: How long did you work there\?\) Two years\./);
});

test("correcting or deleting a chat note changes what the essay is written from", async () => {
	const essay = await createEssay(brief());
	turn = { saveAsNote: true };
	const state = await say(essay, "We raised 5000 dollars.");
	const noteId = state.messages[0]!.entryId!;
	for (let i = 0; i < 100 && (await entries.get(noteId))!.extraction.status !== "done"; i++) await new Promise((r) => setTimeout(r, 10));
	await updateEntry(noteId, { text: "We raised 500 dollars." });
	await generateVersion(essay.id, { mode: "draft" }, quiet);
	assert.match(lastWrite(), /We raised 500 dollars/);
	assert.doesNotMatch(lastWrite(), /5000/);

	await deleteEntry(noteId);
	await auditEssay(essay.id);
	assert.doesNotMatch(lastCall("fact_check"), /We raised/);
	turn = {};
	await say(essay, "What next?");
	assert.doesNotMatch(lastCall("chat_turn"), /We raised/);
	assert.equal((await essays.get(essay.id))!.messages[0]!.text, "We raised 5000 dollars.", "the chat itself is not rewritten");
});

test("the fact check sees the brief and keeps problems that quote nothing", async () => {
	const essay = await createEssay(brief({ scholarship: "Acme Scholars", notes: "I'm a first-generation student, mention it." }));
	await saveManualVersion(essay.id, undefined, "I won a national award.");
	audit = { issues: [{ excerpt: " ", problem: "unsupported", explanation: "The award is not in the notes.", suggestion: "" }] };
	turn = { action: "check" };
	const state = await say(essay, "Is it accurate?");
	assert.match(lastCall("fact_check"), /Acme Scholars[\s\S]*first-generation student/);
	assert.equal(state.audit!.issues.length, 1);
	assert.doesNotMatch(state.messages.at(-1)!.text, /Everything in the draft is backed|highlighted/);
	assert.match(state.messages.at(-1)!.text, /I found 1 thing to check, listed below the draft/);
	audit = {};
	assert.match((await say(essay, "Check again")).messages.at(-1)!.text, /Everything in the draft is backed/);
});

test("a changed question makes its plan stale until it is planned again", async () => {
	const essay = await createEssay(brief());
	const old = (await planEssay(essay.id)).parts[0]!;
	const edit = (prompt: string) => updateBrief(essay.id, brief({ parts: [{ id: old.id, prompt, limit: null }] }));
	assert.equal((await edit("Why \n you? ")).plan!.stale, false, "whitespace is not a change");
	assert.equal((await edit("Describe a failure.")).plan!.stale, true);

	const version = await generateVersion(essay.id, { mode: "draft" }, quiet);
	assert.equal(version.angle, "");
	assert.doesNotMatch(lastWrite(), /Open at the oven/);
	await say(essay, "Hello");
	assert.match(lastCall("chat_turn"), /<plan>\nOut of date/);

	const replanned = await planEssay(essay.id);
	assert.equal(replanned.plan!.stale, false);
	assert.equal(replanned.questions.length, 1, "the old open question is dropped, not added to");
	assert.notEqual(replanned.questions[0]!.id, old.questions[0]!.id);
});

test("removing a question with work on it takes an explicit yes", async () => {
	const essay = await createEssay(brief({ parts: [{ prompt: "One", limit: null }, { prompt: "Two", limit: null }, { prompt: "Three", limit: null }] }));
	const [one, two] = essay.parts;
	await saveManualVersion(essay.id, two!.id, "My answer.");
	const keepOne = brief({ parts: [{ id: one!.id, prompt: "One", limit: null }] });
	await assert.rejects(updateBrief(essay.id, keepOne), (err: unknown) => err instanceof HttpError && err.status === 409 && /Question 2 has 1 draft/.test(err.message));
	assert.equal((await essays.get(essay.id))!.parts.length, 3);
	const saved = await updateBrief(essay.id, { ...keepOne, removePartIds: [two!.id] });
	assert.equal(saved.parts.length, 1, "the untouched third question needs no confirmation");
	assert.ok(!("removePartIds" in saved));
});

test("a configuration error leaves the message unsent; a later failure is kept and can be retried", async () => {
	const essay = await createEssay(brief());
	const events: ChatEvent[] = [];
	const emit = (e: ChatEvent) => void events.push(e);
	await saveSettings({ customBaseUrl: "" });
	try {
		await assert.rejects(say(essay, "My story", emit), (err: unknown) => err instanceof LlmError && err.kind === "config");
	} finally {
		await saveSettings({ customBaseUrl: `${server.url}/v1` });
	}
	assert.equal(events.length, 0);
	assert.equal((await essays.get(essay.id))!.messages.length, 0);

	server.respond(() => ({ status: 400, json: { error: { message: "out of memory" } } }));
	await assert.rejects(say(essay, "My story", emit));
	const failed = (await essays.get(essay.id))!.messages;
	assert.equal(failed.length, 1);
	assert.match(failed[0]!.error, /out of memory/);
	assert.ok(events.some((e) => e.type === "message" && /out of memory/.test(e.message.error)));

	server.respond(scripted);
	turn = { saveAsNote: true };
	const state = await chatTurn(essay.id, "", undefined, quiet, failed[0]!.id);
	assert.deepEqual(state.messages.map((m) => [m.role, m.error]), [["user", ""], ["assistant", ""]]);
	assert.equal(state.messages[0]!.id, failed[0]!.id);
	assert.equal((await entries.get(state.messages[0]!.entryId!))!.text, "My story");
	await assert.rejects(chatTurn(essay.id, "", undefined, quiet, failed[0]!.id), (err: unknown) => err instanceof HttpError && err.status === 409);
});

test("retrying a turn whose draft failed replaces the failed reply and saves no second note", async () => {
	const essay = await createEssay(brief());
	turn = { action: "draft", saveAsNote: true };
	server.respond((r) => (nameOf(r) ? scripted(r) : { sse: chatStream(["Half"]).slice(0, 1) }));
	await assert.rejects(say(essay, "I baked bread. Write it."), /stopped before the reply was finished/);
	const failed = (await essays.get(essay.id))!;
	assert.equal(failed.versions.length, 0);
	assert.match(failed.messages[1]!.error, /stopped before/);
	const notes = (await entries.list()).length;
	server.respond(scripted);
	const state = await chatTurn(essay.id, "", undefined, quiet, failed.messages[0]!.id);
	assert.equal(state.messages.length, 2);
	assert.equal(state.versions.length, 1);
	assert.equal((await entries.list()).length, notes);
});

test("a draft over the limit is mentioned in the chat", async () => {
	const essay = await createEssay(brief({ parts: [{ prompt: "Why you?", limit: { unit: "words", value: 3 } }] }));
	turn = { action: "draft" };
	drafts = ["One two three four five."];
	const state = await say(essay, "Write it");
	assert.match(state.messages.at(-1)!.text, /too long: 5 words, 2 over the limit of 3/);
	assert.equal(state.versions.length, 1, "no extra call was made");
});

test("cutting to the limit tries once more with the exact excess, then says so", async () => {
	const essay = await createEssay(brief({ parts: [{ prompt: "Why you?", limit: { unit: "words", value: 3 } }] }));
	await saveManualVersion(essay.id, undefined, "one two three four five six");
	drafts = ["one two three four", "one two three"];
	let start = writes().length;
	const fits = await generateVersion(essay.id, { mode: "tighten" }, quiet);
	assert.equal(fits.text, "one two three");
	assert.equal(fits.warning, "");
	assert.match(lastWrite(), /The draft is 4 words, 1 over the limit of 3/);
	assert.equal(writes().length - start, 2);

	await saveManualVersion(essay.id, undefined, "one two three four five six");
	drafts = ["one two three four", "one two three four five"];
	start = writes().length;
	const over = await generateVersion(essay.id, { mode: "tighten" }, quiet);
	assert.equal(over.text, "one two three four", "the shorter attempt is kept");
	assert.match(over.warning, /Still too long: 4 words, 1 over/);
	assert.equal(writes().length - start, 2);
});

test("a prompt trimmed by the server is reported once in the chat", async () => {
	const big = await createExperience(story("Long story", "word ".repeat(9000)));
	const essay = await createEssay(brief());
	server.respond((r) => {
		const reply = scripted(r);
		return nameOf(r) === "chat_turn" ? { json: { ...(reply.json as object), usage: { prompt_tokens: 2000, completion_tokens: 5, total_tokens: 2005 } } } : reply;
	});
	await say(essay, "Hi");
	const state = await say(essay, "Hello again");
	assert.equal(state.messages.filter((m) => /did not see all of your material/.test(m.text)).length, 1);
	await experiences.remove(big.id);
});

test("with nothing known about the applicant, chat asks instead of inventing", async () => {
	const bank = await experiences.list();
	for (const e of bank) await experiences.remove(e.id);
	try {
		const essay = await createEssay(brief());
		const start = writes().length;
		for (const action of ["draft", "plan"]) {
			turn = { action };
			const state = await say(essay, "Write a first draft from what you already know about me.");
			assert.match(state.messages.at(-1)!.text, /I don't know anything about you yet/);
			assert.equal(state.messages.at(-1)!.action, "none");
			assert.equal(state.versions.length, 0);
			assert.equal(state.plan, null);
		}
		assert.equal(writes().length, start);
		await assert.rejects(planEssay(essay.id), /experience bank is empty/);

		await saveManualVersion(essay.id, undefined, "A draft I wrote myself.");
		turn = { action: "revise" };
		assert.equal((await say(essay, "Make it shorter")).versions.length, 2, "their own draft can still be revised");

		const profile = { name: "Ana", education: "", field: "", goals: "", location: "", other: "" };
		await saveProfile(profile);
		assert.equal((await generateVersion(essay.id, { mode: "draft" }, quiet)).kind, "draft");
		await saveProfile({ ...profile, name: "" });
	} finally {
		for (const e of bank) await experiences.put(e);
	}
});

test("an answer given outside the chat still counts as material", async () => {
	const essay = await createEssay(brief());
	const question = (await planEssay(essay.id)).questions[0]!;
	await createEntry({ text: "Forty came.", source: "typed", essayId: essay.id, questionId: question.id });
	await planEssay(essay.id);
	assert.match(lastCall("essay_plan"), /Q: How many students[^\n]*\nA: Forty came\./);
});

test("a deleted essay comes back from the trash with its notes attached", async () => {
	const essay = await createEssay(brief());
	const question = (await planEssay(essay.id)).questions[0]!;
	const note = await createEntry({ text: "Forty came.", source: "typed", essayId: essay.id, questionId: question.id });
	await deleteEssay(essay.id);
	assert.equal((await entries.get(note.id))!.essayId, null);
	await restoreFromTrash("essays", essay.id);
	const back = (await entries.get(note.id))!;
	assert.deepEqual([back.essayId, back.questionId], [essay.id, question.id]);
});
