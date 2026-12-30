import { appendText } from "./text";

/* Text that has not been saved to the server yet: unsent notes and messages,
 * and unsaved edits to records. It is kept per key, mirrored to localStorage,
 * and outlives the page that shows it, so a phrase transcribed after the
 * person moved to another page still has somewhere to go. */

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

export class DraftStore {
	/* What this tab holds wins over localStorage: another tab on the same page
	 * must not swap the text under the person typing, and a full or blocked
	 * storage must not lose it. */
	private held = new Map<string, string | null>();
	private listeners = new Map<string, Set<() => void>>();

	constructor(private storage: () => Storage) {}

	get(key: string): string | null {
		const held = this.held.get(key);
		if (held !== undefined) return held;
		let value: string | null = null;
		try {
			value = this.storage().getItem(key);
		} catch {
			// storage unavailable
		}
		this.held.set(key, value);
		return value;
	}

	set(key: string, value: string | null): void {
		this.held.set(key, value || null);
		try {
			if (value) this.storage().setItem(key, value);
			else this.storage().removeItem(key);
		} catch {
			// storage unavailable or full: kept in this tab only
		}
		for (const listener of this.listeners.get(key) ?? []) listener();
	}

	subscribe(key: string, listener: () => void): () => void {
		const set = this.listeners.get(key) ?? new Set();
		this.listeners.set(key, set);
		set.add(listener);
		return () => {
			set.delete(listener);
		};
	}
}

export const drafts = new DraftStore(() => window.localStorage);

/** A field that has left the screen went from `before` to `after`. Adds what
 *  that appended to the draft as it is now, which may have been edited since. */
export function carryLate(current: string, before: string, after: string): string {
	if (current === before) return after;
	return appendText(current, after.startsWith(before) ? after.slice(before.length) : after);
}

/** What is left in a box once `submitted` has been saved: anything added
 *  meanwhile stays. Text changed in the middle is kept whole. */
export function withoutSubmitted(current: string, submitted: string): string {
	return current.startsWith(submitted) ? current.slice(submitted.length).trimStart() : current;
}

/* ---------- the note being written on Capture ---------- */

export interface CaptureDraft {
	text: string;
	prompt: string;
	interviewQuestionId: string | null;
	dictated: boolean;
}

export const EMPTY_CAPTURE: CaptureDraft = { text: "", prompt: "", interviewQuestionId: null, dictated: false };

export function parseCapture(raw: string | null): CaptureDraft {
	try {
		return raw ? { ...EMPTY_CAPTURE, ...(JSON.parse(raw) as Partial<CaptureDraft>) } : EMPTY_CAPTURE;
	} catch {
		return EMPTY_CAPTURE;
	}
}

export function storedCapture(draft: CaptureDraft): string | null {
	return draft.text || draft.prompt ? JSON.stringify(draft) : null;
}

export function addPhrase(draft: CaptureDraft, phrase: string): CaptureDraft {
	return { ...draft, text: appendText(draft.text, phrase), dictated: true };
}

/** The draft after `submitted` was saved as a note. */
export function afterCaptureSaved(current: CaptureDraft, submitted: CaptureDraft): CaptureDraft {
	const text = withoutSubmitted(current.text, submitted.text);
	// A prompt chosen while the note was being saved belongs to the next one.
	if (current.prompt !== submitted.prompt || current.interviewQuestionId !== submitted.interviewQuestionId) return { ...current, text };
	return text ? { ...current, text, prompt: "", interviewQuestionId: null } : EMPTY_CAPTURE;
}

/** Puts a discarded note back, ahead of anything started since. */
export function undoDiscard(current: CaptureDraft, discarded: CaptureDraft): CaptureDraft {
	if (!current.text.trim()) return current.prompt && !discarded.prompt ? { ...discarded, prompt: current.prompt, interviewQuestionId: current.interviewQuestionId } : discarded;
	return {
		text: `${discarded.text.trimEnd()}\n\n${current.text}`,
		prompt: discarded.prompt || current.prompt,
		interviewQuestionId: discarded.prompt ? discarded.interviewQuestionId : current.interviewQuestionId,
		dictated: discarded.dictated || current.dictated,
	};
}

