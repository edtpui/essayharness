import assert from "node:assert/strict";
import { test } from "node:test";
import { describeWork, unconfirmedRemovals } from "@/lib/brief";
import { rememberDeleted, takeDeleted } from "@/lib/deleted-essay";
import {
	EMPTY_VIEW,
	chatNotice,
	firstAcceptance,
	headerRun,
	markExcerpts,
	reduceView,
	restoredEdits,
	retryTarget,
	shownVersion,
	storedEdits,
	streamFor,
	withoutSent,
	type EssayView,
	type ViewAction,
} from "@/lib/essay-view";
import { groupNodes } from "@/lib/graph-list";
import { ChatMessageSchema, EssayPartSchema, EssaySchema, VersionSchema, type ChatMessage, type Essay, type GraphNode, type Version } from "@/lib/types";

const at = "2026-01-01T00:00:00.000Z";
const version = (id: string, text = id): Version => VersionSchema.parse({ id, createdAt: at, kind: "draft", text, words: 1, characters: text.length });
const message = (id: string, role: "user" | "assistant", extra: Partial<ChatMessage> = {}): ChatMessage =>
	ChatMessageSchema.parse({ id, createdAt: at, role, text: id, ...extra });
const essayWith = (q1: Version[], q2: Version[], messages: ChatMessage[] = []): Essay =>
	EssaySchema.parse({
		id: "ess_1",
		createdAt: at,
		updatedAt: at,
		title: "T",
		prompt: "One?",
		parts: [EssayPartSchema.parse({ id: "q1", prompt: "One?", versions: q1 }), EssayPartSchema.parse({ id: "q2", prompt: "Two?", versions: q2 })],
		messages,
	});
const run = (view: EssayView, ...actions: ViewAction[]): EssayView => actions.reduce(reduceView, view);
const loaded = (essay: Essay): EssayView => run(EMPTY_VIEW, { type: "loaded", essay, run: null });

test("an error outlives the reload that follows it, until the next action", () => {
	const essay = essayWith([], []);
	let view = run(
		loaded(essay),
		{ type: "began", work: { kind: "chat", partId: "q1" } },
		{ type: "chat", event: { type: "error", message: "Add an API key in Settings." } },
		{ type: "ended" },
		{ type: "loaded", essay, run: null },
	);
	assert.equal(view.chatError, "Add an API key in Settings.");
	view = run(view, { type: "began", work: { kind: "plan", partId: "q1" } });
	assert.equal(view.chatError, null);
	view = run(view, { type: "actionFailed", message: "Rate limited." }, { type: "ended" }, { type: "loaded", essay, run: null });
	assert.equal(view.actionError, "Rate limited.");
});

test("Stop is not reported as an error", () => {
	const view = run(loaded(essayWith([], [])), { type: "actionFailed", message: "Stopped." }, { type: "chatFailed", message: "Stopped." });
	assert.equal(view.actionError, null);
	assert.equal(view.chatError, null);
});

test("a refused cut to the limit leaves the draft on screen, not an empty stream", () => {
	const started = run(loaded(essayWith([version("v1")], [])), { type: "began", work: { kind: "tighten", partId: "q1" } });
	assert.equal(streamFor(started, "q1"), "");
	const failed = run(started, { type: "actionFailed", message: "Already being worked on." }, { type: "ended" });
	assert.equal(streamFor(failed, "q1"), null);
	assert.equal(failed.actionError, "Already being worked on.");
});

test("streamed text and the finished draft belong to the question the job was started on", () => {
	const essay = essayWith([version("a1")], [version("b1")]);
	const writing = run(loaded(essay), { type: "began", work: { kind: "chat", partId: "q1" } }, { type: "chat", event: { type: "delta", text: "New" } });
	assert.equal(streamFor(writing, "q1"), "New");
	assert.equal(streamFor(writing, "q2"), null);
	const done = run(writing, { type: "chat", event: { type: "version", version: version("a2") } });
	assert.equal(shownVersion(done.essay!.parts[0]!, done.picked)?.id, "a2");
	assert.equal(shownVersion(done.essay!.parts[1]!, done.picked)?.id, "b1");
});

