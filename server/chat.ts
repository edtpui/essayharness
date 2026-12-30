import { ChatMessageSchema, type ChatAction, type ChatEvent, type ChatMessage, type Essay, type EssayPart } from "@/lib/types";
import { formatLimit, measure } from "@/lib/text";
import { createEntry, extractEntry } from "./bank";
import { essays, getProfile } from "./db";
import { HttpError, LlmError, errorMessage } from "./errors";
import { auditCore, currentAngle, generateCore, hasMaterial, loadMaterial, overLimit, planCore, priorityIds, selectAngle } from "./essays";
import { assertModelReady, generateObject, resolveModel } from "./llm";
import { CHAT_SYSTEM, ChatTurnSchema, chatPrompt } from "./prompts";
import { currentMessages, questionBefore, renderBank, renderBrief, renderOtherParts, renderPart, renderProfile, truncateMiddle } from "./context";
import { getPart, replacePart } from "./parts";
import { withRun } from "./runs";
import { newId, nowIso } from "./store";

/* One chat turn: save the applicant's message, let the model reply and pick an
 * action, keep what they said in the bank, then run the action (plan, draft,
 * revise, fact check) inside the same run so Stop reaches all of it. */

const HISTORY_MESSAGES = 30;
const MAX_CRITERIA_CHARS = 10_000;
const NOTHING_TO_WRITE_FROM =
	"I don't know anything about you yet, so there is nothing true to write from. Tell me about an experience you might use, in as much detail as you like, or add some in Capture. Then ask me again.";
const MAX_MESSAGE_CHARS = 20_000;

function message(role: ChatMessage["role"], text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
	return ChatMessageSchema.parse({ id: newId("m"), createdAt: nowIso(), role, text, ...extra });
}

function renderSituation(essay: Essay, partId: string): string {
	const part = getPart(essay, partId);
	const angle = currentAngle(part);
	const parts = [
		essay.parts.length > 1
			? `<focus>\nThe question in focus is question ${essay.parts.findIndex((p) => p.id === part.id) + 1} of ${essay.parts.length}: ${part.prompt.trim()}\n</focus>`
			: "",
		part.plan
			? part.plan.stale
				? "<plan>\nOut of date: the question was changed after it was made, so drafts don't follow it. Suggest planning again.\n</plan>"
				: `<plan>\nAssessment: ${part.plan.assessment}\nAngles:\n${part.plan.angles
						.map((a, i) => `${i + 1}. ${a.title}${a === angle ? " (chosen)" : ""} — ${a.pitch}`)
						.join("\n")}\n</plan>`
			: "<plan>\nNot planned yet.\n</plan>",
	];
	const open = part.plan?.stale ? [] : part.questions.filter((q) => q.status === "open");
	parts.push(`<open_questions>\n${open.length ? open.map((q) => `[${q.id}] ${q.question}`).join("\n") : "(none)"}\n</open_questions>`);
	const latest = part.versions.at(-1);
	if (latest) {
		const { count, unit } = measure(latest.text, part.limit);
		parts.push(
			`<current_draft version="${part.versions.length}" length="${count} ${unit}" limit="${formatLimit(part.limit)}">\n${latest.text}\n</current_draft>`,
		);
	} else {
		parts.push("<current_draft>\nNo draft yet for this question.\n</current_draft>");
	}
	return parts.filter(Boolean).join("\n\n");
}

/** The recent chat, ending with the message to answer. That one is always whole;
 *  long older ones lose their middle, and the oldest go when the budget runs out. */
export function renderHistory(messages: ChatMessage[], budget = 90_000): string {
	const recent = messages.slice(-HISTORY_MESSAGES);
	const lines: string[] = [];
	let used = 0;
	for (let i = recent.length - 1; i >= 0; i--) {
		const m = recent[i]!;
		const latest = i === recent.length - 1;
		const who = m.role === "user" ? (latest ? "Applicant (latest)" : "Applicant") : "Coach";
		const note = m.role === "assistant" && m.versionId ? " [wrote a new draft version]" : "";
		const line = `${who}: ${latest ? m.text : truncateMiddle(m.text, 3000)}${note}`;
		if (!latest && used + line.length > budget) break;
		if (!latest) used += line.length;
		lines.unshift(line);
	}
	return `<conversation_history>\n${lines.join("\n\n")}\n</conversation_history>`;
}

