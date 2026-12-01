/**
 * Runs the TLA+ models the repo's committed list names (FLOW_LIST in contract.ts). check.ts calls it in
 * the pr-kit workflow, which runs on pull_request_target and never checks out or runs the PR's code.
 *
 * A TLA+ spec can be code: everystate runs IOUtils's IOExec for real. It binds native code by
 * module name, to any loaded module called IOUtils, CSV, or Json, wherever its text came from
 * (src/stdlib.rs apply_overrides, v0.4.3). So the models come from the API at the PR head, never a
 * checkout. A fetched file that names a refused module anywhere in its text, comments included, is
 * refused before anything runs: that covers imports, the spec's own name, and inner modules, without
 * trusting a parse. The check reads and vets every .tla file in the spec's folder at the head and writes
 * them all into the run's folder. everystate loads modules only from that folder and from what it has
 * built in, so it resolves each name itself, as it does on the author's machine, and every file it can
 * load was vetted. Each file has a byte limit, enforced while the response streams, and each model's
 * inputs and the whole run's reads have one too. A run fetches each path once and reuses it across
 * models, so a folder of many models stays within the API allowance. Then the pinned everystate
 * binary, digest checked, runs each config with a time and memory bound:
 *   Passes  exit 0, and the search found at least one state and finished with none left on the queue
 *   Fails   exit 11, 12, or 13, a violation. A parse or config error is no mutation.
 * A violation is reported by the status everystate's result line names, since exit 13 covers both
 * liveness and action-property failures.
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

/**
 * Modules built into everystate 0.4.3 that are refused, with the reason. A repo file of the same name is refused too.
 * The vetted bundled modules (SequencesExt, FiniteSetsExt, BagsExt, Functions, Folds, Relation, Graphs,
 * UndirectedGraphs, Bitwise, Combinatorics, Statistics, VectorClocks) are left out. They import only native
 * modules, each other, or files in the spec's folder. Every other bundled lib/*.tla is listed here, since a
 * file in the folder can name it and everystate then loads it and its own imports, which no one vetted.
 */
const REFUSED = new Map<string, string>([
  ["IOUtils", "runs commands, reads the environment, and reads and writes files"],
  ["CSV", "reads and writes files"],
  ["Json", "reads and writes files"],
  ["CBOR", "reads and writes files"],
  ["ShiViz", "loads Json, which reads and writes files"],
  ...[
    "GraphViz", "HTML", "SVG", "Toolbox", "DifferentialEquations", "DyadicRationals", "RealTime", "Quorum", "TLAPS",
    ...["Bags", "FiniteSet", "FiniteSetsExt", "Folds", "Function", "Graph", "Quorum", "Sequence", "SequencesExt"].flatMap((m) => [`${m}Theorems`, `${m}Theorems_proofs`]),
    "NaturalsInduction", "NaturalsInduction_proofs", "WellFoundedInduction", "WellFoundedInduction_proofs",
  ].map(
    (m): [string, string] => [m, "is built into everystate but not vetted for this check"],
  ),
]);

export interface Limits {
  timeoutMs: number;
  memoryBytes: number;
  /** The most one spec, module, or config file may hold. */
  fileBytes: number;
  /** The most one model's spec, modules, and configs may hold together. */
  inputBytes: number;
  /** The most every file one check reads may hold together, since it keeps each one for reuse. */
  runBytes: number;
}
/** Per run and per model. A model that needs more fails the check, so it never takes down a shared runner. */
export const LIMITS: Limits = { timeoutMs: 120_000, memoryBytes: 2 * 1024 ** 3, fileBytes: 1024 ** 2, inputBytes: 4 * 1024 ** 2, runBytes: 64 * 1024 ** 2 };

/** The PR head, read through the API. A reader may refuse past `maxBytes` before it holds all of it, and checkModel refuses any longer text. */
export interface Head {
  /** A file's text, or undefined when the head has no file at that path. */
  read(path: string, maxBytes: number): Promise<string | undefined>;
  /** The paths of the .tla files directly in a folder, `.` for the repo root. */
  modules(dir: string, maxBytes: number): Promise<string[]>;
}

export interface ModelVerdict {
  ok: boolean;
  /** One line per model, for the job log. */
  line: string;
  /** everystate's last output lines, when a run did not end as required. */
  detail?: string;
}

