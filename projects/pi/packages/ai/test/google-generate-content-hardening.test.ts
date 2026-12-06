import type { FinishReason } from "@google/genai";
import { describe, expect, it, vi } from "vitest";
import { stream as streamGoogleGenerativeAI } from "../src/api/google-generative-ai.ts";
import { convertMessages, mapStopReason } from "../src/api/google-shared.ts";
import { stream as streamGoogleVertex } from "../src/api/google-vertex.ts";
import type { FetchFunction, Model, ProviderResponse, StreamOptions } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const VALID_SIG = "QUFBQUFBQUFBQUFBQUFBQQ==";

const context = normalizeContext({
	messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
});

function createModel<TApi extends "google-generative-ai" | "google-vertex">(
	api: TApi,
	baseUrl = "https://upstream.test/v1beta",
): Model<TApi> {
	return {
		id: "gemini-4-neon",
		name: "gemini-4-neon",
		api,
		provider: api === "google-generative-ai" ? "google" : "google-vertex",
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 65536,
	};
}

function sseResponse(chunks: unknown[], headers: Record<string, string> = {}): Response {
	const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}`).join("\n\n")}\n\n`;
	return new Response(body, {
		status: 200,
		headers: {
			"content-type": "text/event-stream",
			"x-request-id": "req-google-ok",
			...headers,
		},
	});
}

