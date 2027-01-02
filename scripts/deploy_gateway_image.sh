#!/usr/bin/env bash
# Image plus commit stamp by default. The protected Chance merge may additionally
# update six named, non-secret entries. A reviewed restore merge may revert them.
# All other settings, resources, and secret references must match before canary.
# Run by .github/workflows/deploy-gateway-prod.yml.
#
# HOW TRAFFIC MOVES. Prod ingress is internal-and-cloud-load-balancing, so the candidate's tag URL
# is unreachable from a GitHub runner; the only app-level health signal is through the load
# balancer. So: candidate at 0% (tagged) -> template equality -> canary at CANARY_PERCENT ->
# /health through the load balancer must show the NEW commit healthy (and never unhealthy) ->
# 100% via --to-latest -> a post-promote watch -> tag removed. Any failure after the canary starts
# puts 100% back on the previous revision, by name, and exits non-zero. That leaves traffic pinned
# to the old revision, which the next run refuses (see precondition 2): a failed deploy is looked
# at by a person before the next one, rather than retried into the same failure.
set -euo pipefail

SHA="${1:-}"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "usage: $0 <40-character lowercase commit sha>" >&2; exit 2; }
SHORT="${SHA:0:12}"

PROJECT="${PROJECT:-pivota-prod}"
REGION="${REGION:-us-west1}"
SERVICE="${SERVICE:-gateway}"
IMAGE_REPO="${IMAGE_REPO:-us-west1-docker.pkg.dev/pivota-shared/pivota-gateway/gateway}"
HEALTH_URL="${HEALTH_URL:-https://gateway.pivota.cc/health}"
GCLOUD="${GCLOUD:-gcloud}"
CURL="${CURL:-curl}"
PYTHON="${PYTHON:-python3}"
CANARY_PERCENT="${CANARY_PERCENT:-10}"
CANARY_PROBES="${CANARY_PROBES:-90}"       # load-balancer probes while the canary runs
CANARY_HEALTHY_NEEDED="${CANARY_HEALTHY_NEEDED:-3}"
WATCH_PROBES="${WATCH_PROBES:-30}"         # probes after promotion; every one must be the new commit, healthy
PROBE_SLEEP="${PROBE_SLEEP:-2}"
IMAGE="$IMAGE_REPO:$SHA"
TAG="c-$SHORT"
LOC=(--project "$PROJECT" --region "$REGION")
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

say(){ echo "deploy-gateway: $*"; }
die(){ echo "::error::deploy-gateway: $*" >&2; exit 1; }

# ── 1. The service must be in a state this script understands ─────────────────────────────────
"$GCLOUD" run services describe "$SERVICE" "${LOC[@]}" --format=json > "$WORK/before.json"
OLD="$("$PYTHON" - "$WORK/before.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); st = d.get("status", {})
created, ready = st.get("latestCreatedRevisionName"), st.get("latestReadyRevisionName")
if not ready or created != ready:
    sys.exit(f"latest created revision {created} is not the latest ready one ({ready}): a previous deploy is unfinished")
live = [t for t in st.get("traffic", []) if (t.get("percent") or 0) > 0]
if len(live) != 1 or live[0].get("percent") != 100:
    sys.exit(f"traffic is split across {len(live)} revisions: finish or undo that by hand first")
if not live[0].get("latestRevision"):
    sys.exit(f"traffic is pinned to {live[0].get('revisionName')}, not to latest (a rolled-back or hand-pinned service): a person decides when it moves")
print(ready)
PY
)" || die "precondition failed"
say "serving revision: $OLD"

"$GCLOUD" artifacts docker images describe "$IMAGE" --format='value(image_summary.digest)' > /dev/null \
  || die "no image $IMAGE (did 'Build gateway image' run for this commit?)"

"$GCLOUD" run revisions describe "$OLD" "${LOC[@]}" --format=json > "$WORK/old_rev.json"
# A request in an earlier commit is inert. The helper accepts only the protected
# first merge of this exact integration or the reviewed inverse. Never evaluate
# values as shell source or print the allowlists.
EXPECTED="$WORK/old_rev.json"
ENV_ARGS=(--update-env-vars "PIVOTA_COMMIT_SHA=$SHA")
if [[ "${GITHUB_EVENT_NAME:-}" == workflow_run ]]; then
  if git diff --quiet --no-renames "$SHA^1" "$SHA" -- scripts/ops/chance-phase1.json; then
    :
  else
    [[ $? == 1 ]] || die "cannot check Chance request"
    "$PYTHON" -I scripts/chance_phase1.py "$WORK" "$SHA" "$OLD" "$PROJECT" "$REGION" "$SERVICE" "$IMAGE_REPO"
    EXPECTED="$WORK/expected.json"
    ENV_ARGS=()
    while IFS= read -r arg; do ENV_ARGS+=("$arg"); done < "$WORK/env-args"
    say "using verified Chance phase 1 plan"
  fi
