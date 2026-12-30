import assert from "node:assert/strict";
import { test } from "node:test";
import { toForm, toInput } from "@/lib/experience-form";
import { isSorting, restoreText, savedNotice, unreadableText, unsortedCount, uploadEach, type UploadItem } from "@/lib/notes";
import { ExperienceSchema, type Extraction, type RestoreResult } from "@/lib/types";

const note = (status: Extraction["status"], over: Partial<Extraction> = {}, queued = false) => ({
	queued,
	extraction: { status, error: "", warning: "", experienceIds: [], at: "", model: "", ...over },
});

test("the notice for a saved note follows its sorting, and says when it failed", () => {
	assert.match(savedNotice(note("pending", {}, true)).text, /Sorting it/);
	assert.match(savedNotice(note("running")).text, /Sorting it/);
	assert.equal(savedNotice(note("done", { experienceIds: ["a", "b"] })).text, "Saved and sorted into 2 experiences.");
	const failed = savedNotice(note("failed", { error: "Add an Anthropic API key in Settings." }));
	assert.equal(failed.tone, "error");
	assert.match(failed.text, /note is saved.*Add an Anthropic API key/);
});

test("only notes nothing is working on count as unsorted", () => {
	const list = [note("pending"), note("failed"), note("pending", {}, true), note("running"), note("done")];
	assert.equal(unsortedCount(list), 2);
	assert.equal(list.filter(isSorting).length, 2);
});

test("each file is uploaded on its own; a bad one is named and kept", async () => {
	const files = [new File(["a"], "a.txt"), new File(["b"], "bad.pdf"), new File(["c"], "c.txt")];
	const sent: string[] = [];
	const items = new Map<string, UploadItem | null>();
	const done = await uploadEach(
		files,
		async (file) => {
			assert.equal(items.get(file.name)?.status, "uploading");
			sent.push(file.name);
			if (file.name === "bad.pdf") throw new Error("That PDF couldn't be read.");
		},
		(file, item) => items.set(file.name, item),
	);
	assert.equal(done, 2);
	assert.deepEqual(sent, ["a.txt", "bad.pdf", "c.txt"]);
	assert.equal(items.get("a.txt"), null);
	assert.equal(items.get("bad.pdf")?.status, "failed");
	assert.equal(items.get("bad.pdf")?.error, "bad.pdf: That PDF couldn't be read.");
});

test("damaged files and restores are described in words", () => {
	assert.equal(unreadableText([]), "");
	assert.match(unreadableText(["experiences/exp_1.json"]), /^1 file .*experiences\/exp_1\.json$/);
	const none = { added: 0, skipped: 0, invalid: 0 };
	const result: RestoreResult = { entries: { added: 2, skipped: 1, invalid: 0 }, experiences: none, essays: { added: 1, skipped: 0, invalid: 1 }, interviewQuestionsAdded: 0, profileRestored: true, settingsRestored: false };
	assert.equal(restoreText(result, 0), "Restored 2 notes, 1 essay and your profile. 1 item already here, left as it is. 1 item in the file could not be read and was left out.");
	assert.match(restoreText({ ...result, entries: none, essays: none, profileRestored: false }, 3), /^Nothing new.*without 3 damaged files\.$/);
});

test("saving one field leaves lists that were not touched exactly as stored", () => {
	const stored = ExperienceSchema.parse({ id: "exp_1", title: "Lab", category: "work", createdAt: "", updatedAt: "", skills: ["Research (lab, field)"], quotes: ["One\nTwo"], people: ["Ana"] });
	const form = toForm(stored);
	const same = toInput({ ...form, title: "Lab work" }, stored);
	assert.equal(same.title, "Lab work");
	assert.deepEqual(same.skills, stored.skills);
	assert.deepEqual(same.quotes, stored.quotes);
	assert.deepEqual(toInput({ ...form, people: "Ana\n Bo \n" }, stored).people, ["Ana", "Bo"]);
	assert.equal(toInput(toForm()).category, "other");
});
