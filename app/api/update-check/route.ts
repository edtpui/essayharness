import { NextResponse } from "next/server";
import { checkForUpdates } from "@/server/updates";

export const dynamic = "force-dynamic";

/** The newest release versus the running version. `?force=1` skips the
 * server's six-hour cache (the Settings check button). */
export async function GET(req: Request) {
	const force = new URL(req.url).searchParams.get("force") === "1";
	return NextResponse.json({ update: await checkForUpdates(force) });
}
