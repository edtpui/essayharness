import { entries } from "@/server/db";
import { handler, idFrom, json, type IdContext } from "@/server/http";
import { stopJobs } from "@/server/jobs";
import { entryView } from "@/server/uploads";

/** Stops sorting or reviewing a note, whether it is waiting or running. */
export const POST = handler(async (_req: Request, ctx: IdContext) => {
	const id = await idFrom(ctx);
	const stopped = await stopJobs(id);
	return json({ stopped, entry: entryView(await entries.require(id, "Note")) });
});
