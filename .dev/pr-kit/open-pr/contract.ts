/**
 * The PR body contract: the shape every pull request must have before it opens or merges.
 * Pure functions only, so the hook, the CLI, and CI all run the same rules.
 *
 * The body is six fixed sections in order, with nothing above the first one:
 *   Problem, Change, Flow, Proof, Review, Merge danger
 * and its last line names the model and harness: `Changes made by <model> via <harness>`.
 *
 * The repo's TLA+ models live in a committed list, FLOW_LIST. CI runs every model in it at the PR head
 * (flow.ts), so the commit that a merge pins also fixes which models ran. The Flow section states intent:
 * the list entries the PR adds or changes, or `None: <reason>`. The contract reads only its shape.
 * CI checks it against the list (flowListViolations).
 */

export const SECTIONS = ["Problem", "Change", "Flow", "Proof", "Review", "Merge danger"] as const;
export type Section = (typeof SECTIONS)[number];

export type Door = "one-way" | "two-way";

/** Repo-relative paths: a TLA+ spec, the config it must pass, and the mutation configs it must fail. */
export type FlowModel = { spec: string; passes: string; fails: string[] };
export type Flow = { kind: "none"; reason: string } | { kind: "models"; models: FlowModel[] };

/** The committed list of every model CI runs, in the same Model, Passes, and Fails lines a Flow section uses. */
export const FLOW_LIST = ".github/flow-models.txt";
/**
 * The pr-kit.yml step that runs check.ts. Only kit v118 and later name it, and only their checker runs the
 * committed list, so the gate trusts a green run only from a job that has it.
 */
export const FLOW_STEP = "Check the PR body and run the listed Flow models";

export interface PullRequest {
  title?: string;
  body: string;
  draft?: boolean;
}

export type Rule =
  | "draft"
  | "title"
  | "preamble"
  | "section"
  | "proof"
  | "review"
  | "door"
  | "blast-radius"
  | "flow"
  | "style"
  | "blurb";

export interface Violation {
  rule: Rule;
  message: string;
}

export type Verdict =
  | { ok: true; door: Door; blastRadius: string; flow: Flow }
  | { ok: false; violations: Violation[] };

const TITLE = /^(?:\p{Extended_Pictographic}️?\s+)?(feat|fix|docs|test|chore|refactor|perf|ci|build|style|revert)(\([A-Za-z0-9][A-Za-z0-9/._-]*\))?!?: \S.*$/u;
const BLURB = /^Changes made by [^<\s].* via [^<\s].*$/;
/**
 * A line `gh pr create|edit --attach` appends: a video as its bare URL, or an image as `![alt](url)`.
 * gh escapes `\`, `[`, and `]` in the alt text, so only those escapes or other characters appear in it.
 */
const ASSET = String.raw`https:\/\/github\.com\/user-attachments\/assets\/[\w-]+`;
const ATTACHMENT = new RegExp(String.raw`^(?:${ASSET}|!\[(?:\\[\\\[\]]|[^\\\[\]])*\]\(${ASSET}\))$`);
const DOOR = /^Door:\s*(one-way|two-way)\b/i;
const BLAST = /^Blast radius:\s*([^\s.,]+)/i;
const DISPOSITION = /^(?:Fix|Decline)\b|^Defer #\d+\b/;
const MAX_WORDS = 25;
const MAX_PROBLEM_SENTENCES = 4;

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Marks each line that belongs to a fenced code block, fence lines included.
 * CommonMark rules: backticks or tildes, three or more, up to three spaces of indent.
 * Only the same character, at least as long as the opener, closes the block.
 * An unclosed block runs to the end of the text.
 */
function fenced(lines: string[]): boolean[] {
  let open: string | null = null;
  return lines.map((line) => {
    const m = line.match(FENCE);
    if (open === null) {
      if (!m || (m[1][0] === "`" && m[2].includes("`"))) return false;
      open = m[1];
      return true;
    }
    if (m && m[1][0] === open[0] && m[1].length >= open.length && !m[2].trim()) open = null;
    return true;
  });
}

/** Removes fenced code blocks, so prose rules never fire on code. */
function stripFences(text: string): string {
  const lines = text.split(/\r?\n/);
  const mask = fenced(lines);
  return lines.filter((_, i) => !mask[i]).join("\n");
}

