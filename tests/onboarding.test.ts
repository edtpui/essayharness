import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { placeCard, TOUR_STOPS } from "@/lib/tour";
import { recordTour, shouldOfferTour } from "@/server/onboarding";
import { hasRecords, newId } from "@/server/store";
import { POST } from "@/app/api/onboarding/route";
import { GET as getSettings } from "@/app/api/settings/route";
import { useTempDataDir } from "./helpers/temp-data";

let data = await useTempDataDir();
beforeEach(async () => {
	await data.cleanup();
	data = await useTempDataDir();
});
after(() => data.cleanup());

const post = (body: unknown) => POST(new Request("http://localhost/api/onboarding", { method: "POST", body: JSON.stringify(body) }), {});
const offered = async () => ((await (await getSettings(new Request("http://localhost/api/settings"), {})).json()) as { offerTour: boolean }).offerTour;

test("a first-time user is offered the tour until they finish or skip it", async () => {
	assert.equal(await offered(), true);
	assert.equal(await offered(), true, "looking does not use it up");
	assert.equal((await post({ outcome: "skipped" })).status, 200);
	assert.equal(await offered(), false);
});

test("the outcome is checked and nothing is stored when it is wrong", async () => {
	assert.equal((await post({ outcome: "later" })).status, 400);
	assert.equal(await offered(), true);
});

test("someone who already has notes, experiences or essays is not interrupted", async () => {
	for (const name of ["entries", "experiences", "essays"] as const) {
		await fs.mkdir(path.join(data.dir, name), { recursive: true });
		await fs.writeFile(path.join(data.dir, name, "notes.txt"), "not a record");
		assert.equal(await hasRecords(name), false);
		const file = path.join(data.dir, name, `${newId("ent")}.json`);
		await fs.writeFile(file, "{}");
		assert.equal(await shouldOfferTour(), false, name);
		await fs.rm(file);
	}
	assert.equal(await shouldOfferTour(), true);
});

test("a damaged onboarding file does not break the settings view", async (t) => {
	t.mock.method(console, "error", () => undefined);
	await fs.writeFile(path.join(data.dir, "onboarding.json"), "{ not json");
	assert.equal(await offered(), false);
});

test("finishing twice keeps working", async () => {
	await recordTour("skipped");
	await recordTour("finished");
	assert.equal(await shouldOfferTour(), false);
});

test("the card always stays inside the window and never covers a target it can sit beside", () => {
	const card = { width: 384, height: 220 };
	for (const view of [{ width: 1200, height: 800 }, { width: 375, height: 667 }]) {
		const c = { ...card, width: Math.min(card.width, view.width - 32) };
		for (const top of [-300, 0, 80, 300, 600, 900])
			for (const height of [40, 200, 900])
				for (const [left, width] of [[16, view.width - 32], [view.width - 120, 100], [0, 200]] as const) {
					const p = placeCard({ top, left, width, height }, c, view);
					assert.ok(p.top >= 16 && p.top + c.height <= view.height - 16, `top ${JSON.stringify({ view, top, height, p })}`);
					assert.ok(p.left >= 16 && p.left + c.width <= view.width - 16, `left ${JSON.stringify({ view, left, width, p })}`);
				}
	}
	const view = { width: 1200, height: 800 };
	assert.equal(placeCard({ top: 80, left: 64, width: 1000, height: 200 }, card, view).top, 294, "below");
	assert.equal(placeCard({ top: 500, left: 64, width: 1000, height: 200 }, card, view).top, 266, "above");
	assert.equal(placeCard({ top: 60, left: 64, width: 400, height: 700 }, card, view).left, 478, "right");
	assert.deepEqual(placeCard(null, card, view), { top: 290, left: 408 }, "centred");
});

test("every stop has a matching marker in the page it names", async () => {
	const pages: Record<string, string> = { "/": "capture", "/bank": "bank", "/essays": "essays", "/settings": "settings" };
	for (const stop of TOUR_STOPS) {
		const source = await fs.readFile(path.join(import.meta.dirname, "..", "components", "pages", `${pages[stop.path]}-page.tsx`), "utf8");
		assert.match(source, new RegExp(`\\b(data-)?tour="${stop.target}"`), stop.id);
	}
});
