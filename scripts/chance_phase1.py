"""One Chance phase 1 gateway transition on a protected main merge.

Only a change to the marker invokes this helper. Restore requires a new PR with
only {"action":"restore","baseline_revision":"gateway-NNNNN-xxx"} in that
file, naming the serving revision recorded by the enable rollout. Restore copies
only six settings, after verifying their exact before and after states.
"""

import json
import os
from pathlib import Path
import re
import subprocess
import sys


REQUEST = "scripts/ops/chance-phase1.json"
ENABLE = '{"action":"enable"}'
BASE_TREE = "46706aa453bbf4badbee14a8e6f5e136470d6b7d"  # corrected #2926
REPO = "pengxu9-rgb/PIVOTA-Agent"
BUNDLE = {
    REQUEST,
    ".github/workflows/deploy-gateway-prod.yml",
    "scripts/deploy_gateway_image.sh",
    "scripts/chance_phase1.py",
    "tests/gateway_deploy_workflow.test.js",
}
AGENT = "agent_e20b4b3d56563d4f"
LISTS = ("PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS", "NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS")
FLAGS = {
    "GET_OFFERS_PARTNER_INPUT": "authenticated",
    "PRICE_CACHE_MODE": "read",
    "SEARCH_OLD_PRICE_WITHHOLD": "on",
    "NAME_SEARCH_LIVE_PRICE_ENABLED": "1",
}
KEYS = (*LISTS, *FLAGS)
STAMP = "PIVOTA_COMMIT_SHA"
SERVICE = ("pivota-prod", "us-west1", "gateway")
IMAGE = "us-west1-docker.pkg.dev/pivota-shared/pivota-gateway/gateway"


def require(ok, reason):
    if not ok:
        raise SystemExit("Chance phase 1 refused: " + reason)


def git(*args):
    return subprocess.check_output(["git", *args], text=True).rstrip("\n")


def source(sha):
    expected = {
        "GITHUB_EVENT_NAME": "workflow_run", "GITHUB_REPOSITORY": REPO,
        "GITHUB_REF": "refs/heads/main", "GITHUB_REF_PROTECTED": "true",
        "GITHUB_RUN_ATTEMPT": "1", "GITHUB_SHA": sha,
        "SOURCE_ATTEMPT": "1", "SOURCE_EVENT": "push", "SOURCE_BRANCH": "main",
        "SOURCE_REPO": REPO, "SOURCE_SHA": sha,
    }
    require(all(os.environ.get(k) == v for k, v in expected.items()), "workflow provenance")
    require(git("rev-parse", "HEAD") == git("rev-parse", "origin/main") == sha, "main changed")
    parent = git("rev-parse", sha + "^1")
    request = git("show", sha + ":" + REQUEST)
    changed = set(git("diff", "--name-only", "--no-renames", parent, sha).splitlines())
    if request == ENABLE:
        require(changed == BUNDLE and git("rev-parse", parent + "^{tree}") == BASE_TREE,
                "requires isolated enable immediately after #2926")
        return parent, None, None
    match = re.fullmatch(r'\{"action":"restore","baseline_revision":"(gateway-[0-9]{5,}-[a-z0-9]{3})"\}', request)
    require(match and changed == {REQUEST}, "expected an isolated restore request")
    enabled = git("log", "-1", "--first-parent", "--format=%H", parent, "--", REQUEST)
    require(git("show", enabled + ":" + REQUEST) == ENABLE
            and git("rev-parse", enabled + "^1^{tree}") == BASE_TREE, "activation ancestry")
    return parent, match[1], git("rev-parse", enabled + "^1")


def settings(rev, name, commit):
    require(rev["metadata"]["name"] == name, "revision mismatch")
    containers = rev["spec"]["containers"]
    require(len(containers) == 1, "unexpected container count")
    rows = containers[0]["env"]
    by_name = {r["name"]: r for r in rows}
    require(len(by_name) == len(rows), "duplicate setting")
    values = {k: item.get("value", "") for k, item in by_name.items() if "valueFrom" not in item}
    require(values.get(STAMP) == commit, "running commit does not match predecessor")
    for key in KEYS:
        require(key not in by_name or key in values, "secret in change set")
    return by_name, values


