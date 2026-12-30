import {
	CONTRIBUTION_FIELDS,
	EntrySchema,
	ExperienceSchema,
	type BankExport,
	type BankImportResult,
	type Contribution,
	type Entry,
	type EntrySource,
	type Experience,
	type ExperienceInput,
	type Profile,
	type Review,
} from "@/lib/types";
import { normalizeForMatch, truncate } from "@/lib/text";
import { entries, essays, experiences, getInterview, getProfile, getSettings, saveProfile, storedIds, updateInterview } from "./db";
import { HttpError, StaleError, errorMessage } from "./errors";
import { abortable, jobState, startJob, stopJobs } from "./jobs";
import { generateObject, resolveModel } from "./llm";
import { EXTRACT_SYSTEM, ExtractResultSchema, extractPrompt, type ExtractResult } from "./prompts";
import { budgetsFor, byCreated, renderBankIndex, renderExperience, renderNote } from "./context";
import { mapAllQuestions } from "./parts";
import type { TrashLinks } from "./trash";
import { assertId, newId, nowIso } from "./store";

export type ExtractOperation = ExtractResult["operations"][number];

const MAX_NOTE_CHARS = 80_000;

/** The most a list may hold, as in ExperienceInputSchema. */
const MAX_LIST = { skills: 50, people: 50, quotes: 30 };

/** The bank index shows the model this much of a summary; a longer one is never replaced. */
const INDEX_SUMMARY_CHARS = 300;

/* ---------- merge rules (pure, unit-tested) ---------- */

function clean(value: string): string {
	return value.replace(/\s+\n/g, "\n").trim();
}

export function uniqueList(values: string[], max = 50): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of values) {
		const value = raw.trim();
		const key = value.toLowerCase();
		if (!value || seen.has(key)) continue;
		seen.add(key);
		out.push(value);
		if (out.length >= max) break;
	}
	return out;
}

/** Adds new items to a list. Items already there always stay, even past the maximum. */
function extendList(current: string[], additions: string[], maxNew: number, max: number): string[] {
	const seen = new Set(current.map((v) => v.trim().toLowerCase()));
	const added = uniqueList(additions).filter((v) => !seen.has(v.toLowerCase()));
	return [...current, ...added.slice(0, Math.max(0, Math.min(maxNew, max - current.length)))];
}

/** A timestamp later than the previous one, so an editor can always tell that a record changed. */
function stampAfter(previous: string): string {
	const last = Date.parse(previous);
	return new Date(Number.isNaN(last) ? Date.now() : Math.max(Date.now(), last + 1)).toISOString();
}

/** A letter or digit of a script that puts spaces between words. */
const WORD_CHAR = "(?![\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Thai}])[\\p{L}\\p{N}]";

/** Matches a passage where it stands as whole words: "500" is not part of "5000" or "1,500". */
function passagePattern(passage: string): RegExp {
	const escaped = passage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const start = new RegExp(`^${WORD_CHAR}`, "u").test(passage) ? `(?<!${WORD_CHAR}|\\p{N}[.,])` : "";
	const end = new RegExp(`${WORD_CHAR}$`, "u").test(passage) ? `(?!${WORD_CHAR}|[.,]\\p{N})` : "";
	return new RegExp(`${start}${escaped}${end}`, "gu");
}

/** Whether a text already contains these words, whatever the case and punctuation. */
function says(text: string, words: string): boolean {
	// "1,500" is one number, not a 1 and a 500.
	const norm = (v: string) => normalizeForMatch(v.replace(/(?<=\p{N}),(?=\p{N})/gu, "").replace(/(?<=\p{N})\.(?=\p{N})/gu, "point"));
	const wanted = norm(words);
	return !wanted || passagePattern(wanted).test(norm(text));
}

/** Appends new text to a field unless the field already says it. */
export function appendField(current: string, addition: string): string {
	const add = clean(addition);
	if (!add) return current;
	if (says(current, add)) return current;
	return current.trim() ? `${current.trim()}\n\n${add}` : add;
}

