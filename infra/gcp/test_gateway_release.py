"""No network, real credentials, or gcloud. Run with unittest discovery in infra/gcp."""

import copy
import json
import unittest
from unittest.mock import patch

import gateway_release as g

HEAD, BASE, LIVE = "a" * 40, "b" * 40, "c" * 40
DIGEST = "sha256:" + "d" * 64
TAG = "pr-" + HEAD[:16]
REV = "gateway-" + TAG
OLD, OLD_TAG = "gateway-old", "c-" + LIVE[-12:]
READY = [{"type": "Ready", "status": "True"}]


class Source(unittest.TestCase):
    def setUp(self):
        self.env = {
            "GITHUB_EVENT_NAME": "push",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_SHA": HEAD,
            "GITHUB_RUN_ATTEMPT": "1",
            "GITHUB_REPOSITORY": g.REPO,
        }
        repo = {"full_name": g.REPO}
        self.event = {
            "ref": "refs/heads/main",
            "before": BASE,
            "after": HEAD,
            "repository": repo,
            "forced": False,
            "created": False,
            "deleted": False,
        }
        self.pr = {
            "number": 77,
            "merged_at": "now",
            "merge_commit_sha": HEAD,
            "base": {"repo": repo, "ref": "main"},
            "head": {"repo": repo},
        }
        self.mark = BASE + " " + LIVE
        self.files = g.MARKER
        self.pulls = [self.pr]
        self.main = HEAD
        self.start = patch.object(g, "run", side_effect=self.command)
        self.start.start()
        self.addCleanup(self.start.stop)

    def command(self, *args):
        if args[0] == "gh":
            if args[-1].endswith("/pulls"):
                return json.dumps(self.pulls)
            if args[-1].endswith("/files"):
                return json.dumps([{"filename": g.MARKER, "status": "modified"}])
            return json.dumps({"object": {"sha": self.main}})
        self.assertEqual(args[0], "git")
        return {
            "rev-parse": HEAD if args[-1] == "HEAD" else BASE,
            "diff": self.files,
            "ls-tree": "100644 blob x",
            "show": self.mark,
            "merge-base": "",
        }[args[1]]

    def test_exact_release(self):
        self.assertEqual(g.verify(self.event, self.env), (HEAD, LIVE))

    def test_ordinary_merges_do_not_release(self):
        self.files = "src/server.js"
        self.assertIsNone(g.verify(self.event, self.env))

    def test_dispatch_rerun_tag_and_force(self):
        for key, value in (
            ("GITHUB_EVENT_NAME", "workflow_dispatch"),
            ("GITHUB_REF", "refs/tags/v1"),
            ("GITHUB_RUN_ATTEMPT", "2"),
            ("GITHUB_REPOSITORY", "fork/agent"),
        ):
            with self.subTest(key=key), self.assertRaises(RuntimeError):
                g.verify(self.event, {**self.env, key: value})
        with self.assertRaises(RuntimeError):
            g.verify({**self.event, "forced": True}, self.env)

    def test_direct_push_and_wrong_merge_cannot_promote(self):
        for items in (
            [],
            [self.pr, self.pr],
            [{**self.pr, "merge_commit_sha": BASE}],
            [{**self.pr, "merged_at": None}],
        ):
            self.pulls = items
            with self.assertRaises(RuntimeError):
                g.verify(self.event, self.env)

    def test_stale_or_mixed_change(self):
        for key, value in (("main", BASE), ("mark", HEAD + " " + LIVE), ("files", g.MARKER + "\nsrc/server.js")):
            with patch.object(self, key, value), self.assertRaises(RuntimeError):
                g.verify(self.event, self.env)


