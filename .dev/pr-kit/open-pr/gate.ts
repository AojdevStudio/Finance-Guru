#!/usr/bin/env bun
/**
 * PreToolUse (Bash) hook: every PR create, edit, and merge goes through the PR kit.
 *
 * - create and edit: the body must pass the contract in contract.ts.
 * - merge: the PR body must pass, and the review bot must have passed the exact head
 *   (land-pr/merge.ts). A repo with the pass signal off on purpose needs a clean merge state,
 *   every check on the head green, and a blast radius of medium or lower instead. When the
 *   head commit lists Flow models, a green pr-kit run on that head must have run them.
 *
 * - graphql: a PR create, update, or merge through `gh api graphql` is refused, and so
 *   is any GraphQL call whose query this gate cannot read.
 *
 * Two installs run this same file. A repo carries it at .claude/skills/open-pr/gate.ts,
 * wired in the repo's .claude/settings.json, so cloud sessions get it. The MacBook also
 * wires the kit's source copy globally. The global copy never
 * stands down: in a repo with its own copy both run, and both check the same contract,
 * so a repo cannot swap in a weaker gate.
 *
 * Exit 0 allows, exit 2 denies with the reason on stderr. A PR write that cannot be
 * checked is denied, never passed. Claude Code lets the tool call run when a hook times
 * out, fails to start, or exits with another code, so kit.ts wires the hook with
 * `onFailure: "block"`. PR_KIT_OFF=1 is the owner's switch, never an agent's.
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { checkPullRequest, FLOW_LIST, FLOW_STEP, formatViolations, titleViolation, type PullRequest } from "./contract";
import { atSource, findPrCommands, graphqlRisk, type BodySource, type FieldValue, type HeadMatch, type PrCommand } from "./command";
import { agentRisk, botExempt, CODERABBIT_CHECK, decideMerge, PASS_SIGNAL, PR_CHECK, pullfrogOff, reviewBotOf, type CheckRun, type Evidence, type Review, type Status, type Thread } from "../land-pr/merge";

interface HookInput {
  tool: string;
  command: string;
  cwd: string;
}

function parseInput(raw: string): HookInput {
  const x: unknown = raw.trim() ? JSON.parse(raw) : {};
  const obj = isObj(x) ? x : {};
  const toolInput = isObj(obj.tool_input) ? obj.tool_input : {};
  return {
    tool: isStr(obj.tool_name) ? obj.tool_name : "",
    command: isStr(toolInput.command) ? toolInput.command : "",
    cwd: isStr(obj.cwd) ? obj.cwd : process.cwd(),
  };
}

class Refusal extends Error {}

/** The hook gives the gate 120 s. Every call shares this deadline, so a slow GitHub refuses here before the hook times out. */
const DEADLINE = Date.now() + 100_000;

/** Runs a command for at most `limit` ms: 8 s for one read, longer for a read of every page. */
function run(argv: string[], cwd: string, limit = 8_000): string {
  const timeout = Math.min(limit, DEADLINE - Date.now());
  if (timeout <= 0) throw new Refusal(`the gate ran out of time before \`${argv.join(" ")}\`, so it cannot check this command. Retry it.`);
  const r = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe", timeout });
  if (r.exitedDueToTimeout) throw new Refusal(`\`${argv.join(" ")}\` did not finish in ${Math.round(timeout / 1000)} s, so the gate cannot check this command. Retry it.`);
  if (r.exitCode !== 0) throw new Refusal(`\`${argv.join(" ")}\` failed: ${(r.stderr.toString() || r.stdout.toString()).trim()}`);
  return r.stdout.toString().trim();
}

/** A `--paginate` read makes one request per page inside its one gh process, so it gets more time than a single read. */
const PAGINATED = 45_000;

const ghJson = (path: string, cwd: string): unknown => JSON.parse(run(["gh", "api", path], cwd));

type Json = Record<string, unknown>;
const isObj = (x: unknown): x is Json => typeof x === "object" && x !== null && !Array.isArray(x);

function field<T>(obj: unknown, key: string, guard: (v: unknown) => v is T, what: string): T {
  const v = isObj(obj) ? obj[key] : undefined;
  if (!guard(v)) throw new Refusal(`GitHub returned ${what} without a valid "${key}".`);
  return v;
}
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isObjOrNull = (v: unknown): v is Json | null => v === null || isObj(v);
const isArr = (v: unknown): v is unknown[] => Array.isArray(v);
const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

/** A directory as bash's cd enters it: `..` is taken by spelling, as cd does by default. */
function expand(path: string, cwd: string): string {
  return resolve(cwd, path.replace(/^~(?=\/|$)/, homedir()));
}

/** A file as the OS opens it: joined, never collapsed, so `..` after a symlink leaves the symlink's target. */
function open(path: string, cwd: string): string {
  const full = path.replace(/^~(?=\/|$)/, homedir());
  return full.startsWith("/") ? full : `${cwd}/${full}`;
}

const ALONE =
  "the PR command does not run on its own. Run it as the only command in this call, after at most a literal cd, a set -euxo pipefail, and one cat > <file> <<'EOF' that writes its body file and that && joins to it, and gh reads no other file. Before gh, assign no HOME, GH_REPO, GH_HOST, GH_CONFIG_DIR, XDG_CONFIG_HOME, or CDPATH. You may pipe its output into a read-only filter such as tail or jq.";
