"use client";

import { useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode, type RefObject, type TextareaHTMLAttributes } from "react";
import Link from "next/link";
import { PhraseBuffer, PhraseQueue, downloadPercent, type Phrase } from "@/lib/dictation-audio";
import { appendText, deepgramListenUrl } from "@/lib/text";
import { useApp, useDictationSettings } from "./app-context";
import { MicIcon, StopIcon } from "./icons";
import { TextArea, cx } from "./ui";

/* Dictation, two engines:
 *
 * - whisper (default): mic → AudioWorklet (linear16) → this app's server →
 *   a whisper.cpp sidecar on 127.0.0.1. The worklet's level readings cut
 *   the stream into phrases at pauses; each phrase is transcribed on this
 *   computer and appended. Audio never leaves the machine.
 * - deepgram (opt-in): mic → Deepgram's cloud over a WebSocket opened
 *   directly from the browser with a short-lived token from
 *   /api/stt/token, so audio never passes through this server and the real
 *   key never reaches the page. Audio does go to Deepgram.
 *
 * In both, finalised phrases are delivered as they arrive, so a dropped
 * connection loses at most the phrase in progress. Leaving the page stops the
 * recording like the Stop button does: what was said is still transcribed and
 * goes to the field's draft (lib/drafts.ts). */

type Phase = "idle" | "connecting" | "recording" | "stopping";
type Engine = "deepgram" | "whisper";

interface Run {
	id: number;
	engine: Engine;
	language: string;
	ws: WebSocket | null;
	ctx: AudioContext | null;
	stream: MediaStream | null;
	source: MediaStreamAudioSourceNode | null;
	node: AudioWorkletNode | null;
	pending: ArrayBuffer[];
	stopping: boolean;
	closed: boolean;
	reconnects: number;
	safety: ReturnType<typeof setTimeout> | null;
	/** Hears the levels for both engines; cuts phrases for Whisper. */
	buffer: PhraseBuffer;
	timer: ReturnType<typeof setInterval> | null;
	/** Phrases this field had received when the run began. */
	phrasesBefore: number;
	/** Settles when the run has let go of the microphone and the connection. */
	done: Promise<void>;
	resolveDone: () => void;
}

// One recording at a time across the whole page.
let activeRun: { id: number; stop: () => void } | null = null;
let runCounter = 0;

/** Longer than the server's own limits for starting the engine and transcribing. */
const TRANSCRIBE_TIMEOUT_MS = 5 * 60_000;

const NOTHING_HEARD = "Nothing was heard. Check that the right microphone is selected and its volume is up.";
const NO_WORDS = "No words were recognised. Try again a little closer to the microphone.";
const MIC_LOST = "The microphone was disconnected, so recording stopped. Everything you said before that is kept.";

/** Sends one phrase to the local engine. */
async function transcribe({ pcm, sampleRate }: Phrase): Promise<string> {
	let res: Response;
	try {
		res = await fetch("/api/stt/transcribe", {
			method: "POST",
			headers: { "x-sample-rate": String(sampleRate) },
			body: pcm,
			signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
		});
	} catch (err) {
		throw new Error((err as Error).name === "TimeoutError" ? "Local dictation took too long to answer." : "Couldn't reach the app server. Is it still running?");
	}
	const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
	if (!res.ok) throw new Error(data.error ?? `Local dictation failed (${res.status}).`);
	return data.text ?? "";
}

/* Queues with a key outlive their field, so audio that could not be
 * transcribed is still there to retry when the person comes back to the page. */
const queues = new Map<string, PhraseQueue>();

function queueFor(key: string | undefined): PhraseQueue {
	const queue = (key && queues.get(key)) || new PhraseQueue(transcribe);
	if (key) queues.set(key, queue);
	return queue;
}

async function fetchToken(): Promise<string> {
	const res = await fetch("/api/stt/token", { cache: "no-store" });
	const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
	if (!res.ok || !data.token) throw new Error(data.error ?? `Dictation token request failed (${res.status})`);
	return data.token;
}

function micErrorMessage(err: unknown): string {
	const name = (err as { name?: string })?.name;
	if (name === "NotAllowedError") return "Microphone access is blocked. Allow it in the browser's site settings, then try again.";
	if (name === "NotFoundError") return "No microphone was found.";
	if (name === "NotReadableError") return "The microphone is in use by another app.";
	return err instanceof Error ? err.message : String(err);
}

