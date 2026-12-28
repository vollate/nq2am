import type { AgentCandidatePage, AgentCandidateView, AgentConclusion } from "../../src/agent/types.js";
import { aliasKey, normalizeRecordingText, parseRecordingMetadata } from "../../src/apple/recordingMetadata.js";
import { MAX_EVIDENCE_REFS } from "./protocol.js";
import type { RecoverySearch } from "./recovery.js";
import { requestedCredit } from "./releaseCredits.js";
import type { AgentTrace } from "./storage.js";
import type { TrackTools } from "./tools.js";

// Keep candidate keys, ordering and conflict evidence, not an entire release
// description for a recording the server can never accept.
export function modelCandidate(c: AgentCandidateView) {
  const a = c.assessment;
  if (!a || (a.version !== "conflict" && a.duration !== "mismatch")) return c;
  return {
    candidateKey: c.candidateKey,
    name: c.name,
    artistName: c.artistName,
    storefront: c.storefront,
    assessment: { blockers: a.blockers, durationDeltaMs: a.durationDeltaMs }
  };
}

type Search = Pick<RecoverySearch, "term" | "storefront">;
type Scope = { evidence: string[]; releaseOnly: boolean };

/** Only a successful search of this track can support a scoped absence claim.
 * Do not confuse the end of a cached page with catalog exhaustion. */
export class CatalogReview {
  private readonly closed = new Map<string, Scope>();
  private readonly pending = new Map<string, { next: number; evidence: string[] }>();
  private readonly stores: string[];
  private readonly terms = new Set<string>();
  private readonly albumTerm?: string;

  constructor(
    private readonly tools: TrackTools,
    native: string | undefined
  ) {
    this.stores = [...new Set(native ? [native, tools.accountStore] : [tools.accountStore])];
    const { originalName, artists, albumName } = tools.original.track;
    const primary = artists[0]?.trim();
    const base = parseRecordingMetadata(originalName).baseTitle;
    if (!primary || !aliasKey(primary) || !aliasKey(base)) return;
    for (const title of [originalName, base]) this.terms.add(normalizeRecordingText(`${title} ${primary}`));
    if (
      albumName &&
      aliasKey(albumName) &&
      aliasKey(albumName) !== aliasKey(base) &&
      aliasKey(albumName) !== aliasKey(originalName)
    ) {
      const term = `${base} ${primary} ${albumName.trim()}`;
      if (term.length <= 200) this.albumTerm = term;
    }
  }

  observe(query: Search, page: AgentCandidatePage, ref: string) {
    const { storefront } = query;
    const term = normalizeRecordingText(query.term);
    if (!this.stores.includes(storefront) || !this.terms.has(term) || typeof page.hasMore !== "boolean") return;
    const key = JSON.stringify([storefront, term]);
    const prior = this.pending.get(key);
    if (page.offset !== 0 && page.offset !== prior?.next) return;
    const evidence = page.offset === 0 || !prior ? [ref] : [...prior.evidence, ref];
    if (page.hasMore) {
      if (typeof page.nextOffset === "number") this.pending.set(key, { next: page.nextOffset, evidence });
      return;
    }
    if (page.total !== null && page.total !== page.offset + page.candidates.length) return;
    this.pending.delete(key);
    this.closed.set(storefront, { evidence, releaseOnly: false });
  }

  get scopeComplete() {
    return this.stores.every((store) => this.closed.has(store));
  }

  // Only bylines actually returned by a completed title + artist search can
  // be disputed this way. A stale page, a release probe or a hint won't do.
  timingReview() {
    const account = this.closed.get(this.tools.accountStore);
    if (!this.scopeComplete || !account || account.releaseOnly) return;
    const pairs = this.tools.timingPairs(account.evidence);
    if (!pairs.length) return;
    // Don't ask for a conclusion that would require truncating its evidence.
    const refs = new Set(pairs.flatMap((p) => [p.searchRef, p.candidateKey, p.conflictingVersionKey]));
    if (refs.size <= MAX_EVIDENCE_REFS) return pairs;
  }

  /** A binary rejection alone does not establish absence. Require hard conflicts
   * or the model's citations of the completed search chain in every store. */
  absence(citations: readonly string[] = []): AgentConclusion | undefined {
    if (!this.scopeComplete) return;
    const scopes = [...this.closed.values()];
    const evidence = scopes.flatMap((s) => s.evidence);
    if (!this.tools.onlyIncompatible() && !evidence.every((ref) => citations.includes(ref))) return;
    const region = this.stores.join(" / ").toUpperCase();
    const releaseOnly = scopes.some((s) => s.releaseOnly);
    const scope = releaseOnly
      ? "release searches (title, artist and album; general results were paginated)"
      : "title and artist searches";
    return {
      outcome: "no_match",
      absence: { scope: releaseOnly ? "release" : "catalog", storefronts: this.stores },
      reason: `No suitable recording found in the checked ${region} ${scope}.`,
      evidence
    };
  }

