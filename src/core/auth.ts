import { candidateUrls } from "./probe";

/**
 * API-key detection for servers that sit behind authentication.
 *
 * Passing a key already worked (`-k`, `$LLMPROBE_API_KEY`), but a server that
 * demanded one answered every request with 401 and the run charted a corpse.
 * Detection asks the model list before discovery: if it comes back 401/403,
 * the fix is printed instead of a full suite of auth failures.
 *
 * The key is never persisted — it lives only in the request headers.
 */

/** HTTP statuses that mean credentials are missing or rejected. */
export function isAuthStatus(status: number | "network-error"): boolean {
  return status === 401 || status === 403;
}

export interface AuthChallenge {
  /** The status that demanded credentials: 401 (missing/rejected) or 403. */
  status: number;
  /** Raw `WWW-Authenticate` header, when the server sent one. */
  header?: string;
  /** Normalized scheme, lowercased: `bearer`, `basic`, … */
  scheme?: string;
  /** Realm from the challenge, when present. */
  realm?: string;
}

/** Pull the scheme and realm out of a `WWW-Authenticate` header. */
export function parseAuthChallenge(raw: string | null | undefined): {
  scheme?: string;
  realm?: string;
} {
  if (!raw || !raw.trim()) return {};
  const trimmed = raw.trim();
  const scheme = trimmed.split(/[\s,]/)[0]?.toLowerCase();
  const realm = /realm\s*=\s*"?([^",]+)"?/i.exec(trimmed)?.[1]?.trim();
  return {
    ...(scheme ? { scheme } : {}),
    ...(realm ? { realm } : {}),
  };
}

/** A challenge for a 401/403, or null for any other status. */
export function authChallenge(
  status: number,
  header: string | null | undefined,
): AuthChallenge | null {
  if (!isAuthStatus(status)) return null;
  const parsed = parseAuthChallenge(header);
  return {
    status,
    ...(header ? { header } : {}),
    ...parsed,
  };
}

/**
 * Hostname suffixes of hosted providers and the environment variables their
 * clients conventionally read. Suffix matching keeps `api.openai.com` and
 * `openrouter.ai/api/v1` covered without enumerating host/path pairs.
 *
 * Order matters: the first match wins, so narrower hosts come first.
 */
const PROVIDER_KEY_ENVS: Array<{ suffix: string; envVars: string[] }> = [
  { suffix: "openrouter.ai", envVars: ["OPENROUTER_API_KEY"] },
  { suffix: "api.openai.com", envVars: ["OPENAI_API_KEY"] },
  { suffix: "openai.azure.com", envVars: ["AZURE_OPENAI_API_KEY"] },
  { suffix: "api.anthropic.com", envVars: ["ANTHROPIC_API_KEY"] },
  { suffix: "api.together.xyz", envVars: ["TOGETHER_API_KEY"] },
  { suffix: "api.together.ai", envVars: ["TOGETHER_API_KEY"] },
  { suffix: "api.groq.com", envVars: ["GROQ_API_KEY"] },
  { suffix: "api.mistral.ai", envVars: ["MISTRAL_API_KEY"] },
  { suffix: "api.deepseek.com", envVars: ["DEEPSEEK_API_KEY"] },
  { suffix: "api.fireworks.ai", envVars: ["FIREWORKS_API_KEY"] },
  { suffix: "api.x.ai", envVars: ["XAI_API_KEY"] },
  { suffix: "api.perplexity.ai", envVars: ["PERPLEXITY_API_KEY"] },
  { suffix: "api.cerebras.ai", envVars: ["CEREBRAS_API_KEY"] },
  { suffix: "api.cohere.ai", envVars: ["COHERE_API_KEY"] },
  { suffix: "api.cohere.com", envVars: ["COHERE_API_KEY"] },
  { suffix: "api.hyperbolic.xyz", envVars: ["HYPERBOLIC_API_KEY"] },
  { suffix: "api.sambanova.ai", envVars: ["SAMBANOVA_API_KEY"] },
  { suffix: "api.nebius.ai", envVars: ["NEBIUS_API_KEY"] },
  { suffix: "api.moonshot.ai", envVars: ["MOONSHOT_API_KEY"] },
  { suffix: "api.moonshot.cn", envVars: ["MOONSHOT_API_KEY"] },
  { suffix: "api.venice.ai", envVars: ["VENICE_API_KEY"] },
  { suffix: "dashscope.aliyuncs.com", envVars: ["DASHSCOPE_API_KEY"] },
  { suffix: "siliconflow.com", envVars: ["SILICONFLOW_API_KEY"] },
  { suffix: "siliconflow.cn", envVars: ["SILICONFLOW_API_KEY"] },
];

