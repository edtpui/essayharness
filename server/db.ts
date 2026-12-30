import path from "node:path";
import { z } from "zod";
import {
	EntrySchema,
	EssaySchema,
	ExperienceSchema,
	InterviewSchema,
	ProfileSchema,
	SettingsSchema,
	type CredentialName,
	type CredentialStatus,
	type Essay,
	type Interview,
	type Profile,
	type Settings,
} from "@/lib/types";
import { CREDENTIAL_IDS, credentialEnvVar } from "@/lib/providers";
import { CorruptRecordError, collection, hasSingleton, nowIso, readJsonFile, readSingleton, setAsideFiles, singletonPath, updateSingleton, type Collection, type SingletonName } from "./store";
import { normalizeEssay } from "./parts";

export const entries = collection("entries", EntrySchema);
export const experiences = collection("experiences", ExperienceSchema);

const essaysBase = collection("essays", EssaySchema);

/** Essays are normalized on every read and write: applications with several
 *  questions carry them in `parts`, and essays saved before parts existed
 *  gain a single part folded from their legacy fields. */
export const essays: Collection<Essay> = {
	get: async (id) => {
		const essay = await essaysBase.get(id);
		return essay ? normalizeEssay(essay) : null;
	},
	require: async (id, label) => normalizeEssay(await essaysBase.require(id, label)),
	exists: (id) => essaysBase.exists(id),
	list: async () => (await essaysBase.list()).map(normalizeEssay),
	listAll: async () => {
		const { items, unreadable } = await essaysBase.listAll();
		return { items: items.map(normalizeEssay), unreadable };
	},
	put: (item) => essaysBase.put(normalizeEssay(item)),
	update: async (id, label, fn) =>
		normalizeEssay(await essaysBase.update(id, label, async (current) => fn(normalizeEssay(current)))),
	// Deleting an essay cuts its notes loose; the trash remembers which they were.
	remove: async (id) => {
		const linked = (await entries.list()).filter((e) => e.essayId === id).map((e) => ({ id: e.id, questionId: e.questionId }));
		await essaysBase.remove(id, { entries: linked });
	},
};

/** Every id in a collection. A damaged file is still there for repair, so it counts. */
export async function storedIds<T extends { id: string }>(from: Collection<T>): Promise<Set<string>> {
	const { items, unreadable } = await from.listAll();
	return new Set([...items.map((item) => item.id), ...unreadable.map((file) => path.basename(file, ".json"))]);
}

const defaultSettings = (): Settings => SettingsSchema.parse({});

/** Splits stored settings into the fields this version accepts and the names of
 *  the rest, such as a provider that only a newer version knows. */
export function salvageSettings(raw: Record<string, unknown>): { settings: Settings; rejected: string[] } {
	const kept: Record<string, unknown> = {};
	const rejected: string[] = [];
	for (const [name, field] of Object.entries(SettingsSchema.shape)) {
		const parsed = field.safeParse(raw[name]);
		if (parsed.success) kept[name] = parsed.data;
		else rejected.push(name);
	}
	return { settings: SettingsSchema.parse(kept), rejected };
}

const RawSettingsSchema = z.record(z.string(), z.unknown());
const StoredSettingsSchema = RawSettingsSchema.transform((raw) => salvageSettings(raw).settings);

export function getSettings(): Promise<Settings> {
	return readSingleton("settings", StoredSettingsSchema, defaultSettings);
}

export function hasSavedSettings(): Promise<boolean> {
	return hasSingleton("settings");
}

export function saveSettings(patch: Partial<Settings>): Promise<Settings> {
	return updateSingleton("settings", StoredSettingsSchema, defaultSettings, (current) => SettingsSchema.parse({ ...current, ...patch }));
}

const defaultProfile = (): Profile => ProfileSchema.parse({});

export function getProfile(): Promise<Profile> {
	return readSingleton("profile", ProfileSchema, defaultProfile);
}