const LOST = "the command changes directory in a way this gate cannot follow (pushd, popd, source, eval, a cd after a prefix word or inside braces, or a cd that CDPATH can redirect), so a relative path can name another file. Use an absolute path, or cd to a literal path that starts with / or ./.";
const DRIFT = {
  repo: "gh takes this merge's repo or PR from the current directory, and a word before gh or a directory change this gate cannot follow can make that differ from what this gate checks. Name the PR with its number and -R owner/name, or its github.com URL.",
  "repo-flag": "gh reads this -R value as no repository, or this gate cannot be sure it reads it as gh does, so it cannot tell which repo the merge reaches. Write -R owner/name, HOST/owner/name, or a repository URL such as https://github.com/owner/name.",
  host: "the command can change the host or config gh uses (GH_HOST, GH_CONFIG_DIR, XDG_CONFIG_HOME, HOME, or a variable it computes), so gh can merge somewhere this gate does not check. Leave them unset in a merge command, or name the PR by its github.com URL.",
};
const NO_BODY = "the command sets no body. Write the body with the open-pr skill and pass it with --body-file.";
const EXPANDED = "the command holds `$`, a backquote, `~`, or an escape that a shell expands after this gate reads it, so the gate cannot see what gh gets. Write the text as gh should get it: quote a heredoc delimiter (<<'EOF'), and put an ssh or bash -c command in single quotes.";
const OPAQUE: Record<"control" | "field" | "program" | "shell" | "query" | "endpoint" | "unread", string> = {
  unread:
    "this gate reads the command differently from bash: its reading ends with a quote, `$(`, `${`, `$((`, backquote, or heredoc still open, or with a `)` that closes nothing. bash runs such text another way, so a gh command can run unchecked. Close every quote, expansion, and heredoc, and run the PR command on its own.",
  endpoint: "the shell finishes this pulls or issue endpoint at run time, with a `$...` or `$(...)` in its host, its owner and name, after `pulls` or the PR number, or in the final endpoint segment, so gh can reach any PR write, with a query string this gate cannot read. Write the endpoint as text, for example `repos/o/r/pulls` or `repos/o/r/pulls/38`.",
  query: "this REST create sends a query string, from a `?` in the path or field flags beside --input, and GitHub may read PR fields there that this gate cannot check. Put every field in the --input JSON or in -f/-F flags, not both, and keep `?` out of the path.",
  field: "a -f or -F field name comes from the shell, so this gate cannot tell which PR fields the request sets. Write each field name as text.",
  control: "the shell computes the method or a flag of this PR write, or can split an unquoted `$...` into more flags, so this gate cannot tell whether it writes a PR or what it sends. Write the method and every flag as text, and double-quote each `$...`.",
  program: "a shell reads its program from an unquoted heredoc, a here-string, a -c script, an ssh command, or echo or printf output that the outer shell expands first, a descriptor copy such as <&3, or a file through < or <>, which can be a path to a heredoc, a pipe, or a descriptor, so this gate cannot see the PR write it runs. A shell with no script file and no -c script also runs whatever a caller or another command feeds it, such as curl output, so it is refused unless it reads a heredoc, here-string, or echo the gate reads. Quote the heredoc delimiter (<<'EOF') and give it to the shell directly, save a script and run `bash file.sh`, or run the PR command on its own.",
  shell: "this gate cannot read the options of the shell this command runs: fish, csh, tcsh, mksh, yash, or posh given an option or stdin, a shell given an option word the shell computes, such as \"$opts\", or a command name the shell computes, which can be a shell. A computed word after -n can be +n, which turns -n off. So it cannot see the PR write that shell runs. Run the PR command in bash with every option written as text, or on its own. For a syntax check of a computed path, put a literal -- first: `bash -n -- \"$f\"`.",
};

/**
 * Whether cat writing `path` leaves gh a plain file: one already there, or a new name cat creates. Under /dev and /proc a
 * name such as /dev/fd/3 can exist for the shell's process alone, so a missing one there is not a new file.
 */
function plainFile(path: string): boolean {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat === undefined ? !/^\/(?:dev|proc)(?:\/|$)/.test(realpathSync(dirname(path))) : stat.isFile();
  } catch {
    return false;
  }
}

function readBody(source: BodySource, cmd: PrCommand, cwd: string): string {
  if (source.kind === "inline" && source.expands) throw new Refusal(EXPANDED);
  if (source.kind === "inline" && source.written !== undefined) {
    if (cmd.host) throw new Refusal(`the body heredoc writes a file on ${cmd.host}, so this gate cannot tell whether it is a plain file. Pass the body inline with a heredoc.`);
    if (!plainFile(source.written)) throw new Refusal(`${source.written} is not a plain file, so this gate cannot know what cat writes into it. Write the body to a new plain file.`);
  }
  if (source.kind === "inline") return source.text;
  if (source.kind === "missing") throw new Refusal(NO_BODY);
  if (cmd.host) throw new Refusal(`the body file ${source.path} is on ${cmd.host}, so this gate cannot read it. Pass the body inline with a heredoc.`);
  if (cmd.lost && !/^[/~]/.test(source.path)) throw new Refusal(LOST);
  const file = open(source.path, cwd);
  if (!existsSync(file)) throw new Refusal(`the body file ${file} does not exist yet. Write it in an earlier command.`);
  const text = readFileSync(file, "utf8");
  return source.chomp ? text.replace(/\n+$/, "") : text;
}

