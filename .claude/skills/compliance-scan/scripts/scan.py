#!/usr/bin/env python3
"""Compliance scanner for the Finance Guru repo.

Six layers:
  1. owner-name leak detector  (delegated to existing pytest)
  2. gitignore-coverage test   (delegated to existing bash test)
  3. CRITICAL secret patterns  (regex; built-in)
  4. HIGH PII patterns         (scripts/qa/pii-replacements.txt + built-ins)
  5. untracked sensitive paths (.claude/skills/, notebooks/, etc.)
  6. PRIVACY.md vs .gitignore  (alignment check)

Exit codes:
  0  clean (no findings at or above --fail-on)
  1  findings at or above --fail-on
  2  scan error / wrong cwd
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from dataclasses import dataclass
from enum import IntEnum
from fnmatch import fnmatch
from pathlib import Path
from typing import NamedTuple


class Severity(IntEnum):
    INFO = 1
    MEDIUM = 2
    HIGH = 3
    CRITICAL = 4

    @classmethod
    def parse(cls, name: str) -> Severity:
        return cls[name.strip().upper()]


@dataclass
class Finding:
    severity: Severity
    layer: str
    rule: str
    path: str
    line: int | None = None
    snippet: str = ""
    remediation: str = ""

    def to_dict(self) -> dict:
        return {
            "severity": self.severity.name,
            "layer": self.layer,
            "rule": self.rule,
            "path": self.path,
            "line": self.line,
            "snippet": self.snippet,
            "remediation": self.remediation,
        }


class PatternRule(NamedTuple):
    name: str
    pattern: re.Pattern[str]
    remediation: str


@dataclass(frozen=True)
class AllowlistEntry:
    """A path glob the literal scans skip, or only listed matches of one rule there.

    With ``rule`` unset the entry skips layers 3 and 4 on the whole path. With
    ``rule`` set it suppresses only matches of that rule whose digest (see
    ``match_digest``) is in ``match_sha256``, so every other secret or PII on the
    path still reports. The policy file holds digests, never the matched text.
    """

    path: str
    reason: str
    rule: str | None = None
    match_sha256: frozenset[str] = frozenset()


def match_digest(text: str) -> str:
    """First 32 hex characters of the SHA-256 of a match.

    Half a digest keeps the policy file clear of the 64-hex token pattern, and
    128 bits still names one match.
    """
    return hashlib.sha256(text.encode()).hexdigest()[:32]


_DIGEST = re.compile(r"[0-9a-f]{32}")


CRITICAL_PATTERNS: list[PatternRule] = [
    PatternRule(
        "aws-access-key",
        re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
        "Rotate the AWS key in IAM, scrub from history with git-filter-repo, "
        "store the new key in .env (gitignored).",
    ),
    PatternRule(
        "github-pat-classic",
        re.compile(r"\bghp_[A-Za-z0-9]{36}\b"),
        "Revoke at github.com/settings/tokens, rotate, store in .env.",
    ),
    PatternRule(
        "github-pat-fine-grained",
        re.compile(r"\bgithub_pat_[A-Za-z0-9_]{82}\b"),
        "Revoke at github.com/settings/personal-access-tokens, rotate.",
    ),
    PatternRule(
        "github-server-token",
        re.compile(r"\bghs_[A-Za-z0-9]{36}\b"),
        "Revoke the server-to-server token; rotate.",
    ),
    PatternRule(
        "anthropic-key",
        re.compile(r"\bsk-ant-[A-Za-z0-9_-]{40,}\b"),
        "Rotate at console.anthropic.com; new key into .env.",
    ),
    PatternRule(
        "openai-key",
        re.compile(r"\bsk-proj-[A-Za-z0-9_-]{40,}\b|\bsk-[A-Za-z0-9]{48}\b"),
        "Rotate at platform.openai.com; new key into .env.",
    ),
    PatternRule(
        "slack-bot-token",
        re.compile(r"\bxoxb-\d+-\d+-[A-Za-z0-9]+\b"),
        "Rotate the Slack bot token; reinstall the app if needed.",
    ),
    PatternRule(
        "slack-user-token",
        re.compile(r"\bxoxp-\d+-\d+-\d+-[a-f0-9]+\b"),
        "Rotate the Slack user token immediately.",
    ),
    PatternRule(
        "google-api-key",
        re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"),
        "Rotate in Google Cloud Console > Credentials; restrict by IP/referrer.",
    ),
    PatternRule(
        "private-key-pem",
        re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----"),
        "Move the key out of the repo; regenerate if it was ever committed.",
    ),
    PatternRule(
        "jwt-token",
        re.compile(
            r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"
        ),
        "Treat as compromised — invalidate the session and rotate the signing key.",
    ),
    PatternRule(
        "bright-data-token",
        re.compile(r"\b[a-f0-9]{64}\b"),
        "Bright Data API token style. Verify it's real, then rotate at brightdata.com.",
    ),
]

HIGH_PATTERNS: list[PatternRule] = [
    PatternRule(
        "fidelity-account",
        re.compile(r"\bZ0\d{7,}\b"),
        "Replace with `{account_id}` template variable; load real value from "
        "env/onboarding state.",
    ),
    PatternRule(
        "ssn",
        re.compile(r"\b\d{3}-\d{2}-\d{4}\b"),
        "Never commit. Move to env or local-only file.",
    ),
    PatternRule(
        "apps-script-dispatcher",
        re.compile(r"https://script\.google\.com/macros/s/[A-Za-z0-9_-]{40,}/exec"),
        "Move the URL to .env or a gitignored config; reference via env var only.",
    ),
    PatternRule(
        "google-script-deployment-id",
        re.compile(r"\bAKfyc[A-Za-z0-9_-]{50,}\b"),
        "Apps Script deployment ID. Treat like a credential — env var only.",
    ),
]

SENSITIVE_PATH_PREFIXES: tuple[str, ...] = (
    ".claude/skills/apps-script-run",
    "notebooks/",
    "fin-guru-private/",
    "fin-guru/data/",
    "credentials/",
    "private/",
    "sensitive/",
)

SENSITIVE_PATH_GLOBS: tuple[str, ...] = (
    ".env",
    ".env.*",
    "*.env",
    "*.key",
    "*.pem",
)

SENSITIVE_SKILL_FRAGMENTS: tuple[str, ...] = (
    "apps-script",
    "dispatcher",
    "webhook",
    "credential",
    "secret",
)

SKIP_EXTENSIONS: frozenset[str] = frozenset(
    {
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".webp",
        ".ico",
        ".pdf",
        ".woff",
        ".woff2",
        ".ttf",
        ".otf",
        ".eot",
        ".zip",
        ".gz",
        ".tar",
        ".7z",
        ".mp3",
        ".mp4",
        ".mov",
        ".wav",
        ".pyc",
        ".pyo",
        ".so",
        ".dylib",
        ".dll",
        ".lock",
    }
)

SCANNER_SELF_PATHS: tuple[str, ...] = (
    ".claude/skills/compliance-scan/",
    "scripts/qa/pii-replacements.txt",
    "scripts/qa/pii-replacements.template.txt",
    "scripts/qa/author-mailmap.txt",
    "scripts/qa/author-mailmap.template.txt",
    "tests/python/test_no_hardcoded_references.py",
)

ALLOWLIST_FILE = ".claude/skills/compliance-scan/allowlist.json"


def load_pii_replacement_patterns(repo_root: Path) -> list[PatternRule]:
    """Parse scripts/qa/pii-replacements.txt; convert to HIGH-severity rules.

    File format (per file header):
        literal:PATTERN==>REPLACEMENT
        regex:PATTERN==>REPLACEMENT
    Comment lines start with #.
    """
    path = repo_root / "scripts" / "qa" / "pii-replacements.txt"
    if not path.exists():
        template = path.with_name("pii-replacements.template.txt")
        if template.exists():
            print(
                f"compliance-scan: WARNING — {path.name} missing; falling back to "
                f"{template.name}. Repo-specific values will NOT be detected.",
                file=sys.stderr,
            )
            path = template
        else:
            print(
                f"compliance-scan: ERROR — no PII pattern source at {path} and no "
                "template fallback. Refusing to report a pass with zero patterns "
                "loaded.",
                file=sys.stderr,
            )
            raise SystemExit(2)

    rules: list[PatternRule] = []
    for raw in path.read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if "==>" not in line:
            continue
        lhs, _, replacement = line.partition("==>")
        if lhs.startswith("literal:"):
            literal = lhs[len("literal:") :]
            try:
                rules.append(
                    PatternRule(
                        f"pii-replacements:{literal[:32]}",
                        re.compile(re.escape(literal)),
                        f"Replace literal with `{replacement}`; source value belongs in "
                        "env/onboarding state.",
                    )
                )
            except re.error:
                continue
        elif lhs.startswith("regex:"):
            pattern = lhs[len("regex:") :]
            try:
                rules.append(
                    PatternRule(
                        f"pii-replacements:regex:{pattern[:32]}",
                        re.compile(pattern),
                        f"Replace match with `{replacement}`; source value belongs in "
                        "env/onboarding state.",
                    )
                )
            except re.error:
                continue
    return rules


def run_git(args: list[str], repo_root: Path) -> str:
    res = subprocess.run(
        ["git", *args],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    return res.stdout


def repo_root_or_die() -> Path:
    res = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        sys.stderr.write("compliance-scan: not inside a git repo\n")
        sys.exit(2)
    return Path(res.stdout.strip())


def staged_files(repo_root: Path) -> list[str]:
    out = run_git(["diff", "--cached", "--name-only", "--diff-filter=ACMR"], repo_root)
    return [line for line in out.splitlines() if line]


def push_baseline(repo_root: Path) -> str:
    """Return the ref this push is measured against.

    ``run_git`` echoes its argument back when git cannot resolve it, so a plain
    truthiness check on the result silently accepts the literal "@{upstream}".
    The range then matches nothing and every scope built on it scans zero files.
    A branch with no tracking ref is exactly a first push, so the gate was open
    precisely when it mattered most. Verified 2026-08-31.
    """
    upstream = run_git(["rev-parse", "--abbrev-ref", "@{upstream}"], repo_root).strip()
    if upstream and upstream != "@{upstream}":
        resolved = run_git(["rev-parse", "--verify", "--quiet", upstream], repo_root)
        if resolved.strip():
            return upstream
    if run_git(["rev-parse", "--verify", "--quiet", "origin/main"], repo_root).strip():
        return "origin/main"
    raise SystemExit(
        "compliance-scan: no resolvable push baseline (no upstream, no "
        "origin/main); refusing to pass a scan that covered zero commits"
    )


def push_files(repo_root: Path) -> list[str]:
    upstream = push_baseline(repo_root)
    out = run_git(
        ["diff", "--name-only", "--diff-filter=ACMR", f"{upstream}..HEAD"],
        repo_root,
    )
    return [line for line in out.splitlines() if line]


def _added_lines(diff: str) -> list[str]:
    """Return the text of each line a unified diff adds."""
    return [
        line[1:]
        for line in diff.splitlines()
        if line.startswith("+") and not line.startswith("+++")
    ]


def scan_history(
    repo_root: Path,
    allowed_amounts: frozenset[str],
    pii_rules: list[PatternRule],
    allowlist: list[AllowlistEntry],
) -> list[Finding]:
    """Scan every commit being pushed, not just the resulting file content.

    The other scopes read a file as it stands, so a branch that adds a secret in
    one commit and removes it in the next passes clean while both commits still
    publish it. A diff that DELETES a balance discloses that balance exactly as
    loudly as the one that added it.
    """
    upstream = push_baseline(repo_root)

    findings: list[Finding] = []
    for sha in run_git(["rev-list", f"{upstream}..HEAD"], repo_root).splitlines():
        sha = sha.strip()
        if not sha:
            continue
        names = run_git(
            ["show", "--format=", "--name-only", "--diff-filter=ACMRD", sha], repo_root
        ).splitlines()
        for path in (n for n in names if n):
            scan_literals = not skips_literal_scan(path, allowlist)
            if not scan_literals and not covers_financial_figures(path):
                continue
            diff = run_git(
                ["show", "--format=", "--unified=0", sha, "--", path], repo_root
            )
            changed = _added_lines(diff)
            if not changed:
                continue
            text = "\n".join(changed)
            literals = (
                scan_content_layer3_4(path, text, pii_rules, allowlist)
                if scan_literals
                else []
            )
            for finding in (
                scan_layer7_financial_figures(path, text, allowed_amounts) + literals
            ):
                finding.line = None
                finding.rule = f"{finding.rule} (commit {sha[:7]})"
                finding.remediation = (
                    "Present in a commit being pushed. Removing it in a later "
                    "commit does not help, the diff still publishes it. Rebuild "
                    "the branch from origin so no commit ever contained it."
                )
                findings.append(finding)
    return findings


def tree_files(repo_root: Path) -> list[str]:
    tracked = run_git(["ls-files"], repo_root).splitlines()
    untracked = run_git(
        ["ls-files", "--others", "--exclude-standard"], repo_root
    ).splitlines()
    return [p for p in tracked + untracked if p]


def untracked_files(repo_root: Path) -> list[str]:
    out = run_git(["ls-files", "--others", "--exclude-standard"], repo_root)
    return [line for line in out.splitlines() if line]


def file_content_for_scope(path: str, scope: str, repo_root: Path) -> str | None:
    """Return file text from the snapshot the scope scans.

    The staged scope reads the index and the push scope reads HEAD, the same
    snapshots ``read_policy`` reads, so the policy and the files always match.
    """
    if scope in ("staged", "push"):
        spec = f":{path}" if scope == "staged" else f"HEAD:{path}"
        out = subprocess.run(
            ["git", "show", spec],
            cwd=repo_root,
            capture_output=True,
            check=False,
        )
        if out.returncode != 0:
            return None
        try:
            return out.stdout.decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            return None
    full = repo_root / path
    if not full.is_file():
        return None
    try:
        return full.read_text(encoding="utf-8")
    except (UnicodeDecodeError, OSError):
        return None


LOCKFILE_NAME_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r".*[-_]lock\.json$"),
    re.compile(r".*[-_]lock\.yaml$"),
    re.compile(r".*[-_]lock\.toml$"),
    re.compile(r"^package-lock\.json$"),
    re.compile(r"^pnpm-lock\.yaml$"),
    re.compile(r"^yarn\.lock$"),
    re.compile(r"^uv\.lock$"),
    re.compile(r"^Cargo\.lock$"),
    re.compile(r"^Pipfile\.lock$"),
    re.compile(r"^poetry\.lock$"),
    re.compile(r"^bun\.lockb?$"),
)


def read_policy(repo_root: Path, scope: str) -> dict:
    """Return the allowlist policy of the snapshot this scope scans, or {}.

    The staged scan reads the index and the push and history scans read the
    outgoing commit, so an unstaged or uncommitted edit to the policy cannot
    pass content it does not ship with. The tree scan reads the working tree.
    """
    if scope == "tree":
        path = repo_root / ALLOWLIST_FILE
        if not path.exists():
            return {}
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            raise ValueError(
                f"{ALLOWLIST_FILE}: cannot read it ({type(exc).__name__})"
            ) from exc
    else:
        spec = f":{ALLOWLIST_FILE}" if scope == "staged" else f"HEAD:{ALLOWLIST_FILE}"
        res = subprocess.run(
            ["git", "show", spec],
            cwd=repo_root,
            capture_output=True,
            check=False,
        )
        if res.returncode != 0:
            return {}
        try:
            text = res.stdout.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError(f"{ALLOWLIST_FILE}: it is not UTF-8") from exc
    try:
        policy = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"{ALLOWLIST_FILE}: invalid JSON ({exc})") from exc
    if not isinstance(policy, dict):
        raise ValueError(f"{ALLOWLIST_FILE}: the top level must be an object")
    return policy


ENTRY_KEYS = frozenset(
    {"path", "reason", "approved_by", "date", "rule", "match_sha256", "values"}
)


def parse_allowlist(policy: dict) -> list[AllowlistEntry]:
    """Return the allowlisted path globs and their reasons, or []."""
    allow = policy.get("allow", [])
    if not isinstance(allow, list) or not all(
        isinstance(e, dict) and isinstance(e.get("path"), str) for e in allow
    ):
        raise ValueError(
            f"{ALLOWLIST_FILE}: allow must be a list of objects, each with a path"
        )
    entries: list[AllowlistEntry] = []
    # Errors name the entry by its index. Its path and keys could hold text
    # pasted by mistake, and stderr goes to logs before any redaction runs.
    for i, e in enumerate(allow):
        # A misspelled scope key would otherwise read as a path-only entry and
        # skip the whole path.
        unknown = sorted(set(e) - ENTRY_KEYS)
        if unknown:
            raise ValueError(
                f"{ALLOWLIST_FILE}: allow[{i}] has unknown keys. The allowed keys "
                "are " + ", ".join(sorted(ENTRY_KEYS - {"values"}))
            )
        rule, digests = e.get("rule"), e.get("match_sha256")
        # Only an entry with none of these keys skips the whole path. Once one is
        # present, even as null, the scoped form must be valid, or a malformed
        # scoped entry would fall back to a path-wide skip. Refuse it and let the
        # scan fail closed. Raw "values" are refused so no secret lands here.
        if any(k in e for k in ("rule", "match_sha256", "values")) and not (
            isinstance(rule, str)
            and rule
            and "values" not in e
            and isinstance(digests, list)
            and digests
            and all(isinstance(d, str) and _DIGEST.fullmatch(d) for d in digests)
        ):
            raise ValueError(
                f"{ALLOWLIST_FILE}: allow[{i}] must set both rule "
                "and match_sha256 (a non-empty list of 32-hex match digests), or "
                "neither"
            )
        entries.append(
            AllowlistEntry(
                path=e["path"],
                reason=e.get("reason", ""),
                rule=rule,
                match_sha256=frozenset(digests or []),
            )
        )
    return entries


BUILT_IN_RULES = frozenset(r.name for r in CRITICAL_PATTERNS + HIGH_PATTERNS)


def check_scoped_rules(allowlist: list[AllowlistEntry]) -> None:
    """Refuse a scoped entry whose rule is not one built-in pattern.

    A pii-replacements rule name holds the first 32 characters of its private
    pattern, so naming it would publish that text, and two patterns can share
    one name. Built-in names are unique and public. Use a path-only entry for
    a pii-replacements match.
    """
    for i, entry in enumerate(allowlist):
        if entry.rule is not None and entry.rule not in BUILT_IN_RULES:
            raise ValueError(
                f"{ALLOWLIST_FILE}: allow[{i}] must name a built-in pattern as its rule"
            )


def load_allowed_amounts(policy: dict) -> frozenset[str]:
    """Return currency amounts layer 7 ignores (public reference data)."""
    amounts = policy.get("allowed_amounts", [])
    if not isinstance(amounts, list) or not all(isinstance(a, str) for a in amounts):
        raise ValueError(f"{ALLOWLIST_FILE}: allowed_amounts must be a list of strings")
    return frozenset(amounts)


def _is_scanner_self(path: str) -> bool:
    return any(path.startswith(p) for p in SCANNER_SELF_PATHS)


def _is_binary_or_lockfile(path: str) -> bool:
    if Path(path).suffix.lower() in SKIP_EXTENSIONS:
        return True
    name = Path(path).name
    return any(p.match(name) for p in LOCKFILE_NAME_PATTERNS)


def _is_allowlisted(path: str, allowlist: list[AllowlistEntry]) -> bool:
    return any(entry.rule is None and fnmatch(path, entry.path) for entry in allowlist)


def _allowed_digests(
    path: str, rule: str, allowlist: list[AllowlistEntry]
) -> frozenset[str]:
    """Match digests that scoped entries allow for this rule on this path."""
    return frozenset().union(
        *(
            entry.match_sha256
            for entry in allowlist
            if entry.rule == rule and fnmatch(path, entry.path)
        )
    )


def _first_unlisted_match(
    pattern: re.Pattern[str], line: str, allowed: frozenset[str]
) -> re.Match[str] | None:
    """First match not allowed, also among matches overlapping an allowed one."""
    pos = 0
    # search() clamps a position past the end, so stop there or an allowed
    # empty match at the line end would repeat forever.
    while pos <= len(line) and (m := pattern.search(line, pos)) is not None:
        if not allowed or match_digest(m.group(0)) not in allowed:
            return m
        pos = m.start() + 1
    return None


def skips_literal_scan(
    path: str, allowlist: list[AllowlistEntry] | None = None
) -> bool:
    """Layers 3 and 4 (secrets and PII literals) skip this path.

    They never skip the policy file, whatever it allows, so an exception cannot
    carry a secret into the repository.
    """
    if path == ALLOWLIST_FILE:
        return False
    return (
        _is_scanner_self(path)
        or _is_binary_or_lockfile(path)
        or _is_allowlisted(path, allowlist or [])
    )


def scan_content_layer3_4(
    path: str,
    text: str,
    pii_rules: list[PatternRule],
    allowlist: list[AllowlistEntry] | None = None,
) -> list[Finding]:
    findings: list[Finding] = []
    lines = text.splitlines()

    def search(rules: list[PatternRule], severity: Severity, layer: str) -> None:
        for rule_name, pattern, hint in rules:
            allowed = (
                frozenset()
                if path == ALLOWLIST_FILE
                else _allowed_digests(path, rule_name, allowlist or [])
            )
            for lineno, line in enumerate(lines, 1):
                m = _first_unlisted_match(pattern, line, allowed)
                if m:
                    findings.append(
                        Finding(
                            severity=severity,
                            layer=layer,
                            rule=rule_name,
                            path=path,
                            line=lineno,
                            snippet=_redact_snippet(line, m),
                            remediation=hint,
                        )
                    )

    search(CRITICAL_PATTERNS, Severity.CRITICAL, "secrets")
    search(HIGH_PATTERNS, Severity.HIGH, "pii-builtin")
    search(pii_rules, Severity.HIGH, "pii-replacements")
    return findings


def _redact_snippet(line: str, match: re.Match[str]) -> str:
    """Show the matched region masked, with up to 40 chars of context each side."""
    start, end = match.span()
    masked = "*" * min(end - start, 8)
    head = line[max(0, start - 40) : start]
    tail = line[end : end + 40]
    return f"{head}[{masked}]{tail}".strip()


_CURRENCY_RE = re.compile(
    r"\$\s?([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,}|[0-9]{1,3}(?=\.[0-9]{2}))(\.[0-9]{2})?"
)

_FINANCIAL_FIGURE_SUFFIXES = (".md", ".py")

_FINANCIAL_FIGURE_PREFIXES = (
    ".claude/skills/",
    ".claude/commands/",
    ".dev/",
    ".memory/",
    "docs/",
)

_WHOLE_AMOUNT_MIN = 1000.0
_CENTS_AMOUNT_MIN = 100.0
_ROUND_AMOUNT_STEP = 1000


def covers_financial_figures(path: str) -> bool:
    """Layer 7 scans this path for household currency amounts."""
    return path.endswith(_FINANCIAL_FIGURE_SUFFIXES) and path.startswith(
        _FINANCIAL_FIGURE_PREFIXES
    )


def _has_real_cents(cents: str | None) -> bool:
    return cents is not None and cents != ".00"


def _is_round_amount(whole: float) -> bool:
    return whole % _ROUND_AMOUNT_STEP == 0


def _is_reportable_amount(whole: float, cents: str | None) -> bool:
    if _has_real_cents(cents):
        return whole + float(cents or 0) >= _CENTS_AMOUNT_MIN
    return whole >= _WHOLE_AMOUNT_MIN and not _is_round_amount(whole)


def scan_layer7_financial_figures(
    path: str, text: str, allowed_amounts: frozenset[str]
) -> list[Finding]:
    """Flag precise currency amounts in tracked narrative documentation."""
    if not covers_financial_figures(path):
        return []

    findings: list[Finding] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        for match in _CURRENCY_RE.finditer(line):
            raw = match.group(1)
            cents = match.group(2)
            full = f"{raw}{cents or ''}"
            if full in allowed_amounts or raw in allowed_amounts:
                continue
            try:
                whole = float(raw.replace(",", ""))
            except ValueError:
                continue
            if not _is_reportable_amount(whole, cents):
                continue
            findings.append(
                Finding(
                    severity=Severity.HIGH,
                    layer="financial-figures",
                    rule="household-financial-figure",
                    path=path,
                    line=lineno,
                    snippet=_redact_snippet(line, match),
                    remediation=(
                        "Replace the absolute amount with a percentage, ratio, or "
                        "count, which documents the same behaviour without "
                        "publishing a balance. If the figure is genuinely public "
                        "reference data, add it to allowed_amounts in "
                        ".claude/skills/compliance-scan/allowlist.json."
                    ),
                )
            )
    return findings


def scan_layer5_untracked(repo_root: Path) -> list[Finding]:
    findings: list[Finding] = []
    for path in untracked_files(repo_root):
        is_sensitive = any(path.startswith(p) for p in SENSITIVE_PATH_PREFIXES)
        if not is_sensitive:
            for glob in SENSITIVE_PATH_GLOBS:
                if Path(path).match(glob):
                    is_sensitive = True
                    break
        if not is_sensitive and path.startswith(".claude/skills/"):
            parts = path.split("/")
            if len(parts) >= 3:
                skill_dir = parts[2]
                if any(frag in skill_dir for frag in SENSITIVE_SKILL_FRAGMENTS):
                    is_sensitive = True
        if not is_sensitive:
            continue
        findings.append(
            Finding(
                severity=Severity.INFO,
                layer="untracked-sensitive",
                rule="untracked-in-sensitive-path",
                path=path,
                remediation=(
                    f"Add `{_smallest_ignore_unit(path)}` to .gitignore "
                    "or rerun the scanner with --remediate gitignore."
                ),
            )
        )
    return findings


def _smallest_ignore_unit(path: str) -> str:
    """Pick a sensible .gitignore line for an untracked sensitive path."""
    parts = path.split("/")
    if parts[-1].startswith(".env") or path.endswith(".key") or path.endswith(".pem"):
        return path
    if path.startswith(".claude/skills/") and len(parts) >= 3:
        return f".claude/skills/{parts[2]}/"
    if len(parts) > 1:
        return f"{parts[0]}/" if len(parts) == 2 else f"{'/'.join(parts[:-1])}/"
    return path


def _looks_like_path(code: str) -> bool:
    """A backticked PRIVACY.md token that names a file or directory."""
    if "/" not in code and not code.startswith("."):
        return False
    return ":" not in code and " " not in code


def scan_layer6_privacy_alignment(repo_root: Path) -> list[Finding]:
    """Cross-check PRIVACY.md's 'never leaves' bullets against .gitignore."""
    privacy_md = repo_root / "PRIVACY.md"
    gitignore = repo_root / ".gitignore"
    if not privacy_md.exists() or not gitignore.exists():
        return []

    text = privacy_md.read_text()
    section_re = re.compile(
        r"##\s+What never leaves your machine\s*\n(.+?)(?=\n##\s)", re.S
    )
    m = section_re.search(text)
    if not m:
        return []
    bullets = re.findall(r"^[-*]\s+(.+)$", m.group(1), re.M)
    gitignore_text = gitignore.read_text()

    findings: list[Finding] = []
    for bullet in bullets:
        for code in re.findall(r"`([^`]+)`", bullet):
            if not _looks_like_path(code):
                continue
            normalized = code.rstrip("/")
            if normalized in gitignore_text or f"{normalized}/" in gitignore_text:
                continue
            findings.append(
                Finding(
                    severity=Severity.INFO,
                    layer="privacy-alignment",
                    rule="privacy-md-not-in-gitignore",
                    path="PRIVACY.md",
                    snippet=bullet[:120],
                    remediation=(
                        f"Add `{normalized}` (or matching glob) to .gitignore, "
                        "or remove the claim from PRIVACY.md."
                    ),
                )
            )
    return findings