test("each question keeps its own unsaved edit, and saving one leaves the other", () => {
	const essay = essayWith([version("a1")], [version("b1")]);
	const editing = run(
		loaded(essay),
		{ type: "editChanged", partId: "q1", text: "edit one" },
		{ type: "editChanged", partId: "q2", text: "edit two" },
		{ type: "editSaving", partId: "q1" },
	);
	const saved = run(editing, { type: "editSaved", partId: "q1", text: "edit one", essay: essayWith([version("a1"), version("a2")], [version("b1")]) });
	assert.equal(saved.edits.q1, undefined);
	assert.equal(saved.picked.q1, "a2");
	assert.equal(saved.edits.q2?.text, "edit two");
	assert.equal(saved.picked.q2, undefined);
});

test("text typed while an edit is being saved stays open as unsaved", () => {
	const next = essayWith([version("a1"), version("a2")], []);
	const view = run(
		loaded(essayWith([version("a1")], [])),
		{ type: "editChanged", partId: "q1", text: "one" },
		{ type: "editSaving", partId: "q1" },
		{ type: "editChanged", partId: "q1", text: "one two" },
		{ type: "editSaved", partId: "q1", text: "one", essay: next },
	);
	assert.deepEqual(view.edits.q1, { text: "one two", saving: false, error: null });
	const failed = run(view, { type: "editSaving", partId: "q1" }, { type: "editFailed", partId: "q1", message: "No." });
	assert.deepEqual(failed.edits.q1, { text: "one two", saving: false, error: "No." });
});

test("unsaved edits come back after leaving the page, unless they were saved or their question is gone", () => {
	const essay = essayWith([version("a1")], [version("b1")]);
	const view = run(loaded(essay), { type: "editChanged", partId: "q1", text: "edit one" }, { type: "editChanged", partId: "q2", text: "b1 " }, { type: "editChanged", partId: "gone", text: "x" });
	assert.deepEqual(restoredEdits(storedEdits(view.edits), essay), { q1: { text: "edit one", saving: false, error: null } });
	assert.equal(storedEdits({}), null);
	for (const raw of [null, "{broken", "null", "3"]) assert.deepEqual(restoredEdits(raw, essay), {});
});

test("a late reload does not undo what a newer job has added", () => {
	const old = essayWith([], []);
	const view = run(
		loaded(old),
		{ type: "began", work: { kind: "chat", partId: "q1" } },
		{ type: "chat", event: { type: "message", message: message("m1", "user") } },
		{ type: "loaded", essay: old, run: null },
	);
	assert.deepEqual(view.essay?.messages.map((m) => m.id), ["m1"]);
});

test("the message box is cleared once per send, and only of what was sent", () => {
	const accepts = firstAcceptance();
	const event = { type: "message", message: message("m1", "user") } as const;
	assert.equal(accepts({ type: "status", text: "Thinking…" }), false);
	assert.equal(accepts(event), true);
	assert.equal(accepts(event), false);
	assert.equal(withoutSent("My story ", "My story"), "");
	assert.equal(withoutSent("  My story\nand the next one", "My story"), "and the next one");
	assert.equal(withoutSent("Something else", "My story"), "Something else");
});

test("Retry is offered where the server accepts it", () => {
	const messages = [
		message("u1", "user"),
		message("a1", "assistant"),
		message("u2", "user", { error: "Rate limited." }),
		message("u3", "user"),
		message("a3", "assistant", { error: "Timed out." }),
		message("a4", "assistant", { error: "Timed out." }),
		message("u5", "user"),
	];
	assert.deepEqual(messages.map((m) => retryTarget(messages, m)), [null, null, "u2", null, "u3", null, "u5"]);
});

