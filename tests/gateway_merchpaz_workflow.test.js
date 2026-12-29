'use strict';

// Exercise the actual post-deploy shell with local Git history and a stub interpreter.
// No network, cloud permissions, real tokens, or deployment code.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');

const workflow = YAML.parse(fs.readFileSync(
  path.join(__dirname, '../.github/workflows/deploy-gateway-prod.yml'), 'utf8',
));
const { steps } = workflow.jobs.deploy;
const trial = steps.find(step => step.run?.includes('scripts/merchpaz_release.py'));
const repo = 'pengxu9-rgb/PIVOTA-Agent';
let dir;
let base, request, ordinary, mixed;

function git(...args) {
  const result = spawnSync('git', args, {
    cwd: dir, encoding: 'utf8',
    env: {
      PATH: process.env.PATH, HOME: dir,
      GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });
  if (result.status !== 0) throw Error(result.stderr);
  return result.stdout.trim();
}

function commit(files) {
  for (const [name, value] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), value);
  git('add', '-A');
  git('commit', '-qm', 'local fixture');
  return git('rev-parse', 'HEAD');
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-trial-'));
  fs.mkdirSync(path.join(dir, 'scripts', 'ops'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'python3'), [
    '#!/bin/bash', 'echo "fixture invoked $*"', 'exit "$FIXTURE_RC"', '',
  ].join('\n'), { mode: 0o755 });
  git('init', '-q');
  base = commit({ 'README.md': 'baseline' });
  request = commit({ 'scripts/ops/merchpaz-request.json': '{}' });
  ordinary = commit({ 'README.md': 'unrelated' });
  mixed = commit({ 'scripts/ops/merchpaz-request.json': '[]', 'other file': 'something else' });
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(sha, changes = {}) {
  const result = spawnSync('bash', ['-c', trial.run], {
    cwd: dir, encoding: 'utf8',
    env: {
      PATH: dir + ':' + process.env.PATH, HOME: dir, FIXTURE_RC: '0',
      GITHUB_EVENT_NAME: 'workflow_run', GITHUB_REPOSITORY: repo, GITHUB_SHA: sha,
      GITHUB_REF: 'refs/heads/main', GITHUB_REF_PROTECTED: 'true', GITHUB_RUN_ATTEMPT: '1',
      SOURCE_EVENT: 'push', SOURCE_BRANCH: 'main', SOURCE_ATTEMPT: '1', SOURCE_REPO: repo,
      SOURCE_SHA: sha, DEPLOY_SHA: sha, ...changes,
    },
  });
  return { status: result.status, out: result.stdout.trim() };
}

test('trial follows the successful gated image rollout and uses only its existing permissions', () => {
  expect(steps.at(-1)).toBe(trial);
  expect(steps.at(-2).run).toContain('bash scripts/deploy_gateway_image.sh "$DEPLOY_SHA"');
  expect(trial.if).toBe("env.SKIP_DEPLOY != '1'");
  expect(trial['continue-on-error']).toBeUndefined();
  expect(steps.at(-2)['continue-on-error']).toBeUndefined();
  expect(workflow.jobs.deploy['timeout-minutes']).toBe(105);
  expect(steps[0].id).toBe('trial_clock');
  expect(steps[0].run).toContain('time.monotonic()');
  expect(steps[1].with).toMatchObject({ ref: 'main', 'fetch-depth': 0 });
  expect(workflow.permissions).toEqual({
    contents: 'read', checks: 'read', 'pull-requests': 'read', 'id-token': 'write',
  });
  expect(trial.env).toEqual({
    GH_TOKEN: '${{ github.token }}',
    MERCHPAZ_STARTED: '${{ steps.trial_clock.outputs.started }}',
    SOURCE_EVENT: '${{ github.event.workflow_run.event }}',
    SOURCE_BRANCH: '${{ github.event.workflow_run.head_branch }}',
    SOURCE_ATTEMPT: '${{ github.event.workflow_run.run_attempt }}',
    SOURCE_REPO: '${{ github.event.workflow_run.head_repository.full_name }}',
    SOURCE_SHA: '${{ github.event.workflow_run.head_sha }}',
  });
});

test('request-only PRs are covered by the full Jest gate', () => {
  const ci = YAML.parse(fs.readFileSync(
    path.join(__dirname, '../.github/workflows/pr-full-jest.yml'), 'utf8',
  ));
  expect(ci.on.pull_request.paths).toContain('scripts/**');
  expect(trial.run).toContain('request=scripts/ops/merchpaz-request.json');
});

test('dispatch and unrelated changes cannot replay a request', () => {
  expect(run(request, { GITHUB_EVENT_NAME: 'workflow_dispatch' })).toEqual({ status: 0, out: '' });
  expect(run(ordinary)).toEqual({ status: 0, out: '' });
});

test('standalone change reaches only the isolated verifier and propagates rejection', () => {
  const out = 'fixture invoked -I scripts/merchpaz_release.py';
  expect(run(request)).toEqual({ status: 0, out });
  expect(run(request, { FIXTURE_RC: '17' })).toEqual({ status: 17, out });
});

test('multiple changed paths or missing history fail closed', () => {
  for (const sha of [mixed, base]) {
    const result = run(sha);
    expect(result.status).not.toBe(0);
    expect(result.out).not.toContain('fixture invoked');
  }
});

test.each([
  ['SOURCE_EVENT', 'pull_request'], ['SOURCE_BRANCH', 'feature'], ['SOURCE_ATTEMPT', '2'],
  ['SOURCE_REPO', 'other/PIVOTA-Agent'], ['SOURCE_SHA', 'b'.repeat(40)],
  ['GITHUB_RUN_ATTEMPT', '2'], ['GITHUB_REF_PROTECTED', 'false'],
  ['GITHUB_REF', 'refs/heads/feature'], ['GITHUB_SHA', 'c'.repeat(40)],
  ['GITHUB_REPOSITORY', 'other/PIVOTA-Agent'],
])('rejects unexpected %s before any helper call', (key, value) => {
  const result = run(request, { [key]: value });
  expect(result.status).not.toBe(0);
  expect(result.out).not.toContain('fixture invoked');
});

test('the account policy, configuration, canary, rollback and withdrawal simulations pass', () => {
  const result = spawnSync('python3', ['-IB', path.join(__dirname, 'test_merchpaz_release.py')], {
    encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 12000,
  });
  if (result.status !== 0) throw Error(result.stderr || String(result.error));
  expect(result.stderr).toMatch(/\bOK\b/);
});
