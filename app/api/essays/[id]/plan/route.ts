import { z } from "zod";
import { planEssay } from "@/server/essays";
import { handler, idFrom, json, type IdContext } from "@/server/http";

const PlanInput = z.object({ partId: z.string().optional() });

export const POST = handler(async (req: Request, ctx: IdContext) => {
	const id = await idFrom(ctx);
	// The body is optional: no body plans the first question.
	const body: unknown = await req.json().catch(() => null);
	const { partId } = PlanInput.parse(body ?? {});
	return json({ essay: await planEssay(id, partId) });
});
