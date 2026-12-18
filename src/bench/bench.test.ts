import { afterEach, describe, expect, test } from "vitest";

import { ADAPTERS, primarySurface } from "../conformance/index";
import type { SurfaceAdapter } from "../core/adapter";
import { EngineClient, type RunConfig } from "../core/client";
import { createContext } from "../core/context";
import type { BenchStat } from "../core/outcome";
import { normalizeRoot } from "../core/probe";
import { type MockEngine, startMockEngine } from "../fixtures/mock-engine";
import {
  CODE_INSTRUCTION,
  COUNT_INSTRUCTION,
  PREFIX_CACHE_SEED,
  parseRungs,
  runBenchmark,
} from "./index";

/**
 * Wiring test: streamTimed → parseStream → frameText → stats, end to end.
 *
 * The mock answers instantly, so real speeds aren't meaningful here — the
 * numbers are validated by stats.test.ts and by the live runs. What this pins is
 * that the benchmark plumbing produces *coherent* shapes and never throws, and
 * that (with no real speculation behind the mock) it doesn't hallucinate an
 * "effective" MTP verdict.
 */

let engine: MockEngine | null = null;

afterEach(() => {
  engine?.stop();
  engine = null;
});

function coherent(stat: BenchStat | null): void {
  if (stat === null) return; // sub-ms timing can legitimately yield no sample
  expect(stat.min).toBeLessThanOrEqual(stat.median);
  expect(stat.median).toBeLessThanOrEqual(stat.max);
  expect(stat.samples.length).toBeGreaterThan(0);
  for (const s of stat.samples) expect(s).toBeGreaterThanOrEqual(0);
}

