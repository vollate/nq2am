import type { AgentAliasResult, AgentCandidateView, AgentConclusion } from "../../src/agent/types.js";
import type { AppleApiSession, AppleSearchPage, AppleSong } from "../../src/apple/api.js";
import { type ArtistAliasSnapshot, runWithArtistAliasSnapshot } from "../../src/apple/artistAliasIndex.js";
import { accountSongUrl, compatibleCatalogMapping } from "../../src/apple/catalogMapping.js";
import {
  aliasKey,
  compareArtistCredits,
  parseRecordingMetadata,
  splitArtistCredits
} from "../../src/apple/recordingMetadata.js";
import { albumSimilarity, unconfirmedMix } from "../../src/apple/scoring.js";
import { compareVersionRelation, REVIEWED_ARTIST_ALIASES } from "../../src/index.js";
import type { AppleCandidate, AppleMatchResult, MatchPreferences } from "../../src/types.js";
import { castMarker, compatibleCreditShape } from "./artistReview.js";
import { assessCandidate, conflictingRecordingLabels, sameLocalizedEntry } from "./assessment.js";
import { type AgentBatch, albumSearchLead } from "./batchReview.js";
import { AGENT_LIMITS } from "./budget.js";
import { AgentError } from "./llm.js";
import { reviewLocalizedMapping } from "./localizedReview.js";
import { parseToolArguments, ToolValidationError } from "./protocol.js";
import { releaseSearchLead } from "./releaseReview.js";
import type { AgentTrace } from "./storage.js";

export function lookupAliases(names: string[], snapshot: ArtistAliasSnapshot): AgentAliasResult {
  let remainingGroups = 5;
  return {
    available: !!snapshot.refreshedAt,
    version: snapshot.refreshedAt ?? null,
    results: [...new Set(names.map(aliasKey))].sort().map((name) => {
      const ids =
        snapshot.groupsByKey?.get(name) ?? (snapshot.groupByKey.has(name) ? [snapshot.groupByKey.get(name)!] : []);
      let groups = ids.map((id) => [...(snapshot.namesByGroup?.get(id) ?? [])]);
      // Version-controlled aliases remain available without downloading the catalog.
      if (!groups.length)
        groups = REVIEWED_ARTIST_ALIASES.map((g) => g.map(aliasKey).sort()).filter((g) => g.includes(name));
      const ambiguous = ids.length > 1;
      const count = groups.length;
      groups = groups.slice(0, remainingGroups);
      remainingGroups -= groups.length;
      return {
        name,
        status: ambiguous ? "ambiguous" : count ? "found" : snapshot.refreshedAt ? "not_found" : "unavailable",
        groups: groups.map((aliases) => ({ aliases: aliases.slice(0, 20), truncated: aliases.length > 20 })),
        truncated: count > groups.length
      };
    })
  };
}

export type QueryCache = Map<string, AppleSong[] | AppleSearchPage>;
type TimingPair = { candidateKey: string; conflictingVersionKey: string; searchRef: string };

export function versionConflict(source: string, candidate: string): boolean {
  return compareVersionRelation(parseRecordingMetadata(source), parseRecordingMetadata(candidate)) === "conflict";
}

function fromSong(song: AppleSong, storefront: string): AppleCandidate {
  if (
    !song ||
    typeof song.id !== "string" ||
    !song.id ||
    song.type !== "songs" ||
    typeof song.attributes?.name !== "string" ||
    typeof song.attributes?.artistName !== "string"
  )
    throw new AgentError("Invalid Apple catalog response");
  const a = song.attributes;
  return {
    id: song.id,
    name: a.name,
    artistName: a.artistName,
    albumName: a.albumName,
    durationMs: a.durationInMillis,
    discNumber: a.discNumber,
    trackNumber: a.trackNumber,
    isrc: a.isrc,
    url: a.url,
    releaseDate: a.releaseDate,
    contentRating: a.contentRating,
    storefront,
    score: 0
  };
}

