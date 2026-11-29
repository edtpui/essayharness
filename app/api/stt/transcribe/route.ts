import { getSettings } from "@/server/db";
import { HttpError } from "@/server/errors";
import { handler, json } from "@/server/http";
import { transcribePcm } from "@/server/whisper";

export const dynamic = "force-dynamic";

/* Local dictation: the browser posts one phrase of raw 16-bit mono PCM
 * (header x-sample-rate carries its rate) and gets the transcript back.
 * The audio goes only to the whisper.cpp sidecar on 127.0.0.1. */

const MAX_SEGMENT_BYTES = 32 * 1024 * 1024; // about 16 minutes at 16 kHz

export const POST = handler(async (req) => {
	const settings = await getSettings();
	if (settings.dictationEngine !== "whisper") {
		throw new HttpError(400, "Local dictation is not the selected engine. Choose it in Settings, or keep using Deepgram.");
	}
	const sampleRate = Math.min(48000, Math.max(8000, Number(req.headers.get("x-sample-rate") ?? 16000) || 16000));
	const body = Buffer.from(await req.arrayBuffer());
	if (body.length === 0) return json({ text: "" });
	if (body.length > MAX_SEGMENT_BYTES) throw new HttpError(413, "That dictation segment is too long.");
	const text = await transcribePcm(body, sampleRate, settings.dictationLanguage);
	return json({ text });
});
