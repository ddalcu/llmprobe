import { createHash, randomBytes } from "node:crypto";

import { tryParseJson } from "../core/assert";
import { machineInfo } from "../core/machine";
import {
  type BenchSampling,
  BudgetExceededError,
  type RunConfig,
  TargetUnreachableError,
} from "../core/client";
import type { Turn } from "../core/adapter";
import type { RunContext } from "../core/context";
import type {
  BenchReport,
  ConcurrentRung,
  ContextPoint,
  ContextSpeculative,
  LoadDriftResult,
  PrefixCacheResult,
  ScenarioBurst,
  SpeculativeResult,
} from "../core/outcome";
import { buildLongPrefix, runConcurrent } from "../core/assert";
import {
  PLANTED_CONSTANT,
  PREDICTABLE_PASSAGE,
  buildCodeContextWithConstant,
  buildUnseenText,
  echoedPassage,
  usedPlantedConstant,
} from "./corpus";
import {
  type BenchStat,
  type StepProfile,
  analyzeStepProfile,
  classifyBatching,
  classifyCacheReuse,
  deliveryRate,
  classifyLoadDrift,
  classifyPrefixCache,
  classifySpeculative,
  computeStat,
  median,
  tokensPerSecond,
} from "./stats";

/**
 * The mini benchmark.
 *
 * Informational only — it never feeds a score or the exit code. What makes it a
 * benchmark rather than the incidental per-request timing we already had:
 *
 *  - a warmup run per scenario, discarded, so cold model-load / cache-warm
 *    never leaks into the number;
 *  - K measured runs, reported as median (min–max), never a single figure;
 *  - a unique lead-in on every request, so the engine's prompt/prefix cache
 *    (llama.cpp slots, vLLM APC, LM Studio, Ollama) can never serve a measured
 *    run from an earlier run's KV — a cache hit collapses TTFT and makes
 *    prefill read as tens of thousands of tok/s;
 *  - a black-box speculative-decoding / MTP probe: decode throughput on
 *    predictable content (verbatim echo) versus novel content. Speculation only
 *    pays when the draft is accepted, which happens far more on predictable
 *    output, so the ratio is the signature of a working MTP/draft path.
 *
 * That probe also runs at every rung of the context ladder, because engines
 * routinely starve or disable a draft path as the KV cache grows — "MTP works"
 * measured on a 500-token prompt says nothing about 32k.
 *
 * Cross-engine comparison is only valid on the same hardware; the report says so.
 */

/**
 * --sampling presets. The default (no flag) stays greedy so runs are
 * reproducible; these exist to check an engine still performs when it has to
 * actually sample, at the settings people run coding models with.
 */
export const SAMPLING_PRESETS: Record<string, BenchSampling> = {
  precise: { name: "precise", temperature: 0.2, topP: 0.9 },
  balanced: { name: "balanced", temperature: 0.7, topP: 0.95 },
  creative: { name: "creative", temperature: 1.0, topP: 0.95 },
};

const K = 3;
const DECODE_TOKENS = 192;
const PREFILL_TOKENS = 8;
/**
 * ~40 KB of filler ≈ 8k tokens. Prefill has a fixed per-request cost, so a
 * short prompt under-reads the engine: on an M-series Mac a 1.6k-token prompt
 * measured 3.5k tok/s where 8k+ plateaus near 5k tok/s.
 */
const PREFILL_PROMPT_BYTES = 40960;

/** The default ladder; --rungs may name any size, on it or off it. */
export const CONTEXT_RUNGS = [512, 4096, 8192, 16384, 32768, 65536];
const rungName = (n: number): string =>
  n >= 1024 && n % 1024 === 0 ? `${n / 1024}k` : String(n);
/** Context ladder — kept deliberately short so the benchmark stays quick. */
const CONTEXT_LADDER = CONTEXT_RUNGS.slice(0, 4);
/** --full climbs higher — the interesting cliffs often appear past 16k. */
const CONTEXT_LADDER_FULL = CONTEXT_RUNGS;
/** --full also repeats each rung, so one OS hiccup can't bend the curve. */
const CONTEXT_RUNS_FULL = 3;

/**
 * "--rungs 8,16" or "--rungs 32k,64k" → [8192, 16384]. A bare number below 512
 * is read in k. Any positive size is accepted: the filler is fitted to the
 * engine's own token count per rung, so off-ladder sizes (128k, 320k) cost
 * nothing but the prefill. Compare keys on the measured token count, not the
 * rung name.
 */
export function parseRungs(spec: string): number[] {
  const rungs = spec.split(",").map((raw) => {
    const token = raw.trim().toLowerCase();
    const n = Number(token.replace(/k$/, ""));
    const tokens = token.endsWith("k") || n < 512 ? n * 1024 : n;
    if (!Number.isFinite(tokens) || tokens <= 0 || token === "")
      throw new Error(
        `--rungs needs positive sizes like 8k,16k or 32,64; got "${raw.trim()}"`,
      );
    return Math.round(tokens);
  });
  return [...new Set(rungs)].sort((a, b) => a - b);
}
/**
 * Long enough for the decode rate and the frame-gap step profile to mean
 * something. A speculator's acceptance pattern is a distribution, and 64 tokens
 * is too short a sample to read one out of.
 */
const CONTEXT_GEN_TOKENS = 192;
/** Opening guess only; every rung re-fits this against what usage reported. */
const BYTES_PER_TOKEN = 4;
/**
 * How far the fitted filler size may stray from the flat guess, per token of
 * target. A tokenizer that disagrees this violently, or an engine reporting
 * nonsense usage, must not be able to talk us into a 100 MB prompt.
 */
const MIN_FIT_BYTES_PER_TOKEN = 2;
const MAX_FIT_BYTES_PER_TOKEN = 8;
/**
 * Roughly what a chat template costs on top of the message text — role tags,
 * BOS, the generation prompt. Small, but at the 512 rung it is the difference
 * between landing on 512 and landing on 570, so a single-point fit has to model
 * it rather than fold it into the bytes-per-token slope.
 */
const TEMPLATE_TOKENS = 10;
/** Filler for the one throwaway request that calibrates the ladder. */
const CALIBRATION_FILLER_BYTES = 2048;

/**
 * Server-feature checks: two probes, no ladder. Both answer yes/no questions
 * about the engine rather than charting a curve, so neither earns the minutes
 * a second ladder would cost.
 *
 * The cache chain's document is as long as the prefill prompt: a cache that
 * restores at checkpoints some thousands of tokens apart resumes nothing on a
 * short one, and would read as absent.
 */
const PREFIX_CACHE_PROMPT_BYTES = PREFILL_PROMPT_BYTES;
/** Names the one probe that repeats a prompt deliberately. */
export const PREFIX_CACHE_SEED =
  "Operations handbook, section on shift handover.";