/** Exit codes with one cause. 11, 12, and 13 each cover more than one, so the result line names those. */
const EXIT: Record<number, string> = {
  0: "no violation",
  10: "an assumption violation",
  150: "a parse error",
  151: "a config error",
};
const VIOLATION = new Set([11, 12, 13]);
/** The longest result line kept. A trace of thousands of states still fits. */
const RESULT_CHARS = 1024 ** 2;

class Refused extends Error {}
/** A reader's refusal of a file over the bytes it was asked to hold. */
export class TooLarge extends Error {}

/** One model's reads from the PR head, each refused past the file limit or the model's remaining budget. */
function budgeted(read: Head["read"], limits: Limits): (path: string) => Promise<string | undefined> {
  let left = limits.inputBytes;
  return async (path) => {
    const max = Math.min(limits.fileBytes, left);
    const over = () =>
      new Refused(max === limits.fileBytes
        ? `${path} is over the ${limits.fileBytes / 1024} KB limit for one file. Nothing ran.`
        : `${path} takes the model's files over the ${limits.inputBytes / 1024} KB limit for one model. Nothing ran.`);
    let text: string | undefined;
    try {
      text = await read(path, max);
    } catch (e) {
      if (e instanceof TooLarge) throw over();
      throw e;
    }
    if (text === undefined) return undefined;
    const bytes = Buffer.byteLength(text);
    if (bytes > max) throw over();
    left -= bytes;
    return text;
  };
}

/**
 * The spec and every other .tla file in its folder at the head, keyed by file name, each one vetted.
 * Refuses a file that names a refused module, so no module everystate can load reaches one.
 */
async function collect(spec: string, head: Head, take: (path: string) => Promise<string | undefined>, limits: Limits): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const vet = (path: string, text: string) => {
    const named = text.match(/\w+/g)?.find((word) => REFUSED.has(word));
    if (named) throw new Refused(`${path} names module ${named}, which ${REFUSED.get(named)}. Nothing ran. Model the flow without it, keep the name out of comments too, and keep files that use it out of the spec's folder.`);
    files.set(posix.basename(path), text);
  };
  const specText = await take(spec);
  if (specText === undefined) throw new Refused(`${spec}, named by the model list, is missing at the PR head.`);
  vet(spec, specText);
  let listed: string[];
  try {
    listed = await head.modules(posix.dirname(spec), limits.fileBytes);
  } catch (e) {
    if (e instanceof TooLarge) throw new Refused(`the folder of ${spec} lists more files than the check reads. Nothing ran.`);
    throw e;
  }
  for (const path of listed.filter((p) => p !== spec)) {
    const text = await take(path);
    if (text !== undefined) vet(path, text);
  }
  return files;
}

/** An exit, with the status and property everystate's result line names, when it names them. */
type RunEnd =
  | { kind: "exit"; code: number; status?: string; property?: string }
  | { kind: "signal"; signal: string }
  | { kind: "timeout" }
  | { kind: "memory" }
  | { kind: "partial"; queue: unknown }
  | { kind: "empty" };

/**
 * The fields of the result object everystate ends stdout on with -json, or undefined when its last line
 * is not one. A spec's Print output is a quoted TLA+ value, so it cannot forge that line.
 */
