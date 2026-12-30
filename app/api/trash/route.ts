import { handler, json } from "@/server/http";
import { listTrash } from "@/server/trash";

export const dynamic = "force-dynamic";

/** Deleted notes, experiences and essays that can still be restored. */
export const GET = handler(async () => json({ items: await listTrash() }));
