import OpenAI from "openai";
import { Stream } from "openai/core/streaming";
import type { ChatCompletion, ChatCompletionChunk, ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { providerInfo } from "@/lib/providers";
import { getCredential, getSettings } from "../db";
import { LlmError } from "../errors";
import { recordUsage } from "../usage";
import {
	ThinkTagFilter,
	parseAgainst,
	strictJsonSchema,
	type LlmRequest,
	type ObjectResult,
	type StructuredSpec,
	type TextResult,
} from "./shared";

/* OpenAI itself, plus any OpenAI-compatible server (Ollama, LM Studio,
 * OpenRouter, vLLM …) through the "custom" provider. */

export type OpenAiProvider = string;

interface Connection {
	client: OpenAI;
	label: string;
	baseURL: string;
	api: "chat" | "responses";
	/** The custom endpoint, usually a model on this computer. */
	custom: boolean;
	/** The saved key was not sent, because this address isn't the saved one. */
	keyWithheld?: boolean;
	timedOut?: boolean;
}

function originOf(url: string): string | null {
	try {
		return new URL(url).origin;
	} catch {
		return null;
	}
}

/** Node gives up when a server sends no headers for five minutes. Asking again
 *  would only make a slow local model start over, so tell the SDK not to retry. */
function noRetryOnTimeout(onTimeout: () => void): typeof fetch {
	return async (input, init) => {
		try {
			return await fetch(input, init);
		} catch (err) {
			if ((err as { cause?: { code?: string } }).cause?.code !== "UND_ERR_HEADERS_TIMEOUT") throw err;
			onTimeout();
			return new Response(null, { status: 504, headers: { "x-should-retry": "false" } });
		}
	};
}

/** `unsavedURL` replaces the custom endpoint's saved address. */
async function connect(provider: OpenAiProvider, unsavedURL?: string): Promise<Connection> {
	const info = providerInfo(provider);
	if (!info || info.api === "anthropic") throw new LlmError(`Unknown provider "${provider}".`, "config");
	if (provider === "custom") {
		const settings = await getSettings();
		const saved = settings.customBaseUrl.trim();
		const baseURL = (unsavedURL ?? saved).trim().replace(/\/+$/, "");
		if (!baseURL) throw new LlmError("Set the custom endpoint's base URL in Settings.", "config");
		const key = await getCredential("custom");
		// The key belongs to the saved server; a different one must not receive it.
		const trusted = unsavedURL === undefined || (originOf(baseURL) !== null && originOf(baseURL) === originOf(saved));
		const conn: Omit<Connection, "client"> = {
			label: settings.customName.trim() || "The custom endpoint",
			baseURL,
			api: "chat",
			custom: true,
			keyWithheld: Boolean(key) && !trusted,
		};
		// Local models can take minutes on a long essay.
		const client = new OpenAI({
			apiKey: (trusted ? key : undefined) ?? "not-needed",
			baseURL,
			maxRetries: 1,
			timeout: 15 * 60 * 1000,
			fetch: noRetryOnTimeout(() => {
				full.timedOut = true;
			}),
		});
		const full: Connection = { ...conn, client };
		return full;
	}
	const apiKey = await getCredential(provider);
	if (!apiKey) throw new LlmError(`Add your ${info.label} API key in Settings (or set ${info.envVar}).`, "config");
	// SE_BASE_URL_<PROVIDER> points a provider at a proxy or regional endpoint.
	const baseURL = process.env[`SE_BASE_URL_${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`]?.trim() || info.baseURL;
	return { client: new OpenAI({ apiKey, baseURL, maxRetries: 2, timeout: 10 * 60 * 1000 }), label: info.label, baseURL, api: info.api === "responses" ? "responses" : "chat", custom: false };
}

/** Throws the same configuration error a call would, without making one. */
export async function openaiReady(provider: OpenAiProvider): Promise<void> {
	await connect(provider);
}

function buildMessages(req: LlmRequest, systemSuffix = ""): ChatCompletionMessageParam[] {
	return [
		{ role: "system", content: req.system + systemSuffix },
		{ role: "user", content: req.context ? `${req.context}\n\n${req.prompt}` : req.prompt },
	];
}

function translate(err: unknown, conn: Connection, model: string, signal?: AbortSignal): LlmError {
	if (signal?.aborted || err instanceof OpenAI.APIUserAbortError) return new LlmError("Stopped.", "aborted");
	if (err instanceof LlmError) return err;
	const code = (err as { cause?: { code?: string } } | null)?.cause?.code;
	if (conn.timedOut || err instanceof OpenAI.APIConnectionTimeoutError || code === "UND_ERR_BODY_TIMEOUT") {
		return new LlmError(`${conn.label} took too long to answer. Try again, or choose a smaller or faster model in Settings.`, "connection");
	}
	// The connection broke after the reply had started.
	if (err instanceof TypeError && (code || err.message === "terminated")) return unfinished(conn);
	if (err instanceof OpenAI.APIConnectionError) return new LlmError(`Couldn't reach ${conn.label} at ${conn.baseURL}. Is it running?`, "connection");
	if (err instanceof OpenAI.AuthenticationError && conn.keyWithheld) {
		return new LlmError(`${conn.label} needs an API key. Your saved key is only sent to the saved address, so save this address first.`, "auth");
	}
	if (err instanceof OpenAI.AuthenticationError) return new LlmError(`${conn.label} rejected the API key. Check it in Settings.`, "auth");
	if (err instanceof OpenAI.PermissionDeniedError) return new LlmError(`${conn.label} refused the request: ${err.message}`, "auth");
	if (err instanceof OpenAI.NotFoundError) return new LlmError(`${conn.label} has no model "${model}" (or the base URL is wrong).`, "not_found");
	if (err instanceof OpenAI.RateLimitError) return new LlmError(`${conn.label} rate limit reached. Wait and try again.`, "rate_limit");
	if (err instanceof OpenAI.BadRequestError) return new LlmError(`${conn.label} rejected the request: ${err.message}`, "bad_request");
	if (err instanceof OpenAI.APIError) return new LlmError(`${conn.label} error: ${err.message}`, "server");
	return new LlmError(err instanceof Error ? err.message : String(err), "server");
}

async function record(provider: OpenAiProvider, model: string, req: LlmRequest, usage: OpenAI.CompletionUsage | null | undefined) {
	await recordUsage({
		task: req.task,
		provider,
		model,
		essayId: req.essayId,
		usage: {
			inputTokens: usage?.prompt_tokens ?? 0,
			outputTokens: usage?.completion_tokens ?? 0,
			cacheReadTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
		},
	});
}

function unfinished(conn: Connection): LlmError {
	return new LlmError(`${conn.label} stopped before the reply was finished. Check that it is still running, then try again.`, "truncated");
}

/** The server refused the request as written, so a simpler one may work. */
function isRejection(err: unknown): err is InstanceType<typeof OpenAI.APIError> {
	return err instanceof OpenAI.BadRequestError || err instanceof OpenAI.UnprocessableEntityError;
}

/** Local servers can silently drop the start of a request that doesn't fit their
 *  context. Text runs to well under 6 characters a token, so a count below that
 *  means some was dropped. Tiny counts are ignored: some servers leave out what
 *  they had cached. */
function trimWarning(conn: Connection, messages: ChatCompletionMessageParam[], usage: OpenAI.CompletionUsage | null | undefined): string | undefined {
	if (!conn.custom || !usage?.prompt_tokens || usage.prompt_tokens < 1000) return undefined;
	const chars = messages.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0);
	if (usage.prompt_tokens >= chars / 6) return undefined;
	return (
		`${conn.label} read only about ${usage.prompt_tokens.toLocaleString("en-US")} tokens of a longer request, so it did not see all of your material. ` +
		"Raise the context size on the model server, or enter its context size in Settings so less is sent."
	);
}

