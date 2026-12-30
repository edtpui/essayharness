import assert from "node:assert/strict";
import { test } from "node:test";
import { DICTATION_LANGUAGES, WHISPER_LANGUAGES, whisperLanguage, whisperLanguageChoice } from "@/lib/text";

test("regional and multilingual codes become codes Whisper knows", () => {
	assert.equal(whisperLanguage("en-US"), "en");
	assert.equal(whisperLanguage("zh-HK"), "zh");
	assert.equal(whisperLanguage("PT"), "pt");
	assert.equal(whisperLanguage("multi"), "auto");
	assert.equal(whisperLanguage("auto"), "auto");
	assert.equal(whisperLanguage(""), "auto");
});

test("the Whisper list has one entry per language and works after an engine switch", () => {
	const sent = WHISPER_LANGUAGES.map((l) => whisperLanguage(l.code));
	assert.equal(new Set(sent).size, sent.length);
	const deepgram = new Set(DICTATION_LANGUAGES.map((l) => l.code));
	for (const l of WHISPER_LANGUAGES) assert.ok(deepgram.has(l.code), l.code);
	for (const l of DICTATION_LANGUAGES) {
		assert.equal(whisperLanguage(whisperLanguageChoice(l.code)), whisperLanguage(l.code), `${l.code} has an entry`);
	}
	assert.equal(whisperLanguageChoice("en-GB"), "en");
	assert.equal(whisperLanguageChoice("zh-TW"), "zh-CN");
});
