import { describe, expect, test } from "vitest";

import {
  analyzeStepProfile,
  classifyBatching,
  classifyCacheReuse,
  classifyLoadDrift,
  classifyPrefixCache,
  classifySpeculative,
  computeStat,
  decodeRate,
  deliveryRate,
  describeCacheReuse,
  median,
  tokensPerSecond,
  unseenPrefillRatio,
} from "./stats";

/** Frame arrival times for `steps` server steps of `perStep` frames each. */
function arrivals(steps: number, perStep: number, stepMs = 25): number[] {
  const times: number[] = [];
  for (let s = 0; s < steps; s += 1) {
    for (let i = 0; i < perStep; i += 1) times.push(s * stepMs);
  }
  return times;
}

describe("median", () => {
  test("odd count takes the middle", () => {
    expect(median([3, 1, 2])).toBe(2);
  });

  test("even count averages the two middle values", () => {
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });

  test("empty is 0, not NaN", () => {
    expect(median([])).toBe(0);
  });
});

describe("computeStat", () => {
  test("reports median with a min–max range — never a single figure", () => {
    // The whole point: timings vary, so a benchmark that prints one number is
    // lying about its own precision.
    const stat = computeStat([40, 42, 38, 41, 39])!;
    expect(stat.median).toBe(40);
    expect(stat.min).toBe(38);
    expect(stat.max).toBe(42);
  });

  test("no samples → null (nothing measured, so nothing claimed)", () => {
    expect(computeStat([])).toBeNull();
  });
});

describe("tokensPerSecond", () => {
  test("computes tok/s from tokens and milliseconds", () => {
    expect(tokensPerSecond(100, 2000)).toBe(50);
  });

  test("returns null when usage is missing — better silent than fabricated", () => {
    expect(tokensPerSecond(null, 2000)).toBeNull();
    expect(tokensPerSecond(undefined, 2000)).toBeNull();
  });

  test("returns null on a zero duration rather than dividing by zero", () => {
    expect(tokensPerSecond(100, 0)).toBeNull();
  });
});

describe("classifySpeculative", () => {
  test("a big predictable-vs-novel speedup reads as effective MTP/speculation", () => {
    // 71 tok/s echoing vs 39 tok/s on novel text — the draft is being accepted.
    const { ratio, verdict } = classifySpeculative(71.2, 39.4);
    expect(ratio).toBeCloseTo(1.81, 1);
    expect(verdict).toBe("effective");
  });

  test("near-parity means speculation is absent or not helping", () => {
    const { verdict } = classifySpeculative(40.5, 40.0);
    expect(verdict).toBe("none");
  });

  test("a modest edge is marginal, not effective", () => {
    const { verdict } = classifySpeculative(42, 40);
    expect(verdict).toBe("marginal");
  });

  test("a zero novel rate degrades gracefully instead of returning Infinity", () => {
    expect(classifySpeculative(40, 0)).toEqual({ ratio: 0, verdict: "none" });
  });
});

describe("decodeRate", () => {
  test("measures first token to last token, not first token to end of stream", () => {
    // 21 frames, 20 ms apart: 20 intervals over 400 ms = 50 tok/s. The old
    // window ran to end-of-stream, so the finish_reason chunk, the usage frame,
    // `[DONE]` and the body close all landed in the denominator.
    const arrive = Array.from({ length: 21 }, (_, i) => i * 20);
    expect(decodeRate(arrive, 21)).toBeCloseTo(50, 5);
  });

  test("trailing frames after the last token cannot deflate the rate", () => {
    // Same 21 tokens, but the stream stays open another 400 ms for the usage
    // frame and teardown. Timing to stream-end would report 25 tok/s — half.
    const arrive = Array.from({ length: 21 }, (_, i) => i * 20);
    const asMeasured = decodeRate(arrive, 21);
    const withTeardown = ((21 - 1) / (400 + 400)) * 1000;
    expect(asMeasured).toBeCloseTo(50, 5);
    expect(withTeardown).toBeCloseTo(25, 5);
  });

  test("counts only visible tokens, so a thinking phase cannot inflate it", () => {
    // 400 ms of visible output. Passing completion_tokens (200, including a
    // 180-token scratchpad) against visible-only time reads ~5x too fast.
    const arrive = Array.from({ length: 21 }, (_, i) => i * 20);
    expect(decodeRate(arrive, 21)).toBeCloseTo(50, 5);
    expect(decodeRate(arrive, 200)!).toBeGreaterThan(400);
  });

  test("a single frame spans no interval, so there is nothing to report", () => {
    // The whole body in one read. Timing to stream-end would have measured
    // teardown and called it decode.
    expect(decodeRate([100], 50)).toBeNull();
    expect(decodeRate([100, 100], 50)).toBeNull();
  });

  test("degenerate token counts yield null rather than a number", () => {
    expect(decodeRate([0, 20, 40], null)).toBeNull();
    expect(decodeRate([0, 20, 40], 1)).toBeNull();
    expect(decodeRate([], 50)).toBeNull();
  });
});