export function isEmptyOperation(op: ExtractOperation): boolean {
	return ![op.title, op.summary, op.details, op.actions, op.outcomes, op.reflections].some((v) => v.trim());
}

export function experienceFromOperation(op: ExtractOperation, entryId: string, now: string): Experience {
	const title = clean(op.title) || truncate(clean(op.summary) || clean(op.details), 80) || "Untitled experience";
	return ExperienceSchema.parse({
		id: newId("exp"),
		title,
		category: op.category,
		timeframe: clean(op.timeframe),
		summary: clean(op.summary),
		role: clean(op.role),
		details: clean(op.details),
		actions: clean(op.actions),
		outcomes: clean(op.outcomes),
		reflections: clean(op.reflections),
		skills: uniqueList(op.skills, 20),
		people: uniqueList(op.people, 20),
		quotes: uniqueList(op.quotes, 6),
		sourceEntryIds: [entryId],
		createdAt: now,
		updatedAt: now,
	});
}

/** Merges an update into an existing experience without losing what's there:
 *  identity fields only fill blanks, narrative fields append, lists union.
 *  The fresh summary replaces only one the model saw whole (`seenSummary`). */
export function mergeOperation(current: Experience, op: ExtractOperation, entryId: string, now: string, seenSummary = current.summary): Experience {
	const summarySeen = current.summary === seenSummary && current.summary.length <= INDEX_SUMMARY_CHARS;
	return {
		...current,
		title: current.title.trim() ? current.title : clean(op.title) || current.title,
		timeframe: current.timeframe.trim() ? current.timeframe : clean(op.timeframe),
		role: current.role.trim() ? current.role : clean(op.role),
		summary: (summarySeen && clean(op.summary)) || current.summary,
		details: appendField(current.details, op.details),
		actions: appendField(current.actions, op.actions),
		outcomes: appendField(current.outcomes, op.outcomes),
		reflections: appendField(current.reflections, op.reflections),
		skills: extendList(current.skills, op.skills, 20, MAX_LIST.skills),
		people: extendList(current.people, op.people, 20, MAX_LIST.people),
		quotes: extendList(current.quotes, op.quotes, 6, MAX_LIST.quotes),
		sourceEntryIds: uniqueList([...current.sourceEntryIds, entryId], 500),
		updatedAt: now,
	};
}

/* ---------- correcting what an earlier sort of the same note added ---------- */

const EMPTY_FIELDS = { title: "", timeframe: "", role: "", summary: "", details: "", actions: "", outcomes: "", reflections: "", skills: [], people: [], quotes: [] };

/** Which of an operation's wording ended up in the experience, and whether this
 *  note put it there or it was already said. */
export function contributionsOf(before: Omit<Experience, "id"> | typeof EMPTY_FIELDS, after: Experience, op: ExtractOperation): Contribution[] {
	const out: Contribution[] = [];
	for (const field of CONTRIBUTION_FIELDS) {
		const was = before[field];
		const is = after[field];
		if (Array.isArray(is)) {
			const had = new Set((was as string[]).map((v) => v.toLowerCase()));
			for (const raw of op[field] as string[]) {
				const text = raw.trim();
				if (had.has(text.toLowerCase())) out.push({ experienceId: after.id, field, text, added: false });
				else if (is.includes(text)) out.push({ experienceId: after.id, field, text, added: true });
			}
			continue;
		}
		const text = clean(op[field] as string);
		if (!text) continue;
		if (is !== was && is.includes(text)) out.push({ experienceId: after.id, field, text, added: true });
		else if (says(is, text)) out.push({ experienceId: after.id, field, text, added: false });
	}
	return out;
}

/** Swaps a passage for another wherever it stands as whole words. Null when it isn't there. */
function replacePassage(text: string, passage: string, next: string): string | null {
	const replaced = text.replace(passagePattern(passage), () => next);
	return replaced === text ? null : replaced;
}

type Replacement = NonNullable<ExtractOperation["replacements"]>[number];

/** Corrected wording for a field whose outdated wording has to stay. */
export interface Correction {
	field: Contribution["field"];
	text: string;
}

