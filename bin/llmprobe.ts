#!/usr/bin/env node
import pkg from "../package.json" with { type: "json" };
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

import {
  ADAPTERS,
  buildConformanceTests,
  primarySurface,
} from "../src/conformance/index";
import {
  bearerAuth,
  type ReasoningEffort,
  type SurfaceAdapter,
} from "../src/core/adapter";
import {
  BudgetExceededError,
  TargetUnreachableError,
  EngineClient,
  type RunConfig,
  type RunDepth,
} from "../src/core/client";
import { createContext } from "../src/core/context";
import { detectEngine } from "../src/core/engine-id";
import { pickerModelIds, pickModels } from "../src/core/model-picker";
import type {
  ConformanceResult,
  CreditEntry,
  EvalResult,
  RunReport,
} from "../src/core/outcome";
import {
  authChallenge,
  detectAuthRequirement,
  parseAuthChallenge,
  providerEnvVars,
  resolveApiKey,
  type ResolvedKey,
} from "../src/core/auth";
import {
  detectCatchAll,
  normalizeRoot,
  probeCredits,
  probeEndpoint,
} from "../src/core/probe";
import {
  detectReasoning,
  REASONING_HEADROOM,
  resolveReasoning,
} from "../src/core/reasoning";
import { CREDITS, FEATURES, SURFACES } from "../src/core/registry";
import { paletteFor } from "../src/core/report/colors";
import { resolveUploadUrl, uploadReport } from "../src/core/upload";
import {
  autoLabel,
  engineSettingsSummary,
  fetchEngineSettings,
} from "../src/core/engine-settings";
import {
  buildJsonReport,
  diffBaseline,
  type ReportPhase,
  type ReportRunScope,
  type JsonReport,
} from "../src/core/report/json";
import { renderComparisonHtml } from "../src/core/report/compare";
import { compareFingerprints } from "../src/fidelity/fingerprint";
import { renderHtml } from "../src/core/report/html";
import { slug } from "../src/core/report/card/shared";
import {
  HOME_LIBRARY_DIR,
  ingestReportIntoLibrary,
  isLibraryDir,
  LibraryEmptyError,
  syncLibrary,
} from "../src/core/report/card/library";
import { renderMarkdown } from "../src/core/report/markdown";
import { renderReport } from "../src/core/report/terminal";
import {
  buildCoverageEntries,
  type FeatureSupport,
  runConformance,
  runEvals,
} from "../src/core/runner";
import {
  scoreCapability,
  scoreConformance,
  scoreCoverage,
} from "../src/core/score";
import { runAgentic } from "../src/agentic/index";
import { SAMPLING_PRESETS, parseRungs, runBenchmark } from "../src/bench/index";
import { describeConcurrent } from "../src/bench/stats";
import { runFidelity, runKldFingerprint } from "../src/fidelity/index";
import { KLD_8CAT_TOKENS, type KldSuite } from "../src/fidelity/kld-prompts";
import { FINGERPRINT_TOKENS } from "../src/fidelity/fingerprint";
import {
  DEFAULT_MAX_TOKENS,
  casesForSuite,
  type ReasoningSuite,
  runReasoning,
} from "../src/reasoning/index";
import { ALL_EVALS } from "../src/evals/index";

import { runLanguage } from "../src/language/index";

interface Args {
  languageOnly?: boolean;
  target?: string;
  apiKey?: string;
  model?: string;
  depth: RunDepth;
  json: boolean;
  markdown: boolean;
  /** Performance benchmark; on by default, --no-bench turns it off. */
  bench: boolean;
  /** Run the benchmark and nothing else — no conformance, evals, agentic or fidelity. */
  benchOnly: boolean;
  /** Named --sampling preset for the benchmark; absent means greedy (temperature 0). */
  sampling?: string;
  /** Reasoning accuracy eval (GPQA / SuperGPQA / AIME / COMPSEC subsets); opt-in. */
  eval: boolean;
  /** core (default, 12B floor) or hard (MMLU-Pro / OlympiadBench / LiveBench / Juliet, for big models). */
  evalSuite: ReasoningSuite;
  /** Run the reasoning eval and nothing else. */
  evalOnly: boolean;
  /** Run only KLD logprob fingerprint collection (defaults to --kld-suite 8cat). */
  kldOnly: boolean;
  /** Prompt suite for logprob fingerprinting: default (3 determinism) or 8cat (16 prompts across 8 domains). */
  kldSuite?: KldSuite;
  /** Per-prompt token cap for KLD fingerprinting. */
  kldTokens?: number;
  /** First N questions only. */
  evalQuestions?: number;
  /** Comma list of 1-based question numbers or ids. */
  evalCases?: string;
  /** Generation cap per question (default 16000). */
  /** Unset: each question's own cap (hard suite), else 16000. */
  evalMaxTokens?: number;
  /**
   * --reasoning: effort sent on every eval and bench request. CLI "off" is
   * stored as "none" (the spec's explicit disable); "default" sends nothing.
   */
  reasoning: ReasoningEffort | "default";
  /** Questions / eval samples in flight at once (default 1 = sequential). */
  concurrency?: number;
  /** --rungs: context-ladder sizes to run instead of the depth's ladder. */
  rungs?: number[];
  /** --runs: measured runs per scenario and rung (after the warmup). */
  runs?: number;
  /** --seed: deterministic per-request cache-bust tags for A/B comparisons. */
  seed?: string;
  timeoutSec: number;
  budget?: number;
  baseline?: string;
  /** Free-text note recorded with the run. */
  label?: string;
  save?: string;
  /** Export a standalone report card to this path. No library side effects. */
  html?: string;
  /** Skip recording this run in the library. */
  noSave: boolean;
  /** Post the JSON report to the llmprobe server. */
  upload: boolean;
  /** Server base URL for --upload; falls back to LLMPROBE_UPLOAD_URL. */
  uploadUrl?: string;
  /** Saved JSON reports to post to the server instead of probing. */
  uploadFiles?: string[];
  /** `--library` given with no directory: act on the home library. */
  libraryDefault: boolean;
  /** Directory for the model library (index + cards + compare); auto-synced. */
  library?: string;
  /** Saved reports to put side by side instead of probing an engine. */
  compare?: string[];
  /** Open the HTML report in a browser after --html. Opt-in. */
  open: boolean;
  noColor: boolean;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    depth: "default",
    json: false,
    markdown: false,
    bench: true,
    benchOnly: false,
    eval: false,
    evalOnly: false,
    kldOnly: false,
    evalSuite: "core",
    reasoning: "medium",
    timeoutSec: 60,
    noSave: false,
    upload: false,
    libraryDefault: false,
    open: false,
    noColor: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;