describe("deliveryRate", () => {
  /** Frames of equal size arriving on a fixed cadence — an honest stream. */
  const perToken = (n: number, gapMs = 20, chars = 4) =>
    Array.from({ length: n }, (_, i) => ({ timeMs: i * gapMs, chars }));

  test("per-token stream matches the classic (N-1)/span math", () => {
    // 21 one-token frames, 20 ms apart: 20 intervals over 400 ms = 50 tok/s.
    const d = deliveryRate(perToken(21), 21);
    expect(d.rate).toBeCloseTo(50, 5);
    expect(d.coalesced).toBe(false);
  });

  test("a coalesced first frame cannot inflate the rate", () => {
    // 100 tokens, but the server buffered the first 20 into one frame that
    // lands late. The classic math credits 99 tokens to the short window
    // (~123 tok/s for a 50 tok/s stream); the delivery rate excludes the
    // tokens that were already in flight at the window's start.
    const frames = [
      { timeMs: 0, chars: 20 * 4 },
      ...Array.from({ length: 80 }, (_, i) => ({
        timeMs: (i + 1) * 20,
        chars: 4,
      })),
    ];
    const d = deliveryRate(frames, 100);
    expect(d.rate).toBeCloseTo((80 / 1600) * 1000, 5);
    expect(d.coalesced).toBe(true);
    expect(d.firstFrameShare).toBeCloseTo(0.2, 5);
    expect(d.note).toMatch(/first frame/i);
  });

  test("uneven frame sizes weight by characters, not frame count", () => {
    // 10 tokens in frame one of two: chars decide the split.
    const frames = [
      { timeMs: 0, chars: 40 },
      { timeMs: 100, chars: 40 },
    ];
    // 20 tokens total, half in flight at t_first: 10 tokens over 100 ms.
    const d = deliveryRate(frames, 20);
    expect(d.rate).toBeCloseTo(100, 5);
    expect(d.coalesced).toBe(true);
  });

  test("reasoning frames are part of the stream: full token count over the full window", () => {
    // The caller passes ALL output tokens (thinking included) with frames
    // covering the whole generation. A visible-only numerator against a
    // window that spans the thinking phase deflates toward zero — the
    // mismatch this function exists to remove.
    const d = deliveryRate(perToken(101), 101);
    expect(d.rate).toBeCloseTo(50, 5);
  });

  test("one frame is pure coalescing: no rate, flagged", () => {
    const d = deliveryRate([{ timeMs: 100, chars: 400 }], 100);
    expect(d.rate).toBeNull();
    expect(d.coalesced).toBe(true);
  });

  test("degenerate inputs yield nulls, never NaN or Infinity", () => {
    expect(deliveryRate([], 50).rate).toBeNull();
    expect(deliveryRate(perToken(3), null).rate).toBeNull();
    expect(deliveryRate(perToken(3), 1).rate).toBeNull();
    const zeroSpan = [
      { timeMs: 5, chars: 4 },
      { timeMs: 5, chars: 4 },
    ];
    expect(deliveryRate(zeroSpan, 10).rate).toBeNull();
    const zeroChars = [
      { timeMs: 0, chars: 0 },
      { timeMs: 20, chars: 0 },
    ];
    expect(deliveryRate(zeroChars, 10).rate).toBeNull();
  });

  test("an honest fine-grained stream is never flagged as coalesced", () => {
    const d = deliveryRate(perToken(200), 200);
    expect(d.coalesced).toBe(false);
    expect(d.note).toBeNull();
  });
});

describe("classifyPrefixCache", () => {
  test("a repeat that skips the prefill reads as an active cache", () => {
    const { speedup, verdict } = classifyPrefixCache(3410, 190);
    expect(speedup).toBeCloseTo(17.9, 1);
    expect(verdict).toBe("active");
  });

  test("same latency twice means nothing was reused", () => {
    expect(classifyPrefixCache(3410, 3380).verdict).toBe("none");
  });

  test("reporting cached tokens while re-prefilling anyway is still 'none'", () => {
    // The failure the existing cached_tokens assertion cannot see: usage says
    // the cache hit, the clock says it re-ingested the whole prompt.
    expect(classifyPrefixCache(3400, 3300).verdict).toBe("none");
  });

  test("an unmeasurable pair degrades to unknown, never to a verdict", () => {
    expect(classifyPrefixCache(null, 190).verdict).toBe("unknown");
    expect(classifyPrefixCache(3410, null).verdict).toBe("unknown");
    expect(classifyPrefixCache(3410, 0).verdict).toBe("unknown");
  });

  test("a cold prefill too fast to matter is unknown, not a 3× cache hit", () => {
    // 3 ms against 1 ms is arithmetically a 3× speedup and evidence of
    // nothing — there was no prefill for a cache to skip.
    expect(classifyPrefixCache(3, 1).verdict).toBe("unknown");
    expect(classifyPrefixCache(3, 1).speedup).toBeNull();
  });
});