export class TrackTools {
  private readonly candidates = new Map<string, AppleCandidate>();
  private readonly known = new Map<string, string>();
  private readonly evidence = new Set<string>();
  private readonly searchHits = new Map<string, string>();
  private readonly ambiguousAliasEvidence = new Set<string>();
  private readonly originalKeys: string[] = [];
  private readonly assessments = new Map<string, ReturnType<typeof assessCandidate>>();
  queries = 0;

  constructor(
    readonly original: AppleMatchResult,
    private readonly session: AppleApiSession,
    private readonly aliases: ArtistAliasSnapshot,
    private readonly prefs: MatchPreferences,
    readonly accountStore: string,
    private readonly cache: QueryCache,
    private readonly signal: AbortSignal,
    private readonly trace: AgentTrace,
    private readonly batch?: AgentBatch
  ) {
    for (const candidate of original.candidates ?? [])
      this.originalKeys.push(this.register(structuredClone(candidate)));
  }

  private candidateFor(key: string): AppleCandidate {
    const candidate = this.candidates.get(key);
    if (!candidate) throw new AgentError("Unknown internal candidate key");
    return candidate;
  }

  private register(candidate: AppleCandidate): string {
    const identity = `${candidate.storefront ?? "unknown"}:${candidate.id}`;
    const existing = this.known.get(identity);
    if (existing) {
      const old = this.candidateFor(existing);
      if (
        (
          [
            "name",
            "artistName",
            "albumName",
            "durationMs",
            "isrc",
            "discNumber",
            "trackNumber",
            "releaseDate",
            "url",
            "contentRating"
          ] as const
        ).some((key) => old[key] !== candidate[key])
      ) {
        // The catalog can correct metadata between ordinary retrieval and Agent review.
        // Never reuse a score, eligibility decision or mapping from the stale record.
        this.candidates.set(existing, candidate);
        this.assessments.delete(existing);
        this.searchHits.delete(existing);
      }
      return existing;
    }
    const key = `candidate-${this.candidates.size + 1}`;
    this.known.set(identity, key);
    this.candidates.set(key, candidate);
    return key;
  }

  private check(key: string) {
    let checked = this.assessments.get(key);
    if (!checked) {
      checked = assessCandidate(
        this.original.track,
        this.candidateFor(key),
        this.aliases,
        this.accountStore,
        this.batch
      );
      this.assessments.set(key, checked);
    }
    return checked;
  }

  /** Evidence scoped to a sibling album is a search lead, never a selection. */
  batchAlbumLead() {
    return (
      releaseSearchLead(this.original.track, this.aliases, this.batch?.index) ??
      albumSearchLead(this.batch, this.original.track, this.accountStore)
    );
  }

  // A sibling song may already have looked up this album in the account
  // store. Re-expose the page via the normal budgeted tool, not by silently
  // assigning candidate keys or using an earlier track's evidence.
  cachedAlbumLead(): string | undefined {
    const { albumName, durationMs } = this.original.track;
    const term = albumName?.trim();
    if (!term || term.length > 200 || !durationMs) return;
    const page = this.cache.get(JSON.stringify(["search-page", this.accountStore, term, 0, 10]));
    if (
      page &&
      !Array.isArray(page) &&
      page.songs.some(
        ({ attributes: a }) =>
          a.durationInMillis &&
          Math.abs(a.durationInMillis - durationMs) <= 500 &&
          albumSimilarity(term, a.albumName) === 1
      )
    )
      return term;
  }

  // Include unseen originals and every search result, without exposing extra
  // evidence keys. A missing credit or unknown duration is NOT a hard rejection.
  onlyIncompatible(): boolean {
    for (const key of this.candidates.keys()) {
      const check = this.check(key);
      if (check.duration.status !== "mismatch" && check.version !== "conflict") return false;
    }
    return true;
  }

