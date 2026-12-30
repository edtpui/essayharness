import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, statSync } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { whisperLanguage } from "@/lib/text";
import type { WhisperStatus } from "@/lib/types";
import { HttpError } from "./errors";
import { dataDir } from "./store";

/* Local dictation: a whisper.cpp server run as a child of this process.
 *
 * The binary is a plain console program spawned with its window hidden, so
 * it never appears in the macOS Dock or menu bar or as a Windows window.
 * It binds to 127.0.0.1 on an ephemeral port, loads the model once, and
 * transcribes the short PCM segments the dictation UI posts here. Audio
 * exists only in memory and in the request to that loopback server; it is
 * never written to disk and never leaves this computer.
 *
 * The model is not bundled. It downloads on demand into the data folder
 * (models/ggml-base.bin) and its SHA-256 is checked against the pinned
 * hash automatically, so a truncated or corrupted download is rejected
 * without the user ever seeing a checksum. A file that goes bad later is
 * caught by its size, or by its hash when the engine fails to start. */

const MODEL_FILE = "ggml-base.bin";

/** Fixed facts about the engine and model. Only tests change them. */
export const whisperConfig = {
	modelUrl: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
	modelSha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
	modelBytes: 147_951_465,
	startTimeoutMs: 60_000,
	inferenceTimeoutMs: 180_000,
	/** Arguments placed before the engine's own. */
	leadingArgs: [] as string[],
};

export function whisperBinaryName(platform = process.platform, arch = process.arch): string {
	return `whisper-server-${platform}-${arch}${platform === "win32" ? ".exe" : ""}`;
}

/** Where the whisper-server binary lives, or null when this install has none. */
export function whisperBinaryPath(): string | null {
	const file = whisperBinaryName();
	const candidates: string[] = [];
	if (process.env.SE_WHISPER_BIN?.trim()) candidates.push(process.env.SE_WHISPER_BIN.trim());
	if (process.env.SE_WHISPER_DIR?.trim()) candidates.push(path.join(process.env.SE_WHISPER_DIR.trim(), file));
	candidates.push(path.join(/*turbopackIgnore: true*/ process.cwd(), "whisper-bin", file));
	for (const candidate of candidates) if (existsSync(candidate)) return candidate;
	// Source installs: a whisper-server on PATH is good enough.
	const plain = process.platform === "win32" ? "whisper-server.exe" : "whisper-server";
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, plain);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

export function modelPath(): string {
	return path.join(dataDir(), "models", MODEL_FILE);
}

/** True when the whole model is there. A truncated file counts as missing, so
 *  the app offers the download again. */
export function modelDownloaded(): boolean {
	try {
		return statSync(modelPath()).size === whisperConfig.modelBytes;
	} catch {
		return false;
	}
}

async function modelIntact(): Promise<boolean> {
	const hash = createHash("sha256");
	try {
		for await (const chunk of createReadStream(modelPath())) hash.update(chunk as Buffer);
	} catch {
		return false;
	}
	return hash.digest("hex") === whisperConfig.modelSha256;
}

const damagedPath = () => `${modelPath()}.damaged`;

export function whisperStatus(): WhisperStatus & { download: DownloadState | null } {
	return {
		available: whisperBinaryPath() !== null,
		modelDownloaded: modelDownloaded(),
		download: downloadState.active || downloadState.error ? { ...downloadState } : null,
	};
}

/* ---------- model download ---------- */

interface DownloadState {
	active: boolean;
	received: number;
	total: number;
	error: string;
}

const downloadState: DownloadState = { active: false, received: 0, total: 0, error: "" };

/** Fetches the model. With `again` it replaces a model that is already there;
 *  the old file stays in use until the new one has passed its check. */
