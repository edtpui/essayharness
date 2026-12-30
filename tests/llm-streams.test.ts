import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { z } from "zod";
import { POST as listModelsRoute } from "@/app/api/models/route";
import { saveSettings, setCredential } from "@/server/db";
import { LlmError } from "@/server/errors";
import { anthropicObject } from "@/server/llm/anthropic";
import { openaiObject, openaiStream } from "@/server/llm/openai";
import type { LlmRequest } from "@/server/llm/shared";
import { usageSummary } from "@/server/usage";
import { anthropicMessage, chatCompletion, chatStream, startFakeLlm, type FakeServer } from "./helpers/fake-llm";
import { useTempDataDir } from "./helpers/temp-data";

/* How replies that stop, break off, refuse or arrive slowly are told apart from whole ones. */

let server: FakeServer;
let cleanup: () => Promise<void>;

before(async () => {
	({ cleanup } = await useTempDataDir());
	server = await startFakeLlm(() => ({ status: 500, json: {} }));
	process.env.ANTHROPIC_API_KEY = "sk-ant-test-0000000000";
	process.env.ANTHROPIC_BASE_URL = server.url;
	process.env.META_API_KEY = "meta-test-key-000";
	process.env.SE_BASE_URL_META = `${server.url}/v1`;
	await saveSettings({ customBaseUrl: `${server.url}/v1`, customName: "Fake local" });
});

after(async () => {
	await server.close();
	await cleanup();
	delete process.env.META_API_KEY;
	delete process.env.SE_BASE_URL_META;
});

const Schema = z.object({ title: z.string() });
const spec = { name: "x", schema: Schema };
const req: LlmRequest = { task: "draft", system: "sys", prompt: "go", effort: "medium", maxTokens: 1000 };
const isKind = (kind: string) => (err: unknown) => err instanceof LlmError && err.kind === kind;

/** The first events of a chat stream, before anything says it is complete. */
const opening = (pieces: string[]) => chatStream(pieces).slice(0, pieces.length);
const metaDelta = (delta: string) => ({ event: "response.output_text.delta", data: { type: "response.output_text.delta", delta } });

async function stopAfterFirstText(provider: string): Promise<void> {
	const controller = new AbortController();
	const run = openaiStream(provider, "m", { ...req, signal: controller.signal }, () => setTimeout(() => controller.abort(), 20));
	await assert.rejects(run, isKind("aborted"));
}

test("stopping after text has appeared is a stop, not a finished reply", async () => {
	server.respond(() => ({ sse: opening(["Half an"]), then: "hang" }));
	await stopAfterFirstText("custom");
	server.respond(() => ({ sse: [metaDelta("Half an")], then: "hang" }));
	await stopAfterFirstText("meta");
});

test("a stream that closes early or is cut off is an error", async () => {
	for (const then of ["end", "drop"] as const) {
		server.respond(() => ({ sse: opening(["Half an"]), then }));
		await assert.rejects(openaiStream("custom", "m", req, () => undefined), isKind("truncated"), then);
		await assert.rejects(openaiObject("custom", "m", req, spec), isKind("truncated"), then);
		server.respond(() => ({ sse: [metaDelta("Half an")], then }));
		await assert.rejects(openaiStream("meta", "m", req, () => undefined), isKind("truncated"), then);
	}
});

test("a failed Responses stream reports the provider's reason", async () => {
	server.respond(() => ({
		sse: [metaDelta("Half an"), { event: "response.failed", data: { type: "response.failed", response: { id: "r", status: "failed", error: { code: "server_error", message: "overloaded" } } } }],
	}));
	await assert.rejects(openaiStream("meta", "m", req, () => undefined), /overloaded/);
});

test("servers that never send finish_reason still work when they close the stream properly", async () => {
	server.respond(() => ({ sse: [...opening(["All of it."]), { data: "[DONE]" }] }));
	assert.equal((await openaiStream("custom", "m", req, () => undefined)).text, "All of it.");
	const usage = chatStream(["x"]).at(-2)!;
	server.respond(() => ({ sse: [...opening(["All of it."]), usage] }));
	assert.equal((await openaiStream("custom", "m", req, () => undefined)).text, "All of it.");
});

