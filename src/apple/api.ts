import { performance } from "node:perf_hooks";
import { setTimeout as abortableDelay } from "node:timers/promises";
import { type APIRequestContext, type Browser, type BrowserContext, type Cookie, chromium, request } from "playwright";
import { loadCookies, saveCookies } from "../fetchers/auth.js";
import type { AppleRequestOperation } from "../types.js";
import { wrapAppleRequestFailure } from "./requestFailure.js";
import { RequestStartScheduler, runWithRetry } from "./requestScheduler.js";

export type AppleSong = {
  id: string;
  type: "songs";
  attributes: {
    name: string;
    artistName: string;
    albumName: string;
    durationInMillis?: number;
    discNumber?: number;
    trackNumber?: number;
    playParams?: { id?: string; kind?: string };
    releaseDate?: string;
    isrc?: string;
    url?: string;
    contentRating?: "explicit" | "clean";
    artwork?: {
      url?: string;
      width?: number;
      height?: number;
    };
  };
};

export type AppleSearchPage = {
  songs: AppleSong[];
  total: number | null;
  hasMore: boolean | null;
  nextOffset: number | null;
};
type SearchResponse = {
  results?: {
    songs?: {
      data: AppleSong[];
      next?: string;
      meta?: { total?: number };
    };
  };
};

type StorefrontResponse = {
  data: { id: string }[];
};

type PlaylistResponse = {
  data: { id: string }[];
};

export type AppleApiOperation = Exclude<AppleRequestOperation, "session">;

export type AppleApiRequestMetric = {
  operation: AppleApiOperation;
  attempt: number;
  durationMs: number;
  outcome: "success" | "error";
  status?: number;
};

export type AppleApiSessionStats = {
  requestCount: number;
  retryCount: number;
};

export type AppleApiSessionOptions = {
  signal?: AbortSignal;
  requestTimeoutMs?: number;
  minRequestIntervalMs?: number;
  randomPauseEnabled?: boolean;
  randomPauseMinMs?: number;
  randomPauseMaxMs?: number;
  maxAttempts?: number;
  baseRetryDelayMs?: number;
  onRequest?: (metric: AppleApiRequestMetric) => void;
};

export type AppleApiSession = {
  search(term: string, storefront: string, signal?: AbortSignal): Promise<AppleSong[]>;
  /** Optional for legacy adapters; the production session provides upstream pagination. */
  searchPage?(
    term: string,
    storefront: string,
    offset: number,
    limit: number,
    signal?: AbortSignal
  ): Promise<AppleSearchPage>;
  songsByIsrc(isrc: string, storefront: string, signal?: AbortSignal): Promise<AppleSong[]>;
  /** Opt-in read-only validation of account IDs, not a model tool. */
  songsByIds?(ids: string[], storefront: string, signal?: AbortSignal): Promise<AppleSong[]>;
  getStorefront(): Promise<string>;
  createPlaylist(name: string, description: string, trackIds: string[]): Promise<string>;
  getStats(): AppleApiSessionStats;
  close(): Promise<void>;
};

const TOKEN_CAPTURE_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_INTERVAL_MS = 150;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 750;

let sharedBrowser: Browser | undefined;
let sharedBrowserPromise: Promise<Browser> | undefined;

async function getBrowser(): Promise<Browser> {
  if (sharedBrowser?.isConnected()) {
    return sharedBrowser;
  }

  if (!sharedBrowserPromise) {
    sharedBrowserPromise = chromium
      .launch({ headless: true, executablePath: process.env.NQ2AM_CHROME_PATH || undefined })
      .then((browser) => {
        sharedBrowser = browser;
        browser.on("disconnected", () => {
          if (sharedBrowser === browser) {
            sharedBrowser = undefined;
          }
        });
        return browser;
      })
      .finally(() => {
        sharedBrowserPromise = undefined;
      });
  }

  return sharedBrowserPromise;
}

let cachedDeveloperToken: string | undefined;
let tokenCapturePromise: Promise<string> | undefined;

