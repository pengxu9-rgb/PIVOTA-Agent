"""Single-purpose, protected main squash. No CLI parameters or generic configuration writer."""

import base64
import copy
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
from contextvars import ContextVar
from pathlib import Path

REPO = "pengxu9-rgb/PIVOTA-Agent"
SERVICE = "gateway"
EVENT = "workflow_run"
ACTIONS = ["rank", "rank-with-titles", "withdraw"]
# Both ranking modes mount the private scope used by the preview cart guard.
# Pin the authenticated request and outgoing header paths alongside ranking.
REVIEWED = {
    "mcp-server/src/commerceToolSurface.js": "1d812cf9fa45e9d6654890be3e1e511b2db49cf900a27289224939ec95506d1f",
    "mcp-server/src/globalCatalogServeDoor.js": "d3aa9fae1fe1552a19dfd80eaa3185a9f4ca8979687e2ce66c21c17d3793ff3e",
    "mcp-server/src/hostedDiscoveryRank.js": "0c2bf1637a959ff00e0257bac7dc374d12025cdcd9da1e76ebd1b0714d73f029",
    "mcp-server/src/hostedPrimaryModel.js": "87cbbdab0f35db6f636f3994c91078ec7bb0adcb4d1b28956d72a47b06da89de",
    "mcp-server/src/hostedRankScope.js": "9449c392db4ea8eaf138b3aed629bb23a595d5978c8864b8fccada02daf7b84e",
    "src/config/sandbox.js": "2a3a25ffcdf1fb907dc0cfe7fc1645bc76ac4cf27cf1503498cf47e790aedb87",
    "src/server.js": "142a206161a0e81d38dbade5ff1cd1140939d9ddff194035bf93958130b6b06e",
    "src/services/agentPurchaseCreateClient.js": "53d932caafebae97ac49664e6fa0ff81a4be0698f34289f532df51ccb2ada4a4",
    "src/services/hostedPrimaryEvidence.js": "285eb9e1db3298a3393425ae36f73f87c2658c14317a378478bfa8bc83856f8e",
    "src/services/mcpPurchaseIdentity.js": "626500abc31318755769163f0633b5f4132696f0b051bbfd5971ca7a3b44a1ea",
    "src/services/recallProjection.js": "623c6ebedde4d6c7d357250950d88df93fe395679825b6592adb4e924bfb1ab5",
}
MARKER = "scripts/ops/merchpaz-request.json"
LOCATION = ("--project=pivota-prod", "--region=us-west1")
ORIGINAL = "gateway-00597-r4x"
# The first workflow step records monotonic seconds on this same Linux runner.
# Restore can consume two 120s routes, one 180s update, nine 60s describes
# and one 60s health probe. Leave scheduling and teardown slack as well.
JOB_MINUTES = 105
ROLLBACK_SECONDS = 20 * 60
FINISH_SECONDS = 5 * 60
RESTORING = ContextVar("restoring", default=False)
START = 1798291542
END = START + 604800
SCOPE = "SHOPIFY_HOSTED_TRIAL_SCOPE_JSON"
GRANT = "AGENPAZ_SHOPIFY_SELECTED_US_PREVIEW_GRANT_JSON"
MODE = "AGENPAZ_SHOPIFY_SELECTED_US_URL_ENABLED"
HOST = "SHOPIFY_GLOBAL_CATALOG_HOSTED_"
ACCURACY = HOST + "ACCURACY_AGENT_ID"
RANK = (HOST + "RANK", HOST + "DISCOVERY_RANK", HOST + "PRIMARY_TITLE")
IDENTITY = ("MCP_PURCHASE_AGENT_ID", "MCP_PURCHASE_CLIENT_ID", "MCP_PURCHASE_ISSUER")
REGISTRY = (
    "MCP_CATALOG_OAUTH_TESTERS_ONLY",
    "MCP_CATALOG_TESTERS_JSON",
    "MCP_CATALOG_OAUTH_CLIENT_IDS",
    HOST + "AGENT_IDS",
    *IDENTITY,
)
TRANSIENT = {
    "client.knative.dev/user-image",
    "run.googleapis.com/client-name",
    "run.googleapis.com/client-version",
    "run.googleapis.com/operation-id",
    "serving.knative.dev/creator",
    "serving.knative.dev/lastModifier",
    "run.googleapis.com/creator",
    "run.googleapis.com/lastModifier",
}


