import { EssayBriefInputSchema } from "@/lib/types";
import { measure } from "@/lib/text";
import { essays } from "@/server/db";
import { createEssay } from "@/server/essays";
import { handler, json, readBody } from "@/server/http";

export const dynamic = "force-dynamic";

export const GET = handler(async () => {
	const { items, unreadable } = await essays.listAll();
	const list = items
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
		.map((e) => {
			const allVersions = e.parts.flatMap((p) => p.versions.map((v) => ({ v, limit: p.limit })));
			const latest = allVersions.sort((a, b) => a.v.createdAt.localeCompare(b.v.createdAt)).at(-1);
			return {
				id: e.id,
				title: e.title,
				scholarship: e.scholarship,
				limit: e.limit,
				questions: e.parts.length,
				createdAt: e.createdAt,
				updatedAt: e.updatedAt,
				planned: e.parts.some((p) => p.plan !== null),
				openQuestions: e.parts.reduce((n, p) => n + p.questions.filter((q) => q.status === "open").length, 0),
				versions: allVersions.length,
				latestLength: latest ? measure(latest.v.text, latest.limit) : null,
			};
		});
	return json({ essays: list, unreadable });
});

export const POST = handler(async (req: Request) => {
	const input = await readBody(req, EssayBriefInputSchema);
	return json({ essay: await createEssay(input) }, 201);
});
