"""Shared by the live-lane fixture scripts beside this file. Each runs the REAL backend route of one worktree, offline,
and records what it answered, so a gateway test holds its client to the backend's own words.

Run one (no network, no database, no listening socket; DATABASE_URL must be unset):

    env -u DATABASE_URL PYTHONDONTWRITEBYTECODE=1 \
      PYTHONPATH=<network guard dir>:<backend worktree> \
      <the backend's python> scripts/fixtures/<script>.py <backend worktree>

<network guard dir> holds a sitecustomize.py that refuses every socket connect (the run below checks it is loaded).

A worktree with uncommitted work is never read: export its commit (git archive HEAD) to a scratch folder, put that folder
on PYTHONPATH and name both: <script>.py <exported folder> <backend worktree>. Every source file is checked, byte for
byte, against the commit that is recorded.

The route is mounted on a bare app with the backend's real error middleware and called in process (httpx.ASGITransport).
Stubbed, and only these: the caller's key (get_agent_context, _is_service_caller) and, per script, the statements or the
model calls named in its own docstring. Invented names only.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import socket
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Sequence

OUT_DIR = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "liveLane"


def worktree() -> Path:
    """The backend worktree named on the command line; refuses a run that could reach anything."""
    if "DATABASE_URL" in os.environ:
        raise SystemExit("DATABASE_URL must be unset")
    if getattr(socket.socket.connect, "__module__", "") != "sitecustomize":
        raise SystemExit("the network guard is not loaded (PYTHONPATH)")
    if len(sys.argv) not in (2, 3):
        raise SystemExit("usage: <script> <backend code> [<backend worktree it was exported from>]")
    root = Path(sys.argv[1]).resolve()
    if str(root) not in sys.path:
        raise SystemExit("the backend worktree is not on PYTHONPATH")
    return root


def _git(root: Path, *args: str) -> bytes:
    return subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True).stdout


def source_of(root: Path, files: Sequence[str]) -> Dict[str, Any]:
    """The commit the answers came from and the sha256 of each file that made them, as committed."""
    repo = Path(sys.argv[2]).resolve() if len(sys.argv) == 3 else root
    commit = _git(repo, "rev-parse", "HEAD").decode("ascii").strip()
    for f in files:
        if _git(repo, "show", f"{commit}:{f}") != (root / f).read_bytes():
            raise SystemExit("a source file differs from its commit")
    return {"repository": "pivota-backend", "commit": commit,
            "files": {f: hashlib.sha256((root / f).read_bytes()).hexdigest() for f in files}}


def client_app(router: Any) -> Any:
    from fastapi import FastAPI

    from middleware.error_handler import ErrorHandlerMiddleware
    from routes import agent_auth

    async def service_caller(_key: Any) -> bool:
        return True

    async def context() -> Any:
        return object()

    app = FastAPI()
    app.add_middleware(ErrorHandlerMiddleware)
    app.include_router(router)
    app.dependency_overrides[agent_auth.get_agent_context] = context
    agent_auth._is_service_caller = service_caller
    return app


def post(app: Any, path: str, body: Any) -> Dict[str, Any]:
    import httpx

    async def go() -> Dict[str, Any]:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://in-process.invalid") as client:
            res = await client.post(path, content=json.dumps(body).encode("utf-8"), headers={"content-type": "application/json"})
            return {"status": res.status_code, "body": res.json()}

    answer = asyncio.run(go())
    # The middleware's own request id and time differ on every run; nothing reads them.
    if isinstance(answer["body"], dict):
        answer["body"].pop("metadata", None)
    return answer


def get(app: Any, path: str) -> Dict[str, Any]:
    import httpx

    async def go() -> Dict[str, Any]:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://in-process.invalid") as client:
            res = await client.get(path)
            return {"status": res.status_code, "body": res.json()}

    answer = asyncio.run(go())
    if isinstance(answer["body"], dict):
        answer["body"].pop("metadata", None)
    return answer


def write(name: str, *, about: str, script: str, source: Dict[str, Any], cases: List[Dict[str, Any]]) -> None:
    canonical = json.dumps(cases, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    doc = {"about": about, "generated_by": f"scripts/fixtures/{script}", "source": source,
           "cases_sha256": hashlib.sha256(canonical.encode("ascii")).hexdigest(), "cases": cases}
    text = json.dumps(doc, indent=1, sort_keys=True, ensure_ascii=True) + "\n"
    (OUT_DIR / name).write_text(text, encoding="ascii")
    print(f"{name}: {len(cases)} cases, file sha256 {hashlib.sha256(text.encode('ascii')).hexdigest()}")
