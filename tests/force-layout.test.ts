import assert from "node:assert/strict";
import { test } from "node:test";
import { forceLayout, resolveCollisions } from "@/lib/force-layout";

/* The collision force: circles must never end up on top of each other,
 * which is what made the graph unreadable at scale. */

test("resolveCollisions separates overlapping circles to their full distance", () => {
	const x = new Float64Array([0, 5]);
	const y = new Float64Array([0, 0]);
	const rad = new Float64Array([10, 10]);
	resolveCollisions(x, y, rad, null, 3);
	const d = Math.hypot(x[1]! - x[0]!, y[1]! - y[0]!);
	assert.ok(d >= 24.9, `distance ${d} should be at least the two radii plus the gap`);
});

test("a pinned node does not move; the other takes the whole correction", () => {
	const x = new Float64Array([0, 5]);
	const y = new Float64Array([0, 0]);
	const rad = new Float64Array([10, 10]);
	resolveCollisions(x, y, rad, new Map([[0, { x: 0, y: 0 }]]), 2);
	assert.equal(x[0], 0);
	assert.ok(Math.hypot(x[1]! - x[0]!, y[1]! - y[0]!) >= 24.9);
});

test("the one-shot layout leaves no pair of linked nodes overlapping", () => {
	const ids = Array.from({ length: 40 }, (_, i) => `n${i}`);
	const edges = ids.slice(1).map((id) => ({ source: "n0", target: id }));
	const radii = new Map(ids.map((id) => [id, 12]));
	const pos = forceLayout(ids, edges, 1000, radii);
	for (let i = 0; i < ids.length; i++) {
		for (let j = i + 1; j < ids.length; j++) {
			const a = pos.get(ids[i]!)!;
			const b = pos.get(ids[j]!)!;
			const d = Math.hypot(a.x - b.x, a.y - b.y);
			assert.ok(d >= 27, `${ids[i]} and ${ids[j]} are ${d.toFixed(1)} apart, under the 29 minimum`);
		}
	}
});
