import { once } from "node:events";
import type { AddressInfo, Server } from "node:net";

export async function listen(server: Server, port: number, host?: string, allowFallback = true): Promise<number> {
  try {
    server.listen(port, host);
    await once(server, "listening");
  } catch (error) {
    if (!allowFallback || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    // Let the OS allocate a free port instead of guessing the next one.
    server.listen(0, host);
    await once(server, "listening");
    console.warn(`Port ${port} is in use, switching to ${(server.address() as AddressInfo).port}`);
  }
  return (server.address() as AddressInfo).port;
}