test("a retried message moves to the end and its failed reply goes", () => {
	const view = loaded(essayWith([], [], [message("u1", "user"), message("a1", "assistant", { error: "Timed out." }), message("u2", "user")]));
	const retried = run(view, { type: "retried", message: message("u1", "user") });
	assert.deepEqual(retried.essay?.messages.map((m) => m.id), ["u2", "u1"]);
});

test("a chat error already shown on its message is not repeated", () => {
	const messages = [message("u1", "user", { error: "Rate limited." })];
	assert.equal(chatNotice("Rate limited.", messages), null);
	assert.equal(chatNotice("Add an API key in Settings.", messages), "Add an API key in Settings.");
	assert.equal(chatNotice(null, messages), null);
});

test("every running job can be stopped from somewhere in view", () => {
	const view = loaded(essayWith([], []));
	const during = (kind: "chat" | "plan" | "tighten" | "audit") => run(view, { type: "began", work: { kind, partId: "q1" } });
	assert.equal(headerRun(view, "q1"), null);
	assert.equal(headerRun(during("plan"), "q1")?.kind, "plan");
	assert.equal(headerRun(during("audit"), "q2")?.kind, "audit");
	assert.equal(headerRun(during("tighten"), "q1"), null); // the draft panel has Stop
	assert.equal(headerRun(during("tighten"), "q2")?.partId, "q1");
	assert.equal(headerRun(run(view, { type: "loaded", essay: view.essay!, run: { kind: "draft" } }), "q1")?.kind, "draft");
});

test("fact check marks skip empty and missing excerpts", () => {
	assert.deepEqual(markExcerpts("one two three", ["", " ", "two", "gone"]), [
		{ text: "one ", marked: false },
		{ text: "two", marked: true },
		{ text: " three", marked: false },
	]);
});

test("removing a question names what it holds and asks once", () => {
	const q = { id: "q", createdAt: at, question: "?", why: "", priority: "helpful", status: "answered", entryId: null, answeredAt: null } as const;
	const plan = { createdAt: at, model: "", assessment: "", angles: [], recommendedAngle: 0, ready: true, stale: false, warning: "" };
	const full = { id: "q2", prompt: "Two?", limit: null, plan, questions: [q], versions: [version("v1"), version("v2")] };
	assert.equal(describeWork(full), "its plan, 1 answer and 2 drafts");
	assert.equal(describeWork({ prompt: "New", limit: null }), "");
	const saved = [{ id: "q1", prompt: "One?", limit: null, plan: null, questions: [], versions: [] }, full];
	assert.deepEqual(unconfirmedRemovals(saved, [undefined], []), [{ id: "q2", number: 2, work: "its plan, 1 answer and 2 drafts" }]);
	assert.deepEqual(unconfirmedRemovals(saved, [undefined], ["q2"]), []);
	assert.deepEqual(unconfirmedRemovals(saved, ["q1", "q2"], []), []);
});

test("a deleted essay is offered for undo once", () => {
	const data = new Map<string, string>();
	const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
	rememberDeleted({ id: "ess_1", title: "Loran" }, store);
	assert.deepEqual(takeDeleted(store), { id: "ess_1", title: "Loran" });
	assert.equal(takeDeleted(store), null);
	data.set("eh-deleted-essay", "{broken");
	assert.equal(takeDeleted(store), null);
});

test("the graph's list groups by kind, sorts by name and follows Find", () => {
	const node = (id: string, kind: GraphNode["kind"], label: string): GraphNode => ({ id, kind, label, detail: "" });
	const nodes = [node("e2", "experience", "Swim team"), node("p1", "person", "Sam"), node("e1", "experience", "Food drive")];
	assert.deepEqual(groupNodes(nodes, null).map((g) => [g.kind, g.nodes.map((n) => n.id)]), [
		["experience", ["e1", "e2"]],
		["person", ["p1"]],
	]);
	assert.deepEqual(groupNodes(nodes, new Set(["p1"])).map((g) => g.kind), ["person"]);
	assert.deepEqual(groupNodes(nodes, new Set()), []);
});