    /**
     * Consume this flag's value, refusing to eat the next flag.
     *
     * `--html --quick` used to bind "--quick" as a filename and silently drop
     * the depth, turning a quick probe into a full one — on a paid endpoint,
     * money spent on a run nobody asked for.
     */
    const value = (): string => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("-")) {
        console.error(`${arg} needs a value`);
        process.exit(1);
      }
      return argv[++i]!;
    };

    const numberValue = (): number => {
      const raw = value();
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) {
        console.error(`${arg} needs a positive number, got "${raw}"`);
        process.exit(1);
      }
      return n;
    };

    switch (arg) {
      case "-k":
      case "--api-key":
        args.apiKey = value();
        break;
      case "-m":
      case "--model":
        args.model = value();
        break;
      case "--quick":
        args.depth = "quick";
        break;
      case "--full":
        args.depth = "full";
        break;
      case "--json":
        args.json = true;
        break;
      case "--markdown":
        args.markdown = true;
        break;
      case "--no-bench":
        args.bench = false;
        break;
      case "--bench-only":
        args.bench = true;
        args.benchOnly = true;
        break;
      case "--language-only":
        args.languageOnly = true;
        break;
      case "--eval":
        args.eval = true;
        break;
      case "--eval-only":
        args.eval = true;
        args.evalOnly = true;
        args.bench = false;
        break;
      case "--kld-only":
        args.kldOnly = true;
        args.bench = false;
        break;
      case "--kld-suite": {
        const suite = value();
        if (suite !== "default" && suite !== "8cat") {
          console.error("--kld-suite must be default or 8cat");
          process.exit(2);
        }
        args.kldSuite = suite;
        break;
      }
      case "--kld-tokens":
        args.kldTokens = Number(value());
        if (!Number.isInteger(args.kldTokens) || args.kldTokens < 1) {
          console.error("--kld-tokens needs a positive integer");
          process.exit(1);
        }
        break;
      case "--eval-suite": {
        const suite = value();
        if (suite !== "core" && suite !== "hard" && suite !== "code") {
          console.error("--eval-suite must be core, hard or code");
          process.exit(2);
        }
        args.evalSuite = suite;
        break;
      }
      case "--eval-questions":
        args.evalQuestions = Number(value());
        if (!Number.isInteger(args.evalQuestions) || args.evalQuestions < 1) {
          console.error("--eval-questions needs a positive integer");
          process.exit(1);
        }
        break;
      case "--eval-cases":
        args.evalCases = value();
        break;
      case "--eval-max-tokens":
        args.evalMaxTokens = Number(value());
        if (!Number.isInteger(args.evalMaxTokens) || args.evalMaxTokens < 1) {
          console.error("--eval-max-tokens needs a positive integer");
          process.exit(1);
        }
        break;
      case "--reasoning": {
        const effort = value();
        if (effort === "" || effort === "none") {
          console.error(
            "--reasoning needs off, low, medium, high, default, or a vendor level like xhigh",
          );
          process.exit(2);
        }
        args.reasoning = effort === "off" ? "none" : effort;
        break;
      }
      case "--concurrency": {
        const n = numberValue();
        if (!Number.isInteger(n) || n < 1) {
          console.error(`--concurrency needs a positive integer, got ${n}`);
          process.exit(1);
        }
        args.concurrency = n;
        break;
      }
      case "--sampling": {
        const preset = value();
        if (!(preset in SAMPLING_PRESETS)) {
          console.error(
            `--sampling needs one of: ${Object.keys(SAMPLING_PRESETS).join(", ")}`,
          );
          process.exit(1);
        }
        args.sampling = preset;
        break;
      }
      case "--rungs":
        try {
          args.rungs = parseRungs(value());
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }
        break;
      case "--runs": {
        const n = numberValue();
        if (!Number.isInteger(n)) {
          console.error(`--runs needs a whole number, got ${n}`);
          process.exit(1);
        }
        args.runs = n;
        break;
      }
      case "--seed": {
        const s = value().trim();
        if (!s) {
          console.error("--seed needs a non-empty value");
          process.exit(1);
        }
        args.seed = s;
        break;
      }
      case "--timeout":
        args.timeoutSec = numberValue();
        break;
      case "--budget":
        args.budget = numberValue();
        break;
      case "--baseline":
        args.baseline = value();
        break;
      case "--label":
        args.label = value();
        break;
      case "--save":
        args.save = value();
        break;
      case "--html":
        args.html = value();
        break;
      case "--library": {
        // Bare --library means the home library; with a path it picks another.
        const v = argv[i + 1];
        if (v === undefined || v.startsWith("-")) {
          args.libraryDefault = true;
        } else {
          args.library = value();
        }
        break;
      }
      case "--upload": {
        args.upload = true;
        const v = argv[i + 1];
        if (v !== undefined && !v.startsWith("-")) args.uploadUrl = value();
        break;
      }
      case "--upload-file": {
        const files: string[] = [];
        while (i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) {
          files.push(argv[++i]!);
        }
        if (files.length === 0) {
          console.error("--upload-file needs at least one saved JSON report");
          process.exit(1);
        }
        args.uploadFiles = files;
        break;
      }
      case "--no-save":
        args.noSave = true;
        break;
      case "--open":
        args.open = true;
        break;
      case "--compare": {
        // Variadic: everything up to the next flag. Comparing two files is the
        // common case and `--compare a.json b.json` is how people will type it.
        const files: string[] = [];
        while (i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) {
          files.push(argv[++i]!);
        }
        args.compare = files;
        break;
      }
      case "--no-color":
        args.noColor = true;
        break;
      case "-h":
      case "--help":
        args.help = true;
        break;
      case "-v":
      case "--version":
        args.version = true;
        break;
      default:
        if (arg.startsWith("-")) {
          console.error(`unknown option: ${arg} (see --help)`);
          process.exit(2);
        }
        if (!args.target) args.target = arg;
    }
  }

  return args;
}

/**
 * A test slower than this gets its wall clock printed beside the tick. Most
 * finish in well under a second, so the ones that don't are worth naming —
 * usually an engine that thinks before every answer, or a cold prefill.
 */
const SLOW_TEST_MS = 3_000;

/** Control-flow marker for --bench-only / --eval-only: leave the scored phases unrun. */
class SkipToBench extends Error {}

/** 16384 → "16.4k". Matches how the report's context table reads. */
const fmtTokens = (n: number): string =>
  n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n);

const fmtCount = (n: number): string => n.toLocaleString("en-US");

const HELP = `llmprobe v${pkg.version} — LLM engine conformance & capability suite

Usage: llmprobe <base-url> [options]

Probes every standard surface at an OpenAI-compatible endpoint, scores what it
implements, and separately grades the model's capability.

  Coverage     how much of the standard surface exists (Core / Extended / Frontier)
  Conformance  of what IS implemented, how correct is it (MUST assertions only)
  Capability   below floor / capable / strong (deterministic evals, calibrated for 12B+)
  Agentic      multi-step tool tasks in a simulated workspace (harder than the floor);
               --full adds 80 tool-use scenarios against mocked APIs

Every run is recorded in ~/.llmprobe — the model library, with a ranking table
and a report card per run. See --library, --open and --no-save.

Options:
  -k, --api-key <key>   API key (optional for local engines). Falls back to
                        $LLMPROBE_API_KEY, then the provider's own variable
                        for hosted targets (e.g. $OPENROUTER_API_KEY for
                        openrouter.ai, $OPENAI_API_KEY for api.openai.com).
                        A server that answers 401/403 is detected up front and
                        the run stops with the fix instead of charting auth
                        failures
  -m, --model <name>    Model to test (default: interactive picker from
                        /v1/models on a TTY; first model if non-interactive.
                        Required when /v1/models is empty or unreachable).
                        The picker takes a comma list (e.g. 1,3,5) and runs
                        each pick in turn, one report card per model
      --quick           Surface probe + core smoke tests only
      --full            Everything, including the slow tests (long context,
                        caching) and the tool-use scenarios
      --no-bench        Skip the performance benchmark (decode tok/s, TTFT,
                        prefill, MTP/speculative probe), which runs by default
      --bench-only      Run only the benchmark — no conformance, evals, agentic
                        or fidelity. Surface discovery still runs; it is free.
      --language-only   Collect 100 multilingual responses for offline review (12 languages).
                        Requires --model and --save (new JSONL file). Defaults: concurrency 4,
                        max output 500, greedy sampling, thinking off. Uses --concurrency,
                        --eval-max-tokens and --timeout. Separate from scored probe reports.
      --eval            Reasoning accuracy: 92 questions from GPQA Diamond,
                        SuperGPQA, AIME 2025 and COMPSEC (informational, never
                        scored). Expensive on a thinking model: up to
                        --eval-max-tokens per question
      --eval-only       Run only the reasoning eval (surface discovery still runs)
      --eval-suite <s>  core (default), hard or code. hard: 50 questions from
                        MMLU-Pro, OlympiadBench, LiveBench and NIST Juliet,
                        meant for large models. code: 100 JavaScript functions
                        from HumanEval and MBPP, graded by running the tests.
                        Suites are not comparable to each other
      --eval-questions <n>  First n questions only
      --eval-cases <list>   Only these questions: 1-based numbers, ids, or a source
                        (gpqa, supergpqa, aime, compsec, mmlupro, olympiad,
                        livebench, juliet, humaneval, mbpp), e.g. 1,5,9 or aime.
                        Sources and ids work from any suite; numbers index the
                        --eval-suite deck
      --eval-max-tokens <n> Generation cap per question (default: 16000, or the
                        question's own cap in the hard suite)
      --kld-only        Collect only the logprob fingerprint for --compare KLD
                        checks (skips conformance, evals, agentic, cloze battery
                        and benchmark; defaults to --kld-suite 8cat)
      --kld-suite <s>   Prompt suite for logprob fingerprinting: default (3 short
                        determinism prompts, ~120 tokens) or 8cat (16 prompts
                        across 8 categories: code, math, reasoning, design,
                        wikitext, multilingual, story, stem)
      --kld-tokens <n>  Per-prompt token cap for KLD fingerprinting (default: 64
                        for default suite, 128 for 8cat)
      --reasoning <e>   Thinking effort sent with every request of the run, in
                        the surface's own vocabulary: off, low, medium
                        (default), high, or a vendor level such as xhigh,
                        passed through as-is. "off" sends the spec's explicit
                        disable (reasoning_effort none / thinking disabled),
                        falling back to enable_thinking: false when the engine
                        ignores it; "default" sends nothing, so the engine runs
                        at its own setting. Engines that reject the param fall
                        back to their default and the report says so
      --concurrency <n> Questions / eval samples in flight at once (default: 1).
                        Speeds up --eval on engines that serve in parallel.
                        In the benchmark, each timed scenario (decode, prefill,
                        speculative) and context rung also runs once as a burst
                        of n streams, after its serial runs
      --sampling <p>    Sampling preset for benchmark and eval requests, to check the
                        engine off the greedy path. Not comparable to greedy
                        runs; the report says so. One of:
                          precise    t=0.2, top_p 0.9
                          balanced   t=0.7, top_p 0.95
                          creative   t=1.0, top_p 0.95
                        Default: greedy (t=0)
      --rungs <list>    Context-ladder sizes to run, e.g. 8k,16k or 32,64.
                        Any size, on or off the default ladder (128k, 320k).
                        Replaces the default (512-16k) or --full (512-64k)
      --runs <n>        Measured runs per scenario and per rung, after the
                        warmup. Default: 3 (context rungs: 1, or 3 at --full)
      --seed <tag>      Derive per-request cache-bust tags deterministically so
                        two fresh engines see byte-identical prompts for A/B runs
      --json            Machine-readable output (also the baseline format)
      --markdown        README-ready report with badges
      --label <text>    Note recorded with the run and shown in the report and
                        library, e.g. "qwen4 with kv8". Default on mlx-serve:
                        the non-default server settings, e.g. "kv8 mtp-off"
      --baseline <f>    Diff against a saved run and flag regressions
      --save <f>        Write the JSON report to a file
      --html <f>        Export a standalone report card to this path
      --library [dir]   Use a different library than ~/.llmprobe. With no
                        target URL, rebuilds the library without probing
      --upload [url]    Post the JSON report to an llmprobe server. Default:
                        $LLMPROBE_UPLOAD_URL or https://llmprobe.deploy.dalcu.com.
                        Auth via $LLMPROBE_UPLOAD_TOKEN. Needs a benchmark
      --upload-file <f...>  Post saved --save reports instead of probing.
                        Server URL from --upload <url> or the same defaults
      --no-save         Do not record this run in the library
      --open            Open the report card (or the library, with --library)
      --compare <f...>  Interactive compare workbench from saved --save reports
                        instead of probing. Pick models per column;
                        sticky freeze header while scrolling. Also prints
                        top-1 agreement and KL divergence of every run
                        against the first (same model weights only).
      --budget <n>      Hard ceiling on total tokens (paid endpoints)
      --timeout <sec>   Per-request timeout (default: 60; benchmark and --eval requests are
                        never timed out — a cold prefill takes what it takes)
      --no-color        Disable ANSI colour
  -v, --version         Print the llmprobe version
  -h, --help            Show this help

Examples:
  llmprobe localhost:8080                      # llama.cpp
  llmprobe localhost:1234/v1                   # LM Studio
  llmprobe localhost:11434/v1                  # Ollama
  llmprobe localhost:11234                     # mlx-serve
  llmprobe https://openrouter.ai/api/v1 -k $OPENROUTER_API_KEY
  llmprobe localhost:8080 --save baselines/llama-cpp.json
  llmprobe localhost:8080 --baseline baselines/llama-cpp.json
  llmprobe localhost:8080 --open                   # probe, open the card
  llmprobe localhost:8080 --html runs/my-run.html  # also export a card here
  llmprobe localhost:8080 --library runs/lib       # record in a project library
  llmprobe --library --open                        # open ~/.llmprobe
  llmprobe --library runs/lib                      # rebuild, no probing
  llmprobe --compare a.json b.json c.json --html compare.html
  llmprobe --compare before.json after.json        # KLD/top-1 drift check
  llmprobe localhost:8080 --kld-only --save kld.json  # 16-prompt 8-category KLD fingerprint
  llmprobe localhost:8080 --kld-suite 8cat --save run.json  # full probe with 8cat fingerprint
  llmprobe --upload-file runs/*.json               # archive older runs
  llmprobe localhost:8080 --bench-only --rungs 4k,32k,128k --runs 5
  llmprobe localhost:8080 --eval-only              # 92-question core eval
  llmprobe localhost:8080 --eval-only --eval-suite hard --concurrency 4
  llmprobe localhost:8080 --eval-only --eval-cases gpqa,supergpqa,aime,compsec,mmlupro,olympiad,livebench,juliet
  llmprobe localhost:8080 --label "qwen4 with kv8" # note it in the library
`;

