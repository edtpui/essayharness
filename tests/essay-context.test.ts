import assert from "node:assert/strict";
import { test } from "node:test";
import { budgetsFor, renderBank, renderBrief, renderConversation, renderOtherParts } from "@/server/context";
import { renderHistory } from "@/server/chat";
import { tightenInstruction } from "@/server/prompts";
import { ChatMessageSchema, EssaySchema, ExperienceSchema, SettingsInputSchema, SettingsSchema, type Experience } from "@/lib/types";

const at = "2026-11-01T00:00:00.000Z";
const exp = (n: number): Experience =>
	ExperienceSchema.parse({
		id: `exp_${String(n).padStart(12, "0")}`,
		title: `Story ${n}`,
		category: "work",
		summary: `Summary ${n}`,
		details: "d".repeat(1300),
		outcomes: `Outcome ${n}.`,
		createdAt: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(),
		updatedAt: at,
	});
const msg = (role: "user" | "assistant", text: string) => ChatMessageSchema.parse({ id: "m_aaaaaaaaaaaa", createdAt: at, role, text });
const essay = (extra: object) => EssaySchema.parse({ id: "ess_aaaaaaaaaaaa", createdAt: at, updatedAt: at, title: "T", prompt: "P", ...extra });

test("the latest message reaches the coach whole, and long older ones keep both ends", () => {
	const story = `${"I went to the library again. ".repeat(180)}Now work that in.`;
	assert.ok(story.length > 5000);
	const latest = renderHistory([msg("assistant", "Tell me."), msg("user", story)]);
	assert.ok(latest.includes(story));
	const older = renderHistory([msg("user", story), msg("assistant", "Done."), msg("user", "Thanks")]);
	assert.ok(older.length < 4000);
	assert.match(older, /Now work that in\./);
});

test("history drops the oldest messages first when the budget is small, never the latest", () => {
	const text = renderHistory([msg("user", "first"), msg("assistant", "second"), msg("user", "x".repeat(500))], 20);
	assert.doesNotMatch(text, /first/);
	assert.match(text, /second/);
	assert.ok(text.includes("x".repeat(500)));
});

test("a bank over the budget is sent in full as far as it fits, wanted experiences first", () => {
	const bank = Array.from({ length: 140 }, (_, i) => exp(i));
	const { text, complete, summarized } = renderBank(bank, 150_000, new Set([bank[139]!.id]));
	assert.equal(complete, false);
	assert.ok(text.length <= 150_500, String(text.length));
	assert.ok(text.length > 130_000, "the budget is used");
	assert.match(text, /Outcome 139\./, "a wanted experience is in full however new it is");
	assert.match(text, /Outcome 0\./);
	assert.ok(summarized > 0 && summarized < 60, String(summarized));
	assert.equal(text.match(/Outcome \d+\./g)!.length, 140 - summarized);
	const summaries = /<summaries_only count="(\d+)"[\s\S]*<\/summaries_only>/.exec(text)!;
	assert.equal(Number(summaries[1]), summarized);
	for (const e of bank) assert.ok(text.includes(e.id), e.id);

	const whole = renderBank(bank.slice(0, 5));
	assert.equal(whole.complete, true);
	assert.doesNotMatch(whole.text, /summaries_only/);
});

test("a known context size shrinks what is sent; an unknown one changes nothing", () => {
	assert.equal(budgetsFor(null).bank, 150_000);
	assert.equal(budgetsFor(1_000_000).bank, 150_000);
	const small = budgetsFor(8192);
	const { text } = renderBank(Array.from({ length: 300 }, (_, i) => exp(i)), small.bank);
	const total = text.length + small.conversation + small.voice;
	assert.ok(total < 8192 * 3, String(total));
	assert.match(text, /older experiences are not listed/);
	assert.equal(SettingsSchema.parse({}).contextTokens, null);
	assert.equal(SettingsInputSchema.shape.contextTokens.parse(32768), 32768);
	assert.throws(() => SettingsInputSchema.shape.contextTokens.parse(10));
});

test("the conversation keeps what fits and says what was left out", () => {
	const said = [
		{ text: "About 40.", question: "How many came?", entryId: "ent_a" },
		{ text: "y".repeat(90), question: "", entryId: null },
		{ text: "z".repeat(200), question: "", entryId: null },
	];
	const { text, dropped } = renderConversation(said, 240);
	assert.match(text, /\(asked: How many came\?\) About 40\./);
	assert.ok(text.includes("z".repeat(200)));
	assert.deepEqual(dropped, [said[1]]);
});

test("only the coach is told to research criteria and ask", () => {
	const e = essay({ criteriaResearch: true });
	assert.match(renderBrief(e), /get their confirmation/);
	assert.doesNotMatch(renderBrief(e, "writer"), /confirmation|research/);
	assert.match(renderBrief(essay({ criteriaResearch: true, criteria: "Grit" }), "writer"), /Grit/);
});

test("sibling questions show what their drafts are about", () => {
	const plan = { createdAt: at, model: "m", assessment: "", angles: [{ title: "A", pitch: "", experienceIds: [exp(1).id] }], recommendedAngle: 0, ready: true };
	const version = { id: "v_aaaaaaaaaaaa", createdAt: at, kind: "draft", text: "The robot fell over at regionals.", words: 6, characters: 33, experienceIds: [exp(2).id] };
	const e = essay({ parts: [{ id: "part_1", prompt: "One" }, { id: "part_2", prompt: "Two", plan, versions: [version] }] });
	const text = renderOtherParts(e, "part_1", [exp(1), exp(2), exp(3)]);
	assert.match(text, /The robot fell over at regionals/);
	assert.match(text, /Stories it uses: Story 1; Story 2$/m);
});

test("the cut instruction gives the exact excess", () => {
	assert.match(tightenInstruction(712, { unit: "words", value: 650 }), /712 words, 62 over the limit of 650/);
});
