/* A small force-directed layout (Fruchterman–Reingold with gravity), run once
 * when the graph loads. Deterministic: nodes start on a spiral in input order,
 * so the same graph always lays out the same way. */

export interface Point {
	x: number;
	y: number;
}

export function forceLayout(ids: string[], edges: { source: string; target: string }[], size = 1000): Map<string, Point> {
	const n = ids.length;
	const pos = new Map<string, Point>();
	if (n === 0) return pos;
	const index = new Map(ids.map((id, i) => [id, i]));
	const x = new Float64Array(n);
	const y = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		const angle = i * 2.399963; // golden angle
		const r = (size / 2.5) * Math.sqrt((i + 0.5) / n);
		x[i] = Math.cos(angle) * r;
		y[i] = Math.sin(angle) * r;
	}
	const links = edges
		.map((e) => [index.get(e.source), index.get(e.target)] as const)
		.filter((l): l is readonly [number, number] => l[0] !== undefined && l[1] !== undefined && l[0] !== l[1]);

	const k = Math.sqrt((size * size) / n) * 0.55;
	const iterations = Math.min(400, Math.max(120, Math.round(60000 / n)));
	const dx = new Float64Array(n);
	const dy = new Float64Array(n);
	let temperature = size / 8;
	const cooling = temperature / (iterations + 1);

	for (let iter = 0; iter < iterations; iter++) {
		dx.fill(0);
		dy.fill(0);
		for (let i = 0; i < n; i++) {
			for (let j = i + 1; j < n; j++) {
				let ddx = x[i]! - x[j]!;
				let ddy = y[i]! - y[j]!;
				let d2 = ddx * ddx + ddy * ddy;
				if (d2 < 0.01) {
					ddx = 0.1 * ((i % 7) - 3);
					ddy = 0.1 * ((j % 5) - 2);
					d2 = ddx * ddx + ddy * ddy + 0.01;
				}
				const f = (k * k) / d2; // repulsion k²/d, applied along the unit vector
				dx[i]! += ddx * f;
				dy[i]! += ddy * f;
				dx[j]! -= ddx * f;
				dy[j]! -= ddy * f;
			}
		}
		for (const [a, b] of links) {
			const ddx = x[a]! - x[b]!;
			const ddy = y[a]! - y[b]!;
			const d = Math.sqrt(ddx * ddx + ddy * ddy) || 0.01;
			const f = d / k; // attraction d²/k along the unit vector
			dx[a]! -= ddx * f;
			dy[a]! -= ddy * f;
			dx[b]! += ddx * f;
			dy[b]! += ddy * f;
		}
		for (let i = 0; i < n; i++) {
			// Gravity keeps disconnected pieces from drifting away.
			dx[i]! -= x[i]! * 0.04;
			dy[i]! -= y[i]! * 0.04;
			const d = Math.sqrt(dx[i]! * dx[i]! + dy[i]! * dy[i]!) || 1;
			const step = Math.min(d, temperature);
			x[i]! += (dx[i]! / d) * step;
			y[i]! += (dy[i]! / d) * step;
		}
		temperature = Math.max(0.5, temperature - cooling);
	}
	for (let i = 0; i < n; i++) pos.set(ids[i]!, { x: x[i]!, y: y[i]! });
	return pos;
}

/* A live version of the same layout, stepped one frame at a time so the graph
 * can drift, settle, and react while a node is dragged (Obsidian-style).
 * Seeded from forceLayout's deterministic result so it starts near-settled. */
export interface ForceSimulation {
	positions(): Map<string, Point>;
	/** Advance the simulation one frame. Returns the fastest node's speed. */
	step(): number;
	/** Pin a node to a fixed point (while dragging), or release it with null. */
	pin(id: string, point: Point | null): void;
	/** Add energy back so the graph rearranges (after a drag or a filter change). */
	reheat(strength?: number): void;
}

