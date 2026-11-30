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
 * With --event, a Flow section that names models also runs them (flow.ts): each spec and its repo
 * modules are read from the API at the head, never a checkout, and checked with the pinned
 * everystate. That needs contents: read. A `None:` Flow runs nothing. A body file is checked for shape only.
 *
 * Exit 0 passes, exit 1 lists every violation with its fix.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { tmpdir } from "node:os";
import { checkPullRequest, formatViolations, type PullRequest } from "./contract";
import { checkModel, installEverystate, readAtCommit, type ReadFile } from "./flow";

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

async function fromEvent(path: string): Promise<{ pr: PullRequest; read: ReadFile }> {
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

let pr: PullRequest;
let read: ReadFile | undefined;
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
  console.error(`PR body contract: ${verdict.violations.length} violation(s).\n${formatViolations(verdict.violations)}`);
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
      console.error(v.detail ? `${v.line}\n${v.detail}` : v.line);
    }
  }
  if (failed > 0) {
    console.error(`Flow: ${failed} of ${flow.models.length} model(s) failed.`);
    process.exit(1);
  }
  console.log(`Flow: ${flow.models.length} model(s) pass.`);
}
