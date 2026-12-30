import { z } from "zod";
import { hasRecords, nowIso, readJsonFile, singletonPath, updateSingleton } from "./store";

/* Whether this install has seen the first-time tour. Kept in the data folder,
 * not the browser, so it is offered once per bank and not once per browser. */

export const TOUR_OUTCOMES = ["finished", "skipped"] as const;
export const TourOutcomeSchema = z.object({ outcome: z.enum(TOUR_OUTCOMES) });
export type TourOutcome = z.infer<typeof TourOutcomeSchema>["outcome"];

const OnboardingSchema = z.object({
	tour: z.enum(TOUR_OUTCOMES).nullable().default(null),
	tourAt: z.string().default(""),
});

const fallback = () => OnboardingSchema.parse({});

/** True only for a first-time user: the tour was never closed and nothing has
 *  been saved yet, so people who already use the app are not interrupted. */
export async function shouldOfferTour(): Promise<boolean> {
	try {
		// Read directly: a damaged file means the tour was seen, so it must not be reset to "never seen".
		if ((await readJsonFile(singletonPath("onboarding"), OnboardingSchema))?.tour) return false;
		const used = await Promise.all([hasRecords("entries"), hasRecords("experiences"), hasRecords("essays")]);
		return !used.some(Boolean);
	} catch (err) {
		// The settings view carries this flag; a damaged file must not take the app down with it.
		console.error("[onboarding] could not read the tour state:", (err as Error).message);
		return false;
	}
}

export async function recordTour(outcome: TourOutcome): Promise<void> {
	await updateSingleton("onboarding", OnboardingSchema, fallback, () => ({ tour: outcome, tourAt: nowIso() }));
}