class Hold(Exception):
    """Only fixed diagnostics may cross the log boundary."""


def need(condition, message):
    if not condition:
        raise Hold(message)


def budget(seconds=0):
    raw = os.getenv("MERCHPAZ_STARTED", "")
    need(re.fullmatch("[0-9]{1,12}", raw), "missing or invalid runner clock")
    elapsed = time.monotonic() - int(raw)
    reserve = 0 if RESTORING.get() else ROLLBACK_SECONDS
    need(
        0 <= elapsed and elapsed + seconds + reserve + FINISH_SECONDS < JOB_MINUTES * 60,
        "insufficient job budget",
    )


def run(*args, timeout=60, extra=None):
    # Even a slow policy or readiness read must leave time for compensation.
    budget(timeout)
    env = os.environ.copy()
    if args[0] != "gh":
        env.pop("GH_TOKEN", None)
    r = subprocess.run(
        args, capture_output=True, timeout=timeout, env={**env, **(extra or {})}, check=True, text=True
    )
    return r.stdout.strip()


def api(path):
    return json.loads(run("gh", "api", "--hostname", "github.com", "--method", "GET", f"repos/{REPO}/{path}"))


def current(sha):
    ref = api("branches/main")
    need(
        ref["name"] == "main" and ref["protected"] is True and ref["commit"]["sha"] == sha,
        "main moved or unprotected",
    )


def parse(raw, parent):
    need(len(raw) < 512, "oversized request")
    req = json.loads(raw)
    need(
        isinstance(req, dict) and req.get("action") in ACTIONS and req.get("base") == parent,
        "wrong action or base",
    )
    expected = {"action": req["action"], "base": parent, "trial": "original-20261226"}
    need(
        raw == json.dumps(expected, separators=(",", ":"), sort_keys=True).encode() + b"\n",
        "noncanonical request",
    )
    return req["action"]


def previous(parent, action):
    if action == "withdraw":
        return
    prior = None
    if run("git", "ls-tree", parent, "--", MARKER):
        old = api(f"contents/{MARKER}?ref={parent}")
        need(old["type"] == "file" and old["encoding"] == "base64", "unexpected prior marker")
        raw = base64.b64decode(old["content"])
        prior = parse(raw, json.loads(raw)["base"])
    need(prior is None, "replayed or withdrawn trial")


def provenance():
    env = os.environ
    sha = env["DEPLOY_SHA"]
    need(
        re.fullmatch("[a-f0-9]{40}", sha)
        and env["GITHUB_ACTIONS"] == "true"
        and env["GITHUB_EVENT_NAME"] == EVENT
        and env["SOURCE_EVENT"] == "push"
        and env["GITHUB_REPOSITORY"] == env["SOURCE_REPO"] == REPO
        and env["GITHUB_REF"] == "refs/heads/main"
        and env["GITHUB_REF_PROTECTED"] == "true"
        and env["SOURCE_BRANCH"] == "main"
        and env["GITHUB_RUN_ATTEMPT"] == env["SOURCE_ATTEMPT"] == "1"
        and env["GITHUB_SHA"] == env["SOURCE_SHA"] == sha == run("git", "rev-parse", "HEAD"),
        "untrusted event",
    )
    parent = run("git", "show", "-s", "--format=%P", sha)
    need(
        re.fullmatch("[a-f0-9]{40}", parent) and (EVENT != "push" or env["SOURCE_BEFORE"] == parent),
        "not a single main squash",
    )
    need(
        run("git", "diff", "--no-renames", "--name-only", "-z", parent, sha) == MARKER + "\0"
        and run("git", "ls-tree", sha, "--", MARKER).startswith("100644 blob "),
        "request must be the only file",
    )
    need(run("git", "hash-object", MARKER) == run("git", "rev-parse", "HEAD:" + MARKER), "dirty marker")
    action = parse(Path(MARKER).read_bytes(), parent)
    previous(parent, action)
    current(sha)
    (pr,) = api(f"commits/{sha}/pulls")
    head = pr["head"]
    need(
        pr["state"] == "closed"
        and pr["merged_at"]
        and pr["merge_commit_sha"] == sha
        and pr["base"]["ref"] == "main"
        and head["repo"]["full_name"] == pr["base"]["repo"]["full_name"] == REPO
        and re.fullmatch("[a-f0-9]{40}", head["sha"]),
        "missing merged PR",
    )
    commit = api("commits/" + head["sha"])
    need(
        commit["sha"] == head["sha"]
        and [p["sha"] for p in commit["parents"]] == [parent]
        and commit["commit"]["tree"]["sha"] == run("git", "rev-parse", "HEAD^{tree}"),
        "unreviewed tree or base",
    )
    if action != "withdraw":
        for path, fingerprint in REVIEWED.items():
            need(
                hashlib.sha256(Path(path).read_bytes()).hexdigest() == fingerprint,
                "reviewed code missing or changed",
            )
    return sha, action


