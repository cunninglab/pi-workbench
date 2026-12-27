import { chmodSync, lstatSync, mkdirSync } from "node:fs";

export function checkLiveDir(dir: string, create = false): boolean {
  const created = create && mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined;
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat && !create) return false;
  // lstat rejects symlinks even when their targets are private directories.
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error("Unsafe live socket directory: " + dir);
  }
  if (created) chmodSync(dir, 0o700);
  return true;
}
