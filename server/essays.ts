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
	type Question,
	type Version,
} from "@/lib/types";
import { countCharacters, countWords, measure, similarity, truncate } from "@/lib/text";
import { entries, essays, experiences, getProfile, getSettings } from "./db";
import { HttpError } from "./errors";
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
	byCreated,
	renderAngle,
	renderAnswers,
	renderBank,
	renderBrief,
	renderConversation,
	renderOtherParts,
	renderPart,
	renderPreviousQuestions,
	renderProfile,
	renderVoiceSamples,
	type AnswerPair,
	type VoiceSample,
} from "./context";
import { findQuestionPart, getPart, newPart, replacePart, syncMirrors } from "./parts";
import { withRun, type RunKind } from "./runs";
import { assertId, newId, nowIso } from "./store";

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
		// A question kept in the form (same id) keeps its plan, drafts and
		// answers; a new row starts fresh; a removed row's work goes with it.
		const parts = input.parts.map((p) => {
			const kept = p.id ? e.parts.find((part) => part.id === p.id) : undefined;
			return kept ? { ...kept, prompt: p.prompt.trim(), limit: p.limit } : newPart(p.prompt.trim(), p.limit);
		});
		return syncMirrors({ ...e, ...trimBrief(input), parts, updatedAt: nowIso() });
	});
}

function trimBrief(input: EssayBriefInput): Omit<EssayBriefInput, "parts"> {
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
	return essays.update(id, "Essay", (e) => {
		const part = findQuestionPart(e, questionId);
		const question = part?.questions.find((q) => q.id === questionId);
		if (!part || !question) throw new HttpError(404, "Question not found");
		if (question.status === "answered") throw new HttpError(409, "That question is answered. Delete the answer from Capture to reopen it.");
		return replacePart(
			{ ...e, updatedAt: nowIso() },
			{ ...part, questions: part.questions.map((q) => (q.id === questionId ? { ...q, status } : q)) },
		);
	});
}

/* ---------- material ---------- */

interface Material {
	essay: Essay;
	part: EssayPart;
	bank: Experience[];
	answers: AnswerPair[];
	answerEntries: Entry[];
	allEntries: Entry[];
	conversation: string;
}

async function loadMaterial(id: string, partId?: string): Promise<Material> {
	assertId(id);
	const essay = await essays.require(id, "Essay");
	const part = getPart(essay, partId);
	const [bank, allEntries] = await Promise.all([experiences.list(), entries.list()]);
	const byId = new Map(allEntries.map((e) => [e.id, e]));
	const answers: AnswerPair[] = [];
	const answerEntries: Entry[] = [];
	for (const q of part.questions) {
		const entry = q.status === "answered" && q.entryId ? byId.get(q.entryId) : undefined;
		if (!entry) continue;
		answerEntries.push(entry);
		// Answers given in the chat are already part of the conversation.
		if (entry.source !== "chat") answers.push({ question: q.question, answer: entry.text });
	}
	const conversation = renderConversation(essay.messages.filter((msg) => msg.role === "user").map((msg) => msg.text));
	return { essay, part, bank: byCreated(bank), answers, answerEntries, allEntries, conversation };
}

export function currentAngle(part: EssayPart): Angle | null {
	return part.plan?.angles[part.selectedAngle] ?? part.plan?.angles[0] ?? null;
}

/** The experiences a draft is built from: the chosen angle's, plus anything
 *  extracted from this essay's answers (which the plan predates). */
function selectedExperiences(m: Material, angle: Angle | null): Experience[] {
	if (!angle) return m.bank;
	const ids = new Set([...angle.experienceIds, ...angle.outline.flatMap((b) => b.experienceIds)]);
	for (const entry of m.answerEntries) for (const expId of entry.extraction.experienceIds) ids.add(expId);
	const chosen = m.bank.filter((e) => ids.has(e.id));
	return chosen.length ? chosen : m.bank;
}

const VOICE_BUDGET = 9000;