def describe(kind, name):
    return json.loads(run("gcloud", "run", kind, "describe", name, *LOCATION, "--format=json"))


def ready(obj):
    need([c["status"] for c in obj["status"]["conditions"] if c["type"] == "Ready"] == ["True"], "not ready")


def settings(rev):
    (container,) = rev["spec"]["containers"]
    entries = container["env"]
    result = {e["name"]: e for e in entries}
    need(len(entries) == len(result), "ambiguous settings")
    return result


def value(env, key):
    item = env.get(key, {"value": ""})
    need("valueFrom" not in item and isinstance(item.get("value", ""), str), "cannot verify private policy")
    return item.get("value", "")


def disabled(env, *names):
    return all(value(env, k).strip().lower() in ("", "0", "false", "off", "no") for k in names)


def serving(service, sha=None):
    info = describe("services", service)
    ready(info)
    st = info["status"]
    name = st["latestReadyRevisionName"]
    live = [t for t in st["traffic"] if t.get("percent")]
    need(
        name.startswith(service + "-")
        and name == st["latestCreatedRevisionName"]
        and len(live) == 1
        and live[0]["revisionName"] == name
        and live[0]["percent"] == 100
        and live[0].get("latestRevision") is True
        and not any(t.get("tag") for t in st["traffic"]),
        "unstable traffic",
    )
    rev = describe("revisions", name)
    ready(rev)
    need(
        settings(info["spec"]["template"]) == settings(rev), "service template diverged from serving revision"
    )
    need(
        rev["metadata"]["name"] == name and (sha is None or value(settings(rev), "PIVOTA_COMMIT_SHA") == sha),
        "serving identity mismatch",
    )
    return rev


def identity(web, gateway):
    original = settings(describe("revisions", ORIGINAL))
    need(
        all(value(gateway, k) and value(gateway, k) == value(original, k) for k in REGISTRY),
        "enrollment changed",
    )
    need(
        all(value(web, k) == value(gateway, k) for k in IDENTITY[:2])
        and value(web, "MCP_OAUTH_AS_ENABLED") == "1"
        and value(web, "MCP_OAUTH_AS_ISSUER").strip().rstrip("/") == value(gateway, "MCP_PURCHASE_ISSUER")
        and value(web, "MCP_PURCHASE_OAUTH_ENABLED") == value(gateway, "MCP_PURCHASE_OAUTH_ENABLED") == "1"
        and value(gateway, "MCP_OAUTH_ENABLED") == value(gateway, "MCP_CATALOG_OAUTH_TESTERS_ONLY") == "1"
        and value(gateway, "MCP_PURCHASE_CLIENT_ID") == value(gateway, "MCP_CATALOG_OAUTH_CLIENT_IDS"),
        "not the original OAuth path",
    )
    registry = value(gateway, "MCP_CATALOG_TESTERS_JSON")
    ((digest, start, end, allowed),) = json.loads(registry)
    need(
        re.fullmatch("[0-9a-f]{64}", digest)
        and type(start) is int
        and type(end) is int
        and (start, end) == (START, END)
        and allowed is True
        and START <= time.time() < END,
        "not the original active window",
    )
    agent = value(gateway, "MCP_PURCHASE_AGENT_ID")
    need(
        re.fullmatch("[A-Za-z0-9_-]{1,128}", agent) and agent == value(gateway, HOST + "AGENT_IDS"),
        "ambiguous hosted agent",
    )
    for field in (
        "SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS",
        "SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS",
        "MCP_FEDERATED_DISCOVERY_AGENT_IDS",
        "RECALL_SERVE_AGENT_IDS",
    ):
        need(
            not {agent, "*", "mcp_oauth"}.intersection(x.strip() for x in value(gateway, field).split(",")),
            "conflicting route",
        )
    need(
        disabled(web, "STOREFRONT_READ_PRICE_WRITEBACK")
        and disabled(
            gateway,
            "SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED",
            "SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED",
            HOST + "STORE_READ",
            HOST + "TRANSACTION",
            HOST + "MODEL_GUARD",
            "SEARCH_PRIMARY_TITLE_EVIDENCE",
        ),
        "conflicting global settings",
    )
    # Only a fully disabled peer or the same narrowly scoped trial may coexist.
    need(
        off("web", web)
        or (value(web, MODE) == "preview" and web.get(GRANT) == ref(GRANT) and web.get(SCOPE) == ref(SCOPE)),
        "unrecognized preview settings",
    )
    need(
        off("gateway", gateway)
        or (
            gateway.get(SCOPE) == ref(SCOPE)
            and value(gateway, ACCURACY) == agent
            and all(value(gateway, k) == "1" for k in RANK[:2])
            and (disabled(gateway, RANK[2]) or value(gateway, RANK[2]) == "1")
        ),
        "unrecognized ranking settings",
    )
    return agent


