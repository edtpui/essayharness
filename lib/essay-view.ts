import type { ChatEvent, ChatMessage, Essay, EssayPart, Version } from "./types";

/* What the essay page shows, as plain functions: which question a running job
 * belongs to, which draft is open, unsaved edits, and where errors go. */

export type WorkKind = "chat" | "plan" | "tighten" | "audit";

/** A job started from this page, and the question it is for. */
export interface Work {
	kind: WorkKind;
	partId: string;
}

/** Unsaved text in the draft editor. */
export interface DraftEdit {
	text: string;
	saving: boolean;
	error: string | null;
}

export interface EssayView {
	essay: Essay | null;
	/** A job the server is running that this page may not have started. */
	run: { kind: string } | null;
	work: Work | null;
	status: string | null;
	/** Text being written, for work.partId only. */
	stream: string | null;
	/** The version open for each question; none means the newest. */
	picked: Record<string, string>;
	/** Unsaved edits, by question. */
	edits: Record<string, DraftEdit>;
	loadError: string | null;
	/** Kept apart from loadError, so the reload after a failed action doesn't clear its message. */
	actionError: string | null;
	chatError: string | null;
}

export const EMPTY_VIEW: EssayView = {
	essay: null,
	run: null,
	work: null,
	status: null,
	stream: null,
	picked: {},
	edits: {},
	loadError: null,
	actionError: null,
	chatError: null,
};

export type ViewAction =
	| { type: "loaded"; essay: Essay; run: { kind: string } | null }
	| { type: "loadFailed"; message: string }
	| { type: "restored"; edits: Record<string, DraftEdit> }
	| { type: "essay"; essay: Essay }
	| { type: "began"; work: Work }
	| { type: "ended" }
	| { type: "actionFailed"; message: string }
	| { type: "chat"; event: ChatEvent }
	| { type: "chatFailed"; message: string }
	| { type: "retried"; message: ChatMessage }
	| { type: "delta"; text: string }
	| { type: "wrote"; version: Version }
	| { type: "picked"; partId: string; versionId: string }
	| { type: "editChanged"; partId: string; text: string }
	| { type: "editSaving"; partId: string }
	| { type: "editSaved"; partId: string; text: string; essay: Essay }
	| { type: "editFailed"; partId: string; message: string }
	| { type: "editClosed"; partId: string };

/** Pressing Stop is not a failure. */
export function isStopped(message: string): boolean {
	return message === "Stopped.";
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
	const { [key]: _gone, ...rest } = record;
	return rest;
}

export function upsertMessage(essay: Essay, message: ChatMessage): Essay {
	const exists = essay.messages.some((m) => m.id === message.id);
	return { ...essay, messages: exists ? essay.messages.map((m) => (m.id === message.id ? message : m)) : [...essay.messages, message] };
}

/** A retried message moves to the end, and the failed reply it had is dropped. */
export function moveRetried(essay: Essay, message: ChatMessage): Essay {
	const at = essay.messages.findIndex((m) => m.id === message.id);
	const next = essay.messages[at + 1];
	const failedReply = at !== -1 && next?.role === "assistant" && next.error ? next.id : null;
	return { ...essay, messages: [...essay.messages.filter((m) => m.id !== message.id && m.id !== failedReply), message] };
}

function addVersion(essay: Essay, partId: string, version: Version): Essay {
	return {
		...essay,
		parts: essay.parts.map((p) => (p.id === partId && !p.versions.some((v) => v.id === version.id) ? { ...p, versions: [...p.versions, version] } : p)),
	};
}

function applyChat(view: EssayView, event: ChatEvent): EssayView {
	switch (event.type) {
		case "message":
			return view.essay ? { ...view, essay: upsertMessage(view.essay, event.message) } : view;
		case "status":
			return { ...view, status: event.text };
		case "delta":
			return { ...view, stream: (view.stream ?? "") + event.text };
		case "version":
			return reduceView(view, { type: "wrote", version: event.version });
		case "essay":
			return { ...view, essay: event.essay };
		case "error":
			return reduceView(view, { type: "chatFailed", message: event.message });
	}
}

