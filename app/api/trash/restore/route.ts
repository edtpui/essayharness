import { z } from "zod";
import { handler, json, readBody } from "@/server/http";
import { COLLECTIONS } from "@/server/store";
import { restoreFromTrash } from "@/server/trash";

const Restore = z.object({ collection: z.enum(COLLECTIONS), id: z.string() });

/** Undoes a deletion. */
export const POST = handler(async (req: Request) => {
	const { collection, id } = await readBody(req, Restore);
	return json({ collection, record: await restoreFromTrash(collection, id) });
});
