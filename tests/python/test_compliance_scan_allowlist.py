"""Tests for compliance-scan allowlist scoping in layers 3 and 4.

An allowlist entry with only a path skips every literal scan on that path. An
entry that also names a rule and match digests suppresses only those exact
matches, so any other secret or PII on the same path still fails the push. The
policy file stores digests, never the matched text, and is itself scanned.
"""

import hashlib
import importlib.util
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

_SCAN_PATH = (
    Path(__file__).resolve().parents[2]
    / ".claude"
    / "skills"
    / "compliance-scan"
    / "scripts"
    / "scan.py"
)
_spec = importlib.util.spec_from_file_location("compliance_scan_allowlist", _SCAN_PATH)
assert _spec is not None and _spec.loader is not None
scan = importlib.util.module_from_spec(_spec)
sys.modules["compliance_scan_allowlist"] = scan
_spec.loader.exec_module(scan)

PATH = ".dev/pr-kit/open-pr/flow.ts"
# Built at run time so this file carries no literal the scanner would flag.
PINNED = "a" * 64
OTHER_HEX = "b" * 64
AWS_KEY = "AKIA" + "Q" * 16


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()[:32]


def _scoped(rule: str, *matches: str) -> list:
    return [
        scan.AllowlistEntry(
            path=PATH,
            reason="release digests",
            rule=rule,
            match_sha256=frozenset(_digest(m) for m in matches),
        )
    ]


SCOPED = _scoped("bright-data-token", PINNED)
VALID = {"rule": "bright-data-token", "match_sha256": [_digest(PINNED)]}


def _rules(text: str, allowlist: list, pii_rules: list | None = None) -> list[str]:
    return [
        f.rule
        for f in scan.scan_content_layer3_4(PATH, text, pii_rules or [], allowlist)
    ]


def _policy(scope: dict) -> dict:
    return {"allow": [{"path": PATH, "reason": "r", **scope}]}


def test_scoped_entry_suppresses_only_listed_match() -> None:
    assert _rules(f'"linux-x64": "{PINNED}",', SCOPED) == []


def test_scoped_entry_still_flags_unlisted_match_on_same_path() -> None:
    assert _rules(f'token = "{OTHER_HEX}"', SCOPED) == ["bright-data-token"]


def test_scoped_entry_still_flags_unlisted_match_beside_listed_one() -> None:
    assert _rules(f'"{PINNED}", "{OTHER_HEX}"', SCOPED) == ["bright-data-token"]


def test_scoped_entry_still_flags_other_rules_on_same_path() -> None:
    assert _rules(f'key = "{AWS_KEY}"', SCOPED) == ["aws-access-key"]


def test_scoped_entry_still_flags_match_overlapping_a_listed_one() -> None:
    names = scan.PatternRule("names", re.compile(r"\b[A-Z][a-z]+ [A-Z][a-z]+\b"), "")
    allowlist = _scoped("names", "Alice Smith")
    assert _rules("Alice Smith Jones", allowlist, [names]) == ["names"]


def test_scoped_entry_does_not_skip_the_path() -> None:
    assert not scan.skips_literal_scan(PATH, SCOPED)


def test_path_only_entry_still_skips_the_path() -> None:
    entry = scan.AllowlistEntry(path=PATH, reason="fixture")
    assert scan.skips_literal_scan(PATH, [entry])


def test_scoped_entry_ignores_an_empty_match_at_line_end() -> None:
    end = scan.PatternRule("end", re.compile("$"), "")
    allowlist = _scoped("end", "")
    assert _rules("demo", allowlist, [end]) == []


def test_policy_file_is_scanned_whatever_the_allowlist_says() -> None:
    every_path = [
        scan.AllowlistEntry(path="*", reason="all"),
        scan.AllowlistEntry(
            path="*",
            reason="all",
            rule="aws-access-key",
            match_sha256=frozenset({_digest(AWS_KEY)}),
        ),
    ]
    assert not scan.skips_literal_scan(scan.ALLOWLIST_FILE, every_path)
    found = scan.scan_content_layer3_4(
        scan.ALLOWLIST_FILE, f'"{AWS_KEY}"', [], every_path
    )
    assert [f.rule for f in found] == ["aws-access-key"]


def test_parse_allowlist_reads_rule_and_digests() -> None:
    assert scan.parse_allowlist(_policy(VALID)) == [
        scan.AllowlistEntry(
            path=PATH,
            reason="r",
            rule="bright-data-token",
            match_sha256=frozenset({_digest(PINNED)}),
        )
    ]


@pytest.mark.parametrize(
    "scope",
    [
        {"match_sha256": [_digest(PINNED)]},
        {"rule": None, "match_sha256": [_digest(PINNED)]},
        {"rule": "aws-access-key"},
        {"match_sha256": None},
        {"rule": None, "match_sha256": None},
        {"rule": "", "match_sha256": [_digest(PINNED)]},
        {"rule": "bright-data-token", "match_sha256": [7]},
        {"rule": "bright-data-token", "match_sha256": [PINNED]},
        {"rule": "bright-data-token", "values": [PINNED]},
    ],
)
def test_parse_allowlist_rejects_malformed_scoped_entry(scope: dict) -> None:
    with pytest.raises(ValueError, match="rule and match_sha256"):
        scan.parse_allowlist(_policy(scope))