def ref(key):
    return {"name": key, "valueFrom": {"secretKeyRef": {"name": key, "key": "1"}}}


def off(service, env):
    if service == "web":
        return disabled(env, MODE) and GRANT not in env and SCOPE not in env
    return SCOPE not in env and disabled(env, *RANK) and not value(env, ACCURACY)


def health(sha, query=""):
    host = "api" if SERVICE == "web" else "gateway"
    h = json.loads(run("curl", "-qfsS", "--max-time", "12", f"https://{host}.pivota.cc/health{query}"))
    if SERVICE == "web":
        ok = (
            h["status"] == "ok"
            and h["db_ok"] is True
            and h["missing_columns_count"] == 0
            and h["version"]["full_sha"] == sha
        )
    else:
        ok = h["ok"] is True and h["required_routes_ok"] is True and h["version"]["commit"] == sha[:12]
    need(ok, "health check failed")


def plan(action, env, agent):
    # Only references to separately verified immutable approvals. Never mount latest.
    if action == "withdraw":
        need(SCOPE not in env or env[SCOPE] == ref(SCOPE), "unexpected trial reference")
        need(all(disabled(env, k) or value(env, k) == "1" for k in RANK), "unknown ranking mode")
        # The current registry and hosted IDs can change together. A selector
        # belongs to this trial only if the pinned original revision confirms it,
        # independent of whether the enrollment still exists or has expired.
        selector = value(env, ACCURACY)
        if selector:
            approval = describe("revisions", ORIGINAL)
            pinned = settings(approval)
            need(
                approval["metadata"]["name"] == ORIGINAL
                and re.fullmatch("[A-Za-z0-9_-]{1,128}", selector)
                and selector == value(pinned, "MCP_PURCHASE_AGENT_ID") == value(pinned, HOST + "AGENT_IDS"),
                "unknown trial owner",
            )
        need(SCOPE in env or selector, "missing trial ownership")
        return {
            k: None
            for k in (*RANK, ACCURACY, SCOPE)
            if k in env and (k in (SCOPE, ACCURACY) or not disabled(env, k))
        }
    need(off(SERVICE, env), "withdraw the previous trial first")
    delta = {SCOPE: ref(SCOPE)}
    need(action in ("rank", "rank-with-titles"), "unknown rank operation")
    delta[ACCURACY] = {"name": ACCURACY, "value": agent}
    for key in RANK[: 3 if action == "rank-with-titles" else 2]:
        delta[key] = {"name": key, "value": "1"}
    return delta


def flags(env, delta):
    result = {}
    for name, item in delta.items():
        if item is None:
            flag = "--remove-secrets" if "valueFrom" in env[name] else "--remove-env-vars"
            result.setdefault(flag, []).append(name)
        elif "valueFrom" in item:
            result.setdefault("--update-secrets", {})[name] = name + ":1"
        else:
            result.setdefault("--update-env-vars", {})[name] = item.get("value", "")
    return result


def shape(rev, delta):
    env = settings(rev).copy()
    for key, item in delta.items():
        if item is None:
            env.pop(key)
        else:
            env[key] = item
    spec = copy.deepcopy(rev["spec"])
    spec["containers"][0]["env"] = env
    annotations = {k: v for k, v in rev["metadata"]["annotations"].items() if k not in TRANSIENT}
    return spec, annotations, rev["status"]["imageDigest"]