  /** After completed ordinary retrieval, check a focused native/account pair
   * before paying a model to request the same pages. Never skip tool limits. */
  async verify(suggestions: RecoverySearch[], canSearch: () => boolean, trace: AgentTrace, alternate?: RecoverySearch) {
    const { original } = this.tools;
    const prior = original.retrieval;
    if (
      original.selectedId ||
      original.status === "matched" ||
      original.status === "request_failed" ||
      !prior ||
      prior.outcome !== "success" ||
      prior.earlyStopped ||
      prior.queries.length < 2 ||
      prior.queries.some((q) => q.status !== "success") ||
      (!alternate && this.tools.hasLead())
    )
      return [];

    const check = async (query: RecoverySearch, evidenceRef: string, leadOnly = false) => {
      await trace({ event: "catalog_check", query, evidenceRef });
      const page = (await this.tools.execute(
        "search_apple_music",
        JSON.stringify(query),
        evidenceRef
      )) as AgentCandidatePage;
      await trace({ event: "catalog_review", query, evidenceRef, page });
      if (!leadOnly) this.observe(query, page, evidenceRef);
      const blocked = page.candidates.filter(
        (c) => c.assessment?.duration === "mismatch" || c.assessment?.version === "conflict"
      );
      return {
        query,
        evidenceRef,
        ...page,
        excludedByDurationOrVersion: blocked.map((c) => c.candidateKey),
        candidates: page.candidates.filter((c) => !blocked.includes(c)).map(modelCandidate)
      };
    };
    const reviews = [];
    if (
      alternate &&
      canSearch() &&
      !prior.queries.some(
        (q) =>
          q.storefront === alternate.storefront &&
          normalizeRecordingText(q.term) === normalizeRecordingText(alternate.term)
      )
    ) {
      await trace({ event: "recovery_search", query: alternate, role: "title" });
      reviews.push(await check(alternate, `variant-${alternate.storefront}`, true));
    }
    if (this.tools.hasLead()) return reviews;
    // Apple may bill a circle instead of the vocalist. A reviewed release
    // or a cached sibling album page is a lead only, not negative evidence.
    const albumSearch =
      requestedCredit(original.track)?.albumSearch ?? this.tools.batchAlbumLead() ?? this.tools.cachedAlbumLead();
    if (albumSearch && canSearch()) {
      const storefront = this.tools.accountStore;
      const query = { term: albumSearch, storefront, offset: 0, limit: 10 };
      await trace({ event: "recovery_search", query, role: "album" });
      reviews.push(await check(query, `credit-${storefront}`, true));
      if (this.tools.hasLead()) return reviews;
    }
    for (const storefront of this.stores) {
      const query = suggestions.find(
        (q) => q.storefront === storefront && q.offset === 0 && this.terms.has(normalizeRecordingText(q.term))
      );
      if (!query || !canSearch()) break;
      const ref = `catalog-${storefront}`;
      const page = await check(query, ref);
      reviews.push(page);
      if (this.tools.hasLead()) break;
      if (
        page.hasMore &&
        typeof page.nextOffset === "number" &&
        page.candidates.length + page.excludedByDurationOrVersion.length === query.limit &&
        canSearch()
      ) {
        // If ordinary retrieval already saw a full 15-item page of this exact
        // query, try the requested release instead of re-reading the same hits.
        // This can close only that narrow scope, not the broad artist search.
        const broad = prior.queries.some(
          (q) =>
            q.storefront === storefront &&
            q.candidateCount === 15 &&
            normalizeRecordingText(q.term) === normalizeRecordingText(query.term)
        );
        if (broad && this.albumTerm) {
          const release = await check({ ...query, term: this.albumTerm }, `${ref}-album`);
          reviews.push(release);
          if (
            release.hasMore === false &&
            (release.total === null ||
              release.total === release.candidates.length + release.excludedByDurationOrVersion.length)
          )
            this.closed.set(storefront, { evidence: [ref, release.evidenceRef], releaseOnly: true });
        } else {
          reviews.push(await check({ ...query, offset: page.nextOffset }, `${ref}-next`));
        }
        if (this.tools.hasLead()) break;
      }
    }
    return reviews;
  }
}
