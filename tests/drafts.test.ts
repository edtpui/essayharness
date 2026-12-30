import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DraftStore,
	EMPTY_CAPTURE,
	addPhrase,
	afterCaptureSaved,
	afterEditSaved,
	carryLate,
	mergeEdits,
	parseCapture,
	parseEdit,
	storedCapture,
	storedEdit,
	undoDiscard,
	withoutSubmitted,
} from "@/lib/drafts";

function memoryStorage(fails = false) {
	const map = new Map<string, string>();
	return {
		map,
		getItem: (k: string) => map.get(k) ?? null,
		setItem: (k: string, v: string) => {
			if (fails) throw new Error("QuotaExceededError");
			map.set(k, v);
		},
		removeItem: (k: string) => void map.delete(k),
	};
}

test("a draft is stored, announced to the page that shows it, and read back after a reload", () => {
	const storage = memoryStorage();
	const store = new DraftStore(() => storage);
	let heard = 0;
	const stop = store.subscribe("k", () => heard++);
	store.set("k", "one");
	stop();
	store.set("k", "two");
	assert.equal(heard, 1);
	assert.equal(new DraftStore(() => storage).get("k"), "two");
	store.set("k", null);
	assert.equal(storage.map.size, 0);
});

test("a full or blocked storage, or another tab, does not lose what this tab holds", () => {
	const full = new DraftStore(() => memoryStorage(true));
	full.set("k", "kept");
	assert.equal(full.get("k"), "kept");
	const blocked = new DraftStore(() => {
		throw new Error("SecurityError");
	});
	assert.equal(blocked.get("k"), null);
	blocked.set("k", "kept");
	assert.equal(blocked.get("k"), "kept");

	const storage = memoryStorage();
	const mine = new DraftStore(() => storage);
	mine.set("k", "mine");
	new DraftStore(() => storage).set("k", "theirs");
	assert.equal(mine.get("k"), "mine");
});

test("a phrase that arrives after its field left the screen is added to the draft as it is now", () => {
	assert.equal(carryLate("I went", "I went", "I went home"), "I went home");
	assert.equal(carryLate("I went. Then more.", "I went", "I went home"), "I went. Then more. home");
	assert.equal(carryLate("", "", "First words"), "First words");
	assert.equal(carryLate("Typed since", "", "First words"), "Typed since First words");
});

test("saving a note removes only the text that was saved", () => {
	assert.equal(withoutSubmitted("One. Two.", "One."), "Two.");
	assert.equal(withoutSubmitted("Changed one.", "One."), "Changed one.");

	const submitted = { text: "One.", prompt: "Why?", interviewQuestionId: "q1", dictated: true };
	assert.deepEqual(afterCaptureSaved(submitted, submitted), EMPTY_CAPTURE);
	assert.deepEqual(afterCaptureSaved(addPhrase(submitted, "Two."), submitted), { text: "Two.", prompt: "", interviewQuestionId: null, dictated: true });
	const next = { ...submitted, prompt: "Who?", interviewQuestionId: null };
	assert.deepEqual(afterCaptureSaved(next, submitted), { ...next, text: "" }, "a prompt picked meanwhile stays");
});

test("undoing a discard brings the note back ahead of anything new", () => {
	const old = { text: "Long story.", prompt: "Why?", interviewQuestionId: "q1", dictated: true };
	assert.deepEqual(undoDiscard(EMPTY_CAPTURE, old), old);
	assert.deepEqual(undoDiscard({ ...EMPTY_CAPTURE, text: "New." }, old), { ...old, text: "Long story.\n\nNew." });
});

test("a stored note survives a round trip, and a damaged one reads as empty", () => {
	const draft = { text: " ", prompt: "", interviewQuestionId: null, dictated: false };
	assert.deepEqual(parseCapture(storedCapture(draft)), draft, "a leading space can be typed");
	assert.equal(storedCapture(EMPTY_CAPTURE), null);
	assert.deepEqual(parseCapture("{oops"), EMPTY_CAPTURE);
});

test("an unsaved edit is stored with what it started from, and dropped once nothing differs", () => {
	const saved = { title: "A", details: "x" };
	const edit = { version: "v1", base: saved, value: { ...saved, details: "y" } };
	assert.deepEqual(parseEdit(storedEdit(edit), saved), edit);
	assert.equal(storedEdit({ ...edit, value: saved }), null);
	assert.equal(parseEdit("{oops", saved), null);
	assert.equal(parseEdit('{"version":"v1"}', saved), null);
	const older = JSON.stringify({ version: "v1", base: { title: "A" }, value: { title: "B", gone: "z" } });
	assert.deepEqual(parseEdit(older, saved)?.value, { title: "B", details: "x" }, "a form that gained a field still reads it");
});

test("typing done while an edit is being saved is still an unsaved edit", () => {
	const base = { title: "A", details: "x" };
	const submitted = { title: "B", details: "x" };
	assert.equal(storedEdit(afterEditSaved({ version: "v1", base, value: submitted }, submitted, submitted, "v2")), null);
	assert.deepEqual(afterEditSaved({ version: "v1", base, value: { title: "B", details: "xy" } }, submitted, submitted, "v2"), {
		version: "v2",
		base: submitted,
		value: { title: "B", details: "xy" },
	});
});

test("combining edits with a newer record keeps both sides and names what clashes", () => {
	const base = { title: "Shift", role: "", details: "Old.", skills: "care", people: "Ana", outcomes: "ten" };
	const mine = { title: "Night shift", role: "", details: "Old, but better.", skills: "care, calm", people: "", outcomes: "eleven" };
	const theirs = { title: "Shift", role: "Aide", details: "Old.\n\nNew fact.", skills: "care, focus", people: "Ana\nBo", outcomes: "twelve" };
	const { value, conflicts } = mergeEdits(base, mine, theirs, { skills: ",", people: "\n" });
	assert.deepEqual(value, {
		title: "Night shift",
		role: "Aide",
		details: "Old, but better.\n\nNew fact.",
		skills: "care, calm, focus",
		people: "Bo",
		outcomes: "eleven",
	});
	assert.deepEqual(conflicts, ["outcomes"]);
});
