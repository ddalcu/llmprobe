import { bearerAuth, type ChatRequest } from "../core/adapter";
import type { RunContext } from "../core/context";
import type {
  Fingerprint,
  FingerprintPrompt,
  FingerprintToken,
} from "../core/outcome";
import type { KldPromptMode, KldSuite } from "./kld-prompts";

/**
 * Logprob fingerprint — the raw material for "is this engine still computing
 * the same function as that older run?"
 *
 * Black-box KL divergence cannot teacher-force: the chat API scores only what
 * the engine itself generates. So the fingerprint records the greedy path on a
 * set of fixed prompts, and the comparison walks two fingerprints together for
 * as long as both engines emitted the same tokens. Up to that point the
 * contexts are identical, so the two distributions are directly comparable; at
 * the first disagreement the contexts differ and the walk stops (that position
 * is itself the headline: "diverged at token 23").
 */

/** 20 is the OpenAI ceiling for chat `top_logprobs`. */
export const FINGERPRINT_TOP_K = 20;
/** Legacy `/v1/completions` ceiling on strict OpenAI-compatible servers. */
const COMPLETIONS_FALLBACK_TOP_K = 5;
export const FINGERPRINT_TOKENS = 64;

const RAW_CONTINUATION_PREFIX =
  "Continue the following Wikipedia article directly from the final word without repeating the prompt:\n\n";

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

export interface FingerprintPromptSpec {
  id: string;
  prompt: string;
  category?: string;
  mode?: KldPromptMode;
}

export interface CollectFingerprintOptions {
  suite?: KldSuite;
  maxTokens?: number;
  concurrency?: number;
  onProgress?: (label: string) => void;
}

/** OpenAI-shaped `logprobs.content` → fingerprint tokens; tolerant of gaps. */
export function fingerprintTokens(logprobs: unknown): FingerprintToken[] {
  const content = (logprobs as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return [];
  const tokens: FingerprintToken[] = [];
  for (const entry of content as Array<Record<string, unknown>>) {
    if (typeof entry?.token !== "string" || typeof entry.logprob !== "number")
      continue;
    const top = Array.isArray(entry.top_logprobs)
      ? (entry.top_logprobs as Array<Record<string, unknown>>)
          .filter(
            (x) =>
              typeof x?.token === "string" && typeof x.logprob === "number",
          )
          .map((x): [string, number] => [
            x.token as string,
            round4(x.logprob as number),
          ])
      : [];
    tokens.push({ t: entry.token, lp: round4(entry.logprob), top });
  }
  return tokens;
}

/**
 * Legacy `/v1/completions` `logprobs` (`tokens`, `token_logprobs`,
 * `top_logprobs`) → fingerprint tokens. Falls back to `logprobs.content` if an
 * engine serves chat-shaped logprobs on `/completions`.
 */
export function completionFingerprintTokens(
  logprobs: unknown,
): FingerprintToken[] {
  const obj = logprobs as {
    content?: unknown;
    tokens?: unknown;
    token_logprobs?: unknown;
    top_logprobs?: unknown;
  } | null;
  if (!obj) return [];
  if (Array.isArray(obj.content)) return fingerprintTokens(obj);
  if (!Array.isArray(obj.tokens) || !Array.isArray(obj.token_logprobs))
    return [];

  const tokens: FingerprintToken[] = [];
  const n = Math.min(obj.tokens.length, obj.token_logprobs.length);
  const topList = Array.isArray(obj.top_logprobs) ? obj.top_logprobs : [];

  for (let i = 0; i < n; i += 1) {
    const tok = obj.tokens[i];
    const lp = obj.token_logprobs[i];
    if (typeof tok !== "string" || typeof lp !== "number") continue;
    const rawTop = topList[i];
    const top: Array<[string, number]> =
      rawTop && typeof rawTop === "object" && !Array.isArray(rawTop)
        ? Object.entries(rawTop as Record<string, unknown>)
            .filter(([, v]) => typeof v === "number")
            .map(([k, v]): [string, number] => [k, round4(v as number)])
        : [];
    tokens.push({ t: tok, lp: round4(lp), top });
  }
  return tokens;
}

function isFatalError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "BudgetExceededError" ||
      err.name === "TargetUnreachableError")
  );
}