/** The PR fields a create or edit sets. An absent field is undefined, and on an edit it keeps the PR's value. */
interface PrFields {
  title?: string;
  draft?: boolean;
  body?: string;
  /** A REST create that sets `issue` turns that issue into the PR, with the issue's title and body. */
  convertsIssue?: boolean;
}

/** The fields an `--input` JSON request sets. */
function readRequest(cmd: Extract<PrCommand, { kind: "input" }>, cwd: string): PrFields {
  if (cmd.request.kind === "missing") throw new Refusal("this gate cannot read the --input request. Pass it in a heredoc or a file.");
  const text = readBody(cmd.request, cmd, cwd);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Refusal("the --input request is not valid JSON, so this gate cannot read the PR fields it sets.");
  }
  if (!isObj(json)) throw new Refusal("the --input request is not a JSON object, so this gate cannot read the PR fields it sets.");
  const keys = topLevelKeys(text);
  const twice = ["title", "draft", "body"].find((k) => keys.indexOf(k) !== keys.lastIndexOf(k));
  if (twice) throw new Refusal(`the --input request sets "${twice}" twice, so this gate and GitHub could each keep a different one.`);
  return typedFields(json);
}

/** The JSON gh sends for one `-f` or `-F` field. */
function fieldJson({ source, typed, at }: FieldValue, cmd: PrCommand, cwd: string): unknown {
  const text = readBody(source, cmd, cwd);
  // gh reads `@path` in the text a file gave, and sends that file's text as a string.
  if (at && text.startsWith("@")) return readBody(atSource(text.slice(1), at), cmd, cwd);
  return typed ? ghTyped(text) : text;
}

/** The JSON the `-f`/`-F` flags of a REST write send, read into the same fields as an `--input` request. */
function readFields(cmd: Extract<PrCommand, { kind: "fields" }>, cwd: string): PrFields {
  const json: Json = {};
  for (const [key, value] of Object.entries(cmd.fields)) json[key] = fieldJson(value, cmd, cwd);
  return { ...typedFields(json), convertsIssue: cmd.convertsIssue === true };
}

/** The JSON gh 2.101 sends for a `-F` value: an integer, true, false, or null, and any other text as a string. */
function ghTyped(text: string): unknown {
  if (/^[+-]?\d+$/.test(text)) return Number(text);
  if (text === "true" || text === "false") return text === "true";
  return text === "null" ? null : text;
}

/** The PR fields a REST request sets. A null body is an empty one. Any other wrong type is refused. */
function typedFields(json: Json): PrFields {
  const body = optional(json, "body", isStrOrNull);
  return { title: optional(json, "title", isStr), draft: optional(json, "draft", isBool), body: body === null ? "" : body, convertsIssue: Object.hasOwn(json, "issue") };
}

/** The keys of a valid JSON object's outermost level, in order, repeats kept. JSON.parse keeps only the last. */
function topLevelKeys(text: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const key: unknown = depth === 1 && /^\s*:/.test(text.slice(end + 1)) ? JSON.parse(text.slice(i, end + 1)) : null;
      if (isStr(key)) keys.push(key);
      i = end;
    } else if (text[i] === "{" || text[i] === "[") depth++;
    else if (text[i] === "}" || text[i] === "]") depth--;
  }
  return keys;
}

function optional<T>(obj: Json, key: string, guard: (v: unknown) => v is T): T | undefined {
  if (!Object.hasOwn(obj, key)) return undefined;
  if (!guard(obj[key])) throw new Refusal(`the request sets "${key}" to ${JSON.stringify(obj[key])}, which GitHub does not take as a PR ${key}.`);
  return obj[key];
}

/** Refuses a PR that breaks the contract, and returns its blast radius. */
function contract(pr: PullRequest): string {
  const verdict = checkPullRequest(pr);
  if (!verdict.ok) throw new Refusal(`the PR body breaks the contract:\n${formatViolations(verdict.violations)}`);
  return verdict.blastRadius;
}

function checkFields(write: "create" | "edit", fields: PrFields, fill?: Extract<PrCommand, { kind: "create" }>["fill"]): void {
  if (write === "create") {
    if (fields.convertsIssue) throw new Refusal("the request converts issue into a PR, and GitHub then takes the title and body from the issue, so this gate cannot check them. Drop `issue`, and pass the title and body the open-pr skill writes.");
    if (fields.body === undefined) throw new Refusal(NO_BODY);
    if (fill && fields.title === undefined) throw new Refusal(`--${fill} has gh build the title from commits, so this gate cannot check it. Write the title with the open-pr skill and pass --title "<title>".`);
    contract({ title: fields.title, draft: fields.draft, body: fields.body });
    return;
  }
  if (fields.body !== undefined) {
    contract({ title: fields.title, body: fields.body });
    return;
  }
  const title = fields.title === undefined ? null : titleViolation(fields.title);
  if (title) throw new Refusal(`the PR title breaks the contract:\n${formatViolations([title])}`);
}

