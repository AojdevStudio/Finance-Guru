#!/usr/bin/env bun
/**
 * Checks a PR body against the contract. The same rules as the gate and CI.
 *
 *   bun check.ts body.md [--title "fix(x): y"] [--draft]   # before opening a PR
 *   bun check.ts --event "$GITHUB_EVENT_PATH"              # in the pr-kit workflow
 *
 * With --event, the payload only names the PR. Its title, body, and draft state come from the API
 * at run time, so a run that starts after a later edit checks that edit, not its own event's snapshot.
 * A run whose event head is no longer the PR's head fails, because its verdict would land on an old
 * commit while describing the new one. That mode needs GITHUB_TOKEN with pull-requests: read.
 *
 * With --event, it also runs every model in the repo's committed list (FLOW_LIST) at the event's head,
 * whatever the body says, so a body edit cannot change which models ran on a commit. Each spec and the
 * .tla files in its folder are read from the API at the head, never a checkout, and checked with the
 * pinned everystate (flow.ts). That needs contents: read. A repo with no list has no models to run. The
 * body's Flow section is intent: every entry it names must be in the list, and a PR whose diff touches
 * the list must name one. A body file is checked for shape only.
 *
 * With --event, the PR's title, body, and model output all print with workflow commands suspended under a
 * random token, so no PR text can add an annotation, mask a value, or end a group. All output goes to
 * stdout then, so the suspend line always comes before PR text.
 *
 * Exit 0 passes, exit 1 lists every violation with its fix.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { checkPullRequest, FLOW_LIST, flowListViolations, formatViolations, modelKey, parseFlowList, type FlowModel, type PullRequest } from "./contract";
import { checkModel, installEverystate, LIMITS, readAtCommit, TooLarge, type Head } from "./flow";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { title: { type: "string" }, draft: { type: "boolean" }, event: { type: "string" } },
});

type Fields = Record<string, unknown>;
const fieldsOf = (x: unknown): Fields | undefined => (typeof x === "object" && x !== null ? Object.fromEntries(Object.entries(x)) : undefined);

function pullRequestOf(fields: Fields): PullRequest {
  const { title, body, draft } = fields;
  return { title: typeof title === "string" ? title : "", body: typeof body === "string" ? body : "", draft: draft === true };
}

/** The PR's file list stops at 3,000 entries, so a longer diff cannot prove it leaves the list alone. */
const MAX_FILES = 3000;

interface EventPr {
  pr: PullRequest;
  read: Head;
  /** Whether the PR's diff adds, changes, deletes, or renames the model list. */
  touchesList(): Promise<boolean>;
  /** Throws unless GitHub can read the head commit, so a 404 for the list means the list is absent. */
  headReadable(): Promise<void>;
}

