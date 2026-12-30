import assert from "node:assert/strict";
import { test } from "node:test";
import { SettingsInputSchema, SettingsSchema } from "@/lib/types";
import { joinSegments, pcmToWav, whisperBinaryName } from "@/server/whisper";

test("pcmToWav writes a valid 16-bit mono WAV header", () => {
	const pcm = Buffer.alloc(3200, 7); // 0.1 s at 16 kHz
	const wav = pcmToWav(pcm, 16000);
	assert.equal(wav.length, 44 + pcm.length);
	assert.equal(wav.toString("ascii", 0, 4), "RIFF");
	assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
	assert.equal(wav.toString("ascii", 8, 12), "WAVE");
	assert.equal(wav.readUInt16LE(20), 1); // PCM
	assert.equal(wav.readUInt16LE(22), 1); // mono
	assert.equal(wav.readUInt32LE(24), 16000);
	assert.equal(wav.readUInt16LE(34), 16);
	assert.equal(wav.toString("ascii", 36, 40), "data");
	assert.equal(wav.readUInt32LE(40), pcm.length);
	assert.ok(wav.subarray(44).equals(pcm));
});

test("whisper is the default dictation engine, deepgram is opt-in", () => {
	assert.equal(SettingsSchema.parse({}).dictationEngine, "whisper");
	const base = {
		mainModel: { provider: "anthropic", model: "claude-opus-5-5" },
		extractionModel: null,
		customBaseUrl: "",
		customName: "",
		dictationLanguage: "en",
		maxQuestions: null,
	};
	assert.equal(SettingsInputSchema.parse({ ...base, dictationEngine: "whisper" }).dictationEngine, "whisper");
	assert.equal(SettingsInputSchema.parse({ ...base, dictationEngine: "deepgram" }).dictationEngine, "deepgram");
	assert.throws(() => SettingsInputSchema.parse({ ...base, dictationEngine: "cloud" }));
});

test("whisper binary names are per platform and architecture", () => {
	assert.equal(whisperBinaryName("darwin", "arm64"), "whisper-server-darwin-arm64");
	assert.equal(whisperBinaryName("darwin", "x64"), "whisper-server-darwin-x64");
	assert.equal(whisperBinaryName("win32", "x64"), "whisper-server-win32-x64.exe");
	assert.equal(whisperBinaryName("linux", "x64"), "whisper-server-linux-x64");
});

test("a phrase whisper split into segments comes back as one line", () => {
	// whisper-server ends every segment with a newline; the next one carries its own leading space.
	assert.equal(joinSegments(" We had about\n 600 pounds of meat thawing.\n"), "We had about 600 pounds of meat thawing.");
	assert.equal(joinSegments(" This is one.\r\n  This is two.\r\n"), "This is one. This is two.");
	// no leading space means the text continues: a split word, or a language written without spaces
	assert.equal(joinSegments("今天天气\n很好。\n"), "今天天气很好。");
	assert.equal(joinSegments("\n"), "");
});
