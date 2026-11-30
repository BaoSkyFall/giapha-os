"""
AI freshness (plan 7.9, AC 29): an editor renames a person through the NestJS API, then
  - the AI graph reflects the new name within 60 s (POST {ai}/api/resolve-person-id with the new
    name returns the person id), and
  - within 120 s the stored documents equal exactly the expected incremental diff: the person's
    doc content_hash changed, and the set of new/removed source_keys equals what ingest_lib
    computes for the renamed snapshot (only that person's chunks change; every other doc keeps
    its source_key).
The rename is reverted afterwards and the script waits for the reload to converge again.

Intended for the giapha_e2e stack (destructive while it runs): backend on giapha_e2e with
AI_SERVICE_URL pointing at an AI instance whose AI_DATA_SOURCE_URL points back at that backend.
The editor credentials default to the synthetic e2e editor in test/fixtures/db/e2e-users.json.

Usage: <rag>/venv/Scripts/python.exe backend/scripts/ai/ai-freshness.py
           [--backend-url http://localhost:4100] [--ai-url http://localhost:5001]
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import sys
import time
from collections import Counter
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[2]
E2E_USERS = BACKEND_DIR / "test" / "fixtures" / "db" / "e2e-users.json"
DEFAULT_RAG_DIR = BACKEND_DIR.parent.parent / "rag-langchain-main" / "rag-langchain-main"
GRAPH_DEADLINE_S = 60
DOCS_DEADLINE_S = 120
POLL_S = 2


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--rag-dir", default=str(DEFAULT_RAG_DIR))
    ap.add_argument("--backend-url", default=os.getenv("FRESHNESS_BACKEND_URL", "http://localhost:4100"))
    ap.add_argument("--ai-url", default=os.getenv("FRESHNESS_AI_URL", "http://localhost:5001"))
    args = ap.parse_args()
    sys.path.insert(0, str(Path(args.rag_dir).resolve()))

    import requests
    from dotenv import dotenv_values

    key = os.getenv("AI_DATA_SOURCE_KEY") or dotenv_values(BACKEND_DIR / ".env").get(
        "AI_SNAPSHOT_SERVICE_KEY")
    assert key, "AI service key not found"
    os.environ["AI_DATA_SOURCE_URL"] = args.backend_url
    os.environ["AI_DATA_SOURCE_KEY"] = key
    from ai_data_source import fetch_graph_snapshot, request_json
    from ingest_lib import OWNED_SOURCE_PREFIXES, keyed_chunks

    editor = next(u for u in json.loads(E2E_USERS.read_text(encoding="utf-8"))["users"]
                  if u["role"] == "editor")
    phone = os.getenv("FRESHNESS_EDITOR_PHONE", editor["phone"])
    pin = os.getenv("FRESHNESS_EDITOR_PIN", editor["pin"])

    http = requests.Session()
    r = http.post(f"{args.backend_url}/v1/auth/phone/login",
                  json={"phoneNumber": phone, "password": pin}, timeout=30)
    assert r.status_code == 200 and r.json()["profile"]["role"] == "editor", \
        f"editor login failed: HTTP {r.status_code}"

    def owned_index() -> dict[str, str]:
        rows = request_json("GET", "/v1/ai/documents/index", timeout=60.0) or []
        return {x["source_key"]: x["content_hash"] for x in rows
                if x["source_key"].startswith(OWNED_SOURCE_PREFIXES)}

    snap0 = fetch_graph_snapshot(include_blog=True)
    keyed0 = keyed_chunks(snap0)
    index0 = owned_index()
    if set(index0) != set(keyed0):
        print(f"FAIL precondition: documents not converged with the snapshot "
              f"(missing={len(set(keyed0) - set(index0))}, extra={len(set(index0) - set(keyed0))}); "
              f"run `python ingest.py` against this backend first")
        return 1

    # Person to rename: unique full_name, non in-law, has a generation and a person doc.
    names = Counter((p.get("full_name") or "").strip() for p in snap0["persons"])
    person = next(p for p in sorted(snap0["persons"], key=lambda p: p["id"])
                  if names[(p.get("full_name") or "").strip()] == 1 and not p.get("is_in_law")
                  and p.get("generation") is not None
                  and any(k.startswith(f"person:{p['id']}#") for k in keyed0))
    pid, old_name, gen = person["id"], person["full_name"], person["generation"]
    new_name = f"{old_name} Freshness{int(time.time()) % 100000}"

    def expected_diff(name: str) -> tuple[set[str], set[str]]:
        snap = copy.deepcopy(snap0)
        next(p for p in snap["persons"] if p["id"] == pid)["full_name"] = name
        keyed = set(keyed_chunks(snap))
        return keyed - set(keyed0), set(keyed0) - keyed

    exp_new, exp_del = expected_diff(new_name)
    person_keys0 = {k: h for k, h in index0.items() if k.startswith(f"person:{pid}#")}
    print(f"person={pid} gen={gen} expected: upserts={len(exp_new)} deletes={len(exp_del)} "
          f"(person chunks={len(person_keys0)}, related relationship/person chunks="
          f"{len({k for k in exp_new if not k.startswith(f'person:{pid}#')})})")

    def rename(name: str) -> None:
        resp = http.patch(f"{args.backend_url}/v1/persons/{pid}", json={"full_name": name},
                          timeout=30)
        assert resp.status_code == 200, f"rename failed: HTTP {resp.status_code}"

    def graph_has(name: str) -> bool:
        resp = requests.post(f"{args.ai_url}/api/resolve-person-id",
                             json={"full_name": name, "note": "", "generation": gen}, timeout=10)
        return resp.ok and resp.json().get("id") == pid

    def wait(pred, deadline_s: float, t0: float) -> float | None:
        while time.monotonic() - t0 <= deadline_s:
            if pred():
                return time.monotonic() - t0
            time.sleep(POLL_S)
        return None

    failures: list[str] = []
    t0 = time.monotonic()
    rename(new_name)
    try:
        g = wait(lambda: graph_has(new_name), GRAPH_DEADLINE_S, t0)
        print(f"graph reflects rename: {'%.1fs' % g if g is not None else 'TIMEOUT'} "
              f"(limit {GRAPH_DEADLINE_S}s)")
        if g is None:
            failures.append("graph not updated within 60s")

        target = (set(index0) - exp_del) | exp_new
        d = wait(lambda: set(owned_index()) == target, DOCS_DEADLINE_S, t0)
        index1 = owned_index()
        person_keys1 = {k: h for k, h in index1.items() if k.startswith(f"person:{pid}#")}
        hash_changed = set(person_keys1.values()) != set(person_keys0.values())
        added, removed = set(index1) - set(index0), set(index0) - set(index1)
        untouched = len(set(index0) & set(index1))
        print(f"documents converged: {'%.1fs' % d if d is not None else 'TIMEOUT'} "
              f"(limit {DOCS_DEADLINE_S}s); person content_hash changed={hash_changed}; "
              f"docs_changed={len(added)} (expected {len(exp_new)}), "
              f"docs_deleted={len(removed)} (expected {len(exp_del)}), untouched={untouched}")
        if d is None or added != exp_new or removed != exp_del:
            failures.append("document diff differs from the expected per-person diff")
        if not hash_changed:
            failures.append("person doc content_hash unchanged")
    finally:
        t1 = time.monotonic()
        rename(old_name)
        reverted = wait(lambda: graph_has(old_name), GRAPH_DEADLINE_S, t1)
        restored = wait(lambda: set(owned_index()) == set(index0), DOCS_DEADLINE_S, t1)
        print(f"revert: graph {'%.1fs' % reverted if reverted is not None else 'TIMEOUT'}, "
              f"documents back to original index "
              f"{'%.1fs' % restored if restored is not None else 'TIMEOUT'}")
        if reverted is None or restored is None:
            failures.append("revert did not converge")

    if failures:
        print("FAIL\n  " + "\n  ".join(failures))
        return 1
    print("PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
