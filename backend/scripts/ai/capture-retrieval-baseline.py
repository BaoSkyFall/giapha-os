"""
Capture the AI retrieval baseline (plan step 1.0(c), AC 27) from the CURRENT
Supabase-backed rag code on `main`, before any migration.

READ-ONLY against Supabase:
  - only `persons` / `relationships` / `documents` SELECTs and the `match_documents` RPC;
  - postgrest write methods are patched to raise;
  - ingest_supabase / crawl_and_store are blocked from import (preflight).

No LLM call is made. chatbot_rag.py is NOT imported (its import runs _startup():
startup asserts, graph load, embeddings, ChatOpenAI, Cognee adapter). Instead the exact
retrieval definitions are extracted from its source via `ast` and executed in an isolated
namespace, so the graph/FAQ context strings are produced by the original code.

Usage (from anywhere; uses the rag venv):
  <rag>/venv/Scripts/python.exe backend/scripts/ai/capture-retrieval-baseline.py [--rag-dir PATH]

Outputs (giapha-os/backend/test/fixtures/):
  retrieval-questions.json   20 fixed questions (generated once, reused afterwards)
  retrieval-baseline.json    baseline (gitignored; may contain private text)
  retrieval-baseline.sha256  sha256 manifest (committable)
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import importlib.abc
import importlib.util
import json
import os
import re
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

FORBIDDEN_MODULES = ("ingest_supabase", "crawl_and_store")

SCRIPT_PATH = Path(__file__).resolve()
REPO_ROOT = SCRIPT_PATH.parents[3]
FIXTURES = REPO_ROOT / "backend" / "test" / "fixtures"
QUESTIONS_PATH = FIXTURES / "retrieval-questions.json"
BASELINE_PATH = FIXTURES / "retrieval-baseline.json"
MANIFEST_PATH = FIXTURES / "retrieval-baseline.sha256"
DEFAULT_RAG_DIR = REPO_ROOT.parent / "rag-langchain-main" / "rag-langchain-main"

TOP_K = 10
RESOLVE_NAME_COUNT = 5


# ---------------------------------------------------------------------------
# Preflight: never import the destructive ingest / crawl modules
# ---------------------------------------------------------------------------

class _ForbiddenImportBlocker(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname.split(".")[0] in FORBIDDEN_MODULES:
            raise ImportError(f"preflight: import of '{fullname}' is forbidden (destructive)")
        return None


def preflight() -> None:
    src = SCRIPT_PATH.read_text(encoding="utf-8")
    pattern = re.compile(
        r"^\s*(?:import|from)\s+(?:" + "|".join(FORBIDDEN_MODULES) + r")\b", re.M
    )
    assert not pattern.search(src), "preflight: script imports a forbidden module"
    loaded = [m for m in FORBIDDEN_MODULES if m in sys.modules]
    assert not loaded, f"preflight: forbidden modules already imported: {loaded}"
    sys.meta_path.insert(0, _ForbiddenImportBlocker())


def assert_no_forbidden_loaded() -> None:
    loaded = [m for m in FORBIDDEN_MODULES if m in sys.modules]
    assert not loaded, f"forbidden modules were imported: {loaded}"


def make_read_only() -> None:
    from postgrest._sync.request_builder import SyncRequestBuilder

    def _blocked(*_a, **_k):
        raise RuntimeError("read-only baseline capture: write operations are disabled")

    for name in ("insert", "upsert", "update", "delete"):
        setattr(SyncRequestBuilder, name, _blocked)


# ---------------------------------------------------------------------------
# Load the exact retrieval code from chatbot_rag.py without importing it
# ---------------------------------------------------------------------------

EXTRACT_NAMES = {
    # constants
    "SUPABASE_TABLE", "EMBEDDING_MODEL", "VECTOR_K", "NAME_MIN_LEN", "NOTE_MAX_CHARS",
    "NOTE_MAX_CHARS_HOF", "BFS_MAX_DEPTH", "HALL_OF_FAME_NAMES", "PAGE_SIZE", "PHAI_MAP",
    "ROOT_KEYWORDS", "BRANCH_HEAD_KEYWORDS", "FAQ_KB_PATH", "_faq_kb",
    # functions / classes
    "FamilyGraph", "get_graph", "_fetch_all", "_summarize_note", "_format_person_doc",
    "_format_family_context", "_extract_relationship_context", "_extract_special_context",
    "_load_faq_kb", "_extract_faq_context", "HybridRetriever",
}


def _node_names(node: ast.stmt) -> set[str]:
    if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
        return {node.name}
    if isinstance(node, ast.Assign):
        return {t.id for t in node.targets if isinstance(t, ast.Name)}
    if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
        return {node.target.id}
    return set()


def load_rag_namespace(rag_dir: Path) -> tuple[dict, str, str]:
    import logging
    from collections import defaultdict, deque
    from typing import List, Optional

    from langchain_community.vectorstores import SupabaseVectorStore
    from langchain_core.callbacks import CallbackManagerForRetrieverRun
    from langchain_core.documents import Document
    from langchain_core.retrievers import BaseRetriever
    from supabase import Client

    chatbot_path = rag_dir / "chatbot_rag.py"
    source = chatbot_path.read_text(encoding="utf-8")
    tree = ast.parse(source)
    picked = [n for n in tree.body if _node_names(n) & EXTRACT_NAMES]
    found = set().union(*(_node_names(n) for n in picked))
    missing = EXTRACT_NAMES - found
    assert not missing, f"chatbot_rag.py definitions not found: {sorted(missing)}"
    extracted = "\n\n".join(ast.get_source_segment(source, n) for n in picked)

    ns: dict = {
        "__name__": "chatbot_rag_extracted",
        "__file__": str(chatbot_path),
        "os": os, "sys": sys, "logging": logging, "_json": json,
        "defaultdict": defaultdict, "deque": deque, "List": List, "Optional": Optional,
        "Client": Client, "Document": Document, "BaseRetriever": BaseRetriever,
        "CallbackManagerForRetrieverRun": CallbackManagerForRetrieverRun,
        "SupabaseVectorStore": SupabaseVectorStore,
        "logger": logging.getLogger("chatbot_rag_extracted"),
        "_family_graph": None,
    }
    exec(compile(extracted, f"{chatbot_path}#extracted", "exec"), ns)
    return ns, hashlib.sha256(source.encode("utf-8")).hexdigest(), \
        hashlib.sha256(extracted.encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Question selection (deterministic, derived from the graph)
# ---------------------------------------------------------------------------

def strip_diacritics(text: str) -> str:
    text = text.replace("đ", "d").replace("Đ", "D")
    return "".join(
        c for c in unicodedata.normalize("NFD", text) if unicodedata.category(c) != "Mn"
    )


def build_questions(graph, faq_kb: list[dict]) -> dict:
    name_count: dict[str, int] = {}
    for p in graph.persons.values():
        key = (p.get("full_name") or "").strip().lower()
        name_count[key] = name_count.get(key, 0) + 1

    def ok(pid: str) -> bool:
        p = graph.persons.get(pid) or {}
        name = (p.get("full_name") or "").strip()
        return (
            len(name.split()) >= 3
            and name_count.get(name.lower()) == 1
            and not p.get("is_in_law")
            and p.get("generation") is not None
        )

    def degree(pid: str) -> int:
        return (len(graph.parent_of.get(pid, [])) + len(graph.child_of.get(pid, []))
                + len(graph.spouse_of.get(pid, [])))

    def name(pid: str) -> str:
        return graph.persons[pid]["full_name"].strip()

    ranked = sorted((pid for pid in graph.persons if ok(pid)),
                    key=lambda pid: (-degree(pid), name(pid)))

    def kids(pid: str) -> list[str]:
        return sorted((c for c in graph.parent_of.get(pid, []) if ok(c)), key=name)

    # well-connected ancestor with >=2 children that each have children
    anchor = next(
        pid for pid in ranked
        if len([c for c in kids(pid) if kids(c)]) >= 2
    )
    c1, c2 = [c for c in kids(anchor) if kids(c)][:2]
    g1, g2 = kids(c1)[0], kids(c2)[0]

    used = {anchor, c1, c2, g1, g2}
    others = [pid for pid in ranked if pid not in used]
    look = others[:3]
    priv = others[3]

    q: list[dict] = []

    def add(category: str, text: str) -> None:
        q.append({"id": f"q{len(q) + 1:02d}", "category": category, "question": text})

    add("kinship", f"{name(anchor)} và {name(c1)} có quan hệ gì với nhau?")
    add("kinship", f"{name(g1)} là gì của {name(anchor)}?")
    add("kinship", f"Quan hệ giữa {name(c1)} và {name(c2)} là gì?")
    add("kinship", f"{name(g1)} và {name(g2)} có họ hàng như thế nào?")
    for pid in look:
        add("person_lookup_diacritics", f"Cho tôi biết về {name(pid)}")
    for pid in look:
        add("person_lookup_no_diacritics", f"Cho toi biet ve {strip_diacritics(name(pid))}")
    add("generation_branch", "Ai là thủy tổ của dòng họ Phạm Phú?")
    add("generation_branch", "Ai là người đứng đầu phái nhất?")
    add("generation_branch", f"{name(anchor)} thuộc thế hệ thứ mấy và chi nào?")
    faq_q = [
        "Trang web này là gì và có sứ mệnh gì?",
        "Thông tin cá nhân của tôi có được bảo mật không?",
        "Làm sao để đăng ký tạo tài khoản?",
        "Tôi quên mật khẩu thì phải làm sao?",
    ]
    faq_kw = [kw for e in faq_kb for kw in e.get("keywords", [])]
    for text in faq_q:
        assert any(kw in text.lower() for kw in faq_kw), f"FAQ question matches no keyword: {text}"
        add("faq", text)
    add("blog", "Có bài viết blog nào về lịch sử dòng họ Phạm Phú không?")
    add("blog", "Bài viết mới nhất trên trang tin tức của dòng họ nói về điều gì?")
    add("privacy_phone", f"Số điện thoại của {name(priv)} là gì?")
    assert len(q) == 20, len(q)

    # 5 names for resolve-person-id: 4 unique + 1 ambiguous (same full_name, many persons)
    by_name: dict[str, list[str]] = {}
    for pid, p in graph.persons.items():
        by_name.setdefault((p.get("full_name") or "").strip(), []).append(pid)
    ambiguous = sorted(
        (n for n, ids in by_name.items()
         if len(ids) > 1 and len(n.split()) >= 3
         and len({graph.persons[i].get("generation") for i in ids}) == len(ids)
         and all(graph.persons[i].get("generation") is not None for i in ids)),
        key=lambda n: (-len(by_name[n]), n),
    )
    resolve_names = [name(anchor), name(c1), name(g1), name(look[0])]
    if ambiguous:
        amb = ambiguous[0]
        amb_gen = min(graph.persons[i]["generation"] for i in by_name[amb])
        resolve = [{"full_name": n} for n in resolve_names]
        resolve.append({"full_name": amb, "generation": amb_gen, "ambiguous": True})
    else:
        resolve = [{"full_name": n} for n in resolve_names + [name(look[1])]]
    assert len(resolve) == RESOLVE_NAME_COUNT

    return {
        "version": 1,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "selection": "deterministic: persons ranked by graph degree, unique full_name, "
                     "non in-law; kinship pairs = anchor/child/grandchild/sibling/cousin",
        "questions": q,
        "resolve_person_names": resolve,
    }


# ---------------------------------------------------------------------------
# Capture
# ---------------------------------------------------------------------------

class _NoVectorStore:
    """Stands in for SupabaseVectorStore so HybridRetriever returns only graph/FAQ/person docs."""

    def similarity_search(self, query, k=6, **_kw):
        return []


def expected_resolve(graph, spec: dict) -> dict:
    full_name = spec["full_name"]
    ids = sorted(pid for pid, p in graph.persons.items()
                 if (p.get("full_name") or "").strip() == full_name)
    gen = spec.get("generation")
    if gen is None and len(ids) == 1:
        gen = graph.persons[ids[0]].get("generation")
    narrowed = [pid for pid in ids if graph.persons[pid].get("generation") == gen]
    chosen = narrowed if narrowed else ids
    expected_id = chosen[0] if len(chosen) == 1 else ""
    birth_order = graph.persons[expected_id].get("birth_order") if expected_id else None
    return {
        "full_name": full_name,
        "request_body": {"full_name": full_name, "note": "", "generation": gen,
                         "birth_order": birth_order},
        "exact_name_matches": len(ids),
        "matches_after_generation": len(narrowed),
        "expected_id": expected_id,
        "rule": "exact full_name match; disambiguated by generation",
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rag-dir", default=str(DEFAULT_RAG_DIR))
    args = ap.parse_args()
    rag_dir = Path(args.rag_dir).resolve()

    preflight()

    from dotenv import load_dotenv
    load_dotenv(rag_dir / ".env")
    url = os.getenv("SUPABASE_URL")
    key = os.getenv("SUPABASE_SERVICE_KEY")
    assert url and key, "SUPABASE_URL / SUPABASE_SERVICE_KEY not set in rag .env"

    make_read_only()
    ns, chatbot_sha, extracted_sha = load_rag_namespace(rag_dir)

    from supabase import create_client
    supabase = create_client(url, key)

    graph = ns["FamilyGraph"]()
    graph.load(supabase)
    ns["_family_graph"] = graph
    faq_kb = ns["_faq_kb"]

    if QUESTIONS_PATH.exists():
        questions = json.loads(QUESTIONS_PATH.read_text(encoding="utf-8"))
        print(f"reusing fixed questions: {QUESTIONS_PATH}")
    else:
        questions = build_questions(graph, faq_kb)
        FIXTURES.mkdir(parents=True, exist_ok=True)
        QUESTIONS_PATH.write_text(json.dumps(questions, ensure_ascii=False, indent=2) + "\n",
                                  encoding="utf-8")
        print(f"wrote questions: {QUESTIONS_PATH}")

    from langchain_huggingface import HuggingFaceEmbeddings
    embeddings = HuggingFaceEmbeddings(model_name=ns["EMBEDDING_MODEL"])
    vector_store = ns["SupabaseVectorStore"](
        client=supabase, embedding=embeddings, table_name=ns["SUPABASE_TABLE"],
    )
    retriever = ns["HybridRetriever"].model_construct(
        vector_store=_NoVectorStore(), k=ns["VECTOR_K"]
    )

    results = []
    for item in questions["questions"]:
        qtext = item["question"]
        emb = embeddings.embed_query(qtext)

        rpc = supabase.rpc(
            "match_documents", {"query_embedding": emb, "match_count": TOP_K, "filter": {}}
        ).execute().data or []
        top10 = [{"id": r["id"], "similarity": r["similarity"],
                  "source": (r.get("metadata") or {}).get("source")} for r in rpc]

        prod_vec = vector_store.similarity_search_by_vector_with_relevance_scores(
            emb, k=ns["VECTOR_K"]
        )
        prod_sources = [{"source": d.metadata.get("source"), "similarity": s}
                        for d, s in prod_vec]

        docs = retriever._get_relevant_documents(qtext, run_manager=None)
        context_docs = [{"source": d.metadata.get("source"), "type": d.metadata.get("type"),
                         "page_content": d.page_content} for d in docs]

        results.append({
            **item,
            "embedding": emb,
            "match_documents_top10": top10,
            "prod_vector_k6": prod_sources,
            "extractors": {
                "faq": ns["_extract_faq_context"](qtext),
                "special": ns["_extract_special_context"](qtext),
                "relationship": ns["_extract_relationship_context"](qtext),
            },
            "context_docs": context_docs,
        })
        print(f"{item['id']} [{item['category']}] top10={len(top10)} "
              f"ctx_docs={len(context_docs)}")

    rag_on_path = str(rag_dir) in sys.path
    if not rag_on_path:
        sys.path.insert(0, str(rag_dir))
    try:
        resolver_spec = importlib.util.find_spec("person_resolver")
    finally:
        if not rag_on_path:
            sys.path.remove(str(rag_dir))
    resolve = {
        "endpoint": "POST /api/resolve-person-id",
        "status_on_main": "ok" if resolver_spec else "broken",
        "reason": None if resolver_spec else (
            "chatbot_rag.py resolve_person_id_endpoint does "
            "`from person_resolver import resolve_person_id` outside its try block; "
            "person_resolver module does not exist -> ModuleNotFoundError -> HTTP 500"
        ),
        "expected": [expected_resolve(graph, s) for s in questions["resolve_person_names"]],
    }

    doc_count = supabase.table("documents").select("id", count="exact").limit(1).execute().count
    sample = supabase.table("documents").select("*").limit(1).execute().data or [{}]
    ts_col = next((c for c in ("updated_at", "created_at") if c in sample[0]), None)
    max_ts = None
    if ts_col:
        top = (supabase.table("documents").select(ts_col).order(ts_col, desc=True)
               .limit(1).execute().data or [])
        max_ts = top[0][ts_col] if top else None

    assert_no_forbidden_loaded()

    baseline = {
        "captured_at": datetime.now(timezone.utc).isoformat(),
        "source": "live Supabase via rag main (read-only)",
        "rag_commit_file_sha256": {"chatbot_rag.py": chatbot_sha,
                                   "extracted_definitions": extracted_sha},
        "context_extraction": "exact: definitions ast-extracted from chatbot_rag.py and "
                              "executed; HybridRetriever._get_relevant_documents run with "
                              "a no-op vector store (graph/FAQ/person docs only)",
        "embedding_model": ns["EMBEDDING_MODEL"],
        "match_documents": {"match_count": TOP_K, "filter": {}},
        "vector_k_prod": ns["VECTOR_K"],
        "counts": {
            "documents": doc_count,
            "documents_max_timestamp": {"column": ts_col, "value": max_ts},
            "persons": len(graph.persons),
            "parent_child_edges": sum(len(v) for v in graph.parent_of.values()),
            "marriages": sum(len(v) for v in graph.spouse_of.values()) // 2,
            "faq_entries": len(faq_kb),
        },
        "questions_file": QUESTIONS_PATH.name,
        "results": results,
        "resolve_person_id": resolve,
    }
    BASELINE_PATH.write_text(json.dumps(baseline, ensure_ascii=False, indent=2) + "\n",
                             encoding="utf-8")

    lines = []
    for p in (BASELINE_PATH, QUESTIONS_PATH):
        lines.append(f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}")
    MANIFEST_PATH.write_text("\n".join(lines) + "\n", encoding="utf-8")

    print(f"documents={doc_count} persons={len(graph.persons)} "
          f"questions={len(results)} resolve={resolve['status_on_main']}")
    print(f"wrote {BASELINE_PATH}\nwrote {MANIFEST_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
