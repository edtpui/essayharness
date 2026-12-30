/* The first-time tour: its stops, and where the card goes beside each one.
 * A stop points at an element marked data-tour="<target>" on its page. */

export interface TourStop {
	id: string;
	/** The page the stop is on. */
	path: string;
	/** The data-tour name to point at. */
	target: string;
	title: string;
	body: string;
}

export const TOUR_STOPS: TourStop[] = [
	{
		id: "capture",
		path: "/",
		target: "capture",
		title: "Tell a story",
		body: "Dictate it or type it, the way you'd tell a friend. Rambling is fine. Save the note, and it's sorted into your experience bank for you.",
	},
	{
		id: "prompts",
		path: "/",
		target: "prompts",
		title: "Not sure where to begin?",
		body: "Pick a starting point and answer it. Once you've told a few stories, Interview me asks about what your bank is still missing.",
	},
	{
		id: "upload",
		path: "/",
		target: "upload",
		title: "Bring what you've already written",
		body: "Upload past essays, stories or a résumé. Each one joins your bank and gets a review, and your own writing helps drafts sound like you.",
	},
	{
		id: "bank",
		path: "/bank",
		target: "bank",
		title: "Check the details",
		body: "Your stories land here, sorted by what they show. Fix anything that's wrong, because essays only use what's here and in your answers. Graph shows how your stories connect.",
	},
	{
		id: "essays",
		path: "/essays",
		target: "essays",
		title: "Start an application",
		body: "Paste the question and its length limit. You get angles built on your own stories, questions about anything missing, then a draft you revise in a chat. Check each program's rules on AI help before you submit.",
	},
	{
		id: "model",
		path: "/settings",
		target: "model",
		title: "Connect a writing model",
		body: "", // depends on what is already set up: see modelStopBody
	},
];

export function modelStopBody(needsKey: boolean, model: string): string {
	return needsKey
		? "Sorting, planning and drafting all need a model. Choose a provider here, then paste its key under API keys. To keep everything on this computer, choose the OpenAI-compatible endpoint and run a model with Ollama."
		: `Your writing model is ${model}. Change it here any time. You can also take this tour again from this page.`;
}

export interface Box {
	top: number;
	left: number;
	width: number;
	height: number;
}

const GAP = 14;
const EDGE = 16;

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

/** Where to put the card: below the target, else above, right or left of it,
 *  else pinned to the bottom of the window. Always fully inside the window
 *  when the card fits in it. With no target the card is centred. */
export function placeCard(target: Box | null, card: { width: number; height: number }, view: { width: number; height: number }): { top: number; left: number } {
	const maxTop = view.height - card.height - EDGE;
	const maxLeft = view.width - card.width - EDGE;
	if (!target) return { top: clamp((view.height - card.height) / 2, EDGE, maxTop), left: clamp((view.width - card.width) / 2, EDGE, maxLeft) };

	const alignedLeft = clamp(target.left, EDGE, maxLeft);
	const below = target.top + target.height + GAP;
	if (below <= maxTop) return { top: Math.max(below, EDGE), left: alignedLeft };
	const above = target.top - GAP - card.height;
	if (above >= EDGE) return { top: Math.min(above, maxTop), left: alignedLeft };
	const alignedTop = clamp(target.top, EDGE, maxTop);
	const right = target.left + target.width + GAP;
	if (right <= maxLeft) return { top: alignedTop, left: Math.max(right, EDGE) };
	const left = target.left - GAP - card.width;
	if (left >= EDGE) return { top: alignedTop, left: Math.min(left, maxLeft) };
	return { top: Math.max(EDGE, maxTop), left: clamp(target.left + target.width - card.width - GAP, EDGE, maxLeft) };
}