interface RestPull {
  number: number;
  title: string;
  body: string | null;
  draft: boolean;
  headSha: string;
  baseRepo: string;
  /** The branch the PR merges into. */
  baseRef: string;
  /** A fork or Dependabot PR, which the pr-kit job skips, as its `if:` says. A deleted fork has no head repo. */
  skippedByCi: boolean;
}

function parsePull(x: unknown): RestPull {
  const head = field(x, "head", isObj, "a PR");
  const base = field(x, "base", isObj, "a PR");
  const baseRepo = field(field(base, "repo", isObj, "a PR base"), "full_name", isStr, "a PR base repo");
  const headRepo = optional(head, "repo", isObjOrNull);
  const author = isObj(x) ? optional(x, "user", isObjOrNull) : undefined;
  return {
    number: field(x, "number", isNum, "a PR"),
    title: field(x, "title", isStr, "a PR"),
    body: field(x, "body", isStrOrNull, "a PR"),
    draft: field(x, "draft", isBool, "a PR"),
    headSha: field(head, "sha", isStr, "a PR head"),
    baseRepo,
    baseRef: field(base, "ref", isStr, "a PR base"),
    skippedByCi: headRepo === null || (headRepo !== undefined && optional(headRepo, "full_name", isStr) !== baseRepo) || (author != null && optional(author, "login", isStr) === "dependabot[bot]"),
  };
}

function parseRun(x: unknown): CheckRun {
  if (!isObj(x)) throw new Refusal("GitHub returned a check-run that is not an object, so this gate cannot read the review bot's verdict.");
  const output = optional(x, "output", isObjOrNull) ?? null;
  return {
    name: field(x, "name", isStr, "a check-run"),
    status: field(x, "status", isStr, "a check-run"),
    conclusion: field(x, "conclusion", isStrOrNull, "a check-run"),
    app: field(field(x, "app", isObj, "a check-run"), "slug", isStr, "a check-run app"),
    summary: output === null ? null : (optional(output, "summary", isStrOrNull) ?? null),
  };
}

const PR_URL = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/;

/** The PR a merge names. `check` runs `refuseUnnamed` first, so an ssh merge always names its repo and PR. */
function resolvePull(cmd: Extract<PrCommand, { kind: "merge" }>, cwd: string): { repo: string; pull: RestPull } {
  const url = cmd.target?.match(PR_URL);
  // gh reads an empty --repo as no override.
  const repo = url?.[1] || cmd.repo || run(["gh", "api", "repos/{owner}/{repo}", "--jq", ".full_name"], cwd);
  const number = url?.[2] ?? (cmd.target && /^#?\d+$/.test(cmd.target) ? cmd.target.replace("#", "") : undefined);
  if (number) return { repo, pull: parsePull(ghJson(`repos/${repo}/pulls/${number}`, cwd)) };
  const branch = cmd.target ?? run(["git", "branch", "--show-current"], cwd);
  const owner = repo.split("/")[0];
  const open = ghJson(`repos/${repo}/pulls?state=open&head=${owner}:${encodeURIComponent(branch)}`, cwd);
  if (!isArr(open) || open.length === 0) throw new Refusal(`no open PR in ${repo} has head branch ${branch}.`);
  return { repo, pull: parsePull(open[0]) };
}

function parseReview(x: unknown): Review {
  const user = field(x, "user", isObjOrNull, "a review");
  return {
    login: user === null ? null : field(user, "login", isStr, "a review author"),
    body: field(x, "body", isStr, "a review"),
    commitId: field(x, "commit_id", isStrOrNull, "a review"),
  };
}

/** A review thread from GraphQL, whose app logins lack the REST `[bot]` suffix. */
function parseThread(x: unknown): Thread {
  const [first] = field(field(x, "comments", isObj, "a review thread"), "nodes", isArr, "a review thread's comments");
  const author = first === undefined ? null : field(first, "author", isObjOrNull, "a thread comment");
  const login = author === null ? null : field(author, "login", isStr, "a thread author");
  const bot = author !== null && field(author, "__typename", isStr, "a thread author") === "Bot";
  return { author: login === null ? null : bot ? `${login}[bot]` : login, resolved: field(x, "isResolved", isBool, "a review thread") };
}

const THREADS = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100, after: $endCursor) {
    pageInfo { hasNextPage endCursor }
    nodes { isResolved comments(first: 1) { nodes { author { __typename login } } } }
  } } }
}`;

/** Every review thread on the PR, across all pages. */
function allThreads(repo: string, number: number, cwd: string): Thread[] {
  const [owner, name] = repo.split("/");
  const pages: unknown = JSON.parse(run(["gh", "api", "graphql", "--paginate", "--slurp", "-f", `query=${THREADS}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${number}`], cwd, PAGINATED));
  if (!isArr(pages)) throw new Refusal("the review threads GitHub returned are not a list of pages, so this gate cannot read CodeRabbit's open findings.");
  return pages.flatMap((page) => {
    const pull = field(field(field(page, "data", isObj, "a thread page"), "repository", isObj, "a thread page"), "pullRequest", isObj, "a thread page");
    return field(field(pull, "reviewThreads", isObj, "a thread page"), "nodes", isArr, "a thread page").map(parseThread);
  });
}

/** Every path a PR file entry touches: its name, and the name it was renamed from. */
function parsePaths(x: unknown): string[] {
  if (!isObj(x)) throw new Refusal("GitHub returned a PR file entry that is not an object, so this gate cannot read what the PR changes.");
  const from = optional(x, "previous_filename", isStr);
  return [field(x, "filename", isStr, "a PR file"), ...(from === undefined ? [] : [from])];
}

/** Every item of a paginated REST list, read with `--paginate --slurp`. */
function allPages(path: string, what: string, cwd: string): unknown[] {
  const pages: unknown = JSON.parse(run(["gh", "api", `${path}?per_page=100`, "--paginate", "--slurp"], cwd, PAGINATED));
  if (!isArr(pages) || !pages.every(isArr)) throw new Refusal(`the ${what} GitHub returned is not a list of pages, so this gate cannot read CodeRabbit's verdict.`);
  return pages.flat();
}

