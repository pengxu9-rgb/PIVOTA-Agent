/**
 * The merge-triggered gateway deploy: dark until armed, one at a time, image only by default, and it proves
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
  "run deploy"*|"run services update-traffic"*) : ;;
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
  if (scenario.fakeGit) fs.writeFileSync(path.join(bin, 'git'), scenario.fakeGit, { mode: 0o755 });
  if (scenario.baseline) fs.writeFileSync(path.join(dir, 'rev_gateway-00099-src.json'), JSON.stringify(scenario.baseline));
  scenario.services.forEach((s, i) => fs.writeFileSync(path.join(dir, `svc_${i + 1}.json`), JSON.stringify(s)));
  fs.writeFileSync(path.join(dir, `rev_${OLD}.json`), JSON.stringify(scenario.oldRev || revision('us-west1-docker.pkg.dev/pivota-shared/pivota/gateway:' + 'b'.repeat(40), 'b'.repeat(40))));
  fs.writeFileSync(path.join(dir, `rev_${NEW}.json`), JSON.stringify(scenario.newRev || revision(`${IMAGE_REPO}:${SHA}`, SHA)));
  fs.writeFileSync(path.join(dir, 'health.txt'), (scenario.health || [health(200, true, SHORT)]).join('\n') + '\n');
  if (scenario.imageRc !== undefined) fs.writeFileSync(path.join(dir, 'image_rc'), String(scenario.imageRc));
  const res = spawnSync('bash', [SCRIPT, SHA], {
    cwd: ROOT,
    env: {
      ...scenario.env,
      PATH: `${bin}:${process.env.PATH}`, FAKE_DIR: dir, GCLOUD: path.join(bin, 'gcloud'), CURL: path.join(bin, 'curl'),
      PROBE_SLEEP: '0', CANARY_PROBES: '6', CANARY_HEALTHY_NEEDED: '2', WATCH_PROBES: '3',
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

// The only configuration transition. Exercise the real shell and isolated Python
// planner. Git, Cloud Run, Artifact Registry and the health endpoint are fixtures.
describe('Chance phase 1', () => {
  const parent = 'b'.repeat(40), original = 'c'.repeat(40);
  const tree = '46706aa453bbf4badbee14a8e6f5e136470d6b7d';
  const chance = 'agent_e20b4b3d56563d4f';
  const other = 'agent_0123456789abcdef';
  const repo = 'pengxu9-rgb/PIVOTA-Agent';
  const marker = 'scripts/ops/chance-phase1.json';
  const baseline = {
    PRICE_CACHE_STORE: 'firestore', PRICE_CACHE_FIRESTORE_PROJECT: 'sample-project',
    PRICE_CACHE_MODE: 'off', SEARCH_OLD_PRICE_WITHHOLD: 'shadow',
    SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: [other, chance].join(','),
    UCP_LIVE_OFFER_READ: 'enforce', AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED: '1',
    PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS: other,
  };
  const applied = {
    ...baseline, PRICE_CACHE_MODE: 'read', SEARCH_OLD_PRICE_WITHHOLD: 'on',
    GET_OFFERS_PARTNER_INPUT: 'authenticated', NAME_SEARCH_LIVE_PRICE_ENABLED: '1',
    PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS: other + ',' + chance, NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS: chance,
  };
  const image = (name, commit, flags) => {
    const rev = revision(IMAGE_REPO + ':' + commit, commit, [
      ...Object.entries(flags).map(([name, value]) => ({name, value})),
      {name:'ISSUING_AGENT_ASSERTION_SECRET', valueFrom:{secretKeyRef:{name:'fixture', key:'latest'}}},
    ]);
    rev.metadata.name = name;
    return rev;
  };
  const fakeGit = `#!/usr/bin/env bash
set -eu
case "$*" in
  "diff --quiet "*) exit "\${FAKE_DIFF:-1}" ;;
  "rev-parse HEAD"|"rev-parse origin/main") echo "$GITHUB_SHA";;
  "rev-parse $GITHUB_SHA^1") echo "${parent}";;
  "rev-parse "*'^1^{tree}'|"rev-parse "*'^{tree}') echo "\${FAKE_TREE:-${tree}}";;
  "rev-parse "*'^1') echo "${original}";;
  "show $GITHUB_SHA:"*) echo "$FAKE_REQUEST";;
  "show "*) echo '{"action":"enable"}';;
  "log "*) echo dddddddddddddddddddddddddddddddddddddddd;;
  "diff --name-only "*) echo "$FAKE_FILES";;
  *) exit 9;;
esac`;
  function scenario(restore = false) {
    const split=service({created:NEW,ready:NEW,traffic:[
      {revisionName:NEW,percent:10}, {revisionName:OLD,percent:90},
    ]});
    return {
      fakeGit,
      services:[service(), afterDeploy, split],
      env: {
        GITHUB_EVENT_NAME:'workflow_run', GITHUB_REPOSITORY:repo, GITHUB_REF:'refs/heads/main',
        GITHUB_REF_PROTECTED:'true', GITHUB_RUN_ATTEMPT:'1', GITHUB_SHA:SHA, SOURCE_ATTEMPT:'1',
        SOURCE_EVENT:'push', SOURCE_BRANCH:'main', SOURCE_REPO:repo, SOURCE_SHA:SHA,
        FAKE_REQUEST:restore ? '{"action":"restore","baseline_revision":"gateway-00099-src"}'
          : '{"action":"enable"}',
        FAKE_FILES:restore ? marker : [marker,'.github/workflows/deploy-gateway-prod.yml',
          'scripts/deploy_gateway_image.sh','scripts/chance_phase1.py','tests/gateway_deploy_workflow.test.js'].join('\n'),
      },
      oldRev:image(OLD,parent,restore ? applied : baseline),
      newRev:image(NEW,SHA,restore ? baseline : applied),
      baseline:image('gateway-00099-src',original,baseline),
    };
  }
  test('marker and build event are wired for a protected transition', () => {
    const request=JSON.parse(fs.readFileSync(path.join(ROOT,marker),'utf8'));
    if (request.action==='restore') {
      expect(request).toEqual({action:'restore',baseline_revision:expect.stringMatching(/^gateway-[0-9]{5,}-[a-z0-9]{3}$/)});
    } else {
      expect(request).toEqual({action:'enable'});
    }
    const steps=require('yaml').parse(fs.readFileSync(WORKFLOW,'utf8')).jobs.deploy.steps;
    const deploy=steps.find(s => (s.run || '').includes('bash scripts/deploy_gateway_image.sh'));
    expect(deploy.env.SOURCE_SHA).toContain('github.event.workflow_run.head_sha');
    expect(deploy.env.SOURCE_ATTEMPT).toContain('github.event.workflow_run.run_attempt');
  });
  test('appends only Chance to two lists, four settings and stamp, no supplier or purchase flags', () => {
    const r = run(scenario());
    expect(r.status).toBe(0);
    const [d] = deploys(r.calls);
    expect(d).toContain('--update-env-vars ^@^GET_OFFERS_PARTNER_INPUT=authenticated@PRICE_CACHE_MODE=read' +
      '@SEARCH_OLD_PRICE_WITHHOLD=on@NAME_SEARCH_LIVE_PRICE_ENABLED=1@PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS=' +
      other + ',' + chance + '@NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS=' + chance + '@PIVOTA_COMMIT_SHA=' + SHA + ' --no-traffic');
    expect(r.out).not.toContain(other);
    expect(d).not.toMatch(/LIVE_LANE|SHOPIFY|SELECTION|PURCHASE|SHOPLINE|PRIMARY_AGENT_IDS|--remove/);
    expect(traffic(r.calls)[1]).toContain('--to-latest');
  });
  test.each(['GITHUB_REF_PROTECTED','GITHUB_RUN_ATTEMPT','SOURCE_ATTEMPT','SOURCE_SHA','SOURCE_REPO','SOURCE_EVENT','FAKE_TREE','FAKE_REQUEST','FAKE_FILES','FAKE_DIFF'])('no update with invalid %s', key => {
    const s = scenario();
    s.env[key]='2';
    const r = run(s);
    expect(r.status).not.toBe(0);
    expect(deploys(r.calls)).toEqual([]);
  });
  test.each([
    ['GET_OFFERS_PARTNER_INPUT','on'],['SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED','1'],
    ['LIVE_LANE_SERVE_AGENT_IDS',chance],['NAME_SEARCH_PRIMARY_AGENT_IDS',chance],
    ['GET_OFFERS_CATALOG_SELLER_AGENT_IDS',chance],['RECALL_SOURCE_SHOPLINE','1'],
    ['SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS',other],['PRICE_CACHE_FIRESTORE_PROJECT',''],
    ['NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS',other+'@BAD=1'],['PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS','*'],
    ['AGENT_PRODUCT_SELECTION_ENABLED','1'],['SHOPIFY_HOSTED_TRIAL_SCOPE_JSON','{}'],
  ])('no update on changed %s', (key,value) => {
    const s=scenario();
    s.oldRev=image(OLD,parent,{...baseline,[key]:value});
    const r=run(s);
    expect(r.status).not.toBe(0);
    expect(deploys(r.calls)).toEqual([]);
  });
  test.each(['PIVOTA_COMMIT_SHA','PRICE_CACHE_MODE','SOME_FLAG','ISSUING_AGENT_ASSERTION_SECRET'])('no traffic on candidate drift %s', key => {
    const s=scenario();
    const row=s.newRev.spec.containers[0].env.find(v=>v.name===key);
    if(row.valueFrom) row.valueFrom.secretKeyRef.key='wrong';
    else row.value='wrong';
    const r=run(s);
    expect(r.status).not.toBe(0);
    expect(traffic(r.calls).some(c=>c.includes('--to-'))).toBe(false);
  });
  test.each(['latest','traffic'])('refuses a competing %s change before promotion', key=>{
    const s=scenario();
    const st=s.services[2].status;
    if (key==='latest') st.latestCreatedRevisionName='gateway-99887-zzz';
    else st.traffic[1].percent=91;
    const r=run(s);
    expect(r.status).not.toBe(0);
    expect(traffic(r.calls).some(c=>c.includes('--to-latest'))).toBe(false);
    expect(traffic(r.calls).at(-2)).toContain('--to-revisions '+OLD+'=100');
  });
  test('unhealthy settings canary rolls back to the complete old revision', () => {
    const s=scenario();
    s.health=[health(500,false,SHORT)];
    const r=run(s);
    expect(r.status).not.toBe(0);
    expect(traffic(r.calls).at(-2)).toContain('--to-revisions ' + OLD + '=100');
  });
  test.each(['dispatch','unrelated main merge'])('%s never replays an earlier request', reason => {
    const s=scenario();
    if(reason==='dispatch') s.env.GITHUB_EVENT_NAME='workflow_dispatch';
    else s.env.FAKE_DIFF='0';
    s.oldRev=image(OLD,parent,applied);
    const r=run(s);
    expect(r.status).toBe(0);
    expect(deploys(r.calls)[0]).toContain('--update-env-vars PIVOTA_COMMIT_SHA='+SHA+' --no-traffic');
  });
  test('reviewed inverse restores exact list and removes only previously absent keys', () => {
    const r=run(scenario(true));
    expect(r.status).toBe(0);
    const [d]=deploys(r.calls);
    expect(d).toContain('PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS='+other+'@PRICE_CACHE_MODE=off@SEARCH_OLD_PRICE_WITHHOLD=shadow');
    expect(d).toContain('--remove-env-vars NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS,GET_OFFERS_PARTNER_INPUT,NAME_SEARCH_LIVE_PRICE_ENABLED --no-traffic');
  });
  test.each(['history','current'])('restore refuses %s drift before candidate creation', reason=>{
    const s=scenario(true);
    if(reason==='history') s.baseline=image('gateway-00099-src',parent,baseline);
    else s.oldRev=image(OLD,parent,{...applied,NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS:other+','+chance});
    const r=run(s);
    expect(r.status).not.toBe(0);
    expect(deploys(r.calls)).toEqual([]);
  });
});
