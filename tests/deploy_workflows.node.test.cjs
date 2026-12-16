'use strict';

// The merge-triggered prod deploy workflows (.github/workflows/deploy-gateway-prod.yml,
// .github/workflows/deploy-guest-browser.yml) and the one script they run (scripts/deploy/cloud_run_release.sh).
//
// NO NETWORK, NO CLOUD. The workflows are parsed as YAML; the script is driven through its GCLOUD / GH / CURL
// injection points against fakes that answer from fixture files and record every call. Every env value in
// the fixtures carries a sentinel, so a step that printed one would fail the "never prints a value" cases.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const YAML = require('yaml');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/deploy/cloud_run_release.sh');
const GW = path.join(ROOT, '.github/workflows/deploy-gateway-prod.yml');
const GB = path.join(ROOT, '.github/workflows/deploy-guest-browser.yml');
const SHA = 'a'.repeat(40);
const DIGEST = `sha256:${'d'.repeat(64)}`;
const IMAGE = `us-west1-docker.pkg.dev/pivota-shared/pivota-gateway/gateway@${DIGEST}`;
const SENTINEL = 'SENTINEL-VALUE-NEVER-PRINTED';

const load = (p) => YAML.parse(fs.readFileSync(p, 'utf8'));
// The file without its comment lines: the comments explain what is banned, and may name it.
const code = (p) => fs.readFileSync(p, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const WORKFLOWS = [
  { file: GW, flag: 'GATEWAY_DEPLOY_ENABLED', group: 'deploy-prod-gateway', provider: 'github-gw-deploy', sa: 'sa-gateway-deploy@' },
  { file: GB, flag: 'GUEST_BROWSER_DEPLOY_ENABLED', group: 'deploy-prod-guest-browser', provider: 'github-gb-deploy', sa: 'sa-guest-browser-deploy@' },
];

function needsOf(job) {
  return [].concat(job.needs || []);
}
function reaches(jobs, name, target) {
  if (name === target) return true;
  return needsOf(jobs[name]).some((n) => reaches(jobs, n, target));
}
function runBlocks(wf) {
  return Object.values(wf.jobs).flatMap((j) => (j.steps || []).map((s) => s.run).filter(Boolean));
}

// ── workflow structure ───────────────────────────────────────────────────────────────────────────────────

const ORDER = ['test-gate', 'image-gate', 'deploy', 'verify', 'rollback'];
const DEPLOY_STEP_ORDER = ['arm-check', 'backend-idle', 'pregate', 'snapshot', 'check-commit', 'candidate', 'probe', 'promote'];

function needsOf(job) {
  return [].concat(job.needs || []);
}
function reaches(jobs, name, target) {
  if (name === target) return true;
  return needsOf(jobs[name]).some((n) => reaches(jobs, n, target));
}
function runBlocks(wf) {
  return Object.values(wf.jobs).flatMap((j) => (j.steps || []).map((s) => s.run).filter(Boolean));
}
function releaseStep(step) {
  const m = /^bash "\$RELEASE" ([a-z-]+)$/.exec(String(step.run || '').trim());
  return m ? m[1] : null;
}

for (const w of WORKFLOWS) {
  const name = path.basename(w.file);
  const wf = load(w.file);

  test(`${name}: DARK by default - the first gate needs the variable to be 'true', every job hangs off it`, () => {
    assert.deepEqual(Object.keys(wf.jobs), ORDER);
    assert.match(String(wf.jobs['test-gate'].if), new RegExp(`vars\\.${w.flag} == 'true'`));
    for (const job of ORDER.slice(1)) assert.ok(reaches(wf.jobs, job, 'test-gate'), `${job} does not depend on test-gate`);
    for (const job of ORDER.slice(0, -1)) assert.doesNotMatch(String(wf.jobs[job].if || ''), /always\(\)/, job);
  });

  test(`${name}: a disarm or a hold stops the deploy job when it starts - by condition AND by the exact script check`, () => {
    const dep = wf.jobs.deploy;
    assert.equal(dep.if, `vars.${w.flag} == 'true' && vars.PROD_DEPLOY_HOLD == ''`);
    const arm = dep.steps.find((s) => releaseStep(s) === 'arm-check');
    assert.ok(arm, 'deploy re-runs arm-check');
    assert.equal(arm.env.DEPLOY_ENABLED, `\${{ vars.${w.flag} }}`);
    assert.equal(arm.env.HOLD, '${{ vars.PROD_DEPLOY_HOLD }}');
    const tg = wf.jobs['test-gate'];
    assert.equal(releaseStep(tg.steps[1]), 'arm-check', 'test-gate starts with arm-check');
    assert.equal(tg.env.DEPLOY_ENABLED, `\${{ vars.${w.flag} }}`);
    assert.equal(tg.env.HOLD, '${{ vars.PROD_DEPLOY_HOLD }}');
  });

  test(`${name}: one deploy at a time, never cancelled mid-flight`, () => {
    assert.deepEqual(wf.concurrency, { group: w.group, 'cancel-in-progress': false });
  });

  test(`${name}: holds and pregate are the FIRST steps of deploy (after its environment gate), then the release in order`, () => {
    assert.deepEqual(needsOf(wf.jobs['image-gate']), ['test-gate']);
    assert.deepEqual(needsOf(wf.jobs.deploy).sort(), ['image-gate', 'test-gate']);
    assert.ok(wf.jobs.deploy.environment, 'deploy has an environment gate');
    assert.ok(needsOf(wf.jobs.verify).includes('deploy'));
    assert.deepEqual(needsOf(wf.jobs.rollback).sort(), ['deploy', 'verify']);
    const steps = wf.jobs.deploy.steps.map(releaseStep).filter(Boolean);
    assert.deepEqual(steps, DEPLOY_STEP_ORDER);
    assert.equal(releaseStep(wf.jobs.deploy.steps[1]), 'arm-check', 'nothing runs between checkout and arm-check');
    for (const [job, j] of Object.entries(wf.jobs)) {
      if (job === 'deploy') continue;
      for (const st of j.steps) assert.ok(!['backend-idle', 'pregate', 'promote'].includes(releaseStep(st)), `${job} must not ${releaseStep(st)}`);
    }
  });

  test(`${name}: deploys BY DIGEST and builds nothing; merges use only the immutable repository`, () => {
    const text = code(w.file);
    for (const banned of [/docker build/, /docker push/, /gcloud builds/, /--source/, /cloudbuild/]) assert.doesNotMatch(text, banned);
    assert.equal(wf.jobs.deploy.env.IMAGE, '${{ needs.image-gate.outputs.image }}');
    assert.equal(wf.env.IMMUTABLE_IMAGE_REPO, 'pivota-gateway');
  });

  test(`${name}: rollback keys on the snapshot (prev_revision), not on a promoted flag; never on a no-op`, () => {
    const cond = String(wf.jobs.rollback.if);
    assert.match(cond, /always\(\)/);
    assert.match(cond, /needs\.deploy\.outputs\.prev_revision != ''/);
    assert.match(cond, /needs\.deploy\.outputs\.noop != 'true'/);
    assert.match(cond, /needs\.deploy\.result != 'success' \|\| needs\.verify\.result != 'success'/);
    assert.doesNotMatch(cond, /promoted/);
    assert.equal(wf.jobs.rollback.env.PREV_REVISION, '${{ needs.deploy.outputs.prev_revision }}');
    assert.equal(wf.jobs.rollback.env.CANDIDATE, '${{ needs.deploy.outputs.candidate }}');
    assert.equal(releaseStep(wf.jobs.rollback.steps.at(-1)), 'rollback');
  });

  test(`${name}: Workload Identity pinned to its own provider and account; tooling is this workflow's commit`, () => {
    assert.match(wf.env.WIF_PROVIDER, new RegExp(`/providers/${w.provider}$`));
    assert.ok(wf.env.DEPLOY_SA.startsWith(w.sa));
    for (const [jobName, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps) {
        if (String(step.uses || '').startsWith('google-github-actions/auth')) {
          assert.equal(step.with.workload_identity_provider, '${{ env.WIF_PROVIDER }}', jobName);
          assert.equal(step.with.service_account, '${{ env.DEPLOY_SA }}', jobName);
        }
        if (String(step.uses || '').startsWith('actions/checkout')) assert.equal(step.with.ref, '${{ github.workflow_sha }}', jobName);
        if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/, `${jobName}: actions pinned to a commit`);
      }
    }
    assert.equal(wf.permissions['id-token'], 'write');
    assert.equal(wf.permissions.contents, 'read');
  });

  test(`${name}: every run block is one release step; no secrets, no expression in a shell, no URL in env`, () => {
    const text = code(w.file);
    assert.doesNotMatch(text, /secrets\./);
    for (const r of runBlocks(wf)) assert.match(r.trim(), /^bash "\$RELEASE" [a-z-]+$/, r);
    // A step's env is printed in the public log: no service or candidate URL may travel that way.
    assert.doesNotMatch(text, /PROBE_URL|candidate_url|service_url|run\.app/);
  });
}

