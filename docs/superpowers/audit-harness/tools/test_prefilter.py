"""Paired regressions for the harness pre-filter (including isolated Python)."""

import copy
import json
from pathlib import Path
import subprocess
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import prefilter


def finding():
    return {"id": "R1-F1", "category": "other", "severity": "low",
            "title": "A concrete finding", "claim": "A specific reproducible claim.",
            "evidence": "Observed file contents", "repro_check": {
                "type": "file_read", "input": "src/file.py", "expected": "count >= 6"}}


def execute(tmp_path, records, schema_path=prefilter.SCHEMA_PATH):
    reviewers = tmp_path / "reviewers"
    reviewers.mkdir()
    (reviewers / "3.json").write_text(json.dumps(records))
    output = tmp_path / "findings.jsonl"
    summary = prefilter.run(reviewers, output, schema_path)
    return summary, [json.loads(line) for line in output.read_text().splitlines()]


@pytest.mark.parametrize("mutation", [
    {"title": None}, {"id": 42}, {"evidence": {}}, {"tags": "bad"},
    {"tags": [3]}, {"extra": True}, {"_reviewer": 1},
    {"reviewer_id": "R1-F2"}, {"pre_filter_reason": "skip"},
    {"repro_check": {"type": "command", "input": "pwd", "expected": 3}},
    {"repro_check": {"type": "file_read", "input": "file", "expected": "count >= 6", "viewport": "bad"}},
])
def test_invalid_record_isolated(tmp_path, mutation):
    bad = finding() | mutation
    summary, rows = execute(tmp_path, [bad, finding()])
    assert (summary["records_seen"], summary["survivors"], summary["drops"]) == (2, 1, 1)
    assert rows[0]["id"] == "F-001"
    assert rows[1]["pre_filter_reason"].startswith("schema-invalid:")
    assert rows[1]["source_file"] == "3.json" and rows[1]["record_index"] == 0


def test_nonobjects_and_bad_tags_not_coerced(tmp_path):
    bad = finding() | {"title": "x" * 230, "tags": None}
    summary, rows = execute(tmp_path, [None, 4, [], bad, finding()])
    assert summary["drops"] == 4 and summary["survivors"] == 1
    assert all(row["pre_filter_reason"].startswith("schema-invalid:") for row in rows[1:])
    assert rows[-1]["raw"]["title"] == "x" * 230


def test_normalize_coherence_and_dedupe(tmp_path):
    long = finding() | {"title": "x" * 230}
    vague = finding()
    vague["repro_check"]["expected"] = "looks broken"
    short = copy.deepcopy(vague)
    short["repro_check"]["expected"] = "yes"
    count = finding() | {"title": "Another concrete title"}
    count["repro_check"]["expected"] = "a total >= 60"
    summary, rows = execute(tmp_path, [long, vague, short, count, long])
    assert (summary["survivors"], summary["drops"]) == (2, 3)
    assert len(rows[0]["title"]) == 200
    assert rows[0]["tags"] == ["title-truncated-from-230-chars"]
    assert len(long["title"]) == 230 and "tags" not in long
    assert [row["pre_filter_reason"] for row in rows[2:]] == [
        "repro-incoherent: expected is a vague verb",
        "repro-incoherent: expected shorter than 16 chars", "duplicate-of: F-001"]
    assert summary["by_reviewer"] == {"3": 2}


def test_schema_is_authority(tmp_path):
    schema = json.loads(prefilter.SCHEMA_PATH.read_text())
    schema["properties"]["title"]["maxLength"] = 40
    schema["properties"]["category"]["enum"].append("fixture-category")
    schema_path = tmp_path / "schema.json"
    schema_path.write_text(json.dumps(schema))
    summary, rows = execute(tmp_path, [finding() | {"title": "x" * 60, "category": "fixture-category"}], schema_path)
    assert summary["survivors"] == 1
    assert len(rows[0]["title"]) == 40
    assert rows[0]["tags"] == ["title-truncated-from-60-chars"]


def test_invalid_schema_fatal(tmp_path):
    schema = tmp_path / "bad.json"
    schema.write_text('{"$schema": "unknown"}')
    with pytest.raises(RuntimeError, match="invalid finding schema"):
        prefilter.load_validator(schema)


def test_cli_relative_schema_and_synthetic(tmp_path):
    reviewers = tmp_path / "reviewers"
    reviewers.mkdir()
    vague = finding()
    vague["repro_check"]["expected"] = "looks broken"
    (reviewers / "1.json").write_text(json.dumps([finding() | {"title": "x" * 230}, vague]))
    result = subprocess.run([sys.executable, "-I", str(Path(prefilter.__file__)),
                             str(reviewers), str(tmp_path / "out.jsonl")],
                            cwd=tmp_path, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    summary = json.loads(result.stdout)
    assert summary["survivors"] == 1 and summary["drops"] == 1
