import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { REVIEWED_ARTIST_ALIASES } from "../../src/apple/artistAliases.js";
import type { ArtistAliasSnapshot } from "../../src/apple/artistAliasIndex.js";
import { aliasKey, parseRecordingMetadata } from "../../src/apple/recordingMetadata.js";
import { getDataDir } from "../../src/dataDir.js";
import type { MatchPreferences, NormalizedTrack } from "../../src/types.js";
import type { Task } from "../state.js";
import type { budgetStatus } from "./budget.js";
import { AgentLog } from "./storage.js";

export type RecoverySearch = { term: string; storefront: string; offset: number; limit: number };
type SearchedPage = Omit<RecoverySearch, "limit"> & { nextOffset?: number | null };
type RecoverySearchInput = {
  track: NormalizedTrack;
  accountStorefront: string;
  preferences: Pick<MatchPreferences, "storefront" | "nativeSearch">;
  /** Server-detected native storefronts, in preference order. */
  nativeStorefronts?: readonly string[];
  aliases: ArtistAliasSnapshot;
  /** Only populate nextOffset from a successful search tool response. */
  searched?: readonly SearchedPage[];
  budget: Pick<ReturnType<typeof budgetStatus>, "finishRequired" | "explorationQueriesRemaining">;
};

// Ornament removal is a fallback query only: keep edit/remix markers,
// artist punctuation and the unmodified source used by the reviewers.
export function alternateTitleSearch({
  track,
  preferences,
  aliases,
  accountStorefront,
  nativeStorefronts,
  budget
}: RecoverySearchInput): RecoverySearch | undefined {
  if (budget.finishRequired || budget.explorationQueriesRemaining < 1) return;
  const artist = track.artists[0]?.trim();
  const title = tidy(track.originalName);
  const clean = title.replace(/^(?:\p{So}\uFE0F?|\s)+|(?:\p{So}\uFE0F?|\s)+$/gu, "");
  if (!artist || !clean || clean === title || !aliasKey(clean) || aliasKey(clean) !== aliasKey(title)) return;
  const group = aliases.groupByKey.get(aliasKey(artist));
  const kana =
    group !== undefined &&
    aliases.namesByGroup?.get(group)?.some((name) => /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(name));
  const storefront = (preferences.nativeSearch && (nativeStorefronts?.[0] || (kana && "jp"))) || accountStorefront;
  const term = `${clean} ${artist}`;
  if (/^[a-z]{2}$/u.test(storefront) && term.length <= 200)
    return { term, storefront, offset: 0, limit: SEARCH_PAGE_SIZE };
}

const RECOVERY_SEARCH_LIMIT = 4;
const SEARCH_PAGE_SIZE = 10;
const tidy = (text: string) => text.replace(/\s+/gu, " ").trim();
const searchKey = ({ storefront, term, offset }: Pick<RecoverySearch, "storefront" | "term" | "offset">) =>
  JSON.stringify([storefront, tidy(term.normalize("NFKC")).toLowerCase(), offset]);

/**
 * Suggest arguments for ordinary search_apple_music calls, not evidence or a conclusion. The live
 * caller must pass them through the usual exploration admission, tool execution and evidence checks.
 * This planner does no I/O and is separate from restart recovery below.
 */