test('gateway workflow: triggered by the image build of a PUSH to main or by dispatch; never reads github.sha', () => {
  const wf = load(GW);
  assert.deepEqual(Object.keys(wf.on).sort(), ['workflow_dispatch', 'workflow_run']);
  assert.deepEqual(wf.on.workflow_run, { workflows: ['Build gateway image'], types: ['completed'], branches: ['main'] });
  assert.equal(wf.env.SHA, "${{ github.event_name == 'workflow_run' && github.event.workflow_run.head_sha || inputs.sha }}");
  assert.doesNotMatch(code(GW), /github\.sha\b/);
  const gate = String(wf.jobs['test-gate'].if);
  assert.match(gate, /workflow_run\.conclusion == 'success'/);
  assert.match(gate, /workflow_run\.event == 'push'/);
  assert.match(gate, /workflow_run\.head_branch == 'main'/);
  assert.equal(load(path.join(ROOT, '.github/workflows/build-gateway-image.yml')).name, 'Build gateway image');
  assert.equal(wf.env.MAX_5XX, "${{ vars.GATEWAY_VERIFY_MAX_5XX || '0' }}");
  for (const rule of ['ingress=internal-and-cloud-load-balancing', 'max_scale=20', 'concurrency=20',
    'service_account=sa-gateway@pivota-prod.iam.gserviceaccount.com']) {
    assert.ok(wf.env.EXPECT_SHAPE.split(/\s+/).includes(rule), rule);
  }
  const probe = wf.jobs.deploy.steps.find((s) => releaseStep(s) === 'probe');
  assert.equal(probe.env.PROBE_TARGET, 'candidate');
  assert.equal(probe.env.PROBE_EXPECT_SHA, '${{ env.SHA }}');
  assert.equal(probe.env.CANDIDATE_TAG, '${{ steps.cand.outputs.candidate_tag }}');
});

test('guest browser workflow: dispatch only; the reviewed shape; promotion needs the sandbox proof', () => {
  const wf = load(GB);
  assert.deepEqual(Object.keys(wf.on), ['workflow_dispatch']);
  for (const rule of ['ingress=internal', 'max_scale=1', 'concurrency=4', 'cpu_throttling=false',
    'forbid=no-sandbox', 'forbid=disable-setuid-sandbox']) {
    assert.ok(wf.env.EXPECT_SHAPE.split(/\s+/).includes(rule), rule);
  }
  assert.equal(wf.env.HEALTH_REQUIRE_TRUE, 'sandbox', 'the sandbox proof is fixed, not a variable');
  assert.equal(wf.env.IMAGE_REPOS, 'pivota-gateway');
  for (const job of ['deploy', 'verify']) {
    const probe = wf.jobs[job].steps.find((s) => releaseStep(s) === 'probe');
    assert.equal(probe.env.PROBE_REQUIRE_TRUE, '${{ env.HEALTH_REQUIRE_TRUE }}', job);
    assert.equal(probe.env.PROBE_AUDIENCE_SERVICE, '1', job);
    assert.equal(probe.env.PROBE_TARGET, job === 'deploy' ? 'candidate' : 'service');
  }
  assert.doesNotMatch(code(GB), /--no-sandbox/);
});

test('the release script never builds, and its candidate sends only the image and the commit stamp', () => {
  const text = fs.readFileSync(SCRIPT, 'utf8');
  for (const banned of [/docker build/, /builds submit/, /--source/]) assert.doesNotMatch(text, banned);
  const update = text.split('\n').filter((l) => /run services update "\$SERVICE"/.test(l));
  assert.equal(update.length, 1);
  const call = text.slice(text.indexOf(update[0]), text.indexOf('--no-traffic --quiet') + 20);
  assert.match(call, /--image "\$IMAGE" --update-env-vars "PIVOTA_COMMIT_SHA=\$SHA" --tag "\$tag" --no-traffic/);
  for (const flag of ['--set-env-vars', '--env-vars-file', '--set-secrets', '--update-secrets', '--remove-env-vars', '--clear-env-vars', '--clear-secrets']) {
    assert.ok(!text.includes(flag), flag);
  }
});