/** What the repo's review bot left on the head, read from GitHub. */
function evidenceFor(repo: string, pull: RestPull, rating: string, cwd: string): Evidence {
  if (pullfrogOff(pull.baseRepo)) return checksFor(repo, pull, rating, cwd);
  if (reviewBotOf(pull.baseRepo) === "coderabbit") {
    const files = allPages(`repos/${repo}/pulls/${pull.number}/files`, "file list", cwd);
    const changed = field(ghJson(`repos/${repo}/pulls/${pull.number}`, cwd), "changed_files", isNum, "a PR");
    if (files.length !== changed) {
      throw new Refusal(`GitHub listed ${files.length} of the PR's ${changed} changed files (its file list stops at 3000), so this gate cannot prove the PR leaves CodeRabbit's config alone.`);
    }
    return {
      bot: "coderabbit",
      runs: latestRuns(repo, pull.headSha, CODERABBIT_CHECK, cwd),
      comments: allPages(`repos/${repo}/issues/${pull.number}/comments`, "comment list", cwd).map((c) => field(c, "body", isStr, "a PR comment")),
      reviews: allPages(`repos/${repo}/pulls/${pull.number}/reviews`, "review list", cwd).map(parseReview),
      threads: allThreads(repo, pull.number, cwd),
      paths: files.flatMap(parsePaths),
    };
  }
  return { bot: "pullfrog", runs: latestRuns(repo, pull.headSha, PASS_SIGNAL, cwd) };
}

/** Every latest check-run and commit status on the head, and the merge state, for a repo with the pass signal off. */
function checksFor(repo: string, pull: RestPull, firstRating: string, cwd: string): Evidence {
  const fresh = ghJson(`repos/${repo}/pulls/${pull.number}`, cwd);
  const now = parsePull(fresh);
  if (now.headSha !== pull.headSha) throw new Refusal(`the PR head moved from ${pull.headSha} to ${now.headSha} while the gate read it. Check the new head and pin it.`);
  // The body can change between the two reads, so a rating above medium in either one counts.
  const ratings = [firstRating, contract({ title: now.title, body: now.body ?? "", draft: now.draft })];
  const rating = ratings.find((r) => !agentRisk(r)) ?? ratings[1];
  const runs = ghJson(`repos/${repo}/commits/${pull.headSha}/check-runs?filter=latest&per_page=100`, cwd);
  const runList = field(runs, "check_runs", isArr, "a check-run list").map(parseRun);
  const combined = ghJson(`repos/${repo}/commits/${pull.headSha}/status?per_page=100`, cwd);
  const statuses = field(combined, "statuses", isArr, "a combined status").map((s): Status => ({ context: field(s, "context", isStr, "a commit status"), state: field(s, "state", isStr, "a commit status"), description: field(s, "description", isStrOrNull, "a commit status") }));
  for (const [what, total, read] of [["check-runs", field(runs, "total_count", isNum, "a check-run list"), runList.length], ["commit statuses", field(combined, "total_count", isNum, "a combined status"), statuses.length]] as const) {
    if (total !== read) throw new Refusal(`GitHub listed ${read} of the head's ${total} ${what}, so this gate cannot prove every check is green.`);
  }
  return { bot: "none", mergeState: field(fresh, "mergeable_state", isStr, "a PR"), runs: runList, statuses, blastRadius: rating };
}

/** The workflow whose pull_request_target run checks the body and runs the listed Flow models. */
const PR_KIT_WORKFLOW = ".github/workflows/pr-kit.yml";

/**
 * Whether a commit carries the model list. GitHub answers 404 both for a missing file and for a commit it
 * cannot read, so a 404 counts as no list only once the commit itself reads.
 */
function listsModels(repo: string, sha: string, cwd: string): boolean {
  try {
    ghJson(`repos/${repo}/contents/${FLOW_LIST}?ref=${sha}`, cwd);
    return true;
  } catch (e) {
    if (!(e instanceof Refusal && e.message.includes("(HTTP 404)"))) throw e;
  }
  ghJson(`repos/${repo}/git/commits/${sha}`, cwd);
  return false;
}