interface ChatReply {
	content: string;
	finish: string | null;
	refusal: string;
	usage: OpenAI.CompletionUsage | null | undefined;
}

function fromCompletion(conn: Connection, res: ChatCompletion): ChatReply {
	// Some gateways send their errors with status 200.
	const failure = (res as { error?: { message?: string } }).error;
	if (failure || !Array.isArray(res.choices)) throw new LlmError(`${conn.label} error: ${failure?.message ?? "the reply had no content"}`, "server");
	const choice = res.choices[0];
	return { content: choice?.message?.content ?? "", finish: choice?.finish_reason ?? null, refusal: choice?.message?.refusal ?? "", usage: res.usage };
}

/** Passes a reply's bytes through, noting whether its closing [DONE] arrived. */
function watchForDone(res: Response): { response: Response; done: () => boolean } {
	const decoder = new TextDecoder();
	let tail = "\n";
	let seen = false;
	const body = res.body?.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				tail += decoder.decode(chunk, { stream: true });
				seen ||= /[\r\n]data: ?\[DONE\]/.test(tail);
				tail = tail.slice(-20);
				controller.enqueue(chunk);
			},
		}),
	);
	return { response: new Response(body, { headers: res.headers }), done: () => seen };
}

type ChatBody = { model: string; messages: ChatCompletionMessageParam[]; response_format?: ResponseFormat };

