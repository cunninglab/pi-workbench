import type { AgentSession } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createShePiExtension } from "../../../extensions/freehand/src/index.ts";
import { parseSessionId, type SessionDescriptor } from "../../../internal/live-protocol/src/index.ts";
import type { Registry } from "./registry.ts";
import type { HubServerOptions } from "./server.ts";

export function resolvePiCodingAgentDist(): string {
  if (process.env.SHE_PI_PI_DIST) return process.env.SHE_PI_PI_DIST;
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
  const verFile = path.join(agentDir, "install", "current-version");
  if (fs.existsSync(verFile)) {
    const version = fs.readFileSync(verFile, "utf8").trim();
    const candidate = path.join(agentDir, "install", "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
    if (fs.existsSync(candidate)) return candidate;
  }
  const releasesDir = path.join(agentDir, "install", "releases");
  if (fs.existsSync(releasesDir)) {
    const versions = fs.readdirSync(releasesDir).sort((a, b) =>
      b.localeCompare(a, "en", { numeric: true }));
    for (const v of versions) {
      const candidate = path.join(releasesDir, v, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  throw new Error("Could not locate @earendil-works/pi-coding-agent; set SHE_PI_PI_DIST or install Pi.");
}

async function offlineRuntime(agentDir: string) {
  const { ModelRuntime }: typeof import("@earendil-works/pi-coding-agent") =
    await import(pathToFileURL(resolvePiCodingAgentDist()).href);
  return ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
    modelsStorePath: path.join(agentDir, "models-store.json"),
    allowModelNetwork: false, refreshOnCreate: false,
  });
}

async function dispose(session: AgentSession) {
  try {
    await session.abort();
  } finally {
    // Pi's dispose() alone does not invoke the bridge's session_shutdown handler.
    try {
      await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session.dispose();
    }
  }
}

export class Spawner {
  private sessions = new Set<AgentSession>();
  private starting = new Set<Promise<SessionDescriptor>>();
  private registry: Registry;
  private options: HubServerOptions;
  private closed = false;

  constructor(registry: Registry, options: HubServerOptions) {
    this.registry = registry;
    this.options = options;
  }

  async availableModels(agentDir: string) {
    const runtime = this.options.headlessSessionOptions?.modelRuntime ?? await offlineRuntime(agentDir);
    return runtime.getAvailable();
  }

  async spawn(cwd: string, name?: string, archive?: SessionDescriptor) {
    if (this.closed) throw new Error("Hub closed");
    const pending = this.start(cwd, name, archive);
    this.starting.add(pending);
    try {
      return await pending;
    } finally {
      this.starting.delete(pending);
    }
  }

  private async start(cwd: string, name?: string, archive?: SessionDescriptor) {
    if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) throw new TypeError("Invalid cwd");
    const sdk: typeof import("@earendil-works/pi-coding-agent") =
      await import(pathToFileURL(resolvePiCodingAgentDist()).href);
    const { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager } = sdk;
    const config = this.options.headlessSessionOptions ?? {};
    const agentDir = config.agentDir ?? getAgentDir();
    const offline = config.noExternalResources;
    const settingsManager = offline ? SettingsManager.inMemory() : SettingsManager.create(cwd, agentDir);
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager,
      noExtensions: offline, noSkills: offline, noPromptTemplates: offline,
      noThemes: offline, noContextFiles: offline,
      extensionFactories: [createShePiExtension({
        runtimeDir: this.options.runtimeDir, enableBridge: true, ownerKind: "hub-headless",
      })],
    });
    await resourceLoader.reload();
    const sessionManager = archive
      ? SessionManager.open(archive.sessionFile, path.dirname(archive.sessionFile))
      : SessionManager.create(cwd, this.options.sessionsDir);
    if (name) sessionManager.appendSessionInfo(name);
    const modelRuntime = config.modelRuntime ??
      (offline ? await offlineRuntime(agentDir) : undefined);
    const { session } = await createAgentSession({
      cwd, agentDir, sessionManager, resourceLoader, settingsManager, tools: ["bash"],
      modelRuntime,
      model: config.model,
    });
    const originalDispose = session.dispose.bind(session);
    session.dispose = () => {
      this.sessions.delete(session);
      originalDispose();
    };
    this.sessions.add(session);
    try {
      let failed = false;
      await session.bindExtensions({ onError: () => { failed = true; } });
      if (failed) throw new Error("Extension startup failed");
      const id = parseSessionId(sessionManager.getSessionId());
      await this.registry.connect(id);
      const descriptor = this.registry.live.get(id)?.session;
      if (descriptor?.ownerKind !== "hub-headless" || descriptor.pid !== process.pid) {
        throw new Error("Headless bridge unavailable");
      }
      return descriptor;
    } catch (error) {
      await dispose(session);
      throw error;
    }
  }

  async close() {
    this.closed = true;
    await Promise.allSettled(this.starting);
    await Promise.all([...this.sessions].map(dispose));
    this.sessions.clear();
  }
}
