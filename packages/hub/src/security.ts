import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

export const defaultHost = "127.0.0.1";
export function generateToken(): string {
  return randomBytes(32).toString("hex");
}

function hostname(authority: string | undefined): string | undefined {
  const match = /^(\[[a-f0-9:]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?$/i.exec(authority ?? "");
  if (!match || Number(match[2]) > 65535) return;
  return match[1]?.toLowerCase();
}

function listed(name: string, hosts: readonly string[]): boolean {
  return hosts.some(host => hostname(host) === name);
}

export function isAllowedHost(header: string | undefined, boundHost: string, _boundPort: number,
  allowHosts: readonly string[] = []): boolean {
  const name = hostname(header);
  const bound = boundHost.includes(":") && !boundHost.startsWith("[") ? `[${boundHost}]` : boundHost;
  // Forwarded and SSH connections may use a different external port.
  return !!name && listed(name, [defaultHost, "localhost", "[::1]", bound, ...allowHosts]);
}

export function isAllowedOrigin(origin: string | undefined, host: string | undefined,
  allowHosts: readonly string[] = []): boolean {
  if (origin === undefined) return true;
  const authority = /^https?:\/\/([^/]+)\/?$/i.exec(origin)?.[1];
  const name = hostname(authority);
  return !!name && (name === hostname(host) || listed(name, allowHosts));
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
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