  // A title or credit that still needs the model must not be hidden by the
  // deterministic path. Conversely, unrelated noise near the same duration
  // should not stop the server from checking the second storefront.
  hasLead(): boolean {
    for (const key of this.candidates.keys()) {
      const a = this.check(key);
      if (
        a.version !== "conflict" &&
        a.duration.status !== "mismatch" &&
        (a.title.normalizedEqual || a.artistIdentity.status !== "unknown" || a.duration.status === "unknown")
      )
        return true;
    }
    return false;
  }

  // A runtime shared with a known incompatible edition of the same song is
  // not an independent witness to a different byline. Compare visible entries
  // only, in one storefront. This can never establish a match or close a search.
  timingPairs(accountRefs: readonly string[]): TimingPair[] {
    const { track } = this.original;
    if (track.artists.length !== 1 || splitArtistCredits(track.artists).length !== 1) return [];
    const conflicts = new Map<number, string | null>();
    for (const [key, c] of this.candidates) {
      if (!this.evidence.has(key) || c.storefront !== this.accountStore || !c.durationMs) continue;
      const a = this.check(key);
      if (a.duration.deltaMs === null || a.duration.deltaMs > 500 || !a.title.normalizedEqual) continue;
      if (a.version === "conflict" && a.blockers.length === 1 && a.artistIdentity.status === "supported")
        conflicts.set(c.durationMs, conflicts.has(c.durationMs) ? null : key);
    }
    const pairs: TimingPair[] = [];
    if (!conflicts.size) return pairs;
    for (const [key, searchRef] of this.searchHits) {
      if (!accountRefs.includes(searchRef)) continue;
      const c = this.candidateFor(key);
      const other = c.durationMs && conflicts.get(c.durationMs);
      if (!other || (c.isrc && c.isrc === this.candidateFor(other).isrc)) continue;
      const a = this.check(key);
      if (!a.title.normalizedEqual || a.version !== "agree" || a.artistIdentity.status !== "unknown") continue;
      if (a.blockers.length !== 1 || albumSimilarity(track.albumName, c.albumName) === 1) continue;
      if (!compatibleCreditShape(track.artists[0], c.artistName) || splitArtistCredits([c.artistName]).length !== 1)
        continue;
      // Localized credits can look completely unrelated under edit distance.
      const latin = /\p{Script=Latin}/u;
      if (latin.test(track.artists[0]) !== latin.test(c.artistName)) continue;
      const credits = runWithArtistAliasSnapshot(this.aliases, () =>
        compareArtistCredits(track.artists, [c.artistName])
      );
      if (!credits.hasPrimaryRelationship) pairs.push({ candidateKey: key, conflictingVersionKey: other, searchRef });
    }
    return pairs;
  }

  // Near-identical timing plus the title OR the release is a plausible lead,
  // never proof of a vocalist. A reissue may have different album metadata.
  private unresolvedCredit(evidence: string[], timingPairs: TimingPair[]) {
    const reviewed = new Set<string>();
    for (const { candidateKey, conflictingVersionKey, searchRef } of timingPairs) {
      if (evidence.includes(candidateKey) && evidence.includes(conflictingVersionKey) && evidence.includes(searchRef))
        reviewed.add(candidateKey);
    }
    for (const [key, candidate] of this.candidates) {
      const a = this.check(key);
      if (a.version === "conflict" || a.duration.status === "mismatch") continue;
      const albumAgrees = albumSimilarity(this.original.track.albumName, candidate.albumName) === 1;
      if (
        (albumAgrees && a.duration.deltaMs !== null && a.duration.deltaMs <= 500) ||
        (a.artistIdentity.status === "supported" &&
          (a.title.normalizedEqual || albumAgrees || a.duration.deltaMs === 0)) ||
        (a.title.normalizedEqual &&
          (a.artistIdentity.status === "ambiguous" ||
            albumAgrees ||
            (a.duration.deltaMs !== null && a.duration.deltaMs <= 500 && !reviewed.has(key))))
      )
        return a;
    }
    return undefined;
  }