/** One streamed chat completion, read to its end. Throws when the stream was
 *  stopped or broke off, so partial text is never mistaken for a whole reply. */
async function streamChat(conn: Connection, body: ChatBody, signal: AbortSignal | undefined, onText?: (text: string) => void): Promise<ChatReply> {
	const open = (includeUsage: boolean) =>
		conn.client.chat.completions
			.create({ ...body, stream: true, ...(includeUsage ? { stream_options: { include_usage: true } } : {}) }, { signal })
			.asResponse();
	let res: Response;
	try {
		res = await open(true);
	} catch (err) {
		// Some compatible servers reject stream_options; retry once without usage reporting.
		if (!isRejection(err) || !/stream_options|include_usage/i.test(err.message)) throw err;
		res = await open(false);
	}
	if (res.headers.get("content-type")?.includes("application/json")) {
		// The server ignored the request to stream and answered in one piece.
		const reply = fromCompletion(conn, (await res.json()) as ChatCompletion);
		if (reply.content) onText?.(reply.content);
		return reply;
	}

	const reply: ChatReply = { content: "", finish: null, refusal: "", usage: undefined };
	const controller = new AbortController();
	const stop = () => controller.abort();
	if (signal?.aborted) stop();
	signal?.addEventListener("abort", stop, { once: true });
	const { response, done } = watchForDone(res);
	let closingUsage = false;
	try {
		for await (const chunk of Stream.fromSSEResponse<ChatCompletionChunk>(response, controller, conn.client)) {
			const choice = chunk.choices?.[0];
			if (choice?.delta?.content) {
				reply.content += choice.delta.content;
				onText?.(choice.delta.content);
			}
			if (choice?.delta?.refusal) reply.refusal += choice.delta.refusal;
			if (choice?.finish_reason) reply.finish = choice.finish_reason;
			if (chunk.usage) {
				reply.usage = chunk.usage;
				if (!chunk.choices?.length) closingUsage = true;
			}
		}
	} finally {
		signal?.removeEventListener("abort", stop);
	}
	// The SDK ends the loop quietly on an abort and on a dropped connection.
	if (signal?.aborted) throw new LlmError("Stopped.", "aborted");
	// Not every compatible server sends finish_reason; the closing usage or [DONE] shows completion too.
	if (reply.finish === "error" || (reply.finish === null && !done() && !closingUsage)) throw unfinished(conn);
	return reply;
}

