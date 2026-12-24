import { createHubServer } from "./server.ts";

const host = process.env.SHE_PI_HOST ?? "127.0.0.1";
const port = Number(process.env.SHE_PI_PORT ?? "7420");
const allowHosts = (process.env.SHE_PI_ALLOW_HOSTS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const hub = await createHubServer({ host, port, allowHosts });
console.log(`she-pi hub listening on http://${hub.host}:${hub.port}/?token=${hub.token}`);

process.once("SIGINT", () => void hub.close());
process.once("SIGTERM", () => void hub.close());