export async function startModelDownload(again = false): Promise<void> {
	if (downloadState.active || (!again && modelDownloaded())) return;
	downloadState.active = true;
	downloadState.received = 0;
	downloadState.total = 0;
	downloadState.error = "";
	try {
		await mkdir(path.dirname(modelPath()), { recursive: true });
		const res = await fetch(whisperConfig.modelUrl, { redirect: "follow" });
		if (!res.ok || !res.body) throw new Error(`Model download failed (${res.status})`);
		downloadState.total = Number(res.headers.get("content-length") ?? 0);
		const part = `${modelPath()}.part`;
		const hash = createHash("sha256");
		const body = res.body as ReadableStream<Uint8Array>;
		async function* chunks() {
			const reader = body.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				hash.update(value);
				downloadState.received += value.byteLength;
				yield Buffer.from(value);
			}
		}
		await pipeline(Readable.from(chunks()), createWriteStream(part));
		if (hash.digest("hex") !== whisperConfig.modelSha256) {
			await rm(part, { force: true });
			throw new Error("The downloaded model failed its integrity check and was discarded. Try again.");
		}
		await rename(part, modelPath());
		await rm(damagedPath(), { force: true }).catch(() => {});
		// A running engine still has the old model in memory.
		if (child) stopEngine(child);
	} catch (err) {
		downloadState.error = err instanceof Error ? err.message : String(err);
	} finally {
		downloadState.active = false;
	}
}

/* ---------- the sidecar process ---------- */

let child: ChildProcess | null = null;
let childPort: number | null = null;
let starting: Promise<RunningEngine> | null = null;
let exitHookInstalled = false;

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = net.createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			const port = typeof address === "object" && address ? address.port : 0;
			probe.close(() => resolve(port));
		});
	});
}

/** Ends an engine process and forgets it, so the next request starts a fresh one. */
function stopEngine(proc: ChildProcess): void {
	if (child === proc) {
		child = null;
		childPort = null;
	}
	try {
		proc.kill("SIGKILL"); // a hung process may ignore a polite request
	} catch {
		// already gone
	}
}

/** Stops the engine if it is running. */
export function stopWhisperServer(): void {
	if (child) stopEngine(child);
}

/** True when the engine died on an instruction this processor does not have. */
export function unsupportedProcessor(code: number | null, signal: NodeJS.Signals | null): boolean {
	return signal === "SIGILL" || code === 0xc000001d;
}

async function waitForServer(proc: ChildProcess, port: number): Promise<void> {
	const deadline = Date.now() + whisperConfig.startTimeoutMs;
	for (;;) {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
			await res.arrayBuffer();
			return;
		} catch {
			if (child !== proc) throw new HttpError(502, "The local dictation engine stopped while starting.");
			if (Date.now() > deadline) throw new HttpError(502, "The local dictation engine did not start. Try again.");
			await new Promise((r) => setTimeout(r, 250));
		}
	}
}

/** Sets a damaged model aside, so the app offers the download again. */
async function setAsideDamagedModel(): Promise<boolean> {
	if (!existsSync(modelPath()) || (await modelIntact())) return false;
	await rm(damagedPath(), { force: true });
	await rename(modelPath(), damagedPath());
	return true;
}

interface RunningEngine {
	proc: ChildProcess;
	port: number;
}

