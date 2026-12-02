"""
AI retrieval parity (plan 7.9, AC 27): the migrated rag stack vs the 1.0(c) baseline
captured from live Supabase (test/fixtures/retrieval-baseline.json).

For each of the 20 baseline questions:
  1. embed the question exactly like the capture (HuggingFaceEmbeddings.embed_query, same model),
     POST {backend}/v1/ai/vector-search {embedding, k: 10, filter: {}} and require (amended AC 27):
       (a) every baseline top-10 id is present in the DB with the same similarity (|diff| <= 1e-6;
           proves identical documents + embeddings) - looked up by id straight from the DB
           (vector-parity-lookup.mjs, read-only; baseline ids can sit far below rank 10 in an
           exact scan, and the endpoint caps k at 40);
       (b) the new top-10 sorted similarities are >= the baseline rank-i similarity - 1e-6 for every
           i (exact search can only be as good or better than the approximate HNSW baseline);
     raw top-10 id overlap is reported for information only;
  2. rebuild the graph/FAQ context with the NEW rag code path: the retrieval definitions are
     ast-extracted from the migrated chatbot_rag.py (as the capture script did on `main`),
     the FamilyGraph is loaded from GET /v1/ai/graph-snapshot via ai_data_source, and
     HybridRetriever runs with a no-op vector store -> extractor strings and context docs
     must be byte-identical to the baseline.
Then POST {ai}/api/resolve-person-id for the 5 fixed names must return the expected ids.

Read-only: no documents are written. Secrets are read from backend/.env and never printed.

Usage (rag venv python):
  <rag>/venv/Scripts/python.exe backend/scripts/ai/vector-parity.py [--rag-dir PATH]
      [--backend-url http://localhost:4000] [--ai-url http://localhost:5000]
Exit code 0 only when every check passes.
"""

from __future__ import annotations

import argparse
import ast
import json
import logging
import os
import subprocess
import sys
import time
from collections import defaultdict, deque
from pathlib import Path
from typing import List, Optional

SCRIPT_PATH = Path(__file__).resolve()
REPO_ROOT = SCRIPT_PATH.parents[3]
BACKEND_DIR = REPO_ROOT / "backend"
FIXTURES = BACKEND_DIR / "test" / "fixtures"
BASELINE_PATH = FIXTURES / "retrieval-baseline.json"
DEFAULT_RAG_DIR = REPO_ROOT.parent / "rag-langchain-main" / "rag-langchain-main"

TOP_K = 10
SIM_TOL = 1e-6

EXTRACT_NAMES = {
    "EMBEDDING_MODEL", "VECTOR_K", "NAME_MIN_LEN", "NOTE_MAX_CHARS", "NOTE_MAX_CHARS_HOF",
    "BFS_MAX_DEPTH", "HALL_OF_FAME_NAMES", "PHAI_MAP", "ROOT_KEYWORDS", "BRANCH_HEAD_KEYWORDS",
    "FAQ_KB_PATH", "_faq_kb",
    "FamilyGraph", "get_graph", "_summarize_note", "_format_person_doc",
    "_format_family_context", "_extract_relationship_context", "_extract_special_context",
    "_load_faq_kb", "_extract_faq_context", "HybridRetriever",
}
REQUIRED = EXTRACT_NAMES - {"PHAI_MAP"}


def _node_names(node: ast.stmt) -> set[str]:
    if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
        return {node.name}
    if isinstance(node, ast.Assign):
        return {t.id for t in node.targets if isinstance(t, ast.Name)}
    if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
        return {node.target.id}
    return set()