function resultOf(last: string): Map<string, unknown> | undefined {
  try {
    const result: unknown = JSON.parse(last);
    return typeof result === "object" && result !== null ? new Map(Object.entries(result)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a run that exited 0 searched every state. TLCSet("exit", TRUE) stops the search early with
 * exit 0 and states left on the queue, so a pass needs an empty queue. A spec with no initial state also
 * ends ok, having checked nothing, so a pass needs a state too.
 */
function finished(result: Map<string, unknown> | undefined): { done: true } | { done: false; queue: unknown } | { done: false; empty: true } {
  if (!result) return { done: false, queue: "no result line" };
  if (result.get("status") !== "ok" || result.get("queue") !== 0) return { done: false, queue: result.get("queue") ?? "no queue count" };
  const distinct = result.get("distinct");
  return typeof distinct === "number" && distinct > 0 ? { done: true } : { done: false, empty: true };
}

/** Resident memory of a process in bytes, through ps, which Linux and macOS runners both carry. */
function rss(pid: number): number {
  const r = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  return Number(r.stdout.toString().trim() || 0) * 1024;
}

/**
 * Runs one config. Keeps the last 4 KB of each stream and stdout's last line, so a spec that prints forever
 * cannot fill memory or disk. The result line is read from stdout alone.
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
  // The tail is for people. The result line can hold a long counterexample, so the last line is kept
  // whole up to RESULT_CHARS. A longer line counts as no result line.
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let kept = "";
    let line = "";
    let over = false;
    let last = "";
    const take = (text: string) => {
      kept = (kept + text).slice(-4096);
      text.split("\n").forEach((part, i) => {
        if (i > 0) {
          if (over || line.trim()) last = over ? "" : line;
          line = "";
          over = false;
        }
        if (over) return;
        line += part;
        if (line.length > RESULT_CHARS) {
          over = true;
          line = "";
        }
      });
    };
    for await (const chunk of stream) take(decoder.decode(chunk, { stream: true }));
    take(decoder.decode());
    return { tail: kept, last: over ? "" : line.trim() ? line : last };
  };
  const [code, out, err] = await Promise.all([proc.exited, drain(proc.stdout), drain(proc.stderr)]);
  const tail = err.tail ? `${err.tail.trimEnd()}\n${out.tail}` : out.tail;
  clearTimeout(timer);
  clearInterval(watch);
  if (stopped) return { end: stopped, tail };
  if (proc.signalCode) return { end: { kind: "signal", signal: proc.signalCode }, tail };
  const result = resultOf(out.last);
  if (code === 0) {
    const search = finished(result);
    if (!search.done) return { end: "empty" in search ? { kind: "empty" } : { kind: "partial", queue: search.queue }, tail };
  }
  const status = result?.get("status");
  const property = result?.get("name");
  return { end: { kind: "exit", code, status: typeof status === "string" ? status : undefined, property: typeof property === "string" ? property : undefined }, tail };
}

function describe(end: RunEnd, limits: Limits): string {
  if (end.kind === "timeout") return `ran past the ${limits.timeoutMs / 1000} s limit`;
  if (end.kind === "memory") return `went over the ${Math.round(limits.memoryBytes / 1024 ** 2)} MB memory limit`;
  if (end.kind === "signal") return `was killed by ${end.signal}`;
  if (end.kind === "empty") return "searched no states (exit 0, but it found no initial state)";
  if (end.kind === "partial") return `stopped before it searched every state (exit 0, queue ${String(end.queue)})`;
  if (EXIT[end.code]) return `found ${EXIT[end.code]} (exit ${end.code})`;
  if (end.status) return `ended with status ${end.status}${end.property ? ` on ${end.property}` : ""} (exit ${end.code})`;
  return `ended with exit ${end.code}`;
}

/** Each everystate output line, indented. check.ts suspends workflow commands around all of it. */
const quote = (tail: string) => tail.trimEnd().split("\n").slice(-15).map((l) => `  | ${l}`).join("\n");

/** Checks one model: its Passes config holds and each Fails config breaks. */
export async function checkModel(model: FlowModel, head: Head, binary: string, limits: Limits = LIMITS): Promise<ModelVerdict> {
  const fail = (why: string, detail?: string): ModelVerdict => ({ ok: false, line: `FAIL ${model.spec}: ${why}`, detail });
  const take = budgeted((path, max) => head.read(path, max), limits);
  let files: Map<string, string>;
  const configs: Array<{ path: string; text: string }> = [];
  try {
    files = await collect(model.spec, head, take, limits);
    for (const path of [model.passes, ...model.fails]) {
      const text = await take(path);
      if (text === undefined) return fail(`${path} is missing at the PR head.`);
      configs.push({ path, text });
    }
  } catch (e) {
    if (e instanceof Refused) return fail(e.message);
    throw e;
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
        const need = passes ? "It must hold with no violation." : "A Fails config must end in a violation, exit 11, 12, or 13.";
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
  // GitHub's release host can fail one request (a 618 on 2026-12-01), so a failed download gets one retry.
  const download = async (): Promise<Uint8Array> => {
    const res = await fetch(`${url}/v${EVERYSTATE.version}/${asset}`);
    if (!res.ok) throw new Error(`downloading ${asset} answered ${res.status}.`);
    return new Uint8Array(await res.arrayBuffer());
  };
  const data = await download().catch(download);
  const got = new Bun.CryptoHasher("sha256").update(data).digest("hex");
  if (got !== want) throw new Error(`${asset} has sha256 ${got}, but the kit pins ${want}. Nothing ran.`);
  const dir = join(root, `everystate-${EVERYSTATE.version}`);
  mkdirSync(dir, { recursive: true });
  const tarball = join(dir, asset);
  writeFileSync(tarball, data);
  // A runner that is root in a user namespace cannot chown to the tarball's uid 1001, so keep our own owner.
  const tar = Bun.spawnSync(["tar", "--no-same-owner", "-xzf", tarball, "-C", dir], { stdout: "pipe", stderr: "pipe" });
  if (tar.exitCode !== 0) throw new Error(`unpacking ${asset} failed: ${tar.stderr.toString().trim()}`);
  const binary = join(dir, "everystate");
  chmodSync(binary, 0o755);
  return binary;
}

/**
 * The PR head at one commit, read through the contents API. Each path is kept after its first good read, so
 * models that share a folder cost one request per file. A fetch streams at most the caller's maxBytes, so a
 * model's budget holds while the bytes arrive. A refused fetch is not kept, so a later model with room reads it
 * again. Every file and folder listing kept counts toward the run limit.
 */
export function readAtCommit(api: string, repo: string, sha: string, token: string, limits: Limits = LIMITS): Head {
  const get = (path: string) =>
    fetch(`${api}/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`, {
      headers: { Accept: "application/vnd.github.raw+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
  const failed = async (res: Response, path: string) => new Error(`GitHub answered ${res.status} for ${path || "the repo root"} at ${sha}: ${(await res.text()).split("\n")[0]}`);
  let held = 0;
  const keep = (text: string) => {
    held += Buffer.byteLength(text);
    if (held > limits.runBytes) throw new Refused(`the model files this check reads go over the ${limits.runBytes / 1024 ** 2} MB limit for one run. Nothing more ran.`);
    return text;
  };
  // A 404 or a folder is no file. A folder answers with its JSON listing, not raw text.
  const fetchFile = async (path: string, maxBytes: number): Promise<string | undefined> => {
    const res = await get(path);
    if (res.status === 404) return undefined;
    if (!res.ok) throw await failed(res, path);
    if (!res.headers.get("content-type")?.startsWith("application/vnd.github.raw")) {
      await res.body?.cancel();
      return undefined;
    }
    return keep(await readCapped(res, Math.min(maxBytes, limits.fileBytes)));
  };
  const fetchListing = async (dir: string, maxBytes: number): Promise<string[]> => {
    const path = dir === "." ? "" : dir;
    const res = await get(path);
    if (!res.ok) throw await failed(res, path);
    const listing: unknown = JSON.parse(keep(await readCapped(res, maxBytes)));
    if (!Array.isArray(listing)) throw new Error(`GitHub listed ${path || "the repo root"} at ${sha} as a file, not a folder.`);
    // The contents API lists at most 1,000 entries, so a longer listing may leave out a module.
    if (listing.length >= 1000) throw new TooLarge();
    return listing.flatMap((entry: unknown) => {
      const fields = typeof entry === "object" && entry !== null ? new Map(Object.entries(entry)) : new Map<string, unknown>();
      const name = fields.get("name");
      const at = fields.get("path");
      return fields.get("type") === "file" && typeof name === "string" && name.endsWith(".tla") && typeof at === "string" ? [at] : [];
    });
  };
  const files = new Map<string, Promise<string | undefined>>();
  const listings = new Map<string, Promise<string[]>>();
  /** The kept read of `key`, or a new one. A read that fails is dropped, so it is never served from the cache. */
  const once = <T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit) return hit;
    const loaded = load();
    cache.set(key, loaded);
    loaded.catch(() => cache.delete(key));
    return loaded;
  };
  return {
    async read(path, maxBytes) {
      const text = await once(files, path, () => fetchFile(path, maxBytes));
      if (text !== undefined && Buffer.byteLength(text) > maxBytes) throw new TooLarge();
      return text;
    },
    modules: (dir, maxBytes) => once(listings, dir, () => fetchListing(dir, maxBytes)),
  };
}

/** A response body as text, refused with TooLarge as soon as it passes maxBytes, before the rest arrives. */
export async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) {
    await res.body?.cancel();
    throw new TooLarge();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    for await (const chunk of res.body) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new TooLarge();
      chunks.push(chunk);
    }
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