/**
 * Refuses a head behind its base branch when either side lists models. CI ran the models on the head alone,
 * so a merge that also brings in newer base commits makes files, or a list, that no run checked.
 */
function checkUpToDate(repo: string, pull: RestPull, headLists: boolean, cwd: string): void {
  const compare = ghJson(`repos/${repo}/compare/${encodeURIComponent(pull.baseRef)}...${pull.headSha}?per_page=1`, cwd);
  const behind = field(compare, "behind_by", isNum, "a comparison");
  if (behind === 0) return;
  const baseTip = field(field(compare, "base_commit", isObj, "a comparison"), "sha", isStr, "a comparison base");
  if (!headLists && !listsModels(repo, baseTip, cwd)) return;
  throw new Refusal(`${repo}#${pull.number} is ${behind} commit(s) behind ${pull.baseRef}, and ${FLOW_LIST} exists, so no pr-kit run checked the models on the files this merge makes. Rebase onto ${pull.baseRef}, wait for its pr-kit run, then merge.`);
}

/**
 * Refuses a merge whose head commit lists models unless a green pr-kit run on that head ran them. The list
 * is part of the commit the merge pins, so no edit can change it after this check. A check-run's publisher
 * sets its details URL, so the run counts only when GitHub lists it as a job of a pr-kit.yml run on
 * pull_request_target for this head. That job must have the FLOW_STEP step, which only v118 and later
 * templates name, so its checker ran the committed list, not models a body named.
 */
