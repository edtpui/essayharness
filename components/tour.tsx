"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { api } from "@/lib/api";
import { modelStopBody, placeCard, TOUR_STOPS, type Box } from "@/lib/tour";
import { useApp, useNeedsKey } from "./app-context";
import { Button } from "./ui";

const TourContext = createContext<{ start: () => void } | null>(null);

export function useTour(): { start: () => void } {
	const ctx = useContext(TourContext);
	if (!ctx) throw new Error("useTour must be used inside TourProvider");
	return ctx;
}

/** Offers the tour once to a first-time user, and runs it on request. */
export function TourProvider({ children }: { children: ReactNode }) {
	const { view } = useApp();
	const [running, setRunning] = useState(false);
	const offered = useRef(false);

	useEffect(() => {
		if (!view?.offerTour || offered.current) return;
		offered.current = true;
		setRunning(true);
	}, [view]);

	const start = useCallback(() => {
		offered.current = true;
		setRunning(true);
	}, []);

	const close = useCallback((outcome: "finished" | "skipped") => {
		setRunning(false);
		// If this can't be saved, the worst case is being offered the tour again next time.
		api("/api/onboarding", { body: { outcome } }).catch(() => undefined);
	}, []);

	const value = useMemo(() => ({ start }), [start]);
	return (
		<TourContext.Provider value={value}>
			{children}
			{running && <Tour onClose={close} />}
		</TourContext.Provider>
	);
}

/** How long to look for a stop's element before showing the card without one. */
const FIND_TIMEOUT_MS = 4000;
const PAD = 8;

function sameBox(a: Box | null, b: Box | null): boolean {
	return a === b || (!!a && !!b && a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height);
}

/** The box to outline, in window coordinates. Follows the element while the
 *  page loads, scrolls or resizes. `searching` until it is found or given up on. */
function useTarget(name: string | null): { box: Box | null; searching: boolean } {
	const [found, setFound] = useState<{ name: string | null; box: Box | null }>({ name: null, box: null });

	useEffect(() => {
		if (!name) return;
		let frame = 0;
		let current: Element | null = null;
		const startedAt = performance.now();
		const track = () => {
			frame = requestAnimationFrame(track);
			const el = document.querySelector(`[data-tour="${name}"]`);
			if (!el) {
				current = null;
				if (performance.now() - startedAt > FIND_TIMEOUT_MS) setFound((f) => (f.name === name && !f.box ? f : { name, box: null }));
				return;
			}
			if (el !== current) {
				current = el;
				const barHeight = document.querySelector("header")?.getBoundingClientRect().height ?? 0;
				window.scrollBy({ top: el.getBoundingClientRect().top - barHeight - 3 * PAD, behavior: "instant" });
			}
			const r = el.getBoundingClientRect();
			const box = { top: r.top - PAD, left: r.left - PAD, width: r.width + 2 * PAD, height: r.height + 2 * PAD };
			setFound((f) => (f.name === name && sameBox(f.box, box) ? f : { name, box }));
		};
		frame = requestAnimationFrame(track);
		return () => cancelAnimationFrame(frame);
	}, [name]);

	if (!name) return { box: null, searching: false };
	return found.name === name ? { box: found.box, searching: false } : { box: null, searching: true };
}

/** A native modal dialog over the whole window: the page behind is inert, focus
 *  stays in the card and returns to where it was, and Escape closes it. */
function Tour({ onClose }: { onClose: (outcome: "finished" | "skipped") => void }) {
	const router = useRouter();
	const pathname = usePathname();
	const { view } = useApp();
	const needsKey = useNeedsKey();
	const [index, setIndex] = useState(-1); // -1 is the welcome card
	const dialogRef = useRef<HTMLDialogElement>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	const titleRef = useRef<HTMLHeadingElement>(null);
	const [position, setPosition] = useState<{ top: number; left: number } | null>(null);

	const stop = TOUR_STOPS[index] ?? null;
	const last = index === TOUR_STOPS.length - 1;
	const { box, searching } = useTarget(stop && pathname === stop.path ? stop.target : null);
	const settling = searching || (stop !== null && pathname !== stop.path);

	// A layout effect: open before the card is measured, and close before it leaves the page so focus can return.
	useLayoutEffect(() => {
		const dialog = dialogRef.current;
		if (dialog && !dialog.open) dialog.showModal();
		return () => dialog?.close();
	}, []);

	// Move to the stop's page. Only when the stop changes, so the browser's back button still works.
	useEffect(() => {
		if (stop && window.location.pathname !== stop.path) router.push(stop.path);
	}, [stop, router]);

	// Each new card is announced: focus moves to its title.
	useEffect(() => {
		titleRef.current?.focus({ preventScroll: true });
	}, [index]);

	// While the next stop loads, the card stays where it was.
	useLayoutEffect(() => {
		const place = () => {
			const card = cardRef.current;
			if (!card || settling) return;
			setPosition(placeCard(box, { width: card.offsetWidth, height: card.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }));
		};
		place();
		window.addEventListener("resize", place);
		return () => window.removeEventListener("resize", place);
	}, [box, settling, index]);

	const finish = () => {
		onClose("finished");
		if (!needsKey) {
			router.push("/");
			return;
		}
		// After the dialog has closed and handed focus back.
		setTimeout(() => {
			const keys = document.querySelector('[data-tour="keys"]');
			keys?.scrollIntoView({ block: "center" });
			keys?.querySelector("input")?.focus({ preventScroll: true });
		}, 0);
	};

	return (
		<dialog
			ref={dialogRef}
			aria-labelledby="tour-title"
			aria-describedby="tour-body"
			className="tour"
			onCancel={(e) => {
				e.preventDefault();
				onClose("skipped");
			}}
		>
			{box ? <div aria-hidden="true" className="tour-spot" style={box} /> : <div aria-hidden="true" className="tour-shade" />}
			<div ref={cardRef} className="tour-card panel" style={position ?? { top: 0, left: 0, visibility: "hidden" }}>
				<h2 id="tour-title" ref={titleRef} tabIndex={-1}>
					{stop ? stop.title : "Welcome to EssayHarness"}
				</h2>
				<div id="tour-body" className="mt-2 text-sm text-ink-2">
					{!stop ? (
						<>
							<p>The best personal essays come from moments only you could describe. Here you tell those stories once, and every essay is built from them.</p>
							<ol className="mt-3 grid list-decimal gap-1.5 pl-5">
								<li>Tell your stories, out loud or typed.</li>
								<li>They&apos;re sorted into an experience bank on this computer.</li>
								<li>Paste an essay question, and get a draft built from your bank.</li>
							</ol>
						</>
					) : (
						<p>{stop.id === "model" ? modelStopBody(needsKey, view?.settings.mainModel.model ?? "not set yet") : stop.body}</p>
					)}
				</div>
				<div className="mt-4 flex flex-wrap items-center gap-2">
					{stop && (
						<span className="text-xs text-muted tabular-nums">
							{index + 1} of {TOUR_STOPS.length}
						</span>
					)}
					<div className="ml-auto flex items-center gap-2">
						{!last && (
							<Button variant="ghost" size="sm" onClick={() => onClose("skipped")}>
								Skip tour
							</Button>
						)}
						{stop && (
							<Button size="sm" onClick={() => setIndex(index - 1)}>
								Back
							</Button>
						)}
						<Button variant="primary" size="sm" onClick={last ? finish : () => setIndex(index + 1)}>
							{!stop ? "Show me around" : !last ? "Next" : needsKey ? "Add a key" : "Tell your first story"}
						</Button>
					</div>
				</div>
			</div>
		</dialog>
	);
}