async function captureDeveloperToken(context: BrowserContext): Promise<string> {
  const page = await context.newPage();
  let timer: NodeJS.Timeout | undefined;

  try {
    let settled = false;
    let resolveToken!: (token: string) => void;
    let rejectToken!: (error: Error) => void;
    const tokenPromise = new Promise<string>((resolve, reject) => {
      resolveToken = (token) => {
        if (!settled) {
          settled = true;
          resolve(token);
        }
      };
      rejectToken = (error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
    });

    timer = setTimeout(
      () => rejectToken(new Error("Timed out obtaining Apple Music developer token from the web player")),
      TOKEN_CAPTURE_TIMEOUT_MS
    );

    page.on("request", (request) => {
      const authorization = request.headers().authorization;
      if (request.url().includes("api.music.apple.com") && authorization?.startsWith("Bearer ")) {
        resolveToken(authorization.slice("Bearer ".length));
      }
    });

    await page.goto("https://music.apple.com/", {
      waitUntil: "domcontentloaded",
      timeout: TOKEN_CAPTURE_TIMEOUT_MS
    });

    void (async () => {
      while (!settled) {
        const token = await page
          .evaluate(() => {
            const browserWindow = window as unknown as {
              MusicKit?: { getInstance?: () => { developerToken?: string } | undefined };
            };
            try {
              const instance = browserWindow.MusicKit?.getInstance?.();
              if (instance?.developerToken) {
                return instance.developerToken;
              }
            } catch {
              // MusicKit is not ready yet.
            }

            const meta = document.querySelector('meta[name="desktop-music-app/config/environment"]');
            const content = meta?.getAttribute("content");
            if (!content) {
              return null;
            }

            try {
              const config = JSON.parse(decodeURIComponent(content)) as {
                MEDIA_API?: { token?: string };
              };
              return config.MEDIA_API?.token ?? null;
            } catch {
              return null;
            }
          })
          .catch(() => null);

        if (token) {
          resolveToken(token);
          return;
        }
        await page.waitForTimeout(500).catch(() => {});
      }
    })();

    return await tokenPromise;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    await page.close();
  }
}

async function captureDeveloperTokenWithCookies(cookies: Cookie[]): Promise<string> {
  const browser = await getBrowser();
  const context = await browser.newContext();
  try {
    await context.addCookies(cookies);
    return await captureDeveloperToken(context);
  } finally {
    await context.close().catch(() => {});
  }
}

async function getDeveloperToken(cookies: Cookie[]): Promise<string> {
  if (cachedDeveloperToken) {
    return cachedDeveloperToken;
  }

  if (!tokenCapturePromise) {
    tokenCapturePromise = captureDeveloperTokenWithCookies(cookies)
      .then((token) => {
        cachedDeveloperToken = token;
        return token;
      })
      .finally(() => {
        tokenCapturePromise = undefined;
      });
  }

  return tokenCapturePromise;
}

async function refreshDeveloperToken(cookies: Cookie[], staleToken: string): Promise<string> {
  if (cachedDeveloperToken === staleToken) {
    cachedDeveloperToken = undefined;
  }
  return getDeveloperToken(cookies);
}

class AppleApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "AppleApiError";
  }
}

function parseRetryAfter(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }

  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1_000);
  }

  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : undefined;
}

function isRetryable(error: unknown, attempt: number, operation: AppleApiOperation): boolean {
  if (operation === "create_playlist") {
    if (!(error instanceof AppleApiError)) {
      return false;
    }
    if (error.status === 401) {
      return attempt === 1;
    }
    return error.status === 429;
  }

  if (!(error instanceof AppleApiError)) {
    return true;
  }
  if (error.status === 401) {
    return attempt === 1;
  }
  return error.status === 429 || error.status >= 500;
}

type AppleRequestContextFactory = (cookies: Cookie[]) => Promise<APIRequestContext>;
type AppleCookieSaver = (cookies: Cookie[]) => Promise<void>;

async function createIsolatedRequestContext(cookies: Cookie[]): Promise<APIRequestContext> {
  return request.newContext({
    baseURL: "https://amp-api.music.apple.com",
    storageState: { cookies, origins: [] }
  });
}

function isTargetClosedError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    /target (?:page, )?context or browser has been closed|targetclosederror|request context (?:has been )?(?:closed|disposed)/iu.test(
      error.message
    )
  );
}

class AppleRequestContextClosedError extends Error {
  readonly name = "AppleRequestContextClosedError";

  constructor(
    readonly requestContext: APIRequestContext,
    error: Error
  ) {
    super(error.message);
  }
}

export class PlaywrightAppleApiSession implements AppleApiSession {
  private readonly scheduler: RequestStartScheduler;
  private readonly signal?: AbortSignal;
  private readonly onAbort = () => {
    void this.requestContext.dispose().catch(() => {});
  };
  private readonly requestTimeoutMs: number;
  private readonly maxAttempts: number;
  private readonly baseRetryDelayMs: number;
  private readonly onRequest?: (metric: AppleApiRequestMetric) => void;
  private requestCount = 0;
  private retryCount = 0;
  private activeRequestCount = 0;
  private idleResolvers: Array<() => void> = [];
  private closing = false;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private recoveryPromise: Promise<void> | undefined;

