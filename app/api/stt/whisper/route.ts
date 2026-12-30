import { handler, json } from "@/server/http";
import { startModelDownload, whisperStatus } from "@/server/whisper";

export const dynamic = "force-dynamic";

/* Local dictation engine status, and the on-demand model download.
 * POST starts the download in the background; GET reports progress.
 * POST { "again": true } replaces a model that is already there. */

export const GET = handler(async () => json(whisperStatus()));

export const POST = handler(async (req) => {
	const body = (await req.json().catch(() => null)) as { again?: unknown } | null;
	void startModelDownload(body?.again === true);
	return json(whisperStatus());
});
