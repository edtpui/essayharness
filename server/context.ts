import { CATEGORY_LABELS, type Angle, type ChatMessage, type Entry, type Essay, type EssayPart, type Experience, type Profile, type Question } from "@/lib/types";
import { formatLimit, truncate } from "@/lib/text";

/* Renders the applicant's material into the tagged text the prompts expect.
 * Order is kept stable (oldest first) so the cacheable prefix of a request
 * changes as little as possible between calls. */

export const BANK_BUDGET_CHARS = 150_000;

/** The most characters each kind of material may take up in one request. */
export interface Budgets {
	bank: number;
	conversation: number;
	history: number;
	voice: number;
}

const DEFAULT_BUDGETS: Budgets = { bank: BANK_BUDGET_CHARS, conversation: 30_000, history: 90_000, voice: 9000 };

/** Budgets that fit a context of this many tokens, or the defaults when it is not known. */
export function budgetsFor(contextTokens: number | null): Budgets {
	if (!contextTokens) return DEFAULT_BUDGETS;
	// Three characters a token leaves room for the reply; the fixed part covers
	// the instructions, the brief and the current draft.
	const usable = Math.max(2000, contextTokens * 3 - 12_000);
	const share = (part: number, max: number) => Math.min(max, Math.floor(usable * part));
	return {
		bank: share(0.6, DEFAULT_BUDGETS.bank),
		conversation: share(0.2, DEFAULT_BUDGETS.conversation),
		history: share(0.2, DEFAULT_BUDGETS.history),
		voice: share(0.1, DEFAULT_BUDGETS.voice),
	};
}

/** Shortens a long text but keeps both ends: a request often comes last. */
export function truncateMiddle(text: string, max: number): string {
	if (text.length <= max) return text;
	const head = Math.floor(max / 2);
	return `${text.slice(0, head).trimEnd()} […] ${text.slice(text.length - (max - head)).trimStart()}`;
}