const OK_INSTRUCTION = "\n\nReply with just the word: OK.";
/** The chain's second question: long enough an answer to be worth not re-reading. */
const CACHE_OTHER_QUESTION =
  "\n\nIn three sentences, describe what the text above consists of.";
const CACHE_FOLLOW_UP = "Now say the same in five words.";
const CACHE_ANSWER_TOKENS = 96;
/** Burst widths swept; the 4-wide entry is also the headline `batching`. */
const BATCH_WIDTHS = [2, 4, 6, 8];
const BATCH_HEADLINE = 4;
const BATCH_GEN_TOKENS = 96;
/**
 * Framed as normalisation, not "repeat this": the latter reads as a
 * verbatim-reproduction request and gets refused. The echo is the most
 * speculation-friendly output there is, so a draft path shows at every width.
 */
const ECHO_SYSTEM =
  "You are a text normaliser. Output the user's text unchanged.";

/** One measured run, reported as it completes so the terminal is never blank. */
export interface BenchSample {
  /** Scenario and position, e.g. "decode 2/3". */
  label: string;
  /** The headline number for this scenario. */
  value: number | null;
  unit: string;
  /** The discarded run — reported so its cost is visible, never its number. */
  warmup: boolean;
  error?: string;
}

/** One (filler bytes → tokens the engine counted) observation. */
interface LadderFit {
  bytes: number;
  tokens: number;
}

/**
 * How much filler to write to land on `target` input tokens.
 *
 * English runs ~4.4 bytes/token, so the flat 4-byte guess builds every rung
 * about 10% short — a ladder that says 4k and measures 3.7k. Fitting against
 * what the engine actually counted fixes that without assuming a tokenizer.
 *
 * Two observations give a straight line through the most recent pair. They
 * carry identical non-filler overhead, so the intercept absorbs the notice, the
 * instruction and the chat template exactly. One observation cannot separate
 * slope from intercept, so it subtracts the overhead it knows about by hand.
 *
 * Every point must come from a prompt of the *same* shape and filler. Bytes per
 * token is a property of the text, not the language: this ladder's indexed
 * filler runs ~3.6 bytes/token where ordinary prose runs ~4.4, so fitting the
 * ladder against a differently-worded probe lands it 20% out.
 */
function fillerBytesFor(
  target: number,
  fits: LadderFit[],
  fixedChars: number,
): number {
  const clamp = (bytes: number): number =>
    Math.round(
      Math.min(
        target * MAX_FIT_BYTES_PER_TOKEN,
        Math.max(target * MIN_FIT_BYTES_PER_TOKEN, bytes),
      ),
    );

  const usable = fits.filter((f) => f.bytes > 0 && f.tokens > 0);
  if (usable.length === 0) return clamp(target * BYTES_PER_TOKEN);

  const last = usable[usable.length - 1]!;
  const prev = usable[usable.length - 2];
  if (prev === undefined || prev.tokens === last.tokens) {
    const fillerTokens = last.tokens - TEMPLATE_TOKENS;
    if (fillerTokens <= 0) return clamp(target * BYTES_PER_TOKEN);
    const bytesPerToken = (last.bytes + fixedChars) / fillerTokens;
    return clamp((target - TEMPLATE_TOKENS) * bytesPerToken - fixedChars);
  }

  const slope = (last.bytes - prev.bytes) / (last.tokens - prev.tokens);
  return clamp(last.bytes + slope * (target - last.tokens));
}

/**
 * The decode scenario. Measured once at the start and once more at the very
 * end, so the drift check compares like with like — same text, same token
 * count, minutes of sustained load apart.
 *
 * Code rather than prose, because that is what these engines are actually
 * asked to generate. Decode rate is not one number: a speculator accepts far
 * more drafts on the repetitive, highly-constrained token stream of source
 * code than on creative writing, so a prose figure understates what a coding
 * agent would see. This asks for enough type signature, control flow and
 * comment to exercise the mix.
 *
 * The speculative probe keeps its own prose prompt on purpose — that ratio
 * needs a genuinely low-acceptance baseline to divide by, and this one is not.
 */
const DECODE_PROMPT =
  "Write a TypeScript function `retryWithBackoff<T>(fn, options)` that retries " +
  "an async operation with exponential backoff and jitter. Include the type " +
  "signature, JSDoc, and inline comments explaining the backoff maths.";

/**
 * What a rung asks for, over a context of synthetic source code.
 *
 * The realistic case is the headline: an agent reads a codebase and writes code
 * against it, which is both what these engines serve and where a draft path
 * actually earns its keep. The task has to reach into the context — it must use
 * a constant planted mid-corpus — so this measures long-context work rather
 * than generation with a large irrelevant prefix attached.
 */
export const CODE_INSTRUCTION =
  `Implement and export \`withRetryBudget<T>(fn: () => Promise<T>): Promise<T>\` ` +
  `for the codebase above. Retry with exponential backoff, give up once ` +
  `${PLANTED_CONSTANT} has elapsed, and follow the conventions of the ` +
  `surrounding modules. Reply with only the TypeScript.`;

/**
 * Maximally predictable output that the prompt does not contain — the ceiling
 * on what speculation can do at this context length. Counting cannot be served
 * by prompt-lookahead (the numbers are nowhere in the prompt) and cannot be
 * slowed by having to find anything, so the gap to the coding task is the
 * headroom the draft path still has at this size.
 *
 * The echo variant this replaces measured nothing: reproducing a buried passage
 * needs attention work the draft head cannot shortcut, and it came back flat
 * (1.01 / 0.97 / 1.01 / 0.94 / 0.95 / 1.02) at every rung of a real 64k run.
 */
export const COUNT_INSTRUCTION =
  "Ignore the code above. Count from 1 to 200, one number per line, with no other output.";

/**
 * Everything in a rung prompt that is not filler: the cache-bust tag, the
 * planted module, the instruction and their separators. Only needed while the
 * ladder has a single calibration point to fit against.
 */
const RUNG_FIXED_CHARS = 120 + CODE_INSTRUCTION.length + 30;

interface CacheBuster {
  /** Fresh 10-hex-char tag, unique within this run. */
  token: () => string;
  /** Prefix `text` with a unique fixed-width `[probe <10-hex>] ` lead-in. */
  bust: (text: string) => string;
  /**
   * Sub-buster for one stage, scenario, or rung. Shares the run-wide
   * uniqueness set while keeping its own deterministic sequence under
   * `--seed`, so an early exit or `--concurrency` burst cannot shift tags in
   * later stages.
   */
  scope: (name: string) => CacheBuster;
}