export async function openaiStream(
	provider: OpenAiProvider,
	model: string,
	req: LlmRequest,
	onDelta: (text: string) => void,
): Promise<TextResult> {
	const conn = await connect(provider);
	if (conn.api === "responses") return responsesStream(conn, provider, model, req, onDelta);
	const filter = new ThinkTagFilter();
	const messages = buildMessages(req);
	let text = "";
	const show = (visible: string) => {
		// Drop the blank lines a reasoning model leaves after its hidden thinking.
		const out = text ? visible : visible.replace(/^\s+/, "");
		if (!out) return;
		text += out;
		onDelta(out);
	};

	let reply: ChatReply;
	try {
		reply = await streamChat(conn, { model, messages }, req.signal, (piece) => show(filter.push(piece)));
		show(filter.flush());
	} catch (err) {
		throw translate(err, conn, model, req.signal);
	}
	await record(provider, model, req, reply.usage);
	assertFinished(conn, reply);
	return { text: text.trim(), model, warning: trimWarning(conn, messages, reply.usage) };
}

function assertFinished(conn: Connection, reply: ChatReply): void {
	if (reply.finish === "length") throw new LlmError(`${conn.label} stopped at its output limit before finishing.`, "truncated");
	if (reply.finish === "content_filter" || reply.refusal) throw new LlmError(`${conn.label} declined to write this.`, "refusal");
}

type ResponseFormat =
	| { type: "json_schema"; json_schema: { name: string; schema: Record<string, unknown>; strict: boolean } }
	| { type: "json_object" };

export async function openaiObject<T>(
	provider: OpenAiProvider,
	model: string,
	req: LlmRequest,
	spec: StructuredSpec<T>,
): Promise<ObjectResult<T>> {
	const conn = await connect(provider);
	if (conn.api === "responses") return responsesObject(conn, provider, model, req, spec);
	const schema = strictJsonSchema(spec.schema);
	const strictFormat: ResponseFormat = { type: "json_schema", json_schema: { name: spec.name, schema, strict: true } };
	// OpenAI enforces the schema itself; other servers vary: try the schema, then JSON mode, then plain text.
	const formats: Array<ResponseFormat | null> = provider === "openai" ? [strictFormat] : [strictFormat, { type: "json_object" }, null];
	const schemaHint =
		provider !== "openai"
			? `\n\nReply with only a JSON object (no prose, no code fences) that matches this JSON Schema:\n${JSON.stringify(schema)}`
			: "";
	const messages = buildMessages(req, schemaHint);

	// Streamed so a slow local model that answers after many minutes doesn't hit
	// Node's five-minute wait for the first byte. Not every server can stream these.
	let streaming = true;
	let warning: string | undefined;
	const complete = async (msgs: ChatCompletionMessageParam[], format: ResponseFormat | null) => {
		const body: ChatBody = { model, messages: msgs, ...(format ? { response_format: format } : {}) };
		let reply: ChatReply | undefined;
		if (streaming) {
			try {
				reply = await streamChat(conn, body, req.signal);
			} catch (err) {
				if (!isRejection(err) || !/stream/i.test(err.message)) throw err;
				streaming = false;
			}
		}
		reply ??= fromCompletion(conn, await conn.client.chat.completions.create({ ...body, stream: false }, { signal: req.signal }));
		await record(provider, model, req, reply.usage);
		assertFinished(conn, reply);
		warning ??= trimWarning(conn, msgs, reply.usage);
		return reply.content;
	};

	let lastRejection = "";
	for (let i = 0; i < formats.length; i++) {
		const format = formats[i] ?? null;
		let content: string;
		try {
			content = await complete(messages, format);
		} catch (err) {
			if (isRejection(err) && i < formats.length - 1) {
				lastRejection = err.message;
				continue;
			}
			throw translate(err, conn, model, req.signal);
		}
		const first = parseAgainst(spec.schema, content);
		if (first.ok) return { object: first.value, model, warning };

		let repaired: string;
		try {
			repaired = await complete(
				[
					...messages,
					{ role: "assistant", content },
					{ role: "user", content: `That reply was not valid (${first.error}). Reply again with only the corrected JSON object.` },
				],
				format,
			);
		} catch (err) {
			throw translate(err, conn, model, req.signal);
		}
		const second = parseAgainst(spec.schema, repaired);
		if (second.ok) return { object: second.value, model, warning };
		throw new LlmError(`${conn.label} returned a reply that didn't match the expected structure (${second.error}).`, "invalid_output");
	}
	throw new LlmError(`${conn.label} rejected structured output: ${lastRejection}`, "bad_request");
}