// ── the script, driven against fakes ─────────────────────────────────────────────────────────────────────

function envList(extra = []) {
  return [
    { name: 'PIVOTA_COMMIT_SHA', value: 'b'.repeat(40) },
    { name: 'SOME_FLAG', value: SENTINEL },
    { name: 'DB_DSN', valueFrom: { secretKeyRef: { name: 'DSN_SECRET', key: 'latest' } } },
    ...extra,
  ];
}
function service({ traffic, env = envList(), annotations = {}, containerArgs = [], latest = ['rev-old', 'rev-old'] }) {
  return {
    kind: 'Service',
    metadata: { annotations: { 'run.googleapis.com/ingress': 'internal' } },
    spec: { template: { metadata: { annotations }, spec: { containerConcurrency: 4, serviceAccountName: 'sa-x', containers: [{ image: 'img', env, args: containerArgs }] } } },
    status: { url: 'https://svc-xyz-uw.a.run.app', latestCreatedRevisionName: latest[0], latestReadyRevisionName: latest[1], traffic },
  };
}
function revision(env, image = 'old-image') {
  return { kind: 'Revision', spec: { containers: [{ image, env }] } };
}

function harness(t, fixtures) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fx = path.join(dir, 'fx');
  fs.mkdirSync(fx);
  for (const [k, v] of Object.entries(fixtures)) fs.writeFileSync(path.join(fx, k), typeof v === 'string' ? v : JSON.stringify(v));
  if (!fixtures.phase) fs.writeFileSync(path.join(fx, 'phase'), 'before');
  const log = path.join(dir, 'calls.log');
  const gcloud = path.join(dir, 'gcloud');
  fs.writeFileSync(gcloud, `#!/usr/bin/env bash
FX=${JSON.stringify(fx)}
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
case "$*" in
  "run services describe"*) cat "$FX/svc_$(cat "$FX/phase").json" ;;
  "run revisions describe "*) cat "$FX/rev_$4.json" ;;
  "run services update-traffic"*)
     [ -f "$FX/traffic_rc" ] && exit "$(cat "$FX/traffic_rc")"
     case "$*" in *--to-revisions*) [ -f "$FX/next_traffic_phase" ] && cat "$FX/next_traffic_phase" > "$FX/phase" ;; esac ;;
  "run services update "*) [ -f "$FX/update_rc" ] && exit "$(cat "$FX/update_rc")"; echo after > "$FX/phase" ;;
  "artifacts docker images describe "*)
     ref="$5"; repo="$(echo "$ref" | cut -d/ -f3)"
     if [ -f "$FX/img_$repo" ]; then cat "$FX/img_$repo"; else echo "ERROR: NOT_FOUND: image not found" >&2; exit 1; fi ;;
  "run jobs execute"*) [ -f "$FX/job_rc" ] && exit "$(cat "$FX/job_rc")"; echo exec-1 ;;
  "logging read"*) cat "$FX/verdict" 2>/dev/null ;;
  "auth print-access-token") echo tok ;;
  *) echo "unexpected gcloud $*" >&2; exit 9 ;;
esac
`, { mode: 0o755 });
  const curl = path.join(dir, 'curl');
  fs.writeFileSync(curl, `#!/usr/bin/env bash\nprintf 'curl %s\\n' "$*" >> ${JSON.stringify(log)}\ncat ${JSON.stringify(path.join(fx, 'metrics.json'))}\n`, { mode: 0o755 });
  const gh = path.join(dir, 'gh');
  fs.writeFileSync(gh, `#!/usr/bin/env bash
FX=${JSON.stringify(fx)}
printf 'gh %s\\n' "$*" >> ${JSON.stringify(log)}
sha="$(printf '%s' "$2" | sed -E 's#.*/commits/([0-9a-f]+)/.*#\\1#')"
case "$2" in
  */pulls) if [ -f "$FX/pulls_$sha.json" ]; then cat "$FX/pulls_$sha.json"; else cat "$FX/pulls.json" 2>/dev/null || echo '[]'; fi ;;
  */check-runs*) if [ -f "$FX/checks_$sha.json" ]; then cat "$FX/checks_$sha.json"; else cat "$FX/checks.json" 2>/dev/null || echo '{}'; fi ;;
  */runs*) cat "$FX/backend_runs" 2>/dev/null || echo 0 ;;
esac
`, { mode: 0o755 });
  const out = path.join(dir, 'out');
  const run = (step, env = {}, opts = {}) => {
    const r = spawnSync('bash', [SCRIPT, step], {
      encoding: 'utf8',
      cwd: opts.cwd || dir,
      env: {
        PATH: process.env.PATH, HOME: dir, GCLOUD: gcloud, GH: gh, CURL: curl, SLEEP: 'true',
        STATE_DIR: path.join(dir, 'state'), OUT: out, PROJECT: 'p', REGION: 'r', SERVICE: 'svc', SHA, ...env,
      },
    });
    const outputs = fs.existsSync(out) ? Object.fromEntries(fs.readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2))) : {};
    return { ...r, all: `${r.stdout}${r.stderr}`, outputs, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
  };
  return { run, fx, dir, state: path.join(dir, 'state') };
}

const TRAFFIC_OLD = [{ revisionName: 'rev-old', percent: 100 }];
const TRAFFIC_CAND = [{ revisionName: 'rev-old', percent: 100 }, { revisionName: 'rev-new', percent: 0, tag: `c-${SHA.slice(0, 12)}`, url: 'https://c-aaa---svc-xyz-uw.a.run.app' }];
const TRAFFIC_NEW = [{ revisionName: 'rev-new', percent: 100, tag: `c-${SHA.slice(0, 12)}` }];
const NEW_ENV = envList().map((e) => (e.name === 'PIVOTA_COMMIT_SHA' ? { ...e, value: SHA } : e));

function happyFixtures(over = {}) {
  return {
    'svc_before.json': service({ traffic: TRAFFIC_OLD }),
    'svc_after.json': service({ traffic: TRAFFIC_CAND, env: NEW_ENV, latest: ['rev-new', 'rev-new'] }),
    'svc_promoted.json': service({ traffic: TRAFFIC_NEW, env: NEW_ENV, latest: ['rev-new', 'rev-new'] }),
    'rev_rev-old.json': revision(envList()),
    'rev_rev-new.json': revision(NEW_ENV, IMAGE),
    ...over,
  };
}

