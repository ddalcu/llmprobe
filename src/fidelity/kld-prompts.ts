/**
 * Opt-in 8-category KLD prompt suite (`--kld-suite 8cat` / `--kld-only`).
 *
 * Sixteen prompts across eight domains (2 per category): code, math, reasoning,
 * design, wikitext, multilingual, story and stem. Compared to the default three
 * short determinism prompts (~120 tokens), this exercises varied token
 * distributions, thinking and non-thinking paths, and raw WikiText-2
 * continuations so subtle quantisation, kernel or KV-cache drift shows up in
 * `--compare` KLD and top-1 agreement.
 *
 * Fourteen prompts are original to this fixture; the two `wikitext` passages
 * are 256-word test-split excerpts from Salesforce/wikitext (`wikitext-2-raw-v1`,
 * CC BY-SA 3.0 / GFDL). See `NOTICE` for full attribution.
 */

export type KldSuite = "default" | "8cat";

export type KldPromptCategory =
  | "code"
  | "math"
  | "reasoning"
  | "design"
  | "wikitext"
  | "multilingual"
  | "story"
  | "stem";

export type KldPromptMode = "nothink" | "think" | "raw";

export interface KldPrompt {
  id: string;
  category: KldPromptCategory;
  mode: KldPromptMode;
  topic: string;
  source: string;
  license: string;
  lang?: string;
  prompt: string;
}

export const KLD_8CAT_CATEGORIES: readonly KldPromptCategory[] = [
  "code",
  "math",
  "reasoning",
  "design",
  "wikitext",
  "multilingual",
  "story",
  "stem",
];

/** Default per-prompt generation cap for the 8cat suite (16 × 128 = up to 2,048 tokens). */
export const KLD_8CAT_TOKENS = 128;

