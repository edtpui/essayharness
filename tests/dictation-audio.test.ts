import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_STATUS_FAILURES, PhraseBuffer, PhraseQueue, afterStatusCheck, downloadPercent, type QueueState } from "@/lib/dictation-audio";

const RATE = 16000;
const FRAME_MS = 128;

/** Plays `ms` of sound at one level into the buffer, as the capture worklet does. */
function play(buffer: PhraseBuffer, from: number, ms: number, rms: number): number {
	let at = from;
	for (; at < from + ms; at += FRAME_MS) {
		for (let i = 0; i < 16; i++) buffer.level(rms, at + i * 8);
		buffer.push(new ArrayBuffer(2048 * 2));
	}
	return at;
}

test("a phrase ends at a pause, and silence is not sent", () => {
	const buffer = new PhraseBuffer(0);
	let at = play(buffer, 0, 1000, 0.05);
	assert.equal(buffer.next(at, RATE), null, "still talking");
	at = play(buffer, at, 1000, 0.0001);
	const phrase = buffer.next(at, RATE);
	assert.ok(phrase && phrase.pcm.byteLength > 1.9 * RATE * 2);
	at = play(buffer, at, 21_000, 0.0001);
	assert.equal(buffer.next(at, RATE), null);
	assert.equal(buffer.last(RATE), null);
});

test("speech without a pause is cut before it gets too long", () => {
	const buffer = new PhraseBuffer(0);
	const at = play(buffer, 0, 20_100, 0.05);
	assert.ok(buffer.next(at, RATE));
});

test("a soft voice in a quiet room is heard", () => {
	const buffer = new PhraseBuffer(0);
	let at = play(buffer, 0, 1500, 0.0004);
	at = play(buffer, at, 1000, 0.008);
	assert.ok(buffer.heard);
	at = play(buffer, at, 1000, 0.0004);
	assert.ok(buffer.next(at, RATE));
});

test("a recording where nothing was heard says so, and is still sent on Stop if there was any sound", () => {
	const faint = new PhraseBuffer(0);
	play(faint, 0, 6000, 0.002);
	assert.equal(faint.notHeard(4000), false);
	assert.equal(faint.notHeard(6000), true);
	assert.ok(faint.last(RATE));

	const dead = new PhraseBuffer(0);
	play(dead, 0, 6000, 0);
	assert.equal(dead.notHeard(6000), true);
	assert.equal(dead.last(RATE), null);
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("phrases arrive in order, and waiting ends when the last one has", async () => {
	const queue = new PhraseQueue<string>(async (p) => {
		await new Promise((resolve) => setTimeout(resolve, p === "slow" ? 20 : 0));
		return p;
	});
	const heard: string[] = [];
	queue.onText = (t) => heard.push(t);
	queue.add("slow");
	queue.add("fast");
	assert.ok(queue.busy);
	await queue.idle();
	assert.deepEqual(heard, ["slow", "fast"]);
	assert.deepEqual(queue.state, { waiting: 0, error: null });
	await queue.idle();
});

test("a phrase that fails is kept with everything after it, and a retry sends them all", async () => {
	let down = true;
	const queue = new PhraseQueue<string>(async (p) => {
		if (down) throw new Error("The engine stopped.");
		return p;
	});
	const heard: string[] = [];
	const states: QueueState[] = [];
	queue.onText = (t) => heard.push(t);
	queue.onChange = (s) => states.push(s);
	queue.add("one");
	await queue.idle();
	queue.add("two");
	await tick();
	assert.deepEqual(states.at(-1), { waiting: 2, error: "The engine stopped." });
	assert.deepEqual(heard, []);
	// The page was left and opened again: a new field listens now.
	const later: string[] = [];
	queue.onText = (t) => later.push(t);
	down = false;
	queue.retry();
	await queue.idle();
	assert.deepEqual(later, ["one", "two"]);
	assert.deepEqual(queue.state, { waiting: 0, error: null });
});

test("audio that failed can be given up, and dictation goes on", async () => {
	let down = true;
	const queue = new PhraseQueue<string>(async (p) => {
		if (down) throw new Error("No.");
		return p;
	});
	const heard: string[] = [];
	queue.onText = (t) => heard.push(t);
	queue.add("lost");
	await queue.idle();
	queue.discard();
	down = false;
	queue.add("next");
	await queue.idle();
	assert.deepEqual(heard, ["next"]);
});

test("the model download reports its end once, its error, and lost contact", () => {
	const active = { active: true, received: 50, total: 200, error: "" };
	assert.equal(downloadPercent(active), 25);
	assert.equal(downloadPercent({ ...active, total: 0 }), null);
	assert.deepEqual(afterStatusCheck(active, null, 0), { download: null, finished: true });
	assert.equal(afterStatusCheck(null, null, 0).finished, false);
	const failed = { ...active, active: false, error: "Model download failed (503)" };
	assert.deepEqual(afterStatusCheck(active, failed, 0), { download: failed, finished: false });
	assert.deepEqual(afterStatusCheck(active, "failed", 1), { download: active, finished: false });
	const lost = afterStatusCheck(active, "failed", MAX_STATUS_FAILURES);
	assert.equal(lost.download?.active, false);
	assert.match(lost.download?.error ?? "", /Lost contact/);
});