/** Provider env vars worth trying for this target, in preference order. */
export function providerEnvVars(target: string): string[] {
  const withScheme = /^https?:\/\//i.test(target) ? target : `http://${target}`;
  let hostname: string;
  try {
    hostname = new URL(withScheme).hostname.toLowerCase();
  } catch {
    return [];
  }
  // Local engines never need a hosted provider's key.
  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]" ||
    hostname.endsWith(".local")
  ) {
    return [];
  }
  for (const { suffix, envVars } of PROVIDER_KEY_ENVS) {
    if (hostname === suffix || hostname.endsWith(`.${suffix}`)) {
      return envVars;
    }
  }
  return [];
}

export interface ResolvedKey {
  /** The key to send, or "" when none was found. */
  key: string;
  /**
   * Where it came from: `flag`, `LLMPROBE_API_KEY`, a provider env var name,
   * or `none`.
   */
  source: "flag" | "LLMPROBE_API_KEY" | "none" | string;
  /** The env var that supplied the key, when it came from the environment. */
  envVar?: string;
}

/**
 * Resolve the key in precedence order: explicit flag, then the generic
 * `$LLMPROBE_API_KEY`, then the provider's conventional env var.
 */
export function resolveApiKey(options: {
  flag?: string;
  env: Record<string, string | undefined>;
  target: string;
}): ResolvedKey {
  const flag = options.flag?.trim();
  if (flag) return { key: flag, source: "flag" };

  const generic = options.env.LLMPROBE_API_KEY?.trim();
  if (generic)
    return {
      key: generic,
      source: "LLMPROBE_API_KEY",
      envVar: "LLMPROBE_API_KEY",
    };

  for (const envVar of providerEnvVars(options.target)) {
    const value = options.env[envVar]?.trim();
    if (value) return { key: value, source: envVar, envVar };
  }

  return { key: "", source: "none" };
}

/**
 * Ask the model list whether credentials are required, before any inference.
 *
 * Returns the challenge from the first mounting that demands auth. A non-auth
 * answer (200, 400, 404…) means this server's model list is reachable without
 * a key, so discovery can decide from the surface probes instead.
 *
 * When `apiKey` is supplied the request carries it, so a challenge means the
 * key was rejected rather than missing.
 */
export async function detectAuthRequirement(
  root: string,
  apiKey: string,
  timeoutMs = 8000,
): Promise<AuthChallenge | null> {
  const headers: Record<string, string> = apiKey
    ? { Authorization: `Bearer ${apiKey}` }
    : {};

  for (const variant of candidateUrls(root, "/models")) {
    const url = `${variant.baseUrl}${variant.path}`;
    try {
      const response = await fetch(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const challenge = authChallenge(
        response.status,
        response.headers.get("www-authenticate"),
      );
      if (challenge) return challenge;
      // The mounting answered with something that isn't an auth challenge —
      // reachable, so no key is needed to list models.
      if (response.status !== 404 && response.status !== 405) return null;
    } catch {
      // Unreachable host: the probe's own reachability check reports it.
      return null;
    }
  }
  return null;
}
