import type { AgentAliasResult, AgentCandidateView, AgentConclusion } from "../../src/agent/types.js";
import type { AppleApiSession, AppleSearchPage, AppleSong } from "../../src/apple/api.js";
import type { ArtistAliasSnapshot } from "../../src/apple/artistAliasIndex.js";
import { aliasKey, parseRecordingMetadata } from "../../src/apple/recordingMetadata.js";
import { compareVersionRelation, REVIEWED_ARTIST_ALIASES } from "../../src/index.js";
import type { AppleCandidate, AppleMatchResult, MatchPreferences } from "../../src/types.js";
import { assessCandidate } from "./assessment.js";
import { AGENT_LIMITS } from "./budget.js";
import { AgentError } from "./llm.js";
import { parseToolArguments, ToolValidationError } from "./protocol.js";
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
  private readonly ambiguousAliasEvidence = new Set<string>();
  private readonly originalKeys: string[] = [];
  queries = 0;

  constructor(
    readonly original: AppleMatchResult,
    private readonly session: AppleApiSession,
    private readonly aliases: ArtistAliasSnapshot,
    private readonly prefs: MatchPreferences,
    readonly accountStore: string,
    private readonly cache: QueryCache,
    private readonly signal: AbortSignal,
    private readonly trace: AgentTrace
  ) {
    for (const candidate of original.candidates ?? [])
      this.originalKeys.push(this.register(structuredClone(candidate)));
  }

  private register(candidate: AppleCandidate): string {
    const identity = `${candidate.storefront ?? "unknown"}:${candidate.id}`;
    const existing = this.known.get(identity);
    if (existing) return existing;
    const key = `candidate-${this.candidates.size + 1}`;
    this.known.set(identity, key);
    this.candidates.set(key, candidate);
    return key;
  }

  private view(key: string): AgentCandidateView {
    this.evidence.add(key);
    const c = this.candidates.get(key)!;
    const assessment = assessCandidate(this.original.track, c, this.aliases, this.accountStore);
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
        artistIdentity: assessment.artistIdentity.status,
        version: assessment.version,
        duration: assessment.duration.status,
        durationDeltaMs: assessment.duration.deltaMs,
        blockers: assessment.blockers
      }
    };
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
    else if (name === "search_apple_music")
      output = await this.searchPage(args.term, this.store(args.storefront), args.offset ?? 0, args.limit);
    else {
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

  async complete(text: string): Promise<{ conclusion: AgentConclusion; selected?: AppleCandidate }> {
    const conclusion = parseToolArguments("complete_match", text) as AgentConclusion;
    this.signal.throwIfAborted();
    if (conclusion.evidence.some((ref) => !this.evidence.has(ref)))
      throw new ToolValidationError(
        "UNKNOWN_EVIDENCE",
        "Unknown evidence reference; copy exposed candidateKeys or successful evidenceRef values",
        [{ path: "evidence", message: "ISRCs and invented tool-name labels are not references" }]
      );
    if (conclusion.outcome !== "matched") {
      if (conclusion.candidateKey)
        throw new ToolValidationError("NON_MATCH_CANDIDATE", "Non-match conclusion cannot select a candidate", [
          { path: "candidateKey", message: "Omit this field entirely for no_match or uncertain" }
        ]);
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
    const assessment = assessCandidate(this.original.track, candidate, this.aliases, this.accountStore);
    if (conclusion.evidence.some((ref) => this.ambiguousAliasEvidence.has(ref)))
      assessment.blockers.push("ambiguous_alias_reference");
    conclusion.assessment = assessment;
    if (assessment.blockers.length)
      return {
        conclusion: {
          outcome: "uncertain",
          reason: `Server could not validate recording identity: ${assessment.blockers.join(", ")}. Original selection preserved.`,
          evidence: conclusion.evidence,
          assessment
        }
      };
    const selected = { ...candidate };
    // Never trust an old addableId from another account/storefront. Verify foreign IDs by ISRC now.
    if (candidate.storefront === this.accountStore) selected.addableId = candidate.id;
    else {
      if (candidate.isrc && /^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/.test(candidate.isrc)) {
        this.count();
        await this.trace({ event: "mapping_request", isrc: candidate.isrc, storefront: this.accountStore });
        const matches = await this.query("isrc", candidate.isrc, this.accountStore);
        await this.trace({ event: "mapping_result", candidates: matches });
        const mapped = matches.find(
          (c) =>
            c.isrc === candidate.isrc &&
            !versionConflict(candidate.name, c.name) &&
            assessCandidate(this.original.track, c, this.aliases, this.accountStore).blockers.length === 0
        );
        selected.addableId = mapped?.id;
      } else selected.addableId = undefined;
      if (!selected.addableId) {
        assessment.accountAvailability = "unverified";
        assessment.blockers.push("account_store_unverified");
        return {
          conclusion: {
            outcome: "uncertain",
            reason: "Account-store availability could not be verified",
            evidence: conclusion.evidence,
            assessment
          }
        };
      }
      assessment.accountAvailability = "verified";
    }
    this.signal.throwIfAborted();
    return { conclusion, selected };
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
      appleMusicUrl: selected.url,
      selectionSource: "agent" as const,
      candidates,
      reason: undefined
    };
    delete result.requestFailure;
    return result;
  }
}
