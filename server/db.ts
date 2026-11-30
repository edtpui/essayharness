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
import { collection, nowIso, readSingleton, updateSingleton, type Collection } from "./store";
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
	list: async () => (await essaysBase.list()).map(normalizeEssay),
	put: (item) => essaysBase.put(normalizeEssay(item)),
	update: async (id, label, fn) =>
		normalizeEssay(await essaysBase.update(id, label, async (current) => fn(normalizeEssay(current)))),
	remove: (id) => essaysBase.remove(id),
};

const defaultSettings = (): Settings => SettingsSchema.parse({});

export function getSettings(): Promise<Settings> {
	return readSingleton("settings", SettingsSchema, defaultSettings);
}

export function saveSettings(patch: Partial<Settings>): Promise<Settings> {
	return updateSingleton("settings", SettingsSchema, defaultSettings, (current) => SettingsSchema.parse({ ...current, ...patch }));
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
