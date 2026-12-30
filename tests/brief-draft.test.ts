import assert from "node:assert/strict";
import { test } from "node:test";
import { addToNotes, blankRow, briefFields, changeBrief, parseBrief, type BriefFields, type SavedBrief } from "@/lib/brief";
import { DraftStore } from "@/lib/drafts";

const KEY = "brief";

function memory() {
	const data = new Map<string, string>();
	const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
	/** A store as a freshly loaded page has it. */
	return { data, open: () => new DraftStore(() => storage) };
}

const brief = (over: Partial<SavedBrief> = {}): SavedBrief => ({
	title: "Loran",
	scholarship: "Loran Scholars",
	parts: [
		{ id: "q1", prompt: "One?", limit: { unit: "words", value: 300 } },
		{ id: "q2", prompt: "Two?", limit: null },
	],
	criteria: "",
	criteriaResearch: false,
	notes: "Be honest.",
	...over,
});

const edit = (saved: BriefFields, change: (f: BriefFields) => BriefFields) => changeBrief(null, saved, change);
const reword = (f: BriefFields, id: string, prompt: string): BriefFields => ({ ...f, rows: f.rows.map((r) => (r.id === id ? { ...r, prompt } : r)) });

test("a new application survives a reload with every question and setting", () => {
	const { open } = memory();
	const blank = briefFields();
	const typed: BriefFields = {
		title: "Loran",
		scholarship: "Loran Scholars",
		rows: [
			{ prompt: "Why?", limitValue: "300", limitUnit: "characters" },
			{ prompt: "How?", limitValue: "", limitUnit: "words" },
		],
		criteria: "Character",
		criteriaResearch: true,
		notes: "Mention the farm.",
	};
	open().set(KEY, changeBrief(null, blank, () => typed));
	assert.deepEqual(parseBrief(open().get(KEY), blank), { value: typed, conflicts: [] });
});

test("nothing is stored when the form says what is saved", () => {
	const { data, open } = memory();
	const blank = briefFields();
	const store = open();
	store.set(KEY, changeBrief(null, blank, (f) => ({ ...f, title: "L" })));
	assert.equal(data.size, 1);
	store.set(KEY, changeBrief(store.get(KEY), blank, (f) => ({ ...f, title: "" })));
	assert.equal(data.size, 0);
	assert.notEqual(changeBrief(null, blank, (f) => ({ ...f, rows: [...f.rows, blankRow()] })), null);
});

test("a phrase that arrives after the form is gone joins the stored notes", () => {
	const store = memory().open();
	const saved = briefFields(brief());
	store.set(KEY, edit(saved, (f) => ({ ...f, title: "New title" })));
	store.set(KEY, changeBrief(store.get(KEY), saved, (f) => addToNotes(f, "Use the canoe story.")));
	const value = parseBrief(store.get(KEY), saved)!.value;
	assert.equal(value.title, "New title");
	assert.equal(value.notes, "Be honest. Use the canoe story.");
});

test("what was not touched follows the saved brief", () => {
	const raw = edit(briefFields(brief({ criteriaResearch: true })), (f) => ({ ...reword(f, "q1", "One, reworded?"), title: "Mine" }));
	const now = briefFields(
		brief({
			criteria: "Leadership",
			parts: [
				{ id: "q1", prompt: "One?", limit: { unit: "words", value: 500 } },
				{ id: "q2", prompt: "Two, corrected?", limit: null },
				{ id: "q3", prompt: "Three?", limit: null },
			],
		}),
	);
	const { value, conflicts } = parseBrief(raw, now)!;
	assert.deepEqual(conflicts, []);
	assert.equal(value.title, "Mine");
	assert.equal(value.criteria, "Leadership");
	assert.equal(value.criteriaResearch, false);
	assert.deepEqual(
		value.rows.map((r) => [r.id, r.prompt, r.limitValue]),
		[
			["q1", "One, reworded?", "500"],
			["q2", "Two, corrected?", ""],
			["q3", "Three?", ""],
		],
	);
});

test("ids of questions deleted meanwhile are dropped, but not wording typed here", () => {
	const saved = briefFields(brief());
	const now = briefFields(brief({ parts: [{ id: "q1", prompt: "One?", limit: { unit: "words", value: 300 } }] }));
	const reworded = parseBrief(edit(saved, (f) => reword(f, "q2", "Two, mine?")), now)!.value.rows;
	assert.deepEqual(
		reworded.map((r) => [r.id, r.prompt]),
		[
			["q1", "One?"],
			[undefined, "Two, mine?"],
		],
	);
	const untouched = parseBrief(edit(saved, (f) => ({ ...f, title: "Mine" })), now)!.value.rows;
	assert.deepEqual(untouched.map((r) => r.id), ["q1"]);
});

test("a question removed in the form stays removed", () => {
	const saved = briefFields(brief());
	const raw = edit(saved, (f) => ({ ...f, rows: f.rows.slice(0, 1) }));
	assert.deepEqual(parseBrief(raw, saved)!.value.rows.map((r) => r.id), ["q1"]);
});

test("changes on both sides keep the person's wording and are named", () => {
	const raw = edit(briefFields(brief()), (f) => ({ ...reword(f, "q2", "Mine?"), title: "Mine" }));
	const now = briefFields(brief({ title: "Theirs", parts: [brief().parts[0]!, { id: "q2", prompt: "Theirs?", limit: null }] }));
	const { value, conflicts } = parseBrief(raw, now)!;
	assert.equal(value.title, "Mine");
	assert.equal(value.rows[1]!.prompt, "Mine?");
	assert.deepEqual(conflicts, ["title", "question 2"]);
});

test("a stored form that can't be read is ignored", () => {
	const saved = briefFields();
	for (const raw of [null, "", "not json", "null", "{}", '{"base":{},"value":{"rows":1}}']) assert.equal(parseBrief(raw, saved), null);
	const odd = parseBrief('{"base":{"rows":[]},"value":{"title":4,"rows":[null,{"prompt":"Why?"}]}}', saved)!;
	assert.deepEqual(odd.value.rows, [{ prompt: "Why?", limitValue: "", limitUnit: "words" }]);
	assert.equal(odd.value.title, "");
});
