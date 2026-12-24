import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

export const defaultHost = "127.0.0.1";
export function generateToken(): string {
  return randomBytes(32).toString("hex");
}

function authority(value: string | undefined, defaultPort: number) {
  const match = /^(\[[a-f0-9:]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?$/i.exec(value ?? "");
  if (!match) return;
  const port = match[2] === undefined ? defaultPort : Number(match[2]);
  if (port > 65535) return;
  return { name: match[1]!.toLowerCase(), port };
}

export function isAllowedHost(header: string | undefined, boundHost: string, _boundPort: number,
  allowHosts: readonly string[] = [], defaultPort = 80): boolean {
  const host = authority(header, defaultPort);
  if (!host) return false;
  const bound = boundHost.includes(":") && !boundHost.startsWith("[") ? '[' + boundHost + ']' : boundHost;
  // SSH forwarding may expose a different external port. Honor explicit port restrictions.
  return [defaultHost, "localhost", "[::1]", bound, ...allowHosts].some(entry => {
    const allowed = authority(entry, host.port);
    return allowed?.name === host.name && allowed.port === host.port;
  });
}

export function isAllowedOrigin(origin: string | undefined, host: string | undefined,
  allowHosts: readonly string[] = [], trustProxy = false, forwardedProto?: string | string[]): boolean {
  if (origin === undefined) return true;
  const secure = trustProxy && forwardedProto === "https";
  const match = /^(https?):\/\/([^/]+)\/?$/i.exec(origin);
  if (match?.[1]?.toLowerCase() !== (secure ? "https" : "http")) return false;
  const defaultPort = secure ? 443 : 80;
  const source = authority(match[2], defaultPort);
  const target = authority(host, defaultPort);
  if (!source || source.port !== target?.port) return false;
  return source.name === target.name || allowHosts.some(entry => {
    const allowed = authority(entry, defaultPort);
    return allowed?.name === source.name && allowed.port === source.port;
  });
}

export function matchesToken(candidate: string | null | undefined, token: string): boolean {
  if (!candidate || !token) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(candidate), digest(token));
}

export function authenticated(headers: IncomingHttpHeaders, token: string): boolean {
  const bearer = /^Bearer (.+)$/i.exec(headers.authorization ?? "")?.[1];
  return matchesToken(bearer, token) || !!headers.cookie?.split(";").some(pair =>
    matchesToken(/^she_pi_token=(.*)$/.exec(pair.trim())?.[1], token));
}

const mime = new Map([
  [".html", "text/html; charset=utf-8"], [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"], [".json", "application/manifest+json"],
  [".svg", "image/svg+xml"], [".png", "image/png"], [".ico", "image/x-icon"],
]);

export async function readAsset(webDir: string, pathname: string) {
  const file = pathname === "/" ? "index.html" : pathname.slice(1);
  if (file.includes("\0") || file.split(/[\\/]/).includes("..") || path.isAbsolute(file)) return;
  try {
    const root = await realpath(webDir);
    const target = await realpath(path.join(root, file));
    const relative = path.relative(root, target);
    if (relative.startsWith("..") || path.isAbsolute(relative) || !(await stat(target)).isFile()) return;
    return { body: await readFile(target), type: mime.get(path.extname(file)) ?? "application/octet-stream" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
}