test('snapshot -> candidate: config preserved and proven; outputs carry names and counts, never a value', (t) => {
  const h = harness(t, happyFixtures());
  const snap = h.run('snapshot');
  assert.equal(snap.status, 0, snap.all);
  assert.equal(snap.outputs.prev_revision, 'rev-old');
  assert.equal(snap.outputs.env_count, '3');
  const cand = h.run('candidate', { IMAGE, PREV_REVISION: 'rev-old', ENV_COUNT: '3', ENV_FINGERPRINT: snap.outputs.env_fingerprint });
  assert.equal(cand.status, 0, cand.all);
  assert.match(cand.all, /ENV PRESERVED/);
  assert.equal(cand.outputs.candidate, 'rev-new');
  assert.equal(cand.outputs.candidate_url, undefined, 'the candidate URL is never a job output');
  assert.equal(snap.outputs.service_url, undefined, 'nor is the service URL');
  assert.equal(fs.readFileSync(path.join(h.state, 'candidate_url'), 'utf8'), 'https://c-aaa---svc-xyz-uw.a.run.app');
  assert.doesNotMatch(`${snap.all}${cand.all}`, /run\.app/, 'no URL in the log');
  assert.match(cand.calls, new RegExp(`run services update svc .*--image ${IMAGE.replace(/[.]/g, '\\.')} --update-env-vars PIVOTA_COMMIT_SHA=${SHA} --tag c-${SHA.slice(0, 12)} --no-traffic`));
  assert.ok(!`${snap.all}${cand.all}${fs.readFileSync(path.join(path.dirname(h.fx), 'out'), 'utf8')}`.includes(SENTINEL));
});

test('candidate: a changed env VALUE is refused, named, and the value is not printed; the tag is removed', (t) => {
  const changed = NEW_ENV.map((e) => (e.name === 'SOME_FLAG' ? { ...e, value: `${SENTINEL}-2` } : e));
  const h = harness(t, happyFixtures({ 'svc_after.json': service({ traffic: TRAFFIC_CAND, env: changed, latest: ['rev-new', 'rev-new'] }) }));
  const snap = h.run('snapshot');
  const cand = h.run('candidate', { IMAGE, PREV_REVISION: 'rev-old', ENV_COUNT: '3', ENV_FINGERPRINT: snap.outputs.env_fingerprint });
  assert.notEqual(cand.status, 0);
  assert.match(cand.all, /config changed beyond PIVOTA_COMMIT_SHA \(names: env:SOME_FLAG\)/);
  assert.ok(!cand.all.includes(SENTINEL));
  assert.match(cand.calls, /--remove-tags=c-/);
  assert.doesNotMatch(cand.calls, /--to-revisions/);
});

test('candidate: a dropped env entry fails on the count', (t) => {
  const fewer = NEW_ENV.filter((e) => e.name !== 'DB_DSN');
  const h = harness(t, happyFixtures({ 'svc_after.json': service({ traffic: TRAFFIC_CAND, env: fewer, latest: ['rev-new', 'rev-new'] }) }));
  const snap = h.run('snapshot');
  const cand = h.run('candidate', { IMAGE, PREV_REVISION: 'rev-old', ENV_COUNT: '3', ENV_FINGERPRINT: snap.outputs.env_fingerprint });
  assert.notEqual(cand.status, 0);
  assert.match(cand.all, /env count changed \(3 -> 2\)/);
});

