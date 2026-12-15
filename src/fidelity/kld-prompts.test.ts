import { expect, test } from "vitest";

import { KLD_8CAT_CATEGORIES, KLD_8CAT_PROMPTS } from "./kld-prompts";

test("8cat KLD suite has 16 prompts across 8 balanced categories with unique IDs", () => {
  expect(KLD_8CAT_CATEGORIES).toEqual([
    "code",
    "math",
    "reasoning",
    "design",
    "wikitext",
    "multilingual",
    "story",
    "stem",
  ]);
  expect(KLD_8CAT_PROMPTS).toHaveLength(16);
  expect(new Set(KLD_8CAT_PROMPTS.map((p) => p.id)).size).toBe(16);

  for (const cat of KLD_8CAT_CATEGORIES) {
    expect(KLD_8CAT_PROMPTS.filter((p) => p.category === cat)).toHaveLength(2);
  }
});

test("8cat KLD prompts preserve mode split, provenance and non-empty text", () => {
  expect(KLD_8CAT_PROMPTS.filter((p) => p.mode === "nothink")).toHaveLength(8);
  expect(KLD_8CAT_PROMPTS.filter((p) => p.mode === "think")).toHaveLength(6);
  expect(KLD_8CAT_PROMPTS.filter((p) => p.mode === "raw")).toHaveLength(2);

  for (const p of KLD_8CAT_PROMPTS) {
    expect(p.id.trim().length).toBeGreaterThan(0);
    expect(p.topic.trim().length).toBeGreaterThan(0);
    expect(p.source.trim().length).toBeGreaterThan(0);
    expect(p.license.trim().length).toBeGreaterThan(0);
    expect(p.prompt.trim().length).toBeGreaterThan(0);
  }

  for (const p of KLD_8CAT_PROMPTS.filter((x) => x.category === "wikitext")) {
    expect(p.mode).toBe("raw");
    expect(p.license).toContain("CC BY-SA");
  }

  for (const p of KLD_8CAT_PROMPTS.filter(
    (x) => x.category === "multilingual",
  )) {
    expect(p.lang).toBeTruthy();
  }
});
