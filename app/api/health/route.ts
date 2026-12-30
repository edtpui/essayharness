import { json } from "@/server/http";

export const dynamic = "force-dynamic";

/** Says which launch this server belongs to. The desktop shell passes a random
 *  token to the server it starts, and checks it here before showing the
 *  window, so it never shows a different server that holds the same port. */
export function GET(): Response {
	return json({ app: "essayharness", instance: process.env.SE_INSTANCE_TOKEN || null });
}