def load_rag_namespace(rag_dir: Path) -> dict:
    """Execute the migrated retrieval definitions without importing chatbot_rag (no _startup)."""
    from langchain_core.callbacks import CallbackManagerForRetrieverRun
    from langchain_core.documents import Document
    from langchain_core.retrievers import BaseRetriever
    from nestjs_vector_store import NestJSVectorStore

    chatbot_path = rag_dir / "chatbot_rag.py"
    source = chatbot_path.read_text(encoding="utf-8")
    tree = ast.parse(source)
    picked = [n for n in tree.body if _node_names(n) & EXTRACT_NAMES]
    found = set().union(*(_node_names(n) for n in picked))
    missing = REQUIRED - found
    assert not missing, f"chatbot_rag.py definitions not found: {sorted(missing)}"
    extracted = "\n\n".join(ast.get_source_segment(source, n) for n in picked)
    ns: dict = {
        "__name__": "chatbot_rag_extracted", "__file__": str(chatbot_path),
        "os": os, "sys": sys, "logging": logging, "_json": json,
        "defaultdict": defaultdict, "deque": deque, "List": List, "Optional": Optional,
        "Document": Document, "BaseRetriever": BaseRetriever,
        "CallbackManagerForRetrieverRun": CallbackManagerForRetrieverRun,
        "NestJSVectorStore": NestJSVectorStore,
        "logger": logging.getLogger("chatbot_rag_extracted"), "_family_graph": None,
    }
    exec(compile(extracted, f"{chatbot_path}#extracted", "exec"), ns)
    return ns