/**
 * Prefix caches match from token 0 and survive across llmprobe invocations, so
 * every cache-busted prompt opens with a unique lead-in.
 *
 * Each request draws an independent fixed-width hex tag instead of sharing a
 * process-wide timestamp prefix: sharing one timestamp correlated all runs in a
 * pass onto the same prompt-steered drafting trajectory, and variable-width
 * base-36 counters shifted prompt token counts across runs.
 *
 * When `seed` is given (`--seed`), tags are derived deterministically from
 * `(seed, scope, seq)` — still unique per request within a pass so prefix
 * caches stay busted, while two engines run with the same seed receive
 * byte-identical prompts per stage for exact greedy A/B comparisons even if
 * one engine stops early in an earlier stage or runs at a different concurrency.
 */
function createCacheBuster(seed?: string): CacheBuster {
  const seen = new Set<string>();
  const makeScope = (path: string): CacheBuster => {
    let seq = 0;
    const token = (): string => {
      if (seed !== undefined) {
        while (true) {
          const tag = createHash("sha256")
            .update(`${seed}\0${path}\0${seq++}`)
            .digest("hex")
            .slice(0, 10);
          if (!seen.has(tag)) {
            seen.add(tag);
            return tag;
          }
        }
      }
      while (true) {
        const tag = randomBytes(5).toString("hex");
        if (!seen.has(tag)) {
          seen.add(tag);
          return tag;
        }
      }
    };
    return {
      token,
      bust: (text: string) => `[probe ${token()}] ${text}`,
      scope: (name: string) => makeScope(path ? `${path}/${name}` : name),
    };
  };
  return makeScope("");
}

interface RunSample {
  ttftMs: number | null;
  decodeTokPerSec: number | null;
  prefillTokPerSec: number | null;
  outputTokens: number | null;
  inputTokens: number | null;
  /** What usage said was served from cache, when the engine reports it. */
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  /** The reply carried reasoning, on its own channel or in the token count. */
  reasoned: boolean;
  /** Whole-request wall clock — what concurrent throughput divides by. */
  wallMs: number;
  /** What the model said — needed to check an echo actually echoed. */
  text: string;
  /** Tokens per decode step, read off when the stream's frames arrived. */
  stepProfile: StepProfile;
  /** True when frame sizes say the server coalesced its deltas. */
  streamCoalesced: boolean;
  /** The delivery-rate caveat when `streamCoalesced`, else null. */
  streamNote: string | null;
  /** Why the run produced nothing — engine error or timeout, verbatim. */
  error?: string;
}

const failedSample = (error: string): RunSample => ({
  ttftMs: null,
  decodeTokPerSec: null,
  prefillTokPerSec: null,
  outputTokens: null,
  inputTokens: null,
  cachedInputTokens: null,
  reasoningTokens: null,
  reasoned: false,
  wallMs: 0,
  text: "",
  stepProfile: { tokensPerStep: null, steps: null, frames: 0, note: error },
  streamCoalesced: false,
  streamNote: null,
  error,
});

/** Pull the human part out of an error body: `{"error":{"message":...}}` etc. */
function errorFromBody(status: number, raw: string): string {
  const parsed = tryParseJson(raw.trim());
  let message = "";
  if (parsed.ok && typeof parsed.value === "object" && parsed.value !== null) {
    const err = (parsed.value as { error?: unknown }).error;
    if (typeof err === "string") message = err;
    else if (typeof err === "object" && err !== null) {
      const m = (err as { message?: unknown }).message;
      if (typeof m === "string") message = m;
    }
  }
  message = message.replace(/\s+/g, " ").trim().slice(0, 120);
  return message ? `HTTP ${status} — ${message}` : `HTTP ${status}`;
}

/**
 * One timed generation, reduced to the metrics we care about.
 *
 * Sends `text` exactly as given: one user message, or a whole conversation.
 * Keeping prompts distinct from a prefix cache is the caller's job, because
 * only the caller knows whether a shared prefix is an accident or the point —
 * the context rungs share one deliberately.
 */
async function timedRun(
  ctx: RunContext,
  surface: string,
  text: string | Turn[],
  maxTokens: number,
  extra?: Record<string, unknown>,
  system?: string,
): Promise<RunSample> {
  const adapter = ctx.adapters.get(surface)!;
  const sampling = ctx.config.benchSampling;
  const body = {
    ...adapter.buildBody(
      {
        ...(system !== undefined ? { system } : {}),
        turns: typeof text === "string" ? [{ type: "user", text }] : text,
        temperature: sampling?.temperature ?? 0,
        ...(sampling?.topP !== undefined ? { topP: sampling.topP } : {}),
        maxTokens,
        includeUsage: true,
        ...(ctx.config.reasoningEffort
          ? { reasoningEffort: ctx.config.reasoningEffort }
          : {}),
        ...(extra ? { extra } : {}),
      },
      ctx.config,
    ),
    stream: true,
  };

  // No deadline. An honest uncached prefill of the biggest rung is the slowest
  // request in the suite, and how slow depends on a model and a machine we
  // cannot predict from here — a timeout would only turn a slow box into a
  // rung failure it did not earn. Whatever the engine does, we wait for it.
  // Only the token-budget ceiling still aborts the run.
  let timed;
  try {
    timed = await ctx.client.streamTimed(
      adapter.path,
      body,
      adapter.headers(ctx.config),
      null,
    );
  } catch (err) {
    if (err instanceof BudgetExceededError) throw err;
    // A crashed server must not become a published throughput number. Recording
    // this as one more failed sample is how a decode rate got charted for a
    // process that had already died.
    if (err instanceof TargetUnreachableError) throw err;
    return failedSample(err instanceof Error ? err.message : String(err));
  }

  if (timed.status !== 200) {
    return failedSample(errorFromBody(timed.status, timed.raw));
  }

  const reply = adapter.parseStream(timed.frames);
  ctx.client.recordUsage(reply.usage.inputTokens, reply.usage.outputTokens);

  // Every frame carrying generated text: when it arrived and how much it
  // carried. The first gives TTFT; the spacing of the rest is the speculation
  // signature; the SIZES are what keep a delta-coalescing server from
  // inflating the client-observed rate (a late, fat first frame shortens the
  // measured window while the classic numerator keeps every token).
  const textFrameTimes: number[] = [];
  const textFrames: { timeMs: number; chars: number }[] = [];
  for (let i = 0; i < timed.frames.length; i += 1) {
    const parsed = tryParseJson(timed.frames[i]!.data);
    if (parsed.ok) {
      const text = adapter.frameText(parsed.value);
      if (text !== "") {
        textFrameTimes.push(timed.frameTimesMs[i]!);
        textFrames.push({ timeMs: timed.frameTimesMs[i]!, chars: text.length });
      }
    }
  }

  const firstTextMs = textFrameTimes[0] ?? null;
  const ttftMs = firstTextMs !== null ? firstTextMs - timed.startMs : null;

  // Delivery rate over the window generated text arrived in. The window spans
  // reasoning frames too (frameText returns them), so the numerator must be
  // ALL output tokens — a visible-only count against a window that includes
  // the thinking phase deflates toward zero, and a visible-only window does
  // not exist client-side once a server interleaves the two.
  const delivery = deliveryRate(textFrames, reply.usage.outputTokens);

  return {
    ttftMs,
    decodeTokPerSec: delivery.rate,
    // Prefill: prompt tokens divided by time-to-first-token — the standard
    // proxy, since TTFT is dominated by prompt ingestion on a long prompt.
    prefillTokPerSec:
      ttftMs !== null ? tokensPerSecond(reply.usage.inputTokens, ttftMs) : null,
    outputTokens: reply.usage.outputTokens,
    inputTokens: reply.usage.inputTokens,
    cachedInputTokens: reply.usage.cachedInputTokens ?? null,
    reasoningTokens: reply.usage.reasoningTokens ?? null,
    reasoned:
      (reply.reasoningText ?? "") !== "" ||
      (reply.usage.reasoningTokens ?? 0) > 0,
    wallMs: timed.endMs - timed.startMs,
    text: reply.text,
    stepProfile: analyzeStepProfile(textFrameTimes, reply.usage.outputTokens),
    streamCoalesced: delivery.coalesced,
    streamNote: delivery.note,
  };
}