def forward(rows, values):
    require("PRICE_CACHE_MODE" in rows and values.get("PRICE_CACHE_MODE") == "off"
            and values.get("SEARCH_OLD_PRICE_WITHHOLD") == "shadow"
            and "NAME_SEARCH_LIVE_PRICE_ENABLED" not in rows and "GET_OFFERS_PARTNER_INPUT" not in rows,
            "price or lookup baseline changed")
    require(values.get("PRICE_CACHE_STORE") == "firestore"
            and values.get("PRICE_CACHE_FIRESTORE_PROJECT", "").strip(), "cache store unavailable")
    require(rows.get("ISSUING_AGENT_ASSERTION_SECRET", {}).get("valueFrom", {}).get("secretKeyRef", {}).get("name"),
            "assertion binding missing")
    for key in ("MCP_AGENT_ROLLOUT_JSON", "SHOPIFY_HOSTED_TRIAL_SCOPE_JSON",
                "SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED", "SHOPIFY_GLOBAL_CATALOG_LANE",
                "LIVE_LANE_SERVE", "UCP_AGENT_FEED_PROFILES_ENABLED", "RECALL_SOURCE_SHOPLINE",
                "RECALL_SHOPLINE_AGENT_SCOPED", "GET_OFFERS_CATALOG_SELLER_AGENT_IDS"):
        require(key not in rows, "expected absent: " + key)
    require(values.get("UCP_LIVE_OFFER_READ") == "enforce", "offer verification changed")
    require("AGENT_PRODUCT_SELECTION_ENABLED" not in rows
            or values.get("AGENT_PRODUCT_SELECTION_ENABLED", "").lower() in ("0", "off", "false"),
            "selection is not off")
    updated = FLAGS.copy()
    for key in (*LISTS, "SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS",
                "NAME_SEARCH_PRIMARY_AGENT_IDS", "LIVE_LANE_SERVE_AGENT_IDS"):
        raw = values.get(key, "")
        require(key not in rows or key in values, "invalid list type")
        members = [item.strip() for item in raw.split(",")] if raw else []
        require(all(re.fullmatch("agent_[a-f0-9]{8,64}", v) or
                    (key == LISTS[0] and v == "mcp_oauth") for v in members), "invalid list: " + key)
        require((AGENT in members) == (key == "SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS"),
                "unexpected enrollment: " + key)
        if key in LISTS:
            require(re.fullmatch("[a-z0-9_, ]*", raw), "unsafe list formatting")
            updated[key] = raw + ("," if raw else "") + AGENT
    return updated


def plan(work, sha, old, project, region, service, image):
    require((project, region, service) == SERVICE and image == IMAGE, "unexpected target")
    parent, revision, baseline_sha = source(sha)
    current = json.loads((work / "old_rev.json").read_text())
    rows, values = settings(current, old, parent)
    if revision:
        # Read the pinned historical revision, never a secret value or the current service defaults.
        before = json.loads(subprocess.check_output([
            "gcloud", "run", "revisions", "describe", revision, "--project", project,
            "--region", region, "--format=json"], timeout=45))
        pinned, baseline = settings(before, revision, baseline_sha)
        expected = forward(pinned, baseline)
        require(all(values.get(k) == v for k, v in expected.items()), "changed since activation")
        target = {k: baseline[k] for k in KEYS if k in baseline}
    else:
        target = forward(rows, values)
    target[STAMP] = sha
    containers = current["spec"]["containers"]
    containers[0]["env"] = [item for k, item in rows.items() if k not in (*KEYS, STAMP)]
    containers[0]["env"].extend({"name": k, "value": v} for k, v in target.items())
    (work / "expected.json").write_text(json.dumps(current))
    args = ["--update-env-vars", "^@^" + "@".join(f"{k}={v}" for k, v in target.items())]
    absent = [k for k in KEYS if k not in target]
    if absent:
        args += ["--remove-env-vars", ",".join(absent)]
    (work / "env-args").write_text("\n".join(args) + "\n")


if __name__ == "__main__":
    try:
        plan(Path(sys.argv[1]), *sys.argv[2:])
    except Exception:
        sys.exit("Chance phase 1 refused: could not verify deployment inputs")