  /** Reconfirm the ordinary matcher's empty account lookup, never a failed request.
   * A plausible different ISRC must still be investigated by the model. */
  async confirmUnavailable(): Promise<AgentConclusion | undefined> {
    const missing = this.original.unavailableRecording;
    if (
      !missing ||
      this.original.status !== "not_found" ||
      missing.storefront !== this.accountStore ||
      !/^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/.test(missing.isrc) ||
      !this.original.candidates?.some((c) => c.isrc === missing.isrc && c.storefront !== this.accountStore)
    )
      return;
    for (const [key, candidate] of this.candidates) {
      const a = this.check(key);
      if (
        (candidate.isrc !== missing.isrc || candidate.storefront === this.accountStore) &&
        a.version !== "conflict" &&
        a.duration.status !== "mismatch" &&
        (a.title.normalizedEqual || a.artistIdentity.status === "supported")
      )
        return;
    }
    this.count(AGENT_LIMITS.explorationQueries);
    const evidenceRef = "account-isrc";
    await this.trace({ event: "mapping_request", ...missing, evidenceRef });
    // A previous track's cached miss is not an independent second confirmation.
    this.cache.delete(JSON.stringify(["isrc", this.accountStore, missing.isrc]));
    const candidates = await this.query("isrc", missing.isrc, this.accountStore);
    await this.trace({ event: "mapping_result", candidates, evidenceRef });
    if (candidates.length) return;
    return {
      outcome: "no_match",
      absence: { scope: "storefront_isrc", storefronts: [this.accountStore] },
      evidence: [evidenceRef],
      reason: `The recording was found in another storefront, but its ISRC returned no songs in ${this.accountStore.toUpperCase()}.`
    };
  }

  private view(key: string): AgentCandidateView {
    this.evidence.add(key);
    const c = this.candidateFor(key);
    const assessment = this.check(key);
    return {
      candidateKey: key,
      name: c.name,
      artistName: c.artistName,
      albumName: c.albumName,
      durationMs: c.durationMs,
      isrc: c.isrc,
      storefront: c.storefront,
      releaseDate: c.releaseDate,
      // Compact per-candidate feedback avoids repeating full source metadata in every page.
      // Full evidence/measurements are persisted with the validated conclusion.
      assessment: {
        titleNormalizedEqual: assessment.title.normalizedEqual,
        ...(assessment.artistIdentity.releaseCredit ? { reviewedReleaseCredit: true } : {}),
        ...(assessment.artistIdentity.catalogCredit
          ? {
              creditBasis: [
                `${assessment.artistIdentity.catalogCredit.source}: verified release track credits`,
                ...(assessment.versionBasis ? [assessment.versionBasis] : [])
              ]
            }
          : assessment.artistIdentity.anchors
            ? { creditBasis: assessment.artistIdentity.anchors }
            : {}),
        artistIdentity: assessment.artistIdentity.status,
        version: assessment.version,
        duration: assessment.duration.status,
        durationDeltaMs: assessment.duration.deltaMs,
        blockers: assessment.blockers
      }
    };
  }