/** How `--reasoning` was enforced, when it took more than sending the param. */
export function reasoningNoteFor(config: RunConfig): string | null {
  if (config.reasoningEffortRejected)
    return "engine rejected the reasoning effort param; ran at its default — not comparable to runs that set the effort";
  if (config.reasoningEffort !== "none") return null;
  if (config.thinkingOff === "vendor")
    return "engine ignored the spec disable (reasoning_effort none); thinking turned off with the vendor toggle enable_thinking: false";
  if (config.thinkingOff === "stuck")
    return "engine kept thinking under both the spec disable and enable_thinking: false — ran with thinking on, not comparable to non-thinking runs";
  return null;
}

/** A serial scenario's runs, plus the same request as a --concurrency burst. */
interface Scenario {
  samples: RunSample[];
  burst: ScenarioBurst | null;
}

/** Warmup (discarded) + K measured runs of the same request, then the burst. */
async function measure(
  ctx: RunContext,
  surface: string,
  buster: CacheBuster,
  text: string,
  maxTokens: number,
  metric: "decodeTokPerSec" | "prefillTokPerSec",
  onSample?: (sample: BenchSample) => void,
  label = "",
  extra?: Record<string, unknown>,
  system?: string,
): Promise<Scenario> {
  // Reported after each run rather than before it, because the number is the
  // point: a bare "decode 2/3" says only that something is happening.
  const report = (run: RunSample, tag: string, warmup: boolean): void =>
    onSample?.({
      label: `${label} ${tag}`,
      value: run[metric],
      unit: "tok/s",
      warmup,
      error: run.error,
    });

  // Busted per call: these scenarios send the same text K+1 times, and the
  // warmup alone would otherwise serve every measured run from a warm KV. The
  // tag goes at the front of the first message, which is the system message
  // when there is one — the cache matches from token 0.
  const run = (): Promise<RunSample> =>
    system === undefined
      ? timedRun(ctx, surface, buster.bust(text), maxTokens, extra)
      : timedRun(ctx, surface, text, maxTokens, extra, buster.bust(system));
  const warm = await run();
  report(warm, "warmup", true);

  const k = ctx.config.benchRuns ?? K;
  const samples: RunSample[] = [];
  for (let i = 0; i < k; i += 1) {
    const sample = await run();
    samples.push(sample);
    report(sample, `${i + 1}/${k}`, false);
  }
  const burstBuster = buster.scope("burst");
  const burst = await scenarioBurst(
    ctx,
    surface,
    burstBuster,
    label,
    samples,
    () => (system === undefined ? burstBuster.bust(text) : text),
    maxTokens,
    { system, extra, prefill: metric === "prefillTokPerSec" },
    onSample,
  );
  return { samples, burst };
}

const pick = (samples: RunSample[], field: keyof RunSample): BenchStat | null =>
  computeStat(
    samples
      .map((s) => s[field])
      .filter((v): v is number => typeof v === "number"),
  );

const fmtK = (n: number): string =>
  n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

/** Median decode rate over the runs that produced one, or 0. */
const medianDecode = (samples: RunSample[]): number =>
  median(
    samples
      .map((s) => s.decodeTokPerSec)
      .filter((v): v is number => v !== null),
  );

/**
 * Does speculation still pay at this rung?
 *
 * Two independent readings, because each fails in a different way. The step
 * profile comes free off the novel runs and needs no comparison at all, but
 * goes quiet whenever the engine buffers its stream. The echo-vs-novel ratio
 * survives buffering, but only counts when the model actually echoed.
 */
function rungSpeculation(
  coding: RunSample[],
  ceiling: RunSample[],
): ContextSpeculative {
  const notes: string[] = [];

  const stepsOf = (runs: RunSample[]): number | null => {
    const values = runs
      .map((s) => s.stepProfile.tokensPerStep)
      .filter((v): v is number => v !== null);
    return values.length > 0 ? Math.round(median(values) * 100) / 100 : null;
  };

  const tokensPerStep = stepsOf(coding);
  if (tokensPerStep === null) {
    const why = coding.map((s) => s.stepProfile.note).find(Boolean);
    if (why) notes.push(why);
  }

  // Did the coding task actually reach into the context? A model that ignores
  // the planted constant is being timed on generation with a large irrelevant
  // prefix, which is not what this rung claims to measure.
  const grounded = coding.filter((s) => usedPlantedConstant(s.text));
  if (coding.length > 0 && grounded.length === 0) {
    notes.push(`answer never used ${PLANTED_CONSTANT} — context may be unread`);
  }

  const ok = ceiling.filter((s) => s.error === undefined);
  const codingTps = medianDecode(coding);
  const ceilingTps = medianDecode(ok);
  const rated =
    ceilingTps > 0 && codingTps > 0
      ? classifySpeculative(ceilingTps, codingTps)
      : null;

  return {
    predictableTokPerSec:
      ceilingTps > 0 ? Math.round(ceilingTps * 10) / 10 : null,
    predictableTokensPerStep: stepsOf(ok),
    ratio: rated?.ratio ?? null,
    verdict: rated?.verdict ?? null,
    tokensPerStep,
    note: notes.length > 0 ? notes.join(" · ") : null,
  };
}