  constructor(
    private requestContext: APIRequestContext,
    private cookies: Cookie[],
    private readonly mediaUserToken: string,
    private developerToken: string,
    options: AppleApiSessionOptions,
    private readonly requestContextFactory: AppleRequestContextFactory = createIsolatedRequestContext,
    private readonly cookieSaver: AppleCookieSaver = (updatedCookies) => saveCookies("apple", updatedCookies)
  ) {
    this.signal = options.signal;
    this.signal?.addEventListener("abort", this.onAbort, { once: true });
    if (this.signal?.aborted) this.onAbort();
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.onRequest = options.onRequest;
    this.scheduler = new RequestStartScheduler(options.minRequestIntervalMs ?? DEFAULT_REQUEST_INTERVAL_MS, {
      sleep: options.signal
        ? async (ms) => {
            await abortableDelay(ms, undefined, { signal: options.signal });
          }
        : undefined,
      randomPauseMinMs: options.randomPauseEnabled ? options.randomPauseMinMs : 0,
      randomPauseMaxMs: options.randomPauseEnabled ? options.randomPauseMaxMs : 0
    });
  }

  async search(term: string, storefront: string, signal?: AbortSignal): Promise<AppleSong[]> {
    const params = new URLSearchParams({ types: "songs", term, limit: "15" });
    const result = await this.requestJson<SearchResponse>(
      "search",
      `/v1/catalog/${storefront}/search?${params}`,
      undefined,
      signal
    );
    if (!result?.results || typeof result.results !== "object" || Array.isArray(result.results) || "errors" in result)
      throw new Error("Invalid Apple search response");
    const songs = result.results.songs === undefined ? [] : result.results.songs?.data;
    if (!Array.isArray(songs) || songs.length > 15) throw new Error("Invalid Apple search response");
    return songs;
  }

  async searchPage(
    term: string,
    storefront: string,
    offset: number,
    limit: number,
    signal?: AbortSignal
  ): Promise<AppleSearchPage> {
    if (
      !/^[a-z]{2}$/.test(storefront) ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 100000 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 10
    )
      throw new Error("Invalid Apple search page bounds");
    const params = new URLSearchParams({ types: "songs", term, limit: String(limit), offset: String(offset) });
    const path = `/v1/catalog/${storefront}/search`;
    const result = await this.requestJson<SearchResponse>("search", `${path}?${params}`, undefined, signal);
    // A malformed 200/error envelope is not a successful empty search.
    if (!result?.results || typeof result.results !== "object" || Array.isArray(result.results) || "errors" in result)
      throw new Error("Invalid Apple search response");
    const page = result.results.songs;
    const songs = page === undefined ? [] : page?.data;
    if (!Array.isArray(songs) || songs.length > limit) throw new Error("Invalid Apple search page");
    let nextOffset: number | null = null;
    if (page?.next) {
      // Parse only the offset, never fetch a catalog-supplied URL or arbitrary host.
      const next = new URL(page.next, "https://amp-api.music.apple.com");
      const raw = next.searchParams.get("offset");
      const value = raw !== null && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (
        !["https://amp-api.music.apple.com", "https://api.music.apple.com"].includes(next.origin) ||
        next.pathname !== path ||
        next.username ||
        next.password ||
        !Number.isSafeInteger(value) ||
        value <= offset ||
        value > 100000
      )
        throw new Error("Invalid Apple search pagination");
      nextOffset = value;
    }
    const reportedTotal = page?.meta?.total;
    const total =
      Number.isSafeInteger(reportedTotal) && reportedTotal! >= offset + songs.length ? reportedTotal! : null;
    const hasMore = nextOffset !== null ? true : total !== null && total > offset + songs.length ? null : false;
    return { songs, total, hasMore, nextOffset };
  }

  async songsByIsrc(isrc: string, storefront: string, signal?: AbortSignal): Promise<AppleSong[]> {
    const params = new URLSearchParams({ "filter[isrc]": isrc, limit: "10" });
    const result = await this.requestJson<{ data?: AppleSong[] }>(
      "isrc",
      `/v1/catalog/${storefront}/songs?${params}`,
      undefined,
      signal
    );
    if (!Array.isArray(result?.data) || "errors" in result) throw new Error("Invalid Apple ISRC response");
    return result.data;
  }