export function reduceView(view: EssayView, action: ViewAction): EssayView {
	switch (action.type) {
		case "loaded":
			// Asked for before the job now running began, so it may lack what that job has added.
			if (view.work) return { ...view, loadError: null };
			return { ...view, essay: action.essay, run: action.run, loadError: null };
		case "loadFailed":
			return { ...view, loadError: action.message };
		case "restored":
			return { ...view, edits: { ...action.edits, ...view.edits } };
		case "essay":
			return { ...view, essay: action.essay, actionError: null };
		case "began":
			return { ...view, work: action.work, status: action.work.kind === "chat" ? "Sending…" : null, stream: action.work.kind === "tighten" ? "" : null, actionError: null, chatError: null };
		case "ended":
			return { ...view, work: null, status: null, stream: null };
		case "actionFailed":
			return isStopped(action.message) ? view : { ...view, actionError: action.message };
		case "chat":
			return applyChat(view, action.event);
		case "chatFailed":
			return isStopped(action.message) ? view : { ...view, chatError: action.message };
		case "retried":
			return view.essay ? { ...view, essay: moveRetried(view.essay, action.message) } : view;
		case "delta":
			return { ...view, stream: (view.stream ?? "") + action.text };
		case "wrote": {
			if (!view.essay || !view.work) return { ...view, stream: null };
			const { partId } = view.work;
			return { ...view, stream: null, essay: addVersion(view.essay, partId, action.version), picked: { ...view.picked, [partId]: action.version.id } };
		}
		case "picked":
			return { ...view, picked: { ...view.picked, [action.partId]: action.versionId } };
		case "editChanged":
			return { ...view, edits: { ...view.edits, [action.partId]: { text: action.text, saving: view.edits[action.partId]?.saving ?? false, error: null } } };
		case "editSaving": {
			const edit = view.edits[action.partId];
			return edit ? { ...view, edits: { ...view.edits, [action.partId]: { ...edit, saving: true, error: null } } } : view;
		}
		case "editSaved": {
			const edit = view.edits[action.partId];
			const saved = action.essay.parts.find((p) => p.id === action.partId)?.versions.at(-1);
			return {
				...view,
				essay: action.essay,
				picked: saved ? { ...view.picked, [action.partId]: saved.id } : view.picked,
				// Anything typed while the save was on its way is still unsaved.
				edits: edit && edit.text !== action.text ? { ...view.edits, [action.partId]: { ...edit, saving: false } } : without(view.edits, action.partId),
			};
		}
		case "editFailed": {
			const edit = view.edits[action.partId];
			return edit ? { ...view, edits: { ...view.edits, [action.partId]: { ...edit, saving: false, error: action.message } } } : view;
		}
		case "editClosed":
			return { ...view, edits: without(view.edits, action.partId) };
	}
}

/** Unsaved edits as kept in the browser while the page is closed. */
export function storedEdits(edits: Record<string, DraftEdit>): string | null {
	const texts = Object.entries(edits).map(([partId, edit]) => [partId, edit.text]);
	return texts.length ? JSON.stringify(Object.fromEntries(texts)) : null;
}

/** Those edits again, without any whose question is gone or whose text was saved after all. */
export function restoredEdits(raw: string | null, essay: Essay): Record<string, DraftEdit> {
	let texts: Record<string, unknown> = {};
	try {
		texts = (raw && (JSON.parse(raw) as Record<string, unknown> | null)) || {};
	} catch {
		// not ours, or damaged: nothing to bring back
	}
	const out: Record<string, DraftEdit> = {};
	for (const part of essay.parts) {
		const text = texts[part.id];
		if (typeof text === "string" && !part.versions.some((v) => v.text === text.trim())) out[part.id] = { text, saving: false, error: null };
	}
	return out;
}

export function shownVersion(part: EssayPart | null, picked: Record<string, string>): Version | null {
	if (!part) return null;
	return part.versions.find((v) => v.id === picked[part.id]) ?? part.versions.at(-1) ?? null;
}

/** The text being written, if it is for this question. */
export function streamFor(view: EssayView, partId: string | undefined): string | null {
	return view.work && view.work.partId === partId ? view.stream : null;
}

/** The running job the page header offers to stop. The chat box has its own
 *  Stop, and so does a draft being written on the question in view. */
export function headerRun(view: EssayView, partId: string | undefined): { kind: string; partId: string | null } | null {
	const { work, run } = view;
	if (!work) return run ? { kind: run.kind, partId: null } : null;
	if (work.kind === "chat" || (work.kind === "tighten" && work.partId === partId)) return null;
	return work;
}

/** The chat error to show by the message box, unless a message already carries it. */
export function chatNotice(error: string | null, messages: ChatMessage[]): string | null {
	return error && !messages.slice(-3).some((m) => m.error === error) ? error : null;
}

/** The applicant's message that Retry on `message` runs again, or null. */
export function retryTarget(messages: ChatMessage[], message: ChatMessage): string | null {
	const at = messages.findIndex((m) => m.id === message.id);
	if (at === -1) return null;
	// A last message with no reply was cut short, for example by closing the app.
	if (message.role === "user") return message.error || at === messages.length - 1 ? message.id : null;
	const before = messages[at - 1];
	return message.error && before?.role === "user" ? before.id : null;
}

/** What stays in the message box once `sent` is on its way: anything added since. */
export function withoutSent(current: string, sent: string): string {
	const text = current.trimStart();
	return text.startsWith(sent) ? text.slice(sent.length).trimStart() : current;
}

/** True for the first applicant message of a turn. The server repeats that
 *  message later in the turn, when the box may already hold the next one. */
export function firstAcceptance(): (event: ChatEvent) => boolean {
	let accepted = false;
	return (event) => {
		if (accepted || event.type !== "message" || event.message.role !== "user") return false;
		accepted = true;
		return true;
	};
}

export type TextRun = { text: string; marked: boolean };

/** Splits a draft into plain and marked runs for the fact check's excerpts. */
export function markExcerpts(text: string, excerpts: string[]): TextRun[] {
	const ranges: [number, number][] = [];
	for (const excerpt of excerpts) {
		const at = excerpt.trim() ? text.indexOf(excerpt) : -1;
		if (at !== -1) ranges.push([at, at + excerpt.length]);
	}
	ranges.sort((a, b) => a[0] - b[0]);
	const out: TextRun[] = [];
	let cursor = 0;
	for (const [start, end] of ranges) {
		if (start < cursor) continue;
		if (start > cursor) out.push({ text: text.slice(cursor, start), marked: false });
		out.push({ text: text.slice(start, end), marked: true });
		cursor = end;
	}
	if (cursor < text.length) out.push({ text: text.slice(cursor), marked: false });
	return out;
}