/**
 * Decode + latency + prefill + speculation as the prompt grows. One run per
 * rung by default (the only real cost is the big prefill); --full climbs to
 * 64k, takes the median of 3 runs per rung, and adds the counting variant.
 *
 * Each rung is sized from the token counts earlier rungs actually produced, so
 * a rung labelled 8k really ingests ~8k, and the x-axis still reports what the
 * engine counted rather than what we aimed for.
 *
 * Each run builds one archive and asks two or three different things of it.
 * Sharing the prefix is deliberate: only the summarise variant supplies TTFT
 * and prefill, so a prefix-cache hit on the others costs nothing and saves the
 * whole uncached prefill — which is what makes the extra variants nearly free
 * at the big rungs on any engine with prefix caching.
 *
 * A rung where every run fails ends the ladder with the engine's own error on
 * the point (typically a context-window overflow) — larger rungs can only fail
 * the same way, and burning minutes to prove it helps nobody.
 */
async function contextScaling(
  ctx: RunContext,
  surface: string,
  buster: CacheBuster,
  onProgress?: (label: string) => void,
  onRung?: (point: ContextPoint) => void,
): Promise<ContextPoint[]> {
  const buildArchive = (scope: CacheBuster, fillerBytes: number): string =>
    scope.bust(buildCodeContextWithConstant(fillerBytes));
  const full = ctx.config.depth === "full";
  const ladder =
    ctx.config.benchRungs ?? (full ? CONTEXT_LADDER_FULL : CONTEXT_LADDER);
  const runsPerRung = ctx.config.benchRuns ?? (full ? CONTEXT_RUNS_FULL : 1);
  const points: ContextPoint[] = [];
  const fits: LadderFit[] = [];
  const streams = ctx.config.benchStreams ?? 1;
  let burstAlive = streams > 1;

  // One throwaway request in exactly the ladder's shape, generating a single
  // token, so even the first rung is sized against this tokenizer instead of a
  // guess. Cheap: it is the smallest prefill in the whole benchmark.
  onProgress?.("context calibrating");
  const calBuster = buster.scope("cal");
  const calibration = await timedRun(
    ctx,
    surface,
    `${buildArchive(calBuster, CALIBRATION_FILLER_BYTES)}\n\n${CODE_INSTRUCTION}`,
    1,
  );
  if (typeof calibration.inputTokens === "number") {
    fits.push({
      bytes: CALIBRATION_FILLER_BYTES,
      tokens: calibration.inputTokens,
    });
  }

  for (const target of ladder) {
    const rungBuster = buster.scope(String(target));
    const novel: RunSample[] = [];
    const counting: RunSample[] = [];
    const fillerBytes = fillerBytesFor(target, fits, RUNG_FIXED_CHARS);

    for (let i = 0; i < runsPerRung; i += 1) {
      const nth = runsPerRung > 1 ? ` ${i + 1}/${runsPerRung}` : "";
      const label = `context ~${fmtK(target)}`;
      const archive = buildArchive(rungBuster, fillerBytes);
      const ask = (instruction: string): Promise<RunSample> =>
        timedRun(
          ctx,
          surface,
          `${archive}\n\n${instruction}`,
          CONTEXT_GEN_TOKENS,
        );

      onProgress?.(`${label}${nth}`);
      const baseline = await ask(CODE_INSTRUCTION);
      novel.push(baseline);
      // A rung the engine cannot answer at all gets no speculation probe: the
      // ceiling run would only fail the same way, slowly.
      if (baseline.error !== undefined) break;

      onProgress?.(`${label} ceiling${nth}`);
      counting.push(await ask(COUNT_INSTRUCTION));
    }

    const ok = novel.filter((s) => s.error === undefined);
    const ttfts = ok
      .map((s) => s.ttftMs)
      .filter((v): v is number => v !== null);
    const decodes = ok
      .map((s) => s.decodeTokPerSec)
      .filter((v): v is number => v !== null);
    const prefills = ok
      .map((s) => s.prefillTokPerSec)
      .filter((v): v is number => v !== null);

    const inputTokens =
      ok.map((s) => s.inputTokens).find((v) => typeof v === "number") ?? null;
    if (inputTokens !== null)
      fits.push({ bytes: fillerBytes, tokens: inputTokens });

    const point: ContextPoint = {
      targetTokens: target,
      inputTokens,
      decodeTokPerSec:
        decodes.length > 0 ? Math.round(median(decodes) * 10) / 10 : null,
      ttftMs: ttfts.length > 0 ? Math.round(median(ttfts)) : null,
      prefillTokPerSec:
        prefills.length > 0 ? Math.round(median(prefills)) : null,
      speculative: null,
      runs: ok.length,
      note: null,
    };

    if (ok.length === 0) {
      point.note = novel[0]?.error ?? "no successful run";
      points.push(point);
      onRung?.(point);
      break;
    }

    point.speculative = rungSpeculation(ok, counting);

    // The single-stream rung is the reference: end-to-end rate, prefill
    // included, so a burst that serialises its prefills reads as one.
    if (burstAlive) {
      onProgress?.(`context ~${fmtK(target)} x${streams}`);
      const rungBurstBuster = rungBuster.scope("burst");
      const prompts = Array.from(
        { length: streams },
        () =>
          `${buildArchive(rungBurstBuster, fillerBytes)}\n\n${CODE_INSTRUCTION}`,
      );
      const single = median(
        ok
          .map((s) => tokensPerSecond(s.outputTokens, s.wallMs))
          .filter((v): v is number => v !== null),
      );
      point.concurrent = await burst(
        ctx,
        surface,
        rungBurstBuster,
        prompts,
        CONTEXT_GEN_TOKENS,
        single > 0 ? single : null,
      );
      burstAlive = point.concurrent.note === null;
    } else if (streams > 1) {
      point.concurrent = null;
    }

    points.push(point);
    // Reported as each rung lands rather than only at the end: the ladder is
    // the longest part of the run, and a 64k rung alone can take minutes.
    onRung?.(point);
  }

  return points;
}

/**
 * Does the prefix cache save work? One document, four requests: cold, the same
 * prompt again, another question under the document, then that conversation's
 * next turn. Time to first token of each against the cold one.
 *
 * An exact repeat is the easy case. The other two are what a chat or an agent
 * sends all day, and where engines differ: a prompt that leaves a cached one
 * near its end, which state that cannot be truncated has to be rebuilt for,
 * and a history carrying the answer the engine itself just generated.
 *
 * The one place in the suite that deliberately *wants* a cache hit — the rest
 * of the benchmark busts the cache on every request. Busted once and reused, so
 * the first request is genuinely cold even across llmprobe invocations.
 */
