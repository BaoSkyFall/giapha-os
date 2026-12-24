"""
AI startup recovery (plan 7.9, AC 30):
  backend down -> start AI -> /health data_source != "db"
  -> start backend -> /health data_source == "db" within 60 s.

The script owns both processes: it starts an AI instance and a backend instance on spare ports
(default AI :5002, backend :4200 on DATABASE_URL_E2E, falling back to DATABASE_URL) and stops
exactly those process trees at the end. Requires `cargo build --release` (runs target/release/giapha-backend).
Keys come from the environment or backend/.env and are never printed.

Usage: <rag>/venv/Scripts/python.exe backend/scripts/ai/ai-startup-recovery.py
           [--ai-port 5002] [--backend-port 4200]
"""

from __future__ import annotations

import argparse
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[2]
DEFAULT_RAG_DIR = BACKEND_DIR.parent.parent / "rag-langchain-main" / "rag-langchain-main"
RECOVERY_DEADLINE_S = 60
AI_BOOT_DEADLINE_S = 240


def port_open(port: int) -> bool:
    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


def stop_tree(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True)
    else:
        proc.terminate()
    proc.wait(timeout=30)


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--rag-dir", default=str(DEFAULT_RAG_DIR))
    ap.add_argument("--ai-port", type=int, default=5002)
    ap.add_argument("--backend-port", type=int, default=4200)
    args = ap.parse_args()
    rag_dir = Path(args.rag_dir).resolve()

    import requests
    from dotenv import dotenv_values

    benv = dotenv_values(BACKEND_DIR / ".env")
    service_key = os.getenv("AI_DATA_SOURCE_KEY") or benv.get("AI_SNAPSHOT_SERVICE_KEY")
    admin_key = os.getenv("ADMIN_API_KEY") or benv.get("AI_ADMIN_API_KEY")
    db_url = benv.get("DATABASE_URL_E2E") or benv.get("DATABASE_URL")
    assert service_key and admin_key and db_url, "backend/.env lacks AI keys or DATABASE_URL"
    for port in (args.ai_port, args.backend_port):
        assert not port_open(port), f"port {port} is busy"

    backend_url = f"http://localhost:{args.backend_port}"
    ai_url = f"http://localhost:{args.ai_port}"
    python = next(p for p in (rag_dir / "venv" / "Scripts" / "python.exe",
                              rag_dir / "venv" / "bin" / "python") if p.exists())
    logs = BACKEND_DIR / ".reports"
    logs.mkdir(exist_ok=True)

    ai_env = {**os.environ, "PORT": str(args.ai_port), "AI_DATA_SOURCE_URL": backend_url,
              "AI_DATA_SOURCE_KEY": service_key, "ADMIN_API_KEY": admin_key,
              "PYTHONIOENCODING": "utf-8"}
    be_env = {**os.environ, "PORT": str(args.backend_port), "DATABASE_URL": db_url,
              "AI_SERVICE_URL": ai_url}

    def health() -> dict | None:
        try:
            r = requests.get(f"{ai_url}/health", timeout=5)
            return r.json() if r.ok else None
        except requests.RequestException:
            return None

    procs: list[subprocess.Popen] = []
    failures: list[str] = []
    try:
        with open(logs / "startup-recovery-ai.log", "wb") as ai_log:
            procs.append(subprocess.Popen([str(python), "chatbot_rag.py"], cwd=rag_dir,
                                          env=ai_env, stdout=ai_log, stderr=subprocess.STDOUT))
        t = time.monotonic()
        h = None
        while time.monotonic() - t < AI_BOOT_DEADLINE_S and h is None:
            time.sleep(2)
            h = health()
        assert h is not None, "AI did not start"
        print(f"AI up with backend down: data_source={h['data_source']} persons={h['persons']} "
              f"status={h['status']}")
        if h["data_source"] == "db":
            failures.append("AI reported data_source=db while the backend was down")

        with open(logs / "startup-recovery-backend.log", "wb") as be_log:
            procs.append(subprocess.Popen([os.path.join(BACKEND_DIR, "target", "release", "giapha-backend")], cwd=BACKEND_DIR, env=be_env,
                                          stdout=be_log, stderr=subprocess.STDOUT))
        t0 = time.monotonic()
        recovered = None
        while time.monotonic() - t0 <= RECOVERY_DEADLINE_S:
            h = health()
            if h and h["data_source"] == "db":
                recovered = time.monotonic() - t0
                break
            time.sleep(1)
        print(f"after backend start: data_source={h and h['data_source']} "
              f"persons={h and h['persons']} recovered_in="
              f"{'%.1fs' % recovered if recovered is not None else 'TIMEOUT'} "
              f"(limit {RECOVERY_DEADLINE_S}s)")
        if recovered is None:
            failures.append("AI did not recover within 60s")
    finally:
        for p in reversed(procs):
            stop_tree(p)

    if failures:
        print("FAIL\n  " + "\n  ".join(failures))
        return 1
    print("PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
