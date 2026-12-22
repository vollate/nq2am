import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { downloadDumpText, downloadResumableFile } from "../src/apple/resumableDownload.js";

function isolateProxyEnv(t: TestContext): void {
  for (const key of ["http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
    for (const name of [key, key.toUpperCase()]) {
      const saved = process.env[name];
      delete process.env[name];
      t.after(() => {
        if (saved === undefined) delete process.env[name];
        else process.env[name] = saved;
      });
    }
  }
}

// Every URL (including destinations that must never be contacted) is a loopback listener.
async function listen(t: TestContext, server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function fixture(t: TestContext) {
  isolateProxyEnv(t);
  const dir = await mkdtemp(join(tmpdir(), "nq2am-dump-proxy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((_req, res) => res.end("direct"));
  let connections = 0;
  server.on("connection", () => connections++);
  const origin = await listen(t, server);
  t.after(() => assert.equal(connections, 0, "the origin received a direct TCP connection"));
  return { origin, dest: join(dir, "dump.bin") };
}

test("dump listing, redirects, initial and subsequent range retries and cached HEAD all use the proxy", async (t) => {
  const { origin, dest } = await fixture(t);
  const hits: string[] = [];
  const refused = new Set<string>();
  const file = "abcdefgh";
  const proxy = createServer((req, res) => {
    const range = req.headers.range ?? "";
    hits.push(`${req.method} ${req.url} ${range}`.trim());
    if (req.url === `${origin}/index`) return res.writeHead(302, { location: "/listing" }).end();
    if (req.url === `${origin}/listing`) return res.end("listing via proxy");
    if (req.url === `${origin}/dump`) return res.writeHead(307, { location: "/file?id=1" }).end();
    if (req.method === "HEAD") return res.writeHead(200, { etag: '"v1"' }).end();
    if (!refused.has(range)) {
      refused.add(range);
      return res.writeHead(503, { "retry-after": "0" }).end();
    }
    const start = range === "bytes=0-3" ? 0 : 4;
    res.writeHead(206, { "content-range": `bytes ${start}-${start + 3}/8`, etag: '"v1"' });
    res.end(file.slice(start, start + 4));
  });
  process.env.http_proxy = await listen(t, proxy);
  process.env.HTTP_PROXY = "invalid"; // Lowercase takes precedence.
  assert.equal(await downloadDumpText(`${origin}/index`), "listing via proxy");
  await downloadResumableFile(`${origin}/dump`, dest, { segmentSize: 4 });
  await downloadResumableFile(`${origin}/dump`, dest, { segmentSize: 4 });
  assert.equal(await readFile(dest, "utf8"), file);
  assert.deepEqual(hits, [
    `GET ${origin}/index`,
    `GET ${origin}/listing`,
    ...["bytes=0-3", "bytes=0-3", "bytes=4-7", "bytes=4-7"].flatMap((range) => [
      `GET ${origin}/dump ${range}`,
      `GET ${origin}/file?id=1 ${range}`
    ]),
    `HEAD ${origin}/dump`,
    `HEAD ${origin}/file?id=1`
  ]);
});

test("NO_PROXY is checked per redirect and proxy authentication never follows a bypass", async (t) => {
  const { origin, dest } = await fixture(t);
  const seen: string[] = [];
  const allowed = await listen(
    t,
    createServer((req, res) => {
      seen.push(`direct ${req.url} ${req.headers["proxy-authorization"] ?? "none"}`);
      res.end("allowed");
    })
  );
  const proxy = await listen(
    t,
    createServer((req, res) => {
      seen.push(`proxy ${req.url} ${req.headers["proxy-authorization"] ?? "none"}`);
      res.writeHead(302, { location: `${allowed}/mirror` }).end();
    })
  );
  process.env.HTTP_PROXY = proxy.replace("://", "://test:p%40ss@");
  process.env.NO_PROXY = `unused.test, ${new URL(allowed).host}`;
  assert.equal(await downloadDumpText(`${origin}/index`), "allowed");
  process.env.NO_PROXY = "unused.test";
  process.env.no_proxy = "*";
  assert.equal(await downloadDumpText(`${allowed}/bypass`), "allowed");
  delete process.env.HTTP_PROXY;
  delete process.env.no_proxy;
  delete process.env.NO_PROXY;
  await downloadResumableFile(`${allowed}/no-proxy`, dest);
  assert.equal(await readFile(dest, "utf8"), "allowed");
  assert.deepEqual(seen, [
    `proxy ${origin}/index Basic ${Buffer.from("test:p@ss").toString("base64")}`,
    "direct /mirror none",
    "direct /bypass none",
    "direct /no-proxy none"
  ]);
});

test("proxy failures never fall back to the origin or silently validate a cached file", async (t) => {
  const { origin, dest } = await fixture(t);
  let attempts = 0;
  const proxy = createServer((req, res) => {
    if (req.url === `${origin}/index`) return req.socket.destroy();
    if (req.url === `${origin}/cached` && req.method === "GET") return res.end("ok");
    if (req.method === "HEAD") return res.writeHead(407).end();
    attempts++;
    delete process.env.HTTP_PROXY; // A retry must not change route mid-download.
    res.writeHead(503, { "retry-after": "0" }).end();
  });
  const endpoint = await listen(t, proxy);
  process.env.HTTP_PROXY = endpoint;
  await assert.rejects(downloadDumpText(`${origin}/index`), /proxy request failed/i);
  await assert.rejects(downloadResumableFile(`${origin}/busy`, dest), /503/);
  assert.ok(attempts > 1);
  process.env.ALL_PROXY = endpoint;
  await downloadResumableFile(`${origin}/cached`, dest);
  await assert.rejects(downloadResumableFile(`${origin}/cached`, dest), /407/);
  assert.equal(await readFile(dest, "utf8"), "ok");
});

test("HTTPS listing and dump use CONNECT even after a scheme change; proxy refusal is sanitized", async (t) => {
  const { origin, dest } = await fixture(t);
  const target = origin.replace("http:", "https:");
  const connects: string[] = [];
  const redirect = createServer((_req, res) => res.writeHead(302, { location: `${target}/listing` }).end());
  process.env.HTTP_PROXY = await listen(t, redirect);
  const proxy = createServer();
  proxy.on("connect", (req, socket) => {
    connects.push(`${req.url} ${req.headers["proxy-authorization"]}`);
    socket.end("HTTP/1.1 407 private-test-string\r\n\r\n");
  });
  const url = (await listen(t, proxy)).replace("://", "://test:private-test-string@");
  process.env.HTTPS_PROXY = url;
  const refusal = { message: "Dump proxy refused CONNECT (407)" };
  await assert.rejects(downloadDumpText(`${origin}/index`), refusal);
  process.env.https_proxy = url;
  process.env.HTTPS_PROXY = "invalid";
  await assert.rejects(downloadResumableFile(`${target}/dump`, dest), refusal);
  const connect = `${new URL(target).host} Basic ${Buffer.from("test:private-test-string").toString("base64")}`;
  assert.deepEqual(connects, [connect, connect]);
});

test("an accepted CONNECT carries the TLS handshake on that socket, not a direct socket", async (t) => {
  const { origin } = await fixture(t);
  const proxy = createServer();
  let tlsRecord: number | undefined;
  proxy.on("connect", (_req, socket) => {
    socket.once("data", (data: Buffer) => {
      tlsRecord = data[0];
      socket.destroy();
    });
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  });
  process.env.HTTP_PROXY = await listen(t, proxy);
  await assert.rejects(downloadDumpText(origin.replace("http:", "https:"), AbortSignal.timeout(3000)), /proxy/i);
  assert.equal(tlsRecord, 0x16); // TLS Handshake
});

test("invalid or unsupported proxy configuration fails before any socket and never reports userinfo", async (t) => {
  const { origin, dest } = await fixture(t);
  for (const proxy of ["socks5://test:private@127.0.0.1", "http://test:private@127.0.0.1:invalid"]) {
    process.env.HTTPS_PROXY = proxy;
    const invalid = { message: "Invalid dump proxy configuration: expected an HTTP(S) proxy URL" };
    await assert.rejects(downloadDumpText(`${origin}/index`), invalid);
    await assert.rejects(downloadResumableFile(`${origin}/dump`, dest), invalid);
  }
});
