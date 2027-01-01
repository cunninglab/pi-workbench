import { execFile } from "node:child_process";
import { lstat, readFile, readdir, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";

const freshnessMs = 2000;
const requestWaitMs = 80;
const processBatchSize = 32;
type GitState = "clean" | "dirty" | "unavailable";
type BackgroundCount = number | "unavailable";
type Snapshot = {
  cwd: string;
  started: number;
  git: GitState;
  background: BackgroundCount;
};

async function hasWorkTree(cwd: string, signal: AbortSignal): Promise<boolean> {
  let dir = cwd;
  for (let depth = 0; depth < 64 && !signal.aborted; depth++) {
    try {
      await lstat(path.join(dir, ".git"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

async function gitState(cwd: string, signal: AbortSignal): Promise<GitState> {
  if (!await hasWorkTree(cwd, signal)) return "unavailable";
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const options = { cwd, signal, env, timeout: 200, killSignal: "SIGKILL", maxBuffer: 8192 } as const;
  const run = (args: string[]) => new Promise<{ code: number | null; stdout: string }>(resolve => {
    execFile("git", args, options, (error, stdout) => {
      resolve({ code: error ? typeof error.code === "number" ? error.code : null : 0, stdout });
    });
  });
  const filters = await run(["config", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process)$"]);
  if (filters.code !== 1 || signal.aborted) return "unavailable";
  const result = await run(["--no-optional-locks", "-c", "core.fsmonitor=false", "status",
    "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=all"]);
  if (result.stdout.length) return "dirty";
  return result.code === 0 ? "clean" : "unavailable";
}

async function processStatus(pid: string | number) {
  const data = await readFile(`/proc/${pid}/stat`, "utf8");
  const [state, , , session, terminal] = data.slice(data.lastIndexOf(")") + 2).split(" ");
  return { state, session, terminal };
}

// Count same-user processes in this cwd without a controlling terminal, outside Pi's OS session.
async function backgroundCount(cwd: string, signal: AbortSignal): Promise<BackgroundCount> {
  if (process.platform !== "linux") return "unavailable";
  const own = await processStatus(process.pid);
  const uid = process.geteuid?.();
  const processes = (await readdir("/proc")).filter(name => /^\d+$/.test(name));
  if (processes.length > 512) return "unavailable";
  const outsideSession = async (pid: string) => {
    try {
      if ((await stat(`/proc/${pid}`)).uid !== uid ||
          await readlink(`/proc/${pid}/cwd`) !== cwd) return false;
      const { state, session, terminal } = await processStatus(pid);
      return state !== "Z" && session !== own.session && terminal === "0";
    } catch {
      return false;
    }
  };
  let count = 0;
  for (let first = 0; first < processes.length; first += processBatchSize) {
    if (signal.aborted) return "unavailable";
    const matches = await Promise.all(processes.slice(first, first + processBatchSize).map(outsideSession));
    count += matches.filter(Boolean).length;
  }
  return count;
}

export class EnvironmentSampler {
  private disposed = false;
  private snapshot?: Snapshot;
  private active?: AbortController;

  private sampleFor(cwd: string) {
    const snapshot = this.snapshot;
    const age = snapshot ? Math.floor(performance.now() - snapshot.started) : Infinity;
    return snapshot?.cwd === cwd && age < freshnessMs ? { ...snapshot, age } : undefined;
  }

  async prepare(cwd: string): Promise<void> {
    if (this.disposed) return;
    this.snapshot = undefined;
    this.active?.abort();
    const controller = new AbortController();
    this.active = controller;
    const started = performance.now();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(requestWaitMs)]);
    const withinBudget = () => !signal.aborted && performance.now() - started < requestWaitMs;
    let git: GitState = "unavailable";
    let background: BackgroundCount = "unavailable";
    let sampled = false;
    const read = async () => {
      const local = await realpath(cwd).catch(() => undefined);
      if (!local || !withinBudget()) return;
      await Promise.all([
        gitState(local, signal).catch((): GitState => "unavailable").then(value => {
          if (withinBudget()) { git = value; sampled = true; }
        }),
        backgroundCount(local, signal).catch((): BackgroundCount => "unavailable").then(value => {
          if (withinBudget()) { background = value; sampled = true; }
        }),
      ]);
    };
    await Promise.race([read(), new Promise<void>(resolve => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    })]);
    if (this.active !== controller) return;
    this.active = undefined;
    if (sampled && !controller.signal.aborted) this.snapshot = { cwd, started, git, background };
  }

  render(cwd: string, compactCwd?: string): string {
    const fresh = this.sampleFor(cwd);
    if (compactCwd !== undefined) {
      const git = fresh && fresh.git !== "unavailable" ? fresh.git : "?";
      const background = fresh && fresh.background !== "unavailable" ? fresh.background : "?";
      return `[Freehand environment |${compactCwd} ${git} ${background} ${fresh ? fresh.age + "ms" : "?"}]`;
    }
    return `[Freehand environment | cwd ${JSON.stringify(cwd)} | Git ${fresh?.git ?? "unavailable"}` +
      ` | cwd background processes ${fresh?.background ?? "unavailable"} | sample age ${fresh ? fresh.age + " ms" : "unavailable"}]`;
  }

  dispose(): void {
    this.disposed = true;
    this.snapshot = undefined;
    this.active?.abort();
    this.active = undefined;
  }
}