async function collectRawCompletion(
  ctx: RunContext,
  promptText: string,
  maxTokens: number,
): Promise<FingerprintToken[]> {
  if (!ctx.present.has("completions")) return [];
  const post = (topK: number) =>
    ctx.client.request("POST", "/completions", {
      headers: bearerAuth(ctx.config),
      body: {
        model: ctx.config.model,
        prompt: promptText,
        temperature: 0,
        max_tokens: maxTokens,
        logprobs: topK,
      },
    });

  let res = await post(FINGERPRINT_TOP_K);
  if (res.status === 400) {
    res = await post(COMPLETIONS_FALLBACK_TOP_K);
  }
  if (res.status !== 200) return [];

  const body = res.json as {
    choices?: Array<{ logprobs?: unknown }>;
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
  } | null;
  const inputTokens =
    typeof body?.usage?.prompt_tokens === "number"
      ? body.usage.prompt_tokens
      : null;
  const outputTokens =
    typeof body?.usage?.completion_tokens === "number"
      ? body.usage.completion_tokens
      : null;
  ctx.client.recordUsage(inputTokens, outputTokens);
  return completionFingerprintTokens(body?.choices?.[0]?.logprobs).slice(
    0,
    maxTokens,
  );
}

async function collectOnePrompt(
  ctx: RunContext,
  surface: string,
  prompt: FingerprintPromptSpec,
  maxTokens: number,
): Promise<FingerprintPrompt | null> {
  const noThinkEffort =
    ctx.config.reasoningEffort !== undefined ? ("none" as const) : undefined;

  if (prompt.mode === "raw") {
    const rawTokens = await collectRawCompletion(ctx, prompt.prompt, maxTokens);
    if (rawTokens.length > 0) {
      return {
        id: prompt.id,
        ...(prompt.category ? { category: prompt.category } : {}),
        mode: "raw",
        surface: "completions",
        tokens: rawTokens,
      };
    }
    const fallbackReq: ChatRequest = {
      turns: [{ type: "user", text: RAW_CONTINUATION_PREFIX + prompt.prompt }],
      temperature: 0,
      maxTokens,
      allowReasoning: false,
      ...(noThinkEffort !== undefined
        ? { reasoningEffort: noThinkEffort }
        : {}),
      logprobs: true,
      extra: { top_logprobs: FINGERPRINT_TOP_K },
    };
    const { reply } = await ctx.send(surface, fallbackReq);
    const tokens = fingerprintTokens(reply.logprobs).slice(0, maxTokens);
    if (tokens.length === 0) return null;
    return {
      id: prompt.id,
      ...(prompt.category ? { category: prompt.category } : {}),
      mode: "raw",
      surface: "chat",
      tokens,
    };
  }

  if (prompt.mode === "nothink") {
    const request: ChatRequest = {
      turns: [{ type: "user", text: prompt.prompt }],
      temperature: 0,
      maxTokens,
      allowReasoning: false,
      ...(noThinkEffort !== undefined
        ? { reasoningEffort: noThinkEffort }
        : {}),
      logprobs: true,
      extra: { top_logprobs: FINGERPRINT_TOP_K },
    };
    const { reply } = await ctx.send(surface, request);
    const tokens = fingerprintTokens(reply.logprobs).slice(0, maxTokens);
    if (tokens.length === 0) return null;
    return {
      id: prompt.id,
      ...(prompt.category ? { category: prompt.category } : {}),
      mode: "nothink",
      surface: "chat",
      tokens,
    };
  }

  if (prompt.mode === "think") {
    // Request `maxTokens` directly first: engines that include thinking tokens
    // in `logprobs.content` finish in `maxTokens` steps instead of generating
    // +1024 discarded tokens. If an engine strips thinking from logprobs and
    // returns empty `logprobs.content` mid-thought, retry once with headroom.
    const baseReq: ChatRequest = {
      turns: [{ type: "user", text: prompt.prompt }],
      temperature: 0,
      maxTokens,
      allowReasoning: false,
      logprobs: true,
      extra: { top_logprobs: FINGERPRINT_TOP_K },
    };
    let { reply } = await ctx.send(surface, baseReq);
    let tokens = fingerprintTokens(reply.logprobs);
    const spentOnThinking =
      (reply.reasoningText?.length ?? 0) > 0 ||
      (reply.usage.reasoningTokens ?? 0) > 0 ||
      reply.finishReason === "length";
    if (
      tokens.length === 0 &&
      spentOnThinking &&
      ctx.config.reasoningHeadroom > 0
    ) {
      ({ reply } = await ctx.send(surface, {
        ...baseReq,
        allowReasoning: true,
      }));
      tokens = fingerprintTokens(reply.logprobs);
    }
    const capped = tokens.slice(0, maxTokens);
    if (capped.length === 0) return null;
    return {
      id: prompt.id,
      ...(prompt.category ? { category: prompt.category } : {}),
      mode: "think",
      surface: "chat",
      tokens: capped,
    };
  }

  // Default prompt (no mode): preserve exact legacy request shape.
  const request: ChatRequest = {
    turns: [{ type: "user", text: prompt.prompt }],
    temperature: 0,
    maxTokens,
    logprobs: true,
    extra: { top_logprobs: FINGERPRINT_TOP_K },
  };
  const { reply } = await ctx.send(surface, request);
  const tokens = fingerprintTokens(reply.logprobs);
  if (tokens.length === 0) return null;
  return {
    id: prompt.id,
    ...(prompt.category ? { category: prompt.category } : {}),
    tokens,
  };
}