export const KLD_8CAT_PROMPTS: readonly KldPrompt[] = [
  {
    id: "code-python-intervalset",
    category: "code",
    mode: "nothink",
    topic: "Python IntervalSet with bisect",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      'Write a Python module `intervals.py` that implements an `IntervalSet` class for half-open integer intervals [start, end). It must support `add(start, end)`, `remove(start, end)`, `__contains__(x)`, `__iter__` yielding the disjoint intervals in sorted order, and `total_length()`. Keep the intervals in a sorted list and use the `bisect` module so that each operation costs O(log n + k), with k the count of intervals the call touches. Include type hints, docstrings, and a short `if __name__ == "__main__":` demo.',
  },
  {
    id: "code-rust-expr-eval",
    category: "code",
    mode: "nothink",
    topic: "Rust lexer, recursive-descent parser and evaluator",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      "Write a small arithmetic expression evaluator in Rust. Requirements: a `Lexer` that turns a `&str` into tokens (integer and float literals, identifiers, `+ - * / ^ ( )`), a recursive-descent `Parser` that builds an AST with the usual precedence and a right-associative `^`, and an `eval` function that takes a `HashMap<String, f64>` of variables. Return `Result` with a custom error enum (unexpected character, unexpected end of input, unknown variable, division by zero) that implements `std::fmt::Display`. Use no external crates. Put unit tests at the bottom in a `#[cfg(test)]` module.",
  },
  {
    id: "math-proof-n7-minus-n",
    category: "math",
    mode: "think",
    topic: "number theory proof",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      "Let a(n) = n^7 - n. Find the largest positive integer d such that d divides a(n) for every integer n, and prove that your answer is correct: show both that d always divides a(n) and that no larger integer does.",
  },
  {
    id: "math-compute-integral",
    category: "math",
    mode: "think",
    topic: "definite integral by parts",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      "Evaluate the definite integral of x^2 * ln(1 + x) from x = 0 to x = 1 exactly, in closed form. Show each step of the integration, then confirm the closed form with a numerical estimate good to four decimals.",
  },
  {
    id: "reasoning-logic-schedule",
    category: "reasoning",
    mode: "think",
    topic: "constraint puzzle with a unique solution",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      "Five colleagues, Ana, Bo, Chidi, Dana and Emil, each give one talk on a different weekday from Monday to Friday, and each talk has a different topic: compilers, databases, graphics, networking or security.\n1. The databases talk is the day after Chidi's talk.\n2. Chidi speaks on Wednesday.\n3. Emil speaks after Dana but before Ana.\n4. The graphics talk is on Friday.\n5. Dana's talk is about networking, and Dana does not speak on Monday.\n6. The security talk is earlier in the week than the compilers talk.\nWho speaks on each day, and on which topic? Explain how each step follows from the clues, and check that the solution is unique.",
  },
  {
    id: "reasoning-causal-latency",
    category: "reasoning",
    mode: "think",
    topic: "critique of a causal claim from latency percentiles",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      'A web team writes: "After we added a response cache, our median page load fell from 900 ms to 400 ms, but our 99th-percentile load rose from 2.1 s to 3.4 s. So the cache made things worse for our slowest users, and we should remove it." Analyze this argument step by step. Which alternative explanations could produce the same numbers, what measurements would tell them apart, and what would you recommend the team do next?',
  },
  {
    id: "design-ui-pricing-page",
    category: "design",
    mode: "nothink",
    topic: "responsive HTML/CSS pricing page",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      "Design a responsive pricing page for a fictional note-taking app called Quillmark with three plans: Free, Pro and Team. Deliver one self-contained HTML file with embedded CSS: a header, a monthly or yearly toggle made with CSS only (no JavaScript), three plan cards with the Pro card visually emphasized, a feature comparison table, and an FAQ section. Define a restrained color palette as CSS custom properties, support dark mode with prefers-color-scheme, and stack the cards in one column on screens narrower than 720 px.",
  },
  {
    id: "design-art-direction-posters",
    category: "design",
    mode: "nothink",
    topic: "art-direction brief for a poster series",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      "You are the art director for a series of six posters announcing a city's night-time public library festival. Write the art-direction brief for the illustrators: concept and mood, a color palette with hex values, typefaces and type hierarchy, grid and layout rules, how the six posters vary while staying one coherent series, guidance on illustration versus photography, accessibility for print and screen, and a short list of things to avoid.",
  },
  {
    id: "wikitext-olmec-colossal-heads",
    category: "wikitext",
    mode: "raw",
    topic: "Olmec colossal heads",
    source:
      "Salesforce/wikitext wikitext-2-raw-v1 test rev 6231e49f19a707241d6b84d9cff60a3a86b85a85 (wikitext-2-raw-v1/test-00000-of-00001.parquet sha256 3ee89cd6a2ab912afd5d01e98867b46a67d9ec7a9eca0910e5e4c3cdd4cc1925), wikitext2-test-32-olmec-colossal-heads, first 256 body words",
    license: "CC BY-SA 3.0 / GFDL",
    prompt:
      "= Olmec colossal heads =\n\nThe Olmec colossal heads are at least seventeen monumental stone representations of human heads sculpted from large basalt boulders . The heads date from at least before 900 BC and are a distinctive feature of the Olmec civilization of ancient Mesoamerica . All portray mature men with fleshy cheeks , flat noses , and slightly crossed eyes ; their physical characteristics correspond to a type that is still common among the inhabitants of Tabasco and Veracruz . The backs of the monuments often are flat . The boulders were brought from the Sierra de los Tuxtlas mountains of Veracruz . Given that the extremely large slabs of stone used in their production were transported over large distances , requiring a great deal of human effort and resources , it is thought that the monuments represent portraits of powerful individual Olmec rulers . Each of the known examples has a distinctive headdress . The heads were variously arranged in lines or groups at major Olmec centres , but the method and logistics used to transport the stone to these sites remain unclear .\n\nThe discovery of a colossal head at Tres Zapotes in the nineteenth century spurred the first archaeological investigations of Olmec culture by Matthew Stirling in 1938 . Seventeen confirmed examples are known from four sites within the Olmec heartland on the Gulf Coast of Mexico . Most colossal heads were sculpted from spherical boulders but two from San Lorenzo Tenochtitlán were re @-@ carved from massive stone thrones . An additional monument , at",
  },
  {
    id: "wikitext-shackleton-crater",
    category: "wikitext",
    mode: "raw",
    topic: "Shackleton ( crater )",
    source:
      "Salesforce/wikitext wikitext-2-raw-v1 test rev 6231e49f19a707241d6b84d9cff60a3a86b85a85 (wikitext-2-raw-v1/test-00000-of-00001.parquet sha256 3ee89cd6a2ab912afd5d01e98867b46a67d9ec7a9eca0910e5e4c3cdd4cc1925), wikitext2-test-34-shackleton-crater, first 256 body words",
    license: "CC BY-SA 3.0 / GFDL",
    prompt:
      "= Shackleton ( crater ) =\n\nShackleton is an impact crater that lies at the south pole of the Moon . The peaks along the crater 's rim are exposed to almost continual sunlight , while the interior is perpetually in shadow ( a Crater of eternal darkness ) . The low @-@ temperature interior of this crater functions as a cold trap that may capture and freeze volatiles shed during comet impacts on the Moon . Measurements by the Lunar Prospector spacecraft showed higher than normal amounts of hydrogen within the crater , which may indicate the presence of water ice . The crater is named after Antarctic explorer Ernest Shackleton .\n\n= = Description = =\n\nThe rotational axis of the Moon lies within Shackleton , only a few kilometers from its center . The crater is 21 km in diameter and 4 @.@ 2 km deep . From the Earth , it is viewed edge @-@ on in a region of rough , cratered terrain . It is located within the South Pole @-@ Aitken basin on a massif . The rim is slightly raised about the surrounding surface and it has an outer rampart that has been only lightly impacted . No significant craters intersect the rim , and it is sloped about 1 @.@ 5 ° toward the direction 50 – 90 ° from the Earth . The age of the crater is about 3 @.@ 6 billion years and it has been in the proximity of the south lunar pole for at least the last two",
  },
  {
    id: "multilingual-translate-th-zh-ja-ar",
    category: "multilingual",
    mode: "nothink",
    lang: "th,zh,ja,ar",
    topic:
      "translate one original passage into Thai, Chinese, Japanese and Arabic",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      "Translate the passage below into Thai, Simplified Chinese, Japanese and Arabic. Put each translation under a heading with the language's name, keep the tone warm and plain, and add no commentary.\n\nEvery spring, the people of a small river town hold a lantern walk. Children fold paper lanterns at the kitchen table, and at dusk the whole street follows the water down to the old stone bridge. When the last lantern has drifted out of sight, neighbours pour tea from tall metal flasks and talk about the year ahead.",
  },
  {
    id: "multilingual-birthday-hi-ru-es-ko",
    category: "multilingual",
    mode: "nothink",
    lang: "hi,ru,es,ko",
    topic: "original short birthday song in Hindi, Russian, Spanish and Korean",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      'Write an original short birthday song, four to six lines long, in each of these languages: Hindi, Russian, Spanish and Korean. Do not translate or reuse the words of "Happy Birthday to You" or of any other existing song: write new lines with a clear rhythm or rhyme in each language. The song is for a friend named Mira who turns thirty this week and loves mountain hiking. Put each song under a heading with the language\'s name.',
  },
  {
    id: "story-night-train",
    category: "story",
    mode: "nothink",
    topic: "literary short story with a twist",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      "Write a short story of about 900 words. Setting: a night train crossing a snowbound mountain pass. Main character: a retired cartographer who notices that the stations announced over the speaker match no map she knows. Build quiet tension, include at least one scene of dialogue with the conductor, and end with a revelation that reframes the opening paragraph. Use precise sensory detail and avoid cliches.",
  },
  {
    id: "story-beaver-fable",
    category: "story",
    mode: "nothink",
    topic: "children's fable with a rhyme and a moral",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      "Write a fable for children aged 8 to 10 about a young beaver who wants to build a dam faster than anyone else, and who learns something about patience and cooperation from the other animals of the river. Give each animal a distinct voice, include a short song or rhyme that the animals sing together, and end with a one-sentence moral.",
  },
  {
    id: "stem-quiz-physchem-mc",
    category: "stem",
    mode: "think",
    topic: "four multiple-choice physics and chemistry questions",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      "Answer this quiz. For each question pick one option and justify it in one or two sentences.\n1. A 2.0 kg block starts from rest and slides 5.0 m down a frictionless ramp inclined at 30 degrees. Its speed at that point is closest to: (A) 4.9 m/s (B) 7.0 m/s (C) 9.9 m/s (D) 12.1 m/s\n2. Which 0.1 M aqueous solution at 25 C has the highest pH? (A) HCl (B) CH3COOH (C) NaCl (D) NH3\n3. A series RC circuit has R = 10 kilohm and C = 100 microfarad. Its time constant is: (A) 0.1 s (B) 1 s (C) 10 s (D) 100 s\n4. An isotope has a half-life of 8 days. What fraction of a sample is left after 24 days? (A) 1/3 (B) 1/6 (C) 1/8 (D) 1/24",
  },
  {
    id: "stem-quiz-short-answer",
    category: "stem",
    mode: "think",
    topic:
      "five short-answer questions: biology, CS, astronomy, genetics, chemistry",
    source: "original text written for this fixture",
    license: "original, no third-party source",
    prompt:
      "Short-answer science quiz. Answer each question in two or three sentences.\n1. A red blood cell is dropped into distilled water. Why does it swell, and can it burst?\n2. Quicksort that always takes the first element as its pivot is given an already sorted array of n items. How many comparisons does it make, to within a constant factor, and why?\n3. Why do we always see roughly the same side of the Moon from Earth?\n4. Two parents are both heterozygous (Aa) for a recessive trait. What is the chance that their child shows the recessive trait, and why?\n5. How does a covalent bond differ from an ionic bond? Give one compound with each kind.",
  },
];
