import { z } from "zod";
import { ENTRY_SOURCES } from "@/lib/types";
import { createEntry, queueSort } from "@/server/bank";
import { entries } from "@/server/db";
import { handler, json, readBody } from "@/server/http";
import { entryView } from "@/server/uploads";

export const dynamic = "force-dynamic";

export const GET = handler(async (req: Request) => {
	const params = new URL(req.url).searchParams;
	const essayId = params.get("essayId");
	const { items, unreadable } = await entries.listAll();
	const list = items
		.filter((e) => !essayId || e.essayId === essayId)
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
		.map(entryView);
	return json({ entries: list, unreadable });
});

const NewEntry = z.object({
	text: z.string(),
	source: z.enum(ENTRY_SOURCES),
	title: z.string().max(300).optional(),
	prompt: z.string().max(4000).optional(),
	essayId: z.string().nullable().optional(),
	questionId: z.string().nullable().optional(),
	interviewQuestionId: z.string().nullable().optional(),
	writingSample: z.boolean().optional(),
	/** Queue it for sorting into the bank right away (default). The note is saved first either way. */
	extract: z.boolean().default(true),
});

export const POST = handler(async (req: Request) => {
	const input = await readBody(req, NewEntry);
	const entry = await createEntry(input);
	if (input.extract) await queueSort(entry.id);
	return json({ entry: entryView(entry) }, 201);
});
