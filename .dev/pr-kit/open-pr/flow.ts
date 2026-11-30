/**
 * Runs the TLA+ models a PR's Flow section names. check.ts calls it in the pr-kit workflow,
 * which runs on pull_request_target and never checks out or runs the PR's code.
 *
 * A TLA+ spec can be code: everystate runs IOUtils's IOExec for real. It binds native code by
 * module name, to any loaded module called IOUtils, CSV, or Json, wherever its text came from
 * (src/stdlib.rs apply_overrides, v0.4.3). So the models come from the API at the PR head, never a
 * checkout. A fetched file that names a refused module anywhere in its text, comments included, is
 * refused before anything runs: that covers imports, the spec's own name, and inner modules, without
 * trusting a parse. Every other module a spec EXTENDS or INSTANCEs must be a vetted built-in or a repo
 * file next to the spec, read the same way. Then the pinned everystate binary, digest checked, runs
 * each config with a time and memory bound:
 *   Passes  exit 0, and the search found at least one state and finished with none left on the queue
 *   Fails   exit 11 (deadlock), 12 (invariant), or 13 (liveness). A parse or config error is no mutation.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import type { FlowModel } from "./contract";

/** everystate's release and the sha256 of each platform's tarball, as GitHub lists them for that tag. */
export const EVERYSTATE = {
  version: "0.4.3",
  url: "https://github.com/mattzcarey/everystate/releases/download",
  sha256: {
    "linux-x64": "26161aee384d53a5872574161ca1c841bc5609143b5cc676a7b37443fbafa28d",
    "linux-arm64": "563d074b2cc78e8f807742263ddba347a5b2e605d574f48cfd3674aaca6d4d05",
    "darwin-x64": "67873728983683c5baf6c092eb71647e25b68b1d6fa8860b7684ba318be1dfcc",
    "darwin-arm64": "0e66f2306b6160ca1460a8948db09131a993fa841cdd7e383569e2cbedf5933c",
  } as Record<string, string>,
};

/** Standard and community modules built into everystate that only compute: no file, env, or process access. */
const VETTED = new Set([
  "Naturals", "Integers", "Reals", "Sequences", "FiniteSets", "Bags", "TLC", "TLCExt", "Randomization",
  "SequencesExt", "FiniteSetsExt", "BagsExt", "Functions", "Folds", "Relation", "Graphs", "UndirectedGraphs",
  "Bitwise", "Combinatorics", "Statistics", "VectorClocks",
]);
/** Modules built into everystate 0.4.3 that are refused, with the reason. A repo file of the same name is refused too. */
const REFUSED = new Map<string, string>([
  ["IOUtils", "runs commands, reads the environment, and reads and writes files"],
  ["CSV", "reads and writes files"],
  ["Json", "reads and writes files"],
  ["CBOR", "reads and writes files"],
  ["ShiViz", "loads Json, which reads and writes files"],
  ...["GraphViz", "HTML", "SVG", "Toolbox", "DifferentialEquations", "DyadicRationals", "RealTime", "Quorum", "TLAPS"].map(
    (m): [string, string] => [m, "is built into everystate but not vetted for this check"],
  ),
]);

export interface Limits {
  timeoutMs: number;
  memoryBytes: number;
}
/** Per run. A model that needs more fails the check, so it never takes down a shared runner. */
export const LIMITS: Limits = { timeoutMs: 120_000, memoryBytes: 2 * 1024 ** 3 };

/** A file's text at the PR head, or undefined when the head has no such file. */
export type ReadFile = (path: string) => Promise<string | undefined>;

export interface ModelVerdict {
  ok: boolean;
  /** One line per model, for the job log. */
  line: string;
  /** everystate's last output lines, when a run did not end as required. */
  detail?: string;
}

const EXIT: Record<number, string> = {
  0: "no violation",
  10: "an assumption violation",
  11: "a deadlock",
  12: "an invariant violation",
  13: "a liveness violation",
  150: "a parse error",
  151: "a config error",
};
const VIOLATION = new Set([11, 12, 13]);

/** The spec text with comments and strings blanked, so EXTENDS or INSTANCE inside them is never read. */
function code(text: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const two = text.slice(i, i + 2);
    if (two === "(*") {
      depth++;
      i++;
    } else if (depth > 0 && two === "*)") {
      depth--;
      i++;
    } else if (depth > 0) {
      out += text[i] === "\n" ? "\n" : " ";
    } else if (two === "\\*") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (text[i] === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += '""';
    } else {
      out += text[i];
    }
  }
  return out;
}

/**
 * Every module name a module file EXTENDS or INSTANCEs. An INSTANCE may name a module the file defines
 * inside itself, so those are left out. everystate resolves EXTENDS from files and bundled modules only,
 * so every EXTENDS name counts.
 */
