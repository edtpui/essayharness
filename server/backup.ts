import {
	EntrySchema,
	EssaySchema,
	ExperienceSchema,
	InterviewSchema,
	ProfileSchema,
	type Backup,
	type Interview,
	type RestoreCount,
	type RestoreResult,
} from "@/lib/types";
import type { ZodType } from "zod";
import { byCreated } from "./context";
import { fillBlankProfile, settleUnfinished } from "./bank";
import { entries, essays, experiences, getInterview, getProfile, getSettings, hasSavedSettings, salvageSettings, saveSettings, storedIds, updateInterview } from "./db";
import { normalizeEssay } from "./parts";
import { isRecordId, nowIso, type Collection } from "./store";
import { withoutMissingNotes } from "./trash";

/* A backup is everything the app has stored except API keys, spending history
 * and the trash. Restoring only adds: what is already here is never changed. */

/** A custom endpoint's address can carry a password or key of its own. */
function withoutSecrets(address: string): string {
	try {
		const url = new URL(address);
		if (!url.username && !url.password && !url.search) return address;
		url.username = url.password = url.search = "";
		return url.toString();
	} catch {
		return "";
	}
}

export async function createBackup(): Promise<Backup> {
	const [profile, interview, settings, entryList, experienceList, essayList] = await Promise.all([
		getProfile(),
		getInterview(),
		getSettings(),
		entries.listAll(),
		experiences.listAll(),
		essays.listAll(),
	]);
	return {
		app: "essayharness",
		kind: "backup",
		version: 1,
		exportedAt: nowIso(),
		profile,
		interview,
		settings: { ...settings, customBaseUrl: withoutSecrets(settings.customBaseUrl) },
		entries: byCreated(entryList.items),
		experiences: byCreated(experienceList.items),
		essays: byCreated(essayList.items),
		unreadable: [...entryList.unreadable, ...experienceList.unreadable, ...essayList.unreadable],
	};
}

async function addMissing<T extends { id: string }>(raw: unknown[], schema: ZodType<T>, into: Collection<T>, prepare: (item: T) => T): Promise<RestoreCount> {
	const count: RestoreCount = { added: 0, skipped: 0, invalid: 0 };
	for (const value of raw) {
		const parsed = schema.safeParse(value);
		if (!parsed.success || !isRecordId(parsed.data.id)) {
			count.invalid++;
			continue;
		}
		if (await into.exists(parsed.data.id)) {
			count.skipped++;
			continue;
		}
		await into.put(prepare(parsed.data));
		count.added++;
	}
	return count;
}

export async function restoreBackup(backup: Backup): Promise<RestoreResult> {
	// A note keeps its link to an essay only if that essay is here or in the file.
	const essayIds = await storedIds(essays);
	for (const raw of backup.essays) {
		const parsed = EssaySchema.safeParse(raw);
		if (parsed.success) essayIds.add(parsed.data.id);
	}
	const entryCount = await addMissing(backup.entries, EntrySchema, entries, (entry) => ({
		...entry,
		...(entry.essayId && !essayIds.has(entry.essayId) ? { essayId: null, questionId: null } : {}),
		...settleUnfinished(entry),
	}));
	const experienceCount = await addMissing(backup.experiences, ExperienceSchema, experiences, (e) => e);
	const noteIds = await storedIds(entries);
	const essayCount = await addMissing(backup.essays, EssaySchema, essays, (essay) => withoutMissingNotes(normalizeEssay(essay), noteIds));

	const profile = ProfileSchema.safeParse(backup.profile);
	const interview = InterviewSchema.safeParse(backup.interview);
	const settings = backup.settings && typeof backup.settings === "object" ? (backup.settings as Record<string, unknown>) : null;
	const settingsRestored = settings !== null && !(await hasSavedSettings());
	if (settingsRestored) await saveSettings(salvageSettings(settings).settings);
	return {
		entries: entryCount,
		experiences: experienceCount,
		essays: essayCount,
		interviewQuestionsAdded: interview.success ? await addInterviewQuestions(interview.data, noteIds) : 0,
		profileRestored: profile.success && (await fillBlankProfile(profile.data)),
		settingsRestored,
	};
}

async function addInterviewQuestions(from: Interview, noteIds: Set<string>): Promise<number> {
	const have = new Set((await getInterview()).questions.map((q) => q.id));
	const missing = from.questions
		.filter((q) => !have.has(q.id))
		.map((q) => (q.entryId && !noteIds.has(q.entryId) ? { ...q, status: "open" as const, entryId: null } : q));
	if (missing.length) {
		await updateInterview((iv) => ({ createdAt: iv.createdAt || from.createdAt, model: iv.model || from.model, questions: [...iv.questions, ...missing] }));
	}
	return missing.length;
}