  /** Proactively inspect actual disputes, once per track. The model gets compact
   * status, not entire ambiguous groups. Identity checks use the untruncated
   * frozen index, never model claims or a truncated tool result. */
  async inspectCredits() {
    if (!this.aliases.refreshedAt || !this.aliases.groupsByKey) return;
    const track = this.original.track;
    // Explain a verified track-level lead before spending the only proactive
    // lookup on a higher-ranked but already blocked recording.
    const visible = [...this.candidates].filter(([key]) => this.evidence.has(key));
    const priority = (key: string) => {
      const a = this.check(key);
      return a.blockers.length ? 0 : a.artistIdentity.catalogCredit || a.artistIdentity.anchors ? 2 : 1;
    };
    for (const [key, c] of visible.sort(([a], [b]) => priority(b) - priority(a))) {
      const a = this.check(key);
      if (
        a.version === "conflict" ||
        a.duration.status !== "agrees" ||
        !(
          a.title.normalizedEqual ||
          a.artistIdentity.catalogCredit ||
          albumSimilarity(track.albumName, c.albumName) === 1
        )
      )
        continue;
      const { artistIdentity: identity } = a;
      const guests = parseRecordingMetadata(c.name).featuredArtists;
      if (
        identity.status === "supported" &&
        !identity.anchors &&
        !identity.catalogCredit &&
        !guests.length &&
        !a.blockers.includes("featured_artist_unconfirmed")
      )
        continue;
      const names = [
        ...new Set(
          [
            ...track.artists,
            ...guests,
            c.artistName,
            ...parseRecordingMetadata(track.originalName).featuredArtists
          ].filter((n) => n.trim() && n.length <= 200)
        )
      ].slice(0, 5);
      if (!names.length) return;
      const call = {
        id: "artist-check",
        type: "function",
        function: { name: "lookup_artist_aliases", arguments: JSON.stringify({ names }) }
      };
      await this.trace({ event: "tool_request", origin: "specialist", call });
      const output = (await this.execute(call.function.name, call.function.arguments, call.id)) as AgentAliasResult;
      await this.trace({
        event: "tool_result",
        origin: "specialist",
        tool_call_id: call.id,
        result: { ...output, ok: true, evidenceRef: call.id }
      });
      const statuses = output.results.map(({ name, status }) => [name, status]);
      await this.trace({ event: "artist_review", candidateKey: key, statuses, identity });
      const alternatives = output.results
        .filter((r) => r.status === "found")
        .flatMap(
          (r) =>
            r.groups[0]?.aliases
              .filter((n) => n !== r.name && n.length <= 40 && this.aliases.groupByKey.has(n))
              .slice(0, 2)
              .map((n) => [r.name, n]) ?? []
        )
        .slice(0, 3);
      return {
        candidateKey: key,
        checkedNames: statuses,
        ...(!this.ambiguousAliasEvidence.has(call.id) ? { evidenceRef: call.id } : {}),
        ...(alternatives.length ? { aliases: alternatives } : {}),
        ...(identity.catalogCredit ? { trackCredit: identity.catalogCredit } : {}),
        ...(identity.anchors || identity.catalogCredit ? { links: identity.pairs.slice(0, 5) } : {})
      };
    }
  }

  // Keep pagination stable. Surface at most one later local recording without granting
  // evidence for the rest of the scan or promoting a title-only similarity.
  additionalCandidate(): AgentCandidateView | undefined {
    for (const key of this.originalKeys.slice(0, 50)) {
      const candidate = this.candidateFor(key);
      const check = this.check(key);
      const credited = !!check.artistIdentity.catalogCredit;
      if (candidate.storefront !== this.accountStore && !(credited && candidate.isrc)) continue;
      if (
        check.blockers.length ||
        !check.title.source ||
        (!check.title.normalizedEqual && !credited) ||
        check.duration.status !== "agrees"
      )
        continue;
      return this.evidence.has(key) ? undefined : this.view(key);
    }
    return undefined;
  }

  /** Point the model at an already visible, independently credited local
   * release. A localized title need not compare equal to its Japanese name. */
  reviewedLocalRelease() {
    let lead: { candidateKey: string; verified: string; credits: [string, string][] } | undefined;
    for (const [key, candidate] of this.candidates) {
      if (candidate.storefront !== this.accountStore || !this.evidence.has(key)) continue;
      const assessment = this.check(key);
      const credit = assessment.artistIdentity.releaseCredit;
      if (
        !credit ||
        assessment.blockers.length ||
        assessment.version !== "agree" ||
        assessment.duration.status !== "agrees"
      )
        continue;
      if (lead) return;
      lead = {
        candidateKey: key,
        verified:
          "Account store: verified localized title and artist credits from the release tracklist and Apple metadata. Applies only to this release.",
        credits: credit.pairs
      };
    }
    return lead;
  }