const PROSE_FIELDS: readonly string[] = ["summary", "details", "actions", "outcomes", "reflections"];

/** The whole sentence as corrected: "500" alone would say nothing beside "Raised 5000 dollars." */
function correctedSentence(current: Experience, { field, outdated, corrected }: Replacement, own: Contribution[]): string {
	const passage = outdated.trim();
	const next = clean(corrected);
	const texts = [...own.filter((c) => c.experienceId === current.id && c.field === field).map((c) => c.text), ...[current[field]].flat()];
	for (const text of texts) {
		for (const part of [...text.split(/(?<=[.!?])\s+|(?<=[。！？])|\n+/u), text]) {
			const sentence = replacePassage(part, passage, next);
			if (sentence !== null) return clean(sentence);
		}
	}
	return PROSE_FIELDS.includes(field) && next.split(/\s+/).length < 4 ? `Correction: ${next}, not ${passage}.` : next;
}

/** Applies the corrections in an operation, but only inside wording this note
 *  added, still standing as it was written, that no other note also says.
 *  The rest come back as `refused`, to be added beside the wording that stays. */
export function applyReplacements(
	current: Experience,
	op: ExtractOperation,
	own: Contribution[],
	others: Contribution[],
): { experience: Experience; own: Contribution[]; refused: Correction[] } {
	let experience = current;
	let mine = own;
	const refused: Correction[] = [];
	for (const replacement of op.replacements ?? []) {
		const { field, outdated, corrected } = replacement;
		const passage = outdated.trim();
		const next = clean(corrected);
		if (!passage || !next || passage === next) continue;
		const here = (c: Contribution) => c.experienceId === current.id && c.field === field;
		const shared = others.some((c) => here(c) && says(c.text, passage));
		let applied = false;
		for (const source of shared ? [] : mine.filter((c) => here(c) && c.added)) {
			const text = replacePassage(source.text, passage, next);
			if (text === null) continue;
			const value = experience[field];
			const swapped = Array.isArray(value)
				? value.includes(source.text)
					? [...new Set(value.map((v) => (v === source.text ? text : v)))]
					: null
				: replacePassage(value, source.text, text);
			if (swapped === null) continue;
			experience = { ...experience, [field]: swapped };
			mine = mine.map((c) => (c === source ? { ...c, text } : c));
			applied = true;
		}
		if (!applied) refused.push({ field, text: correctedSentence(experience, replacement, mine) });
	}
	return { experience, own: mine, refused };
}

const CORRECTION_LABELS: Partial<Record<Contribution["field"], string>> = {
	title: "Title",
	timeframe: "Timeframe",
	role: "Role",
	skills: "Shows",
	people: "People",
	quotes: "In my words",
};

/** Adds corrected wording next to wording that could not be replaced, so the
 *  corrected fact is never missing. Fields that hold one value, and full lists,
 *  pass it on to the details. */
export function addCorrections(current: Experience, corrections: Correction[]): { experience: Experience; added: Contribution[] } {
	let experience = current;
	const added: Contribution[] = [];
	for (const { field, text } of corrections) {
		const value = experience[field];
		if (Array.isArray(value)) {
			const extended = extendList(value, [text], 1, MAX_LIST[field as keyof typeof MAX_LIST]);
			if (extended.length > value.length) {
				experience = { ...experience, [field]: extended };
				added.push({ experienceId: current.id, field, text, added: true });
				continue;
			}
			if (value.some((v) => v.trim().toLowerCase() === text.toLowerCase())) continue;
		} else if (says(value, text)) {
			continue;
		}
		const home = field === "actions" || field === "outcomes" || field === "reflections" ? field : "details";
		const label = CORRECTION_LABELS[field];
		const line = label ? `${label}: ${text}` : text;
		const appended = appendField(experience[home], line);
		if (appended === experience[home]) continue;
		experience = { ...experience, [home]: appended };
		added.push({ experienceId: current.id, field: home, text: line, added: true });
	}
	return { experience, added };
}

/** What a note is known to have added to an experience. Notes sorted before
 *  this was recorded count only when they are the sole source of an experience
 *  that has not changed since it was created. */
