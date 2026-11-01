"""Stage 1.5: schema validation, coherence, dedupe and stable finding IDs.

Usage: python3 -I prefilter.py <reviewers-dir> <out findings.jsonl>
Survivors followed by drops share the output; only drops have pre_filter_reason.
"""

import copy
import json
from pathlib import Path
import re
import sys
from collections import Counter

SCHEMA_PATH = Path(__file__).resolve().parent.parent / "schemas/finding.schema.json"
VAGUE = re.compile(r"^(looks broken|is missing|should work|is wrong|broken)\W*$", re.I)
COMPARISON = re.compile(r"(?:>=|<=|==|!=|>|<|=)\s*[+-]?(?:\d+(?:\.\d+)?|\.\d+)")


def load_validator(schema_path=SCHEMA_PATH):
    try:
        from jsonschema.validators import validator_for
    except ImportError as exc:
        raise RuntimeError("missing jsonschema dependency; install backend/scripts/requirements.txt") from exc
    try:
        schema = json.loads(Path(schema_path).read_text(encoding="utf-8"))
        # Refuse an unknown dialect rather than silently choosing a default.
        validator_type = validator_for(schema, default=None)
        if validator_type is None:
            raise ValueError("schema must declare a supported $schema validator")
        validator_type.check_schema(schema)
        cap = schema["properties"]["title"]["maxLength"]
        return validator_type(schema), cap
    except Exception as exc:
        raise RuntimeError(f"invalid finding schema: {exc}") from exc


def normalize_title(raw, cap):
    finding = copy.deepcopy(raw)
    if not isinstance(finding, dict):
        return finding
    title, tags = finding.get("title"), finding.get("tags", [])
    if (isinstance(title, str) and len(title) > cap
            and isinstance(tags, list) and all(isinstance(tag, str) for tag in tags)):
        finding["tags"] = tags + [f"title-truncated-from-{len(title)}-chars"]
        finding["title"] = title[:cap - 3].rstrip() + "..." if cap >= 3 else title[:cap]
    return finding


def coherence(finding):
    rc = finding["repro_check"]
    expected = rc["expected"].strip()
    if VAGUE.fullmatch(expected):
        return "expected is a vague verb"
    if len(expected) < 16 and not COMPARISON.search(expected):
        return "expected shorter than 16 chars"
    if not rc["input"].strip():
        return "input empty"
    if rc["type"].startswith("playwright_") and not re.match(r"^https?://", rc["input"]):
        return "playwright input not a URL"
    if rc["type"].startswith("file_") and not re.fullmatch(r"[\w./\[\]@-]+", rc["input"].strip()):
        return "file input not a path"
    return None


def run(reviewers_dir, output, schema_path=SCHEMA_PATH):
    validator, cap = load_validator(schema_path)
    files = sorted(Path(reviewers_dir).glob("*.json"),
                   key=lambda p: (int(re.sub(r"\D", "", p.stem) or 0), p.name))
    survivors, drops, failures, seen = [], [], [], {}
    by_reviewer = {}
    records_seen = 0
    for path in files:
        reviewer = int(re.sub(r"\D", "", path.stem) or 0)
        by_reviewer.setdefault(str(reviewer), 0)
        try:
            records = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(records, list):
                raise ValueError("reviewer payload must be an array")
        except (OSError, ValueError) as exc:
            failures.append({"file": path.name, "error": str(exc)})
            continue
        for index, raw in enumerate(records):
            records_seen += 1
            finding = normalize_title(raw, cap)
            error = next(validator.iter_errors(finding), None)
            reason = None
            if error is not None:
                location = "/".join(map(str, error.absolute_path)) or "$"
                reason = f"schema-invalid: {location}: {error.message}"
            else:
                problem = coherence(finding)
                if problem:
                    reason = f"repro-incoherent: {problem}"
            if reason is None:
                key = (finding["category"], re.sub(r"[^a-z0-9]+", " ", finding["title"].lower()).strip(),
                       finding["repro_check"]["input"].strip())
                if key in seen:
                    reason = f"duplicate-of: {seen[key]}"
            if reason:
                # Envelope invalid input so reviewer-supplied metadata cannot masquerade as ours.
                drops.append({"raw": raw, "_reviewer": reviewer, "source_file": path.name,
                              "record_index": index, "pre_filter_reason": reason})
                continue
            finding["_reviewer"] = reviewer
            finding["reviewer_id"] = finding["id"]
            finding["id"] = f"F-{len(survivors) + 1:03d}"
            seen[key] = finding["id"]
            survivors.append(finding)
            by_reviewer[str(reviewer)] += 1
    with Path(output).open("w", encoding="utf-8") as handle:
        for row in survivors + drops:
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")
    summary = {"records_seen": records_seen, "survivors": len(survivors), "drops": len(drops),
               "by_reason": dict(Counter(row["pre_filter_reason"] for row in drops)),
               "by_reviewer": by_reviewer, "reviewer_failures": failures}
    return summary


def main():
    if len(sys.argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    try:
        summary = run(sys.argv[1], sys.argv[2])
    except (RuntimeError, OSError) as exc:
        print(f"pre-filter setup error: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 1 if summary["reviewer_failures"] else 0


if __name__ == "__main__":
    sys.exit(main())