export function byCreated<T extends { createdAt: string }>(items: T[]): T[] {
	return [...items].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function renderExperience(e: Experience): string {
	const meta = [CATEGORY_LABELS[e.category], e.timeframe.trim()].filter(Boolean).join(", ");
	const lines = [`[${e.id}] ${e.title}${meta ? ` (${meta})` : ""}`];
	const add = (label: string, value: string) => {
		if (value.trim()) lines.push(`${label}: ${value.trim()}`);
	};
	add("Summary", e.summary);
	add("Role", e.role);
	add("What happened", e.details);
	add("What I did", e.actions);
	add("Outcomes", e.outcomes);
	add("Reflections", e.reflections);
	if (e.skills.length) lines.push(`Shows: ${e.skills.join(", ")}`);
	if (e.people.length) lines.push(`People: ${e.people.join("; ")}`);
	if (e.quotes.length) lines.push(`In my words: ${e.quotes.map((q) => `"${q}"`).join(" ")}`);
	return lines.join("\n");
}

export function renderIndexLine(e: Experience): string {
	return `[${e.id}] ${e.title} — ${e.category}${e.timeframe ? `, ${e.timeframe}` : ""}: ${truncate(e.summary || e.details, 300)}`;
}

export function renderBankIndex(list: Experience[]): string {
	return `<bank_index>\n${list.length ? byCreated(list).map(renderIndexLine).join("\n") : "(empty)"}\n</bank_index>`;
}

/** One line per experience, cut down to titles and then to the newest when even that is too long. */
function indexLines(ordered: Experience[], budget: number): string {
	const summaries = ordered.map(renderIndexLine).join("\n");
	if (summaries.length <= budget) return summaries;
	const kept: string[] = [];
	let used = 0;
	for (const e of [...ordered].reverse()) {
		const line = `[${e.id}] ${truncate(e.title, 80)}`;
		if (used + line.length + 1 > budget) break;
		used += line.length + 1;
		kept.unshift(line);
	}
	const left = ordered.length - kept.length;
	if (left) kept.unshift(`(${left} older experience${left === 1 ? " is" : "s are"} not listed: no room)`);
	return kept.join("\n");
}

/** The experiences outside the chosen angle, so the writer knows they exist. */
export function renderOtherExperiences(list: Experience[], budget: number): string {
	if (!list.length) return "";
	return `<other_experiences note="Also in the applicant's bank, outside the chosen angle. Only a summary of each is shown. Use one only when the applicant's request calls for it, and then only what its summary says.">\n${indexLines(byCreated(list), budget)}\n</other_experiences>`;
}

/** The whole bank in full. When it is too large, as many experiences in full as
 *  fit, those in `first` before the others, and a summary line for the rest. */
export function renderBank(
	list: Experience[],
	budget = BANK_BUDGET_CHARS,
	first: ReadonlySet<string> = new Set(),
): { text: string; complete: boolean; summarized: number } {
	if (!list.length) return { text: "<experience_bank>\n(empty)\n</experience_bank>", complete: true, summarized: 0 };
	const ordered = byCreated(list);
	const full = ordered.map(renderExperience).join("\n\n");
	if (full.length <= budget) return { text: `<experience_bank count="${list.length}">\n${full}\n</experience_bank>`, complete: true, summarized: 0 };

	const lineCost = (e: Experience) => renderIndexLine(e).length + 1;
	const allLines = ordered.reduce((n, e) => n + lineCost(e), 0);
	const reserve = Math.min(allLines, Math.floor(budget * 0.4));
	let room = budget - reserve;
	const inFull = new Set<string>();
	// Oldest first within each group, so a new experience changes as little of the prompt as possible.
	for (const e of [...ordered.filter((x) => first.has(x.id)), ...ordered.filter((x) => !first.has(x.id))]) {
		// An experience sent in full gives back the line held for it.
		const cost = renderExperience(e).length + 2 - (reserve === allLines ? lineCost(e) : 0);
		if (cost > room) continue;
		room -= cost;
		inFull.add(e.id);
	}
	const whole = ordered.filter((e) => inFull.has(e.id)).map(renderExperience);
	const rest = ordered.filter((e) => !inFull.has(e.id));
	const lines = indexLines(rest, Math.max(200, budget - whole.join("\n\n").length));
	const summaries = `<summaries_only count="${rest.length}" note="The bank is too large to send whole, so only a summary of each of these is shown. Their details exist but are not here.">\n${lines}\n</summaries_only>`;
	return {
		text: `<experience_bank count="${list.length}" in_full="${whole.length}">\n${[...whole, summaries].join("\n\n")}\n</experience_bank>`,
		complete: false,
		summarized: rest.length,
	};
}

export function renderProfile(p: Profile): string {
	const rows: [string, string][] = [
		["Name", p.name],
		["Education", p.education],
		["Intended field of study", p.field],
		["Goals", p.goals],
		["Location", p.location],
		["Other facts", p.other],
	];
	const body = rows.filter(([, v]) => v.trim()).map(([k, v]) => `${k}: ${v.trim()}`);
	return `<profile>\n${body.length ? body.join("\n") : "(not filled in)"}\n</profile>`;
}

/** `writer` is for calls that can't talk to the applicant: they are not told to
 *  research criteria or to ask for confirmation. */
export function renderBrief(essay: Essay, reader: "coach" | "writer" = "coach"): string {
	const unconfirmed =
		reader === "writer"
			? "Selection criteria and values: none confirmed yet. Work from the question itself and don't claim to know them."
			: "Selection criteria and values: not provided. The applicant asked you to research them yourself: work them out from what you know about this application or program, present them to the applicant in the chat and get their confirmation before you rely on them, and if you cannot identify them, ask the applicant to provide them. Never invent criteria.";
	const lines = [
		essay.scholarship.trim() ? `Application or program: ${essay.scholarship.trim()}` : "",
		`Application: ${essay.title.trim()}`,
		essay.parts.length > 1 ? `This application has ${essay.parts.length} questions, worked on in this one chat. The question in focus is given separately.` : "",
		essay.criteria.trim()
			? `Selection criteria and values:\n${essay.criteria.trim()}`
			: essay.criteriaResearch
				? unconfirmed
				: "",
		essay.notes.trim() ? `The applicant's notes for this application:\n${essay.notes.trim()}` : "",
	].filter(Boolean);
	return `<essay_brief>\n${lines.join("\n\n")}\n</essay_brief>`;
}

/** The question currently in focus: its prompt and its own length limit. */
export function renderPart(essay: Essay, part: EssayPart): string {
	const index = essay.parts.findIndex((p) => p.id === part.id);
	const label = essay.parts.length > 1 ? `Question ${index + 1} of ${essay.parts.length}` : "The question";
	return `<current_question note="${label} being worked on right now">\nPrompt:\n${part.prompt.trim()}\n\nLength limit: ${formatLimit(part.limit)}\n</current_question>`;
}

/** The sibling questions of the same application, with how far each has got and
 *  what its draft is about, so answers across one application stay coherent. */
export function renderOtherParts(essay: Essay, activePartId: string, bank: Experience[] = []): string {
	const others = essay.parts.map((p, i) => ({ p, i })).filter(({ p }) => p.id !== activePartId);
	if (!others.length) return "";
	const lines = others.map(({ p, i }) => {
		const latest = p.versions.at(-1);
		const angle = p.plan && !p.plan.stale ? (p.plan.angles[p.selectedAngle] ?? p.plan.angles[0]) : undefined;
		const used = new Set([...(angle?.experienceIds ?? []), ...(latest?.experienceIds ?? [])]);
		const stories = bank.filter((e) => used.has(e.id)).map((e) => e.title);
		const status = latest
			? `draft written, ${latest.words} words${angle ? `, built on the angle "${angle.title}"` : ""}`
			: p.plan
				? "planned, no draft yet"
				: "not started";
		return [
			`Question ${i + 1}: ${truncate(p.prompt.trim(), 240)} — ${status}`,
			stories.length ? `Stories it uses: ${stories.join("; ")}` : "",
			latest ? `Its draft begins: ${truncate(latest.text.replace(/\s+/g, " ").trim(), 600)}` : "",
		]
			.filter(Boolean)
			.join("\n");
	});
	return `<other_questions note="The other questions in this same application. The same readers will read every answer together, so do not build two answers on the same story unless the applicant asks for that. Drafts are shown to avoid overlap, not as a source of facts.">\n${lines.join("\n")}\n</other_questions>`;
}

export interface AnswerPair {
	question: string;
	answer: string;
}

export function renderAnswers(pairs: AnswerPair[]): string {
	if (!pairs.length) return "";
	const body = pairs.map((p) => `Q: ${p.question.trim()}\nA: ${p.answer.trim()}`).join("\n\n");
	return `<answers note="The applicant's own answers to questions about this essay">\n${body}\n</answers>`;
}

export function renderPreviousQuestions(questions: Question[]): string {
	if (!questions.length) return "<previous_questions>\n(none)\n</previous_questions>";
	return `<previous_questions>\n${questions.map((q) => `- (${q.status}) ${q.question}`).join("\n")}\n</previous_questions>`;
}

export interface VoiceSample {
	label: string;
	text: string;
}

export function renderVoiceSamples(samples: VoiceSample[]): string {
	if (!samples.length) return "";
	const body = samples.map((s) => `--- ${s.label} ---\n${s.text.trim()}`).join("\n\n");
	return `<voice_samples note="The applicant's own words. Match their voice; facts here are valid material too.">\n${body}\n</voice_samples>`;
}

export function renderAngle(angle: Angle | null): string {
	if (!angle) return "<chosen_angle>\nNone chosen: pick the strongest angle the material supports.\n</chosen_angle>";
	const outline = angle.outline.length
		? angle.outline
				.map((b, i) => `${i + 1}. ${b.beat}${b.experienceIds.length ? ` [${b.experienceIds.join(", ")}]` : ""}`)
				.join("\n")
		: "(none)";
	return `<chosen_angle>\nTitle: ${angle.title}\nPitch: ${angle.pitch}\nOutline:\n${outline}\n</chosen_angle>`;
}

export function renderNote(entry: Entry): string {
	const date = entry.createdAt.slice(0, 10);
	const attrs = [`source="${entry.source}"`, `date="${date}"`, entry.title ? `title="${entry.title.replace(/"/g, "'")}"` : ""]
		.filter(Boolean)
		.join(" ");
	const question = entry.prompt.trim() ? `<question>${entry.prompt.trim()}</question>\n` : "";
	return `<note ${attrs}>\n${question}${entry.text.trim()}\n</note>`;
}

/** An applicant message as it stands now: a message saved as a note follows
 *  later corrections to that note, and is null once the note was deleted. */
function currentText(message: ChatMessage, notes: Notes): string | null {
	if (!message.entryId || notes.unreadable.has(message.entryId)) return message.text;
	return notes.byId.get(message.entryId)?.text ?? null;
}

export interface Notes {
	byId: ReadonlyMap<string, Entry>;
	/** Damaged on disk, which is not the same as deleted. */
	unreadable: ReadonlySet<string>;
}

/** The chat with corrected notes in place of what was first said. */
export function currentMessages(messages: ChatMessage[], notes: Notes): ChatMessage[] {
	return messages.map((m) => (m.role === "user" ? { ...m, text: currentText(m, notes) ?? "(The applicant withdrew this message.)" } : m));
}

/** What the coach asked in the reply just before a message, so that "About 40." can be understood. */
export function questionBefore(messages: ChatMessage[], index: number): string {
	const before = messages[index - 1];
	if (before?.role !== "assistant") return "";
	const asked = before.text.match(/[^.?!\n]+\?/g) ?? [];
	return truncate(asked.slice(-3).map((q) => q.trim()).join(" "), 400);
}

export interface Said {
	text: string;
	/** The question this answers, if known. */
	question: string;
	entryId: string | null;
}

/** What the applicant has said in the chat, each with the question it answers. */
export function saidInChat(messages: ChatMessage[], notes: Notes, answered: ReadonlyMap<string, string>): Said[] {
	return messages.flatMap((m, i) => {
		const text = m.role === "user" ? currentText(m, notes)?.trim() : "";
		if (!text) return [];
		const linked = m.entryId ? answered.get(m.entryId) : undefined;
		return [{ text, question: linked ?? (text.length <= 400 ? questionBefore(messages, i) : ""), entryId: m.entryId }];
	});
}

/** What the applicant has said in this essay's chat: their own words, so valid
 *  material. Newest kept when long; `dropped` is what did not fit. */
export function renderConversation(said: Said[], budget = 30_000): { text: string; dropped: Said[] } {
	const kept: string[] = [];
	const dropped: Said[] = [];
	let used = 0;
	for (let i = said.length - 1; i >= 0; i--) {
		const item = said[i]!;
		const line = `- ${item.question ? `(asked: ${item.question}) ` : ""}${item.text}`;
		// The newest always goes in: it is usually what this request is about.
		if (kept.length && used + line.length > budget) {
			dropped.unshift(item);
			continue;
		}
		kept.unshift(line);
		used += line.length;
	}
	if (!kept.length) return { text: "", dropped };
	return {
		text: `<conversation note="What the applicant has told you in this essay's chat, oldest first. A question in brackets is what they were asked, not something they said.">\n${kept.join("\n")}\n</conversation>`,
		dropped,
	};
}