async function openAudioGraph(stream: MediaStream): Promise<{ ctx: AudioContext; source: MediaStreamAudioSourceNode }> {
	// 16 kHz keeps segments small; Firefox can't resample a mic stream, so fall back to the device rate.
	let ctx = new AudioContext({ sampleRate: 16000 });
	try {
		return { ctx, source: ctx.createMediaStreamSource(stream) };
	} catch {
		await ctx.close().catch(() => undefined);
		ctx = new AudioContext();
		return { ctx, source: ctx.createMediaStreamSource(stream) };
	}
}

export function useDictation({ language, engine, queueKey, onFinal, onFailure }: { language: string; engine: Engine; queueKey?: string; onFinal: (text: string) => void; onFailure?: () => void }) {
	const [phase, setPhase] = useState<Phase>("idle");
	const [interim, setInterim] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [hint, setHint] = useState<string | null>(null);
	const [queue] = useState(() => queueFor(queueKey));
	const [queued, setQueued] = useState(queue.state);
	const phrases = useRef(0);
	const levelRef = useRef(0);
	const runRef = useRef<Run | null>(null);
	const onFinalRef = useRef(onFinal);
	useEffect(() => {
		onFinalRef.current = onFinal;
	}, [onFinal]);
	const onFailureRef = useRef(onFailure);
	useEffect(() => {
		onFailureRef.current = onFailure;
	}, [onFailure]);
	const deliver = useCallback((text: string) => {
		phrases.current++;
		onFinalRef.current(text);
	}, []);

	const teardown = useCallback((run: Run) => {
		if (run.closed) return;
		run.closed = true;
		if (run.safety) clearTimeout(run.safety);
		if (run.timer) clearInterval(run.timer);
		for (const track of run.stream?.getTracks() ?? []) track.stop();
		run.source?.disconnect();
		if (run.node) {
			run.node.port.onmessage = null;
			run.node.disconnect();
		}
		void run.ctx?.close().catch(() => undefined);
		const ws = run.ws;
		if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
			try {
				ws.close();
			} catch {
				// already closing
			}
		}
		if (activeRun?.id === run.id) activeRun = null;
		if (runRef.current === run) {
			runRef.current = null;
			levelRef.current = 0;
			setPhase("idle");
			setInterim("");
			setHint(null);
		}
		run.resolveDone();
	}, []);

	const finish = useCallback(
		(run: Run) => {
			if (run.closed || run.stopping) return;
			run.stopping = true;
			setPhase("stopping");
			// Mic off first so no new audio is queued.
			for (const track of run.stream?.getTracks() ?? []) track.stop();
			run.source?.disconnect();
			run.node?.disconnect();
			if (run.timer) clearInterval(run.timer);
			setHint(null);
			// Said once everything has come back, and only if that was nothing.
			const report = () => {
				if (run.node && !queue.state.error && phrases.current === run.phrasesBefore) setError((e) => e ?? (run.buffer.heard ? NO_WORDS : NOTHING_HEARD));
			};
			if (run.engine === "whisper") {
				const rest = run.ctx ? run.buffer.last(run.ctx.sampleRate) : null;
				if (rest) queue.add(rest);
				teardown(run);
				// Another recording may start while this one is still being transcribed.
				void queue.idle().then(() => {
					if (!runRef.current) report();
				});
				return;
			}
			void run.done.then(report);
			const ws = run.ws;
			if (ws && ws.readyState === WebSocket.OPEN) {
				try {
					ws.send(JSON.stringify({ type: "CloseStream" }));
				} catch {
					teardown(run);
					return;
				}
			} else if (!ws && !run.pending.length) {
				teardown(run);
				return;
			}
			// Still connecting: onopen flushes the queued audio and sends CloseStream.
			run.safety = setTimeout(() => teardown(run), 8000);
		},
		[queue, teardown],
	);

	// The queue reports to whichever field shows it now.
	useEffect(() => {
		queue.onText = deliver;
		queue.onChange = (state) => {
			setQueued(state);
			if (!state.error) return;
			// No point in talking to an engine that is not answering.
			if (runRef.current?.engine === "whisper") finish(runRef.current);
			onFailureRef.current?.();
		};
		setQueued(queue.state);
	}, [queue, deliver, finish]);

	const openSocket = useCallback(
		(run: Run, token: string) => {
			const sampleRate = run.ctx?.sampleRate ?? 16000;
			const ws = new WebSocket(deepgramListenUrl(run.language, sampleRate), ["bearer", token]);
			ws.binaryType = "arraybuffer";
			run.ws = ws;
			ws.onopen = () => {
				if (run.closed) return;
				for (const frame of run.pending) ws.send(frame);
				run.pending = [];
				if (run.stopping) ws.send(JSON.stringify({ type: "CloseStream" }));
				else setPhase("recording");
			};
			ws.onmessage = (event) => {
				if (run.closed || typeof event.data !== "string") return;
				let msg: { type?: string; is_final?: boolean; channel?: { alternatives?: { transcript?: string }[] } };
				try {
					msg = JSON.parse(event.data);
				} catch {
					return;
				}
				if (msg.type !== "Results") return;
				const text = msg.channel?.alternatives?.[0]?.transcript ?? "";
				if (msg.is_final) {
					if (text.trim()) deliver(text);
					setInterim("");
				} else {
					setInterim(text);
				}
			};
			ws.onclose = (event) => {
				if (run.closed || run.ws !== ws) return;
				if (run.stopping || event.code === 1000) {
					teardown(run);
					return;
				}
				// Unexpected drop: one reconnect with a fresh token; audio meanwhile is queued.
				if (run.reconnects < 1) {
					run.reconnects++;
					run.ws = null;
					fetchToken()
						.then((fresh) => {
							if (!run.closed) openSocket(run, fresh);
						})
						.catch((err) => {
							setError(`Dictation reconnect failed: ${(err as Error).message}`);
							teardown(run);
						});
				} else {
					setError(`Lost the dictation connection (code ${event.code}).`);
					teardown(run);
				}
			};
		},
		[deliver, teardown],
	);

	const start = useCallback(async () => {
		if (runRef.current) return;
		activeRun?.stop();
		setError(null);
		setHint(null);
		queue.retry();
		if (!navigator.mediaDevices?.getUserMedia) {
			setError("Dictation needs a secure page: open the app at http://localhost or over HTTPS.");
			return;
		}
		let resolveDone = () => {};
		const done = new Promise<void>((resolve) => (resolveDone = resolve));
		const run: Run = {
			id: ++runCounter,
			engine,
			language,
			ws: null,
			ctx: null,
			stream: null,
			source: null,
			node: null,
			pending: [],
			stopping: false,
			closed: false,
			reconnects: 0,
			safety: null,
			buffer: new PhraseBuffer(Date.now()),
			timer: null,
			phrasesBefore: phrases.current,
			done,
			resolveDone,
		};
		runRef.current = run;
		activeRun = { id: run.id, stop: () => finish(run) };
		setPhase("connecting");

		const tokenPromise = engine === "deepgram" ? fetchToken() : null;
		tokenPromise?.catch(() => undefined);
		try {
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
			});
			if (run.closed) {
				for (const track of stream.getTracks()) track.stop();
				return;
			}
			run.stream = stream;
			for (const track of stream.getAudioTracks()) {
				track.onended = () => {
					if (run.closed || run.stopping) return;
					finish(run);
					setError(MIC_LOST);
				};
			}
			const { ctx, source } = await openAudioGraph(stream);
			run.ctx = ctx;
			run.source = source;
			await ctx.audioWorklet.addModule("/worklets/pcm-capture.js");
			if (ctx.state === "suspended") await ctx.resume();
			if (run.closed) return;
			const node = new AudioWorkletNode(ctx, "pcm-capture");
			run.node = node;
			run.buffer = new PhraseBuffer(Date.now());
			node.port.onmessage = (event: MessageEvent<{ type: string; rms?: number; buffer?: ArrayBuffer }>) => {
				const msg = event.data;
				if (msg.type === "level") {
					levelRef.current = msg.rms ?? 0;
					run.buffer.level(msg.rms ?? 0, Date.now());
				} else if (msg.type === "audio" && msg.buffer && !run.stopping) {
					if (run.engine === "whisper") {
						run.buffer.push(msg.buffer);
					} else {
						const ws = run.ws;
						if (ws && ws.readyState === WebSocket.OPEN) ws.send(msg.buffer);
						else {
							run.pending.push(msg.buffer);
							if (run.pending.length > 600) run.pending.shift(); // ~75 s of queued audio
						}
					}
				}
			};
			source.connect(node);
			node.connect(ctx.destination); // the worklet outputs silence; this keeps it scheduled
		} catch (err) {
			setError(micErrorMessage(err));
			teardown(run);
			return;
		}
		run.timer = setInterval(() => {
			if (run.closed || run.stopping) return;
			const now = Date.now();
			const muted = run.stream?.getAudioTracks().some((track) => track.muted);
			setHint(muted ? "Your microphone is muted." : run.buffer.notHeard(now) ? "We can't hear you. Check your microphone." : null);
			const phrase = run.engine === "whisper" && run.ctx ? run.buffer.next(now, run.ctx.sampleRate) : null;
			if (phrase) queue.add(phrase);
		}, 200);
		if (engine === "whisper") {
			setPhase("recording");
			return;
		}
		try {
			const token = await tokenPromise!;
			if (!run.closed) openSocket(run, token);
		} catch (err) {
			setError((err as Error).message);
			teardown(run);
		}
	}, [engine, finish, language, openSocket, queue, teardown]);

	const stop = useCallback(() => {
		if (runRef.current) finish(runRef.current);
	}, [finish]);

	const toggle = useCallback(() => {
		if (runRef.current) stop();
		else void start();
	}, [start, stop]);

	/** Stops recording and waits until everything said has arrived or failed. */
	const finishAll = useCallback(async () => {
		const run = runRef.current;
		if (run) {
			finish(run);
			await run.done;
		}
		await queue.idle();
	}, [finish, queue]);

	// Leaving the page ends the recording but keeps what was said.
	useEffect(
		() => () => {
			if (runRef.current) finish(runRef.current);
		},
		[finish],
	);

	return {
		phase,
		interim: interim || (queued.waiting && !queued.error ? "Transcribing…" : ""),
		error,
		hint,
		failed: queued.error,
		levelRef,
		toggle,
		finishAll,
		retry: useCallback(() => queue.retry(), [queue]),
		discardFailed: useCallback(() => queue.discard(), [queue]),
		isActive: useCallback(() => runRef.current !== null || queue.busy, [queue]),
		failedCount: useCallback(() => (queue.state.error ? queue.state.waiting : 0), [queue]),
	};
}