describe("classifyCacheReuse", () => {
  test("a longer prompt is held against the cold time scaled to its size", () => {
    // Twice the tokens in the cold request's time is half the work per token:
    // judged against the unscaled cold time it would read as no reuse.
    const cold = { ttftMs: 2000, promptTokens: 8000 };
    const { speedup, verdict } = classifyCacheReuse(cold, {
      ttftMs: 1600,
      promptTokens: 16000,
    });
    expect(speedup).toBe(2.5);
    expect(verdict).toBe("active");
  });

  test("without token counts the cold time stands as measured", () => {
    const cold = { ttftMs: 2000, promptTokens: null };
    expect(
      classifyCacheReuse(cold, { ttftMs: 1900, promptTokens: 8100 }).verdict,
    ).toBe("none");
    expect(
      classifyCacheReuse(cold, { ttftMs: null, promptTokens: 8100 }).verdict,
    ).toBe("unknown");
  });
});

describe("describeCacheReuse", () => {
  const cell = {
    ttftMs: 310,
    speedup: 6.5,
    cachedTokens: 8096,
    promptTokens: 8139,
    verdict: "active" as const,
  };

  test("a resumed prompt reads as one, with the clock and the usage claim", () => {
    expect(describeCacheReuse(cell)).toBe(
      "resumes · 310 ms to first token (6.5×) · 8096 of 8139 tokens cached",
    );
  });

  test("a prompt prefilled from the start says no reuse was seen", () => {
    expect(
      describeCacheReuse({
        ...cell,
        ttftMs: 2100,
        speedup: 1,
        cachedTokens: null,
        verdict: "none",
      }),
    ).toBe("no reuse seen · 2.1s to first token (1×)");
  });

  test("the next turn says whether the answer was read again", () => {
    const turn = { ...cell, answerTokens: 96, answerHadReasoning: false };
    expect(describeCacheReuse({ ...turn, pastAnswer: true })).toMatch(
      / · past its own answer$/,
    );
    expect(describeCacheReuse({ ...turn, pastAnswer: false })).toMatch(
      / · re-reads its own answer \(96 tokens\)$/,
    );
    // Usage reported no cache counts: nothing to say either way.
    expect(describeCacheReuse({ ...turn, pastAnswer: null })).not.toMatch(
      /answer/,
    );
  });

  test("an answer that came with reasoning is named as the likely cause", () => {
    expect(
      describeCacheReuse({
        ...cell,
        answerTokens: 96,
        answerHadReasoning: true,
        pastAnswer: false,
      }),
    ).toMatch(/reasoning, which most templates drop from history/);
  });

  test("an unmeasured cell never reads as a verdict", () => {
    expect(
      describeCacheReuse({ ...cell, speedup: null, verdict: "unknown" }),
    ).toBe("not measurable");
  });
});

describe("unseenPrefillRatio", () => {
  test("is the unseen-text rate over the repeated-text rate", () => {
    expect(unseenPrefillRatio(4130, 2243)).toBe(0.54);
    expect(unseenPrefillRatio(4000, 4120)).toBe(1.03);
  });

  test("is null when either side went unmeasured", () => {
    expect(unseenPrefillRatio(null, 2243)).toBeNull();
    expect(unseenPrefillRatio(4130, undefined)).toBeNull();
    expect(unseenPrefillRatio(0, 2243)).toBeNull();
  });
});

describe("classifyBatching", () => {
  test("near-linear aggregate throughput is real continuous batching", () => {
    const { efficiency, verdict } = classifyBatching(45.9, 168.0, 4);
    expect(efficiency).toBeCloseTo(0.92, 2);
    expect(verdict).toBe("batched");
  });

  test("flat aggregate under load is a queue in front of one slot", () => {
    // llama.cpp with a single slot: four streams finish in four times the
    // wall clock, so aggregate never rises above one stream's rate.
    const { efficiency, verdict } = classifyBatching(45.9, 46.2, 4);
    expect(efficiency).toBeCloseTo(0.25, 2);
    expect(verdict).toBe("serialized");
  });

  test("a partial win is named as such rather than rounded to either extreme", () => {
    expect(classifyBatching(45.9, 100, 4).verdict).toBe("partial");
  });

  test("a wide burst is judged against one stream, not against N", () => {
    // mlx-serve at 64 streams: 9.4× one stream is batching that saturated,
    // even at 0.15 efficiency; a queue would stay near 197.
    const wide = classifyBatching(197.4, 1861.8, 64);
    expect(wide.efficiency).toBeCloseTo(0.15, 2);
    expect(wide.verdict).toBe("partial");
    expect(classifyBatching(197.4, 210, 64).verdict).toBe("serialized");
    // Two streams through one slot: aggregate equals one stream's, a queue.
    expect(classifyBatching(45.9, 46.2, 2).verdict).toBe("serialized");
  });

  test("no baseline means no verdict", () => {
    expect(classifyBatching(null, 168, 4).verdict).toBe("unknown");
    expect(classifyBatching(45.9, null, 4).verdict).toBe("unknown");
    expect(classifyBatching(0, 168, 4).verdict).toBe("unknown");
  });
});