async function fromEvent(path: string): Promise<EventPr> {
  const event = fieldsOf(JSON.parse(readFileSync(path, "utf8")));
  const pr = fieldsOf(event?.pull_request);
  const number = pr?.number;
  const head = fieldsOf(pr?.head)?.sha;
  const repo = fieldsOf(event?.repository)?.full_name;
  if (typeof number !== "number" || typeof head !== "string" || typeof repo !== "string") throw new Error(`${path} names no pull request, head, and repository`);
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set, so the current PR cannot be read");
  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const get = async (endpoint: string): Promise<unknown> => {
    const res = await fetch(`${api}/repos/${repo}/${endpoint}`, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${repo} ${endpoint}: ${(await res.text()).split("\n")[0]}`);
    return res.json();
  };
  const current = fieldsOf(await get(`pulls/${number}`));
  if (!current) throw new Error(`GitHub returned no pull request for ${repo}#${number}`);
  const currentHead = fieldsOf(current.head)?.sha;
  if (currentHead !== head) throw new Error(`${repo}#${number} moved from ${head} to ${String(currentHead)}. The run for the new head decides.`);
  const changed = current.changed_files;
  if (typeof changed !== "number") throw new Error(`GitHub returned ${repo}#${number} without its changed_files count`);
  return {
    pr: pullRequestOf(current),
    read: readAtCommit(api, repo, head, token),
    async touchesList() {
      if (changed > MAX_FILES) throw new Error(`${repo}#${number} changes ${changed} files, and GitHub lists at most ${MAX_FILES}, so this check cannot tell whether it changes ${FLOW_LIST}. Split the PR.`);
      const files: unknown[] = [];
      for (let page = 1; (page - 1) * 100 < changed; page++) {
        const rows = await get(`pulls/${number}/files?per_page=100&page=${page}`);
        if (!Array.isArray(rows)) throw new Error(`GitHub returned a file list for ${repo}#${number} that is not a list`);
        files.push(...rows);
        if (rows.length < 100) break;
      }
      // A short list may leave out the model list, so only a whole one can clear a None Flow.
      if (files.length !== changed) throw new Error(`GitHub listed ${files.length} of the ${changed} files ${repo}#${number} changes, so this check cannot tell whether it changes ${FLOW_LIST}. Rerun the check.`);
      return files.some((f) => [fieldsOf(f)?.filename, fieldsOf(f)?.previous_filename].includes(FLOW_LIST));
    },
    async headReadable() {
      await get(`git/commits/${head}`);
    },
  };
}

// The token is unguessable, so nothing a PR prints can resume commands. Commands resume at exit, so the
// job's later steps, such as setup-bun's cache save, can still annotate.
const token = values.event ? randomUUID() : undefined;
if (token) {
  console.log(`::stop-commands::${token}`);
  process.on("exit", () => console.log(`::${token}::`));
}
const fail = token ? console.log : console.error;

let pr: PullRequest;
let event: EventPr | undefined;
if (values.event) {
  event = await fromEvent(values.event);
  pr = event.pr;
} else if (positionals[0]) {
  pr = { title: values.title, body: readFileSync(positionals[0], "utf8"), draft: values.draft };
} else {
  console.error('usage: bun check.ts <body.md> [--title "..."] [--draft] | --event <path>');
  process.exit(1);
}

const verdict = checkPullRequest(pr);
if (!verdict.ok) {
  fail(`PR body contract: ${verdict.violations.length} violation(s).\n${formatViolations(verdict.violations)}`);
  process.exit(1);
}
console.log(`PR body contract: pass. Door ${verdict.door}, blast radius ${verdict.blastRadius}.`);

const { flow } = verdict;
if (!event) {
  console.log(flow.kind === "none" ? `Flow: none. ${flow.reason}` : `Flow: ${flow.models.length} entry(s) named. CI checks them against ${FLOW_LIST} and runs every listed model.`);
  process.exit(0);
}

let listText: string | undefined;
try {
  listText = await event.read.read(FLOW_LIST, LIMITS.fileBytes);
} catch (e) {
  if (!(e instanceof TooLarge)) throw e;
  fail(`Flow: ${FLOW_LIST} is over the ${LIMITS.fileBytes / 1024} KB limit for one file. Nothing ran.`);
  process.exit(1);
}
// GitHub answers 404 for a missing file and for a commit it cannot read, so the commit must read first.
if (listText === undefined) await event.headReadable();
const parsed = listText === undefined ? [] : parseFlowList(listText);
if (typeof parsed === "string") {
  fail(`Flow: ${parsed}`);
  process.exit(1);
}
const listed: FlowModel[] = [...new Map(parsed.map((m) => [modelKey(m), m])).values()];
// Only a None Flow can break the rule about a changed list, so only it reads the PR's file list.
const mismatch = flowListViolations(flow, listed, flow.kind === "none" && (await event.touchesList()));
if (mismatch.length > 0) {
  fail(`Flow: ${mismatch.length} violation(s).\n${formatViolations(mismatch)}`);
  process.exit(1);
}
console.log(flow.kind === "none" ? `Flow: none. ${flow.reason}` : `Flow: the ${flow.models.length} entry(s) named are in ${FLOW_LIST}.`);
if (listed.length === 0) {
  console.log(`Flow: no models are listed${listText === undefined ? `, since the head has no ${FLOW_LIST}` : ` in ${FLOW_LIST}`}. Nothing to run.`);
  process.exit(0);
}

const binary = await installEverystate(process.env.RUNNER_TEMP ?? tmpdir());
let failed = 0;
for (const model of listed) {
  const v = await checkModel(model, event.read, binary);
  if (v.ok) console.log(v.line);
  else {
    failed++;
    fail(v.detail ? `${v.line}\n${v.detail}` : v.line);
  }
}
if (failed > 0) {
  fail(`Flow: ${failed} of ${listed.length} listed model(s) failed.`);
  process.exit(1);
}
console.log(`Flow: ${listed.length} listed model(s) pass.`);
