import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { createProxy, type Proxy, type ProxyOptions } from "./proxy.ts";

export interface ServeOptions extends ProxyOptions {
  port?: number;
  host?: string;
}

export interface RunningProxy {
  url: string;
  port: number;
  proxy: Proxy;
  close(): Promise<void>;
}

export async function serveProxy(options: ServeOptions = {}): Promise<RunningProxy> {
  const { port = 8787, host = "127.0.0.1", ...rest } = options;
  const proxy = createProxy(rest);
  const server = createServer(async (req, res) => {
    const abort = new AbortController();
    res.on("close", () => { if (!res.writableFinished) abort.abort(); });
    try {
      const url = new URL(req.url ?? "/", "http://proxy.local");
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : (Readable.toWeb(req) as ReadableStream);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      const response = await proxy.handle(new Request(url, {
        method: req.method, headers, signal: abort.signal, ...(body ? { body, duplex: "half" } : {}),
      } as RequestInit));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(req.method === "HEAD" ? undefined : Buffer.from(await response.arrayBuffer()));
    } catch {
      if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad request" }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address() as AddressInfo;
  const shown = address.family === "IPv6" ? `[${address.address}]` : address.address;
  const prefix = (options.prefix ?? "").replace(/\/+$/, "");
  return {
    url: `http://${shown}:${address.port}${prefix}`, port: address.port, proxy,
    async close() {
      await proxy.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