  initialCandidates(): AgentCandidateView[] {
    return this.originalKeys.slice(0, 5).map((key) => this.view(key));
  }

  allowedEvidence(): { allowedEvidence: string[]; evidenceListTruncated: boolean } {
    return { allowedEvidence: [...this.evidence].slice(0, 40), evidenceListTruncated: this.evidence.size > 40 };
  }

  private count(maximum: number = AGENT_LIMITS.queries): void {
    this.signal.throwIfAborted();
    if (this.queries >= maximum) throw new AgentError("Query tool limit exceeded");
    this.queries++;
  }

  private store(value: string): string {
    if (!/^[a-z]{2}$/.test(value)) throw new AgentError("Invalid storefront");
    if (!this.prefs.nativeSearch && value !== this.accountStore && value !== this.prefs.storefront)
      throw new AgentError("Cross-store search disabled");
    return value;
  }

  private async query(kind: "search" | "isrc", term: string, store: string): Promise<AppleCandidate[]> {
    this.signal.throwIfAborted();
    const key = JSON.stringify([kind, store, term]);
    const cached = this.cache.get(key);
    let songs = Array.isArray(cached) ? cached : undefined;
    if (!songs) {
      try {
        songs =
          kind === "search"
            ? await this.session.search(term, store, this.signal)
            : await this.session.songsByIsrc(term, store, this.signal);
      } catch {
        this.signal.throwIfAborted();
        throw new AgentError("Apple catalog query failed");
      }
      this.signal.throwIfAborted();
      this.cache.set(key, songs);
    }
    return songs.map((song) => fromSong(song, store));
  }

  private async searchPage(term: string, store: string, offset: number, limit: number) {
    if (!this.session.searchPage) {
      // Legacy adapters expose just one fetched upstream page; its end is NOT catalog exhaustion.
      const fetched = await this.query("search", term, store);
      const page = fetched.slice(offset, offset + limit);
      const more = offset + page.length < fetched.length;
      return {
        candidates: page.map((c) => this.view(this.register(c))),
        offset,
        total: null,
        hasMore: more ? true : null,
        nextOffset: more ? offset + page.length : null,
        pagination: "cached-page-only",
        fetchedCount: fetched.length
      };
    }
    const key = JSON.stringify(["search-page", store, term, offset, limit]);
    const cached = this.cache.get(key);
    let page = cached && !Array.isArray(cached) ? cached : undefined;
    if (!page) {
      try {
        page = await this.session.searchPage(term, store, offset, limit, this.signal);
      } catch {
        this.signal.throwIfAborted();
        throw new AgentError("Apple catalog query failed");
      }
      this.signal.throwIfAborted();
      if (
        !page ||
        !Array.isArray(page.songs) ||
        page.songs.length > limit ||
        ![true, false, null].includes(page.hasMore) ||
        (page.hasMore === true &&
          (!Number.isSafeInteger(page.nextOffset) || page.nextOffset! <= offset || page.nextOffset! > 100000)) ||
        (page.hasMore !== true && page.nextOffset !== null) ||
        (page.total !== null && (!Number.isSafeInteger(page.total) || page.total < offset + page.songs.length))
      )
        throw new AgentError("Invalid Apple catalog page");
      this.cache.set(key, page);
    }
    return {
      candidates: page.songs.map((song) => this.view(this.register(fromSong(song, store)))),
      offset,
      total: page.total,
      hasMore: page.hasMore,
      nextOffset: page.nextOffset,
      pagination: "catalog"
    };
  }

