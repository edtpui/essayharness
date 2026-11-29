"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject, type TextareaHTMLAttributes } from "react";
import Link from "next/link";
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
 * connection loses at most the phrase in progress. */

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
	// Whisper phrase segmentation.
	chunks: ArrayBuffer[];
	chunkBytes: number;
	sawVoice: boolean;
	lastVoiceAt: number;
	segTimer: ReturnType<typeof setInterval> | null;
	chain: Promise<void>;
	transcribing: number;
}

// One recording at a time across the whole page.
let activeRun: { id: number; stop: () => void } | null = null;
let runCounter = 0;

const VOICE_RMS = 0.015;
const PAUSE_MS = 900;
const MAX_SEGMENT_MS = 20_000;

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

export function useDictation({ language, engine, onFinal }: { language: string; engine: Engine; onFinal: (text: string) => void }) {
	const [phase, setPhase] = useState<Phase>("idle");
	const [interim, setInterim] = useState("");
	const [error, setError] = useState<string | null>(null);
	const levelRef = useRef(0);
	const runRef = useRef<Run | null>(null);
	const onFinalRef = useRef(onFinal);
	useEffect(() => {
		onFinalRef.current = onFinal;
	}, [onFinal]);

	const teardown = useCallback((run: Run) => {
		if (run.closed) return;
		run.closed = true;
		if (run.safety) clearTimeout(run.safety);
		if (run.segTimer) clearInterval(run.segTimer);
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
		}
	}, []);

	/* Whisper: send one buffered phrase to the local engine, in order. */
	const postSegment = useCallback((run: Run, pcm: Uint8Array, sampleRate: number) => {
		run.transcribing++;
		setInterim("Transcribing…");
		run.chain = run.chain.then(async () => {
			try {
				const res = await fetch("/api/stt/transcribe", {
					method: "POST",
					headers: { "x-sample-rate": String(sampleRate) },
					body: pcm.buffer as ArrayBuffer,
				});
				const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
				if (!res.ok) throw new Error(data.error ?? `Local dictation failed (${res.status})`);
				if (data.text?.trim()) onFinalRef.current(data.text);
			} catch (err) {
				if (!run.closed) setError(err instanceof Error ? err.message : String(err));
			} finally {
				run.transcribing--;
				if (run.transcribing <= 0 && !run.closed) setInterim("");
			}
		});
		return run.chain;
	}, []);

	const flushSegment = useCallback(
		(run: Run, force = false) => {
			if (!run.chunks.length) return;
			const sampleRate = run.ctx?.sampleRate ?? 16000;
			const minBytes = sampleRate * 2 * 0.35;
			if (!run.sawVoice) {
				run.chunks = [];
				run.chunkBytes = 0;
				return;
			}
			if (!force && run.chunkBytes < minBytes) return;
			const merged = new Uint8Array(run.chunkBytes);
			let offset = 0;
			for (const chunk of run.chunks) {
				merged.set(new Uint8Array(chunk), offset);
				offset += chunk.byteLength;
			}
			run.chunks = [];
			run.chunkBytes = 0;
			run.sawVoice = false;
			void postSegment(run, merged, sampleRate);
		},
		[postSegment],
	);

	const finish = useCallback(
		(run: Run) => {
			if (run.closed || run.stopping) return;
			run.stopping = true;
			setPhase("stopping");
			// Mic off first so no new audio is queued.
			for (const track of run.stream?.getTracks() ?? []) track.stop();
			run.source?.disconnect();
			run.node?.disconnect();
			if (run.segTimer) clearInterval(run.segTimer);
			if (run.engine === "whisper") {
				flushSegment(run, true);
				// Give the last phrase time to come back before tearing down.
				run.safety = setTimeout(() => teardown(run), 30_000);
				void run.chain.then(() => teardown(run));
				return;
			}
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
		[flushSegment, teardown],
	);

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
					if (text.trim()) onFinalRef.current(text);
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
		[teardown],
	);

	const start = useCallback(async () => {
		if (runRef.current) return;
		activeRun?.stop();
		setError(null);
		if (!navigator.mediaDevices?.getUserMedia) {
			setError("Dictation needs a secure page: open the app at http://localhost or over HTTPS.");
			return;
		}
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
			chunks: [],
			chunkBytes: 0,
			sawVoice: false,
			lastVoiceAt: 0,
			segTimer: null,
			chain: Promise.resolve(),
			transcribing: 0,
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
			const { ctx, source } = await openAudioGraph(stream);
			run.ctx = ctx;
			run.source = source;
			await ctx.audioWorklet.addModule("/worklets/pcm-capture.js");
			if (ctx.state === "suspended") await ctx.resume();
			if (run.closed) return;
			const node = new AudioWorkletNode(ctx, "pcm-capture");
			run.node = node;
			node.port.onmessage = (event: MessageEvent<{ type: string; rms?: number; buffer?: ArrayBuffer }>) => {
				const msg = event.data;
				if (msg.type === "level") {
					levelRef.current = msg.rms ?? 0;
					if (run.engine === "whisper" && (msg.rms ?? 0) >= VOICE_RMS) {
						run.sawVoice = true;
						run.lastVoiceAt = Date.now();
					}
				} else if (msg.type === "audio" && msg.buffer && !run.stopping) {
					if (run.engine === "whisper") {
						run.chunks.push(msg.buffer);
						run.chunkBytes += msg.buffer.byteLength;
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
		if (engine === "whisper") {
			setPhase("recording");
			run.segTimer = setInterval(() => {
				if (run.closed || run.stopping || !run.chunks.length) return;
				const sampleRate = run.ctx?.sampleRate ?? 16000;
				const bufferedMs = (run.chunkBytes / (sampleRate * 2)) * 1000;
				if (bufferedMs >= MAX_SEGMENT_MS || (run.sawVoice && Date.now() - run.lastVoiceAt >= PAUSE_MS)) flushSegment(run);
			}, 200);
			return;
		}
		try {
			const token = await tokenPromise!;
			if (!run.closed) openSocket(run, token);
		} catch (err) {
			setError((err as Error).message);
			teardown(run);
		}
	}, [engine, finish, flushSegment, language, openSocket, teardown]);

	const stop = useCallback(() => {
		if (runRef.current) finish(runRef.current);
	}, [finish]);

	const toggle = useCallback(() => {
		if (runRef.current) stop();
		else void start();
	}, [start, stop]);

	useEffect(
		() => () => {
			if (runRef.current) teardown(runRef.current);
		},
		[teardown],
	);

	return { phase, interim, error, levelRef, start, stop, toggle, clearError: () => setError(null) };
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

interface WhisperApiStatus {
	available: boolean;
	modelDownloaded: boolean;
	download: { active: boolean; received: number; total: number; error: string } | null;
}

/** The one-time local dictation model download: start button, then progress.
 *  The server checks the file's integrity automatically. */
export function WhisperModelDownload({ onDone }: { onDone?: () => void }) {
	const [status, setStatus] = useState<WhisperApiStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const timer = useRef<ReturnType<typeof setInterval> | null>(null);

	const poll = useCallback(async () => {
		try {
			const res = await fetch("/api/stt/whisper", { cache: "no-store" });
			const data = (await res.json()) as WhisperApiStatus;
			setStatus(data);
			if (data.modelDownloaded) {
				if (timer.current) clearInterval(timer.current);
				setBusy(false);
				onDone?.();
			} else if (!data.download?.active && data.download?.error) {
				if (timer.current) clearInterval(timer.current);
				setBusy(false);
			}
		} catch {
			// A failed poll is not fatal; the next one may land.
		}
	}, [onDone]);

	useEffect(
		() => () => {
			if (timer.current) clearInterval(timer.current);
		},
		[],
	);

	const begin = async () => {
		setBusy(true);
		try {
			await fetch("/api/stt/whisper", { method: "POST" });
		} catch {
			// The poll below surfaces the state.
		}
		void poll();
		if (timer.current) clearInterval(timer.current);
		timer.current = setInterval(() => void poll(), 1000);
	};

	if (status?.modelDownloaded) return <span className="text-xs text-muted">Local dictation model is downloaded.</span>;
	const dl = status?.download;
	const progress = busy && dl?.total ? `Downloading the model… ${Math.round((dl.received / dl.total) * 100)}%` : busy ? "Downloading the model…" : null;
	return (
		<span className="flex flex-wrap items-center gap-2">
			<button type="button" className="key key--sm" onClick={() => void begin()} disabled={busy}>
				Download the local model
			</button>
			<span className="text-xs text-muted">{progress ?? dl?.error ?? "About 142 MB, once. Your audio is then transcribed on this computer."}</span>
		</span>
	);
}

type FieldProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange"> & {
	value: string;
	onChange: (value: string) => void;
	/** Called once when dictated text is first added, so callers can record the note's source. */
	onDictated?: () => void;
	micSize?: "sm" | "md";
	footer?: ReactNode;
};

/** A textarea with a dictation button; finalised speech is appended to the text. */
export function DictationField({ value, onChange, onDictated, micSize = "md", footer, className, disabled, ...rest }: FieldProps) {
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
			onChange(next);
			onDictatedRef.current?.();
		},
		[onChange],
	);
	const dictation = useDictation({ language, engine, onFinal: handleFinal });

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
				{known && engine === "whisper" && whisperAvailable && !whisperModelReady && <WhisperModelDownload onDone={refresh} />}
				{dictation.interim && <span className="min-w-0 flex-1 truncate text-sm text-muted italic">{dictation.interim}</span>}
				{footer && <div className="ml-auto flex items-center gap-2">{footer}</div>}
			</div>
			{dictation.error && <p className="text-xs text-error">{dictation.error}</p>}
		</div>
	);
}