async function prefixCacheProbe(
  ctx: RunContext,
  surface: string,
  buster: CacheBuster,
  reasoningModel: boolean,
  onProgress?: (label: string) => void,
): Promise<PrefixCacheResult | null> {
  const document = buster.bust(
    buildLongPrefix(PREFIX_CACHE_SEED, PREFIX_CACHE_PROMPT_BYTES),
  );
  const prompt = document + OK_INSTRUCTION;

  onProgress?.("prefix cache cold");
  const cold = await timedRun(ctx, surface, prompt, PREFILL_TOKENS);
  if (cold.error !== undefined) return null;

  onProgress?.("prefix cache warm");
  const warm = await timedRun(ctx, surface, prompt, PREFILL_TOKENS);
  if (warm.error !== undefined) return null;

  const { speedup, verdict } = classifyPrefixCache(cold.ttftMs, warm.ttftMs);
  const result: PrefixCacheResult = {
    coldTtftMs: cold.ttftMs,
    warmTtftMs: warm.ttftMs,
    speedup,
    cachedTokens: warm.cachedInputTokens,
    promptTokens: warm.inputTokens,
    verdict,
  };
  const reuse = (later: RunSample) => ({
    ttftMs: later.ttftMs,
    ...classifyCacheReuse(
      { ttftMs: cold.ttftMs, promptTokens: cold.inputTokens },
      { ttftMs: later.ttftMs, promptTokens: later.inputTokens },
    ),
    cachedTokens: later.cachedInputTokens,
    promptTokens: later.inputTokens,
  });

  onProgress?.("prefix cache another question");
  const asked = document + CACHE_OTHER_QUESTION;
  const other = await timedRun(
    ctx,
    surface,
    asked,
    CACHE_ANSWER_TOKENS + (reasoningModel ? ctx.config.reasoningHeadroom : 0),
  );
  if (other.error !== undefined) return result;
  result.otherQuestion = reuse(other);
  // Thinking that ate the whole budget leaves no answer to carry forward.
  if (other.text === "") return result;

  onProgress?.("prefix cache next turn");
  const next = await timedRun(
    ctx,
    surface,
    [
      { type: "user", text: asked },
      { type: "assistant-text", text: other.text },
      { type: "user", text: CACHE_FOLLOW_UP },
    ],
    PREFILL_TOKENS,
  );
  if (next.error !== undefined) return result;
  result.nextTurn = {
    ...reuse(next),
    answerTokens:
      other.outputTokens !== null
        ? other.outputTokens - (other.reasoningTokens ?? 0)
        : null,
    pastAnswer:
      next.cachedInputTokens !== null && other.inputTokens !== null
        ? next.cachedInputTokens > other.inputTokens
        : null,
    answerHadReasoning: other.reasoned,
  };
  return result;
}

/**
 * Prefill of text the engine has not seen: the prefill scenario again, with a
 * new word sequence per run in place of its repeated sentence. No warmup, since
 * that scenario just ran at this size and a warmup could only warm other text.
 */
async function unseenPrefill(
  ctx: RunContext,
  surface: string,
  buster: CacheBuster,
  onSample?: (sample: BenchSample) => void,
): Promise<Scenario> {
  const promptFor = (scope: CacheBuster): string => {
    const tag = scope.token();
    return `[probe ${tag}] ${buildUnseenText(tag, PREFILL_PROMPT_BYTES)}${OK_INSTRUCTION}`;
  };
  const k = ctx.config.benchRuns ?? K;
  const samples: RunSample[] = [];
  for (let i = 0; i < k; i += 1) {
    const sample = await timedRun(
      ctx,
      surface,
      promptFor(buster),
      PREFILL_TOKENS,
    );
    samples.push(sample);
    onSample?.({
      label: `unseen prefill ${i + 1}/${k}`,
      value: sample.prefillTokPerSec,
      unit: "tok/s",
      warmup: false,
      error: sample.error,
    });
  }
  const burstBuster = buster.scope("burst");
  const burst = await scenarioBurst(
    ctx,
    surface,
    burstBuster,
    "unseen prefill",
    samples,
    () => promptFor(burstBuster),
    PREFILL_TOKENS,
    { prefill: true },
    onSample,
  );
  return { samples, burst };
}

const round1 = (v: number | null): number | null =>
  v !== null ? Math.round(v * 10) / 10 : null;

interface BurstOptions {
  system?: string;
  extra?: Record<string, unknown>;
  /** Rate the burst on prompt tokens instead of output tokens. */
  prefill?: boolean;
}

/**
 * Every prompt in flight at once, measured against one stream's rate.
 *
 * Aggregate throughput is the burst's output tokens over the burst's wall
 * clock — not a sum of per-request rates, which would report a queue as
 * perfectly parallel. A prefill burst is done once its last stream has a
 * first token, so it divides prompt tokens by that instead. Callers keep the
 * prompts distinct so the engine is batching rather than serving them from
 * one cache entry.
 */
async function burst(
  ctx: RunContext,
  surface: string,
  buster: CacheBuster,
  prompts: string[],
  maxTokens: number,
  singleTokPerSec: number | null,
  { system, extra, prefill = false }: BurstOptions = {},
): Promise<ConcurrentRung> {
  const streams = prompts.length;
  const systems =
    system !== undefined
      ? Array.from({ length: streams }, () => buster.bust(system))
      : undefined;
  const startedMs = Date.now();
  const runs = await runConcurrent(streams, streams, (i) =>
    timedRun(ctx, surface, prompts[i]!, maxTokens, extra, systems?.[i]),
  );
  const wallMs = Date.now() - startedMs;

  const failed = runs.filter((s) => s.error !== undefined);
  const ttfts = runs
    .map((s) => s.ttftMs)
    .filter((v): v is number => v !== null);
  const worstTtftMs = ttfts.length > 0 ? Math.max(...ttfts) : null;
  const total = (field: "inputTokens" | "outputTokens"): number =>
    runs.reduce((sum, s) => sum + (s[field] ?? 0), 0);
  const aggregateTokPerSec =
    failed.length > 0
      ? null
      : prefill
        ? worstTtftMs !== null
          ? tokensPerSecond(total("inputTokens"), worstTtftMs)
          : null
        : tokensPerSecond(total("outputTokens"), wallMs);
  const rates = runs
    .map((s) => (prefill ? s.prefillTokPerSec : s.decodeTokPerSec))
    .filter((v): v is number => v !== null);
  const perStream = median(rates);
  const { efficiency, verdict } = prefill
    ? { efficiency: null, verdict: "unknown" as const }
    : classifyBatching(singleTokPerSec, aggregateTokPerSec, streams);

  return {
    streams,
    singleTokPerSec: round1(singleTokPerSec),
    aggregateTokPerSec: round1(aggregateTokPerSec),
    efficiency,
    worstTtftMs,
    verdict,
    decodeSumTokPerSec:
      !prefill && failed.length === 0 && rates.length > 0
        ? round1(rates.reduce((a, b) => a + b, 0))
        : null,
    perStreamTokPerSec: perStream > 0 ? round1(perStream) : null,
    perStream: rates.map((v) => Math.round(v * 10) / 10).sort((a, b) => a - b),
    note:
      failed.length > 0
        ? `${failed.length} of ${streams} streams failed: ${failed[0]!.error}`
        : null,
  };
}