export function saveProfile(input: Omit<Profile, "updatedAt">): Promise<Profile> {
	return updateSingleton("profile", ProfileSchema, defaultProfile, () => ({ ...input, updatedAt: nowIso() }));
}

const defaultInterview = (): Interview => InterviewSchema.parse({});

export function getInterview(): Promise<Interview> {
	return readSingleton("interview", InterviewSchema, defaultInterview);
}

export function updateInterview(fn: (current: Interview) => Interview): Promise<Interview> {
	return updateSingleton("interview", InterviewSchema, defaultInterview, fn);
}

/* API keys live in their own file so settings can be shown or exported
 * without them. The browser only ever receives a masked hint. */

const CredentialsSchema = z.record(z.string(), z.string());
type Credentials = z.infer<typeof CredentialsSchema>;

function envKey(name: CredentialName): string | undefined {
	const variable = credentialEnvVar(name);
	return variable ? process.env[variable]?.trim() || undefined : undefined;
}

function readCredentials(): Promise<Credentials> {
	return readSingleton("credentials", CredentialsSchema, () => ({}));
}

export async function getCredential(name: CredentialName): Promise<string | undefined> {
	const saved = (await readCredentials())[name]?.trim();
	if (saved) return saved;
	return envKey(name);
}

export async function setCredential(name: CredentialName, value: string | null): Promise<void> {
	await updateSingleton("credentials", CredentialsSchema, () => ({}), (current) => {
		const next: Credentials = { ...current };
		if (value && value.trim()) next[name] = value.trim();
		else delete next[name];
		return next;
	});
}

function hint(key: string): string {
	return key.length > 8 ? `…${key.slice(-4)}` : "set";
}

export async function credentialStatuses(): Promise<Record<CredentialName, CredentialStatus>> {
	const saved = await readCredentials();
	const out = {} as Record<CredentialName, CredentialStatus>;
	for (const name of CREDENTIAL_IDS) {
		const savedKey = saved[name]?.trim();
		const fromEnv = envKey(name);
		out[name] = savedKey
			? { source: "saved", hint: hint(savedKey) }
			: fromEnv
				? { source: "env", hint: `${credentialEnvVar(name)} ${hint(fromEnv)}` }
				: { source: "none", hint: "" };
	}
	return out;
}

const SETTING_LABELS: Partial<Record<string, string>> = {
	mainModel: "main model",
	extractionModel: "sorting model",
	customBaseUrl: "custom endpoint address",
	customName: "custom endpoint name",
	contextTokens: "context size",
	dictationLanguage: "dictation language",
	dictationEngine: "dictation engine",
	maxQuestions: "question limit",
};

const SET_ASIDE_NOTICE: Record<SingletonName, string> = {
	settings: "Your settings file could not be read, so default settings are in use.",
	credentials: "Your saved API keys could not be read, so please enter them again. The kept file still contains them.",
	profile: "Your \"About you\" details could not be read, so they are blank.",
	interview: "Your interview questions could not be read, so the list was started again.",
	onboarding: "",
};

/** What the person should know about stored files that could not be read. */
export async function storageNotices(): Promise<string[]> {
	const notices: string[] = [];
	for (const { name, file } of await setAsideFiles()) {
		if (SET_ASIDE_NOTICE[name]) notices.push(`${SET_ASIDE_NOTICE[name]} The old file was kept as ${file}. Move or delete it to stop seeing this message.`);
	}
	try {
		const raw = await readJsonFile(singletonPath("settings"), RawSettingsSchema);
		for (const name of raw ? salvageSettings(raw).rejected : []) {
			notices.push(`The saved ${SETTING_LABELS[name] ?? name} setting is not valid in this version, so its default is in use. Save your settings to replace it.`);
		}
	} catch (err) {
		// Set aside by the next read, which then has its own notice.
		if (!(err instanceof CorruptRecordError)) throw err;
	}
	return notices;
}