/** Bold and italic markers would hide `Door:` from the line rules. */
function plain(line: string): string {
  return line.replace(/[*_`]/g, "").trim();
}

interface Parsed {
  preamble: string;
  /** `line` is the heading line as written, so a rebuilt body keeps it whole. */
  sections: Array<{ heading: string; line: string; text: string }>;
}

function parse(body: string): Parsed {
  const out: Parsed = { preamble: "", sections: [] };
  const lines = body.split(/\r?\n/);
  const mask = fenced(lines);
  for (const [i, line] of lines.entries()) {
    // CommonMark lets an ATX heading start after up to three spaces, and GitHub renders it as one.
    const heading = !mask[i] && line.match(/^ {0,3}##\s+(.+?)\s*#*\s*$/);
    if (heading) {
      out.sections.push({ heading: heading[1], line, text: "" });
      continue;
    }
    const last = out.sections.at(-1);
    if (last) last.text += line + "\n";
    else out.preamble += line + "\n";
  }
  return out;
}

/**
 * The author's body without every section named `name`, read the way the contract reads sections:
 * an unfenced `##` heading in any case, through the next one, its subheadings included.
 */
export function withoutSection(body: string, name: Section): string {
  const { preamble, sections } = parse(authorBody(body));
  return preamble + sections.filter((s) => s.heading.toLowerCase() !== name.toLowerCase()).map((s) => `${s.line}\n${s.text}`).join("");
}

function sentences(text: string): string[] {
  return stripFences(text)
    .split("\n")
    .filter((l) => l.trim() && !/^\s*([|>#-]|\d+\.|!\[|<)/.test(l))
    .join(" ")
    .replace(/\b(e\.g|i\.e|etc|vs)\./gi, "$1")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function words(sentence: string): number {
  return sentence.replace(/`[^`]*`/g, "x").split(/\s+/).filter(Boolean).length;
}

/** "No findings." passes only as the whole section. Anything else needs the table. */
function checkReview(text: string): Violation | null {
  if (text.trim() === "No findings.") return null;
  const rows = text.split("\n").filter((l) => l.trim().startsWith("|"));
  const header = rows[0]?.split("|").map((c) => c.trim().toLowerCase());
  const col = header?.indexOf("disposition") ?? -1;
  if (col < 0) {
    return {
      rule: "review",
      message: 'Review needs a table with a "Disposition" column, or "No findings." alone as the whole section after a real self-review.',
    };
  }
  const data = rows.slice(1).filter((r) => !/^\|?[\s:|-]+\|?$/.test(r.trim()));
  if (data.length === 0) return { rule: "review", message: "the Review table has no rows. Write \"No findings.\" when the review found nothing." };
  const bad = data.filter((r) => !DISPOSITION.test(r.split("|")[col]?.trim() ?? ""));
  if (bad.length > 0) {
    return { rule: "review", message: `each Review row starts its disposition with Fix, Decline, or Defer #<issue>. Bad row: ${bad[0].trim()}` };
  }
  return null;
}

const NONE_LINE = /^\*{0,2}None:\*{0,2}(?:\s+(.*))?$/;
const MODEL_LINE = /^\*{0,2}(Model|Passes|Fails):\*{0,2}(?:\s+(.*))?$/;
const MIN_NONE_WORDS = 4;
/** A repo-relative path: plain segments, none of them `.` or `..`. */
const REPO_PATH = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[\w.@+-]+(?:\/[\w.@+-]+)*$/;
const ENTRY_FORM = '"Model: <path>.tla", "Passes: <path>.cfg", then one or more "Fails: <path>.cfg" lines';
const FLOW_FORM = `Write either "None: <why no step of this change can run out of order>" alone, or the ${FLOW_LIST} entries this PR adds or changes, each as ${ENTRY_FORM}.`;

/** Reads Model, Passes, and Fails lines into model groups, or the reason they do not form them. */
function parseModels(lines: string[]): FlowModel[] | string {
  const models: FlowModel[] = [];
  for (const line of lines) {
    const m = line.match(MODEL_LINE);
    if (!m) return `a line is not Model, Passes, or Fails: ${JSON.stringify(line.slice(0, 80))}.`;
    const [, label, raw = ""] = m;
    const value = raw.trim().replace(/^`(.*)`$/, "$1").trim();
    const ext = label === "Model" ? ".tla" : ".cfg";
    if (!REPO_PATH.test(value) || !value.endsWith(ext)) return `${label} needs a repo-relative path ending in ${ext}, not ${JSON.stringify(value)}.`;
    const last = models.at(-1);
    if (label === "Model") {
      if (last && last.fails.length === 0) return `Model ${last.spec} has no Fails line before the next Model.`;
      models.push({ spec: value, passes: "", fails: [] });
    } else if (!last) {
      return `${label} comes before any Model line.`;
    } else if (label === "Passes") {
      if (last.passes || last.fails.length > 0) return `Model ${last.spec} needs exactly one Passes line, before its Fails lines.`;
      last.passes = value;
    } else {
      if (!last.passes) return `Model ${last.spec} needs its Passes line before its Fails lines.`;
      last.fails.push(value);
    }
  }
  const open = models.at(-1);
  if (open && (!open.passes || open.fails.length === 0)) return `Model ${open.spec} needs one Passes line and at least one Fails line.`;
  return models;
}

/**
 * Reads the Flow section into one value, or the first violation. Fenced lines are examples and are skipped.
 * Every other non-blank line is a `None:`, `Model:`, `Passes:`, or `Fails:` line, so stray prose is refused.
 */
function parseFlow(text: string): Flow | Violation {
  const refuse = (why: string): Violation => ({ rule: "flow", message: `${why} ${FLOW_FORM}` });
  const lines = stripFences(text).split("\n").map((l) => l.trim()).filter(Boolean);
  const none = lines.map((l) => l.match(NONE_LINE)).find((m) => m !== null);
  if (none) {
    if (lines.length > 1) return refuse("Flow mixes None with other lines.");
    const value = (none[1] ?? "").trim().replace(/^`(.*)`$/, "$1").trim();
    const words = value.split(/\s+/).filter(Boolean).length;
    if (words < MIN_NONE_WORDS) return refuse(`the None reason has ${words} word(s). Give at least ${MIN_NONE_WORDS}.`);
    return { kind: "none", reason: value };
  }
  const models = parseModels(lines);
  if (typeof models === "string") return refuse(`Flow: ${models}`);
  if (models.length === 0) return refuse("Flow names no model and no None reason.");
  return { kind: "models", models };
}

/**
 * Reads the committed model list: Model, Passes, and Fails groups, blank lines, and `#` comment lines.
 * Returns the models, none when it lists none, or the reason it cannot be read.
 */
export function parseFlowList(text: string): FlowModel[] | string {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const models = parseModels(lines);
  return typeof models === "string" ? `${FLOW_LIST}: ${models} Each entry is ${ENTRY_FORM}.` : models;
}

/** One entry's identity: its spec, its Passes config, and its Fails configs in any order. */
export const modelKey = ({ spec, passes, fails }: FlowModel): string => JSON.stringify([spec, passes, [...fails].sort()]);

/**
 * What CI checks between a passing body's Flow and the list at the head: each entry the body names is in
 * the list, and a PR whose diff touches the list names at least one entry.
 */
export function flowListViolations(flow: Flow, listed: FlowModel[], touchesList: boolean): Violation[] {
  const keys = new Set(listed.map(modelKey));
  const v: Violation[] = [];
  if (flow.kind === "models") {
    for (const m of flow.models.filter((m) => !keys.has(modelKey(m)))) {
      v.push({ rule: "flow", message: `Flow names Model ${m.spec} with Passes ${m.passes} and Fails ${m.fails.join(", ")}, but ${FLOW_LIST} at the PR head has no such entry. Add it to the list, or copy the entry from the list as it stands.` });
    }
  } else if (touchesList) {
    v.push({ rule: "flow", message: `the PR changes ${FLOW_LIST}, so Flow names at least one entry from it instead of None. Copy each entry this PR adds or changes from the list.` });
  }
  return v;
}

/** The title rule alone, for an edit that changes only the title. */
export function titleViolation(title: string): Violation | null {
  if (TITLE.test(title.trim())) return null;
  return { rule: "title", message: `title ${JSON.stringify(title)} is not conventional-commit shaped, for example "fix(web): threads no longer spike CPU".` };
}

const PR_LENS_OPEN = "<!-- pr-lens:description -->";
const PR_LENS_CLOSE = "<!-- /pr-lens:description -->";

/**
 * Blanks the description block PR Lens appends after the author's body.
 * Text after the closing marker is the author's, so it stays and is checked.
 * Markers inside a code block are the author's own text, so they open and close nothing.
 */
function stripPrLens(body: string): string {
  const lines = body.split(/\r?\n/);
  const mask = fenced(lines);
  let opening = -1;
  for (const [i, line] of lines.entries()) {
    if (mask[i]) continue;
    const text = line.trim();
    if (opening < 0 && !text.startsWith(PR_LENS_OPEN)) continue;
    const close = text.indexOf(PR_LENS_CLOSE, opening < 0 ? PR_LENS_OPEN.length : 0);
    if (opening < 0) opening = i;
    if (close < 0) continue;
    lines.fill("", opening, i);
    lines[i] = text.slice(close + PR_LENS_CLOSE.length);
    opening = -1;
  }
  return lines.join("\n");
}

// CodeRabbit appends its release notes inside these markers after the author's body.
const CODERABBIT_SUMMARY =
  /\n*<!-- This is an auto-generated comment: release notes by coderabbit\.ai -->[\s\S]*?<!-- end of auto-generated comment: release notes by coderabbit\.ai -->\n*/g;

const CURSOR_AGENT_BEGIN = "<!-- CURSOR_AGENT_PR_BODY_BEGIN -->";
const CURSOR_AGENT_END = "<!-- CURSOR_AGENT_PR_BODY_END -->";

/**
 * Drops the cloud-agent wrapper and the footer after the end marker.
 * A marker inside a fenced code block is the author's text, so it stays.
 */
function stripCursorAgent(body: string): string {
  const lines = body.split(/\r?\n/);
  const mask = fenced(lines);
  const begin = lines.findIndex((line, i) => !mask[i] && line.trim() === CURSOR_AGENT_BEGIN);
  const end = lines.findIndex((line, i) => !mask[i] && line.trim() === CURSOR_AGENT_END);
  if (begin < 0 || end < begin) return body;
  return lines.slice(begin + 1, end).join("\n");
}

const PULLFROG_DIVIDER = "<!-- PULLFROG_DIVIDER_DO_NOT_REMOVE_PLZ -->";
const PULLFROG_FOOTER = /^<sup>.*<\/sup>$/;

/**
 * Drops the footer Pullfrog appends after the author's body: its divider line, then one `<sup>` line.
 * Only when those two are the last lines. Anywhere else the body stays whole, so author text is never cut.
 * A divider inside a code block is the author's text, so it stays.
 */
function stripPullfrog(body: string): string {
  const lines = body.split(/\r?\n/);
  const filled = lines.flatMap((line, i) => (line.trim() ? [i] : []));
  const [divider, footer] = filled.slice(-2);
  if (filled.length < 2 || fenced(lines)[divider] || lines[divider].trim() !== PULLFROG_DIVIDER || !PULLFROG_FOOTER.test(lines[footer].trim())) return body;
  return lines.slice(0, divider).join("\n");
}

/** Stands in for one line of the body as received, by its index, while the footer strips run. */
const MARK = "\u0000gh-attachment:";
const MARKED = /\u0000gh-attachment:(\d+)/g;

/**
 * Drops the attachments gh appends at the end of the body: the trailing marked lines, with the blank lines between
 * them. The first other line stops it, so author text after one stays checked.
 */
function stripAttachments(body: string): string {
  const lines = body.split(/\r?\n/);
  const mask = fenced(lines);
  let end = lines.length;
  for (;;) {
    let at = end - 1;
    while (at >= 0 && !lines[at].trim()) at--;
    if (at < 0 || mask[at] || !lines[at].startsWith(MARK)) break;
    end = at;
  }
  return lines.slice(0, end).join("\n");
}

/**
 * The author's own body: the CodeRabbit, PR Lens, cloud-agent, and Pullfrog blocks and gh's appended attachments removed.
 * gh writes each attachment as its own paragraph: one unfenced, unindented line after a blank line. Those lines are
 * marked by position in the body as received, because a strip can join or split lines, and a copy of the same URL
 * elsewhere is a different line. gh appends after whatever the body ends with, so attachments go before and after
 * the Pullfrog footer. Marks that are not stripped get their text back. The contract reads only this.
 */
function authorBody(body: string): string {
  const lines = body.split(/\r?\n/);
  const mask = fenced(lines);
  const marked = lines.map((line, i) => (i > 0 && !mask[i] && !lines[i - 1].trim() && ATTACHMENT.test(line.trimEnd()) ? `${MARK}${i}` : line)).join("\n");
  const stripped = stripAttachments(stripPullfrog(stripAttachments(stripCursorAgent(stripPrLens(marked.replace(CODERABBIT_SUMMARY, "\n"))))));
  return stripped.replace(MARKED, (_, i: string) => lines[Number(i)]);
}

/** Checks one pull request against the contract. Every violation carries the fix in its message. */
export function checkPullRequest(input: PullRequest): Verdict {
  const pr = { ...input, body: authorBody(input.body) };
  const v: Violation[] = [];
  if (pr.draft) v.push({ rule: "draft", message: "drafts get no review-bot coverage. Open the PR ready for review." });
  const title = pr.title === undefined ? null : titleViolation(pr.title);
  if (title) v.push(title);

  const { preamble, sections } = parse(pr.body);
  if (preamble.trim() || (sections[0] && sections[0].heading.toLowerCase() !== "problem")) {
    v.push({ rule: "preamble", message: 'the body starts with "## Problem". Delete the text and headings above it.' });
  }

  const found = new Map<Section, string>();
  let cursor = -1;
  for (const name of SECTIONS) {
    const at = sections.findIndex((s, i) => i > cursor && s.heading.toLowerCase() === name.toLowerCase());
    if (at < 0) {
      const exists = sections.some((s) => s.heading.toLowerCase() === name.toLowerCase());
      v.push({ rule: "section", message: exists ? `"## ${name}" is out of order. The order is ${SECTIONS.join(", ")}.` : `"## ${name}" is missing.` });
      continue;
    }
    cursor = at;
    const text = sections[at].text;
    if (!text.trim()) v.push({ rule: "section", message: `"## ${name}" is empty.` });
    found.set(name, text);
  }

  const proof = found.get("Proof");
  if (proof?.trim() && !/^\s*\|.*\|/m.test(proof) && !fenced(proof.split("\n")).includes(true) && !/https?:\/\//.test(proof) && !/!\[/.test(proof)) {
    v.push({ rule: "proof", message: "Proof needs evidence that could fail: a before and after table, command output in a code block, or a screenshot or video link." });
  }

  let flow: Flow | undefined;
  const flowText = found.get("Flow");
  // Only the first Flow section is read, so a second one would state intent no check reads.
  if (sections.filter((s) => s.heading.toLowerCase() === "flow").length > 1) {
    v.push({ rule: "flow", message: 'the body has more than one "## Flow" heading. Put every entry under one Flow section.' });
  } else if (flowText?.trim()) {
    const f = parseFlow(flowText);
    if ("rule" in f) v.push(f);
    else flow = f;
  }

  const review = found.get("Review");
  if (review?.trim()) {
    const r = checkReview(review);
    if (r) v.push(r);
  }

  let door: Door | undefined;
  let blastRadius: string | undefined;
  const danger = found.get("Merge danger");
  if (danger !== undefined) {
    for (const line of stripFences(danger).split("\n").map(plain)) {
      const d = line.match(DOOR)?.[1]?.toLowerCase();
      if (d === "one-way" || d === "two-way") door ??= d;
      blastRadius ??= line.match(BLAST)?.[1];
    }
    if (!door) v.push({ rule: "door", message: 'Merge danger needs a line "Door: one-way" or "Door: two-way".' });
    if (!blastRadius) v.push({ rule: "blast-radius", message: 'Merge danger needs a line "Blast radius: <one word>." followed by what outside the diff could break.' });
  }

  if (stripFences(pr.body).includes("—")) v.push({ rule: "style", message: "the body has an em dash. Use a period or a comma." });
  for (const name of ["Problem", "Merge danger"] as const) {
    const text = found.get(name);
    if (!text) continue;
    const s = sentences(text);
    const long = s.find((x) => words(x) > MAX_WORDS);
    if (long) v.push({ rule: "style", message: `a ${name} sentence has ${words(long)} words. The limit is ${MAX_WORDS}: "${long.slice(0, 80)}..."` });
    if (name === "Problem" && s.length > MAX_PROBLEM_SENTENCES) {
      v.push({ rule: "style", message: `Problem has ${s.length} sentences. State it in at most ${MAX_PROBLEM_SENTENCES}.` });
    }
  }

  const last = pr.body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
  if (last.startsWith("🤖 Generated with")) {
    v.push({ rule: "blurb", message: 'the last line is the "🤖 Generated with" line. End the body with "Changes made by <model> via <harness>" after it, so the blurb is last.' });
  } else if (!BLURB.test(last)) {
    v.push({ rule: "blurb", message: 'the last line is exactly "Changes made by <model> via <harness>", for example "Changes made by Claude Opus 5.5 via Claude Code".' });
  }

  if (v.length > 0 || !door || !blastRadius || !flow) return { ok: false, violations: v };
  return { ok: true, door, blastRadius, flow };
}

/** One message block for a refused PR, used by the hook and the CLI alike. */
export function formatViolations(violations: Violation[]): string {
  return violations.map((x) => `- [${x.rule}] ${x.message}`).join("\n");
}