export function MicButton({
	phase,
	levelRef,
	onClick,
	disabled,
	size = "md",
}: {
	phase: Phase;
	levelRef: RefObject<number>;
	onClick: () => void;
	disabled?: boolean;
	size?: "sm" | "md";
}) {
	const ref = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (phase !== "recording") {
			ref.current?.style.setProperty("--level", "0");
			return;
		}
		let frame = 0;
		const tick = () => {
			ref.current?.style.setProperty("--level", String(Math.min(1, (levelRef.current ?? 0) * 6)));
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	}, [phase, levelRef]);

	const live = phase === "recording" || phase === "connecting";
	const label = phase === "connecting" ? "Connecting…" : phase === "recording" ? "Stop" : phase === "stopping" ? "Finishing…" : "Dictate";
	return (
		<button
			ref={ref}
			type="button"
			onClick={onClick}
			disabled={disabled || phase === "stopping"}
			aria-pressed={live}
			className={cx("key", size === "sm" && "key--sm", live && "key--live")}
		>
			{live ? <StopIcon /> : <MicIcon />}
			{label}
		</button>
	);
}

/** The one-time local dictation model download: start button, then progress.
 *  The app shell follows it (app-context.tsx), so every page shows the same
 *  state. With `again` it replaces a model that is already there. */