function voiceSamples(m: Material, chosen: Experience[]): VoiceSample[] {
	const samples: VoiceSample[] = [];
	let used = 0;
	const push = (label: string, text: string, cap: number) => {
		if (used >= VOICE_BUDGET) return;
		const piece = truncate(text, Math.min(cap, VOICE_BUDGET - used));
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
async function draftContext(m: Material, chosen: Experience[]): Promise<string> {
	const profile = await getProfile();
	return [
		renderProfile(profile),
		renderBank(chosen).text,
		renderVoiceSamples(voiceSamples(m, chosen)),
		renderBrief(m.essay),
		renderPart(m.essay, m.part),
		renderOtherParts(m.essay, m.part.id),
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
		if (!m.bank.length && !m.answers.length && !m.conversation) {
			throw new HttpError(400, "Your experience bank is empty. Capture a few experiences first so there is something to plan from.");
		}
		const [settings, profile, ref] = await Promise.all([getSettings(), getProfile(), resolveModel("main")]);
		const context = [
			renderProfile(profile),
			renderBank(m.bank).text,
			renderBrief(m.essay),
			renderPart(m.essay, m.part),
			renderOtherParts(m.essay, m.part.id),
			renderAnswers(m.answers),
			m.conversation,
			renderPreviousQuestions(m.part.questions),
		]
			.filter(Boolean)
			.join("\n\n");
		const { object, model } = await generateObject(
			ref,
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
					},
					selectedAngle: plan.recommendedAngle,
					// With no limit set the model decides; 20 only guards against a runaway list.
					questions: mergeQuestions(part.questions, plan.gaps, settings.maxQuestions ?? 20, now),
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
}

export function generateVersion(id: string, input: GenerateInput, onDelta: (text: string) => void): Promise<Version> {
	const kind: RunKind = input.mode;
	return withRun(id, kind, (signal) => generateCore(id, input, onDelta, signal));
}

export async function generateCore(id: string, input: GenerateInput, onDelta: (text: string) => void, signal?: AbortSignal): Promise<Version> {
	{
		const m = await loadMaterial(id, input.partId);
		const angle = currentAngle(m.part);
		const chosen = selectedExperiences(m, angle);
		if (!chosen.length && !m.answers.length && !m.conversation) throw new HttpError(400, "There is no material to write from yet. Capture some experiences first.");

		let prompt: string;
		let instruction = "";
		if (input.mode === "draft") {
			instruction = input.instruction?.trim() ?? "";
			prompt = draftPrompt(renderAngle(angle) + (instruction ? `

<applicant_request>
${instruction}
</applicant_request>` : ""));
		} else {
			const base = input.baseVersionId ? m.part.versions.find((v) => v.id === input.baseVersionId) : m.part.versions.at(-1);
			if (!base) throw new HttpError(400, "There is no draft to revise yet.");
			if (input.mode === "revise") {
				instruction = input.instruction?.trim() ?? "";
				if (!instruction) throw new HttpError(400, "Say what to change.");
			} else {
				const limit = m.part.limit;
				if (!limit) throw new HttpError(400, "This question has no length limit to cut to.");
				const { count, over } = measure(base.text, limit);
				if (!over) throw new HttpError(400, "This draft is already within the limit.");
				instruction = tightenInstruction(count, limit);
			}
			prompt = `${renderAngle(angle)}\n\n${revisePrompt(base.text, instruction)}`;
		}

		const ref = await resolveModel("main");
		const { text, model } = await streamText(
			ref,
			{
				task: input.mode === "draft" ? "draft" : input.mode,
				essayId: id,
				system: draftSystem(m.part.limit),
				context: await draftContext(m, chosen),
				prompt,
				effort: "high",
				maxTokens: 32000,
				signal,
			},
			onDelta,
		);
		if (!text.trim()) throw new HttpError(502, "The model returned an empty draft. Try again.");

		const version = VersionSchema.parse({
			id: newId("v"),
			createdAt: nowIso(),
			kind: input.mode === "draft" ? "draft" : input.mode === "revise" ? "revision" : "tighten",
			text: text.trim(),
			words: countWords(text),
			characters: countCharacters(text.trim()),
			model,
			instruction: input.mode === "tighten" ? "" : instruction,
			angle: angle?.title ?? "",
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
		const ref = await resolveModel("main");
		const profile = await getProfile();
		// Check against everything the applicant has said, not only the chosen angle's material.
		const context = [renderProfile(profile), renderBank(m.bank).text, renderVoiceSamples(voiceSamples(m, m.bank)), renderAnswers(m.answers), m.conversation]
			.filter(Boolean)
			.join("\n\n");
		const { object, model } = await generateObject(
			ref,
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
		const issues = object.issues
			.filter((i) => i.excerpt.trim())
			.map((i) => ({ ...i, excerpt: i.excerpt.trim(), explanation: i.explanation.trim(), suggestion: i.suggestion.trim() }));
		return essays.update(id, "Essay", (e) => {
			const part = getPart(e, m.part.id);
			return replacePart(
				{ ...e, updatedAt: nowIso() },
				{ ...part, audit: { versionId: version.id, createdAt: nowIso(), model, summary: object.summary.trim(), issues } },
			);
		});
	}
}
