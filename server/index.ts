import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import { localAgentOnly } from "./agent/security.js";
import { listen } from "./listen.js";
import agentRouter from "./routes/agent.js";
import appleRouter from "./routes/apple.js";
import artistAliasCatalogRouter from "./routes/artistAliasCatalog.js";
import authRouter from "./routes/auth.js";
import matchRouter from "./routes/match.js";
import playlistsRouter from "./routes/playlists.js";
import preferencesRouter from "./routes/preferences.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export async function startServer(port: number): Promise<void> {
  const app = express();
  // Guard before permissive legacy CORS, including preflight requests.
  app.use(["/api/agent", "/api/match-apple/:playlistId/agent"], localAgentOnly);
  app.use(cors());
  app.use(express.json());

  app.use("/api/auth", authRouter);
  app.use("/api/apple", appleRouter);
  app.use("/api", playlistsRouter);
  app.use("/api", agentRouter);
  app.use("/api", matchRouter);
  app.use("/api", preferencesRouter);
  app.use("/api", artistAliasCatalogRouter);

  // Serve static SPA in production
  const webDist = join(__dirname, "..", "..", "web", "dist");
  app.use(express.static(webDist));
  app.get("/{*path}", (_req, res) => {
    res.sendFile(join(webDist, "index.html"));
  });

  // A port already shared with Vite must not change independently on watch restarts.
  const pinned = Boolean(process.env.NQ2AM_DEV_PORT);
  const host = pinned ? "127.0.0.1" : undefined;
  const boundPort = await listen(createServer(app), port, host, !pinned);
  const url = `http://${host ?? "localhost"}:${boundPort}`;
  process.stdout.write(`nq2am server running at ${url}\n`);
  if (!process.env.NQ2AM_NO_OPEN) {
    const { default: open } = await import("open");
    await open(url);
  }
}

// Auto-start when run directly
const port = Number(process.env.NQ2AM_DEV_PORT ?? process.env.PORT) || 3001;
await startServer(port);
