import {
	EssayPartSchema,
	EssaySchema,
	QuestionSchema,
	VersionSchema,
	type Angle,
	type Entry,
	type Essay,
	type EssayBriefInput,
	type EssayPart,
	type Experience,
	type Limit,
	type ModelRef,
	type Profile,
	type Question,
	type Version,
} from "@/lib/types";
import { countCharacters, countWords, measure, similarity, truncate } from "@/lib/text";
import { entries, essays, experiences, getProfile, getSettings } from "./db";
import { HttpError, LlmError, errorMessage } from "./errors";
import { generateObject, resolveModel, streamText } from "./llm";
import {
	AUDIT_SYSTEM,
	AuditResultSchema,
	PlanResultSchema,
	auditPrompt,
	draftPrompt,
	draftSystem,
	planPrompt,
	planSystem,
	revisePrompt,
	tightenInstruction,
	type PlanResult,
} from "./prompts";
import {
	budgetsFor,
	byCreated,
	renderAngle,
	renderAnswers,
	renderBank,
	renderBrief,
	renderConversation,
	renderOtherExperiences,
	renderOtherParts,
	renderPart,
	renderPreviousQuestions,
	renderProfile,
	renderVoiceSamples,
	saidInChat,
	type AnswerPair,
	type Budgets,
	type Notes,
	type VoiceSample,
} from "./context";
import { findQuestionPart, getPart, newPart, replacePart, syncMirrors } from "./parts";
import { withRun, type RunKind } from "./runs";
import { assertId, newId, nowIso } from "./store";
import { withoutMissingNotes } from "./trash";

/** The notes an essay points to that are still on disk. A damaged file counts: it may be repaired. */
async function notesOnDisk(essay: Essay): Promise<Set<string>> {
	const ids = [...essay.parts.flatMap((p) => p.questions), ...essay.messages].flatMap((x) => x.entryId ?? []);
	const found = new Set<string>();
	for (const id of new Set(ids)) if (await entries.exists(id)) found.add(id);
	return found;
}

/** Reads an essay. Questions still marked answered by a note that no longer
 *  exists are reopened, so the coach can ask them again. */
export async function openEssay(id: string): Promise<Essay> {
	assertId(id);
	const essay = await essays.require(id, "Essay");
	const notes = await notesOnDisk(essay);
	const gone = (entryId: string | null) => entryId !== null && !notes.has(entryId);
	const dangling = essay.parts.some((p) => p.questions.some((q) => gone(q.entryId))) || essay.messages.some((m) => gone(m.entryId) && !m.noteDeleted);
	if (!dangling) return essay;
	return essays.update(id, "Essay", async (e) => withoutMissingNotes(e, await notesOnDisk(e)));
}

/* ---------- briefs ---------- */

export async function createEssay(input: EssayBriefInput): Promise<Essay> {
	const now = nowIso();
	const parts = input.parts.map((p) => newPart(p.prompt.trim(), p.limit));
	const essay = EssaySchema.parse({
		...trimBrief(input),
		prompt: parts[0]!.prompt,
		limit: parts[0]!.limit,
		parts,
		id: newId("ess"),
		createdAt: now,
		updatedAt: now,
	});
	await essays.put(essay);
	return essay;
}

export function updateBrief(id: string, input: EssayBriefInput): Promise<Essay> {
	assertId(id);
	return essays.update(id, "Essay", (e) => {
		// A removed row's work goes with it, so it takes an explicit yes.
		e.parts.forEach((part, i) => {
			if (input.parts.some((p) => p.id === part.id) || input.removePartIds?.includes(part.id)) return;
			const work = describeWork(part);
			if (work) throw new HttpError(409, `Question ${i + 1} has ${work}. Removing it deletes them for good. Confirm the removal, or keep the question.`);
		});
		// A question kept in the form (same id) keeps its plan, drafts and
		// answers; a new row starts fresh.
		const parts = input.parts.map((p) => {
			const kept = p.id ? e.parts.find((part) => part.id === p.id) : undefined;
			if (!kept) return newPart(p.prompt.trim(), p.limit);
			const plan = kept.plan && !samePrompt(kept.prompt, p.prompt) ? { ...kept.plan, stale: true } : kept.plan;
			return { ...kept, prompt: p.prompt.trim(), limit: p.limit, plan };
		});
		return syncMirrors({ ...e, ...trimBrief(input), parts, updatedAt: nowIso() });
	});
}

