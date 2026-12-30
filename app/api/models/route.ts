import { z } from "zod";
import { isProviderId } from "@/lib/providers";
import { HttpError } from "@/server/errors";
import { handler, json, readBody } from "@/server/http";
import { listModels } from "@/server/llm";

export const dynamic = "force-dynamic";

export const GET = handler(async (req: Request) => {
	const parsed = z.string().refine(isProviderId).safeParse(new URL(req.url).searchParams.get("provider"));
	if (!parsed.success) throw new HttpError(400, "Unknown provider");
	return json({ models: await listModels(parsed.data) });
});

function isHttpUrl(value: string): boolean {
	try {
		return /^https?:$/.test(new URL(value).protocol);
	} catch {
		return false;
	}
}

const ListInput = z.object({
	provider: z.string().refine(isProviderId, "Unknown provider"),
	baseURL: z
		.string()
		.trim()
		.max(500)
		.refine(isHttpUrl, "The address must start with http:// or https://")
		.optional(),
});

/** Lists a custom endpoint's models at an address that has not been saved yet. */
export const POST = handler(async (req: Request) => {
	const { provider, baseURL } = await readBody(req, ListInput);
	if (baseURL !== undefined && provider !== "custom") throw new HttpError(400, "Only the custom endpoint has an address to set.");
	return json({ models: await listModels(provider, baseURL) });
});