export function modulesOf(text: string): string[] {
  const src = code(text);
  const inner = new Set([...src.matchAll(/-{4,}\s*MODULE\s+(\w+)/g)].slice(1).map((m) => m[1]));
  const names = [
    ...[...src.matchAll(/\bEXTENDS\s+(\w+(?:\s*,\s*\w+)*)/g)].flatMap((m) => m[1].split(",").map((x) => x.trim())),
    ...[...src.matchAll(/\bINSTANCE\s+(\w+)/g)].map((m) => m[1]).filter((n) => !inner.has(n)),
  ];
  return [...new Set(names)];
}

class Refused extends Error {}

/**
 * The spec and every repo module it reaches, keyed by file name, read from the PR head.
 * Refuses an unvetted built-in module and a module that is neither vetted nor a repo file.
 */
async function collect(spec: string, read: ReadFile): Promise<Map<string, string>> {
  const dir = posix.dirname(spec);
  const files = new Map<string, string>();
  const queue: Array<{ path: string; from: string }> = [{ path: spec, from: "the Flow section" }];
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { path, from } = next;
    const name = posix.basename(path);
    if (files.has(name)) continue;
    const text = await read(path);
    if (text === undefined) throw new Refused(`${path}, named by ${from}, is missing at the PR head.`);
    files.set(name, text);
    const named = text.match(/\w+/g)?.find((word) => REFUSED.has(word));
    if (named) throw new Refused(`${path} names module ${named}, which ${REFUSED.get(named)}. Nothing ran. Model the flow without it, and keep the name out of comments too.`);
    for (const mod of modulesOf(text)) {
      if (!VETTED.has(mod)) queue.push({ path: posix.join(dir === "." ? "" : dir, `${mod}.tla`), from: path });
    }
  }
  return files;
}

type RunEnd = { kind: "exit"; code: number } | { kind: "signal"; signal: string } | { kind: "timeout" } | { kind: "memory" } | { kind: "partial"; queue: unknown } | { kind: "empty" };

/**
 * Whether a run that exited 0 searched every state. With -json, everystate ends on one result object.
 * A spec's Print output is a quoted TLA+ value, so it cannot forge that line. TLCSet("exit", TRUE)
 * stops the search early with exit 0 and states left on the queue, so a pass needs an empty queue.
 * A spec with no initial state also ends ok, having checked nothing, so a pass needs a state too.
 */
function finished(tail: string): { done: true } | { done: false; queue: unknown } | { done: false; empty: true } {
  const last = tail.trimEnd().split("\n").at(-1) ?? "";
  let result: unknown;
  try {
    result = JSON.parse(last);
  } catch {
    return { done: false, queue: "no result line" };
  }
  const fields = typeof result === "object" && result !== null ? new Map(Object.entries(result)) : new Map<string, unknown>();
  if (fields.get("status") !== "ok" || fields.get("queue") !== 0) return { done: false, queue: fields.get("queue") ?? "no queue count" };
  const distinct = fields.get("distinct");
  return typeof distinct === "number" && distinct > 0 ? { done: true } : { done: false, empty: true };
}

/** Resident memory of a process in bytes, through ps, which Linux and macOS runners both carry. */
function rss(pid: number): number {
  const r = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  return Number(r.stdout.toString().trim() || 0) * 1024;
}

/**
 * Runs one config. Keeps only the last 4 KB of each stream, so a spec that prints forever cannot fill memory
 * or disk. The result line is read from stdout alone.
 */