function ownContributions(entry: Entry, exp: Experience): Contribution[] {
	const recorded = entry.contributions.filter((c) => c.experienceId === exp.id);
	const untouched = exp.createdAt === exp.updatedAt && exp.sourceEntryIds.length === 1 && exp.sourceEntryIds[0] === entry.id;
	if (recorded.length || !untouched) return recorded;
	return CONTRIBUTION_FIELDS.flatMap((field) =>
		[exp[field]].flat().filter(Boolean).map((text) => ({ experienceId: exp.id, field, text, added: true })),
	);
}

function dedupeContributions(list: Contribution[]): Contribution[] {
	const byKey = new Map<string, Contribution>();
	for (const c of list) {
		const key = JSON.stringify([c.experienceId, c.field, c.text]);
		if (!byKey.has(key)) byKey.set(key, c);
	}
	return [...byKey.values()];
}

/** `bank` is what the model could choose from; it saw a summary only for those in `summarized`. */
async function applyOperations(entry: Entry, operations: ExtractOperation[], bank: Experience[], summarized: ReadonlySet<string>): Promise<{ touched: Experience[]; contributions: Contribution[] }> {
	const entryId = entry.id;
	const known = new Map(bank.map((e) => [e.id, e]));
	const touched = new Map<string, Experience>();
	const now = nowIso();
	const others = operations.some((op) => op.replacements?.length)
		? (await entries.list()).filter((e) => e.id !== entryId).flatMap((e) => e.contributions)
		: [];
	let contributions = entry.contributions;
	for (const op of operations) {
		const seen = op.action === "update" ? known.get(op.experienceId) : undefined;
		if (seen) {
			try {
				// Re-read under the record lock so a concurrent manual edit is merged into, not overwritten.
				let made: Contribution[] = [];
				const updated = await experiences.update(op.experienceId, "Experience", (cur) => {
					const { experience, own, refused } = applyReplacements(cur, op, ownContributions({ ...entry, contributions }, cur), others);
					// An earlier operation in this run may have refreshed the summary the model saw.
					// One it never saw is only filled in when blank.
					const seenSummary = summarized.has(cur.id) ? (touched.get(cur.id) ?? seen).summary : "";
					const merged = mergeOperation(experience, op, entryId, stampAfter(cur.updatedAt), cur.summary === seenSummary ? experience.summary : seenSummary);
					const corrected = addCorrections(merged, refused);
					made = [...own, ...contributionsOf(experience, merged, op), ...corrected.added];
					return corrected.experience;
				});
				contributions = [...contributions.filter((c) => c.experienceId !== updated.id), ...made];
				touched.set(updated.id, updated);
				continue;
			} catch (err) {
				if (!(err instanceof HttpError && err.status === 404)) throw err;
				// Deleted meanwhile: keep the information as a new experience.
			}
		}
		if (isEmptyOperation(op)) continue;
		const created = experienceFromOperation(op, entryId, now);
		await experiences.put(created);
		touched.set(created.id, created);
		contributions = [...contributions, ...contributionsOf(EMPTY_FIELDS, created, op)];
	}
	return { touched: [...touched.values()], contributions: dedupeContributions(contributions) };
}

/* ---------- notes ---------- */

export interface NewEntryInput {
	text: string;
	source: EntrySource;
	title?: string;
	prompt?: string;
	essayId?: string | null;
	questionId?: string | null;
	interviewQuestionId?: string | null;
	writingSample?: boolean;
	review?: Review;
}