def run_existing_tests(repo_root: Path) -> list[Finding]:
    findings: list[Finding] = []
    pytest_path = repo_root / "tests" / "python" / "test_no_hardcoded_references.py"
    bash_path = repo_root / "tests" / "integration" / "test_gitignore_protection.sh"

    if pytest_path.exists():
        res = subprocess.run(
            ["uv", "run", "pytest", str(pytest_path), "-q", "--no-cov", "--no-header"],
            cwd=repo_root,
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode != 0:
            findings.append(
                Finding(
                    severity=Severity.MEDIUM,
                    layer="owner-name",
                    rule="test_no_hardcoded_references",
                    path=str(pytest_path.relative_to(repo_root)),
                    snippet=_tail(res.stdout, 8),
                    remediation=(
                        "Owner name detected outside the allowlist. Replace with "
                        "`{user_name}` template variable or add file to ALLOWED_FILES "
                        "in test_no_hardcoded_references.py with justification."
                    ),
                )
            )

    if bash_path.exists():
        res = subprocess.run(
            ["bash", str(bash_path)],
            cwd=repo_root,
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode != 0:
            findings.append(
                Finding(
                    severity=Severity.HIGH,
                    layer="gitignore-coverage",
                    rule="test_gitignore_protection",
                    path=str(bash_path.relative_to(repo_root)),
                    snippet=_tail(res.stdout + res.stderr, 8),
                    remediation=(
                        ".gitignore is missing coverage for one or more sensitive "
                        "paths. Read the test output and harden the patterns."
                    ),
                )
            )
    return findings


def _tail(text: str, n: int) -> str:
    return "\n".join(text.splitlines()[-n:])


REMEDIATION_HEADER = "# Compliance scan auto-remediation"


def remediate_gitignore(findings: list[Finding], repo_root: Path) -> list[str]:
    targets: list[str] = []
    for f in findings:
        if f.rule == "untracked-in-sensitive-path":
            unit = _smallest_ignore_unit(f.path)
            if unit not in targets:
                targets.append(unit)
    if not targets:
        return []

    gitignore = repo_root / ".gitignore"
    text = gitignore.read_text() if gitignore.exists() else ""
    existing = set(line.strip() for line in text.splitlines())
    new_targets = [t for t in targets if t not in existing]
    if not new_targets:
        return []

    block = f"\n\n{REMEDIATION_HEADER}\n" + "\n".join(new_targets) + "\n"
    if REMEDIATION_HEADER in text:
        idx = text.index(REMEDIATION_HEADER)
        end = text.find("\n\n", idx)
        end = end if end != -1 else len(text)
        text = text[:end] + "\n" + "\n".join(new_targets) + text[end:]
    else:
        text += block
    gitignore.write_text(text)
    return new_targets


def render_text(findings: list[Finding], fail_on: Severity, scope: str) -> str:
    if not findings:
        return f"compliance-scan ({scope}): PASS — no findings.\n"
    by_sev: dict[Severity, list[Finding]] = {}
    for f in findings:
        by_sev.setdefault(f.severity, []).append(f)
    lines = [f"compliance-scan ({scope}): {len(findings)} finding(s)\n"]
    for sev in sorted(by_sev.keys(), reverse=True):
        lines.append(f"\n=== {sev.name} ({len(by_sev[sev])}) ===")
        for f in by_sev[sev]:
            loc = f"{f.path}:{f.line}" if f.line else f.path
            lines.append(f"  [{f.layer}/{f.rule}] {loc}")
            if f.snippet:
                lines.append(f"      {f.snippet}")
            if f.remediation:
                lines.append(f"      → {f.remediation}")
    blocking = [f for f in findings if f.severity >= fail_on]
    verdict = "FAIL" if blocking else "PASS"
    lines.append(
        f"\nVerdict: {verdict} ({len(blocking)} finding(s) at or above {fail_on.name})"
    )
    return "\n".join(lines) + "\n"


def render_md(findings: list[Finding], fail_on: Severity, scope: str) -> str:
    if not findings:
        return f"# Compliance scan — {scope}\n\n**PASS** — no findings.\n"
    lines = [f"# Compliance scan — {scope}\n"]
    by_sev: dict[Severity, list[Finding]] = {}
    for f in findings:
        by_sev.setdefault(f.severity, []).append(f)
    for sev in sorted(by_sev.keys(), reverse=True):
        lines.append(f"\n## {sev.name} ({len(by_sev[sev])})\n")
        for f in by_sev[sev]:
            loc = f"`{f.path}:{f.line}`" if f.line else f"`{f.path}`"
            lines.append(f"- **{f.layer}/{f.rule}** — {loc}")
            if f.snippet:
                lines.append(f"  - `{f.snippet}`")
            if f.remediation:
                lines.append(f"  - _Fix:_ {f.remediation}")
    blocking = [f for f in findings if f.severity >= fail_on]
    verdict = "FAIL" if blocking else "PASS"
    lines.append(f"\n## Verdict: {verdict}\n")
    lines.append(f"{len(blocking)} finding(s) at or above {fail_on.name}.\n")
    return "\n".join(lines)


def render_json(findings: list[Finding], fail_on: Severity, scope: str) -> str:
    blocking = [f for f in findings if f.severity >= fail_on]
    payload = {
        "scope": scope,
        "fail_on": fail_on.name,
        "findings": [f.to_dict() for f in findings],
        "verdict": "FAIL" if blocking else "PASS",
        "blocking_count": len(blocking),
        "total_count": len(findings),
    }
    return json.dumps(payload, indent=2)


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--scope",
        choices=("staged", "push", "tree", "history"),
        default="staged",
        help="What to scan. staged = git diff --cached; push = upstream..HEAD; tree = full working tree.",
    )
    parser.add_argument(
        "--fail-on",
        type=Severity.parse,
        default=Severity.HIGH,
        help="Minimum severity to fail the scan (CRITICAL, HIGH, MEDIUM, INFO). Default HIGH.",
    )
    parser.add_argument(
        "--severity-floor",
        type=Severity.parse,
        default=Severity.INFO,
        help="Minimum severity to report. Default INFO.",
    )
    parser.add_argument(
        "--format",
        choices=("text", "json", "md"),
        default="text",
        help="Output format.",
    )
    parser.add_argument(
        "--remediate",
        choices=("none", "gitignore"),
        default="none",
        help="Auto-remediation. 'gitignore' appends ignore lines for untracked sensitive paths.",
    )
    parser.add_argument(
        "--skip-existing-tests",
        action="store_true",
        help="Skip layers 1 and 2 (the existing pytest + bash tests). Use for fast inner-loop runs.",
    )
    args = parser.parse_args()

    repo_root = repo_root_or_die()
    pii_rules = load_pii_replacement_patterns(repo_root)
    try:
        policy = read_policy(repo_root, args.scope)
        allowlist = parse_allowlist(policy)
        check_scoped_rules(allowlist)
        allowed_amounts = load_allowed_amounts(policy)
    except ValueError as exc:
        print(f"compliance-scan: ERROR — {exc}", file=sys.stderr)
        return 2

    if args.scope == "staged":
        files = staged_files(repo_root)
    elif args.scope == "push":
        files = push_files(repo_root)
    elif args.scope == "history":
        files = []
    else:
        files = tree_files(repo_root)

    findings: list[Finding] = []

    for path in files:
        text = file_content_for_scope(path, args.scope, repo_root)
        if text is None:
            continue
        findings.extend(scan_layer7_financial_figures(path, text, allowed_amounts))
        if skips_literal_scan(path, allowlist):
            continue
        findings.extend(scan_content_layer3_4(path, text, pii_rules, allowlist))

    if args.scope == "history":
        findings.extend(scan_history(repo_root, allowed_amounts, pii_rules, allowlist))

    if args.scope == "tree":
        findings.extend(scan_layer5_untracked(repo_root))

    findings.extend(scan_layer6_privacy_alignment(repo_root))

    if not args.skip_existing_tests and args.scope in ("tree", "push"):
        findings.extend(run_existing_tests(repo_root))

    remediated: list[str] = []
    if args.remediate == "gitignore":
        remediated = remediate_gitignore(findings, repo_root)
        if remediated:
            sys.stderr.write(
                f"compliance-scan: appended {len(remediated)} entries to .gitignore: "
                + ", ".join(remediated)
                + "\n"
            )
            findings = [
                f
                for f in findings
                if not (
                    f.rule == "untracked-in-sensitive-path"
                    and _smallest_ignore_unit(f.path) in remediated
                )
            ]

    findings = [f for f in findings if f.severity >= args.severity_floor]

    renderer = {"text": render_text, "json": render_json, "md": render_md}[args.format]
    sys.stdout.write(renderer(findings, args.fail_on, args.scope))

    blocking = [f for f in findings if f.severity >= args.fail_on]
    return 1 if blocking else 0


if __name__ == "__main__":
    sys.exit(main())