export async function collectFingerprint(
  ctx: RunContext,
  surface: string,
  promptSet: readonly FingerprintPromptSpec[],
  onProgressOrOptions?: ((label: string) => void) | CollectFingerprintOptions,
): Promise<Fingerprint | null> {
  const opts: CollectFingerprintOptions =
    typeof onProgressOrOptions === "function"
      ? { onProgress: onProgressOrOptions }
      : (onProgressOrOptions ?? {});

  const maxTokens = opts.maxTokens ?? FINGERPRINT_TOKENS;
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? 1));
  const label = opts.suite === "8cat" ? "kld 8cat" : "fingerprint";
  const results: Array<FingerprintPrompt | null> = new Array(
    promptSet.length,
  ).fill(null);

  let next = 0;
  let completed = 0;
  const workers = Math.min(concurrency, promptSet.length);

  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < promptSet.length) {
        const idx = next++;
        const prompt = promptSet[idx]!;
        if (concurrency === 1) {
          opts.onProgress?.(`${label} ${idx + 1}/${promptSet.length}`);
        }
        try {
          results[idx] = await collectOnePrompt(
            ctx,
            surface,
            prompt,
            maxTokens,
          );
        } catch (err) {
          if (isFatalError(err)) throw err;
        }
        completed += 1;
        if (concurrency > 1) {
          opts.onProgress?.(`${label} ${completed}/${promptSet.length}`);
        }
      }
    }),
  );

  const prompts = results.filter((p): p is FingerprintPrompt => p !== null);
  if (prompts.length === 0) return null;
  return {
    ...(opts.suite ? { suite: opts.suite } : {}),
    topK: FINGERPRINT_TOP_K,
    ...(opts.suite || opts.maxTokens !== undefined ? { maxTokens } : {}),
    prompts,
  };
}

// ── comparison (pure) ────────────────────────────────────────────────────────

export interface PromptDelta {
  id: string;
  category?: string;
  /** Positions both engines were scored at (shared prefix + the split token). */
  compared: number;
  /** Positions where both engines' top-1 token agreed. */
  agreed: number;
  meanKld: number;
  maxKld: number;
  /** Token index where the greedy paths split, or null if they never did. */
  divergedAt: number | null;
}

export interface CategoryDelta {
  category: string;
  prompts: number;
  compared: number;
  agreed: number;
  /** 0..100, share of compared positions in this category with the same top-1 token. */
  top1Pct: number;
  /** Token-weighted mean KL(reference ‖ candidate) in nats across this category. */
  meanKld: number;
  maxKld: number;
  /** Prompts in this category whose greedy paths never split. */
  identicalPaths: number;
}

export interface FingerprintDelta {
  prompts: PromptDelta[];
  /** Per-category rollup when prompts carry `category` metadata (e.g. 8cat). */
  categories?: CategoryDelta[];
  /** Shared prompt IDs skipped because the two runs used different surfaces (e.g. completions vs chat). */
  skippedSurface?: string[];
  compared: number;
  /** 0..100, share of compared positions with the same top-1 token. */
  top1Pct: number;
  /** Mean KL(reference ‖ candidate) in nats over compared positions. */
  meanKld: number;
  maxKld: number;
  /** Prompts whose greedy paths never split. */
  identicalPaths: number;
}

const top1 = (t: FingerprintToken): string =>
  t.top.reduce<[string, number]>(
    (best, cur) => (cur[1] > best[1] ? cur : best),
    [t.t, t.lp],
  )[0];

/**
 * KL(ref ‖ cand) in nats over the union of the two top-k sets. A token missing
 * from one side's top-k is given that side's smallest listed probability (an
 * upper bound on anything the engine left out), and both sides are renormalised
 * over the union — a truncated estimate, stable and never infinite.
 */