@pytest.mark.parametrize(
    "rule", ["pii-replacements:regex:same", "pii-replacements:Demo", "no-such-rule"]
)
def test_scoped_entry_must_name_a_built_in_pattern(rule: str) -> None:
    with pytest.raises(ValueError, match="built-in pattern"):
        scan.check_scoped_rules(_scoped(rule, "one"))


def test_scoped_entry_naming_a_built_in_pattern_is_accepted() -> None:
    scan.check_scoped_rules(SCOPED)


@pytest.mark.parametrize(
    "text",
    [
        "{",
        "[]",
        '{"allow": null}',
        '{"allow": [1]}',
        '{"allow": [{"path": "a", "rules": "x", "match_sha256s": []}]}',
        '{"allowed_amounts": [{}]}',
    ],
)
def test_malformed_policy_shape_is_refused(repo: Path, text: str) -> None:
    (repo / scan.ALLOWLIST_FILE).write_text(text)
    with pytest.raises(ValueError, match="allowlist.json"):
        policy = scan.read_policy(repo, "tree")
        scan.parse_allowlist(policy)
        scan.load_allowed_amounts(policy)


def _git(repo: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True)


@pytest.fixture
def repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    # A git hook exports GIT_DIR and GIT_INDEX_FILE. Left set, every git call
    # here would act on the repository running the hook, not on tmp_path.
    for name in [n for n in os.environ if n.startswith("GIT_")]:
        monkeypatch.delenv(name)
    _git(tmp_path, "init", "-q")
    _git(tmp_path, "config", "user.email", "t@example.invalid")
    _git(tmp_path, "config", "user.name", "t")
    (tmp_path / scan.ALLOWLIST_FILE).parent.mkdir(parents=True)
    return tmp_path


def _write_policy(repo: Path, scope: dict) -> None:
    (repo / scan.ALLOWLIST_FILE).write_text(json.dumps(_policy(scope)))


def test_staged_scan_reads_the_indexed_policy(repo: Path) -> None:
    _write_policy(repo, {"rule": "bright-data-token", "values": [PINNED]})
    _git(repo, "add", scan.ALLOWLIST_FILE)
    _write_policy(repo, VALID)
    with pytest.raises(ValueError, match="rule and match_sha256"):
        scan.parse_allowlist(scan.read_policy(repo, "staged"))
    assert scan.parse_allowlist(scan.read_policy(repo, "tree"))


def test_push_scan_reads_the_outgoing_commit_policy(repo: Path) -> None:
    _write_policy(repo, {"rule": "bright-data-token", "values": [PINNED]})
    _git(repo, "add", scan.ALLOWLIST_FILE)
    _git(repo, "commit", "-qm", "policy")
    _write_policy(repo, VALID)
    _git(repo, "add", scan.ALLOWLIST_FILE)
    for scope in ("push", "history"):
        with pytest.raises(ValueError, match="rule and match_sha256"):
            scan.parse_allowlist(scan.read_policy(repo, scope))


def test_push_scan_reads_files_from_the_outgoing_commit(repo: Path) -> None:
    (repo / "checksums.txt").write_text("committed")
    _git(repo, "add", "checksums.txt")
    _git(repo, "commit", "-qm", "checksums")
    (repo / "checksums.txt").write_text("edited")
    assert scan.file_content_for_scope("checksums.txt", "push", repo) == "committed"
    assert scan.file_content_for_scope("checksums.txt", "tree", repo) == "edited"


def test_malformed_policy_exits_with_scan_error(repo: Path) -> None:
    (repo / "scripts" / "qa").mkdir(parents=True)
    (repo / "scripts" / "qa" / "pii-replacements.txt").write_text("")
    _write_policy(repo, {"rule": "bright-data-token", "values": [PINNED]})
    res = subprocess.run(
        [sys.executable, str(_SCAN_PATH), "--scope", "tree", "--skip-existing-tests"],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 2
    assert "rule and match_sha256" in res.stderr


@pytest.mark.parametrize(
    "entry",
    [
        {"path": "LEAKED-PATH", "LEAKED-KEY": "x"},
        {"path": "LEAKED-PATH", "rule": "bright-data-token"},
    ],
)
def test_policy_errors_name_the_index_not_the_entry_text(entry: dict) -> None:
    with pytest.raises(ValueError, match=r"allow\[0\]") as caught:
        scan.parse_allowlist({"allow": [entry]})
    assert "LEAKED" not in str(caught.value)


def test_scoped_rule_error_names_the_index_not_the_path() -> None:
    allowlist = [
        scan.AllowlistEntry(
            path="LEAKED-PATH",
            reason="r",
            rule="no-such-rule",
            match_sha256=frozenset({_digest(PINNED)}),
        )
    ]
    with pytest.raises(ValueError, match=r"allow\[0\]") as caught:
        scan.check_scoped_rules(allowlist)
    assert "LEAKED" not in str(caught.value)


def test_unreadable_tree_policy_is_a_scan_error(repo: Path) -> None:
    (repo / scan.ALLOWLIST_FILE).mkdir()
    with pytest.raises(ValueError, match="allowlist.json"):
        scan.read_policy(repo, "tree")
