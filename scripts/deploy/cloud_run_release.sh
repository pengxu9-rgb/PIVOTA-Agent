#!/usr/bin/env bash
# The gates and steps of the merge-triggered Cloud Run deploys, as ONE script both workflows call:
#   .github/workflows/deploy-gateway-prod.yml    (service `gateway`)
#   .github/workflows/deploy-guest-browser.yml   (service `agenpaz-guest-browser`)
#
#   scripts/deploy/cloud_run_release.sh <step>
#
# Steps (run in this order by the workflows; each reads env, writes `key=value` lines to $OUT):
#   arm-check      the deploy switch is EXACTLY `true` and no prod hold is set (case-sensitive; Actions'
#                  `==` is not), and a dispatch's reason is recorded with workflow commands neutralised
#   test-gate      the PR that produced SHA merged, and its `CI Entrypoint` check concluded success
#   resolve-image  the image built for exactly SHA exists; returns it BY DIGEST (nothing is ever built here)
#   backend-idle   no pivota-backend `deploy prod` run is queued or in progress (one prod change at a time)
#   pregate        the READ-ONLY open-order pregate job says `clear` (no A2A/Reap order open, no orphan token)
#   snapshot       the serving revision, its commit, its env/secret count and fingerprint (names only)
#   check-commit   SHA is on main and moves FORWARD from what serves (a dispatch may roll back, loudly), and
#                  EVERY first-parent commit that ships with it came from a merged PR whose CI was green
#   candidate      a new revision on the digest at 0% traffic behind a tag, config PRESERVED and proven so
#   probe          a Cloud Run job inside the VPC GETs the candidate's (or service's) health URL; exit code =
#                  verdict; the URL is resolved here and never printed or passed through workflow env
#   promote        100% to the candidate revision, by name
#   verify         after a watch window: still at 100%, env unchanged, commit + digest right, zero 5xx
#   rollback       100% back to the revision that served before - ONLY while this run's candidate still
#                  holds traffic; a newer revision is never overwritten
#   sweep-tags     remove stale c-* candidate tags on 0% revisions
#
# WHAT THIS ENCODES. Until now the prod gateway was deployed by hand by a controller script. Its checks are
# reproduced here step for step; the runbook in pivota-backend
# (docs/runbooks/gateway_and_guest_browser_deploy_workflows.md) maps each one, and names the two it cannot
# reproduce from a runner (laptop-local hold files).
#
# NEVER PRINTS A VALUE. Service descriptions (which hold env values) are written to $STATE_DIR and read by
# Python; what reaches the log is revision names, commits, counts of env entries, a sha256 fingerprint and,
# when something differs, the NAMES that differ. This repository is public: so are its Actions logs. For the
# same reason the pregate's per-state counts and the request volume are never printed - only verdicts.
#
# Test injection: GCLOUD, GH, CURL, GIT (commands), STATE_DIR, OUT, SLEEP (a command; `true` in tests).
set -euo pipefail

STEP="${1:-}"
GCLOUD="${GCLOUD:-gcloud}"
GH="${GH:-gh}"
CURL="${CURL:-curl}"
GIT="${GIT:-git}"
SLEEP="${SLEEP:-sleep}"
STATE_DIR="${STATE_DIR:-${RUNNER_TEMP:-/tmp}/cloud-run-release}"
OUT="${OUT:-${GITHUB_OUTPUT:-/dev/null}}"
mkdir -p "$STATE_DIR"; chmod 700 "$STATE_DIR"

