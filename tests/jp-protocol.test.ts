import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_TOOLS,
  PREFIX_BYTES,
  PROMPT_VERSION,
  parseToolArguments,
  SYSTEM_PROMPT,
  ToolValidationError
} from "../server/agent/protocol.js";

test("v2.7 keeps the shared prefix within the 3600-byte budget", () => {
  assert.equal(PROMPT_VERSION, "song-match-agent-v2.7");
  assert.ok(SYSTEM_PROMPT.includes(PROMPT_VERSION));
  assert.ok(PREFIX_BYTES <= 3600, `${PREFIX_BYTES} bytes`);
});

test("the prompt's evidence examples are parseable and contain only bare IDs", () => {
  const examples = SYSTEM_PROMPT.split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => parseToolArguments("complete_match", line));
  assert.deepEqual(
    examples.map(({ evidence }) => evidence),
    [["candidate-1"], ["call_X"]]
  );
  assert.equal("candidateKey" in examples[1], false);
});

test("check candidates before searching jp, then the account store only as needed", () => {
  assert.match(SYSTEM_PROMPT, /additionalCandidate first[\s\S]*search_apple_music: original title \+ primary artist/);
  assert.match(SYSTEM_PROMPT, /Japanese recordings: jp first if permitted, then accountStorefront if needed/);
  assert.match(SYSTEM_PROMPT, /suggestedSearches are hints, not evidence/);
});

test("negative results warrant a scoped conclusion, not a guess or an endless search", () => {
  assert.match(SYSTEM_PROMPT, /no_match: .*relevant searches .*nothing or only clearly incompatible recordings, stop/);
  assert.match(SYSTEM_PROMPT, /Cite searches; .*searched scope/);
  assert.match(SYSTEM_PROMPT, /uncertain: unresolved plausible candidate or inconclusive search/);
  assert.match(SYSTEM_PROMPT, /Failed searches or exhausted budget alone never justify no_match/);
});

test("short descriptions retain closed schemas and strict argument bounds", () => {
  for (const { function: tool } of AGENT_TOOLS) assert.equal(tool.parameters.additionalProperties, false);
  const query = { term: "曲名 歌手", storefront: "jp", limit: 10 };
  const search = (args: object) => parseToolArguments("search_apple_music", JSON.stringify(args));
  assert.deepEqual(search(query), query);
  for (const invalid of [
    { limit: "1" },
    { limit: 11 },
    { offset: -1 },
    { storefront: "JP" },
    { term: " " },
    { extra: true }
  ])
    assert.throws(() => search({ ...query, ...invalid }), ToolValidationError);
  const result = { outcome: "no_match", reason: "Nothing suitable in jp.", evidence: ["call-1"] };
  const complete = (args: object) => parseToolArguments("complete_match", JSON.stringify(args));
  assert.deepEqual(complete(result), result);
  for (const invalid of [{ outcome: "guess" }, { evidence: undefined }, { reason: "x".repeat(601) }])
    assert.throws(() => complete({ ...result, ...invalid }), ToolValidationError);
});
