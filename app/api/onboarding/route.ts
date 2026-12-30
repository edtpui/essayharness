import { handler, json, readBody } from "@/server/http";
import { recordTour, TourOutcomeSchema } from "@/server/onboarding";

export const dynamic = "force-dynamic";

/** Remembers that the first-time tour was finished or skipped. */
export const POST = handler(async (req: Request) => {
	const { outcome } = await readBody(req, TourOutcomeSchema);
	await recordTour(outcome);
	return json({ ok: true });
});