export function WhisperModelDownload({ again = false }: { again?: boolean }) {
	const { modelDownload: dl, downloadModel } = useApp();
	const percent = dl?.active ? downloadPercent(dl) : null;
	const progress = dl?.active ? `Downloading the model…${percent === null ? "" : ` ${percent}%`}` : null;
	const about = again ? "Use this if local dictation keeps failing. About 142 MB." : "About 142 MB, once. Your audio is then transcribed on this computer.";
	return (
		<span className="flex flex-wrap items-center gap-2">
			<button type="button" className="key key--sm" onClick={() => void downloadModel(again)} disabled={dl?.active}>
				{again ? "Download again" : "Download the local model"}
			</button>
			<span className={cx("text-xs", !progress && dl?.error ? "text-error" : "text-muted")}>{progress ?? (dl?.error || about)}</span>
		</span>
	);
}

/** Lets a form act on dictation still in progress in its field. */
export interface DictationControl {
	/** Recording, or something said is still being transcribed. */
	active: boolean;
	/** Phrases that could not be transcribed and are waiting for a retry. */
	failed: number;
	/** Stops recording, waits for what is still being transcribed, and gives the field's full text. */
	finish: () => Promise<string>;
}

type FieldProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange"> & {
	value: string;
	onChange: (value: string) => void;
	/** Called once when dictated text is first added, so callers can record the note's source. */
	onDictated?: () => void;
	/** Takes each dictated phrase instead of onChange, for fields that add it to a stored draft themselves. */
	onPhrase?: (phrase: string) => void;
	/** Names this field, so audio that failed to transcribe is still here after visiting another page. */
	queueKey?: string;
	controlRef?: RefObject<DictationControl | null>;
	micSize?: "sm" | "md";
	footer?: ReactNode;
};