test('snapshot: refuses when the template differs from what serves, or traffic is split', (t) => {
  const drifted = harness(t, happyFixtures({ 'rev_rev-old.json': revision(envList([{ name: 'HAND_EDIT', value: SENTINEL }])) }));
  const a = drifted.run('snapshot');
  assert.notEqual(a.status, 0);
  assert.match(a.all, /differs from the serving revision's \(names: env:HAND_EDIT\)/);
  assert.ok(!a.all.includes(SENTINEL));
  const split = harness(t, happyFixtures({ 'svc_before.json': service({ traffic: [{ revisionName: 'a', percent: 50 }, { revisionName: 'b', percent: 50 }] }) }));
  assert.match(split.run('snapshot').all, /exactly one revision at 100%/);
});

test('snapshot: EXPECT_ENV_ABSENT and the guest-browser shape refuse by name', (t) => {
  const h = harness(t, happyFixtures());
  const absent = h.run('snapshot', { EXPECT_ENV_ABSENT: '^SOME_' });
  assert.notEqual(absent.status, 0);
  assert.match(absent.all, /present: SOME_FLAG/);
  const shape = 'ingress=internal max_scale=1 concurrency=4 cpu_throttling=false forbid=no-sandbox forbid=disable-setuid-sandbox';
  const bad = harness(t, happyFixtures({
    'svc_before.json': service({ traffic: TRAFFIC_OLD, annotations: { 'autoscaling.knative.dev/maxScale': '2', 'run.googleapis.com/cpu-throttling': 'false' }, containerArgs: ['--no-sandbox'] }),
  }));
  const r = bad.run('snapshot', { EXPECT_SHAPE: shape });
  assert.notEqual(r.status, 0);
  assert.match(r.all, /max-instances/);
  assert.match(r.all, /forbidden-no-sandbox-in:args/);
  const good = harness(t, happyFixtures({
    'svc_before.json': service({ traffic: TRAFFIC_OLD, annotations: { 'autoscaling.knative.dev/maxScale': '1', 'run.googleapis.com/cpu-throttling': 'false' } }),
  }));
  assert.equal(good.run('snapshot', { EXPECT_SHAPE: shape }).status, 0);
  const setuid = harness(t, happyFixtures({
    'svc_before.json': service({ traffic: TRAFFIC_OLD, annotations: { 'autoscaling.knative.dev/maxScale': '1', 'run.googleapis.com/cpu-throttling': 'false' },
      env: envList([{ name: 'CHROMIUM_FLAGS', value: '--disable-setuid-sandbox' }]) }),
    'rev_rev-old.json': revision(envList([{ name: 'CHROMIUM_FLAGS', value: '--disable-setuid-sandbox' }])),
  }));
  const s2 = setuid.run('snapshot', { EXPECT_SHAPE: shape });
  assert.notEqual(s2.status, 0);
  assert.match(s2.all, /forbidden-disable-setuid-sandbox-in:env:CHROMIUM_FLAGS/);
});

test('resolve-image: by digest, pivota first, only not-found falls through; absent everywhere fails', (t) => {
  const h = harness(t, { img_pivota: '', 'img_pivota-gateway': DIGEST });
  fs.rmSync(path.join(h.fx, 'img_pivota'));
  const env = { IMAGE_NAME: 'gateway', IMAGE_REPOS: 'pivota pivota-gateway', IMAGE_REGISTRY: 'us-west1-docker.pkg.dev/pivota-shared' };
  const r = h.run('resolve-image', env);
  assert.equal(r.status, 0, r.all);
  assert.equal(r.outputs.image, IMAGE);
  assert.match(r.calls, /pivota\/gateway:a{40}[\s\S]*pivota-gateway\/gateway:a{40}/);
  const none = harness(t, {});
  assert.notEqual(none.run('resolve-image', env).status, 0);
});

test('promote -> verify -> rollback: 5xx in the window fails verify; rollback routes 100% back by name', (t) => {
  const h = harness(t, happyFixtures({
    next_traffic_phase: 'promoted',
    'metrics.json': { timeSeries: [
      { metric: { labels: { response_code_class: '2xx' } }, points: [{ value: { int64Value: '900' } }] },
      { metric: { labels: { response_code_class: '5xx' } }, points: [{ value: { int64Value: '2' } }] },
    ] },
  }));
  const p = h.run('promote', { CANDIDATE: 'rev-new' });
  assert.equal(p.status, 0, p.all);
  assert.equal(p.outputs.promoted, 'true');
  const common = { CANDIDATE: 'rev-new', IMAGE, ENV_COUNT: '3', PROMOTED_AT: String(Math.floor(Date.now() / 1000) - 5), VERIFY_WINDOW_SECONDS: '0', METRIC_LAG_SECONDS: '0' };
  const snapFp = harness(t, happyFixtures()).run('snapshot').outputs.env_fingerprint;
  const v = h.run('verify', { ...common, ENV_FINGERPRINT: snapFp });
  assert.notEqual(v.status, 0);
  assert.match(v.all, /2 5xx response\(s\) from rev-new/);
  assert.doesNotMatch(v.all, /900/, 'the request total is never printed');
  fs.writeFileSync(path.join(h.fx, 'next_traffic_phase'), 'before');
  const rb = h.run('rollback', { PREV_REVISION: 'rev-old', CANDIDATE_TAG: `c-${SHA.slice(0, 12)}` });
  assert.equal(rb.status, 0, rb.all);
  assert.match(rb.calls, /update-traffic svc --project p --region r --to-revisions rev-old=100/);
  assert.match(rb.all, /ROLLED BACK svc from rev-new to rev-old/);
});

test('verify passes with zero 5xx, and fails on zero traffic when traffic is required', (t) => {
  const fp = harness(t, happyFixtures()).run('snapshot').outputs.env_fingerprint;
  const env = { CANDIDATE: 'rev-new', IMAGE, ENV_COUNT: '3', ENV_FINGERPRINT: fp, PROMOTED_AT: String(Math.floor(Date.now() / 1000) - 5), VERIFY_WINDOW_SECONDS: '0', METRIC_LAG_SECONDS: '0' };
  const ok = harness(t, happyFixtures({ phase: 'promoted', 'metrics.json': { timeSeries: [{ metric: { labels: { response_code_class: '2xx' } }, points: [{ value: { int64Value: '10' } }] }] } }));
  const r = ok.run('verify', env);
  assert.equal(r.status, 0, r.all);
  assert.match(r.all, /VERIFIED rev-new/);
  const quiet = harness(t, happyFixtures({ phase: 'promoted', 'metrics.json': {} }));
  assert.notEqual(quiet.run('verify', env).status, 0);
  assert.equal(quiet.run('verify', { ...env, REQUIRE_TRAFFIC: '0' }).status, 0);
});

test('pregate: clear passes; hold for the whole window fails without printing counts', (t) => {
  const env = { PREGATE_JOB: 'deploy-open-order-pregate', LOG_VIEW: 'deploy-gate-jobs', PREGATE_HOLD_SECONDS: '0' };
  const clear = harness(t, { verdict: 'DEPLOY_PREGATE_VERDICT clear\n' });
  const c = clear.run('pregate', env);
  assert.equal(c.status, 0, c.all);
  assert.match(c.calls, /run jobs execute deploy-open-order-pregate .*--wait/);
  assert.doesNotMatch(c.calls, /run jobs execute deploy-open-order-pregate .*--update-env-vars/, 'the pregate runs as written');
  assert.match(c.calls, /logging read .*--view=deploy-gate-jobs/);
  const hold = harness(t, { verdict: 'DEPLOY_PREGATE_VERDICT hold\n' });
  const hres = hold.run('pregate', env);
  assert.notEqual(hres.status, 0);
  assert.match(hres.all, /pregate not clear \(hold\)/);
  assert.doesNotMatch(hres.all, / n=\d/);
  const unread = harness(t, { verdict: '' });
  assert.notEqual(unread.run('pregate', env).status, 0);
  const failed = harness(t, { job_rc: '1', verdict: 'DEPLOY_PREGATE_VERDICT clear\n' });
  assert.notEqual(failed.run('pregate', env).status, 0, 'a failed read is never clear');
});

test('test-gate: only a merged PR whose CI Entrypoint concluded success releases the deploy', (t) => {
  const pr = [{ number: 7, merged_at: 'x', merge_commit_sha: SHA, base: { ref: 'main' }, head: { sha: 'e'.repeat(40) } }];
  const env = { REPO: 'o/r', DEADLINE_MINUTES: '0' };
  const ok = harness(t, { 'pulls.json': pr, 'checks.json': { check_runs: [{ id: 1, status: 'completed', conclusion: 'success' }] } });
  const a = ok.run('test-gate', env);
  assert.equal(a.status, 0, a.all);
  assert.match(a.calls, /check-runs\?check_name=CI%20Entrypoint/);
  const red = harness(t, { 'pulls.json': pr, 'checks.json': { check_runs: [{ id: 1, status: 'completed', conclusion: 'failure' }] } });
  assert.notEqual(red.run('test-gate', env).status, 0);
  const direct = harness(t, { 'pulls.json': [], 'checks.json': { check_runs: [] } });
  assert.match(direct.run('test-gate', env).all, /direct push is not deployable/);
  const pending = harness(t, { 'pulls.json': pr, 'checks.json': { check_runs: [] } });
  assert.notEqual(pending.run('test-gate', env).status, 0, 'silence is not success');
  const bypass = red.run('test-gate', { ...env, EMERGENCY: '1', REASON: 'pager says the gateway is down' });
  assert.equal(bypass.status, 0);
  assert.match(bypass.all, /TEST GATE BYPASSED/);
  assert.notEqual(red.run('test-gate', { ...env, EMERGENCY: '1', REASON: 'x' }).status, 0);
});

test('backend-idle: holds while pivota-backend deploy prod is in flight', (t) => {
  const busy = harness(t, { backend_runs: '1' });
  const r = busy.run('backend-idle', { BACKEND_REPO: 'o/b', BACKEND_WAIT_SECONDS: '0' });
  assert.notEqual(r.status, 0);
  assert.match(r.calls, /repos\/o\/b\/actions\/workflows\/deploy-prod\.yml\/runs\?status=in_progress/);
  assert.equal(harness(t, { backend_runs: '0' }).run('backend-idle', { BACKEND_REPO: 'o/b' }).status, 0);
});

// ── arm-check: exact switch, exact hold, a reason that cannot become a workflow command ──────────────────

test('arm-check: only an exact lower-case `true` and an empty hold pass (Actions == ignores case; the script does not)', (t) => {
  const h = harness(t, {});
  assert.equal(h.run('arm-check', { DEPLOY_ENABLED: 'true', HOLD: '' }).status, 0);
  for (const sw of ['TRUE', 'True', ' true', 'true ', '', 'yes']) {
    const r = h.run('arm-check', { DEPLOY_ENABLED: sw, HOLD: '' });
    assert.notEqual(r.status, 0, `switch ${JSON.stringify(sw)}`);
    assert.match(r.all, /not exactly 'true'/);
  }
  const unset = h.run('arm-check', { HOLD: '' });
  assert.notEqual(unset.status, 0, 'an unset switch is off');
  for (const hold of ['freeze', ' ', '\t']) {
    const r = h.run('arm-check', { DEPLOY_ENABLED: 'true', HOLD: hold });
    assert.notEqual(r.status, 0, `hold ${JSON.stringify(hold)}`);
    assert.match(r.all, /PROD_DEPLOY_HOLD is set/);
  }
});

test('arm-check: a dispatch reason is printed on one line with workflow commands neutralised; blank refused', (t) => {
  const h = harness(t, {});
  const evil = 'hotfix\n::add-mask::x\r\n::error::forged\n::stop-commands::tok';
  const r = h.run('arm-check', { DEPLOY_ENABLED: 'true', HOLD: '', MODE: 'dispatch', REASON: evil });
  assert.equal(r.status, 0, r.all);
  for (const line of r.all.split('\n')) assert.doesNotMatch(line, /^\s*::/, `a line starts a workflow command: ${line}`);
  assert.doesNotMatch(r.all, /::(add-mask|error|stop-commands)::/);
  assert.match(r.all, /manual deploy of a{40} by .*hotfix/);
  const hold = h.run('arm-check', { DEPLOY_ENABLED: 'true', HOLD: 'x\n::error::forged' });
  assert.doesNotMatch(hold.all, /^::error::forged/m);
  assert.notEqual(h.run('arm-check', { DEPLOY_ENABLED: 'true', HOLD: '', MODE: 'dispatch', REASON: '  \n ' }).status, 0);
});

test('test-gate: an emergency reason cannot inject a workflow command either', (t) => {
  const pr = [{ number: 7, merged_at: 'x', merge_commit_sha: SHA, base: { ref: 'main' }, head: { sha: 'e'.repeat(40) } }];
  const h = harness(t, { 'pulls.json': pr, 'checks.json': { check_runs: [] } });
  const r = h.run('test-gate', { REPO: 'o/r', EMERGENCY: '1', REASON: 'gateway down\n::add-mask::x' });
  assert.equal(r.status, 0, r.all);
  assert.doesNotMatch(r.all, /^::add-mask::/m);
  assert.match(r.all, /TEST GATE BYPASSED/);
});

// ── resolve-image: a merge reads only the immutable repository ──────────────────────────────────────────

test('resolve-image: MODE=auto looks ONLY in the immutable repository; a dispatch may fall back to pivota', (t) => {
  const env = { IMAGE_NAME: 'gateway', IMAGE_REPOS: 'pivota pivota-gateway', IMAGE_REGISTRY: 'us-west1-docker.pkg.dev/pivota-shared', IMMUTABLE_IMAGE_REPO: 'pivota-gateway' };
  const onlyHand = harness(t, { img_pivota: DIGEST });
  const auto = onlyHand.run('resolve-image', { ...env, MODE: 'auto' });
  assert.notEqual(auto.status, 0, 'a hand build in pivota is never deployed by a merge');
  assert.doesNotMatch(auto.calls, /pivota\/gateway:/);
  assert.match(auto.calls, /pivota-gateway\/gateway:a{40}/);
  const disp = onlyHand.run('resolve-image', { ...env, MODE: 'dispatch' });
  assert.equal(disp.status, 0, disp.all);
  assert.equal(disp.outputs.image, `us-west1-docker.pkg.dev/pivota-shared/pivota/gateway@${DIGEST}`);
  const ci = harness(t, { img_pivota: DIGEST, 'img_pivota-gateway': DIGEST });
  const a2 = ci.run('resolve-image', { ...env, MODE: 'auto' });
  assert.equal(a2.outputs.image, IMAGE);
  assert.notEqual(harness(t, {}).run('resolve-image', { ...env, MODE: 'auto', IMMUTABLE_IMAGE_REPO: '' }).status, 0);
});

// ── snapshot: only validated shapes reach GITHUB_OUTPUT ──────────────────────────────────────────────────

test('snapshot: a malformed serving commit is dropped, never written to the outputs', (t) => {
  const bad = envList().map((e) => (e.name === 'PIVOTA_COMMIT_SHA' ? { ...e, value: 'x\nforged=1' } : e));
  const h = harness(t, happyFixtures({ 'svc_before.json': service({ traffic: TRAFFIC_OLD, env: bad }), 'rev_rev-old.json': revision(bad) }));
  const r = h.run('snapshot');
  assert.equal(r.status, 0, r.all);
  assert.equal(r.outputs.prev_commit, '');
  assert.equal(r.outputs.forged, undefined);
  assert.equal(r.outputs.prev_revision, 'rev-old');
});

// ── check-commit: forward only for merges, and every commit that ships along passed its PR gate ──────────

function gitHistory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
  const g = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const origin = path.join(dir, 'origin');
  fs.mkdirSync(origin);
  g(origin, 'init', '-q', '-b', 'main');
  g(origin, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = g(origin, 'rev-parse', 'HEAD');
  const merge = (n) => {
    g(origin, 'checkout', '-q', '-b', `pr${n}`);
    g(origin, 'commit', '-q', '--allow-empty', '-m', `work ${n}`);
    const head = g(origin, 'rev-parse', 'HEAD');
    g(origin, 'checkout', '-q', 'main');
    g(origin, 'merge', '-q', '--no-ff', `pr${n}`, '-m', `merge ${n}`);
    return { head, merge: g(origin, 'rev-parse', 'HEAD') };
  };
  const one = merge(1);
  const two = merge(2);
  g(dir, 'clone', '-q', origin, 'work');
  return { work: path.join(dir, 'work'), base, one, two };
}
const prFor = (m, n) => [{ number: n, merged_at: 'x', merge_commit_sha: m.merge, base: { ref: 'main' }, head: { sha: m.head } }];
const green = { check_runs: [{ id: 1, status: 'completed', conclusion: 'success' }] };
const red = { check_runs: [{ id: 1, status: 'completed', conclusion: 'failure' }] };

test('check-commit: every first-parent commit shipping along must have a merged PR with a green CI Entrypoint', (t) => {
  const g = gitHistory(t);
  const fx = (one) => ({ ...one, [`pulls_${g.two.merge}.json`]: prFor(g.two, 2), [`checks_${g.two.head}.json`]: green });
  const env = { MODE: 'auto', REPO: 'o/r', SHA: g.two.merge, PREV_COMMIT: g.base };
  const ok = harness(t, fx({ [`pulls_${g.one.merge}.json`]: prFor(g.one, 1), [`checks_${g.one.head}.json`]: green }));
  const a = ok.run('check-commit', env, { cwd: g.work });
  assert.equal(a.status, 0, a.all);
  assert.equal(a.outputs.noop, 'false');
  assert.match(a.calls, new RegExp(`commits/${g.one.merge}/pulls`), 'the carried merge is checked');
  assert.doesNotMatch(a.calls, new RegExp(`commits/${g.two.merge}/pulls`), "SHA's own PR is test-gate's job");
  const redRide = harness(t, fx({ [`pulls_${g.one.merge}.json`]: prFor(g.one, 1), [`checks_${g.one.head}.json`]: red }));
  const b = redRide.run('check-commit', env, { cwd: g.work });
  assert.notEqual(b.status, 0);
  assert.match(b.all, new RegExp(`lack a merged PR with a green 'CI Entrypoint': ${g.one.merge.slice(0, 12)}`));
  assert.equal(b.outputs.noop, undefined, 'a refusal writes no noop');
  const noPr = harness(t, fx({ [`pulls_${g.one.merge}.json`]: [] }));
  assert.notEqual(noPr.run('check-commit', env, { cwd: g.work }).status, 0, 'a direct push riding along is refused');
  const emergency = redRide.run('check-commit', { ...env, MODE: 'dispatch', EMERGENCY: '1', REASON: 'gateway is down now' }, { cwd: g.work });
  assert.notEqual(emergency.status, 0, 'emergency covers SHA only, never what rides along');
});

test('check-commit: a merge-triggered run never moves backwards; a dispatch may, loudly; unknown serving commit refused', (t) => {
  const g = gitHistory(t);
  const h = harness(t, {});
  const back = h.run('check-commit', { MODE: 'auto', REPO: 'o/r', SHA: g.base, PREV_COMMIT: g.two.merge }, { cwd: g.work });
  assert.notEqual(back.status, 0);
  assert.match(back.all, /never moves backwards/);
  const disp = h.run('check-commit', { MODE: 'dispatch', REPO: 'o/r', SHA: g.base, PREV_COMMIT: g.two.merge }, { cwd: g.work });
  assert.equal(disp.status, 0, disp.all);
  assert.match(disp.all, /::warning::ROLLBACK/);
  assert.match(disp.all, /no other commit ships/);
  for (const prev of ['', 'f'.repeat(40), 'zz']) {
    const r = h.run('check-commit', { MODE: 'dispatch', REPO: 'o/r', SHA: g.two.merge, PREV_COMMIT: prev }, { cwd: g.work });
    assert.notEqual(r.status, 0, `prev ${prev}`);
    assert.match(r.all, /cannot be listed/);
  }
  const same = h.run('check-commit', { MODE: 'auto', REPO: 'o/r', SHA: g.two.merge, PREV_COMMIT: g.two.merge }, { cwd: g.work });
  assert.equal(same.status, 0);
  assert.equal(same.outputs.noop, 'true');
  const offMain = h.run('check-commit', { MODE: 'dispatch', REPO: 'o/r', SHA: 'c'.repeat(40), PREV_COMMIT: g.base }, { cwd: g.work });
  assert.notEqual(offMain.status, 0);
});

// ── candidate / verify: the digest is checked on the revision itself ─────────────────────────────────────

test('candidate: a revision whose image is not the digest is refused and its tag removed', (t) => {
  const other = IMAGE.replace(/d{64}$/, 'e'.repeat(64));
  const h = harness(t, happyFixtures({ 'rev_rev-new.json': revision(NEW_ENV, other) }));
  const snap = h.run('snapshot');
  const c = h.run('candidate', { IMAGE, PREV_REVISION: 'rev-old', ENV_COUNT: '3', ENV_FINGERPRINT: snap.outputs.env_fingerprint });
  assert.notEqual(c.status, 0);
  assert.match(c.all, /candidate's image is not the digest/);
  assert.match(c.calls, /--remove-tags=c-a{12}/);
  assert.equal(c.outputs.candidate, undefined);
});

test('verify: a serving revision on another image fails verify', (t) => {
  const other = IMAGE.replace(/d{64}$/, 'e'.repeat(64));
  const fp = harness(t, happyFixtures()).run('snapshot').outputs.env_fingerprint;
  const h = harness(t, happyFixtures({ phase: 'promoted', 'rev_rev-new.json': revision(NEW_ENV, other),
    'metrics.json': { timeSeries: [{ metric: { labels: { response_code_class: '2xx' } }, points: [{ value: { int64Value: '10' } }] }] } }));
  const v = h.run('verify', { CANDIDATE: 'rev-new', IMAGE, ENV_COUNT: '3', ENV_FINGERPRINT: fp, PROMOTED_AT: String(Math.floor(Date.now() / 1000) - 5), VERIFY_WINDOW_SECONDS: '0', METRIC_LAG_SECONDS: '0' });
  assert.notEqual(v.status, 0);
  assert.match(v.all, /image is not/);
});

// ── probe: URL from state or the service, never printed; a failed candidate loses its tag ───────────────

test('probe: the candidate URL comes from the job state, is never printed, and the exit code is the verdict', (t) => {
  const h = harness(t, happyFixtures());
  fs.mkdirSync(h.state, { recursive: true });
  fs.writeFileSync(path.join(h.state, 'candidate_url'), 'https://c-aaa---svc-xyz-uw.a.run.app');
  const r = h.run('probe', { PROBE_JOB: 'deploy-candidate-probe', PROBE_TARGET: 'candidate', PROBE_PATH: '/health', PROBE_EXPECT_SHA: SHA });
  assert.equal(r.status, 0, r.all);
  assert.match(r.calls, new RegExp(`--update-env-vars PROBE_URL=https://c-aaa---svc-xyz-uw\\.a\\.run\\.app/health,PROBE_EXPECT_SHA=${SHA},PROBE_AUDIENCE=,`));
  assert.doesNotMatch(r.all, /run\.app/);
  const svc = h.run('probe', { PROBE_JOB: 'j', PROBE_TARGET: 'service', PROBE_PATH: '/health', PROBE_AUDIENCE_SERVICE: '1', PROBE_REQUIRE_TRUE: 'sandbox' });
  assert.equal(svc.status, 0, svc.all);
  assert.match(svc.calls, /PROBE_URL=https:\/\/svc-xyz-uw\.a\.run\.app\/health,PROBE_EXPECT_SHA=,PROBE_AUDIENCE=https:\/\/svc-xyz-uw\.a\.run\.app,PROBE_REQUIRE_TRUE=sandbox/);
  assert.doesNotMatch(svc.all, /run\.app/);
});

test('probe: failure removes the candidate tag and refuses to promote; no URL = no call', (t) => {
  const h = harness(t, happyFixtures({ job_rc: '1' }));
  fs.mkdirSync(h.state, { recursive: true });
  fs.writeFileSync(path.join(h.state, 'candidate_url'), 'https://c-aaa---svc-xyz-uw.a.run.app');
  const r = h.run('probe', { PROBE_JOB: 'j', PROBE_TARGET: 'candidate', PROBE_PATH: '/health', CANDIDATE_TAG: `c-${SHA.slice(0, 12)}` });
  assert.notEqual(r.status, 0);
  assert.match(r.all, /NOT promoting/);
  assert.match(r.calls, /update-traffic svc .*--remove-tags=c-a{12}/);
  const none = harness(t, {});
  const n = none.run('probe', { PROBE_JOB: 'j', PROBE_TARGET: 'candidate', PROBE_PATH: '/health' });
  assert.notEqual(n.status, 0);
  assert.equal(n.calls, '');
  fs.mkdirSync(none.state, { recursive: true });
  fs.writeFileSync(path.join(none.state, 'candidate_url'), 'https://example.com');
  assert.notEqual(none.run('probe', { PROBE_JOB: 'j', PROBE_TARGET: 'candidate', PROBE_PATH: '/health' }).status, 0);
  assert.equal(none.run('probe', { PROBE_JOB: 'j', PROBE_TARGET: 'candidate', PROBE_PATH: '/health' }).calls, '');
});

// ── rollback: only while this run's candidate holds traffic ──────────────────────────────────────────────

test('rollback: moves 100% back only while the candidate holds traffic; finds it by tag when the output was lost', (t) => {
  const split = [{ revisionName: 'rev-old', percent: 50 }, { revisionName: 'rev-new', percent: 50, tag: `c-${SHA.slice(0, 12)}` }];
  for (const [label, fixtures, env] of [
    ['candidate output', { phase: 'promoted' }, { CANDIDATE: 'rev-new' }],
    ['tag only (output lost)', { phase: 'promoted' }, {}],
    ['half-shifted', { phase: 'split', 'svc_split.json': service({ traffic: split, env: NEW_ENV }) }, { CANDIDATE: 'rev-new' }],
  ]) {
    const h = harness(t, happyFixtures({ ...fixtures, next_traffic_phase: 'before' }));
    const r = h.run('rollback', { PREV_REVISION: 'rev-old', ...env });
    assert.equal(r.status, 0, `${label}: ${r.all}`);
    assert.match(r.calls, /update-traffic svc --project p --region r --to-revisions rev-old=100/, label);
    assert.match(r.all, /ROLLED BACK svc from rev-new to rev-old/, label);
  }
});

test('rollback: never overwrites a newer revision, and does nothing when the old one already serves', (t) => {
  const newer = harness(t, happyFixtures({ phase: 'newer', 'svc_newer.json': service({ traffic: [{ revisionName: 'rev-newer', percent: 100 }] }) }));
  const r = newer.run('rollback', { PREV_REVISION: 'rev-old', CANDIDATE: 'rev-new' });
  assert.equal(r.status, 0, r.all);
  assert.match(r.all, /NOT ROLLING BACK: another revision holds traffic/);
  assert.doesNotMatch(r.calls, /--to-revisions/);
  const mixed = harness(t, happyFixtures({ phase: 'mixed', 'svc_mixed.json': service({ traffic: [{ revisionName: 'rev-new', percent: 50 }, { revisionName: 'rev-newer', percent: 50 }] }) }));
  assert.doesNotMatch(mixed.run('rollback', { PREV_REVISION: 'rev-old', CANDIDATE: 'rev-new' }).calls, /--to-revisions/);
  const unknown = harness(t, happyFixtures({ phase: 'newer', 'svc_newer.json': service({ traffic: [{ revisionName: 'rev-x', percent: 100 }] }) }));
  const u = unknown.run('rollback', { PREV_REVISION: 'rev-old', SHA: 'f'.repeat(40) });
  assert.doesNotMatch(u.calls, /--to-revisions/);
  const empty = harness(t, happyFixtures({ phase: 'empty', 'svc_empty.json': service({ traffic: [] }) }));
  const e = empty.run('rollback', { PREV_REVISION: 'rev-old', CANDIDATE: 'rev-new' });
  assert.match(e.all, /NOT ROLLING BACK: cannot show this run's candidate holds traffic/);
  assert.doesNotMatch(e.calls, /--to-revisions/, 'unreadable traffic is never acted on');
  const idle = harness(t, happyFixtures());
  const i = idle.run('rollback', { PREV_REVISION: 'rev-old', CANDIDATE: 'rev-new' });
  assert.equal(i.status, 0);
  assert.match(i.all, /already serves 100%; nothing to roll back/);
  assert.doesNotMatch(i.calls, /--to-revisions/);
  assert.notEqual(idle.run('rollback', { PREV_REVISION: 'rev-old\nx' }).status, 0);
});
