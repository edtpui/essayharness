import { mergeEdits } from "./drafts";
import { appendText } from "./text";
import type { BriefPartInput, EssayBriefInput, EssayPart, Limit } from "./types";

/** A question in the brief form: only its wording for a new application, with
 *  its plan, answers and drafts when editing. */
export type BriefPart = BriefPartInput & Partial<Pick<EssayPart, "plan" | "questions" | "versions">>;

/** What would be lost with a question, or "" when nothing would. */
export function describeWork(part: BriefPart): string {
	const answers = part.questions?.filter((q) => q.status === "answered").length ?? 0;
	const drafts = part.versions?.length ?? 0;
	const some = (n: number, noun: string) => (n ? `${n} ${noun}${n === 1 ? "" : "s"}` : "");
	const items = [part.plan ? "its plan" : "", some(answers, "answer"), some(drafts, "draft")].filter(Boolean);
	return items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "");
}

/** Saved questions missing from the form whose loss the applicant hasn't agreed to yet. */
export function unconfirmedRemovals(saved: BriefPart[], keptIds: (string | undefined)[], confirmed: string[]): { id: string; number: number; work: string }[] {
	return saved.flatMap((part, i) => {
		const work = describeWork(part);
		return part.id && work && !keptIds.includes(part.id) && !confirmed.includes(part.id) ? [{ id: part.id, number: i + 1, work }] : [];
	});
}

/* ---------- a brief being filled in, before it is saved ---------- */

/** One question's row in the form. */
export interface BriefRow {
	/** Set for a question that is already saved. */
	id?: string;
	prompt: string;
	/** As typed: digits, or "" for no limit. */
	limitValue: string;
	limitUnit: Limit["unit"];
}

export interface BriefFields {
	title: string;
	scholarship: string;
	rows: BriefRow[];
	criteria: string;
	criteriaResearch: boolean;
	notes: string;
}

export type SavedBrief = Omit<EssayBriefInput, "parts"> & { parts: BriefPart[] };

export const NEW_BRIEF_KEY = "brief-new";
export const editBriefKey = (essayId: string) => `brief-edit-${essayId}`;

export const blankRow = (): BriefRow => ({ prompt: "", limitValue: "", limitUnit: "words" });

/** The form before anything is typed: the saved brief, or blank for a new one. */
export function briefFields(saved?: SavedBrief): BriefFields {
	const rows = (saved?.parts ?? []).map((p): BriefRow => ({ id: p.id, prompt: p.prompt, limitValue: p.limit ? String(p.limit.value) : "", limitUnit: p.limit?.unit ?? "words" }));
	return {
		title: saved?.title ?? "",
		scholarship: saved?.scholarship ?? "",
		rows: rows.length ? rows : [blankRow()],
		criteria: saved?.criteria ?? "",
		criteriaResearch: saved?.criteriaResearch ?? false,
		notes: saved?.notes ?? "",
	};
}

const sameLimit = (a: BriefRow, b: BriefRow) => a.limitValue === b.limitValue && a.limitUnit === b.limitUnit;
const sameRow = (a: BriefRow, b: BriefRow) => a.id === b.id && a.prompt === b.prompt && sameLimit(a, b);

function sameBrief(a: BriefFields, b: BriefFields): boolean {
	return (
		a.title === b.title &&
		a.scholarship === b.scholarship &&
		a.criteria === b.criteria &&
		a.criteriaResearch === b.criteriaResearch &&
		a.notes === b.notes &&
		a.rows.length === b.rows.length &&
		a.rows.every((row, i) => sameRow(row, b.rows[i]!))
	);
}