function samePrompt(a: string, b: string): boolean {
	const flat = (text: string) => text.replace(/\s+/g, " ").trim();
	return flat(a) === flat(b);
}

/** What would be lost with a question, or "" when nothing would. */
function describeWork(part: EssayPart): string {
	const answers = part.questions.filter((q) => q.status === "answered").length;
	const some = (n: number, noun: string) => (n ? `${n} ${noun}${n === 1 ? "" : "s"}` : "");
	return [part.plan ? "a plan" : "", some(answers, "answer"), some(part.versions.length, "draft")].filter(Boolean).join(", ");
}

function trimBrief(input: EssayBriefInput): Omit<EssayBriefInput, "parts" | "removePartIds"> {
	return {
		title: input.title.trim(),
		scholarship: input.scholarship.trim(),
		criteria: input.criteria.trim(),
		criteriaResearch: input.criteriaResearch,
		notes: input.notes.trim(),
	};
}

export async function deleteEssay(id: string): Promise<void> {
	assertId(id);
	await essays.require(id, "Essay");
	await essays.remove(id);
	// Answers stay in the bank as ordinary notes.
	for (const entry of await entries.list()) {
		if (entry.essayId !== id) continue;
		await entries.update(entry.id, "Note", (e) => ({ ...e, essayId: null, questionId: null }));
	}
}

export function selectAngle(id: string, partId: string | undefined, index: number): Promise<Essay> {
	assertId(id);
	return essays.update(id, "Essay", (e) => {
		const part = getPart(e, partId);
		if (!part.plan || index < 0 || index >= part.plan.angles.length) throw new HttpError(400, "No such angle");
		return replacePart({ ...e, updatedAt: nowIso() }, { ...part, selectedAngle: index });
	});
}

export function setQuestionStatus(id: string, questionId: string, status: "open" | "skipped"): Promise<Essay> {
	assertId(id);
	return essays.update(id, "Essay", async (e) => {
		const part = findQuestionPart(e, questionId);
		const question = part?.questions.find((q) => q.id === questionId);
		if (!part || !question) throw new HttpError(404, "Question not found");
		const hasNote = question.entryId !== null && (await entries.exists(question.entryId));
		if (question.status === "answered" && hasNote) throw new HttpError(409, "That question is answered. Delete the answer from Capture to reopen it.");
		return replacePart(
			{ ...e, updatedAt: nowIso() },
			{ ...part, questions: part.questions.map((q) => (q.id === questionId ? { ...q, status, ...(hasNote ? {} : { entryId: null, answeredAt: null }) } : q)) },
		);
	});
}

/* ---------- material ---------- */

export interface Material {
	essay: Essay;
	part: EssayPart;
	bank: Experience[];
	answers: AnswerPair[];
	answerEntries: Entry[];
	allEntries: Entry[];
	notes: Notes;
	conversation: string;
	ref: ModelRef;
	budgets: Budgets;
}

export async function loadMaterial(id: string, partId?: string): Promise<Material> {
	const essay = await openEssay(id);
	const part = getPart(essay, partId);
	const [bank, entryList, ref, settings] = await Promise.all([experiences.list(), entries.listAll(), resolveModel("main"), getSettings()]);
	const allEntries = entryList.items;
	const budgets = budgetsFor(ref.provider === "custom" ? settings.contextTokens : null);
	const notes: Notes = {
		byId: new Map(allEntries.map((e) => [e.id, e])),
		unreadable: new Set(entryList.unreadable.map((file) => file.replace(/^.*\/|\.json$/g, ""))),
	};

	// One message can answer several questions at once.
	const answered = new Map<string, string>();
	for (const q of essay.parts.flatMap((p) => p.questions)) {
		if (q.status !== "answered" || !q.entryId) continue;
		const earlier = answered.get(q.entryId);
		answered.set(q.entryId, earlier ? `${earlier} ${q.question}` : q.question);
	}
	const { text: conversation, dropped } = renderConversation(saidInChat(essay.messages, notes, answered), budgets.conversation);

	const answers: AnswerPair[] = [];
	const answerEntries: Entry[] = [];
	for (const q of part.questions) {
		const entry = q.status === "answered" && q.entryId ? notes.byId.get(q.entryId) : undefined;
		if (!entry) continue;
		const repeated = answerEntries.includes(entry);
		if (!repeated) answerEntries.push(entry);
		// Answers given in the chat are already part of the conversation, unless it was too long to keep them.
		if (entry.source !== "chat") answers.push({ question: q.question, answer: entry.text });
		else if (!repeated && dropped.some((d) => d.entryId === entry.id)) answers.push({ question: answered.get(entry.id)!, answer: entry.text });
	}
	return { essay, part, bank: byCreated(bank), answers, answerEntries, allEntries, notes, conversation, ref, budgets };
}