class _NoVectorStore:
    def similarity_search(self, query, k=6, **_kw):
        return []


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--rag-dir", default=str(DEFAULT_RAG_DIR))
    ap.add_argument("--backend-url", default=os.getenv("AI_DATA_SOURCE_URL", "http://localhost:4000"))
    ap.add_argument("--ai-url", default=os.getenv("AI_URL", "http://localhost:5000"))
    ap.add_argument("--database-url", default=os.getenv("PARITY_DATABASE_URL"),
                    help="Postgres url of the DB the backend under test reads (check (a), read-only); "
                         "default: PARITY_DATABASE_URL, else DATABASE_URL_RAW from backend/.env")
    args = ap.parse_args()
    rag_dir = Path(args.rag_dir).resolve()
    sys.path.insert(0, str(rag_dir))

    from dotenv import dotenv_values
    import requests

    key = os.getenv("AI_DATA_SOURCE_KEY") or dotenv_values(BACKEND_DIR / ".env").get(
        "AI_SNAPSHOT_SERVICE_KEY")
    assert key, "AI service key not found (AI_DATA_SOURCE_KEY / backend .env AI_SNAPSHOT_SERVICE_KEY)"
    args.database_url = args.database_url or dotenv_values(BACKEND_DIR / ".env").get(
        "DATABASE_URL_RAW")
    assert args.database_url, "no --database-url / PARITY_DATABASE_URL / DATABASE_URL_RAW"
    os.environ["AI_DATA_SOURCE_URL"] = args.backend_url
    os.environ["AI_DATA_SOURCE_KEY"] = key

    baseline = json.loads(BASELINE_PATH.read_text(encoding="utf-8"))
    ns = load_rag_namespace(rag_dir)
    from ai_data_source import fetch_graph_snapshot

    graph = ns["FamilyGraph"]()
    graph.load(fetch_graph_snapshot())
    ns["_family_graph"] = graph
    retriever = ns["HybridRetriever"].model_construct(vector_store=_NoVectorStore(),
                                                      k=ns["VECTOR_K"])

    assert ns["EMBEDDING_MODEL"] == baseline["embedding_model"], "embedding model changed"
    from langchain_huggingface import HuggingFaceEmbeddings
    embeddings = HuggingFaceEmbeddings(model_name=ns["EMBEDDING_MODEL"])

    # (a) lookup: one read-only node call for all questions
    lookup_in = [{"key": it["id"], "embedding": it["embedding"],
                  "ids": [w["id"] for w in it["match_documents_top10"]]}
                 for it in baseline["results"]]
    env = {**os.environ, "PARITY_DATABASE_URL": args.database_url}
    proc = subprocess.run(["node", str(SCRIPT_PATH.with_name("vector-parity-lookup.mjs"))],
                          input=json.dumps(lookup_in), capture_output=True, text=True,
                          encoding="utf-8", env=env)
    assert proc.returncode == 0, f"baseline id lookup failed: {proc.stderr.strip()[:300]}"
    lookup = json.loads(proc.stdout)

    failures: list[str] = []
    overlaps: list[int] = []
    ctx_identical = 0
    pass_a = pass_b = 0
    latencies: list[float] = []
    session = requests.Session()
    for item in baseline["results"]:
        qid, qtext = item["id"], item["question"]
        emb = embeddings.embed_query(qtext)
        emb_drift = max(abs(a - b) for a, b in zip(emb, item["embedding"]))
        t0 = time.perf_counter()
        resp = session.post(f"{args.backend_url}/v1/ai/vector-search",
                            json={"embedding": emb, "k": TOP_K, "filter": {}},
                            headers={"X-AI-Service-Key": key}, timeout=30)
        resp.raise_for_status()
        latencies.append((time.perf_counter() - t0) * 1000)
        got = [r["id"] for r in resp.json()]
        got_sims = sorted((r["similarity"] for r in resp.json()), reverse=True)
        want = item["match_documents_top10"]
        overlap = len(set(got) & {r["id"] for r in want})
        overlaps.append(overlap)
        # (a) baseline ids exist with identical similarity
        sim_by_id = lookup.get(qid, {})
        a_bad = [w["id"] for w in want
                 if w["id"] not in sim_by_id or abs(sim_by_id[w["id"]] - w["similarity"]) > SIM_TOL]
        a_ok = not a_bad
        # (b) exact top-10 dominates the baseline rank by rank
        b_bad = [i for i, w in enumerate(want)
                 if i >= len(got_sims) or got_sims[i] < w["similarity"] - SIM_TOL]
        b_ok = not b_bad
        pass_a += a_ok
        pass_b += b_ok
        if not a_ok:
            failures.append(f"{qid}: (a) {len(a_bad)} baseline ids missing/different similarity")
        if not b_ok:
            failures.append(f"{qid}: (b) ranks below baseline similarity: {b_bad}")

        extractors = {
            "faq": ns["_extract_faq_context"](qtext),
            "special": ns["_extract_special_context"](qtext),
            "relationship": ns["_extract_relationship_context"](qtext),
        }
        docs = retriever._get_relevant_documents(qtext, run_manager=None)
        context_docs = [{"source": d.metadata.get("source"), "type": d.metadata.get("type"),
                         "page_content": d.page_content} for d in docs]
        same_ctx = extractors == item["extractors"] and context_docs == item["context_docs"]
        if same_ctx:
            ctx_identical += 1
        else:
            bad = [k for k in extractors if extractors[k] != item["extractors"].get(k)]
            if context_docs != item["context_docs"]:
                bad.append(f"context_docs({len(context_docs)} vs {len(item['context_docs'])})")
            failures.append(f"{qid}: context differs: {', '.join(bad)}")
        print(f"{qid} [{item['category']}] a={'ok' if a_ok else 'FAIL'} b={'ok' if b_ok else 'FAIL'} "
              f"raw_overlap={overlap}/10 "
              f"context_identical={same_ctx} ctx_docs={len(context_docs)} "
              f"embedding_max_abs_drift={emb_drift:.2e}")

    resolve_ok = 0
    expected = baseline["resolve_person_id"]["expected"]
    for spec in expected:
        resp = session.post(f"{args.ai_url}/api/resolve-person-id", json=spec["request_body"],
                            timeout=30)
        got_id = resp.json().get("id") if resp.ok else None
        ok = resp.status_code == 200 and got_id == spec["expected_id"]
        resolve_ok += ok
        print(f"resolve {spec['full_name']!r} gen={spec['request_body']['generation']} "
              f"-> HTTP {resp.status_code} match={ok}")
        if not ok:
            failures.append(f"resolve {spec['full_name']!r}: HTTP {resp.status_code}, "
                            "unexpected id")

    n = len(baseline["results"])
    lat = sorted(latencies)
    print(f"\nSUMMARY questions={n} a={pass_a}/{n} b={pass_b}/{n} "
          f"raw_overlap_min={min(overlaps)}/10 raw_overlap_mean={sum(overlaps) / n:.2f} "
          f"latency_ms_median={lat[len(lat) // 2]:.1f} latency_ms_max={lat[-1]:.1f} "
          f"context_identical={ctx_identical}/{n} "
          f"resolve={resolve_ok}/{len(expected)} persons={len(graph.persons)}")
    if failures:
        print("FAIL\n  " + "\n  ".join(failures))
        return 1
    print("PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