export async function createEntry(input: NewEntryInput): Promise<Entry> {
	const text = input.text.trim();
	if (!text) throw new HttpError(400, "There's nothing to save yet.");
	if (text.length > MAX_NOTE_CHARS) {
		throw new HttpError(413, `That note is ${text.length.toLocaleString()} characters; the limit is ${MAX_NOTE_CHARS.toLocaleString()}. Split it into parts.`);
	}

	let prompt = input.prompt?.trim() ?? "";
	if (input.essayId) {
		assertId(input.essayId);
		const essay = await essays.require(input.essayId, "Essay");
		if (input.questionId) {
			const question = essay.parts.flatMap((p) => p.questions).find((q) => q.id === input.questionId);
			if (!question) throw new HttpError(404, "Question not found");
			prompt ||= question.question;
		}
	}
	if (input.interviewQuestionId) {
		const question = (await getInterview()).questions.find((q) => q.id === input.interviewQuestionId);
		if (!question) throw new HttpError(404, "Interview question not found");
		prompt ||= question.question;
	}

	const now = nowIso();
	const entry: Entry = EntrySchema.parse({
		id: newId("ent"),
		createdAt: now,
		updatedAt: now,
		source: input.source,
		title: input.title?.trim() ?? "",
		prompt,
		text,
		essayId: input.essayId ?? null,
		questionId: input.essayId ? (input.questionId ?? null) : null,
		interviewQuestionId: input.interviewQuestionId ?? null,
		writingSample: input.writingSample ?? false,
		extraction: { status: "pending" },
		review: input.review ?? null,
	});
	await entries.put(entry);

	if (input.essayId && input.questionId) {
		await essays.update(input.essayId, "Essay", (e) => ({
			...mapAllQuestions(e, (q) =>
				q.id === input.questionId ? { ...q, status: "answered" as const, entryId: entry.id, answeredAt: now } : q,
			),
			updatedAt: now,
		}));
	}
	if (input.interviewQuestionId) {
		await updateInterview((iv) => ({
			...iv,
			questions: iv.questions.map((q) =>
				q.id === input.interviewQuestionId ? { ...q, status: "answered" as const, entryId: entry.id } : q,
			),
		}));
	}
	return entry;
}

/** Sorts one note into the bank. Never throws for a model failure: the note
 *  stays saved with status "failed" and the reason, so it can be retried. */
export async function extractEntry(id: string): Promise<{ entry: Entry; experiences: Experience[] }> {
	assertId(id);
	return startJob("extraction", id, (signal) => sortNote(id, signal), async () => ({ entry: await markDequeued(id), experiences: [] }));
}

/** Queues a note for sorting without waiting for it. Asking twice is harmless. */
export async function queueSort(id: string): Promise<Entry> {
	const entry = await entries.require(id, "Note");
	if (!jobState("extraction", id)) {
		void extractEntry(id).catch((err) => console.error(`[extract] ${id}:`, errorMessage(err)));
	}
	return entry;
}

/** Queues every note that is not in the bank yet, oldest first, and returns how many were added. */
export async function queueUnsorted(): Promise<number> {
	let queued = 0;
	for (const { id } of byCreated(await entries.list()).filter((e) => e.extraction.status !== "done")) {
		// Read again: a sort may have finished while the other notes were being read.
		if (jobState("extraction", id)) continue;
		const entry = await entries.get(id);
		if (!entry || entry.extraction.status === "done" || jobState("extraction", id)) continue;
		await queueSort(id);
		queued++;
	}
	return queued;
}

/** Stopped before its turn: a note sorted earlier keeps that result, a new one can be retried. */
function markDequeued(id: string): Promise<Entry> {
	return entries.update(id, "Note", (e) =>
		e.extraction.status === "pending" ? { ...e, extraction: { ...e.extraction, status: "failed", error: "Stopped.", at: nowIso() } } : e,
	);
}

function renderAlreadySorted(made: Experience[]): string {
	if (!made.length) return "";
	return `<already_sorted note="What an earlier version of this note was sorted into, in full">\n${made.map(renderExperience).join("\n\n")}\n</already_sorted>`;
}

/** The bank index, cut to titles and then to the newest ones when the context
 *  size cannot hold it beside the `rest` of the request. `made` is sent in full
 *  separately, so a shortened index leaves it out. */
