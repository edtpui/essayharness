import { BackupSchema } from "@/lib/types";
import { createBackup, restoreBackup } from "@/server/backup";
import { handler, json, readBody } from "@/server/http";

export const dynamic = "force-dynamic";

/** Downloads everything except API keys as one JSON file. */
export const GET = handler(async () => {
	const backup = await createBackup();
	return new Response(JSON.stringify(backup, null, 2), {
		headers: {
			"Content-Type": "application/json",
			"Content-Disposition": `attachment; filename="essayharness-backup-${backup.exportedAt.slice(0, 10)}.json"`,
			"Cache-Control": "no-store",
		},
	});
});

/** Body: a file from GET. Adds what is missing here and changes nothing else. */
export const POST = handler(async (req: Request) => json({ result: await restoreBackup(await readBody(req, BackupSchema)) }));