def split(new, expected):
    info = describe("services", SERVICE)
    ready(info)
    s = info["status"]
    traffic = s["traffic"]
    need(
        s["latestCreatedRevisionName"] == s["latestReadyRevisionName"] == new
        and not any(t.get("tag") for t in traffic)
        and sorted((t["revisionName"], t["percent"]) for t in traffic if t.get("percent"))
        == sorted(expected.items()),
        "unexpected revision or traffic split",
    )
    need(
        settings(info["spec"]["template"]) == settings(describe("revisions", new)), "candidate template drift"
    )


def route(*args):
    run("gcloud", "run", "services", "update-traffic", SERVICE, *LOCATION, "--quiet", *args, timeout=120)


def check_logging(sha, revision):
    # An empty read is not evidence of log visibility. Issue one fresh probe on
    # the serving revision and require its distinct request marker and HTTP 200.
    token = "?trial_preflight=" + secrets.token_hex(16)
    query = (
        f'resource.type="cloud_run_revision" AND resource.labels.revision_name="{revision}" '
        f'AND httpRequest.requestUrl:"/health{token}" AND httpRequest.status=200'
    )
    health(sha, token)
    deadline = time.monotonic() + 60
    for _ in range(10):
        rows = json.loads(
            run(
                "gcloud",
                "logging",
                "read",
                query,
                "--project=pivota-prod",
                "--limit=1",
                "--freshness=5m",
                "--format=json(insertId)",
                timeout=15,
            )
        )
        need(isinstance(rows, list) and len(rows) <= 1, "invalid probe result")
        if rows:
            need(isinstance(rows[0].get("insertId"), str) and rows[0]["insertId"].strip(), "invalid probe ID")
            return
        if time.monotonic() >= deadline:
            break
        time.sleep(5)
    raise Hold("no successful preflight probe in revision logs")


def canary(sha, new):
    # Both revisions have the same commit. Require request logs from the candidate.
    token = "?trial_probe=" + sha[:16]
    query = (
        f'resource.type="cloud_run_revision" AND resource.labels.revision_name="{new}" '
        f'AND httpRequest.requestUrl:"/health{token}" AND httpRequest.status=200'
    )
    deadline = time.monotonic() + 120
    for _ in range(8):
        for _ in range(8):
            need(time.monotonic() < deadline, "canary deadline")
            health(sha, token)
            time.sleep(1)
        hits = json.loads(
            run(
                "gcloud",
                "logging",
                "read",
                query,
                "--project=pivota-prod",
                "--limit=3",
                "--freshness=10m",
                "--format=json(insertId)",
                timeout=15,
            )
        )
        if len({r["insertId"] for r in hits if r.get("insertId")}) == 3:
            return
    raise Hold("no revision-specific canary proof")


def write_revision(suffix, env, delta):
    with tempfile.NamedTemporaryFile(mode="w", suffix=".json") as f:
        json.dump(flags(env, delta), f)
        f.flush()
        run(
            "gcloud",
            "run",
            "services",
            "update",
            SERVICE,
            *LOCATION,
            "--quiet",
            "--no-traffic",
            "--revision-suffix=" + suffix,
            "--flags-file=" + f.name,
            timeout=180,
        )


def checked_revision(name, expected):
    rev = describe("revisions", name)
    ready(rev)
    need(rev["metadata"]["name"] == name and shape(rev, {}) == expected, "candidate drift")
    return rev


def restore(sha, before, new, delta):
    # Pinning traffic alone leaves a trial-enabled service template for the
    # next image rollout to inherit. Restore the template as a fresh revision.
    old = before["metadata"]["name"]
    info = describe("services", SERVICE)
    ready(info)
    st = info["status"]
    if st["latestCreatedRevisionName"] == old:
        # The update may have failed before creating a revision.
        need(serving(SERVICE, sha)["metadata"]["name"] == old, "original revision unconfirmed")
        return
    need(
        st["latestCreatedRevisionName"] == st["latestReadyRevisionName"] == new,
        "unrelated revision, reconciliation required",
    )
    live = [(t["revisionName"], t["percent"]) for t in st["traffic"] if t.get("percent")]
    need(
        not any(t.get("tag") for t in st["traffic"])
        and sorted(live) in ([(old, 100)], [(new, 100)], sorted([(old, 90), (new, 10)])),
        "unrecognized traffic during rollback",
    )
    if live != [(old, 100)]:
        route("--to-revisions", old + "=100")
    split(new, {old: 100})
    # Never overwrite an unrelated settings change. The sole permitted
    # compensation is the inverse of the exact fields this run changed.
    candidate = checked_revision(new, shape(before, delta))
    original = settings(before)
    undo = {key: original.get(key) for key in delta}
    need(shape(candidate, undo) == shape(before, {}), "unexpected rollback delta")
    suffix = "mz-off-" + sha[:16]
    restored = SERVICE + "-" + suffix
    write_revision(suffix, settings(candidate), undo)
    split(restored, {old: 100})
    checked_revision(restored, shape(before, {}))
    route("--to-latest")
    live_rev = serving(SERVICE, sha)
    need(
        live_rev["metadata"]["name"] == restored
        and shape(live_rev, {}) == shape(before, {})
        and off(SERVICE, settings(live_rev)),
        "rollback unverified",
    )
    health(sha)


