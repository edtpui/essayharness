import { handler, idFrom, json, type IdContext } from "@/server/http";
import { entryView, queueReview } from "@/server/uploads";

/** Queues the review and answers at once, like sorting. */
export const POST = handler(async (_req: Request, ctx: IdContext) => json({ entry: entryView(await queueReview(await idFrom(ctx))) }, 202));
