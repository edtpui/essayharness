import type { Entry, EntryView } from "@/lib/types";
import { extractEntry } from "./bank";
import { renderNote } from "./context";
import { entries } from "./db";
import { errorMessage } from "./errors";
import { abortable, jobState, startJob } from "./jobs";
import { generateObject, resolveModel } from "./llm";
import { REVIEW_SYSTEM, ReviewResultSchema, reviewPrompt } from "./prompts";
import { assertId, nowIso } from "./store";

/** A note as the API shows it: work that a restart interrupted reads as failed,
 *  so it can be retried instead of looking busy forever. */
export function entryView(entry: Entry): EntryView {
	const sorting = jobState("extraction", entry.id);
	const reviewing = jobState("review", entry.id);
	let { extraction, review } = entry;
	if (sorting === "queued") {
		extraction = { ...extraction, status: "pending", error: "" };
	} else if (!sorting) {
		// Uploads are always sorted at once, so one that never was lost its turn.
		const neverSorted = entry.source === "import" && extraction.status === "pending" && !extraction.at;
		if (extraction.status === "running" || neverSorted) {
			extraction = { ...extraction, status: "failed", error: "Sorting was interrupted. Try again." };
		}
	}
	if (review) {
		if (reviewing === "queued") review = { ...review, status: "pending", error: "" };
		else if (!reviewing && (review.status === "running" || review.status === "pending")) {
			review = { ...review, status: "failed", error: "The review was interrupted. Try again." };
		}
	}
	return { ...entry, extraction, review, queued: sorting === "queued" };
}

/** Reviews an uploaded document. Like sorting, a model failure is recorded on the note, not thrown. */
export async function reviewEntry(id: string, after?: Promise<unknown>): Promise<Entry> {
	assertId(id);
	const onDequeued = () =>
		entries.update(id, "Note", (e) =>
			e.review?.status === "pending" ? { ...e, review: { ...e.review, status: "failed", error: "Stopped.", at: nowIso() } } : e,
		);
	return startJob("review", id, (signal) => runReview(id, signal), onDequeued, after);
}

/** Queues a review without waiting for it. Asking twice is harmless. */
export async function queueReview(id: string): Promise<Entry> {
	// A note reviewed for the first time gets a review to show progress on.
	const entry = await entries.update(id, "Note", (e) => (e.review ? e : { ...e, review: emptyReview() }));
	if (!jobState("review", id)) {
		void reviewEntry(id).catch((err) => console.error(`[review] ${id}:`, errorMessage(err)));
	}
	return entry;
}

async function runReview(id: string, signal: AbortSignal): Promise<Entry> {
	const entry = await entries.update(id, "Note", (e) => ({ ...e, review: { ...(e.review ?? emptyReview()), status: "running" as const, error: "", warning: "" } }));
	try {
		const ref = await resolveModel("extraction");
		const { object, model, warning = "" } = await abortable(
			signal,
			generateObject(
				ref,
				{ task: "review", system: REVIEW_SYSTEM, context: renderNote(entry), prompt: reviewPrompt(), effort: "medium", maxTokens: 12000, signal },
				{ name: "document_review", schema: ReviewResultSchema },
			),
		);
		const clean = (list: string[]) => list.map((s) => s.trim()).filter(Boolean).slice(0, 6);
		return await entries.update(id, "Note", (e) => ({
			...e,
			review: {
				status: "done" as const,
				error: "",
				warning,
				kind: object.kind,
				summary: object.summary.trim(),
				strengths: clean(object.strengths),
				weaknesses: clean(object.weaknesses),
				suggestions: clean(object.suggestions),
				goodFor: clean(object.goodFor),
				at: nowIso(),
				model,
			},
		}));
	} catch (err) {
		console.error(`[review] ${id}:`, errorMessage(err));
		return await entries.update(id, "Note", (e) => ({
			...e,
			review: { ...(e.review ?? emptyReview()), status: "failed" as const, error: errorMessage(err), at: nowIso() },
		}));
	}
}

export function emptyReview() {
	return { status: "pending" as const, error: "", warning: "", kind: "other" as const, summary: "", strengths: [], weaknesses: [], suggestions: [], goodFor: [], at: "", model: "" };
}

/** Background work for an upload: add it to the bank, then review it. Both count
 *  as queued before the request returns, so neither ever looks interrupted. */
export function processUpload(id: string): void {
	const sorted = extractEntry(id);
	sorted.catch((err) => console.error(`[upload] sorting ${id}:`, errorMessage(err)));
	void reviewEntry(id, sorted).catch((err) => console.error(`[upload] reviewing ${id}:`, errorMessage(err)));
}
