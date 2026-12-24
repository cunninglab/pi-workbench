export interface HeadlessSessionOptions {
  readonly modelRuntime?: unknown;
  readonly model?: unknown;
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

export async function createHubServer(_options: HubServerOptions = {}): Promise<HubServerHandle> {
  throw new Error("NotImplemented: Milestone 2 pending Codex implementation");
}
