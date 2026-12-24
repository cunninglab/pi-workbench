import type { SessionOwnerKind } from "../../protocol/src/index.ts";

export interface ShePiExtensionOptions {
  readonly transcriptPath?: string;
  readonly runtimeDir?: string;
  readonly enableBridge?: boolean;
  readonly ownerKind?: SessionOwnerKind;
}

export function createShePiExtension(_options: ShePiExtensionOptions = {}): (pi: any) => void {
  return function notImplementedExtension(_pi: any) {
    throw new Error("NotImplemented: Milestone 1 pending Codex implementation");
  };
}

export default createShePiExtension();