export function planSummary(essay: Essay, partId: string): string {
	const part = getPart(essay, partId);
	const plan = part.plan;
	if (!plan) return "";
	const angle = currentAngle(part);
	const open = part.questions.filter((q) => q.status === "open");
	const lines = [plan.assessment];
	if (angle) lines.push(`I'd build it around "${angle.title}": ${angle.pitch}`);
	if (plan.angles.length > 1) lines.push("The other angles are in the plan panel if you'd rather go another way.");
	if (open.length) {
		lines.push(`To write it well, tell me:\n${open.map((q, i) => `${i + 1}. ${q.question}`).join("\n")}`);
		lines.push("Answer whichever you can, in any order, or ask me to draft now.");
	} else {
		lines.push("I have what I need. Say the word and I'll write the draft.");
	}
	return lines.join("\n\n");
}

function auditSummary(part: EssayPart): string {
	const audit = part.audit!;
	const checked = part.versions.find((v) => v.id === audit.versionId)?.text ?? "";
	const total = audit.issues.length;
	if (!total) return [`${audit.summary} Everything in the draft is backed by what you've told me.`, audit.warning].filter(Boolean).join("\n\n");
	const marked = audit.issues.filter((i) => i.excerpt && checked.includes(i.excerpt)).length;
	const where = marked === total ? "highlighted in the draft" : marked ? `${marked} highlighted in the draft and all listed below it` : "listed below the draft";
	const spots = `I found ${total} ${total === 1 ? "thing" : "things"} to check, ${where}.`;
	return [audit.summary, `${spots} Tell me what's actually true and I'll fix the draft.`, audit.warning].filter(Boolean).join("\n\n");
}

function appendMessage(id: string, msg: ChatMessage): Promise<Essay> {
	return essays.update(id, "Essay", (e) => ({ ...e, updatedAt: msg.createdAt, messages: [...e.messages, msg] }));
}

function updateMessage(id: string, messageId: string, patch: Partial<ChatMessage>): Promise<Essay> {
	return essays.update(id, "Essay", (e) => ({ ...e, messages: e.messages.map((m) => (m.id === messageId ? { ...m, ...patch } : m)) }));
}

/** The message to run again: one that got no reply, or whose reply's action
 *  failed. That failed reply is replaced by the new one. */
function findRetry(essay: Essay, messageId: string): { message: ChatMessage; failedReplyId: string | null } {
	const at = essay.messages.findIndex((m) => m.id === messageId && m.role === "user");
	const found = essay.messages[at];
	if (!found) throw new HttpError(404, "That message is no longer in this chat.");
	const next = essay.messages[at + 1];
	const failedReplyId = next?.role === "assistant" && next.error ? next.id : null;
	if (!found.error && next && !failedReplyId) throw new HttpError(409, "That message already has a reply. Send a new one instead.");
	return { message: found, failedReplyId };
}