function checkFlowRun(repo: string, pull: RestPull, cwd: string): void {
  const runs = field(ghJson(`repos/${repo}/commits/${pull.headSha}/check-runs?check_name=${encodeURIComponent(PR_CHECK)}&per_page=100`, cwd), "check_runs", isArr, "a check-run list");
  const proves = (x: unknown): boolean => {
    if (field(x, "status", isStr, "a check-run") !== "completed" || field(x, "conclusion", isStrOrNull, "a check-run") !== "success") return false;
    const id = field(x, "id", isNum, "a check-run");
    const runId = field(x, "details_url", isStrOrNull, "a check-run")?.match(/\/actions\/runs\/(\d+)\/job\//)?.[1];
    if (runId === undefined) return false;
    const workflow = ghJson(`repos/${repo}/actions/runs/${runId}`, cwd);
    if (field(workflow, "path", isStr, "a workflow run") !== PR_KIT_WORKFLOW || field(workflow, "event", isStr, "a workflow run") !== "pull_request_target" || field(workflow, "head_sha", isStr, "a workflow run") !== pull.headSha) return false;
    const jobs = field(ghJson(`repos/${repo}/actions/runs/${runId}/jobs?filter=all&per_page=100`, cwd), "jobs", isArr, "a job list");
    const job = jobs.find((j) => field(j, "id", isNum, "a job") === id);
    if (job === undefined || field(job, "conclusion", isStrOrNull, "a job") !== "success") return false;
    return field(job, "steps", isArr, "a job").some((s) => field(s, "name", isStr, "a job step") === FLOW_STEP && field(s, "conclusion", isStrOrNull, "a job step") === "success");
  };
  if (!runs.some(proves)) {
    if (pull.skippedByCi) {
      throw new Refusal(`the head lists models in ${FLOW_LIST}, but the pr-kit job skips fork and Dependabot PRs, so CI never runs them. The owner checks the models and merges this one in GitHub.`);
    }
    throw new Refusal(`the head lists models in ${FLOW_LIST}, but no green ${PR_CHECK} run of ${PR_KIT_WORKFLOW} with the step "${FLOW_STEP}" ran them on ${pull.headSha}. Wait for that run to pass, then merge.`);
  }
}

function latestRuns(repo: string, sha: string, name: string, cwd: string): CheckRun[] {
  const page = ghJson(`repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(name)}&filter=latest`, cwd);
  return field(page, "check_runs", isArr, "a check-run list").map(parseRun);
}

const UNREADABLE = "this gate cannot read the GraphQL query, so it cannot prove the call neither writes nor merges a PR. Pass the query as a literal with values as GraphQL variables (`-F name=value`), or use `gh pr` or the REST pulls endpoint.";

/** The GraphQL text of a `graphql` command, read as gh sends the query field or `--input` file, or null when this gate cannot read it. */
function graphqlText(cmd: Extract<PrCommand, { kind: "graphql" }>, cwd: string): string | null {
  let raw: unknown;
  try {
    raw = fieldJson(cmd.query, cmd, cwd);
  } catch (err) {
    if (err instanceof Refusal) return null;
    throw err;
  }
  if (!isStr(raw)) return null;
  if (!cmd.json) return raw;
  try {
    const json: unknown = JSON.parse(raw);
    return isObj(json) && isStr(json.query) ? json.query : null;
  } catch {
    return null;
  }
}

function checkGraphql(cmd: Extract<PrCommand, { kind: "graphql" }>, cwd: string): void {
  const text = graphqlText(cmd, cwd);
  // A JSON request can carry its own operationName, and an unquoted heredoc expands `$`.
  const risk = text === null ? "opaque" : graphqlRisk(text, cmd.operationName || cmd.json);
  if (risk === "merge") throw new Refusal("a GraphQL merge skips the policy check. Merge with `gh pr merge <n>` or the REST merge endpoint.");
  if (risk === "write") throw new Refusal("a GraphQL PR create, update, revert, or draft conversion skips the body contract and the draft rule. Use `gh pr create` or `gh pr edit`, or the REST pulls endpoint (`gh api repos/{owner}/{repo}/pulls`).");
  if (risk === "opaque") throw new Refusal(UNREADABLE);
}

/** The host the gate's own gh calls reach when they name none. */
const DEFAULT_HOST = (process.env.GH_HOST || "github.com").toLowerCase();

/** The head commit a merge requires, as gh or GitHub reads it, or undefined when a REST request names none. */
function namedHead({ value, json }: HeadMatch, cmd: PrCommand, cwd: string): string | undefined {
  const raw = fieldJson(value, cmd, cwd);
  if (!json) return String(raw);
  let request: unknown;
  try {
    request = JSON.parse(String(raw));
  } catch {
    throw new Refusal("the merge's --input request is not valid JSON, so this gate cannot read the head it names.");
  }
  return isObj(request) ? optional(request, "sha", isStr) : undefined;
}

/** Refuses a merge whose repo and PR the gate cannot name before it reads GitHub: another host, or an ssh merge that leaves them to the remote checkout. */
function refuseUnnamed(cmd: Extract<PrCommand, { kind: "merge" }>): void {
  const host = cmd.hosts.find((h) => h.toLowerCase().replace(/^api\.(?=github\.com$)/, "") !== DEFAULT_HOST);
  if (host !== undefined) {
    throw new Refusal(`the merge names the GitHub host ${host}, but this gate reads PRs and review verdicts on ${DEFAULT_HOST} only, so it cannot check this merge. Name no host, or merge on ${DEFAULT_HOST}.`);
  }
  if (cmd.host && !PR_URL.test(cmd.target ?? "") && !cmd.repo) throw new Refusal(`a merge over ssh on ${cmd.host} must name the repo with --repo owner/name, so the gate can check it.`);
  if (cmd.host && !cmd.target) throw new Refusal(`a merge over ssh on ${cmd.host} must name the PR number.`);
}

function checkMerge(cmd: Extract<PrCommand, { kind: "merge" }>, cwd: string): void {
  const { repo, pull } = resolvePull(cmd, cwd);
  const rating = contract({ title: pull.title, body: pull.body ?? "", draft: pull.draft });
  const sha = pull.headSha;
  const named = cmd.match && namedHead(cmd.match, cmd, cwd);
  if (named !== undefined && named.toLowerCase() !== sha.toLowerCase()) {
    throw new Refusal(`the merge names head ${named}, but the gate checked ${sha}, so it cannot vouch for the head gh would merge. Name the head the gate checked.`);
  }
  // Every merge pins its head, an exempt one too: without a review bot, the local review is the only check of that head.
  if (named === undefined) {
    throw new Refusal(`pin the approved head ${sha} with --match-head-commit for gh pr merge, or the sha field for the REST merge endpoint. Otherwise a concurrent push can change the head that merges.`);
  }
  const headLists = listsModels(repo, sha, cwd);
  if (headLists) checkFlowRun(repo, pull, cwd);
  checkUpToDate(repo, pull, headLists, cwd);
  if (!(botExempt(pull.baseRepo) && cmd.pinned)) {
    const verdict = decideMerge({ repo: pull.baseRepo, pinned: cmd.pinned, sha, evidence: evidenceFor(repo, pull, rating, cwd) });
    if (!verdict.ok) throw new Refusal(`${repo}#${pull.number} cannot merge: ${verdict.reason} Follow the land-pr skill.`);
  }
  // A body edit keeps the head, so read the PR once more. The body must still pass.
  const now = parsePull(ghJson(`repos/${repo}/pulls/${pull.number}`, cwd));
  contract({ title: now.title, body: now.body ?? "", draft: now.draft });
}

function classifyIssue(cmd: Extract<PrCommand, { kind: "issue-edit" }>, cwd: string): "issue" | "pull-request" {
  if (cmd.host || cmd.drift || cmd.lost) throw new Refusal("the Issues edit has an unknown host or repository context. Run it locally with a stable directory and GitHub configuration.");
  if (cmd.hosts.some((h) => h.toLowerCase().replace(/^api\.(?=github\.com$)/, "") !== DEFAULT_HOST)) {
    throw new Refusal(`the Issues edit names another GitHub host. This gate reads ${DEFAULT_HOST} only.`);
  }
  const parts = cmd.repo.split("/");
  if (!parts.every((part, i) => /^[a-z0-9_.-]+$/i.test(part) || part === (i === 0 ? "{owner}" : "{repo}")) ||
    !Number.isSafeInteger(Number(cmd.target)) || Number(cmd.target) < 1) {
    throw new Refusal("the Issues edit does not name a literal repository and issue number, or stable owner/repo placeholders.");
  }
  const response = ghJson(`repos/${cmd.repo}/issues/${cmd.target}`, cwd);
  const number = field(response, "number", isNum, "an issue");
  const url = new URL(field(response, "url", isStr, "an issue"));
  const identity = url.pathname.match(/^\/(?:api\/v3\/)?repos\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/issues\/(\d+)$/i);
  const host = DEFAULT_HOST === "github.com" ? "api.github.com" : DEFAULT_HOST;
  if (!Number.isSafeInteger(number) || number !== Number(cmd.target) || !identity || Number(identity[3]) !== number ||
    url.protocol !== "https:" || url.host.toLowerCase() !== host || url.username || url.password || url.search || url.hash ||
    parts.some((part, i) => !part.startsWith("{") && part.toLowerCase() !== identity[i + 1].toLowerCase())) {
    throw new Refusal("GitHub returned an issue whose identity does not match the Issues edit target.");
  }
  if (!isObj(response) || !Object.hasOwn(response, "pull_request")) return "issue";
  field(response, "pull_request", isObj, "an issue");
  return "pull-request";
}

function check(cmd: PrCommand, hookCwd: string): void {
  if (cmd.kind === "merge" && cmd.blockedMode === "admin") throw new Refusal("gh pr merge --admin bypasses branch protection and is not allowed by the PR kit.");
  if (cmd.kind === "merge" && cmd.blockedMode === "auto") throw new Refusal("gh pr merge --auto enables a later merge outside the approval gate and is not allowed by the PR kit.");
  if (cmd.kind === "merge" && cmd.drift) throw new Refusal(DRIFT[cmd.drift]);
  if (cmd.crowded) throw new Refusal(ALONE);
  const cwd = cmd.host || cmd.lost ? hookCwd : expand(cmd.dir ?? ".", hookCwd);
  if (cmd.kind === "issue-edit") {
    if (classifyIssue(cmd, cwd) === "issue") return;
    return check({ ...cmd, ...cmd.edit }, hookCwd);
  }
  if (cmd.kind === "merge") {
    refuseUnnamed(cmd);
    // gh returns right after it turns auto-merge off, before any merge step, so the merge checks have nothing to check
    // (cli/cli pkg/cmd/pr/merge/merge.go, mergeRun, 2.0.0 to 2.103.3). gh refuses --auto or --admin beside --disable-auto,
    // and the gate refused both above.
    if (!cmd.disablesAuto) checkMerge(cmd, cwd);
    return;
  }
  if (cmd.kind === "graphql") return checkGraphql(cmd, cwd);
  if (cmd.kind === "opaque") throw new Refusal(OPAQUE[cmd.part]);
  if (cmd.kind === "refused") {
    throw new Refusal({
      revert: "gh pr revert opens a PR with a body gh writes, which skips the body contract. Revert on a branch and open the PR with `gh pr create`.",
      draft: "gh pr ready --undo turns the PR back into a draft, and the PR kit forbids drafts because drafts get no review-bot coverage.",
      "async-merge": "the merge-async endpoint can queue or bypass merge rules and is not allowed by the PR kit. Use gh pr merge with --match-head-commit instead.",
    }[cmd.reason]);
  }
  if (cmd.kind === "unresolved") throw new Refusal(`the PR or issue number \`${cmd.target}\` is not a literal number, so this gate cannot tell which PR this writes. Put the number in the path, for example \`repos/${cmd.repo}/pulls/38\`.`);
  const title = cmd.kind === "create" || cmd.kind === "edit" ? cmd.title && readBody(cmd.title, cmd, cwd) : undefined;
  if (cmd.kind === "create") return checkFields("create", { title, draft: cmd.draft, body: readBody(cmd.body, cmd, cwd) }, cmd.fill);
  if (cmd.kind === "input") return checkFields(cmd.write, readRequest(cmd, cwd));
  if (cmd.kind === "fields") return checkFields(cmd.write, readFields(cmd, cwd));
  return checkFields("edit", { title, body: cmd.body === undefined ? undefined : readBody(cmd.body, cmd, cwd) });
}

if (process.env.PR_KIT_OFF === "1") process.exit(0);
let input: HookInput;
let commands: PrCommand[];
try {
  input = parseInput(await new Response(Bun.stdin.stream()).text());
  commands = input.tool === "Bash" ? findPrCommands(input.command, { cwd: input.cwd, home: homedir(), cdpath: Boolean(process.env.CDPATH) }) : [];
} catch (err) {
  // An exit other than 0 or 2 lets the tool call run, so a payload the gate cannot read is refused here.
  process.stderr.write(`PR kit blocked this command: the gate could not read the hook input (${String(err)}).\n`);
  process.exit(2);
}
if (commands.length === 0) process.exit(0);
const cwd = input.cwd;

for (const cmd of commands) {
  try {
    check(cmd, cwd);
  } catch (err) {
    const reason = err instanceof Refusal ? err.message : `the gate could not check this command: ${String(err)}`;
    process.stderr.write(`PR kit blocked \`${cmd.via}\`.\n${reason}\nThe open-pr and land-pr skills write and land a PR that passes.\n`);
    process.exit(2);
  }
}
process.exit(0);