describe("Google generateContent hardening", () => {
	const adapters = [
		{
			name: "google-generative-ai" as const,
			run: (model: Model<"google-generative-ai">, options: StreamOptions) =>
				streamGoogleGenerativeAI(model, context, options),
		},
		{
			name: "google-vertex" as const,
			run: (model: Model<"google-vertex">, options: StreamOptions) => streamGoogleVertex(model, context, options),
		},
	];

	it.each(adapters)(
		"preserves signature-only thought parts (without text key) and replays them on $name",
		async ({ name, run }) => {
			const model = createModel(name);
			const fetch = vi.fn<FetchFunction>(async () =>
				sseResponse([
					{ candidates: [{ content: { role: "model", parts: [{ text: "step", thought: true }] } }] },
					{ candidates: [{ content: { role: "model", parts: [{ text: "Hello!" }] } }] },
					{
						candidates: [
							{
								content: { role: "model", parts: [{ thought: true, thoughtSignature: VALID_SIG }] },
								finishReason: "STOP",
							},
						],
						usageMetadata: {
							promptTokenCount: 10,
							candidatesTokenCount: 2,
							thoughtsTokenCount: 4,
							totalTokenCount: 16,
						},
					},
				]),
			);

			const message = await run(model as never, { apiKey: "test-key", fetch }).result();

			expect(message.stopReason).toBe("stop");
			expect(message.content).toEqual([
				{ type: "thinking", thinking: "step", thinkingSignature: undefined },
				{ type: "text", text: "Hello!" },
				{ type: "thinking", thinking: "", thinkingSignature: VALID_SIG },
			]);

			const replayed = convertMessages(
				model,
				normalizeContext({
					messages: [
						{ role: "user", content: "hi", timestamp: 1 },
						message,
						{ role: "user", content: "next", timestamp: 2 },
					],
				}),
			);
			const modelParts = replayed.find((c) => c.role === "model")?.parts ?? [];
			expect(modelParts.some((p) => p.thought === true && p.thoughtSignature === VALID_SIG)).toBe(true);
		},
	);

	it.each(adapters)(
		"preserves signature-only non-thought parts (without text key) on active text block for $name",
		async ({ name, run }) => {
			const model = createModel(name);
			const fetch = vi.fn<FetchFunction>(async () =>
				sseResponse([
					{ candidates: [{ content: { role: "model", parts: [{ text: "Hello!" }] } }] },
					{
						candidates: [
							{
								content: { role: "model", parts: [{ thoughtSignature: VALID_SIG }] },
								finishReason: "STOP",
							},
						],
					},
				]),
			);

			const message = await run(model as never, { apiKey: "test-key", fetch }).result();

			expect(message.stopReason).toBe("stop");
			expect(message.content).toEqual([{ type: "text", text: "Hello!", textSignature: VALID_SIG }]);
		},
	);

	it.each(adapters)(
		"reports successful HTTP responses to onResponse before consuming the stream on $name",
		async ({ name, run }) => {
			const model = createModel(name);
			const order: string[] = [];
			const responses: ProviderResponse[] = [];
			const fetch = vi.fn<FetchFunction>(async () =>
				sseResponse([
					{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] },
				]),
			);

			const message = await run(model as never, {
				apiKey: "test-key",
				fetch,
				onResponse: (resp) => {
					order.push("onResponse");
					responses.push(resp);
				},
				onProviderStreamEvent: () => {
					order.push("chunk");
				},
			}).result();

			expect(message.stopReason).toBe("stop");
			expect(responses).toHaveLength(1);
			expect(responses[0]?.status).toBe(200);
			expect(responses[0]?.headers["x-request-id"]).toBe("req-google-ok");
			expect(order[0]).toBe("onResponse");
		},
	);

	it.each(adapters)("forwards timeoutMs to @google/genai httpOptions.timeout on $name", async ({ name, run }) => {
		const model = createModel(name);
		let seenHeaders: Headers | undefined;
		const fetch = vi.fn<FetchFunction>(async (_input, init) => {
			seenHeaders = new Headers(init?.headers);
			return sseResponse([
				{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] },
			]);
		});

		const message = await run(model as never, { apiKey: "test-key", fetch, timeoutMs: 12000 }).result();

		expect(message.stopReason).toBe("stop");
		expect(seenHeaders?.get("x-server-timeout")).toBe("12");
	});

	it.each(adapters)(
		"degrades unknown finishReason strings to error while preserving rawStopReason on $name",
		async ({ name, run }) => {
			const model = createModel(name);
			const fetch = vi.fn<FetchFunction>(async () =>
				sseResponse([
					{
						candidates: [
							{ content: { role: "model", parts: [{ text: "partial" }] }, finishReason: "FUTURE_REASON" },
						],
					},
				]),
			);

			const message = await run(model as never, { apiKey: "test-key", fetch }).result();

			expect(mapStopReason("FUTURE_REASON" as FinishReason)).toBe("error");
			expect(message.stopReason).toBe("error");
			expect(message.rawStopReason).toBe("FUTURE_REASON");
			expect(message.errorMessage).toBe("Provider stopped with: FUTURE_REASON");
		},
	);

	it.each(adapters)(
		"clamps usage.input to 0 when cachedContentTokenCount exceeds promptTokenCount on $name",
		async ({ name, run }) => {
			const model = createModel(name);
			const fetch = vi.fn<FetchFunction>(async () =>
				sseResponse([
					{
						candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
						usageMetadata: {
							promptTokenCount: 10,
							cachedContentTokenCount: 25,
							candidatesTokenCount: 5,
							totalTokenCount: 15,
						},
					},
				]),
			);

			const message = await run(model as never, { apiKey: "test-key", fetch }).result();

			expect(message.stopReason).toBe("stop");
			expect(message.usage.input).toBe(0);
			expect(message.usage.cacheRead).toBe(25);
			expect(message.usage.cost.input).toBeGreaterThanOrEqual(0);
		},
	);

	it("appends v1beta when google-generative-ai baseUrl omits an API version segment", async () => {
		const seenUrls: string[] = [];
		const fetch = vi.fn<FetchFunction>(async (input) => {
			seenUrls.push(String(input));
			return sseResponse([
				{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] },
			]);
		});

		await streamGoogleGenerativeAI(createModel("google-generative-ai", "https://proxy.test"), context, {
			apiKey: "test-key",
			fetch,
		}).result();
		await streamGoogleGenerativeAI(createModel("google-generative-ai", "https://proxy.test/v1beta"), context, {
			apiKey: "test-key",
			fetch,
		}).result();

		expect(seenUrls[0]).toBe("https://proxy.test/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse");
		expect(seenUrls[1]).toBe("https://proxy.test/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse");
	});
});