  async songsByIds(ids: string[], storefront: string, signal?: AbortSignal): Promise<AppleSong[]> {
    if (
      !/^[a-z]{2}$/.test(storefront) ||
      ids.length < 1 ||
      ids.length > 50 ||
      ids.some((id) => typeof id !== "string" || !/^\d{1,20}$/.test(id))
    )
      throw new Error("Invalid Apple catalog IDs");
    const params = new URLSearchParams({ ids: ids.join(",") });
    const result = await this.requestJson<{ data: AppleSong[] }>(
      "songs",
      `/v1/catalog/${storefront}/songs?${params}`,
      undefined,
      signal
    );
    if (
      !Array.isArray(result?.data) ||
      "errors" in result ||
      result.data.some((s) => s?.type !== "songs" || !ids.includes(s.id) || !s.attributes) ||
      new Set(result.data.map((s) => s.id)).size !== result.data.length
    )
      throw new Error("Invalid Apple catalog songs response");
    return result.data;
  }

  async getStorefront(): Promise<string> {
    const result = await this.requestJson<StorefrontResponse>("storefront", "/v1/me/storefront");
    const store = result?.data?.[0]?.id;
    if (!store || !/^[a-z]{2}$/.test(store) || "errors" in result) throw new Error("Invalid Apple storefront");
    return store;
  }

  async createPlaylist(name: string, description: string, trackIds: string[]): Promise<string> {
    const body = JSON.stringify({
      attributes: { name, description },
      relationships: {
        tracks: {
          data: trackIds.map((id) => ({ id, type: "songs" }))
        }
      }
    });
    const result = await this.requestJson<PlaylistResponse>("create_playlist", "/v1/me/library/playlists", {
      method: "POST",
      body
    });
    const id = result.data?.[0]?.id;
    if (!id) {
      throw new Error("Playlist creation returned no data");
    }
    return id;
  }

  getStats(): AppleApiSessionStats {
    return {
      requestCount: this.requestCount,
      retryCount: this.retryCount
    };
  }

  async close(): Promise<void> {
    if (!this.closePromise) {
      this.closing = true;
      this.closePromise = this.finishClose();
    }
    return this.closePromise;
  }

  private async finishClose(): Promise<void> {
    await this.waitForRequestsToFinish();
    await this.recoveryPromise?.catch(() => {});
    this.closed = true;
    this.signal?.removeEventListener("abort", this.onAbort);
    const context = this.requestContext;
    try {
      const state = await context.storageState().catch(() => undefined);
      if (state?.cookies.length) {
        this.cookies = state.cookies;
      }
      await this.cookieSaver(this.cookies).catch(() => {});
    } finally {
      await context.dispose().catch(() => {});
    }
  }

  private async requestJson<T>(
    operation: AppleApiOperation,
    path: string,
    init?: { method?: string; body?: string },
    operationSignal?: AbortSignal
  ): Promise<T> {
    const signal =
      this.signal && operationSignal
        ? AbortSignal.any([this.signal, operationSignal])
        : (this.signal ?? operationSignal);
    signal?.throwIfAborted();
    if (this.closing || this.closed) {
      throw new Error("Apple Music API session is closed");
    }
    this.activeRequestCount += 1;
    let attempts = 0;

    try {
      try {
        return await runWithRetry(
          async (attempt) => {
            signal?.throwIfAborted();
            attempts = attempt;
            if (attempt > 1) {
              this.retryCount += 1;
            }
            this.requestCount += 1;

            const startedAt = performance.now();
            let status: number | undefined;
            const requestContext = this.requestContext;
            try {
              const value = await this.scheduler.schedule(async () => {
                signal?.throwIfAborted();
                const response = await requestContext.fetch(path, {
                  method: init?.method ?? "GET",
                  headers: {
                    Accept: "application/json",
                    Authorization: `Bearer ${this.developerToken}`,
                    "Content-Type": "application/json",
                    "Music-User-Token": this.mediaUserToken,
                    Origin: "https://music.apple.com",
                    Referer: "https://music.apple.com/"
                  },
                  ...(init?.body === undefined ? {} : { data: init.body }),
                  failOnStatusCode: false,
                  timeout: this.requestTimeoutMs
                });

                try {
                  status = response.status();
                  const text = await response.text();
                  if (!response.ok()) {
                    const retryAfterMs = parseRetryAfter(response.headers()["retry-after"]);
                    throw new AppleApiError(status, `Apple Music API ${status}: ${text.slice(0, 200)}`, retryAfterMs);
                  }
                  return JSON.parse(text) as T;
                } finally {
                  await response.dispose().catch(() => {});
                }
              });

              this.onRequest?.({
                operation,
                attempt,
                durationMs: performance.now() - startedAt,
                outcome: "success",
                status
              });
              return value;
            } catch (error) {
              status = error instanceof AppleApiError ? error.status : status;
              this.onRequest?.({
                operation,
                attempt,
                durationMs: performance.now() - startedAt,
                outcome: "error",
                status
              });
              if (isTargetClosedError(error)) {
                throw new AppleRequestContextClosedError(requestContext, error);
              }
              throw error;
            }
          },
          {
            maxAttempts: this.maxAttempts,
            shouldRetry: (error, attempt) => !signal?.aborted && isRetryable(error, attempt, operation),
            beforeRetry: async (error, attempt) => {
              signal?.throwIfAborted();
              if (error instanceof AppleRequestContextClosedError) {
                await this.recoverRequestContext(error.requestContext);
                return;
              }

              if (error instanceof AppleApiError && error.status === 401) {
                this.developerToken = await refreshDeveloperToken(
                  await this.readCookies(this.requestContext),
                  this.developerToken
                );
                return;
              }

              const retryAfterMs = error instanceof AppleApiError ? error.retryAfterMs : undefined;
              const backoffMs = retryAfterMs ?? this.baseRetryDelayMs * 2 ** (attempt - 1);
              this.scheduler.deferNextStart(this.signal ? Math.min(backoffMs, 10000) : backoffMs);
            }
          }
        );
      } catch (error) {
        const status = error instanceof AppleApiError ? error.status : undefined;
        throw wrapAppleRequestFailure(error, { operation, status, attempts });
      }
    } finally {
      this.activeRequestCount -= 1;
      if (this.activeRequestCount === 0) {
        const resolvers = this.idleResolvers;
        this.idleResolvers = [];
        for (const resolve of resolvers) {
          resolve();
        }
      }
    }
  }