export function planAgentRecoverySearches(input: RecoverySearchInput): RecoverySearch[] {
  const { track, aliases, budget, accountStorefront, preferences, searched = [], nativeStorefronts = [] } = input;
  if (budget.finishRequired || !Number.isSafeInteger(budget.explorationQueriesRemaining)) return [];
  const cap = Math.min(RECOVERY_SEARCH_LIMIT, budget.explorationQueriesRemaining);
  if (cap <= 0 || !/^[a-z]{2}$/.test(accountStorefront)) return [];
  const native = preferences.nativeSearch ? nativeStorefronts.filter((store) => /^(?:cn|jp|kr)$/.test(store)) : [];
  // Keep suggestions consistent with the prompt without opening any new storefronts.
  const stores = [accountStorefront, preferences.storefront, ...native];
  if (native[0] === "jp") stores.unshift("jp");
  const storefronts = [...new Set(stores.filter((store) => /^[a-z]{2}$/.test(store)))];
  const allowed = new Set(storefronts);
  const seen = new Set(searched.map(searchKey));
  const plan: RecoverySearch[] = [];
  const append = (search: RecoverySearch) => {
    if (plan.length >= cap || !allowed.has(search.storefront) || !search.term.trim() || search.term.length > 200)
      return false;
    const key = searchKey(search);
    if (seen.has(key)) return false;
    seen.add(key);
    plan.push(search);
    return true;
  };

  // Try one unseen continuation without spending the whole fallback on a shallow query's pages.
  for (const { term, storefront, offset, nextOffset } of searched) {
    if (
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      typeof nextOffset === "number" &&
      Number.isSafeInteger(nextOffset) &&
      nextOffset > offset &&
      nextOffset <= 100000 &&
      append({ term, storefront, offset: nextOffset, limit: SEARCH_PAGE_SIZE })
    )
      break;
  }
  if (plan.length >= cap) return plan;

  const title = tidy(track.originalName);
  if (!title) return plan;
  const { baseTitle, featuredArtists } = parseRecordingMetadata(title);
  const base = baseTitle || title;
  const [primary = "", ...otherArtists] = track.artists.map(tidy).filter(Boolean);
  const primaryKey = aliasKey(primary);
  const group = aliases.groupByKey.get(primaryKey);
  const ambiguous = (key: string) => (aliases.groupsByKey?.get(key)?.length ?? 0) > 1;
  const alternatives = new Map<string, string>();
  if (primaryKey && !ambiguous(primaryKey)) {
    const reviewed = REVIEWED_ARTIST_ALIASES.find((names) => names.some((name) => aliasKey(name) === primaryKey));
    for (const name of [
      ...(reviewed ?? []),
      ...(group === undefined ? [] : (aliases.namesByGroup?.get(group) ?? []))
    ]) {
      const key = aliasKey(name);
      if (!key || key === primaryKey || ambiguous(key) || alternatives.has(key)) continue;
      if (tidy(`${base} ${name}`).length > 200) continue;
      alternatives.set(key, name);
      if (alternatives.size === 2) break;
    }
  }

  // Preserve the original version wording as a search option; cleaned titles and artist aliases
  // broaden retrieval only, without changing the source track used for identity assessment.
  const terms = [
    `${title} ${primary}`,
    ...(primary ? [`${base} ${primary}`] : []),
    ...[...alternatives.values()].map((name) => `${base} ${name}`),
    ...[...otherArtists.slice(0, 2), ...featuredArtists.slice(0, 2)].map((name) => `${base} ${name}`),
    ...(track.albumName?.trim() ? [`${base} ${track.albumName}`] : []),
    base
  ];
  for (const term of terms) {
    for (const storefront of storefronts) {
      append({ term: tidy(term), storefront, offset: 0, limit: SEARCH_PAGE_SIZE });
      if (plan.length >= cap) return plan;
    }
  }
  return plan;
}

/** Recovery never creates a session or calls a provider. Completed rows remain untouched. */
export async function interruptAgentTask(task: Task, now = Date.now): Promise<void> {
  const run = task.agentRun;
  if (!run || run.status !== "running") return;
  run.status = "interrupted";
  run.currentIndex = undefined;
  run.error = "Agent interrupted by server restart; not resumed.";
  task.status = task.matchReport ? "matched" : "match_failed";
  task.matchProgress = undefined;
  const interrupted: number[] = [];
  for (const [index, row] of (task.matchReport?.results ?? []).entries()) {
    if (row.agentAttempt?.runId === run.runId && ["pending", "running"].includes(row.agentAttempt.status)) {
      row.agentAttempt.status = "interrupted";
      row.agentAttempt.error = run.error;
      row.agentAttempt.completedAt = new Date(now()).toISOString();
      interrupted.push(index);
    }
  }
  try {
    if (!/^[0-9a-f-]{36}$/i.test(run.runId)) throw new Error("Invalid persisted run ID");
    // Reconstruct paths; never trust an arbitrary path in persisted task data.
    const log = new AgentLog(join(getDataDir(), "agent-runs", run.runId));
    const previous = JSON.parse(await readFile(join(log.dir, "manifest.json"), "utf8"));
    for (const index of interrupted) {
      const row = task.matchReport!.results[index];
      const stored = JSON.parse(await readFile(join(log.dir, `track-${index}/result.json`), "utf8"));
      await log.trace(index)({ event: "interrupted", attempt: row.agentAttempt });
      await log.json(`track-${index}/result.json`, { ...stored, conclusion: row.agentAttempt, applied: row });
    }
    await log.json("manifest.json", { ...previous, ...run });
  } catch {
    run.error += " Recovery log update failed; check the data directory.";
  }
}
