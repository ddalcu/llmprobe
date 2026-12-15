import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";

import { ADAPTERS, primarySurface } from "../conformance/index";
import type { SurfaceAdapter } from "../core/adapter";
import { EngineClient, type RunConfig } from "../core/client";
import { createContext } from "../core/context";
import { normalizeRoot, probeEndpoint } from "../core/probe";
import { SURFACES } from "../core/registry";
import {
  type MockDefects,
  type MockEngine,
  startMockEngine,
} from "../fixtures/mock-engine";
import { DETERMINISM_PROMPTS, runFidelity, runKldFingerprint } from "./index";
import { KLD_8CAT_PROMPTS } from "./kld-prompts";

/**
 * End-to-end: drive the real fidelity probe against the mock, one planted
 * defect at a time, and demand the card react. The pure scorer is covered in
 * score.test.ts; this proves the wiring — request shape, logprob parsing,
 * greedy self-consistency — actually detects what it claims to.
 */

let engine: MockEngine | null = null;

afterEach(() => {
  engine?.stop();
  engine = null;
});

async function fidelityOverMock(defects: MockDefects = {}) {
  engine = await startMockEngine(defects);
  const root = normalizeRoot(engine.url);

  const adapters = new Map<string, SurfaceAdapter>(
    ADAPTERS.map((a) => [a.id, a]),
  );
  const present = new Set<string>();
  let baseUrl = `${root}/v1`;

  for (const surface of SURFACES) {
    const probe = await probeEndpoint({
      root,
      method: surface.method,
      path: surface.path,
      headers: {},
      timeoutMs: 5000,
    });
    if (probe.present) {
      present.add(surface.id);
      baseUrl = probe.effectiveBaseUrl ?? baseUrl;
    }
  }

  const config: RunConfig = {
    baseUrl,
    apiKey: "",
    model: "mock-model-12b",
    timeoutMs: 15_000,
    depth: "default",
    reasoningHeadroom: 0,
  };

  const ctx = createContext({
    config,
    client: new EngineClient(config),
    adapters,
    present,
    evalSurface: primarySurface(present),
  });

  return runFidelity(ctx, false);
}

test("a sound engine measures all four slices and stays deterministic", async () => {
  const fid = await fidelityOverMock();
  expect(fid).not.toBeNull();
  expect(fid!.slices).toHaveLength(4);

  const by = Object.fromEntries(fid!.slices.map((s) => [s.id, s]));
  expect(by.confidence!.measured).toBe(true);
  expect(by.consistency!.measured).toBe(true);
  expect(by.determinism!.measured).toBe(true);

  // The mock puts near-all mass on the answer token (p≈0.95), so Confidence
  // clears the floor, and it is deterministic, so greedy runs never split.
  expect(by.confidence!.score).toBeGreaterThan(0.9);
  expect(by.determinism!.score).toBe(1);
  expect(fid!.firstDivergence).toBeNull();
  expect(fid!.unmeasured).toEqual([]);
  expect(fid!.pct).toBeGreaterThan(0);
});

test("no logprobs drops Confidence + Consistency out, never scores them zero", async () => {
  const fid = await fidelityOverMock({ silentlyIgnoreLogprobs: true });
  const by = Object.fromEntries(fid!.slices.map((s) => [s.id, s]));

  expect(by.confidence!.measured).toBe(false);
  expect(by.consistency!.measured).toBe(false);
  expect(fid!.unmeasured).toContain("Confidence");
  expect(fid!.unmeasured).toContain("Logprob consistency");

  // Determinism still measured, so a still-deterministic engine keeps a real
  // score rather than being punished to zero for the missing slices.
  expect(by.determinism!.measured).toBe(true);
  expect(by.determinism!.score).toBe(1);
});

test("a non-deterministic kernel is caught, with where it diverged", async () => {
  const fid = await fidelityOverMock({ nondeterministicGreedy: true });
  const determinism = fid!.slices.find((s) => s.id === "determinism")!;

  expect(determinism.score).toBeLessThan(1);
  expect(fid!.firstDivergence).not.toBeNull();
  expect(fid!.firstDivergence!.charIndex).toBeGreaterThanOrEqual(0);
});

test("a flattened distribution costs Confidence", async () => {
  const fid = await fidelityOverMock({ flatLogprobs: true });
  const confidence = fid!.slices.find((s) => s.id === "confidence")!;

  // p≈0.25 against the 0.9 floor ⇒ a materially degraded Confidence slice.
  expect(confidence.measured).toBe(true);
  expect(confidence.score).toBeLessThan(0.5);
});

test("default fidelity fingerprint stays on the 3 determinism prompts (8cat is opt-in)", async () => {
  const fid = await fidelityOverMock();
  expect(fid!.fingerprint).not.toBeNull();
  expect(fid!.fingerprint!.prompts.map((p) => p.id)).toEqual(
    DETERMINISM_PROMPTS.map((p) => p.id),
  );
  expect(fid!.fingerprint!.suite).toBeUndefined();
});