export function fitBankIndex(
	bank: Experience[],
	made: Experience[],
	contextTokens: number | null,
	rest: number,
): { text: string; summarized: Set<string>; warning: string } {
	const text = renderBankIndex(bank);
	const all = { text, summarized: new Set(bank.map((e) => e.id)), warning: "" };
	if (!contextTokens) return all;
	const budgets = budgetsFor(contextTokens);
	const budget = Math.min(budgets.bank, budgets.bank + budgets.conversation + budgets.history - rest);
	if (text.length <= budget) return all;
	const summarized = new Set(made.map((e) => e.id));
	const others = byCreated(bank).filter((e) => !summarized.has(e.id));
	const lines: string[] = [];
	let used = 0;
	for (const e of [...others].reverse()) {
		const line = `[${e.id}] ${truncate(e.title, 80)}`;
		if (used + line.length + 1 > budget) break;
		used += line.length + 1;
		lines.unshift(line);
	}
	const left = others.length - lines.length;
	return {
		text: `<bank_index note="Shortened to fit: titles only${left ? `, and ${left} older experiences are not listed` : ""}">\n${lines.join("\n") || "(none listed)"}\n</bank_index>`,
		summarized,
		warning: left
			? `The context size in Settings left room to compare this note with only ${bank.length - left} of your ${bank.length} experiences, so it may have created one you already have. If your model can use a larger context, raise the setting and sort again.`
			: "",
	};
}

async function sortNote(id: string, signal: AbortSignal): Promise<{ entry: Entry; experiences: Experience[] }> {
	const entry = await entries.update(id, "Note", (e) => ({ ...e, extraction: { ...e.extraction, status: "running", error: "", warning: "" } }));
	try {
		const [ref, settings] = await Promise.all([resolveModel("extraction"), getSettings()]);
		const bank = byCreated(await experiences.list());
		const made = bank.filter((e) => e.sourceEntryIds.includes(id) || entry.extraction.experienceIds.includes(e.id));
		const already = renderAlreadySorted(made);
		const note = renderNote(entry);
		const index = fitBankIndex(bank, made, ref.provider === "custom" ? settings.contextTokens : null, already.length + note.length);
		const { object, model, warning = "" } = await abortable(
			signal,
			generateObject(
				ref,
				{
					task: "extract",
					essayId: entry.essayId,
					system: EXTRACT_SYSTEM,
					context: [index.text, already, note].filter(Boolean).join("\n\n"),
					prompt: extractPrompt(),
					effort: "medium",
					maxTokens: 16000,
					signal,
				},
				{ name: "extraction", schema: ExtractResultSchema },
			),
		);
		const { touched, contributions } = await applyOperations(entry, object.operations, bank, index.summarized);
		const done = await entries.update(id, "Note", (e) => ({
			...e,
			contributions,
			extraction: {
				status: "done",
				error: "",
				warning: [index.warning, warning].filter(Boolean).join(" "),
				// A second sort that finds nothing new does not unlink what the first one made.
				experienceIds: [...new Set([...made, ...touched].map((x) => x.id))],
				at: nowIso(),
				model,
			},
		}));
		return { entry: done, experiences: touched };
	} catch (err) {
		console.error(`[extract] ${id}:`, errorMessage(err));
		const failed = await entries.update(id, "Note", (e) => ({
			...e,
			extraction: { ...e.extraction, status: "failed", error: errorMessage(err), at: nowIso() },
		}));
		return { entry: failed, experiences: [] };
	}
}

export async function updateEntry(id: string, patch: { text?: string; writingSample?: boolean }): Promise<Entry> {
	assertId(id);
	return entries.update(id, "Note", (e) => {
		const text = patch.text?.trim();
		if (patch.text !== undefined && !text) throw new HttpError(400, "A note can't be empty. Delete it instead.");
		if (text && text.length > MAX_NOTE_CHARS) throw new HttpError(413, `Notes are limited to ${MAX_NOTE_CHARS.toLocaleString()} characters.`);
		const changed = text !== undefined && text !== e.text;
		// A queued note is read when its turn comes, so only a running sort would miss the edit.
		if (changed && jobState("extraction", id) === "running") throw new HttpError(409, "This note is being sorted. Stop it first, or wait until it is done.");
		return {
			...e,
			text: text ?? e.text,
			writingSample: patch.writingSample ?? e.writingSample,
			updatedAt: nowIso(),
			// Edited text needs sorting again; until then the bank keeps what was already extracted.
			extraction: changed ? { ...e.extraction, status: "pending" as const, error: "" } : e.extraction,
		};
	});
}

