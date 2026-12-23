/**
 * Every *postgres*.test.js file in tests/integration and tests/scripts is run by a workflow step that gives it a
 * database.
 *
 * WHY THIS EXISTS. These files skip themselves when CANONICAL_MAINLINE_TEST_DATABASE_URL is unset, and only
 * hand-written steps in .github/workflows set it. The jest shards collect the files too, without a database, so
 * a file nobody named reports "skipped" and the PR stays green. Twelve files had never run in CI this way.
 *
 * THE FIX: add the file to a step of one of the two PostgreSQL jobs in .github/workflows/pr-full-jest.yml
 * (canonical-main-postgres or search-offers-postgres), the shorter one if it does not belong to a step there.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WORKFLOW_DIR = path.join(ROOT, '.github', 'workflows');
const DATABASE_ENV = 'CANONICAL_MAINLINE_TEST_DATABASE_URL';

// Files that no workflow runs on purpose: 'tests/<folder>/<name>.test.js': 'the reason'.
const EXCEPTIONS = {};

const postgresTestFiles = () => ['tests/integration', 'tests/scripts']
  .flatMap((folder) => fs.readdirSync(path.join(ROOT, folder)).map((name) => `${folder}/${name}`))
  .filter((file) => /postgres[^/]*\.test\.js$/.test(file))
  .sort();

const workflowTexts = () => fs.readdirSync(WORKFLOW_DIR)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => fs.readFileSync(path.join(WORKFLOW_DIR, name), 'utf8'));

/**
 * Test files named by the steps that set the database variable. Comments do not count, and neither does a step
 * without the variable: the file would skip itself there as well.
 */
function filesRunWithDatabase(workflowText) {
  const steps = workflowText.split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, ''))
    .join('\n')
    .split(/^\s*-\s+(?=(?:name|uses|run|env|id|if):)/m);
  return steps
    .filter((step) => new RegExp(`^\\s*${DATABASE_ENV}:[ \\t]*\\S`, 'm').test(step))
    .flatMap((step) => step.split(/[\s"']+/))
    .filter((word) => /^tests\/(?:integration|scripts)\/\S+\.test\.js$/.test(word));
}

describe('PostgreSQL integration tests are named in a workflow', () => {
  const files = postgresTestFiles();
  const named = new Set(workflowTexts().flatMap(filesRunWithDatabase));

  test('there are files to check', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  test('every file is run with a database, or is a listed exception', () => {
    const neverRun = files.filter((file) => !named.has(file) && !Object.hasOwn(EXCEPTIONS, file));
    // Listed here = skipped in CI. Add it to a step of pr-full-jest.yml that sets the database variable.
    expect(neverRun).toEqual([]);
  });

  test('every exception has a reason, exists, and is still needed', () => {
    const invalid = Object.entries(EXCEPTIONS)
      .filter(([file, reason]) => !String(reason || '').trim() || !files.includes(file) || named.has(file))
      .map(([file]) => file);
    expect(invalid).toEqual([]);
  });

  test('the reader counts only a file named by a step that sets the database variable', () => {
    const workflow = [
      'jobs:',
      '  postgres:',
      '    steps:',
      '      - name: With a database',
      '        env:',
      `          ${DATABASE_ENV}: postgres://127.0.0.1/test`,
      '        run: |',
      '          npx jest tests/integration/one_postgres.test.js tests/scripts/two_postgres.test.js # tests/integration/trailing_postgres.test.js',
      '          # npx jest tests/integration/commented_postgres.test.js',
      '      - name: Without a database',
      '        run: npx jest tests/integration/no_database_postgres.test.js',
      '      - run: npx jest tests/integration/variable_commented_postgres.test.js',
      '        env:',
      `          # ${DATABASE_ENV}: postgres://127.0.0.1/test`,
      '          OTHER: "1"',
      '      - run: npx jest tests/integration/variable_empty_postgres.test.js',
      '        env:',
      `          ${DATABASE_ENV}:`,
      '          OTHER: "1"',
    ].join('\n');
    expect(filesRunWithDatabase(workflow)).toEqual([
      'tests/integration/one_postgres.test.js',
      'tests/scripts/two_postgres.test.js',
    ]);
  });
});