/** Whether there is anything about the applicant to write from. Chat messages
 *  count once saved as a note: "write my essay" alone says nothing about them. */
export function hasMaterial(m: Material, profile: Profile): boolean {
	const { updatedAt: _ignored, ...facts } = profile;
	return (
		m.bank.length > 0 ||
		m.answerEntries.length > 0 ||
		Object.values(facts).some((v) => v.trim()) ||
		m.essay.messages.some((msg) => msg.entryId && m.notes.byId.has(msg.entryId))
	);
}

/** The angle drafts follow; none when the plan was made for a different question. */
export function currentAngle(part: EssayPart): Angle | null {
	if (!part.plan || part.plan.stale) return null;
	return part.plan.angles[part.selectedAngle] ?? part.plan.angles[0] ?? null;
}

/** The experiences that matter most here: the chosen angle's, anything extracted
 *  from this essay's answers (which the plan predates), and any asked for by id. */
export function priorityIds(m: Material, extra: string[] = []): Set<string> {
	const angle = currentAngle(m.part);
	return new Set([
		...(angle ? [...angle.experienceIds, ...angle.outline.flatMap((b) => b.experienceIds)] : []),
		...m.answerEntries.flatMap((entry) => entry.extraction.experienceIds),
		...extra,
	]);
}

/** The experiences a draft is built from. */
function selectedExperiences(m: Material, priority: Set<string>): Experience[] {
	if (!currentAngle(m.part)) return m.bank;
	const chosen = m.bank.filter((e) => priority.has(e.id));
	return chosen.length ? chosen : m.bank;
}

function stopIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new LlmError("Stopped.", "aborted");
}