/** Deletes a note. Experiences built from it stay (they may have been edited);
 *  they only lose the link. A question it answered becomes open again. */
export async function deleteEntry(id: string): Promise<void> {
	assertId(id);
	await stopJobs(id);
	const entry = await entries.require(id, "Note");
	const linked = (await experiences.list()).filter((e) => e.sourceEntryIds.includes(id));
	const essay = entry.essayId ? await essays.get(entry.essayId) : null;
	const interviewQuestionIds = entry.interviewQuestionId
		? (await getInterview()).questions.filter((q) => q.entryId === id).map((q) => q.id)
		: [];
	const links: TrashLinks = {
		experienceIds: linked.map((e) => e.id),
		questions: essay ? essay.parts.flatMap((p) => p.questions).filter((q) => q.entryId === id).map((q) => ({ id: q.id, answeredAt: q.answeredAt })) : [],
		messageIds: essay ? essay.messages.filter((m) => m.entryId === id).map((m) => m.id) : [],
		interviewQuestionIds,
		entries: [],
	};
	await entries.remove(id, links);
	for (const exp of linked) {
		await experiences.update(exp.id, "Experience", (e) => ({ ...e, sourceEntryIds: e.sourceEntryIds.filter((s) => s !== id) }));
	}
	if (essay) {
		// Questions are found by the note they point to: one chat answer can cover several.
		// Messages keep pointing at the deleted note, which is how drafting knows to leave them out.
		await essays.update(essay.id, "Essay", (e) => {
			const reopened = mapAllQuestions(e, (q) => (q.entryId === id ? { ...q, status: "open" as const, entryId: null, answeredAt: null } : q));
			return { ...reopened, messages: reopened.messages.map((m) => (m.entryId === id ? { ...m, noteDeleted: true } : m)) };
		});
	}
	if (interviewQuestionIds.length) {
		await updateInterview((iv) => ({
			...iv,
			questions: iv.questions.map((q) => (q.entryId === id ? { ...q, status: "open" as const, entryId: null } : q)),
		}));
	}
}

/* ---------- experiences edited by hand ---------- */

export async function createExperience(input: ExperienceInput): Promise<Experience> {
	const now = nowIso();
	const exp = ExperienceSchema.parse({ ...normalizeInput(input), id: newId("exp"), sourceEntryIds: [], createdAt: now, updatedAt: now });
	await experiences.put(exp);
	return exp;
}

/** `baseUpdatedAt` is the updatedAt of the version that was edited. A sort may
 *  have added to the experience since, and this save would erase that. */
export function updateExperience(id: string, input: ExperienceInput, baseUpdatedAt?: string): Promise<Experience> {
	assertId(id);
	return experiences.update(id, "Experience", (e) => {
		if (baseUpdatedAt !== undefined && baseUpdatedAt !== e.updatedAt) {
			throw new StaleError("This experience changed while you were editing it, so your changes were not saved yet.", e);
		}
		return { ...e, ...normalizeInput(input), updatedAt: stampAfter(e.updatedAt) };
	});
}

export async function deleteExperience(id: string): Promise<void> {
	assertId(id);
	await experiences.require(id, "Experience");
	await experiences.remove(id);
}

function normalizeInput(input: ExperienceInput): ExperienceInput {
	return {
		...input,
		title: input.title.trim(),
		timeframe: input.timeframe.trim(),
		summary: input.summary.trim(),
		role: input.role.trim(),
		details: input.details.trim(),
		actions: input.actions.trim(),
		outcomes: input.outcomes.trim(),
		reflections: input.reflections.trim(),
		skills: uniqueList(input.skills),
		people: uniqueList(input.people),
		quotes: uniqueList(input.quotes, 30),
	};
}

/* ---------- bank export / import ---------- */

