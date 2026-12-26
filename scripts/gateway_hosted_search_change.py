"""Plan a single hosted search grant on a merge. Offline, private stdin only.

The Actions secret contains the exact PR head, action (enable or withdraw),
legacy binding, precomputed search-v1 digest and UTC epoch seconds. No subject,
tokens, arbitrary settings or command-line values. A different PR is image-only.
"""

import json
import os
from pathlib import Path
import re
import sys
import time


def require(condition):
    if not condition:
        raise ValueError


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def plan(work, sha, change):
    env = os.environ
    require(env["GITHUB_ACTIONS"] == "true" and env["GITHUB_EVENT_NAME"] == "workflow_run")
    require(env["GITHUB_REF"] == "refs/heads/main" and env["GITHUB_REPOSITORY"] == "pengxu9-rgb/PIVOTA-Agent")
    require(env["GITHUB_SHA"] == env["DEPLOY_SHA"] == sha and re.fullmatch("[a-f0-9]{40}", sha))
    head = env["GATEWAY_REVIEWED_HEAD"]
    require(re.fullmatch("[a-f0-9]{40}", head) and re.fullmatch("[a-f0-9]{40}", change["head_sha"]))
    if head != change["head_sha"]:
        return

    require(set(change) == {"head_sha", "action", "client_id", "agent_id", "issuer", "search_digest", "issued", "expiry"})
    client, agent, issuer = change["client_id"], change["agent_id"], change["issuer"]
    require(re.fullmatch("[A-Za-z0-9_-]{1,128}", client) and re.fullmatch("agent_[0-9a-f]{8,64}", agent))
    require(re.fullmatch(r"https://[a-zA-Z0-9.-]+/?", issuer))
    digest, issued, expiry = change["search_digest"], change["issued"], change["expiry"]
    require(re.fullmatch("[0-9a-f]{64}", digest))
    require(type(issued) is int and type(expiry) is int and 0 < issued <= time.time())
    require(0 < expiry - issued <= 7 * 86400)
    grant = {
        "MCP_CATALOG_OAUTH_CLIENT_IDS": client,
        "MCP_CATALOG_OAUTH_TESTERS_ONLY": "1",
        "MCP_CATALOG_TESTERS_JSON": json.dumps([[digest, issued, expiry, True]], separators=(",", ":")),
        "SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS": agent,
    }

    revision = json.loads((work / "old_rev.json").read_text(), object_pairs_hook=unique)
    container, = revision["spec"]["containers"]
    entries = unique([(row["name"], row) for row in container["env"]])

    def value(name):
        return entries[name]["value"] if name in entries else ""

    require(value("PIVOTA_ENV") == "production")
    updates = {"PIVOTA_COMMIT_SHA": sha}
    flags = {"--update-env-vars": updates}
    if change["action"] == "enable":
        require(time.time() < expiry and entries.keys().isdisjoint(grant))
        require(value("AGENT_CHECKOUT_STRICT") == value("MCP_OAUTH_ENABLED") == value("MCP_PURCHASE_OAUTH_ENABLED") == "1")
        require(value("MCP_PURCHASE_CLIENT_ID") == client and value("MCP_PURCHASE_AGENT_ID") == agent)
        require(value("MCP_PURCHASE_ISSUER") == issuer and "MCP_AGENT_ROLLOUT_JSON" not in entries)
        require(value("MCP_OAUTH_RESOURCE") == value("MCP_PURCHASE_RESOURCE") and value("MCP_PURCHASE_RESOURCE").endswith("/mcp"))
        key = entries["MCP_PURCHASE_AGENT_KEY"]["valueFrom"]["secretKeyRef"]
        require(key["name"] and key["key"])
        require(value("SHOPIFY_GLOBAL_CATALOG_LANE_QUERY").strip().lower() != "none")
        for name in ("SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS", "SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS",
                     "MCP_FEDERATED_DISCOVERY_AGENT_IDS", "RECALL_SERVE_AGENT_IDS"):
            require(agent not in [part.strip() for part in value(name).split(",")])
        updates.update(grant)
        container["env"].extend({"name": k, "value": v} for k, v in grant.items())
    else:
        # Even an expired or disconnected grant can be removed. Never drop testers-only on its own.
        require(change["action"] == "withdraw")
        require(all(entries.get(k) == {"name": k, "value": v} for k, v in grant.items()))
        flags["--remove-env-vars"] = list(grant)
        container["env"] = [row for name, row in entries.items() if name not in grant]

    (work / "expected.json").write_text(json.dumps(revision))
    (work / "search-flags.json").write_text(json.dumps(flags, separators=(",", ":")))


if __name__ == "__main__":
    try:
        plan(Path(sys.argv[1]), sys.argv[2], json.load(sys.stdin, object_pairs_hook=unique))
    except Exception:
        # Validation and parser errors can contain private configuration.
        sys.exit(1)
