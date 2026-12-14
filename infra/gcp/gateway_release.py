"""Protected release-PR job only. No deployment inputs outside the merge event and CI build."""

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

REPO = "pengxu9-rgb/PIVOTA-Agent"
MARKER = "infra/gcp/gateway-release.txt"
IMAGE = "us-west1-docker.pkg.dev/pivota-shared/pivota-gateway/gateway"
SHA = r"[0-9a-f]{40}"
CLOUD = ["--project=pivota-prod", "--region=us-west1", "--quiet", "--format=json"]


def need(ok, label):
    if not ok:
        raise RuntimeError(label)


def run(*args):
    # Do not log Cloud Run service documents, credentials, probe bodies or subprocess errors.
    result = subprocess.run(args, capture_output=True, check=False, timeout=360)
    need(result.returncode == 0, args[0] + " command failed")
    return result.stdout.decode().strip()


def github(path):
    return json.loads(run("gh", "api", "repos/" + REPO + "/" + path))


def current(sha):
    need(github("git/ref/heads/main")["object"]["sha"] == sha, "main has moved")


def verify(event, env):
    sha, base = event["after"], event["before"]
    need(
        env["GITHUB_EVENT_NAME"] == "push"
        and env["GITHUB_REF"] == event["ref"] == "refs/heads/main"
        and env["GITHUB_REPOSITORY"] == event["repository"]["full_name"] == REPO
        and event["forced"] is False
        and event["created"] is False
        and event["deleted"] is False
        and re.fullmatch(SHA, sha)
        and re.fullmatch(SHA, base)
        and env["GITHUB_SHA"] == sha == run("git", "rev-parse", "HEAD"),
        "expected a main merge",
    )
    files = run("git", "diff", "--no-renames", "--name-only", base, sha, "--").splitlines()
    if MARKER not in files:
        return None
    need(
        files == [MARKER] and env["GITHUB_RUN_ATTEMPT"] == "1" and run("git", "rev-parse", sha + "^1") == base,
        "expected a fresh release-only merge",
    )
    need(run("git", "ls-tree", sha, "--", MARKER).startswith("100644 blob "), "invalid release file")
    marker = run("git", "show", sha + ":" + MARKER)
    need(re.fullmatch(base + " " + SHA, marker), "expected reviewed base and current live commit")
    live = marker.split()[1]
    run("git", "merge-base", "--is-ancestor", live, base)
    prs = github("commits/" + sha + "/pulls")
    merged = [
        pr
        for pr in prs
        if pr.get("merged_at")
        and pr["merge_commit_sha"] == sha
        and pr["base"]["ref"] == "main"
        and pr["base"]["repo"]["full_name"] == REPO
        and pr["head"]["repo"]["full_name"] == REPO
    ]
    need(len(merged) == 1, "missing unique merged release PR")
    pr = merged[0]
    changed = github(f"pulls/{pr['number']}/files")
    need(
        [f["filename"] for f in changed] == [MARKER] and changed[0]["status"] in ("added", "modified"),
        "release PR changed code",
    )
    current(sha)
    return sha, live


def cloud(noun, verb, name, *flags):
    return run("gcloud", "run", noun, verb, name, *CLOUD, *flags)


def service():
    return json.loads(cloud("services", "describe", "gateway"))


def active(s):
    traffic = [(t.get("revisionName"), t.get("percent")) for t in s["status"]["traffic"] if t.get("percent")]
    need(
        len(traffic) == 1 and traffic[0][1] == 100 and re.fullmatch(r"gateway-[a-z0-9-]+", traffic[0][0]),
        "expected one revision serving 100 percent",
    )
    return traffic[0][0]


def ready(s):
    return any(c["type"] == "Ready" and c["status"] == "True" for c in s["status"]["conditions"])


def revision(name, sha, image=None):
    r = json.loads(cloud("revisions", "describe", name))
    need(r["metadata"]["name"] == name and ready(r), "revision is not ready")
    containers = r["spec"]["containers"]
    need(len(containers) == 1, "unexpected container layout")
    settings = {item["name"]: item.get("value") for item in containers[0]["env"]}
    need(settings.get("PIVOTA_COMMIT_SHA") == sha, "revision commit mismatch")
    for key in (
        "AGENPAS_PSA_REVIEW_ENABLED",
        "AGENPAS_VIC_REUSE_ENABLED",
        "AGENPAS_VIC_REMEDIATION_ENABLED",
        "AGENPAS_VIC_SANDBOX_ENABLED",
        "AGENPAS_VIC_SANDBOX_WRITES_ENABLED",
        "KERNEL_CHARGE_PENDING_RECONCILE_MODE",
    ):
        need(settings.get(key, "") in ("", "0", "off", "false"), "unexpected payment worker or VIC setting")
    if image:
        need(r["status"]["imageDigest"] == image, "revision digest mismatch")