  private async waitForRequestsToFinish(): Promise<void> {
    if (this.activeRequestCount === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  private async readCookies(context: APIRequestContext): Promise<Cookie[]> {
    const state = await context.storageState().catch(() => undefined);
    if (state?.cookies.length) {
      this.cookies = state.cookies;
    }
    return this.cookies;
  }

  private async recoverRequestContext(failedContext: APIRequestContext): Promise<void> {
    if (this.closed) {
      throw new Error("Apple Music API session is closed");
    }
    if (failedContext !== this.requestContext) {
      return;
    }

    if (!this.recoveryPromise) {
      const recovery = (async () => {
        const cookies = await this.readCookies(failedContext);
        const replacement = await this.requestContextFactory(cookies);
        if (this.closed) {
          await replacement.dispose().catch(() => {});
          throw new Error("Apple Music API session is closed");
        }
        if (failedContext !== this.requestContext) {
          await replacement.dispose().catch(() => {});
          return;
        }

        this.requestContext = replacement;
        await failedContext.dispose().catch(() => {});
      })();
      this.recoveryPromise = recovery;
      void recovery
        .finally(() => {
          if (this.recoveryPromise === recovery) {
            this.recoveryPromise = undefined;
          }
        })
        .catch(() => {});
    }

    await this.recoveryPromise;
  }
}

export async function createAppleApiSession(options: AppleApiSessionOptions = {}): Promise<AppleApiSession> {
  options.signal?.throwIfAborted();
  const cookies = await loadCookies("apple");
  if (!cookies || cookies.length === 0) {
    throw new Error("Not logged in to Apple Music. Please log in from Settings.");
  }

  const mediaUserToken = cookies.find((cookie) => cookie.name === "media-user-token")?.value;
  if (!mediaUserToken) {
    throw new Error("Apple Music session expired. Please log in again.");
  }

  const developerToken = await getDeveloperToken(cookies);
  options.signal?.throwIfAborted();
  const requestContext = await createIsolatedRequestContext(cookies);
  return new PlaywrightAppleApiSession(requestContext, cookies, mediaUserToken, developerToken, options);
}

async function withOneShotSession<T>(operation: (session: AppleApiSession) => Promise<T>): Promise<T> {
  const session = await createAppleApiSession();
  try {
    return await operation(session);
  } finally {
    await session.close();
  }
}

export async function appleSearch(term: string, storefront: string): Promise<AppleSong[]> {
  return withOneShotSession((session) => session.search(term, storefront));
}

export async function appleSongsByIsrc(isrc: string, storefront: string): Promise<AppleSong[]> {
  return withOneShotSession((session) => session.songsByIsrc(isrc, storefront));
}

export async function appleGetStorefront(): Promise<string> {
  return withOneShotSession((session) => session.getStorefront());
}

export async function appleCreatePlaylist(name: string, description: string, trackIds: string[]): Promise<string> {
  return withOneShotSession((session) => session.createPlaylist(name, description, trackIds));
}