test("structured replies are streamed and joined, with usage", async () => {
	server.respond(() => ({ sse: chatStream(['{"ti', 'tle": "T"}']) }));
	const before = (await usageSummary()).inputTokens;
	const start = server.calls.length;
	assert.deepEqual((await openaiObject("custom", "m", req, spec)).object, { title: "T" });
	assert.equal(server.calls[start]!.body.stream, true);
	assert.equal((await usageSummary()).inputTokens - before, 900);
});

test("structured replies fall back to one piece when the server cannot stream them", async () => {
	server.respond((r) => (r.body.stream ? { status: 400, json: { error: { message: "streaming is not supported here" } } } : { json: chatCompletion('{"title": "T"}') }));
	const start = server.calls.length;
	assert.deepEqual((await openaiObject("custom", "m", req, spec)).object, { title: "T" });
	const last = server.calls.at(-1)!.body;
	assert.ok(!last.stream);
	assert.equal(last.response_format.type, "json_schema", "the schema is kept");
	assert.equal(server.calls.length - start, 2);
});

test("a local model that is too slow to start is not asked twice", async () => {
	const real = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = async () => {
		calls++;
		throw new TypeError("fetch failed", { cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }) });
	};
	try {
		await assert.rejects(openaiObject("custom", "m", req, spec), /Fake local took too long/);
	} finally {
		globalThis.fetch = real;
	}
	assert.equal(calls, 1);
});

test("Claude: a cut-off or refused structured reply names the cause and is counted", async () => {
	const before = (await usageSummary()).calls;
	server.respond(() => ({ json: anthropicMessage('{"title": "unfin', { stop_reason: "max_tokens" }) }));
	await assert.rejects(anthropicObject("claude-opus-5-5", req, spec), isKind("truncated"));
	server.respond(() => ({ json: anthropicMessage("I can't help with that.", { stop_reason: "refusal" }) }));
	await assert.rejects(anthropicObject("claude-opus-5-5", req, spec), isKind("refusal"));
	assert.equal((await usageSummary()).calls - before, 2);
	server.respond(() => ({ json: anthropicMessage('{"name": 1}') }));
	await assert.rejects(anthropicObject("claude-opus-5-5", req, spec), isKind("invalid_output"));
});

test("a prompt the local server cut short is pointed out", async () => {
	const long = { ...req, context: "word ".repeat(10_000) };
	const reply = (prompt_tokens: number) => ({ json: { ...chatCompletion('{"title": "T"}'), usage: { prompt_tokens, completion_tokens: 5, total_tokens: 0 } } });
	server.respond(() => reply(4000));
	assert.match((await openaiObject("custom", "m", long, spec)).warning ?? "", /4,000 tokens[\s\S]*context size/);
	server.respond(() => reply(10_100));
	assert.equal((await openaiObject("custom", "m", long, spec)).warning, undefined);
	server.respond(() => reply(12));
	assert.equal((await openaiObject("custom", "m", long, spec)).warning, undefined, "a count without cached tokens is no evidence");
});

test("models can be listed at an unsaved address, which never receives another server's key", async () => {
	const other = await startFakeLlm((r) => (r.headers.authorization === "Bearer not-needed" ? { json: { data: [{ id: "lm-studio-model" }] } } : { status: 401, json: {} }));
	const list = (body: unknown) =>
		listModelsRoute(new Request("http://localhost/api/models", { method: "POST", body: JSON.stringify(body) }), undefined as never);
	await setCredential("custom", "sk-saved-secret");
	try {
		const res = await list({ provider: "custom", baseURL: `${other.url}/v1/` });
		assert.deepEqual(await res.json(), { models: ["lm-studio-model"] });
		assert.ok(!JSON.stringify(other.calls.map((c) => c.headers)).includes("sk-saved-secret"));

		other.respond(() => ({ status: 401, json: { error: { message: "no key" } } }));
		assert.match((await (await list({ provider: "custom", baseURL: `${other.url}/v1` })).json()).error, /save this address first/);

		server.respond(() => ({ json: { data: [{ id: "a" }] } }));
		assert.equal((await list({ provider: "custom", baseURL: `${server.url}/other` })).status, 200);
		assert.equal(server.calls.at(-1)!.headers.authorization, "Bearer sk-saved-secret", "same server, same key");

		for (const baseURL of ["file:///etc/passwd", "localhost:1234", ""]) assert.equal((await list({ provider: "custom", baseURL })).status, 400, baseURL);
		assert.equal((await list({ provider: "openai", baseURL: other.url })).status, 400);
	} finally {
		await setCredential("custom", null);
		await other.close();
	}
});
