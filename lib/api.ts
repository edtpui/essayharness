import type { GenerationEvent } from "./types";

/* Browser-side helpers for the app's own API. */

export class ApiError extends Error {
	constructor(
		message: string,
		public readonly status: number,
		public readonly kind?: string,
		/** The record as it is now, when a save was refused because it changed meanwhile. */
		public readonly current?: unknown,
	) {
		super(message);
		this.name = "ApiError";
	}
}

interface ErrorBody {
	error?: string;
	kind?: string;
	current?: unknown;
}

const UNREACHABLE = "Couldn't reach the app server. Is it still running?";
const DROPPED = "The connection to the app was lost before the work finished. It may still be going on: anything it finishes will show up here.";

function failure(status: number, body: ErrorBody | null): ApiError {
	return new ApiError(body?.error ?? `Request failed (${status})`, status, body?.kind, body?.current);
}

interface ApiInit {
	method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	body?: unknown;
	form?: FormData;
	signal?: AbortSignal;
}

export async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
	const hasJson = init.body !== undefined;
	let res: Response;
	try {
		res = await fetch(path, {
			method: init.method ?? (hasJson || init.form ? "POST" : "GET"),
			headers: hasJson ? { "Content-Type": "application/json" } : undefined,
			body: init.form ?? (hasJson ? JSON.stringify(init.body) : undefined),
			signal: init.signal,
			cache: "no-store",
		});
	} catch (err) {
		if ((err as Error).name === "AbortError") throw err;
		throw new ApiError(UNREACHABLE, 0);
	}
	const text = await res.text();
	let data: unknown = null;
	if (text) {
		try {
			data = JSON.parse(text);
		} catch {
			data = null;
		}
	}
	if (!res.ok) throw failure(res.status, data as ErrorBody | null);
	return data as T;
}

/** Reads the newline-delimited JSON stream from /generate. */
export function streamGeneration(path: string, body: unknown, onEvent: (event: GenerationEvent) => void): Promise<void> {
	return streamNdjson(path, body, onEvent);
}

/** POSTs JSON and delivers each line of a newline-delimited JSON response. */
export async function streamNdjson<E>(path: string, body: unknown, onEvent: (event: E) => void): Promise<void> {
	let res: Response;
	try {
		res = await fetch(path, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			cache: "no-store",
		});
	} catch {
		throw new ApiError(UNREACHABLE, 0);
	}
	if (!res.ok || !res.body) {
		throw failure(res.status, (await res.json().catch(() => null)) as ErrorBody | null);
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	for (;;) {
		const { done, value } = await reader.read().catch(() => {
			throw new ApiError(DROPPED, 0);
		});
		buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
		let newline: number;
		while ((newline = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			if (line) onEvent(parseLine<E>(line));
		}
		if (done) break;
	}
	const rest = buffer.trim();
	if (rest) onEvent(parseLine<E>(rest));
}

/** A line that isn't whole JSON was cut off with the connection. */
function parseLine<E>(line: string): E {
	try {
		return JSON.parse(line) as E;
	} catch {
		throw new ApiError(DROPPED, 0);
	}
}

export function messageOf(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}
