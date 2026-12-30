import { HttpError, LlmError } from "./errors";
import { withLock } from "./store";

/* Background work on notes. Each kind runs one note at a time, so a batch does
 * not flood a local model and one sort can see what the last one created. In
 * memory: a restart ends every job, and the notes then show as interrupted. */

export type JobKind = "extraction" | "review";
export type JobState = "queued" | "running";

interface Job {
	state: JobState;
	controller: AbortController;
	done: Promise<unknown>;
}

const g = globalThis as typeof globalThis & { __seJobs?: Map<string, Job> };
const jobs: Map<string, Job> = (g.__seJobs ??= new Map());

const LABEL: Record<JobKind, { busy: string; doing: string }> = {
	extraction: { busy: "This note is already being sorted.", doing: "Sorting" },
	review: { busy: "This document is already being reviewed.", doing: "The review" },
};

/** How long one job may run once its turn comes. SE_JOB_TIMEOUT_MS overrides it for slow local models. */
function timeLimitMs(): number {
	const configured = Number(process.env.SE_JOB_TIMEOUT_MS);
	return configured > 0 ? configured : 10 * 60 * 1000;
}

function formatLimit(ms: number): string {
	const [count, unit] = ms < 60_000 ? [Math.ceil(ms / 1000), "second"] : [Math.round(ms / 60_000), "minute"];
	return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

export function jobState(kind: JobKind, id: string): JobState | null {
	return jobs.get(`${kind}:${id}`)?.state ?? null;
}

/** Queues work on a note. `work` gets a signal that Stop and the time limit
 *  abort; a job stopped before its turn runs `onDequeued` instead. With `after`
 *  it joins the queue once that has settled, but counts as queued from now on. */
export function startJob<T>(
	kind: JobKind,
	id: string,
	work: (signal: AbortSignal) => Promise<T>,
	onDequeued: () => Promise<T>,
	after: Promise<unknown> = Promise.resolve(),
): Promise<T> {
	const key = `${kind}:${id}`;
	if (jobs.has(key)) throw new HttpError(409, LABEL[kind].busy);
	const controller = new AbortController();
	const { signal } = controller;
	const job: Job = { state: "queued", controller, done: Promise.resolve() };
	const done = new Promise<T>((resolve, reject) => {
		signal.addEventListener("abort", () => {
			if (job.state === "queued") onDequeued().then(resolve, reject);
		});
		const turn = async () => {
			if (signal.aborted) return;
			job.state = "running";
			const limit = timeLimitMs();
			const timer = setTimeout(
				() => controller.abort(new LlmError(`${LABEL[kind].doing} took more than ${formatLimit(limit)}, so it was stopped. Try again, or choose a faster model in Settings.`, "aborted")),
				limit,
			);
			try {
				resolve(await work(signal));
			} finally {
				clearTimeout(timer);
			}
		};
		after.catch(() => undefined).then(() => withLock(kind, turn)).catch(reject);
	}).finally(() => jobs.delete(key));
	job.done = done;
	jobs.set(key, job);
	return done;
}

/** Stops everything queued or running for a note and waits until it has let go of it. */
export async function stopJobs(id: string): Promise<boolean> {
	const active = (["extraction", "review"] as const).flatMap((kind) => jobs.get(`${kind}:${id}`) ?? []);
	for (const job of active) job.controller.abort(new LlmError("Stopped.", "aborted"));
	await Promise.allSettled(active.map((job) => job.done));
	return active.length > 0;
}

/** Settles as soon as the signal aborts, even if the model client is slow to notice. */
export function abortable<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		const stop = () => reject(signal.reason);
		if (signal.aborted) stop();
		signal.addEventListener("abort", stop, { once: true });
		promise.then(resolve, (err) => reject(signal.aborted ? signal.reason : err)).finally(() => signal.removeEventListener("abort", stop));
	});
}
