import { handler, json } from "@/server/http";
import { startModelDownload, whisperStatus } from "@/server/whisper";

export const dynamic = "force-dynamic";

/* Local dictation engine status, and the on-demand model download.
 * POST starts the download in the background; GET reports progress. */

export const GET = handler(async () => json(whisperStatus()));

export const POST = handler(async () => {
	void startModelDownload();
	return json(whisperStatus());
});