class Rollout(unittest.TestCase):
    def setUp(self):
        self.ops = []
        self.live = OLD
        self.tags = {OLD_TAG: OLD}
        self.latest = OLD
        self.bad = ""
        self.calls = 0
        for fn, impl in (("cloud", self.cloud), ("current", self.current), ("run", self.probe)):
            mock = patch.object(g, fn, side_effect=impl)
            mock.start()
            self.addCleanup(mock.stop)
        wait = patch.object(g.time, "sleep")
        wait.start()
        self.addCleanup(wait.stop)

    def current(self, sha):
        self.calls += 1
        self.assertEqual(sha, HEAD)
        if self.bad == "moved" and self.calls > 1:
            raise RuntimeError("stale")

    def probe(self, *args):
        self.assertEqual(args[0], "curl")
        self.assertNotIn("-L", args)
        private = "---" in args[-1]
        current = REV if private else self.live
        sha = LIVE if current == OLD else HEAD
        body = {"ok": True, "required_routes_ok": True, "version": {"commit": sha[:12], "deployment_id": current}}
        if private:
            if self.bad == "wrong":
                body["version"]["commit"] = LIVE[:12]
            if self.bad == "redirect":
                return json.dumps(body) + "\n302"
            if self.bad == "unhealthy":
                body["required_routes_ok"] = False
        if current == REV and not private and self.bad == "public":
            body["ok"] = False
        return json.dumps(body) + "\n200"

    def cloud(self, noun, verb, name, *flags):
        if noun == "revisions":
            sha = LIVE if name == OLD else HEAD
            values = [{"name": "PIVOTA_COMMIT_SHA", "value": sha}]
            if self.bad == "payment":
                values.append({"name": "AGENPAS_VIC_REUSE_ENABLED", "value": "1"})
            return json.dumps(
                {
                    "metadata": {"name": name},
                    "spec": {"containers": [{"env": values}]},
                    "status": {
                        "conditions": READY,
                        "imageDigest": "wrong" if self.bad == "digest" else g.IMAGE + "@" + DIGEST,
                    },
                }
            )
        self.assertEqual(name, "gateway")
        if verb == "describe":
            traffic = [{"revisionName": self.live, "percent": 100}]
            for tag, rev in self.tags.items():
                traffic.append({"tag": tag, "revisionName": rev, "url": f"https://{tag}---gateway-xyz.a.run.app"})
            if self.bad == "split":
                traffic.append({"revisionName": "other", "percent": 10})
            if self.bad == "foreign" and self.latest == REV and self.calls >= 2:
                traffic.append({"tag": "another", "revisionName": "gateway-other"})
            if self.bad == "late" and self.live == REV and TAG not in self.tags:
                traffic.append({"tag": "another", "revisionName": "gateway-other"})
            generation = 12 if self.bad == "change" and self.calls else 11
            latest = "gateway-other" if self.bad == "raced" and self.latest == REV else self.latest
            return json.dumps(
                {
                    "metadata": {"generation": generation},
                    "status": {
                        "observedGeneration": 10 if self.bad == "unobserved" else generation,
                        "traffic": traffic,
                        "conditions": READY,
                        "latestCreatedRevisionName": latest,
                        "latestReadyRevisionName": latest,
                    },
                }
            )
        self.ops.append((verb, flags))
        if verb == "update":
            self.assertIn("--no-traffic", flags)
            self.assertIn("--image=" + g.IMAGE + "@" + DIGEST, flags)
            self.assertIn("--tag=" + TAG, flags)
            self.latest = REV
            self.tags[TAG] = REV
        elif flags[0].startswith("--remove-tags="):
            del self.tags[flags[0].split("=")[1]]
        else:
            self.assertEqual(flags, ("--to-revisions=" + REV + "=100",))
            self.live = REV

    def test_exact_promote(self):
        g.release(HEAD, LIVE, DIGEST)
        self.assertEqual(self.live, REV)
        self.assertEqual(self.tags, {})

    def test_block_before_candidate(self):
        for bad in ("split", "payment"):
            self.bad = bad
            with self.assertRaises(RuntimeError):
                g.release(HEAD, LIVE, DIGEST)
        self.tags["unknown"] = OLD
        self.bad = ""
        with self.assertRaises(RuntimeError):
            g.release(HEAD, LIVE, DIGEST)
        self.assertEqual(self.ops, [])

    def test_rollback_or_unobserved_state_blocks_before_update(self):
        for bad in ("rollback", "unobserved", "change"):
            self.calls = 0
            self.bad = bad
            self.latest = "gateway-other" if bad == "rollback" else OLD
            with self.subTest(bad=bad), self.assertRaises(RuntimeError):
                g.release(HEAD, LIVE, DIGEST)
            self.assertEqual(self.ops, [])

    def test_foreign_tags_block_without_deleting_them(self):
        for bad in ("foreign", "late"):
            self.latest = OLD
            self.calls = 0
            self.bad = bad
            with self.subTest(bad=bad), self.assertRaises(RuntimeError):
                g.release(HEAD, LIVE, DIGEST)
            self.assertEqual(self.live, OLD if bad == "foreign" else REV)
            self.assertNotIn("another", str(self.ops))

    def test_ambiguous_candidate_never_promotes(self):
        for bad in ("moved", "wrong", "redirect", "unhealthy", "digest", "raced"):
            self.bad = bad
            self.calls = 0
            self.latest = OLD
            original = copy.copy(self.tags)
            with self.subTest(bad=bad), self.assertRaises(RuntimeError):
                g.release(HEAD, LIVE, DIGEST)
            self.assertEqual(self.tags, original)
            self.assertEqual(self.live, OLD)

    def test_failed_public_verification_is_red(self):
        self.bad = "public"
        with self.assertRaises(RuntimeError):
            g.release(HEAD, LIVE, DIGEST)
        self.assertEqual(self.live, REV)
        self.assertEqual(self.tags, {OLD_TAG: OLD})


if __name__ == "__main__":
    unittest.main()