  async execute(name: string, text: string, callId: string): Promise<unknown> {
    // A provider id is an evidence reference, not a way to disclose an unseen candidate.
    if (/^candidate-\d+$/.test(callId)) throw new AgentError("Tool call id conflicts with candidate namespace");
    const args = parseToolArguments(name, text);
    if (name === "complete_match") throw new AgentError("Conclusion must be validated separately");
    this.count(AGENT_LIMITS.explorationQueries);
    let output: unknown;
    if (name === "lookup_artist_aliases") {
      const aliases = lookupAliases(args.names, this.aliases);
      if (aliases.results.some((result) => result.status === "ambiguous")) this.ambiguousAliasEvidence.add(callId);
      output = aliases;
    } else if (name === "get_track_candidates")
      output = {
        offset: args.offset,
        total: this.originalKeys.length,
        hasMore: args.offset + args.limit < this.originalKeys.length,
        nextOffset: args.offset + args.limit < this.originalKeys.length ? args.offset + args.limit : null,
        candidates: this.originalKeys.slice(args.offset, args.offset + args.limit).map((key) => this.view(key))
      };
    else if (name === "search_apple_music") {
      const page = await this.searchPage(args.term, this.store(args.storefront), args.offset ?? 0, args.limit);
      for (const c of page.candidates) this.searchHits.set(c.candidateKey, callId);
      output = page;
    } else {
      const candidates = (await this.query("isrc", args.isrc, this.store(args.storefront))).slice(0, 10);
      output = {
        offset: 0,
        total: null,
        hasMore: null,
        nextOffset: null,
        candidates: candidates.map((candidate) => this.view(this.register(candidate)))
      };
    }
    this.evidence.add(callId);
    return output;
  }

