import { afterEach, describe, expect, test } from "vitest";

import { type MockEngine, startMockEngine } from "../fixtures/mock-engine";
import {
  authChallenge,
  detectAuthRequirement,
  parseAuthChallenge,
  providerEnvVars,
  resolveApiKey,
} from "./auth";
import { normalizeRoot, probeEndpoint } from "./probe";

let engine: MockEngine | null = null;

afterEach(() => {
  engine?.stop();
  engine = null;
});

describe("parseAuthChallenge", () => {
  test("reads the scheme and realm off a Bearer challenge", () => {
    expect(parseAuthChallenge('Bearer realm="api"')).toEqual({
      scheme: "bearer",
      realm: "api",
    });
  });

  test("keeps the scheme when there is no realm", () => {
    expect(parseAuthChallenge("Bearer")).toEqual({ scheme: "bearer" });
  });

  test("a rejection without a header yields nothing", () => {
    expect(parseAuthChallenge(null)).toEqual({});
    expect(parseAuthChallenge("")).toEqual({});
  });
});

describe("authChallenge", () => {
  test("401 and 403 are auth challenges", () => {
    expect(authChallenge(401, "Bearer")?.status).toBe(401);
    expect(authChallenge(403, null)?.status).toBe(403);
    expect(authChallenge(403, null)?.header).toBeUndefined();
  });

  test("success and other failures are not auth challenges", () => {
    expect(authChallenge(200, null)).toBeNull();
    expect(authChallenge(400, null)).toBeNull();
    expect(authChallenge(500, null)).toBeNull();
  });
});

describe("providerEnvVars", () => {
  test("maps hosted providers to their conventional variables", () => {
    expect(providerEnvVars("https://openrouter.ai/api/v1")).toEqual([
      "OPENROUTER_API_KEY",
    ]);
    expect(providerEnvVars("api.openai.com/v1")).toEqual(["OPENAI_API_KEY"]);
    expect(providerEnvVars("https://api.anthropic.com")).toEqual([
      "ANTHROPIC_API_KEY",
    ]);
  });

  test("bare host:port targets parse too", () => {
    expect(providerEnvVars("api.groq.com:443")).toEqual(["GROQ_API_KEY"]);
  });

  test("local engines never borrow a provider key", () => {
    expect(providerEnvVars("localhost:8080")).toEqual([]);
    expect(providerEnvVars("http://127.0.0.1:1234/v1")).toEqual([]);
    expect(providerEnvVars("http://my-box.local:8000")).toEqual([]);
  });

  test("unknown hosts have no provider variable", () => {
    expect(providerEnvVars("https://llm.example.com")).toEqual([]);
  });
});

describe("resolveApiKey", () => {
  test("flag wins over every environment variable", () => {
    expect(
      resolveApiKey({
        flag: "flag-key",
        env: { LLMPROBE_API_KEY: "generic", OPENROUTER_API_KEY: "vendor" },
        target: "https://openrouter.ai/api/v1",
      }),
    ).toEqual({ key: "flag-key", source: "flag" });
  });

  test("LLMPROBE_API_KEY wins over the provider variable", () => {
    expect(
      resolveApiKey({
        env: { LLMPROBE_API_KEY: "generic", OPENROUTER_API_KEY: "vendor" },
        target: "https://openrouter.ai/api/v1",
      }),
    ).toEqual({
      key: "generic",
      source: "LLMPROBE_API_KEY",
      envVar: "LLMPROBE_API_KEY",
    });
  });

  test("falls back to the provider variable for a hosted target", () => {
    expect(
      resolveApiKey({
        env: { OPENROUTER_API_KEY: "vendor" },
        target: "https://openrouter.ai/api/v1",
      }),
    ).toEqual({
      key: "vendor",
      source: "OPENROUTER_API_KEY",
      envVar: "OPENROUTER_API_KEY",
    });
  });

  test("does not borrow a provider variable for a local engine", () => {
    expect(
      resolveApiKey({
        env: { OPENAI_API_KEY: "vendor" },
        target: "localhost:8080",
      }),
    ).toEqual({ key: "", source: "none" });
  });

  test("blank values count as absent", () => {
    expect(
      resolveApiKey({
        flag: "  ",
        env: { LLMPROBE_API_KEY: "" },
        target: "localhost:8080",
      }),
    ).toEqual({ key: "", source: "none" });
  });
});

describe("detectAuthRequirement", () => {
  test("a server behind a key reports the 401 challenge", async () => {
    engine = await startMockEngine({ requireApiKey: "secret" });
    const challenge = await detectAuthRequirement(
      normalizeRoot(engine.url),
      "",
    );
    expect(challenge?.status).toBe(401);
    expect(challenge?.scheme).toBe("bearer");
    expect(challenge?.realm).toBe("mock");
  });

  test("the same server accepts a valid key", async () => {
    engine = await startMockEngine({ requireApiKey: "secret" });
    expect(
      await detectAuthRequirement(normalizeRoot(engine.url), "secret"),
    ).toBeNull();
  });

  test("a rejected key reports the challenge rather than silence", async () => {
    engine = await startMockEngine({ requireApiKey: "secret" });
    expect(
      (await detectAuthRequirement(normalizeRoot(engine.url), "wrong"))?.status,
    ).toBe(401);
  });

  test("a server without auth is not flagged", async () => {
    engine = await startMockEngine();
    expect(
      await detectAuthRequirement(normalizeRoot(engine.url), ""),
    ).toBeNull();
  });
});

describe("probeEndpoint auth signal", () => {
  test("a 401 carries the WWW-Authenticate header for discovery", async () => {
    engine = await startMockEngine({ requireApiKey: "secret" });
    const probe = await probeEndpoint({
      root: normalizeRoot(engine.url),
      method: "POST",
      path: "/chat/completions",
      headers: {},
    });
    expect(probe.present).toBe(true);
    expect(probe.status).toBe(401);
    expect(probe.challenge).toBe('Bearer realm="mock"');
  });
});
