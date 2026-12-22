import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";

export type DumpRequestInit = { method?: string; headers?: Record<string, string>; signal?: AbortSignal };

export class DumpProxyError extends Error {
  constructor(
    message: string,
    readonly retryable = false
  ) {
    super(message);
  }
}

function bypassProxy(target: URL, entries: string[]): boolean {
  const host = target.hostname;
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  return entries.some((entry) => {
    const qualified = /^(\[[^\]]+\]|[^:]+):(\d+)$/u.exec(entry);
    if (qualified && qualified[2] !== port) return false;
    const pattern = qualified?.[1] ?? entry;
    if (pattern === "*" || pattern === host || (host.startsWith("[") && pattern === host.slice(1, -1))) return true;
    if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1));
    return pattern.startsWith(".") && (host === pattern.slice(1) || host.endsWith(pattern));
  });
}

function parseProxy(raw: string): { endpoint: URL; headers: Record<string, string> } {
  try {
    const url = new URL(raw);
    if (!/^https?:\/\//iu.test(raw) || /[\r\n]/u.test(raw) || url.pathname !== "/" || url.search || url.hash) {
      throw new Error();
    }
    const headers: Record<string, string> = {};
    if (url.username || url.password) {
      const auth = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
      headers["proxy-authorization"] = `Basic ${Buffer.from(auth).toString("base64")}`;
    }
    // Never give userinfo to request(): it would set Authorization rather than Proxy-Authorization.
    return { endpoint: new URL(url.origin), headers };
  } catch {
    throw new DumpProxyError("Invalid dump proxy configuration: expected an HTTP(S) proxy URL");
  }
}

function request(endpoint: URL, options: RequestOptions) {
  // One-shot agents avoid both global proxy settings and cross-segment socket reuse.
  const init: RequestOptions = { agent: false, ...options };
  if (endpoint.protocol === "http:") return httpRequest(endpoint, init);
  // For an HTTPS proxy the Host header names the destination, not the TLS peer.
  const host = endpoint.hostname;
  return httpsRequest(endpoint, { ...init, servername: host.startsWith("[") || isIP(host) ? "" : host });
}

function send(endpoint: URL, options: RequestOptions): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    request(endpoint, options).on("response", resolve).on("error", reject).end();
  });
}

async function viaProxy(target: URL, init: DumpRequestInit, raw: string): Promise<IncomingMessage> {
  const { endpoint, headers } = parseProxy(raw);
  if (target.protocol === "http:") {
    return send(endpoint, {
      ...init,
      path: `${target.origin}${target.pathname}${target.search}`,
      headers: { ...init.headers, ...headers, host: target.host }
    });
  }

  const authority = `${target.hostname}:${target.port || "443"}`;
  const socket = await new Promise<Duplex>((resolve, reject) => {
    const tunnel = request(endpoint, {
      method: "CONNECT",
      path: authority,
      headers: { ...headers, host: authority, connection: "keep-alive" },
      signal: init.signal
    });
    tunnel.on("error", reject);
    tunnel.on("connect", (response, stream, head) => {
      const status = response.statusCode ?? 0;
      if (status === 200 && !head.length) return resolve(stream);
      stream.destroy();
      reject(new DumpProxyError(`Dump proxy refused CONNECT (${status})`, status >= 500 || status === 429));
    });
    tunnel.end();
  });
  // TLS (including SNI and certificate verification) runs over the tunnel, never a new origin socket.
  try {
    return await send(target, { ...init, agent: new HttpsAgent({ socket }) });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/** Node 20 silently ignores Agent.proxyEnv. Route explicitly and pin the policy across retries and redirects. */
export function createDumpRequest() {
  const http = process.env.http_proxy || process.env.HTTP_PROXY;
  const https = process.env.https_proxy || process.env.HTTPS_PROXY;
  const all = process.env.all_proxy || process.env.ALL_PROXY;
  const bypass = (process.env.no_proxy || process.env.NO_PROXY || "").toLowerCase().split(/[,\s]+/u);
  return async (target: URL, init: DumpRequestInit): Promise<IncomingMessage> => {
    if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("Unsupported dump protocol");
    // A change of scheme must not turn a single configured proxy into a direct request.
    const proxy = target.protocol === "https:" ? https || all || http : http || all || https;
    if (!proxy || bypassProxy(target, bypass)) return send(target, init);
    try {
      const response = await viaProxy(target, init, proxy);
      const status = response.statusCode ?? 0;
      if (init.method === "HEAD" && status >= 400) {
        response.destroy();
        throw new DumpProxyError(`Dump cache validation through proxy failed (${status})`);
      }
      return response;
    } catch (error) {
      if (error instanceof DumpProxyError || init.signal?.aborted) throw error;
      throw new DumpProxyError("Dump proxy request failed", true);
    }
  };
}
