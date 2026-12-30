import { SettingsInputSchema, type SettingsView } from "@/lib/types";
import { credentialStatuses, getSettings, saveSettings, storageNotices } from "@/server/db";
import { handler, json, readBody } from "@/server/http";
import { shouldOfferTour } from "@/server/onboarding";
import { dataDir, purgeTrash } from "@/server/store";
import { whisperStatus } from "@/server/whisper";

export const dynamic = "force-dynamic";

async function view(): Promise<SettingsView> {
	const [settings, credentials, offerTour] = await Promise.all([getSettings(), credentialStatuses(), shouldOfferTour()]);
	// After the reads above, so a file they just set aside is reported at once.
	const notices = await storageNotices();
	const { available, modelDownloaded } = whisperStatus();
	return { settings, credentials, dataDir: dataDir(), whisper: { available, modelDownloaded }, offerTour, notices };
}

export const GET = handler(async () => {
	// Every visit loads the settings view, so this is where old trash gets emptied.
	await purgeTrash();
	return json(await view());
});

export const PUT = handler(async (req: Request) => {
	const input = await readBody(req, SettingsInputSchema);
	await saveSettings(input);
	return json(await view());
});
