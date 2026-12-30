import { once } from "node:events";
import { createServer } from "node:net";
import concurrently from "concurrently";
import { listen } from "../server/listen.js";

// Pick one port for both processes and keep it stable across tsx watch restarts.
const probe = createServer();
const port = await listen(probe, Number(process.env.PORT) || 3001, "127.0.0.1");
probe.close();
await once(probe, "close");

const env = { NQ2AM_DEV_PORT: String(port) };
const { result } = concurrently(
  [
    { name: "server", command: "pnpm run dev:server", prefixColor: "blue", env },
    { name: "web", command: "pnpm run dev:web", prefixColor: "green", env }
  ],
  { killOthersOn: ["success", "failure"] }
);
await result.catch(() => {
  process.exitCode = 1;
});
