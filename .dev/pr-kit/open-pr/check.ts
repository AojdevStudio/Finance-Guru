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
 * With --event, a Flow section that names models also runs them (flow.ts): each spec and the .tla files in
 * its folder are read from the API at the head, never a checkout, and checked with the pinned
 * everystate. That needs contents: read. A `None:` Flow runs nothing. A body file is checked for shape only.
 *
 * With --event, the PR's title, body, and model output all print with workflow commands suspended under a
 * random token, so no PR text can add an annotation, mask a value, or end a group. When every model passes,
 * the job resumes commands to leave one annotation titled FLOW_NOTE whose message is the Flow's digest.
 * The merge gate reads it to tell which models the green run checked. All output goes to stdout then,
 * so the suspend line always comes before PR text.
 *
 * Exit 0 passes, exit 1 lists every violation with its fix.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { checkPullRequest, FLOW_NOTE, flowDigest, formatViolations, type PullRequest } from "./contract";
import { checkModel, installEverystate, readAtCommit, type Head } from "./flow";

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

async function fromEvent(path: string): Promise<{ pr: PullRequest; read: Head }> {
  const event = fieldsOf(JSON.parse(readFileSync(path, "utf8")));
  const pr = fieldsOf(event?.pull_request);
  const number = pr?.number;
  const head = fieldsOf(pr?.head)?.sha;
  const repo = fieldsOf(event?.repository)?.full_name;
  if (typeof number !== "number" || typeof head !== "string" || typeof repo !== "string") throw new Error(`${path} names no pull request, head, and repository`);
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set, so the current PR cannot be read");
  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const res = await fetch(`${api}/repos/${repo}/pulls/${number}`, {
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${repo}#${number}: ${(await res.text()).split("\n")[0]}`);
  const current = fieldsOf(await res.json());
  if (!current) throw new Error(`GitHub returned no pull request for ${repo}#${number}`);
  const currentHead = fieldsOf(current.head)?.sha;
  if (currentHead !== head) throw new Error(`${repo}#${number} moved from ${head} to ${String(currentHead)}. The run for the new head decides.`);
  return { pr: pullRequestOf(current), read: readAtCommit(api, repo, head, token) };
}

// The token is unguessable, so nothing a PR prints can resume commands. Commands resume at exit, so the
// job's later steps, such as setup-bun's cache save, can still annotate.
const token = values.event ? randomUUID() : undefined;
let resumed = false;
const resume = () => {
  if (token && !resumed) console.log(`::${token}::`);
  resumed = true;
};
if (token) {
  console.log(`::stop-commands::${token}`);
  process.on("exit", resume);
}
const fail = token ? console.log : console.error;

let pr: PullRequest;
let read: Head | undefined;
if (values.event) {
  ({ pr, read } = await fromEvent(values.event));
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
if (flow.kind === "none") {
  console.log(`Flow: none. ${flow.reason}`);
} else if (!read) {
  console.log(`Flow: ${flow.models.length} model(s) named. CI runs them.`);
} else {
  const binary = await installEverystate(process.env.RUNNER_TEMP ?? tmpdir());
  let failed = 0;
  for (const model of flow.models) {
    const v = await checkModel(model, read, binary);
    if (v.ok) console.log(v.line);
    else {
      failed++;
      fail(v.detail ? `${v.line}\n${v.detail}` : v.line);
    }
  }
  if (failed > 0) {
    fail(`Flow: ${failed} of ${flow.models.length} model(s) failed.`);
    process.exit(1);
  }
  console.log(`Flow: ${flow.models.length} model(s) pass.`);
  if (token) {
    resume();
    console.log(`::notice title=${FLOW_NOTE}::${flowDigest(flow.models)}`);
  }
}