export function createForceSimulation(
	ids: string[],
	edges: { source: string; target: string }[],
	size = 1000,
	seed?: Map<string, Point>,
): ForceSimulation {
	const n = ids.length;
	const index = new Map(ids.map((id, i) => [id, i]));
	const x = new Float64Array(n);
	const y = new Float64Array(n);
	const vx = new Float64Array(n);
	const vy = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		const s = seed?.get(ids[i]!);
		if (s) {
			x[i] = s.x;
			y[i] = s.y;
		} else {
			const angle = i * 2.399963;
			const r = (size / 2.5) * Math.sqrt((i + 0.5) / Math.max(1, n));
			x[i] = Math.cos(angle) * r;
			y[i] = Math.sin(angle) * r;
		}
	}
	const links = edges
		.map((e) => [index.get(e.source), index.get(e.target)] as const)
		.filter((l): l is readonly [number, number] => l[0] !== undefined && l[1] !== undefined && l[0] !== l[1]);
	const k = Math.sqrt((size * size) / Math.max(1, n)) * 0.55;
	const pinned = new Map<number, Point>();
	let heat = 1;

	return {
		positions() {
			const pos = new Map<string, Point>();
			for (let i = 0; i < n; i++) pos.set(ids[i]!, { x: x[i]!, y: y[i]! });
			return pos;
		},
		step() {
			if (n === 0) return 0;
			const fx = new Float64Array(n);
			const fy = new Float64Array(n);
			for (let i = 0; i < n; i++) {
				for (let j = i + 1; j < n; j++) {
					let ddx = x[i]! - x[j]!;
					let ddy = y[i]! - y[j]!;
					let d2 = ddx * ddx + ddy * ddy;
					if (d2 < 0.01) {
						ddx = 0.1 * ((i % 7) - 3);
						ddy = 0.1 * ((j % 5) - 2);
						d2 = ddx * ddx + ddy * ddy + 0.01;
					}
					const f = (k * k) / d2;
					fx[i]! += ddx * f;
					fy[i]! += ddy * f;
					fx[j]! -= ddx * f;
					fy[j]! -= ddy * f;
				}
			}
			for (const [a, b] of links) {
				const ddx = x[a]! - x[b]!;
				const ddy = y[a]! - y[b]!;
				const d = Math.sqrt(ddx * ddx + ddy * ddy) || 0.01;
				const f = d / k;
				fx[a]! -= ddx * f;
				fy[a]! -= ddy * f;
				fx[b]! += ddx * f;
				fy[b]! += ddy * f;
			}
			// Velocity Verlet-lite: forces become velocity with damping, capped
			// by the current heat so a settled graph barely moves.
			const cap = 2 + 26 * heat;
			let maxSpeed = 0;
			for (let i = 0; i < n; i++) {
				const pin = pinned.get(i);
				if (pin) {
					x[i] = pin.x;
					y[i] = pin.y;
					vx[i] = 0;
					vy[i] = 0;
					continue;
				}
				fx[i]! -= x[i]! * 0.04 * k * 0.14;
				fy[i]! -= y[i]! * 0.04 * k * 0.14;
				vx[i] = (vx[i]! + fx[i]! * 0.012) * 0.82;
				vy[i] = (vy[i]! + fy[i]! * 0.012) * 0.82;
				const sp = Math.sqrt(vx[i]! * vx[i]! + vy[i]! * vy[i]!);
				if (sp > cap) {
					vx[i] = (vx[i]! / sp) * cap;
					vy[i] = (vy[i]! / sp) * cap;
				}
				x[i]! += vx[i]!;
				y[i]! += vy[i]!;
				maxSpeed = Math.max(maxSpeed, Math.min(sp, cap));
			}
			heat = Math.max(0.06, heat * 0.985);
			return maxSpeed;
		},
		pin(id, point) {
			const i = index.get(id);
			if (i === undefined) return;
			if (point) pinned.set(i, point);
			else pinned.delete(i);
		},
		reheat(strength = 0.7) {
			heat = Math.max(heat, strength);
		},
	};
}
