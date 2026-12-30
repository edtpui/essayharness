import type { ModelRef, Provider } from "@/lib/types";
import { getSettings } from "../db";
import { anthropicModels, anthropicObject, anthropicReady, anthropicStream } from "./anthropic";
import { openaiModels, openaiObject, openaiReady, openaiStream } from "./openai";
import type { LlmRequest, ObjectResult, StructuredSpec, TextResult } from "./shared";

export type { Effort, LlmRequest } from "./shared";

export async function resolveModel(purpose: "main" | "extraction"): Promise<ModelRef> {
	const settings = await getSettings();
	return purpose === "extraction" && settings.extractionModel ? settings.extractionModel : settings.mainModel;
}

/** Throws the configuration error (no key, no address) a call to this model would hit. */
export function assertModelReady(ref: ModelRef): Promise<void> {
	return ref.provider === "anthropic" ? anthropicReady() : openaiReady(ref.provider);
}

export function streamText(ref: ModelRef, req: LlmRequest, onDelta: (text: string) => void): Promise<TextResult> {
	return ref.provider === "anthropic" ? anthropicStream(ref.model, req, onDelta) : openaiStream(ref.provider, ref.model, req, onDelta);
}

export function generateObject<T>(ref: ModelRef, req: LlmRequest, spec: StructuredSpec<T>): Promise<ObjectResult<T>> {
	return ref.provider === "anthropic" ? anthropicObject(ref.model, req, spec) : openaiObject(ref.provider, ref.model, req, spec);
}

/** `baseURL` lists a custom endpoint that has not been saved yet. */
export function listModels(provider: Provider, baseURL?: string): Promise<string[]> {
	return provider === "anthropic" ? anthropicModels() : openaiModels(provider, baseURL);
}