fi

if "$PYTHON" - "$WORK/old_rev.json" "$IMAGE" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))["spec"]["containers"][0]
sys.exit(0 if c.get("image") == sys.argv[2] else 1)
PY
then
  [[ "$EXPECTED" == "$WORK/old_rev.json" ]] || die "refusing to replay the Chance request"
  say "already serving $IMAGE; nothing to do"; exit 0
fi

# ── 2. Candidate at 0% ────────────────────────────────────────────────────────────────────────
say "deploying candidate $TAG at 0% traffic"
"$GCLOUD" run deploy "$SERVICE" "${LOC[@]}" --quiet \
  --image "$IMAGE" \
  "${ENV_ARGS[@]}" \
  --no-traffic --tag "$TAG"

"$GCLOUD" run services describe "$SERVICE" "${LOC[@]}" --format=json > "$WORK/after.json"
NEW="$("$PYTHON" - "$WORK/after.json" "$OLD" <<'PY'
import json, sys
st = json.load(open(sys.argv[1])).get("status", {}); old = sys.argv[2]
new = st.get("latestCreatedRevisionName")
if not new or new == old or st.get("latestReadyRevisionName") != new:
    sys.exit(f"candidate revision is not ready (created {new}, ready {st.get('latestReadyRevisionName')})")
live = [t for t in st.get("traffic", []) if (t.get("percent") or 0) > 0]
if [(t.get("revisionName"), t.get("percent")) for t in live] != [(old, 100)]:
    sys.exit("deploying the candidate moved traffic; refusing to continue")
print(new)
PY
)" || die "candidate check failed (traffic was not moved by this script)"
say "candidate revision: $NEW"

drop_tag(){ "$GCLOUD" run services update-traffic "$SERVICE" "${LOC[@]}" --quiet --remove-tags "$TAG" >/dev/null || true; }
rollback(){
  echo "::error::deploy-gateway: $1 - putting 100% back on $OLD" >&2
  "$GCLOUD" run services update-traffic "$SERVICE" "${LOC[@]}" --quiet --to-revisions "$OLD=100" \
    || echo "::error::ROLLBACK FAILED: set traffic on $SERVICE to $OLD=100 by hand" >&2
  drop_tag; exit 1
}

# ── 3. Compare the candidate against the complete expected template. ────────────────────────────
"$GCLOUD" run revisions describe "$NEW" "${LOC[@]}" --format=json > "$WORK/new_rev.json"
"$PYTHON" - "$EXPECTED" "$WORK/new_rev.json" "$NEW" <<'PY' || { drop_tag; die "the candidate's configuration differs from the expected template (no traffic moved)"; }
import json, sys
transition = sys.argv[1].endswith("/expected.json")
# The plan includes the exact stamp. Even that value must match on a settings rollout.
if transition and json.load(open(sys.argv[2]))["metadata"]["name"] != sys.argv[3]:
    sys.exit("unexpected candidate identity")
ALLOWED_ENV_VALUE = None if transition else "PIVOTA_COMMIT_SHA"
# Revision annotations that describe WHO/HOW it was made, not what it runs.
VOLATILE = {"client.knative.dev/user-image", "run.googleapis.com/client-name", "run.googleapis.com/client-version",
            "run.googleapis.com/operation-id", "serving.knative.dev/creator", "serving.knative.dev/lastModifier",
            "run.googleapis.com/creator", "run.googleapis.com/lastModifier"}
def shape(path):
    rev = json.load(open(path)); spec = dict(rev["spec"]); out = {}
    containers = []
    for c in spec.pop("containers"):
        c = dict(c); c.pop("image", None)
        env = []
        for e in c.pop("env", []) or []:
            if "valueFrom" in e:
                env.append((e["name"], "secret", json.dumps(e["valueFrom"], sort_keys=True)))
            elif e["name"] == ALLOWED_ENV_VALUE:
                env.append((e["name"], "value", "<deploy-stamped>"))
            else:
                env.append((e["name"], "value", e.get("value")))
        c["env"] = sorted(env)
        containers.append(c)
    out["containers"] = containers
    out["spec"] = spec
    ann = rev.get("metadata", {}).get("annotations", {}) or {}
    out["annotations"] = {k: v for k, v in ann.items() if k not in VOLATILE}
    return out
a, b = shape(sys.argv[1]), shape(sys.argv[2])
if a == b:
    if transition:
        print("deploy-gateway: candidate verified against the Chance phase 1 plan")
        sys.exit(0)
    print("deploy-gateway: candidate configuration equals the serving revision's (image and the commit stamp excepted)")
    sys.exit(0)