def healthy(url, sha, name):
    for delay in (0, 2, 4, 8, 12):
        time.sleep(delay)
        try:
            result = run(
                "curl",
                "-q",
                "--silent",
                "--max-time",
                "12",
                "--noproxy",
                "*",
                "--proto",
                "=https",
                "--write-out",
                "\n%{http_code}",
                url + "/health",
            )
            body, code = result.rsplit("\n", 1)
            doc = json.loads(body)
            if (
                code == "200"
                and doc["ok"] is True
                and doc["required_routes_ok"] is True
                and doc["version"]["commit"] == sha[:12]
                and doc["version"]["deployment_id"] == name
            ):
                return
        except (ValueError, KeyError, TypeError, RuntimeError):
            pass
    raise RuntimeError("health did not verify the intended revision")


def settled(s, latest):
    st = s["status"]
    generation = s["metadata"]["generation"]
    need(
        type(generation) is int
        and generation > 0
        and st["observedGeneration"] == generation
        and ready(s)
        and st["latestCreatedRevisionName"] == st["latestReadyRevisionName"] == latest,
        "service has an unobserved update or a different latest revision",
    )
    return generation


def tags(s):
    pairs = [(t["tag"], t["revisionName"]) for t in s["status"]["traffic"] if t.get("tag")]
    need(len(dict(pairs)) == len(pairs), "ambiguous traffic tags")
    return dict(pairs)


def baseline(s, prior, previous_tag):
    generation = settled(s, prior)
    old_tags = tags(s)
    need(active(s) == prior and old_tags in ({}, {previous_tag: prior}), "unexpected baseline or tags")
    return generation, old_tags


def candidate(s, prior, tag, name, expected_tags):
    st = s["status"]
    generation = settled(s, name)
    need(active(s) == prior and tags(s) == expected_tags, "traffic or tags changed")
    targets = [t for t in st["traffic"] if t.get("tag") == tag]
    need(
        len(targets) == 1 and targets[0]["revisionName"] == name and not targets[0].get("percent"),
        "candidate tag mismatch",
    )
    url = targets[0]["url"]
    need(re.fullmatch("https://" + tag + r"---gateway-[a-z0-9-]+\.a\.run\.app", url), "unexpected probe host")
    return url, generation


def release(sha, live, digest):
    need(re.fullmatch(r"sha256:[a-f0-9]{64}", digest), "missing fresh image digest")
    image = IMAGE + "@" + digest
    name, tag = "gateway-pr-" + sha[:16], "pr-" + sha[:16]
    old = service()
    prior = active(old)
    previous_tag = "c-" + live[-12:]
    before = baseline(old, prior, previous_tag)
    expected_tags = {**before[1], tag: name}
    revision(prior, live)
    healthy("https://gateway.pivota.cc", live, prior)
    current(sha)
    need(baseline(service(), prior, previous_tag) == before, "baseline changed during checks")
    # Update the existing service only. Do not change scaling, IAM, ingress, secret mounts or jobs.
    try:
        cloud(
            "services",
            "update",
            "gateway",
            "--image=" + image,
            "--no-traffic",
            "--tag=" + tag,
            "--revision-suffix=" + tag,
            "--update-env-vars=PIVOTA_COMMIT_SHA=" + sha,
        )
        url, generation = candidate(service(), prior, tag, name, expected_tags)
        revision(name, sha, image)
        healthy(url, sha, name)
        current(sha)
        need(candidate(service(), prior, tag, name, expected_tags) == (url, generation), "candidate changed")
        cloud("services", "update-traffic", "gateway", "--to-revisions=" + name + "=100")
        promoted = service()
        settled(promoted, name)
        need(active(promoted) == name and tags(promoted) == expected_tags, "traffic verification failed")
        healthy("https://gateway.pivota.cc", sha, name)
        # Retire the previous recorded deployment tag only after the new public revision is healthy.
        if any(
            t.get("tag") == previous_tag and t.get("revisionName") == prior and not t.get("percent")
            for t in service()["status"]["traffic"]
        ):
            cloud("services", "update-traffic", "gateway", "--remove-tags=" + previous_tag)
    finally:
        # Never remove another rollout's tag or change traffic on failure.
        if any(t.get("tag") == tag and t.get("revisionName") == name for t in service()["status"]["traffic"]):
            cloud("services", "update-traffic", "gateway", "--remove-tags=" + tag)
    final = service()
    settled(final, name)
    need(active(final) == name and not tags(final), "final traffic or tag verification failed")
    print("Verified gateway release", sha, name)


def main():
    (mode,) = sys.argv[1:]
    selection = verify(json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text()), os.environ)
    if mode == "verify":
        if selection:
            with open(os.environ["GITHUB_OUTPUT"], "a") as output:
                print("approved=true", file=output)
        return
    need(selection and mode in ("require", "release"), "no release PR")
    if mode == "release":
        release(*selection, os.environ["IMAGE_DIGEST"])


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as exc:
        sys.exit(str(exc))
    except (KeyError, ValueError, TypeError, OSError, subprocess.SubprocessError):
        sys.exit("Could not verify release. Inspect the deployment before another release PR.")