async function runOnce(binary: string, dir: string, spec: string, config: string, limits: Limits): Promise<{ end: RunEnd; tail: string }> {
  const proc = Bun.spawn([binary, "-json", "-config", config, spec], { cwd: dir, env: { PATH: "/usr/bin:/bin", HOME: dir }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let stopped: RunEnd | undefined;
  const stop = (why: RunEnd) => {
    stopped ??= why;
    proc.kill("SIGKILL");
  };
  const timer = setTimeout(() => stop({ kind: "timeout" }), limits.timeoutMs);
  const watch = setInterval(() => rss(proc.pid) > limits.memoryBytes && stop({ kind: "memory" }), 100);
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let kept = "";
    for await (const chunk of stream) kept = (kept + decoder.decode(chunk, { stream: true })).slice(-4096);
    return kept + decoder.decode();
  };
  const [code, out, err] = await Promise.all([proc.exited, drain(proc.stdout), drain(proc.stderr)]);
  const tail = err ? `${err.trimEnd()}\n${out}` : out;
  clearTimeout(timer);
  clearInterval(watch);
  const end: RunEnd = stopped ?? (proc.signalCode ? { kind: "signal", signal: proc.signalCode } : { kind: "exit", code });
  if (end.kind === "exit" && end.code === 0) {
    const search = finished(out);
    if (!search.done) return { end: "empty" in search ? { kind: "empty" } : { kind: "partial", queue: search.queue }, tail };
  }
  return { end, tail };
}

function describe(end: RunEnd, limits: Limits): string {
  if (end.kind === "timeout") return `ran past the ${limits.timeoutMs / 1000} s limit`;
  if (end.kind === "memory") return `went over the ${Math.round(limits.memoryBytes / 1024 ** 2)} MB memory limit`;
  if (end.kind === "signal") return `was killed by ${end.signal}`;
  if (end.kind === "empty") return "searched no states (exit 0, but it found no initial state)";
  if (end.kind === "partial") return `stopped before it searched every state (exit 0, queue ${String(end.queue)})`;
  return `found ${EXIT[end.code] ?? "an unknown result"} (exit ${end.code})`;
}

/** Each everystate output line, indented so no line can read as a workflow command. */
const quote = (tail: string) => tail.trimEnd().split("\n").slice(-15).map((l) => `  | ${l}`).join("\n");

/** Checks one model: its Passes config holds and each Fails config breaks. */
export async function checkModel(model: FlowModel, read: ReadFile, binary: string, limits: Limits = LIMITS): Promise<ModelVerdict> {
  const fail = (why: string, detail?: string): ModelVerdict => ({ ok: false, line: `FAIL ${model.spec}: ${why}`, detail });
  let files: Map<string, string>;
  try {
    files = await collect(model.spec, read);
  } catch (e) {
    if (e instanceof Refused) return fail(e.message);
    throw e;
  }
  const configs: Array<{ path: string; text: string }> = [];
  for (const path of [model.passes, ...model.fails]) {
    const text = await read(path);
    if (text === undefined) return fail(`${path} is missing at the PR head.`);
    configs.push({ path, text });
  }

  const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "flow-model-"));
  try {
    for (const [name, text] of files) writeFileSync(join(dir, name), text);
    configs.forEach(({ text }, i) => writeFileSync(join(dir, `config-${i}.cfg`), text));
    const spec = join(dir, posix.basename(model.spec));
    const results: string[] = [];
    for (const [i, { path: config }] of configs.entries()) {
      const { end, tail } = await runOnce(binary, dir, spec, join(dir, `config-${i}.cfg`), limits);
      const passes = i === 0;
      const held = passes ? end.kind === "exit" && end.code === 0 : end.kind === "exit" && VIOLATION.has(end.code);
      const what = `${passes ? "Passes" : "Fails"} ${config} ${describe(end, limits)}`;
      if (!held) {
        const need = passes ? "It must hold with no violation." : "A Fails config must find a deadlock, an invariant violation, or a liveness violation.";
        return fail(`${what}. ${need}`, quote(tail));
      }
      results.push(what);
    }
    return { ok: true, line: `PASS ${model.spec}: ${results.join(". ")}.` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Downloads the pinned everystate into `root` and returns its path. Refuses a tarball whose sha256 differs from the pin. */
export async function installEverystate(root: string, url = EVERYSTATE.url): Promise<string> {
  const platform = `${process.platform}-${process.arch}`;
  const want = EVERYSTATE.sha256[platform];
  if (!want) throw new Error(`everystate ${EVERYSTATE.version} has no pinned build for ${platform}. Run pr-kit on a Linux or macOS runner, x64 or arm64.`);
  const asset = `everystate-${platform}.tar.gz`;
  const res = await fetch(`${url}/v${EVERYSTATE.version}/${asset}`);
  if (!res.ok) throw new Error(`downloading ${asset} answered ${res.status}.`);
  const data = new Uint8Array(await res.arrayBuffer());
  const got = new Bun.CryptoHasher("sha256").update(data).digest("hex");
  if (got !== want) throw new Error(`${asset} has sha256 ${got}, but the kit pins ${want}. Nothing ran.`);
  const dir = join(root, `everystate-${EVERYSTATE.version}`);
  mkdirSync(dir, { recursive: true });
  const tarball = join(dir, asset);
  writeFileSync(tarball, data);
  const tar = Bun.spawnSync(["tar", "-xzf", tarball, "-C", dir], { stdout: "pipe", stderr: "pipe" });
  if (tar.exitCode !== 0) throw new Error(`unpacking ${asset} failed: ${tar.stderr.toString().trim()}`);
  const binary = join(dir, "everystate");
  chmodSync(binary, 0o755);
  return binary;
}

/** Reads files at one commit through the contents API. A 404 is a missing file. */
export function readAtCommit(api: string, repo: string, sha: string, token: string): ReadFile {
  return async (path) => {
    const res = await fetch(`${api}/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`, {
      headers: { Accept: "application/vnd.github.raw+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${path} at ${sha}: ${(await res.text()).split("\n")[0]}`);
    return res.text();
  };
}