describe("runBenchmark against the mock", () => {
  test("the run-wide reasoning effort rides on every bench request", async () => {
    engine = await startMockEngine();
    const root = normalizeRoot(engine.url);

    const config: RunConfig = {
      baseUrl: `${root}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "quick",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
      reasoningEffort: "low",
    };
    const client = new EngineClient(config);
    const ctx = createContext({
      config,
      client,
      adapters: new Map<string, SurfaceAdapter>(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });

    await runBenchmark(ctx, false);

    expect(engine.chatBodies.length).toBeGreaterThan(0);
    for (const body of engine.chatBodies) {
      expect(body.reasoning_effort).toBe("low");
    }
  }, 60_000);

  test("a rejected effort resolved at startup is named in the report", async () => {
    engine = await startMockEngine();
    const root = normalizeRoot(engine.url);

    const config: RunConfig = {
      baseUrl: `${root}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "quick",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
      reasoningEffortRejected: true,
    };
    const client = new EngineClient(config);
    const ctx = createContext({
      config,
      client,
      adapters: new Map<string, SurfaceAdapter>(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });

    const report = await runBenchmark(ctx, false);
    for (const body of engine.chatBodies) {
      expect(body.reasoning_effort).toBeUndefined();
    }
    expect(report!.reasoningNote).toMatch(/rejected/);
  }, 60_000);

  test("produces a coherent, non-throwing report", async () => {
    engine = await startMockEngine();
    const root = normalizeRoot(engine.url);

    const adapters = new Map<string, SurfaceAdapter>(
      ADAPTERS.map((a) => [a.id, a]),
    );
    const config: RunConfig = {
      baseUrl: `${root}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "default",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
    };
    const client = new EngineClient(config);
    const ctx = createContext({
      config,
      client,
      adapters,
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });

    const report = await runBenchmark(ctx, false);
    expect(report).not.toBeNull();

    coherent(report!.decodeTokPerSec);
    coherent(report!.ttftMs);
    coherent(report!.prefillTokPerSec);

    // The "same machine only" caveat is checkable: the report records where
    // it ran.
    expect(report!.machine.platform.length).toBeGreaterThan(0);
    expect(report!.machine.arch.length).toBeGreaterThan(0);
    expect(report!.machine.memGB).toBeGreaterThan(0);

    if (report!.speculative) {
      expect(["effective", "marginal", "none"]).toContain(
        report!.speculative.verdict,
      );
      // The mock has no real speculative path, so predictable and novel run at
      // the same speed — it must not be reported as effective.
      expect(report!.speculative.verdict).not.toBe("effective");
    }

    // Server features are cheap yes/no checks, and the mock answers instantly
    // from no cache at all — neither may invent a capability it hasn't seen.
    expect(report!.prefixCache).not.toBeNull();
    expect(report!.prefixCache!.verdict).not.toBe("active");
    expect(report!.batching).not.toBeNull();
    expect(report!.batching!.streams).toBe(4);
    expect(report!.batchingSweep!.map((r) => r.streams)).toEqual([2, 4, 6, 8]);
    for (const r of report!.batchingSweep!) {
      expect(r.perStream!.length).toBeLessThanOrEqual(r.streams);
      expect(r.decodeSumTokPerSec).toBeCloseTo(
        r.perStream!.reduce((a, b) => a + b, 0),
        0,
      );
      expect(r.perStream).toEqual([...r.perStream!].sort((a, b) => a - b));
    }
    expect(["batched", "partial", "serialized", "unknown"]).toContain(
      report!.batching!.verdict,
    );

    // The drift check bookends the run: it compares the opening decode figure
    // against one taken after every other probe has loaded the box.
    expect(report!.loadDrift).not.toBeNull();
    expect(report!.loadDrift!.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(["steady", "degraded", "improved", "unknown"]).toContain(
      report!.loadDrift!.verdict,
    );
    if (report!.loadDrift!.driftPct !== null) {
      expect(report!.loadDrift!.firstTokPerSec).not.toBeNull();
      expect(report!.loadDrift!.lastTokPerSec).not.toBeNull();
    }

    // Context ladder: one point per rung at the default depth, each coherent.
    expect(report!.contextScaling).not.toBeNull();
    expect(report!.contextScaling!.map((p) => p.targetTokens)).toEqual([
      512, 4096, 8192, 16384,
    ]);
    for (const point of report!.contextScaling!) {
      expect(point.runs).toBe(1);
      expect(point.note).toBeNull();
      if (point.decodeTokPerSec !== null) {
        expect(point.decodeTokPerSec).toBeGreaterThan(0);
      }
      if (point.ttftMs !== null) expect(point.ttftMs).toBeGreaterThanOrEqual(0);

      // Every rung carries a speculation probe, so "does MTP survive at 16k?"
      // is answerable per rung rather than only at the short top-level probe.
      expect(point.speculative).not.toBeNull();
      // The mock writes the whole SSE body in one call, so no step boundary is
      // observable. That must read as "cannot tell", never as a token count.
      expect(point.speculative!.tokensPerStep).toBeNull();
      expect(point.speculative!.note).toBeTruthy();
    }
  });

  test("a rung whose answer never touched the context says so", async () => {
    // The coding task has to use a constant planted mid-corpus. A model that
    // ignores it is being timed on generation with a large irrelevant prefix,
    // which is not long-context work and must not be reported as though it is.
    engine = await startMockEngine();
    const root = normalizeRoot(engine.url);

    const config: RunConfig = {
      baseUrl: `${root}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "default",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
    };
    const client = new EngineClient(config);
    const ctx = createContext({
      config,
      client,
      adapters: new Map<string, SurfaceAdapter>(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });

    const report = await runBenchmark(ctx, false);
    // The mock answers with canned text, never the planted constant.
    for (const point of report!.contextScaling!) {
      expect(point.speculative!.note).toMatch(/RETRY_BUDGET_MS/);
    }
  });

  test("--full climbs to 64k and takes the median of 3 runs per rung", async () => {
    engine = await startMockEngine();
    const root = normalizeRoot(engine.url);

    const config: RunConfig = {
      baseUrl: `${root}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "full",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
    };
    const client = new EngineClient(config);
    const ctx = createContext({
      config,
      client,
      adapters: new Map<string, SurfaceAdapter>(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });

    const report = await runBenchmark(ctx, false);
    const points = report!.contextScaling!;
    expect(points.map((p) => p.targetTokens)).toEqual([
      512, 4096, 8192, 16384, 32768, 65536,
    ]);
    for (const point of points) {
      expect(point.runs).toBe(3);
      expect(point.note).toBeNull();
      expect(point.speculative).not.toBeNull();
    }
  });

  test("--rungs and --runs override the ladder and the repetition count", async () => {
    engine = await startMockEngine();
    const root = normalizeRoot(engine.url);

    const config: RunConfig = {
      baseUrl: `${root}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "default",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
      benchRungs: [8192, 16384],
      benchRuns: 2,
    };
    const client = new EngineClient(config);
    const ctx = createContext({
      config,
      client,
      adapters: new Map<string, SurfaceAdapter>(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });

    const labels: string[] = [];
    const report = await runBenchmark(ctx, false, undefined, undefined, (s) => {
      if (!s.warmup) labels.push(s.label);
    });
    const points = report!.contextScaling!;
    expect(points.map((p) => p.targetTokens)).toEqual([8192, 16384]);
    for (const point of points) expect(point.runs).toBe(2);
    expect(labels.filter((l) => l.startsWith("decode "))).toEqual([
      "decode 1/2",
      "decode 2/2",
    ]);
    expect(labels.filter((l) => l.startsWith("prefill "))).toHaveLength(2);
    expect(report!.runsNote).toMatch(/2 runs/);
    expect(report!.runsNote).toMatch(/8k, 16k/);
  });

  test("parseRungs accepts any positive size, k-suffixed or bare", () => {
    expect(parseRungs("64k,32k")).toEqual([32768, 65536]);
    expect(parseRungs("8,16")).toEqual([8192, 16384]);
    expect(parseRungs("0.5k,4096")).toEqual([512, 4096]);
    // Off-ladder sizes are sized, not rejected: 128k+ is where long-context
    // engines diverge and the ladder's fixed list stopped at 64k.
    expect(parseRungs("24k,128k,320k")).toEqual([24576, 131072, 327680]);
    expect(parseRungs("300000")).toEqual([300000]);
    expect(() => parseRungs("")).toThrow();
    expect(() => parseRungs("abc")).toThrow(/got "abc"/);
    expect(() => parseRungs("0k")).toThrow();
    expect(() => parseRungs("-8k")).toThrow();
  });

  test("every rung runs the realistic task and the ceiling, and nothing else", async () => {
    // Two generations per run: the coding task that is the headline, and the
    // maximally-predictable ceiling it is measured against. The echo variant
    // this replaced came back flat at every rung of a real 64k run, so its
    // request budget went to the one that discriminates.
    const asking = (
      bodies: Array<Record<string, unknown>>,
      instruction: string,
    ): number =>
      bodies.filter((body) => {
        const messages = body.messages as Array<{ content: string }>;
        return messages.at(-1)!.content.includes(instruction);
      }).length;

    engine = await startMockEngine();
    const root = normalizeRoot(engine.url);
    const base = {
      baseUrl: `${normalizeRoot(engine.url)}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      reasoningHeadroom: 0,
      benchSettleMs: 0,
    };
    const makeCtx = (config: RunConfig) =>
      createContext({
        config,
        client: new EngineClient(config),
        adapters: new Map<string, SurfaceAdapter>(
          ADAPTERS.map((a) => [a.id, a]),
        ),
        present: new Set(["models", "chat"]),
        evalSurface: primarySurface(new Set(["chat"])),
      });
    expect(root).toBeTruthy();

    await runBenchmark(makeCtx({ ...base, depth: "default" }), false);
    // 4 rungs × 1 run, one of each, plus the one-token calibration probe.
    expect(asking(engine.chatBodies, COUNT_INSTRUCTION)).toBe(4);
    expect(asking(engine.chatBodies, CODE_INSTRUCTION)).toBe(5);

    engine.chatBodies.length = 0;
    await runBenchmark(makeCtx({ ...base, depth: "full" }), false);
    // 6 rungs × 3 runs, still one of each per run.
    expect(asking(engine.chatBodies, COUNT_INSTRUCTION)).toBe(18);
    expect(asking(engine.chatBodies, CODE_INSTRUCTION)).toBe(19);
  });

  test("no two latency-reporting prompts share a head; only decode-only variants do", async () => {
    // Engines cache prompt KV by prefix (llama.cpp slots, vLLM APC, LM Studio,
    // Ollama). A measured run whose prompt the warmup already ingested gets a
    // cache-hit TTFT, and prefill = inputTokens / TTFT then reports tens of
    // thousands of tok/s. So every prompt we take a *latency* number from must
    // be unique from the very first tokens, because prefix caches match from
    // position 0.
    //
    // The rung's speculation variants are the deliberate exception: they reuse
    // their run's prefix precisely so a warm KV serves them, which costs
    // nothing because only their decode rate is read. Encoding that here keeps
    // it a design decision rather than an accident waiting to be reintroduced.
    engine = await startMockEngine();
    const root = normalizeRoot(engine.url);

    const config: RunConfig = {
      baseUrl: `${root}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "full",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
    };
    const client = new EngineClient(config);
    const ctx = createContext({
      config,
      client,
      adapters: new Map<string, SurfaceAdapter>(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });

    await runBenchmark(ctx, false);

    // The whole prompt, system message included — that is what a cache keys on,
    // and the predictable probe carries its bust tag in the system message.
    const texts = engine.chatBodies.map((body) => {
      const messages = body.messages as Array<{ content: string }>;
      return messages.map((m) => m.content).join("\n");
    });
    expect(texts.length).toBeGreaterThan(0);

    // The prefix-cache probe is the one place that repeats a prompt on
    // purpose — it exists to measure the cache rather than defeat it. Exactly
    // one identical pair, and it is busted so it stays cold across runs.
    const cacheProbe = texts.filter((t) => t.includes(PREFIX_CACHE_SEED));
    expect(cacheProbe).toHaveLength(4);
    expect(cacheProbe[0]).toBe(cacheProbe[1]);
    // The other two leave that prompt on purpose, each at a different place:
    // another question under the same document, then that conversation's
    // next turn.
    const document = cacheProbe[0]!.slice(0, 40_000);
    expect(cacheProbe[2]!.startsWith(document)).toBe(true);
    expect(cacheProbe[2]).not.toBe(cacheProbe[0]);
    expect(cacheProbe[3]!.startsWith(cacheProbe[2]!)).toBe(true);
    expect(cacheProbe[3]!.length).toBeGreaterThan(cacheProbe[2]!.length);

    // Everything else is byte-unique, variants included.
    const rest = texts.filter((t) => !t.includes(PREFIX_CACHE_SEED));
    expect(new Set(rest).size).toBe(rest.length);

    // Only the ceiling variant may share a head with its rung, and it is timed
    // for decode alone.
    const decodeOnly = rest.filter((t) => t.includes(COUNT_INSTRUCTION));
    const timed = rest.filter((t) => !decodeOnly.includes(t));
    const heads = timed.map((t) => t.slice(0, 24));
    expect(new Set(heads).size).toBe(heads.length);

    // And each shared head is shared with exactly one latency-reporting
    // prompt — its own rung run — never across rungs or runs.
    for (const variant of decodeOnly) {
      const head = variant.slice(0, 24);
      expect(timed.filter((t) => t.startsWith(head))).toHaveLength(1);
    }
    expect(decodeOnly.length).toBeGreaterThan(0);
  });

  test("a slow prefill is waited out, however slow — the benchmark sets no timeout", async () => {
    // How long an honest uncached prefill takes is a fact about the model and
    // the machine, and neither is predictable from here. A per-request timeout
    // just converts "this box is slow" into a fabricated rung failure, so the
    // benchmark has none: the stalled rungs must all complete.
    engine = await startMockEngine({ stallAbovePromptBytes: 20_000 });
    const root = normalizeRoot(engine.url);

    const config: RunConfig = {
      baseUrl: `${root}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 50, // far under the mock's 1s stall, and irrelevant here
      depth: "default",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
    };
    const client = new EngineClient(config);
    const ctx = createContext({
      config,
      client,
      adapters: new Map<string, SurfaceAdapter>(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });

    const report = await runBenchmark(ctx, false);
    expect(report).not.toBeNull();

    const points = report!.contextScaling!;
    expect(points.map((p) => p.targetTokens)).toEqual([512, 4096, 8192, 16384]);
    for (const point of points) {
      expect(point.note).toBeNull();
      expect(point.runs).toBe(1);
    }
    // Every stalled request costs a real second, which is the point.
  }, 60_000);

  test("a rung the engine rejects ends the ladder with the engine's own error", async () => {
    // The real reason a rung dies is a context-window overflow, and that must
    // read as a named failure on the point — never a dead PERFORMANCE section.
    // Larger rungs can only fail the same way, so the climb stops.
    engine = await startMockEngine({ rejectAbovePromptBytes: 30_000 });
    const root = normalizeRoot(engine.url);

    const config: RunConfig = {
      baseUrl: `${root}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "default",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
    };
    const client = new EngineClient(config);
    const ctx = createContext({
      config,
      client,
      adapters: new Map<string, SurfaceAdapter>(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });

    const report = await runBenchmark(ctx, false);
    const points = report!.contextScaling!;
    const dead = points.at(-1)!;

    expect(points.length).toBeLessThan(4);
    expect(dead.ttftMs).toBeNull();
    expect(dead.decodeTokPerSec).toBeNull();
    expect(dead.speculative).toBeNull();
    expect(dead.runs).toBe(0);
    expect(dead.note).toMatch(/context window exceeded/);
    expect(report!.scenarioBursts).toBeUndefined();
  });

  test("--concurrency bursts every rung and names where the KV pool runs out", async () => {
    // 2 streams at ~4 bytes/token: the 4k burst fits a 100 KB pool, the 16k
    // burst does not, while a single 16k and 20k stream still do.
    engine = await startMockEngine({
      kvPoolPromptBytes: 100_000,
      bytesPerToken: 4,
    });
    const root = normalizeRoot(engine.url);

    const config: RunConfig = {
      baseUrl: `${root}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "default",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
      benchRungs: [4096, 16384, 20480],
      benchStreams: 2,
    };
    const client = new EngineClient(config);
    const ctx = createContext({
      config,
      client,
      adapters: new Map<string, SurfaceAdapter>(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });

    const report = await runBenchmark(ctx, false);
    const [small, big, bigger] = report!.contextScaling!;

    expect(small!.concurrent).toMatchObject({ streams: 2, note: null });
    expect(big!.runs).toBe(1);
    expect(big!.concurrent!.aggregateTokPerSec).toBeNull();
    expect(big!.concurrent!.note).toMatch(/of 2 streams failed.*KV cache/);
    expect(bigger!.runs).toBe(1);
    expect(bigger!.concurrent).toBeNull();

    // Every serial scenario also runs once at the burst width. Prefill rates
    // prompt tokens and claims no efficiency; decode is rated against one stream.
    const bursts = report!.scenarioBursts!;
    expect(bursts.map((b) => b.scenario)).toEqual([
      "decode",
      "prefill",
      "unseen prefill",
      "spec:predictable",
      "spec:novel",
    ]);
    for (const b of bursts) {
      expect(b).toMatchObject({ streams: 2, note: null });
      expect(b.aggregateTokPerSec).toBeGreaterThan(0);
    }
    const [decode, prefill] = bursts;
    expect(decode!.efficiency).toBeGreaterThan(0);
    expect(prefill).toMatchObject({
      efficiency: null,
      decodeSumTokPerSec: null,
    });
    expect(prefill!.perStream).toHaveLength(2);
    expect(prefill!.aggregateTokPerSec).toBeGreaterThan(
      decode!.aggregateTokPerSec!,
    );
  });

  test("sizes each rung against what the engine actually counted, not a byte guess", async () => {
    // English runs ~4.4 bytes/token, so a flat 4-bytes-per-token estimate lands
    // every rung ~10% short and the x-axis reads 3.7k where it says 4k. The
    // ladder must re-fit against the token counts usage reports.
    engine = await startMockEngine({ bytesPerToken: 4.4 });
    const root = normalizeRoot(engine.url);

    const config: RunConfig = {
      baseUrl: `${root}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "default",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
    };
    const client = new EngineClient(config);
    const ctx = createContext({
      config,
      client,
      adapters: new Map<string, SurfaceAdapter>(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });

    const report = await runBenchmark(ctx, false);
    for (const point of report!.contextScaling!) {
      const off = Math.abs(point.inputTokens! - point.targetTokens);
      expect(off / point.targetTokens).toBeLessThan(0.05);
    }
  });

  test("returns null when there is no chat-shaped surface to benchmark", async () => {
    engine = await startMockEngine();
    const root = normalizeRoot(engine.url);
    const config: RunConfig = {
      baseUrl: `${root}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "full",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
    };
    const client = new EngineClient(config);
    const ctx = createContext({
      config,
      client,
      adapters: new Map(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models"]),
      evalSurface: null,
    });

    expect(await runBenchmark(ctx, false)).toBeNull();
  });
});

describe("the prefix-cache chain and the unseen-text prefill", () => {
  /** A mock whose prefill costs time, 200 ms for the chain's document. */
  async function chain(prefixCache?: "whole" | "cut" | "cut+answer") {
    engine = await startMockEngine({
      bytesPerToken: 4,
      prefillMsPerKb: 5,
      ...(prefixCache ? { prefixCache } : {}),
    });
    const config: RunConfig = {
      baseUrl: `${normalizeRoot(engine.url)}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "default",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
      benchRuns: 1,
      benchRungs: [512],
    };
    const ctx = createContext({
      config,
      client: new EngineClient(config),
      adapters: new Map<string, SurfaceAdapter>(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });
    const report = await runBenchmark(ctx, false);
    return { report: report!, cache: report!.prefixCache! };
  }

  test("an engine with no cache reuses nothing anywhere in the chain", async () => {
    const { cache } = await chain();
    expect(cache.verdict).toBe("none");
    expect(cache.otherQuestion!.verdict).toBe("none");
    expect(cache.nextTurn!.verdict).toBe("none");
    expect(cache.nextTurn!.pastAnswer).toBeNull();
  }, 60_000);

  test("a cache that restores whole entries only starts over on another question", async () => {
    // The exact repeat and the next turn both begin with a prompt the engine
    // already holds; another question under the same document does not.
    const { cache } = await chain("whole");
    expect(cache.verdict).toBe("active");
    expect(cache.otherQuestion!.verdict).toBe("none");
    expect(cache.otherQuestion!.cachedTokens).toBe(0);
    expect(cache.nextTurn!.verdict).toBe("active");
    expect(cache.nextTurn!.pastAnswer).toBe(false);
  }, 60_000);

  test("a cache that cuts an entry resumes where the texts part", async () => {
    const { cache } = await chain("cut");
    expect(cache.verdict).toBe("active");
    const other = cache.otherQuestion!;
    expect(other.verdict).toBe("active");
    expect(other.cachedTokens).toBeGreaterThan(9000);
    expect(other.cachedTokens).toBeLessThan(other.promptTokens!);
    // It holds prompts only, so the next turn reads the answer again.
    expect(cache.nextTurn!.verdict).toBe("active");
    expect(cache.nextTurn!.pastAnswer).toBe(false);
    expect(cache.nextTurn!.answerTokens).toBeGreaterThan(0);
  }, 60_000);

  test("a cache that keeps its own answer resumes past it on the next turn", async () => {
    const { cache } = await chain("cut+answer");
    expect(cache.otherQuestion!.verdict).toBe("active");
    expect(cache.nextTurn!.verdict).toBe("active");
    expect(cache.nextTurn!.pastAnswer).toBe(true);
    expect(cache.nextTurn!.answerHadReasoning).toBe(false);
  }, 60_000);

  test("the next turn sends back exactly what the model answered", async () => {
    await chain("cut+answer");
    const turns = engine!.chatBodies
      .map((b) => b.messages as Array<{ role: string; content: string }>)
      .filter((m) => m.length === 3);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(turns[0]![1]!.content.length).toBeGreaterThan(0);
  }, 60_000);

  test("unseen text is prefilled as its own cell, a new text every run", async () => {
    engine = await startMockEngine({ bytesPerToken: 4 });
    const config: RunConfig = {
      baseUrl: `${normalizeRoot(engine.url)}/v1`,
      apiKey: "",
      model: "mock-model-12b",
      timeoutMs: 15_000,
      depth: "default",
      reasoningHeadroom: 0,
      benchSettleMs: 0,
      benchRungs: [512],
    };
    const ctx = createContext({
      config,
      client: new EngineClient(config),
      adapters: new Map<string, SurfaceAdapter>(ADAPTERS.map((a) => [a.id, a])),
      present: new Set(["models", "chat"]),
      evalSurface: primarySurface(new Set(["chat"])),
    });
    const samples: string[] = [];
    const report = await runBenchmark(ctx, false, undefined, undefined, (s) =>
      samples.push(s.label),
    );

    coherent(report!.prefillUnseenTokPerSec ?? null);
    // Sized like the repeated-text prompt it is read against.
    expect(report!.prefillUnseenPromptTokens).toBeGreaterThan(9000);
    expect(report!.prefillUnseenPromptTokens).toBeLessThan(11_000);
    expect(samples.filter((l) => l.startsWith("unseen prefill"))).toEqual([
      "unseen prefill 1/3",
      "unseen prefill 2/3",
      "unseen prefill 3/3",
    ]);

    // No two of them share a sentence, let alone a prompt: strip the bust tag
    // and the texts still differ from their first words.
    const unseen = engine.chatBodies
      .map((b) => (b.messages as Array<{ content: string }>)[0]!.content)
      .filter(
        (t) =>
          t.length > 30_000 &&
          !t.includes(PREFIX_CACHE_SEED) &&
          !t.includes("The archive records") &&
          !t.includes("export "),
      )
      .map((t) => t.replace(/^\[probe [^\]]+\] /, "").slice(0, 60));
    expect(unseen).toHaveLength(3);
    expect(new Set(unseen).size).toBe(3);
  }, 60_000);

  test("cache-bust tags are fixed-width random per request by default and reproducible with --seed", async () => {
    engine = await startMockEngine();
    const root = normalizeRoot(engine.url);

    const runWith = async (benchSeed?: string, benchStreams?: number) => {
      const start = engine!.chatBodies.length;
      const config: RunConfig = {
        baseUrl: `${root}/v1`,
        apiKey: "",
        model: "mock-model-12b",
        timeoutMs: 15_000,
        depth: "default",
        reasoningHeadroom: 0,
        benchSettleMs: 0,
        benchRuns: 2,
        benchRungs: [512],
        ...(benchSeed !== undefined ? { benchSeed } : {}),
        ...(benchStreams !== undefined ? { benchStreams } : {}),
      };
      const ctx = createContext({
        config,
        client: new EngineClient(config),
        adapters: new Map<string, SurfaceAdapter>(
          ADAPTERS.map((a) => [a.id, a]),
        ),
        present: new Set(["models", "chat"]),
        evalSurface: primarySurface(new Set(["chat"])),
      });
      const report = await runBenchmark(ctx, false);
      const prompts = engine!.chatBodies
        .slice(start)
        .map((body) =>
          (body.messages as Array<{ content: string }>)
            .map((m) => m.content)
            .join("\n"),
        );
      return { report: report!, prompts };
    };

    const unseeded = await runWith();
    expect(unseeded.report.runsNote).not.toMatch(/seed /);
    const unseededTags = unseeded.prompts.map((p) => {
      const m = p.match(/^\[probe ([0-9a-f]{10})\] /);
      expect(m).not.toBeNull();
      return m![1]!;
    });
    // Independent per-request random tags: not sharing a single timestamp prefix.
    expect(
      new Set(unseededTags.map((t) => t.slice(0, 6))).size,
    ).toBeGreaterThan(unseededTags.length / 2);

    // Same seed reproduces the exact same prompt multiset byte-for-byte across
    // runs (sorted because concurrent batching bursts may arrive in any HTTP
    // order), while keeping every non-cache-probe latency request unique.
    const seededA = await runWith("ab-compare-1");
    const seededB = await runWith("ab-compare-1");
    const seededC = await runWith("ab-compare-2");
    expect(seededA.report.runsNote).toMatch(/seed ab-compare-1/);
    expect([...seededA.prompts].sort()).toEqual([...seededB.prompts].sort());
    expect([...seededA.prompts].sort()).not.toEqual(
      [...seededC.prompts].sort(),
    );

    // Within a seeded pass, every latency-reporting prompt outside the prefix
    // cache probe still carries its own unique tag (ceiling shares its rung's).
    const seededLatency = seededA.prompts.filter(
      (p) => !p.includes(PREFIX_CACHE_SEED) && !p.includes(COUNT_INSTRUCTION),
    );
    const seededLatencyTags = seededLatency.map(
      (p) => p.match(/^\[probe ([0-9a-f]{10})\] /)![1]!,
    );
    expect(new Set(seededLatencyTags).size).toBe(seededLatencyTags.length);

    // Stage scoping: adding a --concurrency burst in earlier stages must not
    // shift the serial prompts of downstream stages (context rungs, load drift).
    const seededConcurrent = await runWith("ab-compare-1", 2);
    const serialRungA = seededA.prompts.filter((p) =>
      p.includes(COUNT_INSTRUCTION),
    );
    const serialRungConcurrent = seededConcurrent.prompts.filter((p) =>
      p.includes(COUNT_INSTRUCTION),
    );
    expect(serialRungConcurrent).toEqual(serialRungA);
    expect(seededConcurrent.prompts.slice(-2)).toEqual(
      seededA.prompts.slice(-2),
    );

    const tagsA = new Set(
      seededA.prompts.map((p) => p.match(/^\[probe ([0-9a-f]{10})\] /)![1]!),
    );
    const tagsC = new Set(
      seededC.prompts.map((p) => p.match(/^\[probe ([0-9a-f]{10})\] /)![1]!),
    );
    for (const tag of tagsA) expect(tagsC.has(tag)).toBe(false);
  }, 60_000);
});
