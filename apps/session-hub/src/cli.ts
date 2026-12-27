import { parseArgs } from "node:util";
import { createHubServer } from "./server.ts";

const { values } = parseArgs({ options: {
  host: { type: "string" },
  port: { type: "string" },
  "allow-host": { type: "string", multiple: true },
  "trust-proxy": { type: "boolean" },
} });
const host = values.host ?? process.env.SHE_PI_HOST ?? "127.0.0.1";
const port = Number(values.port ?? process.env.SHE_PI_PORT ?? "7420");
const allowHosts = (process.env.SHE_PI_ALLOW_HOSTS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean).concat(values["allow-host"] ?? []);

const hub = await createHubServer({
  host, port, allowHosts,
  trustProxy: values["trust-proxy"] || process.env.SHE_PI_TRUST_PROXY === "1",
  runtimeDir: process.env.SHE_PI_RUNTIME_DIR,
  sessionsDir: process.env.SHE_PI_SESSIONS_DIR,
  webDir: process.env.SHE_PI_WEB_DIR,
  token: process.env.SHE_PI_TOKEN,
});
const addr = `http://${hub.host === "::1" ? "[::1]" : hub.host}:${hub.port}`;
console.log(
  process.env.SHE_PI_TOKEN
    ? `Pi Workbench Hub listening on ${addr} (using configured SHE_PI_TOKEN)`
    : `Pi Workbench Hub listening on ${addr}/?token=${hub.token}`,
);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(1), 5000).unref();
  await hub.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
