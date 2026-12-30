import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ApiError, api, streamNdjson } from "@/lib/api";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

/** Answers the next request with these chunks, then ends or drops the connection. */
function answer(chunks: Uint8Array[], then: "end" | "drop" = "end", status = 200): void {
	const pending = [...chunks];
	globalThis.fetch = async () =>
		new Response(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					const next = pending.shift();
					if (next) controller.enqueue(next);
					else if (then === "end") controller.close();
					else controller.error(new TypeError("network error"));
				},
			}),
			{ status },
		);
}

const bytes = (text: string) => new TextEncoder().encode(text);

async function read(): Promise<{ events: unknown[]; error: unknown }> {
	const events: unknown[] = [];
	const error = await streamNdjson("/x", {}, (e) => events.push(e)).then(
		() => null,
		(err: unknown) => err,
	);
	return { events, error };
}

test("events survive being split anywhere, even inside a character", async () => {
	const all = bytes('{"text":"résumé 😀"}\n\n{"n":2}\n{"n":3}');
	answer([...all].map((b) => Uint8Array.of(b)));
	assert.deepEqual(await read(), { events: [{ text: "résumé 😀" }, { n: 2 }, { n: 3 }], error: null });
	answer([all]);
	assert.equal((await read()).events.length, 3);
});

test("a dropped connection keeps what arrived and says what happened", async () => {
	answer([bytes('{"n":1}\n{"n":')], "drop");
	const { events, error } = await read();
	assert.deepEqual(events, [{ n: 1 }]);
	assert.ok(error instanceof ApiError);
	assert.match(error.message, /connection to the app was lost/);
});

test("a stream that ends mid-line counts as dropped, not as a JSON error", async () => {
	answer([bytes('{"n":1}\n{"text":"half')]);
	const { events, error } = await read();
	assert.deepEqual(events, [{ n: 1 }]);
	assert.ok(error instanceof ApiError);
	assert.match(error.message, /connection to the app was lost/);
});

test("a refused stream reports the server's reason", async () => {
	answer([bytes('{"error":"Already planning this essay."}')], "end", 409);
	const { events, error } = await read();
	assert.deepEqual(events, []);
	assert.ok(error instanceof ApiError);
	assert.equal(error.status, 409);
	assert.equal(error.message, "Already planning this essay.");
});

test("an error in the page's own handler is not reported as a lost connection", async () => {
	answer([bytes('{"n":1}\n')]);
	await assert.rejects(
		streamNdjson("/x", {}, () => {
			throw new Error("handler");
		}),
		/handler/,
	);
});

test("a refused save carries the record as it is now", async () => {
	answer([bytes('{"error":"Changed.","kind":"stale","current":{"id":"exp_1"}}')], "end", 409);
	await assert.rejects(api("/x", { method: "PUT", body: {} }), (err: unknown) => {
		assert.ok(err instanceof ApiError);
		assert.equal(err.kind, "stale");
		assert.deepEqual(err.current, { id: "exp_1" });
		return true;
	});
});