/** Open a local HTML file in the default browser (best-effort). */
function openInBrowser(filePath: string): void {
  const abs = resolve(filePath);
  const fileUrl = pathToFileURL(abs).href;
  // spawn, not execFile: detached + unref is what lets the CLI exit without
  // waiting on the browser, and execFile has no such option.
  const [cmd, cmdArgs] =
    process.platform === "darwin"
      ? // Prefer file:// URL so Finder/browser handoff is reliable.
        ["open", [fileUrl]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", fileUrl]]
        : ["xdg-open", [fileUrl]];
  try {
    const child = spawn(cmd as string, cmdArgs as string[], {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Non-fatal: CI / headless environments may lack a browser opener.
  }
}

/**
 * Print why a server refused us and how to supply the key. Detection is only
 * useful if the fix is in the same breath as the failure.
 */
function reportAuthFailure(
  c: ReturnType<typeof paletteFor>,
  root: string,
  where: string,
  challenge: { status: number; header?: string },
  resolved: ResolvedKey,
): void {
  const parsed = parseAuthChallenge(challenge.header);
  const detail = [
    `HTTP ${challenge.status}`,
    ...(parsed.scheme ? [`WWW-Authenticate: ${parsed.scheme}`] : []),
    ...(parsed.realm ? [`realm "${parsed.realm}"`] : []),
  ].join(" · ");
  const target = `${root}${where}`;

  if (resolved.key) {
    const origin =
      resolved.source === "flag" ? "--api-key" : `$${resolved.source}`;
    console.error(
      `${c.red("Error:")} the API key was rejected — ${target} answered ${detail}.`,
    );
    console.error(
      c.gray(`  Key came from ${origin}. Check it, or override with -k.`),
    );
    return;
  }

  console.error(
    `${c.red("Error:")} ${root} requires authentication — ${target} answered ${detail}.`,
  );
  console.error(
    c.gray(
      "  Pass a key: llmprobe <target> -k <key>, or set LLMPROBE_API_KEY.",
    ),
  );
  const candidates = providerEnvVars(root);
  if (candidates.length > 0) {
    console.error(
      c.gray(
        `  ${candidates.map((name) => `$${name}`).join(", ")} is read from the environment too.`,
      ),
    );
  }
}

/**
 * Top-1 agreement and KL divergence of every run against the first, from the
 * logprob fingerprints saved in each report. This is the "is the engine still
 * computing the same function" check, so it only means anything when the runs
 * share model weights — a different quant is *expected* to move it.
 */
function logFingerprintDeltas(
  inputs: Array<{ label: string; report: JsonReport }>,
  c: ReturnType<typeof paletteFor>,
): void {
  const ref = inputs[0]!;
  const refPrint = ref.report.fingerprint ?? ref.report.fidelity?.fingerprint;
  if (!refPrint) {
    console.log(
      c.gray("no logprob fingerprint in the first report — skipping KLD/top-1"),
    );
    return;
  }
  const suiteNote = refPrint.suite ? ` · ${refPrint.suite}` : "";
  console.log(
    c.gray(`logprob agreement vs ${ref.label} (reference)${suiteNote}`),
  );
  for (const input of inputs.slice(1)) {
    const candPrint =
      input.report.fingerprint ?? input.report.fidelity?.fingerprint;
    const delta = candPrint ? compareFingerprints(refPrint, candPrint) : null;
    if (!delta) {
      console.log(`  ${input.label}  ${c.gray("no comparable fingerprint")}`);
      continue;
    }
    const split = delta.prompts
      .filter((p) => p.divergedAt !== null)
      .map((p) => `${p.id}@${p.divergedAt}`);
    console.log(
      `  ${input.label}  top-1 ${delta.top1Pct.toFixed(1)}% · KLD mean ${delta.meanKld.toFixed(4)} max ${delta.maxKld.toFixed(3)} nats · ` +
        `${delta.identicalPaths}/${delta.prompts.length} greedy paths identical (${delta.compared} tok)` +
        (split.length > 0 ? ` · diverged ${split.join(", ")}` : ""),
    );
    if (delta.categories && delta.categories.length > 0) {
      const width = Math.max(
        ...delta.categories.map((cat) => cat.category.length),
      );
      for (const cat of delta.categories) {
        console.log(
          c.gray(
            `    ${cat.category.padEnd(width + 2)}top-1 ${cat.top1Pct.toFixed(1).padStart(5)}% · ` +
              `KLD mean ${cat.meanKld.toFixed(4)} max ${cat.maxKld.toFixed(3)} · ` +
              `${cat.identicalPaths}/${cat.prompts} identical (${cat.compared} tok)`,
          ),
        );
      }
    }
    if (delta.skippedSurface && delta.skippedSurface.length > 0) {
      console.log(
        c.gray(
          `    skipped (different surface): ${delta.skippedSurface.join(", ")}`,
        ),
      );
    }
  }
}

/**
 * Build one page from several saved runs. Probes nothing — the reports already
 * on disk are the whole input, so a comparison costs no tokens and no engine.
 */
function runComparison(args: Args): void {
  const files = args.compare ?? [];
  const c = paletteFor(!args.noColor);

  if (files.length < 2) {
    console.error("--compare needs at least two saved JSON reports");
    process.exit(1);
  }
  // Defaults into the library so `--compare a.json b.json` just works.
  const outPath = args.html ?? join(HOME_LIBRARY_DIR, "compare.html");

  const loaded = files.map((file) => {
    let report: JsonReport;
    try {
      report = JSON.parse(readFileSync(file, "utf8")) as JsonReport;
    } catch (err) {
      console.error(
        `could not read ${file}: ${err instanceof Error ? err.message : err}`,
      );
      process.exit(1);
    }
    if (!report?.target || !report?.coverage) {
      console.error(`${file} is not an llmprobe --save report`);
      process.exit(1);
    }
    return { file, report };
  });

  // Prefer the model name; fall back through engine to the filename. Two runs
  // of the same model get the filename appended so the legend stays readable.
  const base = loaded.map(
    ({ file, report }) =>
      report.target.model || report.target.engine || basename(file, ".json"),
  );
  const inputs = loaded.map(({ file, report }, i) => ({
    label:
      base.filter((b) => b === base[i]).length > 1
        ? `${base[i]} (${basename(file, ".json")})`
        : base[i]!,
    report,
  }));

  logFingerprintDeltas(inputs, c);

  const htmlDir = dirname(resolve(outPath));
  mkdirSync(htmlDir, { recursive: true });
  const libraryHref = isLibraryDir(htmlDir) ? "index.html" : null;
  writeFileSync(outPath, renderComparisonHtml(inputs, { libraryHref }));
  console.log(
    `${c.gray("comparison of")} ${inputs.length} ${c.gray("runs →")} ${outPath}`,
  );
  if (libraryHref) {
    console.log(`${c.gray("  library →")} ${join(htmlDir, "index.html")}`);
  }
}

function logLibrarySync(
  c: ReturnType<typeof paletteFor>,
  result: ReturnType<typeof syncLibrary>,
  extra?: { ingested?: string },
): void {
  console.log(
    `${c.gray("library")} ${result.runs} model${result.runs === 1 ? "" : "s"} ${c.gray("→")} ${result.dir}`,
  );
  if (extra?.ingested) {
    console.log(`${c.gray("  ingested →")} ${extra.ingested}`);
  }
  if (result.models.length > 0 && result.models.length <= 12) {
    console.log(`${c.gray("  models →")} ${result.models.join(", ")}`);
  }
  console.log(`${c.gray("  index →")} ${result.indexPath}`);
  console.log(`${c.gray("  compare →")} ${result.comparePath}`);
  console.log(
    `${c.gray("  cards →")} ${result.cardPaths.length} report card${result.cardPaths.length === 1 ? "" : "s"}`,
  );
}

/** Everything the per-model probe needs that discovery already worked out. */
interface ProbeShared {
  args: Args;
  root: string;
  baseUrl: string;
  apiKey: string;
  present: Set<string>;
  credits: CreditEntry[];
  adapterById: Map<string, SurfaceAdapter>;
  evalSurface: string | null;
  serverHeader: string | null;
  /** First non-empty `owned_by` from /v1/models — second engine-id signal. */
  ownedBy: string | null;
  c: ReturnType<typeof paletteFor>;
  log: (line?: string) => void;
  quiet: boolean;
  /** Several models were picked, so per-run output files need distinct names. */
  multi: boolean;
}

interface ProbeOutcome {
  /** Set when the target stopped answering; every score is partial. */
  incomplete: string | null;
  regressed: boolean;
  budgetHit: boolean;
  engineFailed: boolean;
  /** Report card written for this run, if any. */
  card: string | null;
  libraryIndex: string | null;
}

/** runs/probe.html + "qwen3-8b" → runs/probe-qwen3-8b.html */
function perModelPath(path: string, model: string, multi: boolean): string {
  if (!multi) return path;
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  return join(dirname(path), `${stem}-${slug(model)}${ext}`);
}

/**
 * One model, end to end: conformance, capability, agentic, fidelity, benchmark,
 * then every requested output. Surface discovery is shared and already done —
 * probing four models on one endpoint maps it once, not four times.
 */
async function probeModel(
  model: string,
  startedAt: number,
  shared: ProbeShared,
): Promise<ProbeOutcome> {
  const {
    args,
    root,
    baseUrl,
    apiKey,
    present,
    credits,
    adapterById,
    evalSurface,
    serverHeader,
    ownedBy,
    c,
    log,
    quiet,
    multi,
  } = shared;

  const baseConfig: RunConfig = {
    baseUrl,
    apiKey,
    model,
    timeoutMs: args.timeoutSec * 1000,
    depth: args.depth,
    budgetTokens: args.budget,
    reasoningHeadroom: 0,
    ...(args.sampling
      ? { benchSampling: SAMPLING_PRESETS[args.sampling] }
      : {}),
    ...(args.reasoning !== "default"
      ? { reasoningEffort: args.reasoning }
      : {}),
    ...(args.rungs ? { benchRungs: args.rungs } : {}),
    ...(args.runs !== undefined ? { benchRuns: args.runs } : {}),
    ...(args.seed !== undefined ? { benchSeed: args.seed } : {}),
    ...((args.concurrency ?? 1) > 1 ? { benchStreams: args.concurrency } : {}),
  };

  const client = new EngineClient(baseConfig);

  // Reasoning models spend their whole budget thinking and return empty content
  // if we cap them tightly. Detect that once, or the capability card measures
  // our token budget rather than the model.
  const thinks = evalSurface
    ? await detectReasoning(client, adapterById.get(evalSurface)!, baseConfig)
    : false;

  // Settle --reasoning once for every stage: a strict engine 400s the param
  // and the run goes bare; `off` on an engine that ignores the spec disable
  // falls back to the vendor toggle. Either way the banner and report say so.
  const setup = evalSurface
    ? await resolveReasoning(client, adapterById.get(evalSurface)!, baseConfig)
    : { reasoningEffortRejected: false };

  const effectiveKldSuite: KldSuite =
    args.kldSuite ?? (args.kldOnly ? "8cat" : "default");

  // When running the 8cat KLD suite on a thinking model at a non-off effort,
  // also check how to turn thinking off so `mode: "nothink"` prompts don't
  // silently think on engines that require the vendor toggle.
  let thinkingOff = setup.thinkingOff;
  if (
    effectiveKldSuite === "8cat" &&
    thinks &&
    evalSurface &&
    !setup.reasoningEffortRejected &&
    thinkingOff === undefined &&
    args.reasoning !== "default"
  ) {
    const offProbe = await resolveReasoning(
      client,
      adapterById.get(evalSurface)!,
      { ...baseConfig, reasoningEffort: "none" },
    );
    thinkingOff = offProbe.thinkingOff;
  }

  const config: RunConfig = {
    ...baseConfig,
    reasoningHeadroom: thinks ? REASONING_HEADROOM : 0,
    reasoningEffort: undefined,
    ...setup,
    ...(thinkingOff !== undefined ? { thinkingOff } : {}),
  };

  const ctx = createContext({
    config,
    client,
    adapters: adapterById,
    present,
    evalSurface,
  });

  const engine = detectEngine(serverHeader, ownedBy);
  const readSettings = () =>
    engine === "mlx-serve"
      ? fetchEngineSettings(root, model, bearerAuth(baseConfig))
      : Promise.resolve(undefined);
  const settingsAtStart = await readSettings();

  log();
  log(
    `${c.gray("model:")} ${model}   ${c.gray("depth:")} ${args.depth}${
      thinks
        ? c.gray(`   reasoning model — +${REASONING_HEADROOM} token headroom`)
        : ""
    }`,
  );
  if (settingsAtStart) {
    log(`${c.gray("engine:")} ${engineSettingsSummary(settingsAtStart)}`);
  }
  {
    const { thinkingOff } = setup;
    const thinkingLine = !thinks
      ? "model does not think"
      : setup.reasoningEffortRejected
        ? c.yellow("engine default (effort param rejected with HTTP 400)")
        : thinkingOff === "spec"
          ? "off (reasoning_effort none honoured)"
          : thinkingOff === "vendor"
            ? c.yellow(
                "off via enable_thinking: false (engine ignored the spec disable)",
              )
            : thinkingOff === "stuck"
              ? c.yellow(
                  "ON — engine ignored both disables; not a non-thinking run",
                )
              : args.reasoning === "default"
                ? "engine default"
                : "on";
    const sampling = args.sampling
      ? `${args.sampling} (temperature ${SAMPLING_PRESETS[args.sampling]!.temperature}, top_p ${SAMPLING_PRESETS[args.sampling]!.topP})`
      : "greedy (temperature 0)";
    const rows = [
      ["thinking", thinkingLine],
      ["reasoning", args.reasoning === "none" ? "off" : args.reasoning],
      ["sampling", sampling],
      ["concurrency", String(args.concurrency ?? 1)],
      ...(args.kldOnly || args.kldSuite || args.kldTokens !== undefined
        ? [
            [
              "kld",
              `${effectiveKldSuite} (${args.kldTokens ?? (effectiveKldSuite === "8cat" ? KLD_8CAT_TOKENS : FINGERPRINT_TOKENS)} tok/prompt)`,
            ],
          ]
        : []),
      ...(args.bench
        ? [
            [
              "rungs",
              args.rungs
                ? args.rungs.map(fmtTokens).join(", ")
                : `${args.depth} ladder`,
            ],
            ["runs", `warmup + ${args.runs ?? 3} per scenario`],
            ...(args.seed !== undefined ? [["seed", args.seed]] : []),
          ]
        : []),
    ];
    for (const [k, v] of rows) log(`  ${c.gray(`${k}:`.padEnd(13))}${v}`);
  }
  log();

  // ── 3. Conformance, then 4. capability ──────────────────────────────────

  let conformanceResults: ConformanceResult[] = [];
  let evalResults: EvalResult[] = [];
  let featureSupport: FeatureSupport = new Map();
  let unprobed = new Set<string>();
  /** Credits the tests themselves earned — the endpoint probes ran before this. */
  let testCredits: CreditEntry[] = [];
  let budgetHit = false;
  /** Set when the target stopped answering — everything after it is partial. */
  let incomplete: string | null = null;
  const onlyMode = args.benchOnly || args.evalOnly || args.kldOnly;
  const onlyReason = args.evalOnly
    ? "eval-only run"
    : args.kldOnly
      ? "kld-only run"
      : "benchmark-only run";

  // --bench-only skips straight to the benchmark. Surface discovery above
  // already ran, because it costs nothing and the benchmark needs to know which
  // chat-shaped surface to measure through.
  try {
    if (onlyMode) throw new SkipToBench();
    const run = await runConformance(
      buildConformanceTests(present),
      ctx,
      (result) => {
        if (result.outcome === "unsupported" || result.outcome === "skipped") {
          return;
        }

        const icon =
          result.outcome === "pass"
            ? c.green("✓")
            : result.outcome === "fail" || result.outcome === "unreachable"
              ? c.red("✗")
              : c.yellow("?");
        // Only the slow ones carry a time. Stamping all 267 lines would bury
        // the outliers, and the outliers are the entire reason to look.
        const took =
          result.durationMs !== undefined && result.durationMs >= SLOW_TEST_MS
            ? c.gray(`  ${(result.durationMs / 1000).toFixed(1)}s`)
            : "";
        log(`  ${icon} ${result.name}${took}`);

        if (result.outcome === "fail") {
          const failures = result.assertions.filter(
            (a) => !a.passed && a.severity === "MUST",
          );
          for (const failure of failures) {
            log(
              `      ${c.red("→")} ${c.gray(failure.message ?? failure.label)}`,
            );
          }
        }
        if (result.outcome === "inconclusive") {
          log(`      ${c.yellow("→")} ${c.gray(result.reason ?? "")}`);
        }
        if (result.outcome === "unreachable") {
          log(`      ${c.red("→")} ${c.gray(result.reason ?? "no answer")}`);
        }
      },
    );

    conformanceResults = run.results;
    featureSupport = run.featureSupport;
    unprobed = run.unprobed;
    testCredits = run.credits;

    if (run.unreachable) {
      const { after, notRun, reason } = run.unreachable;
      incomplete = `target became unreachable after "${after}" — ${notRun} ${notRun === 1 ? "check" : "checks"} not run (${reason})`;
      log();
      log(`${c.red("✗")} target became unreachable after ${c.bold(after)}`);
      log(`  ${c.gray(reason)}`);
      log(
        `  ${c.gray(`${notRun} ${notRun === 1 ? "check" : "checks"} not run. Scores below are partial.`)}`,
      );
    }

    if (!incomplete && args.depth !== "quick") {
      log();
      evalResults = await runEvals(
        ALL_EVALS,
        ctx,
        featureSupport,
        (result) => {
          if (result.outcome) return;
          const passed = result.samples.filter((s) => s.passed).length;
          const icon =
            passed === result.samples.length
              ? c.green("✓")
              : passed === 0
                ? c.red("✗")
                : c.yellow("~");
          log(
            `  ${icon} ${result.name} ${c.gray(`${passed}/${result.samples.length}`)}`,
          );
        },
        args.concurrency !== undefined
          ? { concurrency: args.concurrency }
          : undefined,
      );
    }
  } catch (err) {
    if (err instanceof SkipToBench) {
      // nothing to do — the phases below are all gated on onlyMode too
    } else if (err instanceof TargetUnreachableError) {
      incomplete = err.message;
      log(`\n${c.red("✗")} ${err.message}`);
      log(`  ${c.gray("run stopped. Scores below are partial.")}`);
    } else if (err instanceof BudgetExceededError) {
      budgetHit = true;
      log(`\n${c.yellow("⚠")} ${err.message} — stopping early.`);
    } else {
      throw err;
    }
  }

  // ── 4b. Agentic — multi-step tool use in a simulated workspace ──────────
  // A harder bar than the capability floor, reported as its own card and never
  // blended into the verdict: a capable model with zero agentic tasks should
  // read as exactly that.

  let agentic: RunReport["agentic"];
  if (
    !budgetHit &&
    !incomplete &&
    !onlyMode &&
    args.depth !== "quick" &&
    ctx.evalSurface
  ) {
    if (featureSupport.get("tools")?.supported === true) {
      log();
      log(
        `${c.gray("agentic (multi-step tool tasks in a simulated workspace)...")}`,
      );
      try {
        agentic = await runAgentic(
          ctx,
          (result) => {
            const icon = result.passed ? c.green("✓") : c.red("✗");
            const steps = c.gray(
              `${result.steps} step${result.steps === 1 ? "" : "s"}`,
            );
            log(`  ${icon} ${result.name} ${steps}`);
            if (!result.passed && result.detail) {
              log(`      ${c.red("→")} ${c.gray(result.detail)}`);
            }
          },
          { concurrency: args.concurrency },
        );
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          budgetHit = true;
          log(`${c.yellow("⚠")} ${err.message}`);
        } else if (err instanceof TargetUnreachableError) {
          incomplete = err.message;
          agentic = undefined;
          log(`${c.red("✗")} ${err.message}`);
        } else {
          log(
            `${c.yellow("⚠")} agentic failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } else {
      log();
      log(
        `${c.gray("agentic skipped — tool calling not available on this engine")}`,
      );
    }
  }

  // ── 4c. Fidelity — how faithfully the engine reproduces the model ───────
  // Scored (a single rankable number) but never gates the exit code: a lossy
  // quant is a legitimate config, not a broken engine. Runs by default; a
  // --quick smoke run skips it.

  let fidelity: RunReport["fidelity"];
  if (
    !budgetHit &&
    !incomplete &&
    !onlyMode &&
    args.depth !== "quick" &&
    ctx.evalSurface
  ) {
    log();
    log(`${c.gray("fidelity (cloze battery + greedy self-consistency)...")}`);

    // Progress updates one line in place per phase (cloze battery, then each
    // greedy prompt), so a slow run stays live without scrolling a counter
    // ladder. Grouped by the label minus its "N/M" tail; a new group starts a
    // fresh line. Piped output gets none of this — the card is all that matters.
    const tty = !quiet && process.stdout.isTTY === true;
    let fidGroup = "";
    const fidProgress = (label: string) => {
      if (!tty) return;
      const group = label.replace(/\s*\d+\/\d+\s*$/, "");
      if (fidGroup && group !== fidGroup) process.stdout.write("\n");
      fidGroup = group;
      process.stdout.write(`\r  ${c.gray(label)}\x1b[K`);
    };
    const endProgress = () => {
      if (tty && fidGroup) process.stdout.write("\n");
    };

    try {
      fidelity =
        (await runFidelity(ctx, thinks, fidProgress, {
          kldSuite: effectiveKldSuite,
          kldTokens: args.kldTokens,
          concurrency: args.concurrency,
        })) ?? undefined;
      endProgress();
    } catch (err) {
      endProgress();
      if (err instanceof BudgetExceededError) {
        budgetHit = true;
        log(`${c.yellow("⚠")} ${err.message}`);
      } else if (err instanceof TargetUnreachableError) {
        incomplete = err.message;
        fidelity = undefined;
        log(`${c.red("✗")} ${err.message}`);
      } else {
        log(
          `${c.yellow("⚠")} fidelity failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // ── 4c-kld. Standalone KLD fingerprint (--kld-only) ────────────────────
  let fingerprint: RunReport["fingerprint"];
  if (args.kldOnly && !budgetHit && !incomplete && ctx.evalSurface) {
    const cap =
      args.kldTokens ??
      (effectiveKldSuite === "8cat" ? KLD_8CAT_TOKENS : FINGERPRINT_TOKENS);
    log();
    log(
      `${c.gray(`kld fingerprint (${effectiveKldSuite} suite, up to ${cap} tokens/prompt)...`)}`,
    );

    const tty = !quiet && process.stdout.isTTY === true;
    let kldProgressShown = false;
    const kldProgress = (label: string) => {
      if (!tty) return;
      kldProgressShown = true;
      process.stdout.write(`\r  ${c.gray(label)}\x1b[K`);
    };
    const endKldProgress = () => {
      if (tty && kldProgressShown) process.stdout.write("\n");
    };

    try {
      fingerprint = await runKldFingerprint(ctx, {
        kldSuite: effectiveKldSuite,
        kldTokens: args.kldTokens,
        concurrency: args.concurrency,
        onProgress: kldProgress,
      });
      endKldProgress();
      if (!fingerprint) {
        log(
          `${c.yellow("⚠")} kld fingerprint skipped — engine exposed no logprobs`,
        );
      }
    } catch (err) {
      endKldProgress();
      if (err instanceof BudgetExceededError) {
        budgetHit = true;
        log(`${c.yellow("⚠")} ${err.message}`);
      } else if (err instanceof TargetUnreachableError) {
        incomplete = err.message;
        fingerprint = undefined;
        log(`${c.red("✗")} ${err.message}`);
      } else {
        log(
          `${c.yellow("⚠")} kld fingerprint failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // ── 4d. Benchmark (opt-in) — informational, never scored ────────────────

  let bench: RunReport["bench"];
  if (args.bench && !budgetHit && !incomplete && ctx.evalSurface) {
    log();
    log(`${c.gray(`benchmarking (warmup + median of ${args.runs ?? 3})...`)}`);
    const benchStart = {
      input: client.usage.inputTokens,
      output: client.usage.outputTokens,
      requests: client.requests,
    };
    try {
      bench =
        (await runBenchmark(
          ctx,
          thinks,
          (label) => log(`  ${c.gray(label)}`),
          // The ladder is the long part — a single 64k rung can run for
          // minutes — so each one reports its numbers as it lands rather than
          // leaving the terminal silent until the whole report prints.
          (point) => {
            const size = `~${fmtTokens(point.inputTokens ?? point.targetTokens)}`;
            if (point.note) {
              log(
                `    ${c.gray(size.padStart(8))}  ${c.yellow(`✗ ${point.note}`)}`,
              );
              return;
            }
            const parts = [
              point.decodeTokPerSec !== null
                ? `${point.decodeTokPerSec} tok/s decode`
                : null,
              point.prefillTokPerSec !== null
                ? `${point.prefillTokPerSec} tok/s prefill`
                : null,
              point.ttftMs !== null
                ? `${(point.ttftMs / 1000).toFixed(1)}s first token`
                : null,
              point.speculative?.tokensPerStep !== null &&
              point.speculative?.tokensPerStep !== undefined
                ? `${point.speculative.tokensPerStep} tok/step`
                : null,
            ].filter(Boolean);
            log(
              `    ${c.bold(size.padStart(8))}  ${c.gray(parts.join(" · "))}`,
            );
            if (point.concurrent) {
              const line = `${" ".repeat(10)}${describeConcurrent(point.concurrent)}`;
              log(
                `    ${point.concurrent.note ? c.yellow(line) : c.gray(line)}`,
              );
            }
          },
          (sample) => {
            const label = sample.label.padEnd(26);
            if (sample.error) {
              log(`  ${c.gray(label)}${c.yellow(sample.error)}`);
            } else if (sample.warmup) {
              // The warmup's number is deliberately thrown away — showing it
              // would invite reading a cold run as a result.
              log(`  ${c.gray(`${label}discarded`)}`);
            } else {
              const value =
                sample.value !== null
                  ? `${Math.round(sample.value * 10) / 10} ${sample.unit}`
                  : "n/a";
              log(`  ${c.gray(label)}${value}`);
            }
          },
        )) ?? undefined;
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        budgetHit = true;
        log(`${c.yellow("⚠")} ${err.message}`);
      } else if (err instanceof TargetUnreachableError) {
        // Half a ladder from a process that has already died is not a slow
        // engine, it is no engine. Publishing those numbers is the whole bug.
        incomplete = err.message;
        bench = undefined;
        log(`${c.red("✗")} ${err.message}`);
        log(
          `  ${c.gray("benchmark discarded — the target stopped answering.")}`,
        );
      } else {
        log(
          `${c.yellow("⚠")} benchmark failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // What the benchmark itself cost. The run footer totals everything; this
    // is the only place the ladder's own bill is visible, and at --full it is
    // most of the run.
    const spent = {
      input: client.usage.inputTokens - benchStart.input,
      output: client.usage.outputTokens - benchStart.output,
      requests: client.requests - benchStart.requests,
    };
    log(
      `  ${c.gray(
        `benchmark used ${fmtCount(spent.input + spent.output)} tokens ` +
          `(${fmtCount(spent.input)} in · ${fmtCount(spent.output)} out) ` +
          `over ${fmtCount(spent.requests)} requests`,
      )}`,
    );
  }

  // ── 4e. Reasoning eval (opt-in) — informational, never scored ───────────

  let reasoning: RunReport["reasoning"];
  if (args.eval && !budgetHit && !incomplete && ctx.evalSurface) {
    const evalCap =
      args.evalMaxTokens ??
      Math.max(
        ...casesForSuite(args.evalSuite).map(
          (tc) => tc.maxTokens ?? DEFAULT_MAX_TOKENS,
        ),
      );
    log();
    log(
      `${c.gray(`reasoning eval, ${args.evalSuite} suite (up to ${fmtCount(evalCap)} tokens per question, reasoning ${args.reasoning === "none" ? "off" : args.reasoning})...`)}`,
    );
    const evalStart = {
      input: client.usage.inputTokens,
      output: client.usage.outputTokens,
    };
    const sampling = args.sampling
      ? SAMPLING_PRESETS[args.sampling]
      : undefined;
    try {
      reasoning = await runReasoning(ctx, {
        suite: args.evalSuite,
        ...(args.evalMaxTokens !== undefined
          ? { maxTokens: args.evalMaxTokens }
          : {}),
        temperature: sampling?.temperature ?? 0,
        ...(sampling?.topP !== undefined ? { topP: sampling.topP } : {}),
        ...(args.reasoning !== "default"
          ? { reasoningAsked: args.reasoning }
          : {}),
        ...(args.evalQuestions !== undefined
          ? { limit: args.evalQuestions }
          : {}),
        ...(args.evalCases !== undefined ? { sequence: args.evalCases } : {}),
        ...(args.concurrency !== undefined
          ? { concurrency: args.concurrency }
          : {}),
        onCase: (r, i, total) => {
          const icon =
            r.status === "passed"
              ? c.green("✓")
              : r.status === "stopped"
                ? c.yellow("…")
                : c.red("✗");
          const tail =
            r.status === "passed"
              ? ""
              : r.status === "error"
                ? c.gray(` ${r.error ?? ""}`)
                : r.status === "stopped"
                  ? c.gray(
                      ` hit ${fmtCount(r.outputTokens ?? 0)}-token cap, no answer${r.got === "?" ? "" : ` (partial: ${r.got})`}, expected ${r.expected}`,
                    )
                  : c.gray(` got ${r.got}, expected ${r.expected}`);
          log(
            `  ${icon} ${c.gray(`${String(i + 1).padStart(3)}/${total}`)} ${r.source} · ${r.title}${tail}`,
          );
        },
      });
      if (reasoning.reasoningEffortRejected) {
        log(
          `  ${c.yellow("⚠")} engine rejected the reasoning effort param; ran at its default`,
        );
      }
      if (reasoning.aborted) {
        if (reasoning.aborted.reason === "budget") {
          budgetHit = true;
          log(`${c.yellow("⚠")} ${reasoning.aborted.message}`);
        } else {
          incomplete = reasoning.aborted.message;
          log(`${c.red("✗")} ${reasoning.aborted.message}`);
        }
        if (reasoning.cases.length === 0) reasoning = undefined;
        else
          log(
            `  ${c.gray(`keeping the ${reasoning.cases.length} answered questions`)}`,
          );
      }
    } catch (err) {
      log(
        `${c.yellow("⚠")} eval failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const spent =
      client.usage.inputTokens -
      evalStart.input +
      (client.usage.outputTokens - evalStart.output);
    log(`  ${c.gray(`eval used ${fmtCount(spent)} tokens`)}`);
  }

  // ── 5. Score and report ─────────────────────────────────────────────────

  const entries = buildCoverageEntries(
    SURFACES,
    present,
    featureSupport,
    // --bench-only never ran a conformance test, so nothing was learned about
    // any feature. Left empty, every one of them would print as "not detected"
    // — a wall of red for checks nobody asked to run.
    onlyMode ? new Set(FEATURES.map((f) => f.id)) : unprobed,
  );

  const settingsAtEnd = await readSettings();
  const engineSettings = settingsAtEnd ?? settingsAtStart;
  const label = args.label ?? autoLabel(engineSettings);
  const settingsChanged =
    !!settingsAtStart &&
    !!settingsAtEnd &&
    JSON.stringify(settingsAtStart) !== JSON.stringify(settingsAtEnd);
  if (settingsChanged) {
    log(
      `${c.yellow("⚠")} engine settings changed during the run: ${engineSettingsSummary(settingsAtStart)} → ${engineSettingsSummary(settingsAtEnd)}`,
    );
  }

  const report: RunReport = {
    target: {
      baseUrl,
      model,
      engine,
      ...(engineSettings ? { engineSettings } : {}),
      ...(settingsChanged ? { engineSettingsChanged: true } : {}),
    },
    ...(incomplete ? { incomplete } : {}),
    coverage: scoreCoverage(entries, [...credits, ...testCredits]),
    conformance: scoreConformance(conformanceResults),
    capability: scoreCapability(evalResults),
    agentic,
    fidelity,
    ...(fingerprint !== undefined ? { fingerprint } : {}),
    bench,
    reasoning,
    usage: { ...client.usage },
    durationMs: Date.now() - startedAt,
  };

  const phase = (
    status: ReportPhase,
    reason?: string,
  ): { status: ReportPhase; reason?: string } => ({ status, reason });
  const runScope: ReportRunScope = {
    depth: args.depth,
    mode: args.evalOnly
      ? "eval-only"
      : args.kldOnly
        ? "kld-only"
        : args.benchOnly
          ? "bench-only"
          : "probe",
    ...(label ? { label } : {}),
    ...(label && !args.label ? { labelAuto: true } : {}),
    startedAt: new Date(startedAt).toISOString(),
    phases: {
      coverage: phase(
        unprobed.size > 0 ? "partial" : "measured",
        unprobed.size > 0
          ? `${unprobed.size} items were not probed`
          : undefined,
      ),
      conformance: phase(
        onlyMode
          ? "not-run"
          : budgetHit
            ? "interrupted"
            : args.depth === "quick"
              ? "partial"
              : conformanceResults.length > 0
                ? "measured"
                : "unavailable",
        onlyMode
          ? onlyReason
          : budgetHit
            ? "token budget exhausted"
            : args.depth === "quick"
              ? "quick depth omits slow conformance checks"
              : conformanceResults.length > 0
                ? undefined
                : "no conformance results",
      ),
      capability: phase(
        onlyMode || args.depth === "quick"
          ? "not-run"
          : budgetHit
            ? "interrupted"
            : evalResults.length > 0
              ? "measured"
              : "unavailable",
        onlyMode
          ? onlyReason
          : args.depth === "quick"
            ? "quick depth omits capability evals"
            : budgetHit
              ? "token budget exhausted"
              : evalResults.length > 0
                ? undefined
                : "no capability evals",
      ),
      agentic: phase(
        agentic
          ? "measured"
          : onlyMode || args.depth === "quick"
            ? "not-run"
            : budgetHit
              ? "interrupted"
              : !ctx.evalSurface ||
                  featureSupport.get("tools")?.supported !== true
                ? "unavailable"
                : "failed",
        agentic
          ? undefined
          : onlyMode
            ? onlyReason
            : args.depth === "quick"
              ? "quick depth omits agentic tasks"
              : budgetHit
                ? "token budget exhausted"
                : !ctx.evalSurface
                  ? "no chat-shaped evaluation surface"
                  : featureSupport.get("tools")?.supported !== true
                    ? "tool calling unavailable"
                    : "agentic phase did not produce a score",
      ),
      fidelity: phase(
        fidelity
          ? "measured"
          : onlyMode || args.depth === "quick"
            ? "not-run"
            : budgetHit
              ? "interrupted"
              : !ctx.evalSurface
                ? "unavailable"
                : "failed",
        fidelity
          ? undefined
          : onlyMode
            ? onlyReason
            : args.depth === "quick"
              ? "quick depth omits fidelity"
              : budgetHit
                ? "token budget exhausted"
                : !ctx.evalSurface
                  ? "no chat-shaped evaluation surface"
                  : "fidelity phase did not produce a score",
      ),
      performance: phase(
        bench
          ? "measured"
          : !args.bench
            ? "not-run"
            : budgetHit
              ? "interrupted"
              : !ctx.evalSurface
                ? "unavailable"
                : "failed",
        bench
          ? undefined
          : !args.bench
            ? "benchmark not requested"
            : budgetHit
              ? "token budget exhausted"
              : !ctx.evalSurface
                ? "no chat-shaped evaluation surface"
                : "benchmark did not produce a report",
      ),
      reasoning: phase(
        reasoning
          ? "measured"
          : !args.eval
            ? "not-run"
            : budgetHit
              ? "interrupted"
              : !ctx.evalSurface
                ? "unavailable"
                : "failed",
        reasoning
          ? undefined
          : !args.eval
            ? "eval not requested"
            : budgetHit
              ? "token budget exhausted"
              : !ctx.evalSurface
                ? "no chat-shaped evaluation surface"
                : "eval did not produce a report",
      ),
    },
    budget: { limitTokens: args.budget, exhausted: budgetHit },
  };

  const json = buildJsonReport(report, {
    entries,
    conformance: conformanceResults,
    evals: evalResults,
    run: runScope,
  });

  let baselineContext: Parameters<typeof renderHtml>[1] | undefined;
  let baselineDiff: ReturnType<typeof diffBaseline> | undefined;
  if (args.baseline) {
    const baseline = JSON.parse(
      readFileSync(args.baseline, "utf8"),
    ) as JsonReport;
    baselineDiff = diffBaseline(baseline, json);
    baselineContext = {
      baseline: {
        label: args.baseline,
        regressions: baselineDiff.regressions.map(
          (item) => `${item.id}: ${item.before} → ${item.after}`,
        ),
        improvements: baselineDiff.improvements.map(
          (item) => `${item.id}: ${item.before} → ${item.after}`,
        ),
      },
    };
  }

  // With several models in one command, one --save path would have every run
  // overwriting the last. Each gets the model's slug appended instead.
  const savePath = args.save
    ? perModelPath(args.save, model, multi)
    : undefined;
  const htmlPath = args.html
    ? perModelPath(args.html, model, multi)
    : undefined;

  if (savePath) {
    mkdirSync(dirname(resolve(savePath)), { recursive: true });
    writeFileSync(savePath, `${JSON.stringify(json, null, 2)}\n`);
    log(`${c.gray("json report →")} ${savePath}`);
  }

  // Every run is recorded, so a library exists without anyone opting in — you
  // cannot compare engines you forgot to save. --no-save skips it.
  const libraryDir = args.noSave ? null : (args.library ?? HOME_LIBRARY_DIR);

  let openedHtml: string | null = null;

  if (libraryDir) {
    const firstRun = !existsSync(libraryDir);
    mkdirSync(libraryDir, { recursive: true });
    // Keep the user's --save basename when it already lives in the library.
    // Otherwise let the library name the file: it keys on model + endpoint, and
    // a model-only name here silently overwrote the other engine's run.
    const preferredFileName =
      savePath && resolve(dirname(savePath)) === resolve(libraryDir)
        ? basename(savePath)
        : undefined;
    const {
      sync,
      jsonPath,
      slug: modelSlug,
    } = ingestReportIntoLibrary(libraryDir, json, { preferredFileName });
    openedHtml = join(libraryDir, `${modelSlug}.html`);

    if (firstRun) {
      log(
        `${c.gray("recording runs in")} ${libraryDir} ${c.gray("— --no-save to skip")}`,
      );
    }
    if (!quiet) {
      logLibrarySync(c, sync, { ingested: `${modelSlug} · ${jsonPath}` });
    }
  }

  // A standalone export: its own file, no ← Library link, nothing else touched.
  if (htmlPath) {
    mkdirSync(dirname(resolve(htmlPath)), { recursive: true });
    writeFileSync(htmlPath, renderHtml(json, baselineContext));
    log(`${c.gray("html report →")} ${htmlPath}`);
    openedHtml = htmlPath;
  }

  if (args.upload) {
    const url = resolveUploadUrl(
      args.uploadUrl,
      process.env.LLMPROBE_UPLOAD_URL,
    );
    try {
      const key = await uploadReport(json, {
        url,
        token: process.env.LLMPROBE_UPLOAD_TOKEN,
      });
      log(`${c.gray("uploaded →")} ${url} ${c.gray(key)}`);
    } catch (err) {
      console.error(c.yellow(`upload skipped — ${(err as Error).message}`));
    }
  }

  if (args.json) {
    console.log(JSON.stringify(json, null, 2));
  } else if (args.markdown) {
    console.log(renderMarkdown(report));
  } else {
    console.log();
    console.log(
      renderReport(report, {
        color: !args.noColor,
        benchOnly: onlyMode,
        ...(label ? { label } : {}),
      }),
    );
  }

  // ── 6. Baseline diff — this is what makes the suite a ratchet ────────────

  let regressed = false;

  if (args.baseline && incomplete) {
    // Diffing a truncated run against a baseline manufactures regressions for
    // every check that never ran.
    console.log();
    console.log(
      c.yellow(
        `Baseline diff skipped — the run did not finish (${incomplete}).`,
      ),
    );
  } else if (args.baseline) {
    const baseline = JSON.parse(
      readFileSync(args.baseline, "utf8"),
    ) as JsonReport;
    const { regressions, improvements } = diffBaseline(baseline, json);
    regressed = regressions.length > 0;

    if (!quiet) {
      console.log();
      if (regressions.length === 0 && improvements.length === 0) {
        console.log(c.gray(`No change against ${args.baseline}.`));
      }
      for (const r of regressions) {
        console.log(`${c.red("REGRESSED")} ${r.id}: ${r.before} → ${r.after}`);
      }
      for (const i of improvements) {
        console.log(
          `${c.green("IMPROVED")}  ${i.id}: ${i.before} → ${i.after}`,
        );
      }
    }
  }

  const engineFailed =
    report.conformance.total > 0 && report.conformance.pct < 100;

  return {
    incomplete,
    regressed,
    budgetHit,
    engineFailed,
    card: openedHtml,
    libraryIndex: libraryDir ? join(libraryDir, "index.html") : null,
  };
}

async function uploadFiles(args: Args, files: string[]): Promise<void> {
  const c = paletteFor(!args.noColor);
  const url = resolveUploadUrl(args.uploadUrl, process.env.LLMPROBE_UPLOAD_URL);
  let failed = 0;
  for (const file of files) {
    try {
      const json = JSON.parse(readFileSync(file, "utf8")) as JsonReport;
      const key = await uploadReport(json, {
        url,
        token: process.env.LLMPROBE_UPLOAD_TOKEN,
      });
      console.log(`${c.gray("uploaded →")} ${file} ${c.gray(key)}`);
    } catch (err) {
      failed += 1;
      console.error(c.red(`${file}: ${(err as Error).message}`));
    }
  }
  if (failed) process.exit(1);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.version) {
    console.log(pkg.version);
    process.exit(0);
  }

  if (args.help) {
    console.log(HELP);
    process.exit(0);
  }

  if (args.compare) {
    runComparison(args);
    return;
  }

  if (args.uploadFiles) {
    await uploadFiles(args, args.uploadFiles);
    return;
  }

  // Rebuild library from existing saves without probing.
  if ((args.library || args.libraryDefault) && !args.target) {
    const c = paletteFor(!args.noColor);
    const dir = args.library ?? HOME_LIBRARY_DIR;
    try {
      const result = syncLibrary(dir);
      logLibrarySync(c, result);
      if (args.open) openInBrowser(result.indexPath);
    } catch (err) {
      if (err instanceof LibraryEmptyError) {
        console.error(err.message);
        process.exit(1);
      }
      throw err;
    }
    return;
  }

  if (!args.target) {
    console.log(HELP);
    process.exit(1);
  }

  const quiet = args.json || args.markdown;
  const c = paletteFor(!args.noColor && !quiet);
  const log = (line = "") => {
    if (!quiet) console.log(line);
  };

  const root = normalizeRoot(args.target);
  const resolvedKey = resolveApiKey({
    flag: args.apiKey,
    env: process.env,
    target: root,
  });
  const apiKey = resolvedKey.key;

  // ── Auth detection ──────────────────────────────────────────────────────
  // A server behind a key answers every request with 401/403. Ask the model
  // list before discovery, so the fix (pass a key) is printed up front instead
  // of charting a run made entirely of auth failures.
  const preAuth = await detectAuthRequirement(root, apiKey, 8000);
  if (preAuth) {
    reportAuthFailure(c, root, "/v1/models", preAuth, resolvedKey);
    process.exit(2);
  }
  if (
    resolvedKey.envVar &&
    resolvedKey.source !== "LLMPROBE_API_KEY" &&
    !quiet
  ) {
    log(c.gray(`  using $${resolvedKey.envVar} from the environment`));
  }

  if (args.languageOnly) {
    if (!args.model || !args.save)
      throw new Error("--language-only requires --model and --save");
    if (
      args.sampling ||
      args.upload ||
      args.html ||
      args.eval ||
      args.benchOnly ||
      args.kldOnly ||
      args.kldSuite ||
      args.kldTokens ||
      args.budget ||
      args.evalCases ||
      args.evalQuestions
    )
      throw new Error(
        "--language-only supports --model, --save, --concurrency, --eval-max-tokens, --timeout and --api-key; other run modes are not supported",
      );
    const result = await runLanguage({
      root,
      model: args.model,
      save: args.save,
      apiKey,
      concurrency: args.concurrency,
      maxTokens: args.evalMaxTokens,
      timeoutMs: args.timeoutSec * 1000,
      log,
    });
    console.log(JSON.stringify(result));
    if (result.errors) process.exitCode = 1;
    return;
  }
  const startedAt = Date.now();

  log(
    `${c.bold("llmprobe")} ${c.gray(`v${pkg.version}`)} ${c.gray("·")} probing ${root}`,
  );
  log();

  // ── 1. Surface discovery ────────────────────────────────────────────────
  // Empty-body POSTs: the server rejects them on validation long before any
  // inference runs, so mapping the whole surface costs nothing in tokens.

  const adapterById = new Map<string, SurfaceAdapter>(
    ADAPTERS.map((adapter) => [adapter.id, adapter]),
  );

  const headersFor = (surfaceId: string): Record<string, string> => {
    // count_tokens is Anthropic-shaped but has no chat adapter of its own.
    const adapter = adapterById.get(
      surfaceId === "count-tokens" ? "messages" : surfaceId,
    );
    const partial = { apiKey } as RunConfig;
    return adapter ? adapter.headers(partial) : bearerAuth(partial);
  };

  // Some servers (LM Studio) answer every unknown path with HTTP 200 and an
  // error body. Learn what "not here" looks like before trusting any probe.
  const catchAll = await detectCatchAll(root, headersFor("chat"), 8000);
  if (catchAll) {
    log(
      c.gray(
        `  (server answers unknown paths with HTTP ${catchAll.statuses.join("/")}; matching replies are read as absent)`,
      ),
    );
  }

  const present = new Set<string>();
  const authSurfaces: Array<{
    status: number;
    header?: string;
    where: string;
  }> = [];
  let effectiveBase: string | null = null;
  let reachable = false;

  for (const surface of SURFACES) {
    const probe = await probeEndpoint({
      root,
      method: surface.method,
      path: surface.path,
      headers: headersFor(surface.id),
      timeoutMs: 8000,
      catchAll,
    });

    const challenge =
      typeof probe.status === "number"
        ? authChallenge(probe.status, probe.challenge)
        : null;
    if (challenge)
      authSurfaces.push({
        ...challenge,
        where: `${surface.method} ${surface.path}`,
      });

    if (probe.status !== "network-error") reachable = true;

    if (probe.present) {
      present.add(surface.id);
      effectiveBase ??= probe.effectiveBaseUrl ?? `${root}/v1`;
    }

    log(
      `  ${probe.present ? c.green("✓") : c.gray("✗")} ${surface.label.padEnd(24)} ${c.gray(
        probe.present ? `HTTP ${probe.status}` : (probe.reason ?? "absent"),
      )}`,
    );
  }

  if (!reachable) {
    console.error(
      `\n${c.red("Error:")} cannot reach ${root}. Is the engine running?`,
    );
    process.exit(2);
  }

  // Every surface that answered demanded credentials (401/403). The model list
  // was public, so detection missed it earlier — same abort, same fix.
  if (authSurfaces.length > 0 && authSurfaces.length === present.size) {
    const first = authSurfaces[0]!;
    reportAuthFailure(c, root, first.where, first, resolvedKey);
    process.exit(2);
  }

  if (present.size === 0) {
    console.error(
      `\n${c.red("Error:")} no standard surface found at ${root} — not an OpenAI-compatible endpoint?`,
    );
    process.exit(2);
  }

  const baseUrl = effectiveBase ?? `${root}/v1`;

  // Detected, shown, worth exactly zero points.
  const creditProbes = await probeCredits(
    root,
    CREDITS,
    headersFor("chat"),
    5000,
    catchAll,
  );
  const credits: CreditEntry[] = creditProbes
    .filter((probe) => probe.present)
    .map((probe) => ({ id: probe.credit.id, label: probe.credit.label }));

  for (const credit of credits) {
    log(
      `  ${c.yellow("○")} ${credit.label.padEnd(24)} ${c.gray("detected, not scored")}`,
    );
  }

  // ── 2. Resolve the model + read the engine's identity header ─────────────
  // The `Server` header is the only trustworthy engine identifier. Guessing
  // from the surface (e.g. "it serves /api/chat, so it's Ollama") is wrong —
  // mlx-serve, LM Studio and llama.cpp all ship the Ollama-compatible shim
  // without being Ollama.

  // One or more: the interactive picker takes "1,3,5" and runs each in turn,
  // which is why this is a list.
  let models: string[] = args.model ? [args.model] : [];
  let serverHeader: string | null = null;
  let ownedBy: string | null = null;
  let modelIds: string[] = [];
  let modelsListError: string | null = null;
  try {
    const res = await fetch(`${baseUrl}/models`, {
      headers: bearerAuth({ apiKey } as RunConfig),
      signal: AbortSignal.timeout(8000),
    });
    serverHeader = res.headers.get("server");
    if (!res.ok) {
      if (models.length === 0) {
        modelsListError = `GET ${baseUrl}/models → HTTP ${res.status}`;
      }
    } else {
      const data = (await res.json()) as {
        data?: Array<{
          id?: string;
          owned_by?: string;
          type?: string;
          capabilities?: string[];
        }>;
      };
      ownedBy = data?.data?.find((m) => m.owned_by)?.owned_by ?? null;
      if (models.length === 0) {
        modelIds = pickerModelIds(data?.data ?? []);
        if (modelIds.length === 0) {
          modelsListError = `GET ${baseUrl}/models returned no model ids`;
        }
      }
    }
  } catch (err) {
    modelsListError =
      err instanceof Error ? err.message : "failed to list /v1/models";
  }

  if (models.length === 0 && modelIds.length > 0) {
    const interactive =
      !quiet && process.stdin.isTTY === true && process.stdout.isTTY === true;
    if (modelIds.length === 1 || !interactive) {
      models = [modelIds[0]!];
      if (!interactive && modelIds.length > 1) {
        log(
          c.gray(
            `  (non-interactive — using first model: ${models[0]}; pass --model to pick another)`,
          ),
        );
      }
    } else {
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        models = await pickModels(modelIds, {
          ask: (question) => rl.question(question),
          print: (line) => console.log(line),
        });
      } finally {
        rl.close();
      }
      log();
    }
  }

  if (models.length === 0) {
    console.error(
      `\n${c.red("Error:")} could not determine a model — pass one with --model <id>.`,
    );
    if (modelsListError) {
      console.error(c.gray(`  ${modelsListError}`));
    }
    console.error(
      c.gray(
        "  Tip: list models with curl, e.g. curl -s http://localhost:8080/v1/models",
      ),
    );
    console.error(
      c.gray(
        "  Example: llmprobe localhost:8080 --model my-model --library runs/report-card",
      ),
    );
    process.exit(2);
  }

  const evalSurface = primarySurface(present);

  const outcomes: ProbeOutcome[] = [];
  const shared: ProbeShared = {
    args,
    root,
    baseUrl,
    apiKey,
    present,
    credits,
    adapterById,
    evalSurface,
    serverHeader,
    ownedBy,
    c,
    log,
    quiet,
    multi: models.length > 1,
  };

  for (const [index, target] of models.entries()) {
    if (models.length > 1) {
      log();
      log(
        `${c.bold(`── model ${index + 1}/${models.length}`)} ${c.gray("·")} ${target}`,
      );
    }
    // The first run owns the discovery time it benefited from; the rest time
    // only themselves, since discovery ran once for all of them.
    outcomes.push(
      await probeModel(target, index === 0 ? startedAt : Date.now(), shared),
    );
  }

  // With several models the library index is the page worth landing on — it is
  // where they sit side by side. A single run opens its own card.
  if (args.open && !quiet) {
    const single = outcomes.length === 1 ? outcomes[0]!.card : null;
    const target = single ?? outcomes.find((o) => o.libraryIndex)?.libraryIndex;
    if (target) {
      openInBrowser(target);
      log(`${c.gray("opened →")} ${resolve(target)}`);
    }
  }

  // Non-zero on a MUST failure, a regression, or an exhausted budget, so this
  // works as a CI gate. Note the model's score never affects the exit code —
  // llmprobe gates on the engine, not on how clever the model is.
  //
  // A run that never finished is its own exit code: exit 1 means "the engine
  // failed a MUST", and a dead target has not earned that verdict.
  if (outcomes.some((o) => o.incomplete)) process.exit(2);

  process.exit(
    outcomes.some((o) => o.regressed || o.budgetHit || o.engineFailed) ? 1 : 0,
  );
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(2);
});