export async function chatTurn(
	id: string,
	rawText: string,
	partId: string | undefined,
	emit: (event: ChatEvent) => void,
	retryMessageId?: string,
): Promise<Essay> {
	const typed = rawText.trim();
	if (!retryMessageId) {
		if (!typed) throw new HttpError(400, "Say something first.");
		if (typed.length > MAX_MESSAGE_CHARS) throw new HttpError(413, `Messages are limited to ${MAX_MESSAGE_CHARS.toLocaleString("en-US")} characters.`);
	}

	return withRun(id, "chat", async (signal) => {
		const before = await essays.require(id, "Essay");
		const retry = retryMessageId ? findRetry(before, retryMessageId) : null;
		const retryPart = before.parts.find((p) => p.id === retry?.message.partId)?.id;
		const part = getPart(before, retryPart ?? partId);
		// A missing key or address is reported before anything is saved or
		// emitted, so the message is still in the box once it is fixed.
		await assertModelReady(await resolveModel("main"));

		// From here on the message is saved before any model call, so it is never lost.
		const userMsg = retry ? { ...retry.message, partId: part.id, error: "" } : message("user", typed, { partId: part.id });
		let essay = await essays.update(id, "Essay", (e) => ({
			...e,
			updatedAt: nowIso(),
			messages: [...e.messages.filter((m) => m.id !== userMsg.id && m.id !== retry?.failedReplyId), userMsg],
		}));
		emit({ type: "message", message: userMsg });
		emit({ type: "status", text: "Thinking…" });

		// Each shown once, at the end of the turn.
		const warnings = new Set<string>();
		let reply: ChatMessage;
		let action: ChatAction;
		let instruction: string;
		let experienceIds: string[];
		try {
			const [m, profile] = await Promise.all([loadMaterial(id, part.id), getProfile()]);
			const messages = currentMessages(m.essay.messages, m.notes);
			// A retry of a message whose note was deleted since still means what it said.
			const noteGone = userMsg.entryId !== null && !m.notes.byId.has(userMsg.entryId) && !m.notes.unreadable.has(userMsg.entryId);
			if (noteGone) messages[messages.length - 1] = userMsg;
			const text = messages.at(-1)!.text;
			const context = [
				renderProfile(profile),
				renderBank(m.bank, m.budgets.bank, priorityIds(m)).text,
				renderBrief(m.essay),
				renderPart(m.essay, m.part),
				renderOtherParts(m.essay, part.id, m.bank),
				renderSituation(m.essay, part.id),
			].join("\n\n");
			const { object: turn, warning } = await generateObject(
				m.ref,
				{
					task: "chat",
					essayId: id,
					system: CHAT_SYSTEM,
					context,
					prompt: `${renderHistory(messages, m.budgets.history)}\n\n${chatPrompt()}`,
					effort: "medium",
					maxTokens: 8000,
					signal,
				},
				{ name: "chat_turn", schema: ChatTurnSchema },
			);
			if (signal.aborted) throw new LlmError("Stopped.", "aborted");
			if (warning) warnings.add(warning);

			// Keep what they told us verbatim, and sort it into the bank in the background.
			const listed = new Set(turn.answeredQuestionIds);
			const answers = m.part.questions.filter((q) => q.status === "open" && listed.has(q.id));
			let entryId = noteGone ? null : userMsg.entryId;
			if (turn.saveAsNote && !entryId) {
				// The question goes with the note: "About 40." means nothing without it.
				const asked = answers.map((q) => q.question).join(" ") || (text.length <= 400 ? questionBefore(messages, messages.length - 1) : "");
				const entry = await createEntry({
					text,
					source: "chat",
					essayId: id,
					prompt: asked,
					questionId: answers.length === 1 ? answers[0]!.id : null,
				});
				entryId = entry.id;
				void extractEntry(entry.id).catch((err) => console.error(`[chat] sorting ${entry.id}:`, errorMessage(err)));
			}
			const answeredIds = new Set(answers.map((q) => q.id));
			const answeredAt = nowIso();
			const criteria = turn.confirmedCriteria.trim().slice(0, MAX_CRITERIA_CHARS);
			essay = await essays.update(id, "Essay", (e) => {
				const active = getPart(e, part.id);
				const withAnswers = replacePart(e, {
					...active,
					questions: active.questions.map((q) =>
						q.status === "open" && answeredIds.has(q.id) ? { ...q, status: "answered" as const, entryId, answeredAt } : q,
					),
				});
				return {
					...withAnswers,
					// Only fills a blank: criteria the applicant typed are theirs to change.
					criteria: e.criteriaResearch && !e.criteria.trim() && criteria ? criteria : e.criteria,
					messages: withAnswers.messages.map((msg) => (msg.id === userMsg.id ? { ...msg, entryId, noteDeleted: false } : msg)),
				};
			});
			emit({ type: "message", message: { ...userMsg, entryId, noteDeleted: false } });

			const current = getPart(essay, part.id);
			const hasDraft = current.versions.length > 0;
			action = turn.action;
			let replyText = turn.reply.trim() || "Noted.";
			if (action === "revise" && !hasDraft) action = "draft";
			if (action === "check" && !hasDraft) action = "none";
			if ((action === "draft" || action === "plan") && !hasMaterial(await loadMaterial(id, part.id), profile)) {
				action = "none";
				replyText = NOTHING_TO_WRITE_FROM;
			}
			// Angles are numbered from 1 in the prompt; 0 keeps the chosen one.
			if (action !== "plan" && current.plan && !current.plan.stale && turn.angle >= 1 && turn.angle <= current.plan.angles.length) {
				essay = await selectAngle(id, part.id, turn.angle - 1);
			}
			instruction = turn.instruction.trim() || text;
			experienceIds = turn.experienceIds;
			reply = message("assistant", replyText, { action, partId: part.id });
			essay = await appendMessage(id, reply);
			emit({ type: "message", message: reply });
		} catch (err) {
			// Kept with the message, so the reason and a way to retry survive a reload.
			const error = errorMessage(err);
			const failed = await updateMessage(id, userMsg.id, { error }).catch(() => null);
			const saved = failed?.messages.find((m) => m.id === userMsg.id);
			if (failed && saved) {
				emit({ type: "message", message: saved });
				emit({ type: "essay", essay: failed });
			}
			throw err;
		}

		try {
			if (action === "plan") {
				emit({ type: "status", text: "Planning…" });
				essay = await planCore(id, part.id, signal);
				warnings.add(getPart(essay, part.id).plan?.warning ?? "");
				const follow = message("assistant", planSummary(essay, part.id), { partId: part.id });
				essay = await appendMessage(id, follow);
				emit({ type: "message", message: follow });
			} else if (action === "draft" || action === "revise") {
				emit({ type: "status", text: action === "draft" ? "Writing the draft…" : "Revising…" });
				const version = await generateCore(
					id,
					{ mode: action, instruction, partId: part.id, experienceIds },
					(delta) => emit({ type: "delta", text: delta }),
					signal,
				);
				warnings.add(version.warning);
				const excess = overLimit(version.text, getPart(essay, part.id).limit);
				const text = excess ? `${reply.text}\n\nThis draft is too long: ${excess}. Ask me to shorten it, or use the Cut button above the draft.` : reply.text;
				essay = await updateMessage(id, reply.id, { versionId: version.id, text });
				emit({ type: "message", message: essay.messages.find((m) => m.id === reply.id)! });
				emit({ type: "version", version });
			} else if (action === "check") {
				emit({ type: "status", text: "Checking facts…" });
				essay = await auditCore(id, part.id, undefined, signal);
				const checked = getPart(essay, part.id);
				const follow = message("assistant", auditSummary(checked), { partId: part.id });
				essay = await appendMessage(id, follow);
				emit({ type: "message", message: follow });
			}
		} catch (err) {
			const stopped = err instanceof LlmError && err.kind === "aborted";
			const failed = await updateMessage(id, reply.id, { error: stopped ? "Stopped." : errorMessage(err) });
			emit({ type: "essay", essay: failed });
			throw err;
		}

		// A warning about the setup would otherwise repeat on every turn.
		const recent = essay.messages.slice(-HISTORY_MESSAGES).map((m) => m.text).join("\n");
		const fresh = [...warnings].filter((w) => w && !recent.includes(w));
		if (fresh.length) {
			const notice = message("assistant", fresh.join("\n\n"), { partId: part.id });
			essay = await appendMessage(id, notice);
			emit({ type: "message", message: notice });
		}
		emit({ type: "essay", essay });
		return essay;
	});
}
