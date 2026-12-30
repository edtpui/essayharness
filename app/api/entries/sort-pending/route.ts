import { queueUnsorted } from "@/server/bank";
import { handler, json } from "@/server/http";

/** Queues every note that is not in the bank yet, for example after a key was added. */
export const POST = handler(async () => json({ count: await queueUnsorted() }, 202));
