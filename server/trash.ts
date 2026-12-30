import { z, type ZodType } from "zod";
import { EntrySchema, EssaySchema, ExperienceSchema, type Entry, type Essay, type TrashItem } from "@/lib/types";
import { truncate } from "@/lib/text";
import { entries, essays, experiences, storedIds, updateInterview } from "./db";
import { HttpError } from "./errors";
import { mapAllQuestions, normalizeEssay } from "./parts";
import { COLLECTIONS, CorruptRecordError, assertId, dropTrashed, listTrashedIds, purgeTrash, readTrashed, type CollectionName, type Trashed } from "./store";

/** What deleting a record changed in other records, so restoring it can put that back. */
const TrashLinksSchema = z.object({
	/** A note: the experiences built from it. */
	experienceIds: z.array(z.string()).default([]),
	/** A note: the essay questions it answered and the chat messages it was saved from. */
	questions: z.array(z.object({ id: z.string(), answeredAt: z.string().nullable().default(null) })).default([]),
	messageIds: z.array(z.string()).default([]),
	interviewQuestionIds: z.array(z.string()).default([]),
	/** An essay: the notes that belonged to it. */
	entries: z.array(z.object({ id: z.string(), questionId: z.string().nullable().default(null) })).default([]),
});
export type TrashLinks = z.infer<typeof TrashLinksSchema>;

const trashed = <T>(record: ZodType<T>) =>
	z.object({ deletedAt: z.string(), record, links: TrashLinksSchema.nullable().default(null) }) as unknown as ZodType<Trashed<T> & { links: TrashLinks | null }>;

const LABELS: Record<CollectionName, string> = { entries: "note", experiences: "experience", essays: "essay" };

const NO_LINKS: TrashLinks = TrashLinksSchema.parse({});

async function take<T>(name: CollectionName, id: string, record: ZodType<T>): Promise<{ record: T; links: TrashLinks }> {
	const found = await readTrashed(name, id, trashed(record));
	if (!found) throw new HttpError(404, `That ${LABELS[name]} is no longer in the trash.`);
	return { record: found.record, links: (found.links as TrashLinks | null) ?? NO_LINKS };
}

/** Whether a linked record can be updated. A damaged one must not stop the restore halfway. */
async function canUpdate(read: Promise<unknown>): Promise<boolean> {
	try {
		return (await read) !== null;
	} catch (err) {
		if (err instanceof CorruptRecordError) return false;
		throw err;
	}
}

function assertAbsent(existing: unknown, name: CollectionName): void {
	if (existing) throw new HttpError(409, `That ${LABELS[name]} is already here.`);
}

/** Undoes a deletion, including what it changed in other records. */
export async function restoreFromTrash(name: CollectionName, id: string): Promise<unknown> {
	assertId(id);
	let restored: unknown;
	if (name === "experiences") {
		const { record } = await take(name, id, ExperienceSchema);
		assertAbsent(await experiences.get(id), name);
		await experiences.put(record);
		restored = record;
	} else if (name === "entries") {
		restored = await restoreEntry(id);
	} else {
		restored = await restoreEssay(id);
	}
	await dropTrashed(name, id);
	return restored;
}

async function restoreEntry(id: string): Promise<Entry> {
	const { record, links } = await take("entries", id, EntrySchema);
	assertAbsent(await entries.get(id), "entries");
	const essay = record.essayId ? await essays.get(record.essayId) : null;
	const entry: Entry = essay ? record : { ...record, essayId: null, questionId: null };
	await entries.put(entry);
	for (const expId of links.experienceIds) {
		if (!(await canUpdate(experiences.get(expId)))) continue;
		await experiences.update(expId, "Experience", (e) => ({ ...e, sourceEntryIds: [...new Set([...e.sourceEntryIds, id])] }));
	}
	if (essay) {
		const answeredAt = new Map(links.questions.map((q) => [q.id, q.answeredAt]));
		await essays.update(essay.id, "Essay", (e) => {
			// A question answered again since keeps its new answer.
			const answered = mapAllQuestions(e, (q) =>
				answeredAt.has(q.id) && q.status === "open" ? { ...q, status: "answered" as const, entryId: id, answeredAt: answeredAt.get(q.id) ?? null } : q,
			);
			return { ...answered, messages: answered.messages.map((m) => (links.messageIds.includes(m.id) ? { ...m, noteDeleted: false } : m)) };
		});
	}
	if (links.interviewQuestionIds.length) {
		await updateInterview((iv) => ({
			...iv,
			questions: iv.questions.map((q) =>
				links.interviewQuestionIds.includes(q.id) && q.status === "open" ? { ...q, status: "answered" as const, entryId: id } : q,
			),
		}));
	}
	return entry;
}

async function restoreEssay(id: string): Promise<Essay> {
	const { record, links } = await take("essays", id, EssaySchema);
	assertAbsent(await essays.get(id), "essays");
	const essay = withoutMissingNotes(normalizeEssay(record), await storedIds(entries));
	await essays.put(essay);
	for (const linked of links.entries) {
		if (!(await canUpdate(entries.get(linked.id)))) continue;
		await entries.update(linked.id, "Note", (e) => (e.essayId ? e : { ...e, essayId: id, questionId: linked.questionId }));
	}
	return essay;
}

/** Reopens questions and marks messages whose note is gone, as deleting the note would have. */
export function withoutMissingNotes(essay: Essay, noteIds: Set<string>): Essay {
	const missing = (entryId: string | null) => entryId !== null && !noteIds.has(entryId);
	const reopened = mapAllQuestions(essay, (q) => (missing(q.entryId) ? { ...q, status: "open" as const, entryId: null, answeredAt: null } : q));
	return { ...reopened, messages: reopened.messages.map((m) => (missing(m.entryId) ? { ...m, noteDeleted: true } : m)) };
}

/** What can still be restored, most recently deleted first. */
export async function listTrash(): Promise<TrashItem[]> {
	await purgeTrash();
	const items: TrashItem[] = [];
	const Named = z.looseObject({ title: z.string().default(""), text: z.string().default("") });
	for (const collection of COLLECTIONS) {
		for (const id of await listTrashedIds(collection)) {
			try {
				const found = await readTrashed(collection, id, trashed(Named));
				if (found) items.push({ collection, id, title: found.record.title || truncate(found.record.text, 80), deletedAt: found.deletedAt });
			} catch (err) {
				console.error(`[trash] skipping ${collection}/${id}:`, (err as Error).message);
			}
		}
	}
	return items.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}