def update(sha, action, before, delta, recheck):
    old = before["metadata"]["name"]
    suffix = "mz-" + sha[:16]
    new = SERVICE + "-" + suffix
    expected = shape(before, delta)
    check_logging(sha, old)
    recheck()
    need(serving(SERVICE, sha)["metadata"]["name"] == old, "service moved")
    budget(180)
    try:
        write_revision(suffix, settings(before), delta)
        split(new, {old: 100})
        candidate = checked_revision(new, expected)
        recheck()
        if action == "withdraw":
            need(off(SERVICE, settings(candidate)), "withdrawal incomplete")
        else:
            budget(120)
            route("--to-revisions", f"{new}=10,{old}=90")
            budget()
            split(new, {old: 90, new: 10})
            canary(sha, new)
            budget()
            recheck()
            split(new, {old: 90, new: 10})
        budget(120)
        route("--to-latest")
        for _ in range(3):
            live = serving(SERVICE, sha)
            need(live["metadata"]["name"] == new and shape(live, {}) == expected, "promotion drift")
            health(sha)
            time.sleep(2)
        recheck()
    except Exception:  # noqa: BLE001 - cover uncertain command outcomes, report only fixed diagnostics
        if action == "withdraw":
            # Never roll a withdrawal back to the active trial.
            raise Hold("withdrawal unconfirmed, check residual access") from None
        token = RESTORING.set(True)
        try:
            restore(sha, before, new, delta)
        except Exception:  # noqa: BLE001 - unknown drift needs a new reviewed recovery
            raise Hold("candidate drift or rollback unverified, block further releases") from None
        finally:
            RESTORING.reset(token)
        raise Hold("activation failed, original template and traffic restored") from None


def withdraw(sha, before):
    if not off(SERVICE, settings(before)):
        update(sha, "withdraw", before, plan("withdraw", settings(before), None), lambda: current(sha))
    need(off(SERVICE, settings(serving(SERVICE, sha))), "local withdrawal unverified")
    print("TRIAL_LOCAL_OFF")
    peer = "gateway" if SERVICE == "web" else "web"
    if off(peer, settings(serving(peer))):
        print("TRIAL_BOTH_OFF")
    elif SERVICE == "web":
        print("::warning::TRIAL_PEER_STILL_ACTIVE - finish the paired withdrawal")
    else:
        raise Hold("TRIAL_PEER_STILL_ACTIVE - web withdrawal unverified")


def process():
    budget()
    sha, action = provenance()
    before = serving(SERVICE, sha)
    if action == "withdraw":
        withdraw(sha, before)
        return

    local = settings(before)
    need(off(SERVICE, local), "trial already configured")
    health(sha)

    def policy():
        current(sha)
        gateway = local
        web = settings(serving("web"))
        return identity(web, gateway)

    agent = policy()
    delta = plan(action, local, agent)
    update(sha, action, before, delta, policy)
    print("TRIAL_CONFIGURATION_VERIFIED - independent buyer confirmation required")


def main():
    try:
        need(len(sys.argv) == 1, "unexpected arguments")
        process()
    except Hold as error:
        print("::error::MerchPaz hold - " + str(error))
        return 1
    except Exception:  # noqa: BLE001 - restore traffic or sanitize diagnostics on every error
        # Diagnostics can contain credentials, raw request bodies or private identifiers.
        print("::error::MerchPaz state unconfirmed. Reconcile the rollout before any further action.")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