/** A textarea with a dictation button; finalised speech is appended to the text. */
export function DictationField({ value, onChange, onDictated, onPhrase, queueKey, controlRef, micSize = "md", footer, className, disabled, ...rest }: FieldProps) {
	const { language, engine, deepgramReady, whisperAvailable, whisperModelReady, known } = useDictationSettings();
	const { refresh } = useApp();
	const valueRef = useRef(value);
	valueRef.current = value;
	const onDictatedRef = useRef(onDictated);
	onDictatedRef.current = onDictated;

	const handleFinal = useCallback(
		(text: string) => {
			const next = appendText(valueRef.current, text);
			valueRef.current = next; // two phrases can land before the parent re-renders
			if (onPhrase) onPhrase(text);
			else onChange(next);
			onDictatedRef.current?.();
		},
		[onChange, onPhrase],
	);
	// A failure may mean the model file went bad; the fresh status then offers the download.
	const dictation = useDictation({ language, engine, queueKey, onFinal: handleFinal, onFailure: refresh });
	const { finishAll, isActive, failedCount } = dictation;
	useImperativeHandle(
		controlRef,
		() => ({
			get active() {
				return isActive();
			},
			get failed() {
				return failedCount();
			},
			finish: async () => {
				await finishAll();
				return valueRef.current;
			},
		}),
		[finishAll, isActive, failedCount],
	);

	const ready = engine === "deepgram" ? deepgramReady : whisperModelReady;

	return (
		<div className="flex flex-col gap-2">
			<TextArea value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} className={className} {...rest} />
			<div className="flex min-h-9 flex-wrap items-center gap-2">
				<MicButton phase={dictation.phase} levelRef={dictation.levelRef} onClick={dictation.toggle} disabled={disabled || (known && !ready)} size={micSize} />
				{known && engine === "deepgram" && !deepgramReady && (
					<span className="text-xs text-muted">
						Add a Deepgram key in{" "}
						<Link href="/settings" className="underline">
							Settings
						</Link>{" "}
						to dictate.
					</span>
				)}
				{known && engine === "whisper" && !whisperAvailable && (
					<span className="text-xs text-muted">
						Local dictation ships with the desktop app. You can switch to Deepgram in{" "}
						<Link href="/settings" className="underline">
							Settings
						</Link>
						.
					</span>
				)}
				{known && engine === "whisper" && whisperAvailable && !whisperModelReady && <WhisperModelDownload />}
				{dictation.interim && <span className="min-w-0 flex-1 truncate text-sm text-muted italic">{dictation.interim}</span>}
				{footer && <div className="ml-auto flex items-center gap-2">{footer}</div>}
			</div>
			{dictation.hint && (
				<p role="status" className="text-xs text-warn">
					{dictation.hint}
				</p>
			)}
			{dictation.error && (
				<p role="alert" className="text-xs text-error">
					{dictation.error}
				</p>
			)}
			{dictation.failed && (
				<div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-error">
					<span>{dictation.failed} The rest of your recording is kept, not yet transcribed.</span>
					<button type="button" className="underline" onClick={dictation.retry}>
						Try again
					</button>
					<button
						type="button"
						className="underline"
						onClick={() => {
							if (window.confirm("Discard the part of your recording that was not transcribed? This can't be undone.")) dictation.discardFailed();
						}}
					>
						Discard it
					</button>
				</div>
			)}
		</div>
	);
}