  async complete(
    text: string,
    timingPairs: TimingPair[] = []
  ): Promise<{ conclusion: AgentConclusion; selected?: AppleCandidate; account?: AppleCandidate }> {
    const conclusion = parseToolArguments("complete_match", text) as AgentConclusion;
    this.signal.throwIfAborted();
    if (conclusion.evidence.some((ref) => !this.evidence.has(ref)))
      throw new ToolValidationError(
        "UNKNOWN_EVIDENCE",
        "Unknown evidence reference; copy exposed candidateKeys or successful evidenceRef values",
        [{ path: "evidence", message: "ISRCs and invented tool-name labels are not references" }]
      );
    if (conclusion.outcome === "no_match") {
      if (conclusion.candidateKey)
        throw new ToolValidationError("NON_MATCH_CANDIDATE", "Non-match conclusion cannot select a candidate", [
          { path: "candidateKey", message: "Omit this field entirely for no_match" }
        ]);
      const plausible = this.unresolvedCredit(conclusion.evidence, timingPairs);
      if (plausible) {
        conclusion.assessment = plausible;
        conclusion.reason = "No verified match: the available credits, release or duration do not establish identity.";
      }
      return { conclusion };
    }
    const candidate =
      conclusion.candidateKey && this.evidence.has(conclusion.candidateKey)
        ? this.candidates.get(conclusion.candidateKey)
        : undefined;
    if (!candidate || !conclusion.evidence.includes(conclusion.candidateKey!))
      throw new ToolValidationError("INVALID_CANDIDATE", "Unknown or uncited candidateKey", [
        { path: "candidateKey", message: "Choose an exposed candidateKey and include it in evidence" }
      ]);
    const assessment = assessCandidate(this.original.track, candidate, this.aliases, this.accountStore, this.batch);
    if (conclusion.evidence.some((ref) => this.ambiguousAliasEvidence.has(ref)))
      assessment.blockers.push("ambiguous_alias_reference");
    conclusion.assessment = assessment;
    if (assessment.blockers.length)
      return {
        conclusion: {
          outcome: "no_match",
          reason: `Recording identity check failed: ${assessment.blockers.join(", ")}. Original selection preserved.`,
          evidence: conclusion.evidence,
          assessment
        }
      };
    const selected = { ...candidate };
    let account: AppleCandidate | undefined;
    // Never trust an old addableId from another account/storefront. Verify foreign IDs by ISRC now.
    if (candidate.storefront === this.accountStore) selected.addableId = candidate.id;
    else {
      if (candidate.isrc && /^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/.test(candidate.isrc)) {
        this.count();
        await this.trace({ event: "mapping_request", isrc: candidate.isrc, storefront: this.accountStore });
        const matches = await this.query("isrc", candidate.isrc, this.accountStore);
        await this.trace({ event: "mapping_result", candidates: matches });
        account = runWithArtistAliasSnapshot(this.aliases, () =>
          matches.find((c) => {
            if (
              conflictingRecordingLabels(candidate.name, c.name) ||
              unconfirmedMix(candidate.albumName, c.albumName) ||
              (candidate.contentRating && c.contentRating && candidate.contentRating !== c.contentRating)
            )
              return false;
            if (
              candidate.id === c.id &&
              ((candidate.trackNumber && c.trackNumber && candidate.trackNumber !== c.trackNumber) ||
                (candidate.discNumber && c.discNumber && candidate.discNumber !== c.discNumber))
            )
              return false;
            const localized = () => {
              if (
                assessment.title.normalizedEqual &&
                assessment.version === "agree" &&
                assessment.duration.status === "agrees" &&
                reviewLocalizedMapping(candidate, c, this.aliases)
              ) {
                assessment.mappingBasis = "localized_credits";
                return true;
              }
              return false;
            };
            // Flattened catalog credits can preserve every name while swapping
            // actors between characters. Require a complete binding proof.
            if (
              [candidate.artistName, c.artistName, candidate.name, c.name].some((s) => castMarker.test(s)) &&
              (candidate.artistName !== c.artistName || candidate.name !== c.name)
            )
              return localized();
            if (!compatibleCatalogMapping(candidate, c)) return localized();
            // Carry the explicitly verified cover-release context through a
            // localization, only after the native/target versions agree.
            const requested =
              assessment.versionBasis === "cover_release"
                ? { ...this.original.track, originalName: `${this.original.track.originalName} (Cover)` }
                : this.original.track;
            const check = assessCandidate(requested, c, this.aliases, this.accountStore, this.batch);
            if (!check.blockers.length) {
              assessment.mappingBasis = "account_metadata";
              // A straightforward native byline must not conceal conditional
              // evidence needed only to approve the account-store equivalent.
              if (check.artistIdentity.anchors?.length || check.artistIdentity.catalogCredit)
                assessment.accountEvidence = {
                  artistIdentity: check.artistIdentity,
                  ...(check.versionBasis ? { versionBasis: check.versionBasis } : {})
                };
            } else if (
              !assessment.artistIdentity.anchors &&
              !assessment.artistIdentity.catalogCredit &&
              sameLocalizedEntry(candidate, c, assessment, check)
            )
              assessment.mappingBasis = "localized_catalog_id";
            else return localized();
            return true;
          })
        );
        selected.addableId = account?.id;
      } else selected.addableId = undefined;
      if (!selected.addableId) {
        assessment.accountAvailability = "unverified";
        assessment.blockers.push("account_store_unverified");
        return {
          conclusion: {
            outcome: "no_match",
            reason: "No verified match in the account storefront.",
            evidence: conclusion.evidence,
            assessment
          }
        };
      }
      assessment.accountAvailability = "verified";
    }
    selected.addableStorefront = this.accountStore;
    this.signal.throwIfAborted();
    return { conclusion, selected, account };
  }

  applied(selected: AppleCandidate): AppleMatchResult {
    const candidates = [...(this.original.candidates ?? [])];
    const index = candidates.findIndex((c) => c.id === selected.id && c.storefront === selected.storefront);
    if (index >= 0) candidates[index] = selected;
    else candidates.push(selected);
    const result = {
      ...this.original,
      status: "matched" as const,
      selectedId: selected.id,
      appleMusicId: selected.addableId,
      appleMusicUrl: accountSongUrl(selected),
      selectionSource: "agent" as const,
      candidates,
      reason: undefined
    };
    delete result.requestFailure;
    delete result.unavailableRecording;
    return result;
  }
}
