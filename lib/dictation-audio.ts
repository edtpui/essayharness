/* The parts of dictation that need no microphone: cutting the audio into
 * phrases, transcribing them in order, and noticing that nothing is heard. */

const PAUSE_MS = 900;
const MAX_PHRASE_MS = 20_000;
const MIN_PHRASE_MS = 350;
/** Above this level (RMS) a sound always counts as voice; in a quiet recording, less does. */
const VOICE_RMS = 0.015;
const QUIET_VOICE_RMS = 0.004;
/** Level readings (8 ms each) that must be voice, so one click is not a phrase. */
const VOICED_READINGS = 3;
/** Below this the microphone is sending nothing at all. */
const SILENT_RMS = 0.0005;
const NOT_HEARD_MS = 5000;

export interface Phrase {
	pcm: Uint8Array<ArrayBuffer>;
	sampleRate: number;
}

/** Collects 16-bit mono audio and cuts it into phrases at pauses. */
export class PhraseBuffer {
	/** Voice was heard at some point in this recording. */
	heard = false;
	private chunks: ArrayBuffer[] = [];
	private bytes = 0;
	private voiced = 0;
	private lastVoiceAt = 0;
	private noise = VOICE_RMS / 3;
	private loudest = 0;

	constructor(private startedAt: number) {}

	level(rms: number, now: number): void {
		this.loudest = Math.max(this.loudest, rms);
		// The background level: follows quiet at once and creeps up slowly, so speech does not count as noise.
		this.noise += (rms - this.noise) * (rms < this.noise ? 0.05 : 0.0005);
		if (rms < Math.min(VOICE_RMS, Math.max(QUIET_VOICE_RMS, this.noise * 3))) return;
		this.lastVoiceAt = now;
		if (++this.voiced >= VOICED_READINGS) this.heard = true;
	}

	push(audio: ArrayBuffer): void {
		this.chunks.push(audio);
		this.bytes += audio.byteLength;
	}

	/** The phrase that has just ended, if one has. */
	next(now: number, sampleRate: number): Phrase | null {
		const ms = (this.bytes / 2 / sampleRate) * 1000;
		const voiced = this.voiced >= VOICED_READINGS;
		if (ms >= MAX_PHRASE_MS) return voiced ? this.take(sampleRate) : this.drop();
		return voiced && ms >= MIN_PHRASE_MS && now - this.lastVoiceAt >= PAUSE_MS ? this.take(sampleRate) : null;
	}

	/** What is left when recording stops. A recording with no clear voice in it
	 *  is still sent if there was any sound: the speaker may just be quiet. */
	last(sampleRate: number): Phrase | null {
		if (!this.bytes) return null;
		return this.voiced >= VOICED_READINGS || (!this.heard && this.loudest >= SILENT_RMS) ? this.take(sampleRate) : this.drop();
	}

	/** True when someone has been recording for a while and nothing was heard. */
	notHeard(now: number): boolean {
		return !this.heard && now - this.startedAt >= NOT_HEARD_MS;
	}

	private take(sampleRate: number): Phrase {
		const pcm = new Uint8Array(this.bytes);
		let offset = 0;
		for (const chunk of this.chunks) {
			pcm.set(new Uint8Array(chunk), offset);
			offset += chunk.byteLength;
		}
		this.drop();
		return { pcm, sampleRate };
	}

	private drop(): null {
		this.chunks = [];
		this.bytes = 0;
		this.voiced = 0;
		return null;
	}
}

export interface QueueState {
	/** Phrases not transcribed yet, including any that failed. */
	waiting: number;
	/** Why transcription stopped, or null. The failed phrase and all after it are kept. */
	error: string | null;
}

/** Transcribes phrases one at a time, in order. After a failure it stops and
 *  keeps the audio until retry() or discard(). */
export class PhraseQueue<P = Phrase> {
	onText: (text: string) => void = () => undefined;
	onChange: (state: QueueState) => void = () => undefined;
	private phrases: P[] = [];
	private running = false;
	private error: string | null = null;
	private idlers: (() => void)[] = [];

	constructor(private transcribe: (phrase: P) => Promise<string>) {}

	/** A phrase is being transcribed right now. */
	get busy(): boolean {
		return this.running;
	}

	get state(): QueueState {
		return { waiting: this.phrases.length, error: this.error };
	}

	add(phrase: P): void {
		this.phrases.push(phrase);
		this.onChange(this.state);
		if (!this.error) void this.run();
	}

	retry(): void {
		if (!this.error) return;
		this.error = null;
		this.onChange(this.state);
		void this.run();
	}

	/** Gives up on the phrases that could not be transcribed. */
	discard(): void {
		if (!this.error) return;
		this.phrases = [];
		this.error = null;
		this.onChange(this.state);
	}

	/** Resolves once nothing more will arrive without a retry. */
	idle(): Promise<void> {
		return this.running ? new Promise((resolve) => this.idlers.push(resolve)) : Promise.resolve();
	}

	private async run(): Promise<void> {
		if (this.running) return;
		this.running = true;
		while (this.phrases.length && !this.error) {
			try {
				const text = await this.transcribe(this.phrases[0]!);
				this.phrases.shift();
				if (text.trim()) this.onText(text);
			} catch (err) {
				this.error = err instanceof Error ? err.message : String(err);
			}
			this.onChange(this.state);
		}
		this.running = false;
		for (const resolve of this.idlers.splice(0)) resolve();
	}
}

/* ---------- the speech model download ---------- */

export interface ModelDownload {
	active: boolean;
	received: number;
	total: number;
	error: string;
}

/** Failed status checks in a row before the download is reported as lost. */
export const MAX_STATUS_FAILURES = 5;

/** The download after a status check. `failures` counts the checks that got no answer in a row. */
export function afterStatusCheck(current: ModelDownload | null, answer: ModelDownload | null | "failed", failures: number): { download: ModelDownload | null; finished: boolean } {
	if (answer === "failed") {
		if (failures < MAX_STATUS_FAILURES || !current?.active) return { download: current, finished: false };
		return { download: { ...current, active: false, error: "Lost contact with the app, so the download's progress is unknown. Try again." }, finished: false };
	}
	return { download: answer, finished: Boolean(current?.active) && !answer?.active && !answer?.error };
}

export function downloadPercent(d: ModelDownload): number | null {
	return d.total ? Math.min(100, Math.round((d.received / d.total) * 100)) : null;
}