/** Starts whisper-server if needed and returns it with its loopback port. */
async function ensureWhisperServer(): Promise<RunningEngine> {
	// First, because the process is recorded before it is ready to answer.
	if (starting) return starting;
	if (child && childPort && !child.killed) return { proc: child, port: childPort };
	starting = (async () => {
		const binary = whisperBinaryPath();
		if (!binary) throw new HttpError(400, "Local dictation is not available in this install. It ships with the desktop app.");
		if (!modelDownloaded()) throw new HttpError(400, "Download the local dictation model first (Settings, or the prompt beside the Dictate button).");
		const port = await freePort();
		const production = process.env.NODE_ENV === "production";
		const proc = spawn(/*turbopackIgnore: true*/ binary, [...whisperConfig.leadingArgs, "-m", modelPath(), "--host", "127.0.0.1", "--port", String(port)], {
			windowsHide: true,
			stdio: ["ignore", production ? "ignore" : "inherit", "pipe"],
		});
		child = proc;
		childPort = port;
		// Kept only until the engine is up: it explains a failed start in the log.
		let ready = false;
		let lastWords = "";
		proc.stderr?.on("data", (chunk: Buffer) => {
			if (!production) process.stderr.write(chunk);
			if (!ready) lastWords = (lastWords + chunk.toString("utf8")).slice(-2000);
		});
		let badProcessor = false;
		proc.once("exit", (code, signal) => {
			badProcessor = unsupportedProcessor(code, signal);
			if (!ready) console.error(`[whisper] the engine exited while starting (code ${code}, signal ${signal})`, lastWords);
			if (child === proc) {
				child = null;
				childPort = null;
			}
		});
		proc.once("error", () => {
			if (child === proc) {
				child = null;
				childPort = null;
			}
		});
		if (!exitHookInstalled) {
			exitHookInstalled = true;
			const killChild = () => {
				try {
					child?.kill();
				} catch {
					// already gone
				}
			};
			process.once("exit", killChild);
			// A bare signal death skips the exit hook; kill the sidecar there
			// too, then let the signal proceed if nothing else handles it.
			for (const sig of ["SIGTERM", "SIGINT"] as const) {
				process.on(sig, () => {
					killChild();
					if (process.listenerCount(sig) <= 1) process.kill(process.pid, sig);
				});
			}
		}
		try {
			await waitForServer(proc, port);
		} catch (err) {
			stopEngine(proc);
			if (badProcessor) {
				throw new HttpError(502, "Local dictation needs a processor with AVX2, which this computer does not have. You can switch to Deepgram in Settings.");
			}
			if (await setAsideDamagedModel()) {
				throw new HttpError(502, "The local dictation model was damaged, so it was set aside. Download it again in Settings, then dictate.");
			}
			throw err;
		}
		ready = true;
		lastWords = "";
		return { proc, port };
	})();
	try {
		return await starting;
	} finally {
		starting = null;
	}
}

/* ---------- transcription ---------- */

/** Wraps raw 16-bit mono PCM in a WAV container whisper-server can read. */
export function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + pcm.length, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(1, 22); // mono
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(sampleRate * 2, 28); // byte rate
	header.writeUInt16LE(2, 32); // block align
	header.writeUInt16LE(16, 34); // bits per sample
	header.write("data", 36);
	header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm]);
}

/** whisper-server puts each segment on its own line, often mid-sentence. Each
 *  segment already carries its leading space where one belongs. */
export function joinSegments(text: string): string {
	return text.replace(/[\r\n]+/g, "").replace(/ {2,}/g, " ").trim();
}

/** Transcribes one segment of 16-bit mono PCM with the local engine. */
export async function transcribePcm(pcm: Buffer, sampleRate: number, language: string): Promise<string> {
	const { proc, port } = await ensureWhisperServer();
	const form = new FormData();
	form.append("file", new Blob([new Uint8Array(pcmToWav(pcm, sampleRate))], { type: "audio/wav" }), "segment.wav");
	form.append("response_format", "json");
	// Always sent: without it the engine assumes English.
	form.append("language", whisperLanguage(language));
	let res: Response;
	let body: string;
	try {
		res = await fetch(`http://127.0.0.1:${port}/inference`, { method: "POST", body: form, signal: AbortSignal.timeout(whisperConfig.inferenceTimeoutMs) });
		body = await res.text();
	} catch {
		// Hung or gone. Either way this process will not recover by itself.
		stopEngine(proc);
		throw new HttpError(502, "The local dictation engine did not answer. It will restart when you try again.");
	}
	if (!res.ok) throw new HttpError(502, `The local dictation engine returned an error (${res.status}).`);
	let text: unknown;
	try {
		text = (JSON.parse(body) as { text?: unknown }).text;
	} catch {
		text = "";
	}
	return joinSegments(typeof text === "string" ? text : "");
}

/** Model size on disk, for status displays. */
export async function modelSize(): Promise<number> {
	try {
		return (await stat(modelPath())).size;
	} catch {
		return 0;
	}
}
