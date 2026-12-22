import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { NormalizedTrack } from "../types.js";
import type { ArtistAliasSnapshot } from "./artistAliasIndex.js";

export type ReleaseCredit = {
  names: string[];
  /** VocaDB ArtistRoles flags. Default uses the artist's database type, not a presumed vocalist role. */
  roles: string[];
  artistId?: number;
  type?: string;
  support?: boolean;
  roleMask?: number;
};

export type ReleaseEntry = {
  source: "vocadb" | "utaitedb" | "touhoudb";
  albumId: number;
  songId: number;
  albums: string[];
  titles: string[];
  disc: number;
  track: number;
  durationSeconds?: number;
  songType?: string;
  /** Non-support music credits for this song, never the entire release's roster. */
  artists: ReleaseCredit[];
  otherCredits?: ReleaseCredit[];
  /** Release credits also present on this track, joined by source-local artist ID. */
  albumArtists: string[][];
  /** Explicitly credited release groups, not individual guests, labels or distributors. */
  albumGroups?: string[][];
};

export type ReleaseIndex = { byAlbum: ReadonlyMap<string, readonly ReleaseEntry[]> };

export type ReleaseIndexRequest = {
  dir: string;
  refreshedAt: number;
  sources: ReleaseEntry["source"][];
  albumNames?: Set<string>;
};

/** One isolated, ephemeral projection per Agent batch. Omit tracks only for small dumps. */
export async function loadReleaseIndex(
  dir: string,
  snapshot: ArtistAliasSnapshot,
  signal?: AbortSignal,
  tracks?: readonly NormalizedTrack[]
): Promise<ReleaseIndex | undefined> {
  signal?.throwIfAborted();
  if (!dir || typeof snapshot?.refreshedAt !== "string" || !Array.isArray(snapshot.sources)) return undefined;
  const refreshedAt = Date.parse(snapshot.refreshedAt);
  if (!Number.isFinite(refreshedAt) || !/^\d{4}-\d{2}-\d{2}/u.test(snapshot.refreshedAt)) return undefined;
  const sources = (["vocadb", "utaitedb", "touhoudb"] as const).filter((id) =>
    snapshot.sources.some((source) => source?.id === id)
  );
  if (!sources.length) return undefined;

  // Don't clone the alias snapshot or any provider payloads into the worker.
  let albumNames: Set<string> | undefined;
  if (tracks) {
    albumNames = new Set();
    for (const track of tracks) {
      const name = track?.albumName;
      if (typeof name === "string" && name.length <= 512 && name.trim()) albumNames.add(name);
      if (albumNames.size > 10_000) return undefined;
    }
    if (!albumNames.size) return undefined;
  }
  const workerData: ReleaseIndexRequest = { dir: join(dir, "alias-dumps"), refreshedAt, sources, albumNames };
  let result: ReleaseIndex | undefined;
  let abort: (() => void) | undefined;
  try {
    // The server uses compiled JS; tests and the development server run the source through tsx.
    const ts = new URL(import.meta.url).pathname.endsWith(".ts");
    const entry = new URL(ts ? "./releaseIndexWorker.ts" : "./releaseIndexWorker.js", import.meta.url);
    const worker = new Worker(entry, {
      workerData,
      execArgv: ts ? ["--import", import.meta.resolve("tsx")] : [],
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 }
    });
    abort = () => void worker.terminate();
    signal?.addEventListener("abort", abort, { once: true });
    result = await new Promise<ReleaseIndex | undefined>((resolve) => {
      worker.once("message", resolve);
      worker.once("error", () => resolve(undefined));
      worker.once("exit", () => resolve(undefined));
    });
  } catch {
    // This evidence is optional, including in runtimes where workers cannot be started.
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
  }
  signal?.throwIfAborted();
  return result;
}
