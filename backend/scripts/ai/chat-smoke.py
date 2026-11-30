"""
AC 28: POST {ai}/chat for the 20 baseline questions -> HTTP 200 with a non-empty answer.
Needs the LLM proxy configured in the rag .env. Prints status/answer length only (no answers).

Usage: <rag>/venv/Scripts/python.exe backend/scripts/ai/chat-smoke.py [--ai-url URL]
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

QUESTIONS = Path(__file__).resolve().parents[2] / "test" / "fixtures" / "retrieval-questions.json"


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--ai-url", default="http://localhost:5000")
    ap.add_argument("--rag-dir", default=None)  # accepted for run-rag-python.mjs
    args = ap.parse_args()
    import requests

    questions = json.loads(QUESTIONS.read_text(encoding="utf-8"))["questions"]
    ok = 0
    for q in questions:
        started = time.perf_counter()
        try:
            resp = requests.post(f"{args.ai_url}/chat", json={"question": q["question"]},
                                 timeout=180)
            status = resp.status_code
            body = resp.json() if resp.headers.get("content-type", "").startswith(
                "application/json") else {}
        except requests.RequestException as e:
            status, body = type(e).__name__, {}
        answer = (body.get("answer") or "").strip()
        passed = status == 200 and bool(answer)
        ok += passed
        print(f"{q['id']} status={status} answer_chars={len(answer)} "
              f"sources={len(body.get('sources') or [])} "
              f"{time.perf_counter() - started:.1f}s {'ok' if passed else 'FAIL'}")
    print(f"\nSUMMARY chat_ok={ok}/{len(questions)}")
    print("PASS" if ok == len(questions) else "FAIL")
    return 0 if ok == len(questions) else 1


if __name__ == "__main__":
    sys.exit(main())