/** Clears work in progress from a note that arrives from a file: no job here will finish it. */
export function settleUnfinished(entry: Entry): Pick<Entry, "extraction" | "review"> {
	const unfinished = entry.review?.status === "pending" || entry.review?.status === "running";
	return {
		extraction: entry.extraction.status === "running" ? { ...entry.extraction, status: "pending" } : entry.extraction,
		review: entry.review && unfinished ? { ...entry.review, status: "failed", error: "The review was not finished. Try again." } : entry.review,
	};
}

export interface BankImportPlan {
	entriesToAdd: Entry[];
	experiencesToAdd: Experience[];
	entriesSkipped: number;
	experiencesSkipped: number;
}

/** Same shape the store accepts (server/store.ts); anything else can never
 *  be written, so it counts as skipped rather than failing the import. */
const IMPORTABLE_ID = /^[a-z]{1,4}_[a-f0-9]{12}$/;

/** Decides what an imported bank adds: anything whose id is new here, so
 *  re-importing your own export changes nothing. Notes are cut loose from
 *  the exporting install's essays and interview (those ids mean nothing
 *  here), and a note caught mid-sort goes back to pending, since nothing
 *  will ever finish that run, nor an unfinished review. Pure, unit-tested. */
export function planBankImport(bundle: BankExport, have: { entryIds: Set<string>; experienceIds: Set<string> }): BankImportPlan {
	const plan: BankImportPlan = { entriesToAdd: [], experiencesToAdd: [], entriesSkipped: 0, experiencesSkipped: 0 };
	const seenEntries = new Set<string>();
	for (const entry of bundle.entries) {
		if (!IMPORTABLE_ID.test(entry.id) || have.entryIds.has(entry.id) || seenEntries.has(entry.id)) {
			plan.entriesSkipped++;
			continue;
		}
		seenEntries.add(entry.id);
		plan.entriesToAdd.push({
			...entry,
			essayId: null,
			questionId: null,
			interviewQuestionId: null,
			...settleUnfinished(entry),
		});
	}
	const seenExperiences = new Set<string>();
	for (const exp of bundle.experiences) {
		if (!IMPORTABLE_ID.test(exp.id) || have.experienceIds.has(exp.id) || seenExperiences.has(exp.id)) {
			plan.experiencesSkipped++;
			continue;
		}
		seenExperiences.add(exp.id);
		plan.experiencesToAdd.push(exp);
	}
	return plan;
}

export async function exportBank(): Promise<BankExport> {
	const [profile, entryList, experienceList] = await Promise.all([getProfile(), entries.listAll(), experiences.listAll()]);
	return {
		app: "essayharness",
		kind: "experience-bank",
		version: 1,
		exportedAt: nowIso(),
		profile,
		entries: byCreated(entryList.items),
		experiences: byCreated(experienceList.items),
		unreadable: [...entryList.unreadable, ...experienceList.unreadable],
	};
}

/** Fills "About you" only when it is blank: an import never overwrites facts
 *  already entered on this install. */
export async function fillBlankProfile(profile: Profile): Promise<boolean> {
	const { updatedAt: _ignored, ...fields } = profile;
	const { updatedAt: _unused, ...current } = await getProfile();
	const filled = (values: string[]) => values.some((v) => v.trim());
	if (filled(Object.values(current)) || !filled(Object.values(fields))) return false;
	await saveProfile(fields);
	return true;
}

export async function importBank(bundle: BankExport): Promise<BankImportResult> {
	// Damaged files count as here: an import must not write over them.
	const [entryIds, experienceIds] = await Promise.all([storedIds(entries), storedIds(experiences)]);
	const plan = planBankImport(bundle, { entryIds, experienceIds });
	for (const entry of plan.entriesToAdd) await entries.put(entry);
	for (const exp of plan.experiencesToAdd) await experiences.put(exp);

	const profileImported = bundle.profile ? await fillBlankProfile(bundle.profile) : false;
	return {
		entriesAdded: plan.entriesToAdd.length,
		entriesSkipped: plan.entriesSkipped,
		experiencesAdded: plan.experiencesToAdd.length,
		experiencesSkipped: plan.experiencesSkipped,
		profileImported,
	};
}