describe("classifyLoadDrift", () => {
  test("a small wobble over a long run is steady", () => {
    const { driftPct, verdict } = classifyLoadDrift(48.3, 47.1);
    expect(driftPct).toBeCloseTo(-2.5, 1);
    expect(verdict).toBe("steady");
  });

  test("the machine slowing under sustained load is degraded", () => {
    // Thermal throttling, or something else landing on the box mid-run. Either
    // way every number above it was taken while the ground was moving.
    const { driftPct, verdict } = classifyLoadDrift(48.3, 41.2);
    expect(driftPct).toBeCloseTo(-14.7, 1);
    expect(verdict).toBe("degraded");
  });

  test("finishing faster than it started is flagged too, not silently blessed", () => {
    // Means the warmup did not warm it, so the headline figures are
    // pessimistic — still a run whose numbers moved while being taken.
    expect(classifyLoadDrift(40, 48).verdict).toBe("improved");
  });

  test("a missing end or start measurement is unknown", () => {
    expect(classifyLoadDrift(null, 47.1).verdict).toBe("unknown");
    expect(classifyLoadDrift(48.3, null).verdict).toBe("unknown");
    expect(classifyLoadDrift(0, 47.1).verdict).toBe("unknown");
  });
});

describe("analyzeStepProfile", () => {
  test("evenly spaced frames, one token each — one token per step, no speculation", () => {
    const profile = analyzeStepProfile(arrivals(24, 1), 24);
    expect(profile.tokensPerStep).toBeCloseTo(1, 2);
    expect(profile.steps).toBe(24);
    expect(profile.note).toBeNull();
  });

  test("frames arriving in pairs — two tokens per step, the MTP signature", () => {
    // A draft of 1 accepted every step: both tokens land in the same server
    // step, so they arrive together and the gap between pairs is a full step.
    const profile = analyzeStepProfile(arrivals(12, 2), 24);
    expect(profile.tokensPerStep).toBeCloseTo(2, 2);
    expect(profile.steps).toBe(12);
    expect(profile.note).toBeNull();
  });

  test("counts tokens per step from usage, so packing k tokens into one frame is seen too", () => {
    // Some engines emit all of a step's accepted tokens in a single SSE frame.
    // Frame gaps then look perfectly even; only usage reveals the 3×.
    const profile = analyzeStepProfile(arrivals(20, 1), 60);
    expect(profile.tokensPerStep).toBeCloseTo(3, 2);
    expect(profile.note).toBeNull();
  });

  test("a body that arrived in one read is indeterminate, not one token per step", () => {
    // Buffering proxies and non-streaming mocks deliver every frame at once.
    // There are no steps to see, so claiming "no speculation" would be a lie.
    const profile = analyzeStepProfile(new Array(32).fill(0), 32);
    expect(profile.tokensPerStep).toBeNull();
    expect(profile.note).toMatch(/one read|not individually timed/i);
  });

  test("two big writes are reported as buffered, never as spectacular speculation", () => {
    // The dangerous false positive: 32 tokens in 2 writes computes to 16
    // tokens/step, which no real draft path achieves.
    const profile = analyzeStepProfile([...arrivals(2, 16, 50)], 32);
    expect(profile.tokensPerStep).toBeNull();
    expect(profile.note).toMatch(/buffered/i);
  });

  test("too few frames to profile — says so rather than guessing", () => {
    expect(analyzeStepProfile(arrivals(4, 1), 4).note).toMatch(/too few/i);
  });

  test("no usage means no tokens-per-step, since frames are not tokens", () => {
    expect(analyzeStepProfile(arrivals(24, 1), null).tokensPerStep).toBeNull();
  });

  test("jittery real-world gaps still read as one token per step", () => {
    const times = [0];
    const jitter = [
      24, 27, 22, 26, 25, 23, 28, 24, 25, 26, 22, 27, 25, 24, 26, 23, 25, 27,
      24, 26, 25, 23, 24,
    ];
    for (const g of jitter) times.push(times.at(-1)! + g);
    const profile = analyzeStepProfile(times, times.length);
    expect(profile.tokensPerStep).toBeCloseTo(1, 1);
    expect(profile.note).toBeNull();
  });
});