/**
 * A serial scenario again as one --concurrency burst of `prompt()` requests,
 * against the serial runs' own rate: end to end for decode, as the context
 * bursts do, and plain prefill for prefill. Null without --concurrency.
 */
async function scenarioBurst(
  ctx: RunContext,
  surface: string,
  buster: CacheBuster,
  scenario: string,
  serial: RunSample[],
  prompt: () => string,
  maxTokens: number,
  opts: BurstOptions,
  onSample?: (sample: BenchSample) => void,
): Promise<ScenarioBurst | null> {
  const streams = ctx.config.benchStreams ?? 1;
  if (streams < 2) return null;
  const single = median(
    serial
      .map((s) =>
        opts.prefill
          ? s.prefillTokPerSec
          : tokensPerSecond(s.outputTokens, s.wallMs),
      )
      .filter((v): v is number => v !== null),
  );
  const rung = await burst(
    ctx,
    surface,
    buster,
    Array.from({ length: streams }, prompt),
    maxTokens,
    single > 0 ? single : null,
    opts,
  );
  onSample?.({
    label: `${scenario} x${streams}`,
    value: rung.aggregateTokPerSec,
    unit: "tok/s total",
    warmup: false,
    ...(rung.note !== null ? { error: rung.note } : {}),
  });
  return { scenario, ...rung };
}

/**
 * Batched or queued? One stream alone, then bursts of 2/4/6/8. A rung is
 * reported once its burst finishes; the sweep stops at the first failed burst
 * since wider ones would only fail harder.
 */
async function batchingProbe(
  ctx: RunContext,
  surface: string,
  buster: CacheBuster,
  onProgress?: (label: string) => void,
  onSample?: (sample: BenchSample) => void,
): Promise<ConcurrentRung[]> {
  onProgress?.("batching 1 stream");
  const single = await timedRun(
    ctx,
    surface,
    PREDICTABLE_PASSAGE,
    BATCH_GEN_TOKENS,
    undefined,
    buster.scope("1").bust(ECHO_SYSTEM),
  );
  if (single.error !== undefined) return [];
  const singleRate = tokensPerSecond(single.outputTokens, single.wallMs);

  const sweep: ConcurrentRung[] = [];
  for (const width of BATCH_WIDTHS) {
    onProgress?.(`batching ${width} streams`);
    const prompts = Array.from({ length: width }, () => PREDICTABLE_PASSAGE);
    const rung = await burst(
      ctx,
      surface,
      buster.scope(`x${width}`),
      prompts,
      BATCH_GEN_TOKENS,
      singleRate,
      { system: ECHO_SYSTEM },
    );
    sweep.push(rung);
    onSample?.({
      label: `batching x${width}`,
      value: rung.aggregateTokPerSec,
      unit: "tok/s total",
      warmup: false,
      ...(rung.note !== null ? { error: rung.note } : {}),
    });
    if (rung.note !== null) break;
  }
  return sweep;
}