export async function openaiModels(provider: OpenAiProvider, unsavedURL?: string): Promise<string[]> {
	const conn = await connect(provider, unsavedURL);
	const ids: string[] = [];
	try {
		for await (const model of conn.client.models.list()) {
			ids.push(model.id);
			if (ids.length >= 300) break;
		}
	} catch (err) {
		throw translate(err, conn, "");
	}
	return ids.sort();
}

/* ---------- Responses API (Meta) ---------- */

async function recordResponses(provider: string, model: string, req: LlmRequest, usage: { input_tokens?: number; output_tokens?: number } | null | undefined) {
	await recordUsage({ task: req.task, provider, model, essayId: req.essayId, usage: { inputTokens: usage?.input_tokens ?? 0, outputTokens: usage?.output_tokens ?? 0 } });
}

function responsesInput(req: LlmRequest) {
	return { instructions: req.system, input: req.context ? `${req.context}

${req.prompt}` : req.prompt };
}

async function responsesStream(conn: Connection, provider: string, model: string, req: LlmRequest, onDelta: (text: string) => void): Promise<TextResult> {
	const filter = new ThinkTagFilter();
	let text = "";
	let usage: { input_tokens?: number; output_tokens?: number } | undefined;
	let incomplete = "";
	let completed = false;
	try {
		const stream = await conn.client.responses.create({ model, ...responsesInput(req), stream: true }, { signal: req.signal });
		for await (const event of stream) {
			if (event.type === "response.output_text.delta") {
				const visible = filter.push(event.delta);
				if (visible) {
					text += visible;
					onDelta(visible);
				}
			} else if (event.type === "response.completed") {
				completed = true;
				usage = event.response.usage ?? undefined;
			} else if (event.type === "response.incomplete") {
				usage = event.response.usage ?? undefined;
				incomplete = event.response.incomplete_details?.reason ?? "incomplete";
			} else if (event.type === "response.failed") {
				throw new LlmError(`${conn.label} error: ${event.response.error?.message ?? "the reply failed"}`, "server");
			} else if (event.type === "error") {
				throw new LlmError(`${conn.label} error: ${event.message}`, "server");
			}
		}
		// The SDK ends the loop quietly on an abort and on a dropped connection.
		if (req.signal?.aborted) throw new LlmError("Stopped.", "aborted");
		if (!completed && !incomplete) throw unfinished(conn);
		const tail = filter.flush();
		if (tail) {
			text += tail;
			onDelta(tail);
		}
	} catch (err) {
		throw translate(err, conn, model, req.signal);
	}
	await recordResponses(provider, model, req, usage);
	if (incomplete === "content_filter") throw new LlmError(`${conn.label} declined to write this.`, "refusal");
	if (incomplete) throw new LlmError(`${conn.label} stopped before finishing (${incomplete}).`, "truncated");
	return { text: text.trim(), model };
}

async function responsesObject<T>(conn: Connection, provider: string, model: string, req: LlmRequest, spec: StructuredSpec<T>): Promise<ObjectResult<T>> {
	const schema = strictJsonSchema(spec.schema);
	let content = "";
	try {
		const res = await conn.client.responses.create(
			{ model, ...responsesInput(req), text: { format: { type: "json_schema", name: spec.name, schema, strict: true } } },
			{ signal: req.signal },
		);
		await recordResponses(provider, model, req, res.usage);
		if (res.status === "incomplete") throw new LlmError(`${conn.label} stopped before finishing.`, "truncated");
		if (res.status === "failed") throw new LlmError(`${conn.label} error: ${res.error?.message ?? "the reply failed"}`, "server");
		content = res.output_text ?? "";
	} catch (err) {
		throw translate(err, conn, model, req.signal);
	}
	const parsed = parseAgainst(spec.schema, content);
	if (parsed.ok) return { object: parsed.value, model };
	throw new LlmError(`${conn.label} returned a reply that didn't match the expected structure (${parsed.error}).`, "invalid_output");
}
