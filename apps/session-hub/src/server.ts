import type { CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { isSessionId, resolveLiveSocketDir, type SessionId } from "../../../internal/live-protocol/src/index.ts";
import { authenticated, defaultHost, generateToken, isAllowedHost, isAllowedOrigin,
  matchesToken, readAsset } from "./security.ts";
import { Registry, readArchivedHistory } from "./registry.ts";
import { Spawner } from "./spawner.ts";

export interface HeadlessSessionOptions {
  readonly modelRuntime?: CreateAgentSessionOptions["modelRuntime"];
  readonly model?: CreateAgentSessionOptions["model"];
  readonly agentDir?: string;
  readonly noExternalResources?: boolean;
}

export interface HubServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly runtimeDir?: string;
  readonly sessionsDir?: string;
  readonly webDir?: string;
  readonly token?: string;
  readonly allowHosts?: readonly string[];
  readonly trustProxy?: boolean;
  readonly headlessSessionOptions?: HeadlessSessionOptions;
}

export interface HubServerHandle {
  readonly host: string;
  readonly port: number;
  readonly token: string;
  close(): Promise<void>;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 32 * 1024 * 1024) throw new TypeError("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const login = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in to Pi Workbench</title>
<style>body{font:1rem system-ui;color-scheme:light dark;margin:15vh auto;padding:1rem;max-width:22rem}
input,button{display:block;width:100%;box-sizing:border-box;margin:.75rem 0;padding:.8rem;font:inherit}</style>
<main><h1>Pi Workbench</h1><form method="GET" action="/">
<label>Hub token<input name="token" type="password" autocomplete="current-password" required autofocus></label>
<button>Sign in</button></form></main></html>`;

const defaultWeb = path.resolve(import.meta.dirname, "../web/public");

export async function createHubServer(options: HubServerOptions = {}): Promise<HubServerHandle> {
  const host = options.host === "localhost" ? defaultHost : options.host ?? defaultHost;
  if (host !== defaultHost && host !== "::1") throw new TypeError("Use a loopback address for the Hub");
  const token = options.token ?? generateToken();
  // RFC 6265 cookie-octet, since the bootstrap cookie carries the token verbatim.
  if (!/^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/.test(token)) {
    throw new TypeError("Invalid cookie token");
  }
  const registry = new Registry(options.runtimeDir ?? path.dirname(resolveLiveSocketDir()),
    options.sessionsDir ?? path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"), "sessions"));
  const spawner = new Spawner(registry, options);
  const resuming = new Set<SessionId>();
  const streams = new Set<ServerResponse>();
  let port = options.port ?? 7420;

  async function models() {
    const names = new Set<string>();
    const agentDir = options.headlessSessionOptions?.agentDir ?? process.env.PI_CODING_AGENT_DIR ??
      path.join(os.homedir(), ".pi", "agent");
    try {
      const { enabledModels } = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
      if (Array.isArray(enabledModels)) {
        for (const name of enabledModels) {
          if (typeof name === "string" && /^[^/\s*?]+\/[^\s*?]+$/.test(name)) names.add(name);
        }
      }
    } catch { /* Settings are optional for standalone TUI sessions. */ }
    try {
      for (const model of await spawner.availableModels(agentDir)) names.add(`${model.provider}/${model.id}`);
    } catch { /* A Hub without a local Pi SDK can still list connected models. */ }
    await registry.scanLive();
    for (const { session } of registry.live.values()) if (session.model) names.add(session.model);
    return [...names].sort();
  }

  async function create(req: IncomingMessage, res: ServerResponse) {
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new TypeError();
    const { cwd, name, resumeSessionId: id } = body as Record<string, unknown>;
    if ((name !== undefined && typeof name !== "string") ||
        (cwd !== undefined && (typeof cwd !== "string" || !cwd.trim()))) throw new TypeError();
    if (id === undefined) {
      if (typeof cwd !== "string") throw new TypeError();
      const session = await spawner.spawn(path.resolve(cwd), name);
      return json(res, 201, { session });
    }
    if (!isSessionId(id)) throw new TypeError();
    if (resuming.has(id)) return json(res, 409, { error: "Session already starting" });
    resuming.add(id);
    try {
      const archive = await registry.lookup(id);
      if (!archive) return json(res, 404, { error: "Unknown session" });
      if (archive.ownerKind !== "archived") return json(res, 409, { error: "Already live" });
      const session = await spawner.spawn(archive.cwd, name, archive);
      json(res, 201, { session });
    } finally {
      resuming.delete(id);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { headers, method } = req;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'");
    const secure = options.trustProxy && headers["x-forwarded-proto"] === "https";
    if (!isAllowedHost(headers.host, host, port, options.allowHosts, secure ? 443 : 80) ||
        (["POST", "PUT", "DELETE", "PATCH"].includes(method ?? "") &&
         !isAllowedOrigin(headers.origin, headers.host, options.allowHosts, options.trustProxy, headers["x-forwarded-proto"]))) {
      return json(res, 403, { error: "Forbidden" });
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (method === "GET" && url.pathname === "/" && matchesToken(url.searchParams.get("token"), token)) {
      res.writeHead(302, {
        Location: "/",
        "Set-Cookie": `she_pi_token=${token}; HttpOnly; SameSite=Strict; Path=/${secure ? "; Secure" : ""}`,
      });
      return res.end();
    }
    const pathname = decodeURIComponent(url.pathname);
    if (method === "GET" && (pathname === "/manifest.json" || pathname === "/icon.svg")) {
      const asset = await readAsset(options.webDir ?? defaultWeb, pathname);
      if (asset) {
        res.writeHead(200, { "Content-Type": asset.type });
        return res.end(asset.body);
      }
    }
    if (!authenticated(headers, token)) {
      if (method === "GET" && pathname === "/" && headers.accept?.includes("text/html")) {
        res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(login);
      }
      return json(res, 401, { error: "Unauthorized" });
    }
    if (method === "GET" && pathname === "/api/models") return json(res, 200, { models: await models() });
    const route = /^\/api\/sessions\/([^/]+)\/(history|commands|events)$/.exec(pathname);
    if (method === "POST" && (pathname === "/api/sessions" || route?.[2] === "commands") &&
        !/^application\/json\s*(?:;|$)/i.test(headers["content-type"] ?? "")) {
      return json(res, 415, { error: "Expected application/json" });
    }
    if (pathname === "/api/sessions") {
      if (method === "GET") return json(res, 200, { sessions: await registry.list() });
      if (method === "POST") return create(req, res);
    }
    const id = route?.[1];
    const action = route?.[2];
    if (isSessionId(id)) {
      if (method === "POST" && action === "commands") {
        const result = await registry.sendCommand(id, await readBody(req));
        return json(res, result.status, result.body);
      }
      if (method === "GET" && action === "history") {
        const session = await registry.lookup(id);
        if (session) {
          const messages = registry.live.get(id)?.messages ?? await readArchivedHistory(session.sessionFile);
          return json(res, 200, { session, messages });
        }
      }
      if (method === "GET" && action === "events") {
        const cursor = Number(headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? 0);
        if (!Number.isSafeInteger(cursor) || cursor < 0) throw new TypeError();
        await registry.connect(id);
        const owner = registry.live.get(id);
        if (!owner) return json(res, 404, { error: "No live owner" });
        if (res.destroyed) return;
        res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
        res.flushHeaders();
        streams.add(res);
        const keepAlive = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(": keepalive\n\n");
        }, 15000);
        const unsubscribe = owner.subscribe(cursor, event => {
          if (!event) res.end();
          else res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
        });
        const cleanup = () => {
          clearInterval(keepAlive);
          unsubscribe();
          streams.delete(res);
        };
        req.once("close", cleanup);
        res.once("close", cleanup);
        return;
      }
    }
    if (method === "GET" && !pathname.startsWith("/api/")) {
      const asset = await readAsset(options.webDir ?? defaultWeb, pathname);
      if (asset) {
        res.writeHead(200, { "Content-Type": asset.type });
        return res.end(asset.body);
      }
    }
    json(res, 404, { error: "Not found" });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(error => {
      if (res.headersSent) return res.destroy();
      if (error instanceof SyntaxError || error instanceof TypeError || error instanceof URIError) {
        return json(res, 400, { error: "Invalid request" });
      }
      json(res, 500, { error: "Hub operation failed" });
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing HTTP address");
    port = address.port;
  } catch (error) {
    await registry.close();
    throw error;
  }

  async function shutdown() {
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    for (const stream of streams) stream.end();
    server.closeAllConnections();
    await Promise.all([stopped, registry.close(), spawner.close()]);
  }
  let closing: Promise<void> | undefined;
  return { host, port, token, close: () => closing ??= shutdown() };
}
