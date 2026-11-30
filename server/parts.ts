import { EssayPartSchema, type Essay, type EssayPart, type Question } from "@/lib/types";
import { HttpError } from "./errors";
import { newId } from "./store";

/* An essay is one application; its parts are the application's questions.
 * Essays created before parts existed carry their working state in the
 * legacy top-level fields (prompt, limit, plan, questions, versions,
 * audit). normalizeEssay folds that state into a single part and keeps the
 * top-level fields mirrored from the first part, so every reader sees the
 * same shape and older readers keep working. */

export function legacyPartId(essayId: string): string {
	return `part_${essayId.replace(/^ess_/, "")}`;
}

export function partFromLegacy(essay: Essay): EssayPart {
	return EssayPartSchema.parse({
		id: legacyPartId(essay.id),
		prompt: essay.prompt,
		limit: essay.limit,
		plan: essay.plan,
		selectedAngle: essay.selectedAngle,
		questions: essay.questions,
		versions: essay.versions,
		audit: essay.audit,
	});
}

export function newPart(prompt: string, limit: EssayPart["limit"]): EssayPart {
	return EssayPartSchema.parse({ id: newId("part"), prompt, limit });
}

export function syncMirrors(essay: Essay): Essay {
	const first = essay.parts[0];
	if (!first) return essay;
	return {
		...essay,
		prompt: first.prompt,
		limit: first.limit,
		plan: first.plan,
		selectedAngle: first.selectedAngle,
		questions: first.questions,
		versions: first.versions,
		audit: first.audit,
	};
}

export function normalizeEssay(essay: Essay): Essay {
	const parts = essay.parts.length ? essay.parts : [partFromLegacy(essay)];
	return syncMirrors({ ...essay, parts });
}

export function getPart(essay: Essay, partId?: string | null): EssayPart {
	const part = partId ? essay.parts.find((p) => p.id === partId) : essay.parts[0];
	if (!part) throw new HttpError(404, "That question is no longer part of this application.");
	return part;
}

export function replacePart(essay: Essay, next: EssayPart): Essay {
	return syncMirrors({ ...essay, parts: essay.parts.map((p) => (p.id === next.id ? next : p)) });
}

/** Applies fn to every gap question in every part (used when an answer in
 *  Capture is filed against a question id). */
export function mapAllQuestions(essay: Essay, fn: (q: Question) => Question): Essay {
	return syncMirrors({
		...essay,
		parts: essay.parts.map((p) => ({ ...p, questions: p.questions.map(fn) })),
	});
}

export function findQuestionPart(essay: Essay, questionId: string): EssayPart | null {
	return essay.parts.find((p) => p.questions.some((q) => q.id === questionId)) ?? null;
}
