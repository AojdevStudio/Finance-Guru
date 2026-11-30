"""Tests for compliance-scan allowlist scoping in layers 3 and 4.

An allowlist entry with only a path skips every literal scan on that path. An
entry that also names a rule and values suppresses only those exact matches,
so any other secret or PII on the same path still fails the push.
"""

import importlib.util
import json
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

SCOPED = [
    scan.AllowlistEntry(
        path=PATH,
        reason="release digests",
        rule="bright-data-token",
        values=frozenset({PINNED}),
    )
]


def _rules(text: str, allowlist: list) -> list[str]:
    return [f.rule for f in scan.scan_content_layer3_4(PATH, text, [], allowlist)]


def test_scoped_entry_suppresses_only_listed_value() -> None:
    assert _rules(f'"linux-x64": "{PINNED}",', SCOPED) == []


def test_scoped_entry_still_flags_unlisted_value_on_same_path() -> None:
    assert _rules(f'token = "{OTHER_HEX}"', SCOPED) == ["bright-data-token"]


def test_scoped_entry_still_flags_unlisted_value_beside_listed_one() -> None:
    assert _rules(f'"{PINNED}", "{OTHER_HEX}"', SCOPED) == ["bright-data-token"]


def test_scoped_entry_still_flags_other_rules_on_same_path() -> None:
    assert _rules(f'key = "{AWS_KEY}"', SCOPED) == ["aws-access-key"]


def test_scoped_entry_does_not_skip_the_path() -> None:
    assert not scan.skips_literal_scan(PATH, SCOPED)


def test_path_only_entry_still_skips_the_path() -> None:
    entry = scan.AllowlistEntry(path=PATH, reason="fixture")
    assert scan.skips_literal_scan(PATH, [entry])


def test_load_allowlist_reads_rule_and_values(tmp_path: Path) -> None:
    allowlist = tmp_path / scan.ALLOWLIST_FILE
    allowlist.parent.mkdir(parents=True)
    entry = {"path": PATH, "reason": "r", "rule": "bright-data-token"}
    allowlist.write_text(json.dumps({"allow": [{**entry, "values": [PINNED]}]}))
    assert scan.load_allowlist(tmp_path) == [
        scan.AllowlistEntry(
            path=PATH, reason="r", rule="bright-data-token", values=frozenset({PINNED})
        )
    ]


@pytest.mark.parametrize(
    "scope",
    [
        {"values": [PINNED]},
        {"rule": None, "values": [PINNED]},
        {"rule": "aws-access-key"},
        {"values": None},
        {"rule": None, "values": None},
        {"rule": "", "values": [PINNED]},
        {"rule": "bright-data-token", "values": [7]},
    ],
)
def test_load_allowlist_rejects_half_scoped_entry(tmp_path: Path, scope: dict) -> None:
    allowlist = tmp_path / scan.ALLOWLIST_FILE
    allowlist.parent.mkdir(parents=True)
    allowlist.write_text(
        json.dumps({"allow": [{"path": PATH, "reason": "r", **scope}]})
    )
    with pytest.raises(ValueError, match="rule and values"):
        scan.load_allowlist(tmp_path)