die(){ echo "::error::$*" >&2; exit 1; }
need(){ local v; for v in "$@"; do [ -n "${!v:-}" ] || die "$v is required for step $STEP"; done; }
emit(){ printf '%s=%s\n' "$1" "$2" >> "$OUT"; }
sha_ok(){ [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]]; }
rev_ok(){ [[ "${1:-}" =~ ^[a-z][a-z0-9-]{0,62}$ ]]; }
# Free text (a dispatch reason, a hold note) on one line, printable only, `::` broken up: it can never start
# or smuggle a workflow command (::error::, ::add-mask::, ::stop-commands::, ...).
clean(){ printf '%s' "${1:-}" | tr '\r\n\t' '   ' | LC_ALL=C tr -cd '[:print:]' | sed 's/::/: :/g' | cut -c1-300; }
url_ok(){ [[ "${1:-}" =~ ^https://[a-z0-9][a-z0-9.-]*\.run\.app$ ]]; }
svc(){ "$GCLOUD" run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format=json; }
rev(){ "$GCLOUD" run revisions describe "$1" --project "$PROJECT" --region "$REGION" --format=json; }

# One Python reader for every JSON question. Argument 1 is the question; it never prints an env VALUE.
PY='
import hashlib, json, os, re, sys
q, args = sys.argv[1], sys.argv[2:]
def load(p):
    with open(p) as f:
        return json.load(f)
def container(spec):
    return (spec.get("containers") or [{}])[0]
def config_lines(spec):
    """name=value|secret:name:key per env entry plus every secret volume/mount, PIVOTA_COMMIT_SHA excluded."""
    c = container(spec)
    out = {}
    for e in c.get("env") or []:
        n = e.get("name")
        if n == "PIVOTA_COMMIT_SHA":
            continue
        ref = (e.get("valueFrom") or {}).get("secretKeyRef")
        out["env:" + n] = ("secret:%s:%s" % (ref.get("name"), ref.get("key"))) if ref else "value:" + str(e.get("value", ""))
    for v in spec.get("volumes") or []:
        out["volume:" + str(v.get("name"))] = json.dumps(v, sort_keys=True)
    for m in c.get("volumeMounts") or []:
        out["mount:" + str(m.get("name"))] = json.dumps(m, sort_keys=True)
    return out
def fingerprint(lines):
    return hashlib.sha256("\n".join("%s=%s" % kv for kv in sorted(lines.items())).encode()).hexdigest()
def template(d):
    return ((d.get("spec") or {}).get("template") or {}).get("spec") or {}
def serving(d):
    st = d.get("status") or {}
    live = [t for t in (st.get("traffic") or []) if t.get("percent") == 100]
    if len(live) != 1:
        return ""
    return live[0].get("revisionName") or (st.get("latestReadyRevisionName", "") if live[0].get("latestRevision") else "")
def commit_of(spec):
    for e in container(spec).get("env") or []:
        if e.get("name") == "PIVOTA_COMMIT_SHA":
            return str(e.get("value") or "")
    return ""
if q == "serving":
    print(serving(load(args[0])))
elif q == "service_url":
    print((load(args[0]).get("status") or {}).get("url", ""))
elif q == "env_count":
    print(len(container(template(load(args[0]))).get("env") or []))
elif q == "fingerprint":                      # of a service template, or of a revision (spec)
    d = load(args[0])
    spec = template(d) if d.get("kind") == "Service" or "template" in (d.get("spec") or {}) else (d.get("spec") or {})
    print(fingerprint(config_lines(spec)))
elif q == "diff_names":                       # names only, never values
    a, b = load(args[0]), load(args[1])
    sa = template(a) if "template" in (a.get("spec") or {}) else (a.get("spec") or {})
    sb = template(b) if "template" in (b.get("spec") or {}) else (b.get("spec") or {})
    la, lb = config_lines(sa), config_lines(sb)
    print(" ".join(sorted(k for k in set(la) | set(lb) if la.get(k) != lb.get(k))))
elif q == "rev_commit":
    print(commit_of(load(args[0]).get("spec") or {}))
elif q == "rev_image":
    print(container(load(args[0]).get("spec") or {}).get("image", ""))
elif q == "env_names_matching":
    rx = re.compile(args[1])
    print(" ".join(sorted(e.get("name") for e in container(template(load(args[0]))).get("env") or [] if rx.search(e.get("name") or ""))))
elif q == "latest":
    st = load(args[0]).get("status") or {}
    print("%s %s" % (st.get("latestCreatedRevisionName", ""), st.get("latestReadyRevisionName", "")))
elif q == "percent_of":
    d = load(args[0])
    print(sum(int(t.get("percent") or 0) for t in (d.get("status") or {}).get("traffic") or [] if t.get("revisionName") == args[1]))
elif q == "tag_url":
    d = load(args[0])
    print(next((t.get("url", "") for t in (d.get("status") or {}).get("traffic") or [] if t.get("tag") == args[1]), ""))
elif q == "tag_revision":                     # the revision a tag points at
    d = load(args[0])
    print(next((t.get("revisionName", "") for t in (d.get("status") or {}).get("traffic") or [] if t.get("tag") == args[1]), ""))
elif q == "live":                             # revisions holding traffic: "name=percent ..."
    d = load(args[0]); st = d.get("status") or {}; live = {}
    for t in st.get("traffic") or []:
        p = int(t.get("percent") or 0)
        if not p:
            continue
        n = t.get("revisionName") or (st.get("latestReadyRevisionName", "") if t.get("latestRevision") else "?")
        live[n] = live.get(n, 0) + p
    print(" ".join("%s=%d" % kv for kv in sorted(live.items())))
elif q == "stale_tags":
    d = load(args[0])
    print(",".join(t["tag"] for t in (d.get("status") or {}).get("traffic") or []
                   if t.get("tag", "").startswith("c-") and not t.get("percent")))
elif q == "shape":                            # names of the shape rules the live template breaks
    d = load(args[0]); t = (d.get("spec") or {}).get("template") or {}
    ann = (t.get("metadata") or {}).get("annotations") or {}
    sann = (d.get("metadata") or {}).get("annotations") or {}
    spec = t.get("spec") or {}; c = container(spec); bad = []
    pairs = [a.split("=", 1) for a in args[1:]]
    want = {k: v for k, v in pairs if k != "forbid"}
    forbid = [v for k, v in pairs if k == "forbid"]
    if "ingress" in want and sann.get("run.googleapis.com/ingress") != want["ingress"]: bad.append("ingress")
    if "max_scale" in want and ann.get("autoscaling.knative.dev/maxScale") != want["max_scale"]: bad.append("max-instances")
    if "concurrency" in want and str(spec.get("containerConcurrency")) != want["concurrency"]: bad.append("concurrency")
    if "cpu_throttling" in want and ann.get("run.googleapis.com/cpu-throttling") != want["cpu_throttling"]: bad.append("cpu-throttling")
    if "service_account" in want and spec.get("serviceAccountName") != want["service_account"]: bad.append("service-account")
    for word in forbid:                       # every forbid= rule; matched in command, args and env values
        hits = ["args" for x in (c.get("command") or []) + (c.get("args") or []) if word in str(x)]
        hits += ["env:" + str(e.get("name")) for e in c.get("env") or [] if word in str(e.get("value") or "")]
        if hits: bad.append("forbidden-%s-in:%s" % (word, "+".join(sorted(set(hits)))))
    print(",".join(bad))
elif q == "metric_sum":                       # Monitoring timeSeries -> "<5xx> <total>"
    d = load(args[0]); five = total = 0
    for ts in d.get("timeSeries") or []:
        cls = ((ts.get("metric") or {}).get("labels") or {}).get("response_code_class", "")
        n = sum(int((p.get("value") or {}).get("int64Value") or 0) for p in ts.get("points") or [])
        total += n
        if cls == "5xx": five += n
    print("%d %d" % (five, total))
else:
    sys.exit("unknown question " + q)
'
py(){ python3 -c "$PY" "$@"; }

# The PR gate, shared by test-gate (SHA's own PR, waits for its check) and check-commit (every commit that
# ships along, no waiting). Argument 1: gate | ridealong.
read -r -d '' GATE_PY <<'PYGATE' || true
import json, os, re, subprocess, sys, time
REPO, SHA, CHECK = os.environ["REPO"], os.environ["SHA"], os.environ["REQUIRED_CHECK"]
KIND = sys.argv[1] if len(sys.argv) > 1 else "gate"
EMERGENCY = os.environ.get("EMERGENCY") == "1"
# One printable line with `::` broken up: a reason can never become a workflow command.
REASON = re.sub(r"::", ": :", re.sub(r"[^\x20-\x7e]", " ", os.environ.get("REASON") or "")).strip()[:300]
def gh(path):
    out = subprocess.run([os.environ["GH"], "api", path], capture_output=True, text=True)
    if out.returncode != 0:
        sys.exit("::error::gh api %s failed: %s" % (path, out.stderr.strip()[:300]))
    return json.loads(out.stdout or "null")
def verdict(sha):
    pulls = [p for p in (gh("repos/%s/commits/%s/pulls" % (REPO, sha)) or [])
             if p.get("merged_at") and p.get("merge_commit_sha") == sha and (p.get("base") or {}).get("ref") == "main"]
    if len(pulls) != 1:
        return "block", "no single merged PR into main has %s as its merge commit (a direct push is not deployable)" % sha
    pr = pulls[0]; head = (pr.get("head") or {}).get("sha", "")
    runs = (gh("repos/%s/commits/%s/check-runs?check_name=%s&filter=latest" % (REPO, head, CHECK.replace(" ", "%20"))) or {}).get("check_runs") or []
    if not runs:
        return "wait", "PR #%s head %s has no %r check yet" % (pr.get("number"), head[:12], CHECK)
    run = max(runs, key=lambda r: r.get("id") or 0)
    if run.get("status") != "completed":
        return "wait", "%r is %s on PR #%s" % (CHECK, run.get("status"), pr.get("number"))
    if run.get("conclusion") != "success":
        return "block", "%r concluded %r on PR #%s - only success releases a deploy" % (CHECK, run.get("conclusion"), pr.get("number"))
    return "pass", "%r success on PR #%s (head %s)" % (CHECK, pr.get("number"), head[:12])
if KIND == "ridealong":
    # Every first-parent commit between what serves and SHA ships too: each must have passed the same gate.
    # No waiting (they merged earlier) and no emergency bypass (that covers SHA's own PR only).
    bad = []
    for sha in os.environ.get("SHAS", "").split():
        state, why = verdict(sha)
        print("  ships along: %s %s" % (sha[:12], why))
        if state != "pass":
            bad.append(sha[:12])
    if bad:
        sys.exit("::error::refusing to deploy %s: commit(s) shipping with it lack a merged PR with a green %r: %s"
                 % (SHA, CHECK, " ".join(bad)))
    sys.exit(0)
if EMERGENCY:
    if len(REASON) < 10:
        sys.exit("::error::emergency needs a substantive reason (at least 10 characters)")
    state, why = verdict(SHA)
    print("::warning::TEST GATE BYPASSED (emergency) for %s: %s. State at bypass: %s - %s" % (SHA, REASON, state, why))
    sys.exit(0)
deadline = time.time() + int(os.environ["DEADLINE_MINUTES"]) * 60
while True:
    state, why = verdict(SHA)
    print("  " + why)
    if state == "pass":
        sys.exit(0)
    if state == "block":
        sys.exit("::error::refusing to deploy %s: %s" % (SHA, why))
    if time.time() > deadline:
        sys.exit("::error::the required check never reported on %s; an absence of evidence is not a pass" % SHA)
    subprocess.run([os.environ["SLEEP"], "20"])
PYGATE
# shellcheck disable=SC2153  # REPO is the caller's env (need REPO in each step)
gate_py(){ REPO="$REPO" SHA="$SHA" GH="$GH" SLEEP="$SLEEP" EMERGENCY="${EMERGENCY:-0}" REASON="${REASON:-}" \
  DEADLINE_MINUTES="${DEADLINE_MINUTES:-30}" REQUIRED_CHECK="${REQUIRED_CHECK:-CI Entrypoint}" SHAS="${SHAS:-}" \
  python3 -c "$GATE_PY" "$1"; }

case "$STEP" in
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
arm-check)
  # Run first in test-gate AND again first in deploy (after its environment gate), so a disarm or a hold set
  # while a run waits stops it before anything touches prod. Exact and case-sensitive on purpose: a job
  # `if: vars.X == 'true'` also passes for `TRUE` or `True`, and `== ''` passes for a hold of spaces.
  [ "${DEPLOY_ENABLED-}" = true ] || die "the deploy switch is not exactly 'true' (disarmed); nothing deployed"
  [ -z "${HOLD-}" ] || die "PROD_DEPLOY_HOLD is set ($(clean "$HOLD")); clear the repository variable, then re-run"
  if [ "${MODE:-}" = dispatch ]; then
    [ -n "$(printf '%s' "${REASON:-}" | tr -d '[:space:]')" ] || die "the reason input is blank"
    echo "manual deploy of ${SHA:-?} by ${GITHUB_ACTOR:-?}: $(clean "${REASON:-}") (emergency=${EMERGENCY:-0})"
  fi
  echo "armed, no prod hold"
  ;;
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test-gate)
  # The gateway repo runs no tests on push to main: its gates run on the PULL REQUEST, and `CI Entrypoint`
  # is the one check that always runs and verifies every gate that should have run did, and passed. So the
  # verdict for a merge commit is that check on the head of the PR that produced it. Nothing but `success`
  # releases; silence, cancellation and skipped all block (deploy-prod.yml's rule).
  need REPO SHA
  sha_ok "$SHA" || die "SHA '$SHA' is not a full 40-character lowercase sha"
  gate_py gate
  ;;
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
resolve-image)
  # BY DIGEST, NEVER REBUILT. Repositories are tried in order and only "not found" falls through (any other
  # error is a refusal: a PERMISSION_DENIED must not silently pick another repository's image). The gateway
  # order is pivota first, then pivota-gateway - pivota-backend's _gateway_image.sh order and reasoning.
  # MODE=auto (a merge) uses ONLY the immutable-tag repository CI pushes to: a tag there can never be
  # re-pointed, while `pivota` holds hand builds whose tags can. A dispatch may still reach an old hand build.
  need SHA IMAGE_NAME IMAGE_REPOS IMAGE_REGISTRY
  sha_ok "$SHA" || die "SHA '$SHA' is not a full 40-character lowercase sha"
  if [ "${MODE:-}" = auto ]; then
    need IMMUTABLE_IMAGE_REPO
    IMAGE_REPOS="$IMMUTABLE_IMAGE_REPO"
  fi
  deadline=$(( $(date +%s) + ${IMAGE_WAIT_SECONDS:-0} ))
  while :; do
    for repo in $IMAGE_REPOS; do
      ref="$IMAGE_REGISTRY/$repo/$IMAGE_NAME"
      rc=0; err="$STATE_DIR/img.err"
      digest="$("$GCLOUD" artifacts docker images describe "$ref:$SHA" --format='value(image_summary.digest)' 2>"$err")" || rc=$?
      if [ "$rc" = 0 ]; then
        [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "$ref:$SHA answered without a sha256 digest"
        echo "image for $SHA: $ref@$digest"
        emit image "$ref@$digest"
        exit 0
      fi
      grep -qiE 'NOT_FOUND|not found' "$err" || { sed 's/^/  /' "$err" >&2; die "lookup of $ref:$SHA failed for a reason other than not-found; refusing to fall through"; }
    done
    [ "$(date +%s)" -lt "$deadline" ] || die "no $IMAGE_NAME image for $SHA in: $IMAGE_REPOS (it is built on merge by build-gateway-image.yml)"
    echo "  no image for $SHA yet; waiting"
    "$SLEEP" 30
  done
  ;;
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
backend-idle)
  # One prod change at a time: hold while pivota-backend's `deploy prod` has a run queued or in progress.
  need BACKEND_REPO
  wf="${BACKEND_WORKFLOW:-deploy-prod.yml}"
  deadline=$(( $(date +%s) + ${BACKEND_WAIT_SECONDS:-2700} ))
  while :; do
    busy=0
    for st in in_progress queued waiting pending requested; do
      n="$("$GH" api "repos/$BACKEND_REPO/actions/workflows/$wf/runs?status=$st&per_page=1" --jq .total_count)" \
        || die "could not read $BACKEND_REPO $wf runs; an unknown backend state must not deploy"
      [[ "$n" =~ ^[0-9]+$ ]] || die "unreadable run count for $BACKEND_REPO $wf"
      busy=$(( busy + n ))
    done
    [ "$busy" = 0 ] && { echo "no $BACKEND_REPO $wf run in flight"; exit 0; }
    [ "$(date +%s)" -lt "$deadline" ] || die "$BACKEND_REPO $wf stayed in flight; holding this deploy (re-run when it is done)"
    echo "  a backend deploy is in flight; waiting"
    "$SLEEP" 30
  done
  ;;
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
pregate)
  # The hand gate's open-order read, as a READ-ONLY Cloud Run job set up by the operator
  # (pivota-backend infra/gcp/setup_gateway_deploy_identities.sh). This identity can RUN it, never change
  # it. The job exits 0 whenever its read completed and prints one verdict line; the verdict is read
  # through a log view that shows that job's lines and nothing else. Missing verdict = not clear.
  need PROJECT REGION PREGATE_JOB LOG_VIEW
  deadline=$(( $(date +%s) + ${PREGATE_HOLD_SECONDS:-1200} ))
  while :; do
    verdict=""; rc=0
    exe="$("$GCLOUD" run jobs execute "$PREGATE_JOB" --project "$PROJECT" --region "$REGION" --wait --quiet \
      --format='value(metadata.name)' 2>"$STATE_DIR/pregate.err")" || rc=$?
    if [ "$rc" != 0 ] || [ -z "$exe" ]; then
      echo "  the pregate read did not complete (job failed; detail in Cloud Logging, not here)"
    else
      for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
        line="$("$GCLOUD" logging read \
          "labels.\"run.googleapis.com/execution_name\"=\"$exe\" AND textPayload:\"DEPLOY_PREGATE_VERDICT\"" \
          --project "$PROJECT" --bucket=_Default --location=global --view="$LOG_VIEW" \
          --freshness=1h --limit=5 --format='value(textPayload)' 2>/dev/null | grep -E '^DEPLOY_PREGATE_VERDICT ' | head -1 || true)"
        [ -n "$line" ] && break
        "$SLEEP" 15
      done
      case "$line" in
        "DEPLOY_PREGATE_VERDICT clear") verdict=clear ;;
        "DEPLOY_PREGATE_VERDICT hold")  verdict=hold ;;
        *) verdict=unread ;;
      esac
      echo "  pregate $exe: ${verdict}"
    fi
    [ "$verdict" = clear ] && { echo "no A2A/Reap order open and no orphan token"; exit 0; }
    [ "$(date +%s)" -lt "$deadline" ] \
      || die "pregate not clear (${verdict:-read failed}) for the whole hold window: an order is open or the read failed. Counts are in Cloud Logging (view $LOG_VIEW), never here. Re-run when clear."
    "$SLEEP" "${PREGATE_RETRY_SECONDS:-120}"
  done
  ;;
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
snapshot)
  need PROJECT REGION SERVICE
  svc > "$STATE_DIR/before.json" || die "cannot describe $SERVICE"
  prev="$(py serving "$STATE_DIR/before.json")"
  [ -n "$prev" ] || die "$SERVICE does not have exactly one revision at 100% (a split or a change in progress); refusing"
  rev "$prev" > "$STATE_DIR/prev_rev.json" || die "cannot describe serving revision $prev"
  prev_commit="$(py rev_commit "$STATE_DIR/prev_rev.json")"
  count="$(py env_count "$STATE_DIR/before.json")"
  fp="$(py fingerprint "$STATE_DIR/before.json")"
  # CONFIG=preserve copies the SERVICE TEMPLATE, which is the last revision CREATED, not the one serving.
  # They differ after a failed candidate or a hand edit; deploying then would ship that unserved config.
  # Refuse instead, and name what differs (names only).
  serving_fp="$(py fingerprint "$STATE_DIR/prev_rev.json")"
  if [ "$serving_fp" != "$fp" ]; then
    die "the service template's config differs from the serving revision's (names: $(py diff_names "$STATE_DIR/before.json" "$STATE_DIR/prev_rev.json")); a human decides which is right"
  fi
  if [ -n "${EXPECT_ENV_ABSENT:-}" ]; then
    hits="$(py env_names_matching "$STATE_DIR/before.json" "$EXPECT_ENV_ABSENT")"
    [ -z "$hits" ] || die "env names matching EXPECT_ENV_ABSENT are present: $hits"
  fi
  if [ -n "${EXPECT_SHAPE:-}" ]; then
    # shellcheck disable=SC2086  # EXPECT_SHAPE is a space-separated list of key=value rules
    broken="$(py shape "$STATE_DIR/before.json" $EXPECT_SHAPE)"
    [ -z "$broken" ] || die "$SERVICE's live shape breaks: $broken (fix the service by a reviewed change; this workflow never reshapes it)"
  fi
  # Only validated shapes reach $GITHUB_OUTPUT: a value with a newline could forge another output line.
  rev_ok "$prev" || die "the serving revision name is not a Cloud Run revision name"
  sha_ok "$prev_commit" || { echo "  the serving revision's PIVOTA_COMMIT_SHA is missing or not a full sha"; prev_commit=""; }
  [[ "$count" =~ ^[0-9]+$ ]] && [[ "$fp" =~ ^[0-9a-f]{64}$ ]] || die "unreadable env count or fingerprint"
  echo "serving $prev (commit ${prev_commit:-<unknown>}), $count env entries, config fingerprint ${fp:0:16}"
  emit prev_revision "$prev"; emit prev_commit "$prev_commit"; emit env_count "$count"; emit env_fingerprint "$fp"
  ;;
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
check-commit)
  # MODE=auto (merge-triggered): SHA must be on main and a DESCENDANT of the serving commit - a later merge
  # can never be replaced by an earlier one. MODE=dispatch: any commit on main, and a non-descendant is
  # announced as a ROLLBACK. Equal to what serves = nothing to do.
  # RIDE-ALONG: test-gate proved SHA's own PR. Every OTHER first-parent commit in PREV..SHA ships too (a
  # merge whose deploy was skipped, superseded or disarmed), so each must have its own merged PR with a
  # green CI Entrypoint. An unknown serving commit means what ships cannot be listed: refuse.
  need SHA MODE REPO
  sha_ok "$SHA" || die "SHA '$SHA' is not a full 40-character lowercase sha"
  "$GIT" fetch --no-tags --quiet origin +refs/heads/main:refs/remotes/origin/main
  "$GIT" merge-base --is-ancestor "$SHA" origin/main || die "$SHA is not on main; only merged commits deploy"
  if [ "${PREV_COMMIT:-}" = "$SHA" ]; then echo "$SHA already serves; nothing to deploy"; emit noop true; exit 0; fi
  if ! sha_ok "${PREV_COMMIT:-}" || ! "$GIT" cat-file -e "${PREV_COMMIT}^{commit}" 2>/dev/null; then
    die "the serving commit is unknown or not in this repository's history, so what this deploy ships cannot be listed; deploy by hand once"
  fi
  if "$GIT" merge-base --is-ancestor "$PREV_COMMIT" "$SHA"; then
    echo "forward: $("$GIT" rev-list --count "$PREV_COMMIT..$SHA") commit(s) from $PREV_COMMIT ship in this deploy"
    "$GIT" log --max-count=50 --format='  %h %s' "$PREV_COMMIT..$SHA"
  elif [ "$MODE" = dispatch ]; then
    echo "::warning::ROLLBACK/sideways: $SHA is not a descendant of the serving commit $PREV_COMMIT"
  else
    die "$SHA is not a descendant of the serving commit $PREV_COMMIT; a merge-triggered run never moves backwards (dispatch it to roll back)"
  fi
  n="$("$GIT" rev-list --count --first-parent "$PREV_COMMIT..$SHA")"
  [ "$n" -le "${RIDEALONG_MAX:-200}" ] || die "$n first-parent commits would ship; more than ${RIDEALONG_MAX:-200} is not checked one by one - deploy a nearer commit first"
  SHAS="$("$GIT" rev-list --first-parent "$PREV_COMMIT..$SHA" | { grep -vx "$SHA" || true; } | tr '\n' ' ')"
  if [ -n "${SHAS// /}" ]; then SHAS="$SHAS" gate_py ridealong; else echo "no other commit ships with $SHA"; fi
  emit noop false
  ;;
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
candidate)
  # CONFIG=preserve: only --image (a digest) and PIVOTA_COMMIT_SHA are sent. `services update` copies every
  # other env var, secret, volume, account, network and scaling setting from the template (proven equal to
  # the serving revision by `snapshot`). PIVOTA_COMMIT_SHA is written on every deploy so a revision can never
  # inherit the previous commit's stamp. --no-traffic + a tag: the candidate serves nothing until promote.
  need PROJECT REGION SERVICE SHA IMAGE PREV_REVISION ENV_COUNT ENV_FINGERPRINT
  [[ "$IMAGE" =~ @sha256:[0-9a-f]{64}$ ]] || die "IMAGE must be a digest reference"
  tag="c-${SHA:0:12}"
  cleanup_tag(){ "$GCLOUD" run services update-traffic "$SERVICE" --project "$PROJECT" --region "$REGION" --remove-tags="$tag" --quiet >/dev/null 2>&1 || true; }
  "$GCLOUD" run services update "$SERVICE" --project "$PROJECT" --region "$REGION" \
    --image "$IMAGE" --update-env-vars "PIVOTA_COMMIT_SHA=$SHA" --tag "$tag" --no-traffic --quiet \
    || { cleanup_tag; die "the candidate revision did not become ready (prod untouched: traffic never moved)"; }
  svc > "$STATE_DIR/after.json" || { cleanup_tag; die "cannot describe $SERVICE after the update"; }
  read -r created ready <<<"$(py latest "$STATE_DIR/after.json")"
  fail(){ cleanup_tag; die "$1 (prod untouched: the candidate never took traffic)"; }
  [ -n "$created" ] && [ "$created" != "$PREV_REVISION" ] || fail "no new revision was created"
  [ "$created" = "$ready" ] || fail "candidate $created is not the latest READY revision"
  [ "$(py serving "$STATE_DIR/after.json")" = "$PREV_REVISION" ] || fail "traffic moved off $PREV_REVISION during a --no-traffic update"
  after_count="$(py env_count "$STATE_DIR/after.json")"
  echo "env before=$ENV_COUNT after=$after_count"
  [ "$after_count" = "$ENV_COUNT" ] || fail "env count changed ($ENV_COUNT -> $after_count)"
  [ "$(py fingerprint "$STATE_DIR/after.json")" = "$ENV_FINGERPRINT" ] \
    || fail "config changed beyond PIVOTA_COMMIT_SHA (names: $(py diff_names "$STATE_DIR/before.json" "$STATE_DIR/after.json"))"
  echo "ENV PRESERVED (names, secret references and volumes identical; only PIVOTA_COMMIT_SHA moved)"
  rev "$created" > "$STATE_DIR/cand_rev.json" || fail "cannot describe $created"
  [ "$(py rev_commit "$STATE_DIR/cand_rev.json")" = "$SHA" ] || fail "candidate's PIVOTA_COMMIT_SHA is not $SHA"
  [ "$(py rev_image "$STATE_DIR/cand_rev.json")" = "$IMAGE" ] || fail "candidate's image is not the digest $IMAGE"
  url="$(py tag_url "$STATE_DIR/after.json" "$tag")"
  url_ok "$url" || fail "no Cloud Run URL for candidate tag $tag"
  # The URL stays in this job's private state dir for `probe`: never printed, never a job output.
  ( umask 077; printf '%s' "$url" > "$STATE_DIR/candidate_url" )
  rev_ok "$created" || fail "candidate revision name is not a Cloud Run revision name"
  echo "candidate $created at 0% behind tag $tag"
  emit candidate "$created"; emit candidate_tag "$tag"
  ;;
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
probe)
  # From INSIDE the VPC (the services' ingress refuses a runner). The job's exit code is the verdict; the
  # log is never consulted (ingestion lag stranded a healthy revision once). Two tries.
  # PROBE_TARGET=candidate: the tagged URL `candidate` left in this job's state dir; =service: the service
  # URL, described here. Either way the URL is never printed and never passes through workflow env (a
  # step's env is shown in the public log). PROBE_AUDIENCE_SERVICE=1 mints the ID token for the service URL.
  need PROJECT REGION PROBE_JOB PROBE_TARGET PROBE_PATH
  case "$PROBE_PATH" in /*) ;; *) die "PROBE_PATH must start with /";; esac
  [[ "$PROBE_PATH" =~ ^/[A-Za-z0-9/._-]*$ ]] || die "PROBE_PATH has characters a path should not"
  case "$PROBE_TARGET" in
    candidate) base="$(cat "$STATE_DIR/candidate_url" 2>/dev/null || true)" ;;
    service)   need SERVICE; svc > "$STATE_DIR/probe_svc.json" || die "cannot describe $SERVICE"; base="$(py service_url "$STATE_DIR/probe_svc.json")" ;;
    *) die "PROBE_TARGET must be candidate or service" ;;
  esac
  url_ok "$base" || die "no Cloud Run URL for the $PROBE_TARGET (not printed)"
  aud=""
  if [ "${PROBE_AUDIENCE_SERVICE:-0}" = 1 ]; then
    need SERVICE
    [ -s "$STATE_DIR/probe_svc.json" ] || svc > "$STATE_DIR/probe_svc.json" || die "cannot describe $SERVICE"
    aud="$(py service_url "$STATE_DIR/probe_svc.json")"; url_ok "$aud" || die "no service URL for the ID-token audience"
  fi
  [[ "${PROBE_EXPECT_SHA:-}" =~ ^([0-9a-f]{40})?$ ]] || die "PROBE_EXPECT_SHA must be empty or a full sha"
  [[ "${PROBE_REQUIRE_TRUE:-}" =~ ^[A-Za-z0-9_]*$ ]] || die "PROBE_REQUIRE_TRUE must be a plain JSON key"
  for try in 1 2; do
    if "$GCLOUD" run jobs execute "$PROBE_JOB" --project "$PROJECT" --region "$REGION" --wait --quiet \
         --update-env-vars "PROBE_URL=$base$PROBE_PATH,PROBE_EXPECT_SHA=${PROBE_EXPECT_SHA:-},PROBE_AUDIENCE=$aud,PROBE_REQUIRE_TRUE=${PROBE_REQUIRE_TRUE:-}" \
         >/dev/null 2>"$STATE_DIR/probe.err"; then
      echo "probe passed: the $PROBE_TARGET's $PROBE_PATH answered 200${PROBE_EXPECT_SHA:+ reporting $PROBE_EXPECT_SHA}${PROBE_REQUIRE_TRUE:+ with $PROBE_REQUIRE_TRUE=true}"
      exit 0
    fi
    echo "  probe try $try failed (detail in the job's Cloud Logging)"
    [ "$try" = 2 ] || "$SLEEP" 20
  done
  # A failed candidate keeps nothing: its tag would pin the revision (and its min instances) forever.
  if [ "$PROBE_TARGET" = candidate ] && [ -n "${CANDIDATE_TAG:-}" ]; then
    need SERVICE
    "$GCLOUD" run services update-traffic "$SERVICE" --project "$PROJECT" --region "$REGION" --remove-tags="$CANDIDATE_TAG" --quiet >/dev/null 2>&1 \
      && echo "removed candidate tag $CANDIDATE_TAG" || echo "::warning::could not remove candidate tag $CANDIDATE_TAG"
  fi
  die "the health probe failed: NOT promoting"
  ;;
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
promote)
  need PROJECT REGION SERVICE CANDIDATE
  # Written BEFORE the traffic call: a call that half-succeeds and then errors still triggers the rollback.
  emit promoted true
  emit promoted_at "$(date -u +%s)"
  "$GCLOUD" run services update-traffic "$SERVICE" --project "$PROJECT" --region "$REGION" \
    --to-revisions "$CANDIDATE=100" --quiet || die "traffic shift to $CANDIDATE failed"
  svc > "$STATE_DIR/promoted.json" || die "cannot describe $SERVICE after promotion"
  [ "$(py percent_of "$STATE_DIR/promoted.json" "$CANDIDATE")" = 100 ] || die "$CANDIDATE is not at 100% after promotion"
  echo "promoted $CANDIDATE to 100%"
  ;;
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
verify)
  need PROJECT REGION SERVICE CANDIDATE SHA IMAGE ENV_COUNT ENV_FINGERPRINT PROMOTED_AT
  window="${VERIFY_WINDOW_SECONDS:-600}"; lag="${METRIC_LAG_SECONDS:-180}"
  end=$(( PROMOTED_AT + window ))
  # Watch the window, failing early if anything moves traffic off the new revision.
  while [ "$(date -u +%s)" -lt $(( end + lag )) ]; do
    svc > "$STATE_DIR/watch.json" || die "cannot describe $SERVICE during the watch"
    [ "$(py percent_of "$STATE_DIR/watch.json" "$CANDIDATE")" = 100 ] || die "$CANDIDATE left 100% during the watch window"
    "$SLEEP" 60
  done
  svc > "$STATE_DIR/final.json" || die "cannot describe $SERVICE"
  [ "$(py percent_of "$STATE_DIR/final.json" "$CANDIDATE")" = 100 ] || die "$CANDIDATE is not at 100%"
  final_count="$(py env_count "$STATE_DIR/final.json")"
  echo "env before=$ENV_COUNT after=$final_count"
  [ "$final_count" = "$ENV_COUNT" ] || die "env count changed ($ENV_COUNT -> $final_count)"
  [ "$(py fingerprint "$STATE_DIR/final.json")" = "$ENV_FINGERPRINT" ] || die "config changed after promotion"
  rev "$CANDIDATE" > "$STATE_DIR/final_rev.json" || die "cannot describe $CANDIDATE"
  [ "$(py rev_commit "$STATE_DIR/final_rev.json")" = "$SHA" ] || die "serving revision's PIVOTA_COMMIT_SHA is not $SHA"
  [ "$(py rev_image "$STATE_DIR/final_rev.json")" = "$IMAGE" ] || die "serving revision's image is not $IMAGE"
  # The health window: Cloud Monitoring request counts for THIS revision, by response class. Metrics, not
  # logs: this identity cannot read request logs. Only the verdict is printed (public log).
  start_ts="$(date -u -r "$PROMOTED_AT" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "@$PROMOTED_AT" +%Y-%m-%dT%H:%M:%SZ)"
  end_ts="$(date -u -r "$end" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "@$end" +%Y-%m-%dT%H:%M:%SZ)"
  token="$("$GCLOUD" auth print-access-token)" || die "cannot mint a Monitoring token"
  filter="metric.type=\"run.googleapis.com/request_count\" AND resource.labels.service_name=\"$SERVICE\" AND resource.labels.revision_name=\"$CANDIDATE\""
  "$CURL" -fsS --max-time 60 -G "https://monitoring.googleapis.com/v3/projects/$PROJECT/timeSeries" \
    -H "Authorization: Bearer $token" \
    --data-urlencode "filter=$filter" \
    --data-urlencode "interval.startTime=$start_ts" --data-urlencode "interval.endTime=$end_ts" \
    --data-urlencode "aggregation.alignmentPeriod=${window}s" \
    --data-urlencode "aggregation.perSeriesAligner=ALIGN_SUM" \
    --data-urlencode "aggregation.crossSeriesReducer=REDUCE_SUM" \
    --data-urlencode "aggregation.groupByFields=metric.labels.response_code_class" \
    > "$STATE_DIR/metrics.json" || die "could not read request metrics for $CANDIDATE (treated as a failed window)"
  read -r n5 total <<<"$(py metric_sum "$STATE_DIR/metrics.json")"
  if [ "${REQUIRE_TRAFFIC:-1}" = 1 ] && [ "$total" = 0 ]; then
    die "no requests reached $CANDIDATE in the window; cannot call it healthy"
  fi
  [ "$n5" -le "${MAX_5XX:-0}" ] || die "$n5 5xx response(s) from $CANDIDATE in the window (allowed ${MAX_5XX:-0})"
  echo "VERIFIED $CANDIDATE: 100%, env unchanged, commit $SHA, image by digest, 5xx in window: 0$([ "$total" = 0 ] && echo ' (no traffic in window)')"
  ;;
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
rollback)
  # Back to the revision that served before - but ONLY while this run's candidate still holds traffic. If
  # anything else holds traffic (a newer deploy, a hand rollback), this run no longer owns the service:
  # warn and stop, never overwrite it. The candidate is this run's output or, when that output was lost
  # (a cancelled step), the revision behind this commit's tag c-<sha12>.
  need PROJECT REGION SERVICE PREV_REVISION
  rev_ok "$PREV_REVISION" || die "PREV_REVISION is not a revision name"
  tag="${CANDIDATE_TAG:-}"; [ -n "$tag" ] || { sha_ok "${SHA:-}" && tag="c-${SHA:0:12}"; }
  svc > "$STATE_DIR/rb.json" || die "cannot describe $SERVICE"
  cand="${CANDIDATE:-}"; [ -n "$cand" ] || [ -z "$tag" ] || cand="$(py tag_revision "$STATE_DIR/rb.json" "$tag")"
  live="$(py live "$STATE_DIR/rb.json")"
  others=""; cand_pct=0
  for kv in $live; do
    name="${kv%=*}"; pct="${kv#*=}"
    if [ -n "$cand" ] && [ "$name" = "$cand" ]; then cand_pct="$pct"
    elif [ "$name" != "$PREV_REVISION" ]; then others="$others $name"; fi
  done
  remove_tag(){ [ -z "$tag" ] || "$GCLOUD" run services update-traffic "$SERVICE" --project "$PROJECT" --region "$REGION" \
    --remove-tags="$tag" --quiet >/dev/null 2>&1 || echo "note: could not remove tag $tag"; }
  if [ "$live" = "$PREV_REVISION=100" ]; then
    echo "$PREV_REVISION already serves 100%; nothing to roll back"; remove_tag; exit 0
  fi
  if [ -n "$others" ]; then
    echo "::warning::NOT ROLLING BACK: another revision holds traffic ($live); this run no longer owns $SERVICE. Check it by hand."
    exit 0
  fi
  if [ "$cand_pct" = 0 ]; then
    echo "::warning::NOT ROLLING BACK: cannot show this run's candidate holds traffic ($live). Check $SERVICE by hand."
    exit 0
  fi
  "$GCLOUD" run services update-traffic "$SERVICE" --project "$PROJECT" --region "$REGION" \
    --to-revisions "$PREV_REVISION=100" --quiet || die "ROLLBACK FAILED: route $SERVICE to $PREV_REVISION by hand NOW"
  svc > "$STATE_DIR/rb2.json" || die "cannot confirm the rollback"
  [ "$(py percent_of "$STATE_DIR/rb2.json" "$PREV_REVISION")" = 100 ] || die "ROLLBACK UNCONFIRMED: $PREV_REVISION is not at 100%"
  echo "::warning::ROLLED BACK $SERVICE from $cand to $PREV_REVISION (100%)"
  remove_tag
  ;;
# ─────────────────────────────────────────────────────────────────────────────────────────────────────────
sweep-tags)
  # A tagged revision is never garbage-collected and keeps min-instances running on old secret versions
  # (deploy_gateway.sh's sweep_stale_tags). Only c-* tags on 0% revisions; best-effort.
  need PROJECT REGION SERVICE
  svc > "$STATE_DIR/sweep.json" || { echo "note: cannot describe $SERVICE for the tag sweep"; exit 0; }
  stale="$(py stale_tags "$STATE_DIR/sweep.json")"
  [ -n "$stale" ] || { echo "no stale candidate tags"; exit 0; }
  "$GCLOUD" run services update-traffic "$SERVICE" --project "$PROJECT" --region "$REGION" --remove-tags="$stale" --quiet >/dev/null 2>&1 \
    && echo "retired stale candidate tags: $stale" || echo "::warning::could not remove stale tags ($stale)"
  ;;
*)
  echo "usage: $0 arm-check|test-gate|resolve-image|backend-idle|pregate|snapshot|check-commit|candidate|probe|promote|verify|rollback|sweep-tags" >&2
  exit 2 ;;
esac