test("8cat KLD suite runs raw via /completions, nothink with reasoning_effort none, and think with reasoning", async () => {
  const chatRequests: Array<Record<string, unknown>> = [];
  const completionRequests: Array<Record<string, unknown>> = [];
  let active = 0;
  let peak = 0;

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 10));
    active -= 1;

    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/completions") {
      completionRequests.push(body);
      res.end(
        JSON.stringify({
          id: "cmpl-1",
          object: "text_completion",
          choices: [
            {
              text: " San Lorenzo",
              finish_reason: "length",
              logprobs: {
                tokens: [" San", " Lorenzo"],
                token_logprobs: [-0.2, -0.05],
                top_logprobs: [
                  { " San": -0.2, " Tres": -1.7 },
                  { " Lorenzo": -0.05, " Laguna": -3.1 },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 2 },
        }),
      );
      return;
    }

    if (req.url === "/v1/chat/completions") {
      chatRequests.push(body);
      // Simulate an engine that strips thinking from logprobs when capped
      // tightly on the first attempt for a thinking prompt.
      const isMathIntegral = JSON.stringify(body.messages).includes(
        "definite integral",
      );
      const maxTok = Number(body.max_completion_tokens ?? 0);
      if (isMathIntegral && maxTok <= 16) {
        res.end(
          JSON.stringify({
            id: "chat-think-empty",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "",
                  reasoning_content: "Let us integrate by parts...",
                },
                finish_reason: "length",
                logprobs: { content: [] },
              },
            ],
            usage: {
              prompt_tokens: 20,
              completion_tokens: 16,
              completion_tokens_details: { reasoning_tokens: 16 },
            },
          }),
        );
        return;
      }

      res.end(
        JSON.stringify({
          id: "chat-1",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
              logprobs: {
                content: [
                  {
                    token: "ok",
                    logprob: -0.05,
                    top_logprobs: [
                      { token: "ok", logprob: -0.05 },
                      { token: "no", logprob: -3.0 },
                    ],
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 1 },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const config: RunConfig = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "",
      model: "mock-model",
      timeoutMs: 15_000,
      depth: "default",
      reasoningEffort: "medium",
      reasoningHeadroom: 1024,
      thinkingOff: "vendor",
    };
    const adapters = new Map<string, SurfaceAdapter>(
      ADAPTERS.map((a) => [a.id, a]),
    );
    const ctx = createContext({
      config,
      client: new EngineClient(config),
      adapters,
      present: new Set(["chat", "completions"]),
      evalSurface: "chat",
    });

    const fp = await runKldFingerprint(ctx, {
      kldSuite: "8cat",
      kldTokens: 16,
      concurrency: 4,
    });

    expect(fp).not.toBeNull();
    expect(fp!.suite).toBe("8cat");
    expect(fp!.maxTokens).toBe(16);
    expect(fp!.prompts.map((p) => p.id)).toEqual(
      KLD_8CAT_PROMPTS.map((p) => p.id),
    );
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);

    // The 2 raw wikitext prompts hit /v1/completions directly.
    expect(completionRequests).toHaveLength(2);
    for (const p of fp!.prompts.filter((x) => x.category === "wikitext")) {
      expect(p.surface).toBe("completions");
      expect(p.mode).toBe("raw");
    }

    // The 8 nothink prompts requested reasoning_effort: "none" + vendor toggle.
    const nothinkCalls = chatRequests.filter(
      (b) => b.reasoning_effort === "none",
    );
    expect(nothinkCalls).toHaveLength(8);
    expect(
      nothinkCalls.every(
        (b) =>
          (b.chat_template_kwargs as { enable_thinking?: boolean })
            ?.enable_thinking === false,
      ),
    ).toBe(true);

    // The 6 think prompts kept reasoning_effort: "medium"; math-compute-integral
    // retried once with +1024 headroom after returning empty logprobs mid-thought.
    const thinkCalls = chatRequests.filter(
      (b) => b.reasoning_effort === "medium",
    );
    expect(thinkCalls).toHaveLength(7);
    expect(
      thinkCalls.some((b) => Number(b.max_completion_tokens) === 1040),
    ).toBe(true);
  } finally {
    server.close();
  }
});

test("8cat raw prompts fall back to chat continuation when /completions is absent", async () => {
  engine = await startMockEngine({ surfaces: ["models", "chat"] });
  const root = normalizeRoot(engine.url);
  const config: RunConfig = {
    baseUrl: `${root}/v1`,
    apiKey: "",
    model: "mock-model-12b",
    timeoutMs: 15_000,
    depth: "default",
    reasoningHeadroom: 0,
  };
  const adapters = new Map<string, SurfaceAdapter>(
    ADAPTERS.map((a) => [a.id, a]),
  );
  const ctx = createContext({
    config,
    client: new EngineClient(config),
    adapters,
    present: new Set(["models", "chat"]),
    evalSurface: "chat",
  });

  const fp = await runKldFingerprint(ctx, { kldSuite: "8cat", kldTokens: 16 });
  expect(fp).not.toBeNull();
  expect(fp!.prompts).toHaveLength(16);
  for (const p of fp!.prompts.filter((x) => x.category === "wikitext")) {
    expect(p.surface).toBe("chat");
    expect(p.mode).toBe("raw");
  }
});