diffs = []
if a["annotations"] != b["annotations"]:
    keys = sorted(k for k in set(a["annotations"]) | set(b["annotations"]) if a["annotations"].get(k) != b["annotations"].get(k))
    diffs.append("annotations: " + ", ".join(keys))
if a["spec"] != b["spec"]:
    keys = sorted(k for k in set(a["spec"]) | set(b["spec"]) if a["spec"].get(k) != b["spec"].get(k))
    diffs.append("spec: " + ", ".join(keys))
if len(a["containers"]) != len(b["containers"]):
    diffs.append("container count")
else:
    for ca, cb in zip(a["containers"], b["containers"]):
        ea, eb = {n: (k, v) for n, k, v in ca["env"]}, {n: (k, v) for n, k, v in cb["env"]}
        names = sorted(n for n in set(ea) | set(eb) if ea.get(n) != eb.get(n))
        if names:
            diffs.append("env (names only): " + ", ".join(names))
        keys = sorted(k for k in set(ca) | set(cb) if k != "env" and ca.get(k) != cb.get(k))
        if keys:
            diffs.append("container: " + ", ".join(keys))
print("deploy-gateway: configuration differs -> " + "; ".join(diffs), file=sys.stderr)
sys.exit(1)
PY

# ── 4. Canary, judged through the load balancer ───────────────────────────────────────────────
probe(){ # -> prints "<http status> <ok> <commit>" for one /health read; never fails
  local code
  code="$("$CURL" -sS -m 15 -o "$WORK/health.json" -w '%{http_code}' "$HEALTH_URL" 2>/dev/null)" || true
  "$PYTHON" - "$WORK/health.json" "${code:-000}" <<'PY' 2>/dev/null || echo "${code:-000} false none"
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    d = {}
v = d.get("version") or {}
print(sys.argv[2], "true" if d.get("ok") is True else "false", v.get("commit") or "none")
PY
}

say "canary: $NEW at $CANARY_PERCENT%"
"$GCLOUD" run services update-traffic "$SERVICE" "${LOC[@]}" --quiet \
  --to-revisions "$NEW=$CANARY_PERCENT,$OLD=$((100 - CANARY_PERCENT))" || rollback "could not start the canary"
healthy=0
for _ in $(seq 1 "$CANARY_PROBES"); do
  read -r code ok commit < <(probe)
  if [ "$commit" = "$SHORT" ]; then
    [ "$code" = 200 ] && [ "$ok" = true ] || rollback "the new revision answered /health with $code ok=$ok"
    healthy=$((healthy + 1))
    [ "$healthy" -ge "$CANARY_HEALTHY_NEEDED" ] && break
  fi
  sleep "$PROBE_SLEEP"
done
[ "$healthy" -ge "$CANARY_HEALTHY_NEEDED" ] \
  || rollback "only $healthy healthy /health answers from the new commit in $CANARY_PROBES probes"
say "canary healthy ($healthy answers from $SHORT)"

# ── 5. Promote, then watch ────────────────────────────────────────────────────────────────────
# A newer revision must not win --to-latest during the settings canary.
if [[ "$EXPECTED" == "$WORK/expected.json" ]]; then
  "$GCLOUD" run services describe "$SERVICE" "${LOC[@]}" --format=json > "$WORK/split.json" \
    || rollback "cannot recheck active canary"
  "$PYTHON" -I - "$WORK/split.json" "$OLD" "$NEW" "$CANARY_PERCENT" <<'PY' || rollback "canary changed before promotion"
import json, sys
st = json.load(open(sys.argv[1]))["status"]
old, new, pct = sys.argv[2], sys.argv[3], int(sys.argv[4])
live = [(t.get("revisionName"), t.get("percent")) for t in st["traffic"] if (t.get("percent") or 0) > 0]
if (st["latestCreatedRevisionName"] != new or st["latestReadyRevisionName"] != new
        or sorted(live) != sorted([(new, pct), (old, 100-pct)])):
    sys.exit(1)
PY
fi
"$GCLOUD" run services update-traffic "$SERVICE" "${LOC[@]}" --quiet --to-latest || rollback "could not promote"
for i in $(seq 1 "$WATCH_PROBES"); do
  read -r code ok commit < <(probe)
  [ "$code" = 200 ] && [ "$ok" = true ] && [ "$commit" = "$SHORT" ] \
    || rollback "after promotion, probe $i answered $code ok=$ok commit=$commit"
  sleep "$PROBE_SLEEP"
done
drop_tag
say "DONE: $SERVICE serves $NEW ($SHORT) at 100%; previous revision $OLD kept for rollback"
