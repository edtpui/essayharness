import type { ZodType } from "zod";
import { HttpError, LlmError, StaleError } from "./errors";
import { zodIssues } from "./llm/shared";
import { CorruptRecordError, assertId } from "./store";

export function json(data: unknown, status = 200): Response {
	return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export function errorResponse(err: unknown): Response {
	if (err instanceof StaleError) return json({ error: err.message, kind: err.kind, current: err.current }, err.status);
	if (err instanceof HttpError) return json({ error: err.message }, err.status);
	if (err instanceof LlmError) return json({ error: err.message, kind: err.kind }, err.status);
	if (err instanceof CorruptRecordError) {
		console.error("[api]", err.message);
		return json({ error: err.message }, 500);
	}
	console.error("[api] unexpected error:", err);
	return json({ error: "Unexpected server error. The server log has the details." }, 500);
}

/** Wraps a route handler so every failure becomes a JSON error response. */
export function handler<C>(fn: (req: Request, ctx: C) => Promise<Response>): (req: Request, ctx: C) => Promise<Response> {
	return async (req, ctx) => {
		try {
			return await fn(req, ctx);
		} catch (err) {
			return errorResponse(err);
		}
	};
}

/** Matches proxyClientMaxBodySize in next.config.ts: a larger body reaches the
 *  routes cut off, so it must be refused by size rather than fail to parse. */
export const MAX_REQUEST_BYTES = 25 * 1024 * 1024;

/** Refuses a body over the request limit, naming the real reason. */
export function assertRequestSize(req: Request, advice: string): void {
	const size = Number(req.headers.get("content-length"));
	if (!(size > MAX_REQUEST_BYTES)) return;
	const mb = Math.max(Math.ceil(size / (1024 * 1024)), 26);
	throw new HttpError(413, `That is ${mb} MB in one upload; the limit is ${MAX_REQUEST_BYTES / (1024 * 1024)} MB. ${advice}`);
}

export async function readBody<T>(req: Request, schema: ZodType<T>): Promise<T> {
	assertRequestSize(req, "Nothing was saved.");
	let raw: unknown;
	try {
		raw = await req.json();
	} catch {
		throw new HttpError(400, "The request body must be JSON.");
	}
	const parsed = schema.safeParse(raw);
	if (!parsed.success) throw new HttpError(400, zodIssues(parsed.error));
	return parsed.data;
}

export type IdContext = { params: Promise<{ id: string }> };

export async function idFrom(ctx: IdContext): Promise<string> {
	const { id } = await ctx.params;
	assertId(id);
	return id;
}