export function truncatedKld(
  ref: FingerprintToken,
  cand: FingerprintToken,
): number {
  const side = (t: FingerprintToken): Map<string, number> => {
    const m = new Map<string, number>();
    for (const [tok, lp] of t.top) m.set(tok, Math.exp(lp));
    if (!m.has(t.t)) m.set(t.t, Math.exp(t.lp));
    return m;
  };
  const a = side(ref);
  const b = side(cand);
  const floorA = Math.min(...a.values());
  const floorB = Math.min(...b.values());
  const union = [...new Set([...a.keys(), ...b.keys()])];
  const pa = union.map((k) => a.get(k) ?? floorA);
  const pb = union.map((k) => b.get(k) ?? floorB);
  const za = pa.reduce((x, y) => x + y, 0);
  const zb = pb.reduce((x, y) => x + y, 0);
  let kld = 0;
  for (let i = 0; i < pa.length; i += 1) {
    const p = pa[i]! / za;
    const q = pb[i]! / zb;
    if (p > 0) kld += p * Math.log(p / q);
  }
  return Math.max(0, kld);
}

/** Null when the two runs share no comparable prompt with logprobs. */
export function compareFingerprints(
  ref: Fingerprint,
  cand: Fingerprint,
): FingerprintDelta | null {
  const prompts: PromptDelta[] = [];
  const skippedSurface: string[] = [];
  let compared = 0;
  let agreed = 0;
  let kldSum = 0;
  let maxKld = 0;

  for (const r of ref.prompts) {
    const c = cand.prompts.find((p) => p.id === r.id);
    if (!c) continue;
    if (r.surface && c.surface && r.surface !== c.surface) {
      skippedSurface.push(r.id);
      continue;
    }
    const n = Math.min(r.tokens.length, c.tokens.length);
    let pAgreed = 0;
    let pKld = 0;
    let pMaxKld = 0;
    let pCompared = 0;
    let divergedAt: number | null = null;
    for (let i = 0; i < n; i += 1) {
      const rt = r.tokens[i]!;
      const ct = c.tokens[i]!;
      const kld = truncatedKld(rt, ct);
      pCompared += 1;
      pKld += kld;
      pMaxKld = Math.max(pMaxKld, kld);
      maxKld = Math.max(maxKld, kld);
      if (top1(rt) === top1(ct)) pAgreed += 1;
      // Greedy emitted tokens differ: every later context differs too.
      if (rt.t !== ct.t) {
        divergedAt = i;
        break;
      }
    }
    if (pCompared === 0) continue;
    const category = r.category ?? c.category;
    prompts.push({
      id: r.id,
      ...(category ? { category } : {}),
      compared: pCompared,
      agreed: pAgreed,
      meanKld: pKld / pCompared,
      maxKld: pMaxKld,
      divergedAt,
    });
    compared += pCompared;
    agreed += pAgreed;
    kldSum += pKld;
  }

  if (compared === 0) return null;

  const categoryMap = new Map<
    string,
    {
      prompts: number;
      compared: number;
      agreed: number;
      kldSum: number;
      maxKld: number;
      identicalPaths: number;
    }
  >();
  for (const p of prompts) {
    if (!p.category) continue;
    const cur = categoryMap.get(p.category) ?? {
      prompts: 0,
      compared: 0,
      agreed: 0,
      kldSum: 0,
      maxKld: 0,
      identicalPaths: 0,
    };
    cur.prompts += 1;
    cur.compared += p.compared;
    cur.agreed += p.agreed;
    cur.kldSum += p.meanKld * p.compared;
    cur.maxKld = Math.max(cur.maxKld, p.maxKld);
    if (p.divergedAt === null) cur.identicalPaths += 1;
    categoryMap.set(p.category, cur);
  }
  const categories: CategoryDelta[] = [...categoryMap.entries()].map(
    ([category, agg]) => ({
      category,
      prompts: agg.prompts,
      compared: agg.compared,
      agreed: agg.agreed,
      top1Pct: (agg.agreed / agg.compared) * 100,
      meanKld: agg.kldSum / agg.compared,
      maxKld: agg.maxKld,
      identicalPaths: agg.identicalPaths,
    }),
  );

  return {
    prompts,
    ...(categories.length > 0 ? { categories } : {}),
    ...(skippedSurface.length > 0 ? { skippedSurface } : {}),
    compared,
    top1Pct: (agreed / compared) * 100,
    meanKld: kldSum / compared,
    maxKld,
    identicalPaths: prompts.filter((p) => p.divergedAt === null).length,
  };
}
