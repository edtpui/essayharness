import { queueSort } from "@/server/bank";
import { handler, idFrom, json, type IdContext } from "@/server/http";
import { entryView } from "@/server/uploads";

/** Queues the note and answers at once: a request held open per note would use
 *  up the browser's connections. GET /api/entries reports the progress. */
export const POST = handler(async (_req: Request, ctx: IdContext) => json({ entry: entryView(await queueSort(await idFrom(ctx))) }, 202));