/** Stored fields as the form needs them, or null when they make no sense. */
function readFields(data: unknown): BriefFields | null {
	if (!data || typeof data !== "object") return null;
	const d = data as Record<string, unknown>;
	if (!Array.isArray(d.rows)) return null;
	const text = (v: unknown) => (typeof v === "string" ? v : "");
	const rows = d.rows.flatMap((r: unknown): BriefRow[] => {
		if (!r || typeof r !== "object") return [];
		const row = r as Record<string, unknown>;
		return [
			{
				...(typeof row.id === "string" ? { id: row.id } : {}),
				prompt: text(row.prompt),
				limitValue: text(row.limitValue),
				limitUnit: row.limitUnit === "characters" ? "characters" : "words",
			},
		];
	});
	return {
		title: text(d.title),
		scholarship: text(d.scholarship),
		rows: rows.length ? rows : [blankRow()],
		criteria: text(d.criteria),
		criteriaResearch: d.criteriaResearch === true,
		notes: text(d.notes),
	};
}

const CONFLICT_NAMES = { title: "title", scholarship: "program", criteria: "criteria", notes: "notes" };

export interface BriefDraft {
	value: BriefFields;
	/** What changed both here and in the saved brief; the form keeps the person's own version. */
	conflicts: string[];
}

/** The unsaved form stored for a brief, or null when there is none. The saved
 *  brief may have changed since (the coach fills in criteria, for one), so
 *  whatever the person did not touch follows it. */
export function parseBrief(raw: string | null, saved: BriefFields): BriefDraft | null {
	if (!raw) return null;
	let base: BriefFields | null;
	let mine: BriefFields | null;
	try {
		const data = JSON.parse(raw) as { base?: unknown; value?: unknown } | null;
		base = readFields(data?.base);
		mine = readFields(data?.value);
	} catch {
		return null;
	}
	if (!base || !mine) return null;

	const texts = ({ title, scholarship, criteria, notes }: BriefFields) => ({ title, scholarship, criteria, notes });
	const merged = mergeEdits(texts(base), texts(mine), texts(saved));
	const conflicts = merged.conflicts.map((key) => CONFLICT_NAMES[key]);

	const find = (fields: BriefFields, id: string | undefined) => (id ? fields.rows.find((r) => r.id === id) : undefined);
	const rows: BriefRow[] = [];
	for (const row of mine.rows) {
		const before = find(base, row.id);
		const now = find(saved, row.id);
		if (!row.id) {
			rows.push(row);
		} else if (!now) {
			// Deleted meanwhile: only wording changed here is kept, as a new question.
			if (!before || !sameRow(row, before)) rows.push({ prompt: row.prompt, limitValue: row.limitValue, limitUnit: row.limitUnit });
		} else if (!before) {
			rows.push(row);
		} else {
			const myPrompt = row.prompt !== before.prompt;
			const myLimit = !sameLimit(row, before);
			const limit = myLimit ? row : now;
			rows.push({ id: row.id, prompt: myPrompt ? row.prompt : now.prompt, limitValue: limit.limitValue, limitUnit: limit.limitUnit });
			const promptClash = myPrompt && now.prompt !== before.prompt && now.prompt !== row.prompt;
			const limitClash = myLimit && !sameLimit(now, before) && !sameLimit(now, row);
			if (promptClash || limitClash) conflicts.push(`question ${rows.length}`);
		}
	}
	// Questions saved since the form was opened; the ones removed here stay out.
	rows.push(...saved.rows.filter((row) => row.id && !find(base, row.id) && !find(mine, row.id)));

	const value: BriefFields = {
		...merged.value,
		rows: rows.length ? rows : [blankRow()],
		criteriaResearch: mine.criteriaResearch === base.criteriaResearch ? saved.criteriaResearch : mine.criteriaResearch,
	};
	return sameBrief(value, saved) ? null : { value, conflicts };
}

/** What to store after a change to the form: nothing once it says what is saved. */
export function changeBrief(raw: string | null, saved: BriefFields, change: (fields: BriefFields) => BriefFields): string | null {
	const value = change(parseBrief(raw, saved)?.value ?? saved);
	return sameBrief(value, saved) ? null : JSON.stringify({ base: saved, value });
}

/** Adds a dictated phrase to the notes. */
export function addToNotes(fields: BriefFields, phrase: string): BriefFields {
	return { ...fields, notes: appendText(fields.notes, phrase) };
}
