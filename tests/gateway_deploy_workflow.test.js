/**
 * The merge-triggered gateway deploy: dark until armed, one at a time, image only, and it proves
 * the running configuration survived before any traffic moves.
 *
 * The script is EXECUTED against a fake `gcloud` and `curl` (no network, no cloud): a workflow test
 * that only greps for words passes for any rewrite that keeps the vocabulary. The workflow file's
 * structural facts (trigger, dark gate, concurrency) are read from the file itself.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'deploy_gateway_image.sh');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'deploy-gateway-prod.yml');
const SHA = 'a'.repeat(40);
const SHORT = SHA.slice(0, 12);
const OLD = 'gateway-00100-old';
const NEW = 'gateway-00101-new';
const IMAGE_REPO = 'us-west1-docker.pkg.dev/pivota-shared/pivota-gateway/gateway';

const FAKE_GCLOUD = `#!/usr/bin/env bash
set -u
D="$FAKE_DIR"
printf '%s\\n' "$*" >> "$D/calls.log"
case "$*" in
  "run services describe"*)
    n=$(cat "$D/svc_n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$D/svc_n"
    f="$D/svc_$n.json"; [ -f "$f" ] || f="$(ls "$D"/svc_*.json | sort | tail -1)"; cat "$f" ;;
  "artifacts docker images describe"*) exit "$(cat "$D/image_rc" 2>/dev/null || echo 0)" ;;
  "run revisions describe"*) cat "$D/rev_$4.json" ;;
  "run deploy"*)
    if [ -f "$D/expected-flags" ]; then
      [ -z "\${GATEWAY_HOSTED_SEARCH_CHANGE:-}" ] || exit 7
      for arg in "$@"; do
        case "$arg" in --flags-file=*) cmp -s "\${arg#*=}" "$D/expected-flags" || exit 8; exit 0 ;; esac
      done
      exit 9
    fi ;;
  "run services update-traffic"*) : ;;
  *) echo "fake gcloud: unexpected $*" >&2; exit 9 ;;
esac
`;

const FAKE_CURL = `#!/usr/bin/env bash
D="$FAKE_DIR"; out=""
while [ $# -gt 0 ]; do [ "$1" = -o ] && { out="$2"; shift; }; shift; done
n=$(cat "$D/curl_n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$D/curl_n"
line="$(sed -n "\${n}p" "$D/health.txt")"; [ -n "$line" ] || line="$(tail -1 "$D/health.txt")"
printf '%s' "\${line#*|}" > "$out"; printf '%s' "\${line%%|*}"
`;

function service({ created = OLD, ready = OLD, traffic = [{ revisionName: OLD, percent: 100, latestRevision: true }] } = {}) {
  return { status: { latestCreatedRevisionName: created, latestReadyRevisionName: ready, traffic } };
}

function revision(image, commitValue, extraEnv = []) {
  return {
    metadata: { annotations: { 'autoscaling.knative.dev/maxScale': '20', 'run.googleapis.com/client-name': 'gcloud' } },
    spec: {
      containerConcurrency: 20,
      timeoutSeconds: 300,
      serviceAccountName: 'sa-gateway@pivota-prod.iam.gserviceaccount.com',
      containers: [{
        image,
        resources: { limits: { cpu: '2', memory: '4Gi' } },
        env: [
          { name: 'PIVOTA_COMMIT_SHA', value: commitValue },
          { name: 'SOME_FLAG', value: '1' },
          { name: 'SOME_SECRET', valueFrom: { secretKeyRef: { name: 'some-secret', key: 'latest' } } },
          ...extraEnv,
        ],
      }],
    },
  };
}

const health = (code, ok, commit) => `${code}|${JSON.stringify({ ok, version: { commit } })}`;

function run(scenario) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-deploy-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gcloud'), FAKE_GCLOUD, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), FAKE_CURL, { mode: 0o755 });
  scenario.services.forEach((s, i) => fs.writeFileSync(path.join(dir, `svc_${i + 1}.json`), JSON.stringify(s)));
  fs.writeFileSync(path.join(dir, `rev_${OLD}.json`), JSON.stringify(scenario.oldRev || revision('us-west1-docker.pkg.dev/pivota-shared/pivota/gateway:' + 'b'.repeat(40), 'b'.repeat(40))));
  fs.writeFileSync(path.join(dir, `rev_${NEW}.json`), JSON.stringify(scenario.newRev || revision(`${IMAGE_REPO}:${SHA}`, SHA)));
  fs.writeFileSync(path.join(dir, 'health.txt'), (scenario.health || [health(200, true, SHORT)]).join('\n') + '\n');
  if (scenario.imageRc !== undefined) fs.writeFileSync(path.join(dir, 'image_rc'), String(scenario.imageRc));
  if (scenario.flags) fs.writeFileSync(path.join(dir, 'expected-flags'), JSON.stringify(scenario.flags));
  const res = spawnSync('bash', [SCRIPT, SHA], {
    env: {
      PATH: `${bin}:${process.env.PATH}`, FAKE_DIR: dir, GCLOUD: path.join(bin, 'gcloud'), CURL: path.join(bin, 'curl'),
      PROBE_SLEEP: '0', CANARY_PROBES: '6', CANARY_HEALTHY_NEEDED: '2', WATCH_PROBES: '3',
      ...scenario.runner,
    },
    encoding: 'utf8',
  });
  const calls = fs.existsSync(path.join(dir, 'calls.log')) ? fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n') : [];
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: res.status, out: res.stdout + res.stderr, calls };
}

const deploys = calls => calls.filter(c => c.startsWith('run deploy'));
const traffic = calls => calls.filter(c => c.startsWith('run services update-traffic'));
const afterDeploy = service({ created: NEW, ready: NEW });

describe('scripts/deploy_gateway_image.sh', () => {
  test('happy path: candidate at 0%, canary, promote to latest, drop the tag; image + commit stamp only', () => {
    const r = run({ services: [service(), afterDeploy], health: [health(200, true, 'bbbbbbbbbbbb'), health(200, true, SHORT)] });
    expect(r.status).toBe(0);
    const [d] = deploys(r.calls);
    expect(d).toContain(`--image ${IMAGE_REPO}:${SHA}`);
    expect(d).toContain(`--update-env-vars PIVOTA_COMMIT_SHA=${SHA}`);
    expect(d).toContain('--no-traffic');
    expect(d).toContain(`--tag c-${SHORT}`);
    const t = traffic(r.calls);
    expect(t[0]).toContain(`--to-revisions ${NEW}=10,${OLD}=90`);
    expect(t[1]).toContain('--to-latest');
    expect(t[2]).toContain(`--remove-tags c-${SHORT}`);
  });

  test('no call ever sets, replaces or removes config, scaling, network or IAM', () => {
    const r = run({ services: [service(), afterDeploy] });
    const forbidden = /--(set-env-vars|env-vars-file|set-secrets|update-secrets|remove-env-vars|remove-secrets|clear-[a-z-]+|update-labels|cpu|memory|min-instances|max-instances|concurrency|ingress|vpc-egress|service-account|allow-unauthenticated|no-allow-unauthenticated)\b/;
    for (const c of r.calls) expect(c).not.toMatch(forbidden);
    const updates = r.calls.join(' ').match(/--update-env-vars \S+/g);
    expect(updates).toEqual([`--update-env-vars PIVOTA_COMMIT_SHA=${SHA}`]);
  });

  test.each([
    ['split traffic', service({ traffic: [{ revisionName: OLD, percent: 90, latestRevision: false }, { revisionName: 'x', percent: 10 }] })],
    ['traffic pinned to a named revision', service({ traffic: [{ revisionName: OLD, percent: 100, latestRevision: false }] })],
    ['an unfinished previous deploy', service({ created: 'gateway-00099-x', ready: OLD })],
  ])('refuses before deploying: %s', (_name, svc) => {
    const r = run({ services: [svc] });
    expect(r.status).not.toBe(0);
    expect(deploys(r.calls)).toEqual([]);
    expect(traffic(r.calls)).toEqual([]);
  });

  test('refuses when the commit has no image', () => {
    const r = run({ services: [service()], imageRc: 1 });
    expect(r.status).not.toBe(0);
    expect(deploys(r.calls)).toEqual([]);
  });

  test('a candidate whose configuration drifted never gets traffic, and the value is never printed', () => {
    const r = run({
      services: [service(), afterDeploy],
      newRev: revision(`${IMAGE_REPO}:${SHA}`, SHA, [{ name: 'NEW_THING', value: 'value-that-must-not-print' }]),
    });
    expect(r.status).not.toBe(0);
    expect(traffic(r.calls).every(c => c.includes('--remove-tags'))).toBe(true);
    expect(r.out).toContain('NEW_THING');
    expect(r.out).not.toContain('value-that-must-not-print');
  });

  test('a changed secret reference is drift too', () => {
    const rev = revision(`${IMAGE_REPO}:${SHA}`, SHA);
    rev.spec.containers[0].env[2].valueFrom.secretKeyRef.key = '2';
    const r = run({ services: [service(), afterDeploy], newRev: rev });
    expect(r.status).not.toBe(0);
    expect(traffic(r.calls).every(c => c.includes('--remove-tags'))).toBe(true);
  });

  test('an unhealthy answer from the new commit during the canary rolls back to the old revision', () => {
    const r = run({ services: [service(), afterDeploy], health: [health(503, false, SHORT)] });
    expect(r.status).not.toBe(0);
    const t = traffic(r.calls);
    expect(t.some(c => c.includes(`--to-revisions ${OLD}=100`))).toBe(true);
    expect(t.some(c => c.includes('--to-latest'))).toBe(false);
  });

  test('a canary that never answers from the new commit rolls back', () => {
    const r = run({ services: [service(), afterDeploy], health: [health(200, true, 'bbbbbbbbbbbb')] });
    expect(r.status).not.toBe(0);
    expect(traffic(r.calls).some(c => c.includes(`--to-revisions ${OLD}=100`))).toBe(true);
  });

  test('a failure after promotion rolls back', () => {
    const r = run({
      services: [service(), afterDeploy],
      health: [health(200, true, SHORT), health(200, true, SHORT), health(200, true, SHORT), health(502, false, 'none')],
    });
    expect(r.status).not.toBe(0);
    const t = traffic(r.calls);
    expect(t.findIndex(c => c.includes('--to-latest'))).toBeLessThan(t.findIndex(c => c.includes(`--to-revisions ${OLD}=100`)));
  });

  test('refuses anything but a full sha', () => {
    const r = spawnSync('bash', [SCRIPT, 'latest'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
  });
});

describe('one hosted Shopify search tester on an exact merged PR head', () => {
  const head = 'c'.repeat(40);
  const now = Math.floor(Date.now() / 1000);
  const intent = {
    head_sha: head, action: 'enable', client_id: 'mcpc_private_fixture', agent_id: 'agent_0123456789abcdef',
    issuer: 'https://issuer.example', search_digest: 'd'.repeat(64), issued: now - 60, expiry: now + 3600,
  };
  const binding = {
    PIVOTA_ENV: 'production', AGENT_CHECKOUT_STRICT: '1', MCP_OAUTH_ENABLED: '1', MCP_PURCHASE_OAUTH_ENABLED: '1',
    MCP_PURCHASE_CLIENT_ID: intent.client_id, MCP_PURCHASE_AGENT_ID: intent.agent_id, MCP_PURCHASE_ISSUER: intent.issuer,
    MCP_PURCHASE_RESOURCE: 'https://commerce.example/mcp', MCP_OAUTH_RESOURCE: 'https://commerce.example/mcp',
    SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: 'agent_aaaabbbb,agent_aaaacccc,agent_aaaadddd',
  };
  const grant = {
    MCP_CATALOG_OAUTH_CLIENT_IDS: intent.client_id, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1',
    MCP_CATALOG_TESTERS_JSON: JSON.stringify([[intent.search_digest, intent.issued, intent.expiry, true]]),
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: intent.agent_id,
  };
  const runner = {
    GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'pengxu9-rgb/PIVOTA-Agent', GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'workflow_run', GITHUB_SHA: SHA, DEPLOY_SHA: SHA, GATEWAY_REVIEWED_HEAD: head,
    GATEWAY_HOSTED_SEARCH_CHANGE: JSON.stringify(intent),
  };
  function live(settings, key = true) {
    const env = Object.entries({ ...binding, ...settings }).map(([name, value]) => ({ name, value }));
    if (key) env.push({ name: 'MCP_PURCHASE_AGENT_KEY', valueFrom: { secretKeyRef: { name: 'slot', key: 'latest' } } });
    return env;
  }
  function attempt({ change = {}, overrides = {}, before = {}, after = {}, key = true, flags } = {}) {
    const r = run({
      services: [service(), afterDeploy], flags,
      oldRev: revision('old', 'b'.repeat(40), live(before, key)),
      newRev: revision(`${IMAGE_REPO}:${SHA}`, SHA, live(after, key)),
      runner: { ...runner, GATEWAY_HOSTED_SEARCH_CHANGE: JSON.stringify({ ...intent, ...change }), ...overrides },
    });
    for (const secret of [intent.client_id, intent.agent_id, intent.search_digest, intent.issuer]) {
      expect(r.out + r.calls.join(' ')).not.toContain(secret);
    }
    return r;
  }
  test('adds four settings atomically without touching any direct list, then withdraws only that grant', () => {
    const stamp = { PIVOTA_COMMIT_SHA: SHA };
    const enable = attempt({ after: grant, flags: { '--update-env-vars': { ...stamp, ...grant } } });
    expect(enable.status).toBe(0);
    expect(traffic(enable.calls)[0]).toContain(`${NEW}=10`);
    const withdraw = attempt({ change: { action: 'withdraw' }, before: grant,
      flags: { '--update-env-vars': stamp, '--remove-env-vars': Object.keys(grant) } });
    expect(withdraw.status).toBe(0);
    expect(traffic(withdraw.calls)[0]).toContain(`${NEW}=10`);
  });
  test('a stale private head leaves the next merge image-only', () => {
    const r = attempt({ change: { head_sha: 'b'.repeat(40) }, before: grant, after: grant });
    expect(r.status).toBe(0);
    expect(deploys(r.calls)[0]).toContain(`--update-env-vars PIVOTA_COMMIT_SHA=${SHA}`);
    expect(deploys(r.calls)[0]).not.toContain('--flags-file');
  });
  test('an expired grant can still be withdrawn after the legacy registration changes', () => {
    const expiry = now - 1;
    const after = { AGENT_CHECKOUT_STRICT: '0', MCP_AGENT_ROLLOUT_JSON: '[]', MCP_PURCHASE_AGENT_ID: 'agent_aabbccdd',
      MCP_PURCHASE_CLIENT_ID: 'mcpc_new', MCP_PURCHASE_ISSUER: 'https://rotated.example' };
    const before = { ...after, ...grant, MCP_CATALOG_TESTERS_JSON: JSON.stringify([[intent.search_digest, intent.issued, expiry, true]]) };
    expect(attempt({ change: { action: 'withdraw', expiry }, before, after, key: false }).status).toBe(0);
  });
  test.each([
    ['manual', { overrides: { GITHUB_EVENT_NAME: 'workflow_dispatch' } }],
    ['missing head', { overrides: { GATEWAY_REVIEWED_HEAD: '' } }],
    ['wrong merge', { overrides: { GITHUB_SHA: head } }],
    ['invalid secret', { overrides: { GATEWAY_HOSTED_SEARCH_CHANGE: '{' } }],
    ['duplicate field', { overrides: { GATEWAY_HOSTED_SEARCH_CHANGE: runner.GATEWAY_HOSTED_SEARCH_CHANGE.replace('{', '{"issued":0,') } }],
    ['second grant', { change: { extra: 'anything' } }],
    ['unbounded grant', { change: { expiry: now + 7 * 86400 } }],
    ['expired grant', { change: { expiry: now - 1 } }],
    ['invalid digest', { change: { search_digest: '*' } }],
    ['other client', { change: { client_id: 'other' } }],
    ['missing key', { key: false }],
    ['ambiguous rollout', { before: { MCP_AGENT_ROLLOUT_JSON: '[]' } }],
    ['query suppression', { before: { SHOPIFY_GLOBAL_CATALOG_LANE_QUERY: 'none' } }],
    ['pre-existing enrollment', { before: { MCP_CATALOG_OAUTH_CLIENT_IDS: '' } }],
    ['federation', { before: { MCP_FEDERATED_DISCOVERY_AGENT_IDS: intent.agent_id } }],
    ['ranking', { before: { RECALL_SERVE_AGENT_IDS: intent.agent_id } }],
    ['direct access', { before: { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: intent.agent_id } }],
    ['withdrawal of another grant', { change: { action: 'withdraw' }, before: { ...grant, MCP_CATALOG_TESTERS_JSON: '[]' } }],
  ])('refuses %s before creating a candidate', (_label, args) => {
    const r = attempt(args);
    expect(r.status).not.toBe(0);
    expect(deploys(r.calls)).toEqual([]);
    expect(traffic(r.calls)).toEqual([]);
  });
  test.each([
    ['testing disabled', { MCP_CATALOG_OAUTH_TESTERS_ONLY: '0' }],
    ['direct list changed', { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: 'agent_aaaabbbb' }],
    ['tester row changed', { MCP_CATALOG_TESTERS_JSON: '[]' }],
  ])('no traffic when %s on candidate', (_label, difference) => {
    const r = attempt({ after: { ...grant, ...difference } });
    expect(r.status).not.toBe(0);
    expect(traffic(r.calls).every(c => c.includes('--remove-tags'))).toBe(true);
  });
});

describe('.github/workflows/deploy-gateway-prod.yml', () => {
  const wf = fs.readFileSync(WORKFLOW, 'utf8');

  test('dark until armed, main only', () => {
    expect(wf).toMatch(/if: >-\s*\n\s*\$\{\{ vars\.GATEWAY_DEPLOY_ENABLED == 'true' && github\.ref == 'refs\/heads\/main'/);
  });

  test('runs after a successful image build of a push to main, or by dispatch with a sha', () => {
    expect(wf).toMatch(/workflow_run:\s*\n\s*workflows: \["Build gateway image"\]\s*\n\s*types: \[completed\]\s*\n\s*branches: \[main\]/);
    expect(wf).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(wf).toContain("github.event.workflow_run.event == 'push'");
    expect(wf).toMatch(/workflow_dispatch:\s*\n\s*inputs:\s*\n\s*sha:/);
  });

  test('one deploy at a time, never cancelled', () => {
    expect(wf).toMatch(/concurrency:\s*\n\s*group: deploy-gateway-prod\s*\n\s*cancel-in-progress: false/);
  });

  test('a private enrollment is only supplied to the final step of an automatic, CI-gated merge', () => {
    const steps = require('yaml').parse(wf).jobs.deploy.steps;
    const gate = steps.find(s => s.name?.startsWith('Require CI Entrypoint green'));
    expect(gate.run).toContain('echo "GATEWAY_REVIEWED_HEAD=$head" >> "$GITHUB_ENV"');
    expect(wf.match(/secrets\.GATEWAY_HOSTED_SEARCH_CHANGE/g)).toHaveLength(1);
    expect(steps.at(-1).env.GATEWAY_HOSTED_SEARCH_CHANGE)
      .toContain("github.event_name == 'workflow_run' && secrets.GATEWAY_HOSTED_SEARCH_CHANGE || ''");
  });

  test('gates on CI Entrypoint over the same tree before authenticating, then runs the script on the pinned sha', () => {
    const gate = wf.indexOf('Require CI Entrypoint green');
    const auth = wf.indexOf('google-github-actions/auth');
    const deploy = wf.indexOf('bash scripts/deploy_gateway_image.sh "$DEPLOY_SHA"');
    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThan(auth);
    expect(auth).toBeLessThan(deploy);
    expect(wf).toContain('git merge-base --is-ancestor "$sha" origin/main');
    expect(wf).toContain('^{tree}');
  });

  // Builds can finish out of order: an older merge's build finishing last must not replace a newer deploy.
  describe('a merge deploys only while it is still main\'s head', () => {
    const YAML = require('yaml');
    const steps = YAML.parse(wf).jobs.deploy.steps;
    const resolve = steps.find(s => s.name === 'Resolve the commit to deploy');

    function repoWithTwoCommits() {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gwdeploy-order-'));
      const git = (...a) => {
        const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8',
          env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
                 GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
        if (r.status !== 0) throw new Error(r.stderr);
        return r.stdout.trim();
      };
      git('init', '-q');
      git('commit', '-q', '--allow-empty', '-m', 'older');
      const older = git('rev-parse', 'HEAD');
      git('commit', '-q', '--allow-empty', '-m', 'newer');
      const newer = git('rev-parse', 'HEAD');
      git('update-ref', 'refs/remotes/origin/main', newer);
      return { dir, older, newer };
    }

    function runResolve(dir, eventName, sha) {
      const envFile = path.join(dir, 'github_env');
      const summary = path.join(dir, 'summary');
      fs.writeFileSync(envFile, '');
      const env = { ...process.env, EVENT_NAME: eventName, GITHUB_ENV: envFile, GITHUB_STEP_SUMMARY: summary,
        RUN_SHA: eventName === 'workflow_dispatch' ? '' : sha, INPUT_SHA: eventName === 'workflow_dispatch' ? sha : '' };
      const r = spawnSync('bash', ['-c', resolve.run], { cwd: dir, env, encoding: 'utf8' });
      return { status: r.status, out: fs.readFileSync(envFile, 'utf8') };
    }

    test('main\'s head deploys', () => {
      const { dir, newer } = repoWithTwoCommits();
      const r = runResolve(dir, 'workflow_run', newer);
      expect(r.status).toBe(0);
      expect(r.out).toContain(`DEPLOY_SHA=${newer}`);
      expect(r.out).not.toContain('SKIP_DEPLOY');
    });

    test('an older merge whose build finished late is skipped, not deployed', () => {
      const { dir, older } = repoWithTwoCommits();
      const r = runResolve(dir, 'workflow_run', older);
      expect(r.status).toBe(0);
      expect(r.out).toContain('SKIP_DEPLOY=1');
      expect(r.out).not.toContain('DEPLOY_SHA=');
    });

    test('a dispatch (rollback) may name an older merged commit', () => {
      const { dir, older } = repoWithTwoCommits();
      const r = runResolve(dir, 'workflow_dispatch', older);
      expect(r.status).toBe(0);
      expect(r.out).toContain(`DEPLOY_SHA=${older}`);
    });

    test('every step after resolving is skipped when the deploy is skipped', () => {
      const after = steps.slice(steps.indexOf(resolve) + 1);
      expect(after.length).toBeGreaterThanOrEqual(4);
      for (const s of after) expect(s.if).toBe("env.SKIP_DEPLOY != '1'");
    });
  });

  test('the workflow itself passes no config flags to gcloud', () => {
    expect(wf).not.toMatch(/gcloud run (deploy|services update)/);
    expect(wf).not.toMatch(/--(set-env-vars|env-vars-file|set-secrets|update-secrets|update-env-vars)/);
  });
});