export async function runBenchmark(
  outerCtx: RunContext,
  reasoningModel: boolean,
  onProgress?: (label: string) => void,
  onRung?: (point: ContextPoint) => void,
  onSample?: (sample: BenchSample) => void,
): Promise<BenchReport | null> {
  const surface = outerCtx.evalSurface;
  if (!surface) return null;

  // Can the engine be made to generate to exactly the cap? A model that stops
  // at 40 tokens and one that runs to 192 are otherwise compared on different
  // amounts of work, with the short one paying a larger share of fixed
  // overhead. `ignore_eos` (vLLM, SGLang, llama.cpp) and `min_tokens` (vLLM,
  // SGLang) both force the exact length; the probe run checks they actually
  // took effect, because an engine ignoring them must not silently change the
  // methodology — whichever mode produced the number is named in the report.
  const EXACT_LENGTH = { ignore_eos: true, min_tokens: DECODE_TOKENS };
  onProgress?.("decode length probe");
  const ctx = outerCtx;
  const buster = createCacheBuster(ctx.config.benchSeed);
  const reasoningNote = reasoningNoteFor(ctx.config);
  const lengthProbe = await timedRun(
    ctx,
    surface,
    buster.scope("decode-length").bust(DECODE_PROMPT),
    DECODE_TOKENS,
    EXACT_LENGTH,
  );
  onSample?.({
    label: "decode length probe",
    value: lengthProbe.decodeTokPerSec,
    unit: "tok/s",
    warmup: true,
    ...(lengthProbe.error !== undefined ? { error: lengthProbe.error } : {}),
  });
  const exactLength =
    lengthProbe.error === undefined &&
    lengthProbe.outputTokens !== null &&
    lengthProbe.outputTokens >= DECODE_TOKENS;
  const decodeExtra = exactLength ? EXACT_LENGTH : undefined;
  const decodeLengthNote = exactLength
    ? `decode length forced to ${DECODE_TOKENS} tokens (ignore_eos + min_tokens) — decode and drift figures compare equal work`
    : `engine ignored ignore_eos/min_tokens — decode length follows the model's own stop, so decode figures cover model-dependent amounts of work`;

  // Decode + TTFT from a free-form generation.
  const decode = await measure(
    ctx,
    surface,
    buster.scope("decode"),
    DECODE_PROMPT,
    DECODE_TOKENS,
    "decodeTokPerSec",
    onSample,
    "decode",
    decodeExtra,
  );
  // Where the drift check starts counting from: everything after this point is
  // sustained load on the same box.
  const decodeMeasuredMs = Date.now();
  const decodeSamples = decode.samples;
  const decodeStat = pick(decodeSamples, "decodeTokPerSec");

  // Prefill from a deliberately long prompt with almost no generation.
  const prefillPrompt =
    buildLongPrefix(
      "The archive records the following entry.",
      PREFILL_PROMPT_BYTES,
    ) + OK_INSTRUCTION;
  const prefill = await measure(
    ctx,
    surface,
    buster.scope("prefill"),
    prefillPrompt,
    PREFILL_TOKENS,
    "prefillTokPerSec",
    onSample,
    "prefill",
  );
  const prefillSamples = prefill.samples;
  const unseen = await unseenPrefill(
    ctx,
    surface,
    buster.scope("unseen-prefill"),
    onSample,
  );
  const unseenSamples = unseen.samples;

  // Speculative / MTP probe: predictable echo versus novel generation. Framed
  // as normalisation rather than "repeat this word for word": the latter reads
  // as a verbatim-reproduction request and got refused on about half the
  // cache-bust tags on Qwen3.8. A run that still does not echo is timing novel
  // text and is dropped, with the count on the report.
  const echo = await measure(
    ctx,
    surface,
    buster.scope("spec:predictable"),
    PREDICTABLE_PASSAGE,
    DECODE_TOKENS,
    "decodeTokPerSec",
    onSample,
    "spec:predictable",
    undefined,
    ECHO_SYSTEM,
  );
  const predictable = echo.samples.filter(
    (s) => s.error !== undefined || echoedPassage(s.text),
  );
  const offScript = echo.samples.length - predictable.length;
  const novelScenario = await measure(
    ctx,
    surface,
    buster.scope("spec:novel"),
    "Invent an original, surprising paragraph of stream-of-consciousness prose. Avoid common phrases.",
    DECODE_TOKENS,
    "decodeTokPerSec",
    onSample,
    "spec:novel",
  );
  const novel = novelScenario.samples;
  const scenarioBursts = [decode, prefill, unseen, echo, novelScenario]
    .map((s) => s.burst)
    .filter((b): b is ScenarioBurst => b !== null);

  const predTps = median(
    predictable
      .map((s) => s.decodeTokPerSec)
      .filter((v): v is number => v !== null),
  );
  const novelTps = median(
    novel.map((s) => s.decodeTokPerSec).filter((v): v is number => v !== null),
  );

  // The frame-gap reading of the same runs: independent of the ratio, and the
  // only one of the two that still says something when a model refuses to echo.
  const predSteps = predictable
    .map((s) => s.stepProfile.tokensPerStep)
    .filter((v): v is number => v !== null);

  let speculative: SpeculativeResult | null = null;
  if (predTps > 0 && novelTps > 0) {
    const { ratio, verdict } = classifySpeculative(predTps, novelTps);
    speculative = {
      predictableTokPerSec: Math.round(predTps * 10) / 10,
      novelTokPerSec: Math.round(novelTps * 10) / 10,
      ratio,
      verdict,
      tokensPerStep:
        predSteps.length > 0 ? Math.round(median(predSteps) * 100) / 100 : null,
      tokensPerStepNote:
        predSteps.length > 0
          ? null
          : (predictable.map((s) => s.stepProfile.note).find(Boolean) ?? null),
      reasoningCaveat: reasoningModel,
      offScript,
    };
  }

  const prefillPromptTokens =
    prefillSamples
      .map((s) => s.inputTokens)
      .find((v) => typeof v === "number") ?? null;

  // Server features: cheap yes/no checks, not curves.
  const prefixCache = await prefixCacheProbe(
    ctx,
    surface,
    buster.scope("prefix-cache"),
    reasoningModel,
    onProgress,
  );
  const batchingSweep = await batchingProbe(
    ctx,
    surface,
    buster.scope("batching"),
    onProgress,
    onSample,
  );
  const batching =
    batchingSweep.find((r) => r.streams === BATCH_HEADLINE) ?? null;

  const contextPoints = await contextScaling(
    ctx,
    surface,
    buster.scope("context"),
    onProgress,
    onRung,
  );

  // Last thing the benchmark does: the opening decode scenario again, after
  // every other probe has loaded the box for minutes. Same runs as the opener
  // so it is a median against a median, and after a short idle so the
  // engine's lazy cleanup from the last rung (freeing KV, returning memory)
  // is not what gets timed. No warmup — the engine could not be warmer by now.
  onProgress?.("sustained load");
  await new Promise((r) => setTimeout(r, ctx.config.benchSettleMs ?? 5000));
  const k = ctx.config.benchRuns ?? K;
  const driftBuster = buster.scope("load-drift");
  const drifted: RunSample[] = [];
  for (let i = 0; i < k; i += 1) {
    // Same mode as the opening decode scenario, or the drift comparison would
    // compare different workloads.
    drifted.push(
      await timedRun(
        ctx,
        surface,
        driftBuster.bust(DECODE_PROMPT),
        DECODE_TOKENS,
        decodeExtra,
      ),
    );
  }
  const firstDecode = decodeStat?.median ?? null;
  const lastDecode = pick(drifted, "decodeTokPerSec")?.median ?? null;
  const { driftPct, verdict: driftVerdict } = classifyLoadDrift(
    firstDecode,
    lastDecode,
  );
  const loadDrift: LoadDriftResult = {
    firstTokPerSec: firstDecode,
    lastTokPerSec:
      lastDecode !== null ? Math.round(lastDecode * 10) / 10 : null,
    driftPct,
    elapsedMs: Date.now() - decodeMeasuredMs,
    verdict: driftVerdict,
  };

  // Coalescing caveat: any timed stream whose first frame carried a
  // disproportionate share of the output. The rates are already corrected
  // (pre-window tokens excluded); the caveat says the correction engaged,
  // because a coalescing server's numbers are not comparable to a per-token
  // stream's under the classic math other tools report.
  const streamed = [...decodeSamples, ...predictable, ...novel, ...drifted];
  const coalescedCount = streamed.filter((s) => s.streamCoalesced).length;
  const streamCaveat =
    coalescedCount > 0
      ? `${coalescedCount} of ${streamed.length} timed streams arrived with coalesced deltas — client-observed rates exclude tokens already in flight at the window start`
      : null;

  const sampling = ctx.config.benchSampling;
  const {
    benchRungs,
    benchRuns,
    benchSeed,
    reasoningEffort: effort,
  } = ctx.config;
  const custom = [
    benchRuns !== undefined ? `${benchRuns} runs per scenario` : null,
    benchRungs ? `rungs ${benchRungs.map(rungName).join(", ")}` : null,
    benchSeed !== undefined ? `seed ${benchSeed}` : null,
    effort !== "medium"
      ? `reasoning ${effort === "none" ? "off" : (effort ?? "default")}`
      : null,
  ].filter(Boolean);
  return {
    decodeTokPerSec: decodeStat,
    streamCaveat,
    decodeLengthNote,
    samplingNote: sampling
      ? `sampled with the "${sampling.name}" preset (temperature ${sampling.temperature}` +
        (sampling.topP !== undefined ? `, top_p ${sampling.topP})` : ")") +
        " — not comparable to greedy runs"
      : null,
    runsNote:
      custom.length > 0
        ? `custom setup: ${custom.join(", ")} — not comparable to default runs`
        : null,
    reasoningNote,
    ttftMs: pick(decodeSamples, "ttftMs"),
    prefillTokPerSec: pick(prefillSamples, "prefillTokPerSec"),
    prefillPromptTokens,
    prefillUnseenTokPerSec: pick(unseenSamples, "prefillTokPerSec"),
    prefillUnseenPromptTokens:
      unseenSamples
        .map((s) => s.inputTokens)
        .find((v) => typeof v === "number") ?? null,
    speculative,
    prefixCache,
    batching,
    batchingSweep,
    ...(scenarioBursts.length > 0 ? { scenarioBursts } : {}),
    loadDrift,
    machine: machineInfo(),
    contextScaling: contextPoints.length > 0 ? contextPoints : null,
  };
}
