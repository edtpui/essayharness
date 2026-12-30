import { SettingsInputSchema, type SettingsView } from "@/lib/types";
import { credentialStatuses, getSettings, saveSettings } from "@/server/db";
import { handler, json, readBody } from "@/server/http";
import { shouldOfferTour } from "@/server/onboarding";
import { dataDir } from "@/server/store";
import { whisperStatus } from "@/server/whisper";

export const dynamic = "force-dynamic";

async function view(): Promise<SettingsView> {
	const [settings, credentials, offerTour] = await Promise.all([getSettings(), credentialStatuses(), shouldOfferTour()]);
	const { available, modelDownloaded } = whisperStatus();
	return { settings, credentials, dataDir: dataDir(), whisper: { available, modelDownloaded }, offerTour };
}

export const GET = handler(async () => json(await view()));

export const PUT = handler(async (req: Request) => {
	const input = await readBody(req, SettingsInputSchema);
	await saveSettings(input);
	return json(await view());
});
