import type { EntryView, RestoreResult } from "./types";

/* What Capture, the bank and Settings say about notes, uploads and backups. */

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type Sorting = Pick<EntryView, "queued" | "extraction">;

export function isSorting(entry: Sorting): boolean {
	return entry.queued || entry.extraction.status === "running";
}

export function isReviewing(entry: Pick<EntryView, "review">): boolean {
	return entry.review?.status === "pending" || entry.review?.status === "running";
}

/** Notes that are not in the bank and that nothing is working on. */
export function unsortedCount(entries: readonly Sorting[]): number {
	return entries.filter((e) => e.extraction.status !== "done" && !isSorting(e)).length;
}

export function unsortedText(n: number): string {
	return `${count(n, "note")} ${n === 1 ? "isn't" : "aren't"} in your bank yet.`;
}

/** What to say about the note saved last, as sorting goes on. */
export function savedNotice(entry: Sorting): { tone: "ok" | "error"; text: string } {
	const { status, error, experienceIds } = entry.extraction;
	if (isSorting(entry)) return { tone: "ok", text: "Saved. Sorting it into your experience bank in the background. You can keep going." };
	if (status === "done") {
		return { tone: "ok", text: experienceIds.length ? `Saved and sorted into ${count(experienceIds.length, "experience")}.` : "Saved. There was nothing in it to add to your bank." };
	}
	if (status === "failed") return { tone: "error", text: `Your note is saved, but it couldn't be sorted into your bank: ${error || "something went wrong."}` };
	return { tone: "ok", text: "Saved." };
}

/** Says which stored records are damaged, or "" when none are. `names` look like "entries/ent_1.json". */
export function unreadableText(names: readonly string[]): string {
	if (!names.length) return "";
	const [it, was] = names.length === 1 ? ["it", "is"] : ["them", "are"];
	return `${count(names.length, "file")} in your data folder could not be read, so what ${names.length === 1 ? "it holds" : "they hold"} ${was} missing here. Exports and backups leave ${it} out too: ${names.join(", ")}`;
}

export interface UploadItem {
	file: File;
	status: "ready" | "uploading" | "failed";
	error: string;
}

/** Uploads files one at a time, so one large or broken file cannot sink the
 *  others. `onItem` reports each change; null means the file is done. */
export async function uploadEach(files: readonly File[], send: (file: File) => Promise<void>, onItem: (file: File, item: UploadItem | null) => void): Promise<number> {
	let done = 0;
	for (const file of files) {
		onItem(file, { file, status: "uploading", error: "" });
		try {
			await send(file);
			done++;
			onItem(file, null);
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			onItem(file, { file, status: "failed", error: reason.startsWith(file.name) ? reason : `${file.name}: ${reason}` });
		}
	}
	return done;
}

export function restoreText(result: RestoreResult, missing: number): string {
	const kinds = [
		[result.entries, "note"],
		[result.experiences, "experience"],
		[result.essays, "essay"],
	] as const;
	const added = kinds.filter(([c]) => c.added).map(([c, name]) => count(c.added, name));
	if (result.interviewQuestionsAdded) added.push(count(result.interviewQuestionsAdded, "interview question"));
	if (result.profileRestored) added.push("your profile");
	if (result.settingsRestored) added.push("your settings");
	const skipped = kinds.reduce((n, [c]) => n + c.skipped, 0);
	const invalid = kinds.reduce((n, [c]) => n + c.invalid, 0);
	const list = added.length > 1 ? `${added.slice(0, -1).join(", ")} and ${added.at(-1)}` : added[0];
	const parts = [list ? `Restored ${list}.` : "Nothing new in that backup."];
	if (skipped) parts.push(`${count(skipped, "item")} already here, left as ${skipped === 1 ? "it is" : "they are"}.`);
	if (invalid) parts.push(`${count(invalid, "item")} in the file could not be read and ${invalid === 1 ? "was" : "were"} left out.`);
	if (missing) parts.push(`The backup was made without ${count(missing, "damaged file")}.`);
	return parts.join(" ");
}