/* ---------- unsaved edits to a record ---------- */

/** A form's fields as text. Lists are edited as joined text. */
export type Fields = Record<string, string>;

export interface RecordEdit<T extends Fields> {
	/** The record's updatedAt when the edit began. */
	version: string;
	/** Its fields then, so later changes by others can be told from the person's own. */
	base: T;
	value: T;
}

export function sameFields(a: Fields, b: Fields): boolean {
	return Object.keys({ ...a, ...b }).every((k) => a[k] === b[k]);
}

/** Reads a stored edit; null when there is none or it does not fit the form. */
export function parseEdit<T extends Fields>(raw: string | null, saved: T): RecordEdit<T> | null {
	if (!raw) return null;
	const fit = (fields: unknown): T | null => {
		if (!fields || typeof fields !== "object") return null;
		const out: Fields = { ...saved };
		for (const key of Object.keys(saved)) {
			const v = (fields as Fields)[key];
			if (typeof v === "string") out[key] = v;
		}
		return out as T;
	};
	try {
		const data = JSON.parse(raw) as { version?: unknown; base?: unknown; value?: unknown } | null;
		const base = fit(data?.base);
		const value = fit(data?.value);
		return base && value && typeof data?.version === "string" ? { version: data.version, base, value } : null;
	} catch {
		return null;
	}
}

/** What to store: nothing once the form says what the edit started from. */
export function storedEdit<T extends Fields>(edit: RecordEdit<T>): string | null {
	return sameFields(edit.base, edit.value) ? null : JSON.stringify(edit);
}

/** The edit after `submitted` was saved as `saved`: only typing done meanwhile is left. */
export function afterEditSaved<T extends Fields>(edit: RecordEdit<T>, submitted: T, saved: T, version: string): RecordEdit<T> {
	if (sameFields(edit.value, submitted)) return { version, base: saved, value: saved };
	const value: Fields = { ...saved };
	for (const key of Object.keys(saved)) if (edit.value[key] !== submitted[key]) value[key] = edit.value[key]!;
	return { version, base: saved, value: value as T };
}

const items = (text: string, separator: string) =>
	text
		.split(separator)
		.map((s) => s.trim())
		.filter(Boolean);

/** Combines the person's edits with a newer record. Fields only one side
 *  changed take that change. Where both did, text added at the end and new list
 *  items are kept from both; anything else keeps the person's wording and is
 *  named in `conflicts`. `lists` maps list fields to their separator. */
export function mergeEdits<T extends Fields>(base: T, mine: T, theirs: T, lists: Partial<Record<keyof T, string>> = {}): { value: T; conflicts: (keyof T)[] } {
	const value: Fields = { ...theirs };
	const conflicts: (keyof T)[] = [];
	for (const key of Object.keys(theirs) as (keyof T & string)[]) {
		const [b, m, t] = [base[key]!, mine[key]!, theirs[key]!];
		if (m === b || m === t) continue;
		value[key] = m;
		if (t === b) continue;
		const separator = lists[key];
		if (separator) {
			const known = new Set([...items(b, separator), ...items(m, separator)].map((s) => s.toLowerCase()));
			const added = items(t, separator).filter((s) => !known.has(s.toLowerCase()));
			value[key] = [...items(m, separator), ...added].join(separator === "," ? ", " : separator);
		} else if (b && t.startsWith(b)) {
			value[key] = `${m.trimEnd()}${m.trim() ? t.slice(b.length) : t.slice(b.length).trimStart()}`;
		} else {
			conflicts.push(key);
		}
	}
	return { value: value as T, conflicts };
}
