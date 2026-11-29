import { SettingsInputSchema, type SettingsView } from "@/lib/types";
import { credentialStatuses, getSettings, saveSettings } from "@/server/db";
import { handler, json, readBody } from "@/server/http";
import { dataDir } from "@/server/store";
import { whisperStatus } from "@/server/whisper";

export const dynamic = "force-dynamic";

async function view(): Promise<SettingsView> {
	const [settings, credentials] = await Promise.all([getSettings(), credentialStatuses()]);
	const { available, modelDownloaded } = whisperStatus();
	return { settings, credentials, dataDir: dataDir(), whisper: { available, modelDownloaded } };
}

export const GET = handler(async () => json(await view()));

export const PUT = handler(async (req: Request) => {
	const input = await readBody(req, SettingsInputSchema);
	await saveSettings(input);
	return json(await view());
});
