// cli#74: npm view after a publish can still show the previous value.
// The retry passes on the first matching read and fails, with that last value,
// only after six misses. Delays default to 5 10 20 30 45 60 seconds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'npm-view-retry.sh');
const ZERO = '0 0 0 0 0 0';

function npmBin(answers) {
  const root = mkdtempSync(join(tmpdir(), 'vibead-npm-view-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const count = join(root, 'count');
  writeFileSync(count, '');
  writeFileSync(join(bin, 'npm'), `#!/bin/bash
n=$(grep -c . "$COUNT" || true)
printf 'x\\n' >> "$COUNT"
printf '%s\\n' "$ANSWERS" | sed -n "$((n + 1))p"
`, { mode: 0o755 });
  return { root, bin, count };
}

function run(answers, { expected = '0.1.0-beta.99', delays = ZERO, args = ['@vibead/cli', 'dist-tags.latest'] } = {}) {
  const box = npmBin(answers);
  const started = Date.now();
  const r = spawnSync(script, [expected, ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${box.bin}:/usr/bin:/bin`,
      COUNT: box.count,
      ANSWERS: answers.join('\n'),
      NPM_VIEW_DELAYS: delays,
    },
  });
  const views = readFileSync(box.count, 'utf8').split('\n').filter(Boolean).length;
  return { ...r, out: r.stdout + r.stderr, views, ms: Date.now() - started };
}

test('npm-view-retry: the default schedule is six waits, 5 10 20 30 45 60', () => {
  const text = readFileSync(script, 'utf8');
  assert.match(text, /NPM_VIEW_DELAYS:-5 10 20 30 45 60/);
  assert.match(text, /-ne 6/);
  assert.doesNotMatch(text, /npm publish|dist-tag add/);
});

test('npm-view-retry: a stale read then the expected value passes on that read', () => {
  const r = run(['0.1.0-beta.36', '0.1.0-beta.99', 'should-not-be-read']);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.stdout.trim(), '0.1.0-beta.99');
  assert.equal(r.views, 2, r.out);
  assert.ok(r.ms < 3000, `took ${r.ms}ms`);
});

test('npm-view-retry: a read that stays stale fails after six attempts and reports the last value', () => {
  const r = run(Array(8).fill('0.1.0-beta.36'));
  assert.equal(r.status, 1, r.out);
  assert.equal(r.stdout.trim(), '0.1.0-beta.36');
  assert.match(r.stderr, /is '0\.1\.0-beta\.36', want '0\.1\.0-beta\.99'/);
  assert.equal(r.views, 6, r.out);
  assert.ok(r.ms < 3000, `took ${r.ms}ms`);
});

test('npm-view-retry: equality is exact, and the wait happens before the read', () => {
  const prefix = run(['0.1.0-beta.99-extra']);
  assert.equal(prefix.status, 1, prefix.out);
  assert.equal(prefix.views, 6);

  const early = run(['0.1.0-beta.99'], { delays: '1 9 9 9 9 9' });
  assert.equal(early.status, 0, early.out);
  assert.equal(early.views, 1);
  assert.ok(early.ms >= 1000, `first wait was skipped (${early.ms}ms)`);
  assert.ok(early.ms < 4000, `later waits ran (${early.ms}ms)`);
});

test('npm-view-retry: shellcheck finds no issues', { skip: !spawnSync('sh', ['-c', 'command -v shellcheck'], { encoding: 'utf8' }).stdout.trim() && 'shellcheck not installed' }, () => {
  const r = spawnSync('shellcheck', ['-s', 'bash', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