function voiceSamples(m: Material, chosen: Experience[]): VoiceSample[] {
	const samples: VoiceSample[] = [];
	let used = 0;
	const push = (label: string, text: string, cap: number) => {
		if (used >= m.budgets.voice) return;
		const piece = truncate(text, Math.min(cap, m.budgets.voice - used));
		used += piece.length;
		samples.push({ label, text: piece });
	};
	const newestFirst = [...m.allEntries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	for (const entry of newestFirst.filter((e) => e.writingSample).slice(0, 3)) push(`Writing sample: ${entry.title || entry.createdAt.slice(0, 10)}`, entry.text, 2500);
	const sourceIds = new Set(chosen.flatMap((e) => e.sourceEntryIds));
	const spoken = newestFirst.filter((e) => sourceIds.has(e.id) && !e.writingSample && e.source !== "import" && !m.answerEntries.includes(e));
	for (const entry of spoken.slice(0, 4)) push(`Note from ${entry.createdAt.slice(0, 10)}`, entry.text, 1500);
	return samples;
}

/** The cacheable part of a drafting request: most stable material first. */
async function draftContext(m: Material, chosen: Experience[], priority: Set<string>): Promise<string> {
	const profile = await getProfile();
	const chosenIds = new Set(chosen.map((e) => e.id));
	const others = renderOtherExperiences(m.bank.filter((e) => !chosenIds.has(e.id)), Math.floor(m.budgets.bank * 0.2));
	return [
		renderProfile(profile),
		renderBank(chosen, m.budgets.bank - others.length, priority).text,
		others,
		renderVoiceSamples(voiceSamples(m, chosen)),
		renderBrief(m.essay, "writer"),
		renderPart(m.essay, m.part),
		renderOtherParts(m.essay, m.part.id, m.bank),
		renderAnswers(m.answers),
		m.conversation,
	]
		.filter(Boolean)
		.join("\n\n");
}

/* ---------- plan ---------- */

export function sanitizePlan(result: PlanResult, knownIds: Set<string>): PlanResult {
	const keep = (ids: string[]) => [...new Set(ids.filter((id) => knownIds.has(id)))];
	const angles = result.angles
		.filter((a) => a.title.trim() || a.pitch.trim())
		.slice(0, 4)
		.map((a) => ({
			title: a.title.trim() || "Untitled angle",
			pitch: a.pitch.trim(),
			experienceIds: keep(a.experienceIds),
			outline: a.outline.filter((b) => b.beat.trim()).map((b) => ({ beat: b.beat.trim(), experienceIds: keep(b.experienceIds) })),
		}));
	const recommended = Number.isInteger(result.recommendedAngle) && result.recommendedAngle >= 0 && result.recommendedAngle < angles.length ? result.recommendedAngle : 0;
	return { ...result, angles, recommendedAngle: recommended, gaps: result.gaps.filter((gap) => gap.question.trim()) };
}

/** Adds new gap questions, skipping any that repeat one already asked. */
export function mergeQuestions(existing: Question[], gaps: PlanResult["gaps"], max: number, now: string): Question[] {
	const out = [...existing];
	let added = 0;
	for (const gap of gaps) {
		if (added >= max) break;
		const text = gap.question.trim();
		if (out.some((q) => similarity(q.question, text) >= 0.7)) continue;
		out.push(
			QuestionSchema.parse({
				id: newId("q"),
				createdAt: now,
				question: text,
				why: gap.why.trim(),
				priority: gap.priority,
				status: "open",
			}),
		);
		added++;
	}
	return out;
}

export function planEssay(id: string, partId?: string): Promise<Essay> {
	return withRun(id, "plan", (signal) => planCore(id, partId, signal));
}

export async function planCore(id: string, partId?: string, signal?: AbortSignal): Promise<Essay> {
	{
		const m = await loadMaterial(id, partId);
		const [settings, profile] = await Promise.all([getSettings(), getProfile()]);
		if (!hasMaterial(m, profile)) {
			throw new HttpError(400, "Your experience bank is empty. Capture a few experiences first so there is something to plan from.");
		}
		// Questions asked for an earlier wording may not fit this one, so only answers carry over.
		const carried = (part: EssayPart) => (part.plan?.stale ? part.questions.filter((q) => q.status === "answered") : part.questions);
		const context = [
			renderProfile(profile),
			renderBank(m.bank, m.budgets.bank, priorityIds(m)).text,
			renderBrief(m.essay),
			renderPart(m.essay, m.part),
			renderOtherParts(m.essay, m.part.id, m.bank),
			renderAnswers(m.answers),
			m.conversation,
			renderPreviousQuestions(carried(m.part)),
		]
			.filter(Boolean)
			.join("\n\n");
		const { object, model, warning = "" } = await generateObject(
			m.ref,
			{
				task: "plan",
				essayId: id,
				system: planSystem(settings.maxQuestions),
				context,
				prompt: planPrompt(),
				effort: "high",
				maxTokens: 16000,
				signal,
			},
			{ name: "essay_plan", schema: PlanResultSchema },
		);
		const plan = sanitizePlan(object, new Set(m.bank.map((e) => e.id)));
		if (!plan.angles.length) throw new HttpError(502, "The model returned no usable angle. Try planning again.");
		stopIfAborted(signal);
		const now = nowIso();
		return essays.update(id, "Essay", (e) => {
			const part = getPart(e, m.part.id);
			return replacePart(
				{ ...e, updatedAt: now },
				{
					...part,
					plan: {
						createdAt: now,
						model,
						assessment: plan.assessment.trim(),
						angles: plan.angles,
						recommendedAngle: plan.recommendedAngle,
						ready: plan.ready,
						// The question may have been edited while this ran.
						stale: !samePrompt(part.prompt, m.part.prompt),
						warning,
					},
					selectedAngle: plan.recommendedAngle,
					// With no limit set the model decides; 20 only guards against a runaway list.
					questions: mergeQuestions(carried(part), plan.gaps, settings.maxQuestions ?? 20, now),
				},
			);
		});
	}
}

/* ---------- draft, revise, tighten ---------- */

export interface GenerateInput {
	mode: "draft" | "revise" | "tighten";
	instruction?: string;
	baseVersionId?: string;
	partId?: string;
	/** Bank experiences to use beyond the chosen angle's. */
	experienceIds?: string[];
}

/** "712 words, 62 over the limit of 650", or "" when the text fits. */
export function overLimit(text: string, limit: Limit | null): string {
	const { count, unit, over } = measure(text, limit);
	return over && limit ? `${count} ${unit}, ${count - limit.value} over the limit of ${limit.value}` : "";
}

export function generateVersion(id: string, input: GenerateInput, onDelta: (text: string) => void): Promise<Version> {
	const kind: RunKind = input.mode;
	return withRun(id, kind, (signal) => generateCore(id, input, onDelta, signal));
}

export async function generateCore(id: string, input: GenerateInput, onDelta: (text: string) => void, signal?: AbortSignal): Promise<Version> {
	{
		const m = await loadMaterial(id, input.partId);
		const angle = currentAngle(m.part);
		const limit = m.part.limit;
		const base =
			input.mode === "draft" ? undefined : input.baseVersionId ? m.part.versions.find((v) => v.id === input.baseVersionId) : m.part.versions.at(-1);
		// A revision keeps the experiences the draft already uses in view.
		const known = new Set(m.bank.map((e) => e.id));
		const extra = [...new Set([...(input.experienceIds ?? []), ...(base?.experienceIds ?? [])])].filter((x) => known.has(x));
		const priority = priorityIds(m, extra);
		const chosen = selectedExperiences(m, priority);
		if (input.mode === "draft" && !hasMaterial(m, await getProfile())) {
			throw new HttpError(400, "There is no material to write from yet. Capture some experiences first.");
		}

		let prompt: string;
		let instruction = "";
		if (input.mode === "draft") {
			instruction = input.instruction?.trim() ?? "";
			prompt = draftPrompt(renderAngle(angle) + (instruction ? `

<applicant_request>
${instruction}
</applicant_request>` : ""));
		} else {
			if (!base) throw new HttpError(400, "There is no draft to revise yet.");
			if (input.mode === "revise") {
				instruction = input.instruction?.trim() ?? "";
				if (!instruction) throw new HttpError(400, "Say what to change.");
			} else {
				if (!limit) throw new HttpError(400, "This question has no length limit to cut to.");
				const { count, over } = measure(base.text, limit);
				if (!over) throw new HttpError(400, "This draft is already within the limit.");
				instruction = tightenInstruction(count, limit);
			}
			prompt = `${renderAngle(angle)}\n\n${revisePrompt(base.text, instruction)}`;
		}

		const context = await draftContext(m, chosen, priority);
		const write = (userPrompt: string, onText: (text: string) => void) =>
			streamText(
				m.ref,
				{
					task: input.mode,
					essayId: id,
					system: draftSystem(limit),
					context,
					prompt: userPrompt,
					effort: "high",
					maxTokens: 32000,
					signal,
				},
				onText,
			);
		let result = await write(prompt, onDelta);
		stopIfAborted(signal);
		if (!result.text.trim()) throw new HttpError(502, "The model returned an empty draft. Try again.");
		const warnings = result.warning ? [result.warning] : [];

		if (input.mode === "tighten" && limit) {
			const first = measure(result.text.trim(), limit);
			if (first.over) {
				// Not streamed: its text would run on from the first attempt on screen.
				const second = await write(`${renderAngle(angle)}\n\n${revisePrompt(result.text.trim(), tightenInstruction(first.count, limit))}`, () => undefined).catch((err: unknown) => {
					// The first cut is still an improvement worth keeping.
					console.error("[essay] second cut to the limit failed:", errorMessage(err));
					return null;
				});
				stopIfAborted(signal);
				if (second?.text.trim() && measure(second.text.trim(), limit).count < first.count) result = second;
			}
			const excess = overLimit(result.text.trim(), limit);
			if (excess) warnings.push(`Still too long: ${excess}. Cut to the limit again, or trim it by hand.`);
		}
		const text = result.text.trim();

		const version = VersionSchema.parse({
			id: newId("v"),
			createdAt: nowIso(),
			kind: input.mode === "draft" ? "draft" : input.mode === "revise" ? "revision" : "tighten",
			text,
			words: countWords(text),
			characters: countCharacters(text),
			model: result.model,
			instruction: input.mode === "tighten" ? "" : instruction,
			angle: angle?.title ?? "",
			experienceIds: extra,
			warning: warnings.join(" "),
		});
		await essays.update(id, "Essay", (e) => {
			const part = getPart(e, m.part.id);
			return replacePart({ ...e, updatedAt: version.createdAt }, { ...part, versions: [...part.versions, version] });
		});
		return version;
	}
}

export async function saveManualVersion(id: string, partId: string | undefined, text: string): Promise<Essay> {
	assertId(id);
	const body = text.trim();
	if (!body) throw new HttpError(400, "The draft can't be empty.");
	return essays.update(id, "Essay", (e) => {
		const part = getPart(e, partId);
		const latest = part.versions.at(-1);
		if (latest && latest.text === body) return e;
		const version = VersionSchema.parse({
			id: newId("v"),
			createdAt: nowIso(),
			kind: "manual",
			text: body,
			words: countWords(body),
			characters: countCharacters(body),
			angle: latest?.angle ?? "",
			// The text still draws on these, so the next revision needs them too.
			experienceIds: latest?.experienceIds ?? [],
		});
		return replacePart({ ...e, updatedAt: version.createdAt }, { ...part, versions: [...part.versions, version] });
	});
}

/* ---------- fact check ---------- */

export function auditEssay(id: string, partId?: string, versionId?: string): Promise<Essay> {
	return withRun(id, "audit", (signal) => auditCore(id, partId, versionId, signal));
}

export async function auditCore(id: string, partId?: string, versionId?: string, signal?: AbortSignal): Promise<Essay> {
	{
		const m = await loadMaterial(id, partId);
		const version = versionId ? m.part.versions.find((v) => v.id === versionId) : m.part.versions.at(-1);
		if (!version) throw new HttpError(400, "There is no draft to check yet.");
		const profile = await getProfile();
		const bank = renderBank(m.bank, m.budgets.bank, priorityIds(m, version.experienceIds));
		// Check against everything the applicant has said, not only the chosen angle's material.
		const context = [
			renderProfile(profile),
			bank.text,
			renderVoiceSamples(voiceSamples(m, m.bank)),
			renderBrief(m.essay, "writer"),
			renderPart(m.essay, m.part),
			renderAnswers(m.answers),
			m.conversation,
		]
			.filter(Boolean)
			.join("\n\n");
		const { object, model, warning = "" } = await generateObject(
			m.ref,
			{
				task: "audit",
				essayId: id,
				system: AUDIT_SYSTEM,
				context,
				prompt: auditPrompt(version.text),
				effort: "high",
				maxTokens: 16000,
				signal,
			},
			{ name: "fact_check", schema: AuditResultSchema },
		);
		stopIfAborted(signal);
		// An issue without an excerpt can't be highlighted, but it is still an issue.
		const issues = object.issues.map((i) => ({
			...i,
			excerpt: i.excerpt.trim(),
			explanation: i.explanation.trim() || "The checker flagged a problem here but did not explain it.",
			suggestion: i.suggestion.trim(),
		}));
		const partial = bank.summarized
			? `Your bank is too large to send whole, so ${bank.summarized} of ${m.bank.length} experiences were checked from their summaries only.`
			: "";
		return essays.update(id, "Essay", (e) => {
			const part = getPart(e, m.part.id);
			return replacePart(
				{ ...e, updatedAt: nowIso() },
				{ ...part, audit: { versionId: version.id, createdAt: nowIso(), model, summary: object.summary.trim(), issues, warning: [warning, partial].filter(Boolean).join(" ") } },
			);
		});
	}
}
