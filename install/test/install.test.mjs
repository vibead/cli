// Installer tests: run the real install.sh / install.ps1 in a temp HOME
// against a local fake release (file:// URLs), so nothing touches the network
// or the tester's own ~/.vibead. Run: node --test install/test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const installSh = join(here, '..', 'install.sh');
const installPs1 = join(here, '..', 'install.ps1');
const linuxX64 = process.platform === 'linux' && process.arch === 'x64';
const PLATFORM = 'linux-x64';
const which = cmd => spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).stdout.trim() || null;
const pwsh = process.env.VIBEAD_PWSH || which('pwsh');
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');

// The fake kit logs each call (args, whether stdin is a TTY, and whether the
// stable launcher dir is on PATH) so tests can see what the installer ran.
const KIT = `#!/bin/sh
tty=no; [ -t 0 ] && tty=yes
case ":$PATH:" in *"/.vibead/bin:"*) onpath=yes ;; *) onpath=no ;; esac
echo "kit=@VERSION@ args=$* tty=$tty launcher_on_path=$onpath" >> "$HOME/kit.log"
if [ "$1" = enable ] && [ -n "\${FAKE_DECLINE:-}" ]; then echo "No changes made."; exit 1; fi
if [ "$1" = __wrapperless ]; then echo "FAKE NOTICE"; echo "vibead disable"; fi
`;

function release(base, version, { platform = PLATFORM, extra = null, corrupt = false, zip = false } = {}) {
  const dir = join(base, 'download', `v${version}`);
  mkdirSync(dir, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), 'vibead-kit-'));
  const folder = join(work, `vibead-beta-${platform}`);
  mkdirSync(folder);
  const exe = join(folder, zip ? 'vibead-beta.exe' : 'vibead-beta');
  writeFileSync(exe, KIT.replace('@VERSION@', version)); chmodSync(exe, 0o755);
  writeFileSync(join(folder, 'README.txt'), 'fake kit\n');
  if (extra) writeFileSync(join(work, extra), 'outside the kit folder\n');
  const name = `vibead-beta-${version}-${platform}.${zip ? 'zip' : 'tar.gz'}`;
  const archive = join(dir, name);
  const entries = [`vibead-beta-${platform}`, ...(extra ? [extra] : [])];
  if (zip) execFileSync('python3', ['-c', 'import shutil,sys; shutil.make_archive(sys.argv[1][:-4], "zip", sys.argv[2], sys.argv[3])', archive, work, entries[0]]);
  else execFileSync('tar', ['-czf', archive, '-C', work, ...entries]);
  const digest = corrupt ? '0'.repeat(64) : sha(archive);
  writeFileSync(join(dir, 'SHA256SUMS'), `${digest}  ${name}\n`);
  rmSync(work, { recursive: true, force: true });
  // The site's pinned manifest names the newest fake release. There is
  // deliberately no latest/download: the installers must never use it.
  writeFileSync(join(base, 'install.json'), `{\n  "version": "${version}"\n}\n`);
  return { dir, name };
}

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'vibead-home-'));
  const rel = join(home, 'release');
  return { home, rel, base: pathToFileURL(rel).href, manifest: pathToFileURL(join(rel, 'install.json')).href };
}
const basePath = '/usr/local/bin:/usr/bin:/bin';

// detached: true runs the installer in a new session with no controlling
// terminal, like `curl | sh` from CI or a script.
function runSh(box, env = {}, { detached = true } = {}) {
  return spawnSync('sh', [installSh], {
    encoding: 'utf8', detached,
    env: { HOME: box.home, PATH: basePath, SHELL: '/bin/bash', VIBEAD_RELEASE_BASE: box.base, VIBEAD_TEST_RELEASE: '1', VIBEAD_MANIFEST_URL: box.manifest, ...env },
  });
}

test('install.sh: shellcheck finds no issues', { skip: !which('shellcheck') && 'shellcheck not installed' }, () => {
  const r = spawnSync('shellcheck', ['-s', 'sh', installSh], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('install.sh: installs the release pinned in the site manifest into a temp HOME without sudo', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99');
  const r = runSh(box);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Checksum verified\./);
  assert.match(r.stdout, /Installed VibeAd 0\.1\.0-beta\.99/);
  const link = join(box.home, '.local/bin/vibead');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readlinkSync(link), join(box.home, '.vibead/bin/vibead'));
  assert.equal(execFileSync(link, ['--version'], { encoding: 'utf8' }).trim(), '0.1.0-beta.99');
  assert.ok(existsSync(join(box.home, '.vibead/versions/0.1.0-beta.99-linux-x64/vibead-beta')));
  // No terminal: it must not prompt or edit shell profiles; zero-step (on since
  // vibead-ai#254) leaves setup to the first vibead run and says so.
  assert.match(r.stdout, /Setup finishes the first time you run vibead\./);
  assert.match(r.stdout, /export PATH=/);
  assert.ok(!existsSync(join(box.home, '.bashrc')));
  assert.ok(!existsSync(join(box.home, 'kit.log')), 'enable must not run without a terminal');
  // The launcher forwards arguments to the kit.
  execFileSync(link, ['status'], { env: { HOME: box.home, PATH: basePath } });
  assert.match(readFileSync(join(box.home, 'kit.log'), 'utf8'), /kit=0\.1\.0-beta\.99 args=status/);
});

test('install.sh, switch off: with a terminal, runs `vibead enable` with the stable launcher on PATH', { skip: (!linuxX64 || !which('script')) && 'needs Linux x64 and script(1)' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99');
  const env = { HOME: box.home, PATH: `${join(box.home, '.local/bin')}:${basePath}`, SHELL: '/bin/bash', VIBEAD_RELEASE_BASE: box.base, VIBEAD_TEST_RELEASE: '1', VIBEAD_MANIFEST_URL: box.manifest };
  const r = spawnSync('script', ['-qec', `sh '${switchedOff(box)}'`, '/dev/null'], { encoding: 'utf8', env, input: '' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const log = readFileSync(join(box.home, 'kit.log'), 'utf8');
  assert.match(log, /kit=0\.1\.0-beta\.99 args=enable tty=yes launcher_on_path=yes/);
  assert.doesNotMatch(r.stdout, /Add .* to your PATH/, 'bin dir already on PATH: no prompt');
});

// Run the installer under script(1) so it has a real terminal; `answers` is
// typed into that terminal (the PATH prompt reads /dev/tty).
function runTty(box, answers, env = {}, script = installSh) {
  const full = { HOME: box.home, PATH: basePath, SHELL: '/bin/bash', VIBEAD_RELEASE_BASE: box.base, VIBEAD_TEST_RELEASE: '1', VIBEAD_MANIFEST_URL: box.manifest, ...env };
  return spawnSync('script', ['-qec', `sh '${script}'`, '/dev/null'], { encoding: 'utf8', env: full, input: answers });
}

// install.sh with the zero-step switch set back to 0 (vibead-ai#235): the
// `vibead enable` path, kept tested so the switch can be turned off again.
function switchedOff(box) {
  const off = join(box.home, 'install-switch-off.sh');
  writeFileSync(off, readFileSync(installSh, 'utf8').replace(/^ZERO_STEP_CONSENT_APPROVED=1$/m, 'ZERO_STEP_CONSENT_APPROVED=0'));
  return off;
}

// CLI-2: the only question in an install is `vibead enable`'s consent. With
// ~/.local/bin off PATH the installer prints the export line; it never asks and
// never edits a profile. A profile with an earlier installer's block (cli#24)
// is recognised and left alone.
test('install.sh: off PATH it asks nothing and edits no profile, printing the export line; an earlier PATH block is recognised', { skip: (!linuxX64 || !which('script')) && 'needs Linux x64 and script(1)' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99');
  const first = runTty(box, 'y\n');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.doesNotMatch(first.stdout, /\[Y\/n\]|to your PATH in .*\?/, 'no PATH question');
  const exportLine = `export PATH="${join(box.home, '.local/bin')}:$PATH"`;
  assert.ok(first.stdout.includes(`  ${exportLine}`), first.stdout);
  assert.ok(!existsSync(join(box.home, '.bashrc')), 'no profile written');
  writeFileSync(join(box.home, '.bashrc'), `# mine\n\n# >>> vibead installer PATH >>>\n${exportLine}\n# <<< vibead installer PATH <<<\n`);
  const before = readFileSync(join(box.home, '.bashrc'), 'utf8');
  const second = runTty(box, 'y\n');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /already in your PATH in .*\.bashrc/);
  assert.equal(readFileSync(join(box.home, '.bashrc'), 'utf8'), before, 'profile untouched');
});

test('install.sh, switch off: answering n at the enable consent prints a neutral "Setup skipped" line', { skip: (!linuxX64 || !which('script')) && 'needs Linux x64 and script(1)' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99');
  const r = runTty(box, '', { FAKE_DECLINE: '1' }, switchedOff(box));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Setup skipped\. Run `vibead enable` any time\./);
  assert.doesNotMatch(r.stdout + r.stderr, /did not finish/);
});

test('install.sh: a checksum mismatch installs nothing', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99', { corrupt: true });
  const r = runSh(box);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Checksum mismatch/);
  assert.ok(!existsSync(join(box.home, '.vibead/bin/vibead')));
  assert.ok(!existsSync(join(box.home, '.local/bin/vibead')));
});

test('install.sh: rejects an archive with files outside the kit folder', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99', { extra: 'evil.sh' });
  const r = runSh(box);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Unexpected files/);
  assert.ok(!existsSync(join(box.home, '.vibead/bin/vibead')));
});

test('install.sh: clear message when the release has no build for this platform', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99', { platform: 'darwin-arm64' });
  const r = runSh(box);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no build for linux-x64/);
});

test('install.sh: upgrades keep one stable launcher, pin VIBEAD_VERSION, keep two versions', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  for (const v of ['0.1.0-beta.97', '0.1.0-beta.98', '0.1.0-beta.99']) {
    release(box.rel, v);
    assert.equal(runSh(box, { VIBEAD_VERSION: v }).status, 0);
  }
  const link = join(box.home, '.local/bin/vibead');
  assert.equal(execFileSync(link, ['--version'], { encoding: 'utf8' }).trim(), '0.1.0-beta.99');
  assert.deepEqual(readdirSync(join(box.home, '.vibead/versions')).sort(), ['0.1.0-beta.98-linux-x64', '0.1.0-beta.99-linux-x64']);
  // Pinning an older version works and the link path stays the same.
  assert.equal(runSh(box, { VIBEAD_VERSION: 'v0.1.0-beta.98' }).status, 0);
  assert.equal(execFileSync(link, ['--version'], { encoding: 'utf8' }).trim(), '0.1.0-beta.98');
  assert.equal(readlinkSync(link), join(box.home, '.vibead/bin/vibead'));
});

test('install.sh: never replaces a vibead it did not install (for example an npm one)', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99');
  mkdirSync(join(box.home, '.local/bin'), { recursive: true });
  writeFileSync(join(box.home, '.local/bin/vibead'), '#!/bin/sh\necho npm\n');
  const r = runSh(box);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /left it alone/);
  assert.equal(readFileSync(join(box.home, '.local/bin/vibead'), 'utf8'), '#!/bin/sh\necho npm\n');
});

// --- Windows installer, exercised with PowerShell 7 on Linux/macOS -------------
// beta.36 (CLI Tester re-check): there is no Windows build, so install.ps1 prints the
// approved line and installs nothing, suggesting no npm or WSL route (npm's `os` is
// darwin/linux). As a file it exits 1; under `irm | iex` it returns (the window
// stays open) with $LASTEXITCODE 1.
const WINDOWS_LINE = 'vibead: Windows is not supported yet.';
const psEnv = box => ({ HOME: box.home, LOCALAPPDATA: join(box.home, 'AppData', 'Local'), PATH: process.env.PATH });

test('install.ps1: as a file, prints only "Windows is not supported yet.", exits 1 and installs nothing', { skip: !pwsh && 'pwsh not installed' }, () => {
  const box = sandbox();
  const r = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-File', installPs1], { encoding: 'utf8', env: psEnv(box) });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.stderr.trim(), WINDOWS_LINE);
  assert.equal(r.stdout.trim(), '');
  // pwsh itself writes its own cache under HOME; VibeAd writes nothing.
  for (const d of ['.vibead', join('AppData', 'Local', 'vibead'), '.local/bin/vibead']) assert.equal(existsSync(join(box.home, d)), false, `${d}: nothing installed`);
});

test('install.ps1: under iex it returns (no exit), with $LASTEXITCODE 1 and no other route suggested', { skip: !pwsh && 'pwsh not installed' }, () => {
  const box = sandbox();
  const r = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', `Get-Content -Raw '${installPs1}' | Invoke-Expression; "still-here $LASTEXITCODE"`], { encoding: 'utf8', env: psEnv(box) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stderr.trim(), WINDOWS_LINE);
  assert.equal(r.stdout.trim(), 'still-here 1', 'the session keeps running after the script');
  const source = readFileSync(installPs1, 'utf8').split('\n').filter(l => !l.trimStart().startsWith('#')).join('\n');
  assert.doesNotMatch(source, /npm|WSL|curl|Invoke-WebRequest|vibead enable/u, 'suggests and fetches nothing');
});

test('install.ps1: parses without errors', { skip: !pwsh && 'pwsh not installed' }, () => {
  const r = spawnSync(pwsh, ['-NoProfile', '-Command', `$e=$null; [System.Management.Automation.Language.Parser]::ParseFile('${installPs1}',[ref]$null,[ref]$e) | Out-Null; $e.Count`], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), '0', r.stderr);
});

test('install.sh: uses the pinned manifest version, not a newer release (cli#27)', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.98');
  release(box.rel, '0.1.0-beta.99');
  writeFileSync(join(box.rel, 'install.json'), '{"version":"0.1.0-beta.98","repo":"vibead/cli"}');
  const r = runSh(box);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Installed VibeAd 0\.1\.0-beta\.98/);
});

test('install.sh: an unreachable or empty manifest fails clearly with the npm command, installing nothing', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  for (const [manifest, message] of [[null, /Could not read the current version/], ['{}', /has no version/]]) {
    const box = sandbox();
    release(box.rel, '0.1.0-beta.99');
    if (manifest === null) rmSync(join(box.rel, 'install.json'));
    else writeFileSync(join(box.rel, 'install.json'), manifest);
    const r = runSh(box);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, message);
    assert.match(r.stderr, /Use npm instead: npm i -g @vibead\/cli$/m);
    assert.doesNotMatch(r.stdout, /Downloading/, 'stops before any release download');
    assert.ok(!existsSync(join(box.home, '.vibead/bin/vibead')));
  }
});

// A release whose SHA256SUMS names another version (a mis-uploaded or copied
// file) must be refused, whether the version came from the manifest or VIBEAD_VERSION.
function mismatchedRelease(box) {
  release(box.rel, '0.1.0-beta.24');
  const dir = join(box.rel, 'download', 'v0.1.0-beta.25');
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(box.rel, 'download', 'v0.1.0-beta.24', 'SHA256SUMS'), join(dir, 'SHA256SUMS'));
  writeFileSync(join(box.rel, 'install.json'), '{"version": "0.1.0-beta.25"}');
}

test('install.sh: refuses SHA256SUMS for a different version, installing nothing', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  for (const env of [{}, { VIBEAD_VERSION: '0.1.0-beta.25' }]) {
    const box = sandbox();
    mismatchedRelease(box);
    const r = runSh(box, env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Checksums are for 0\.1\.0-beta\.24, not 0\.1\.0-beta\.25\./);
    assert.ok(!existsSync(join(box.home, '.vibead')));
  }
});

test('installers never fall back to GitHub "latest"', () => {
  for (const f of [installSh, installPs1]) assert.doesNotMatch(readFileSync(f, 'utf8'), /latest\/download/, f);
});

// --- Every channel is one command, npm first -------------------------------------
test('README: npm is listed first and every install channel is a single command', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const channels = [
    'npm i -g @vibead/cli ',
    'curl -fsSL https://www.vibead.ai/install | sh',
    'brew install vibead/tap/vibead && vibead ',
  ];
  const lines = readme.split('\n');
  const at = channels.map(c => lines.findIndex(l => l.trim().startsWith(c)));
  channels.forEach((c, i) => assert.ok(at[i] >= 0, `README has no single-line command: ${c}`));
  assert.ok(at.every(i => at[0] <= i), 'npm must come first');
});

// beta.36 (CLI Tester re-check): no public copy points Windows users at install.ps1.
test('README, install/README and the design doc point no one at install.ps1; Windows is not supported yet', () => {
  for (const f of ['README.md', 'npm/README.md', 'install/README.md', 'docs/system-design/README.md']) {
    const text = readFileSync(join(root, f), 'utf8');
    assert.doesNotMatch(text, /irm https:\/\/www\.vibead\.ai\/install\.ps1|once Windows builds ship|Windows PowerShell \|/u, f);
  }
  assert.match(readFileSync(join(root, 'install/README.md'), 'utf8'), /Windows is not supported yet\./u);
});

// beta.36 (approved by Nina, delegated wording owner (Gaurav, Oct 29 2026), 23:01 AEDT):
// one Windows sentence, byte-identical in install.ps1, install/README.md, the design doc
// (docs/system-design/README.md:57) and install.sh's Windows branch (warn adds 'vibead: ').
test('Windows line: byte-identical in install.ps1, install/README, docs:57 and install.sh', () => {
  const WINDOWS = 'vibead: Windows is not supported yet.';
  const ps1 = readFileSync(join(root, 'install/install.ps1'), 'utf8');
  const printed = [...ps1.matchAll(/WriteLine\('([^']*)'\)/gu)].map(m => m[1]);
  assert.deepEqual(printed, [WINDOWS], 'install.ps1 prints exactly one line, the Windows sentence');
  assert.doesNotMatch(ps1.split('\n').filter(l => !l.trimStart().startsWith('#')).join('\n'), /npm|WSL/iu, 'install.ps1 code gives no npm/WSL advice');
  const readme = readFileSync(join(root, 'install/README.md'));
  const doc57 = readFileSync(join(root, 'docs/system-design/README.md'), 'utf8').split('\n')[56];
  const bytes = Buffer.from(WINDOWS, 'utf8');
  assert.ok(readme.includes(bytes), 'install/README.md carries the exact bytes');
  assert.ok(Buffer.from(doc57, 'utf8').includes(bytes), `docs:57 carries the exact bytes: ${doc57.slice(0, 80)}`);
  assert.match(doc57, /^\| PowerShell \|/u, 'line 57 is still the PowerShell row');
  const sh = readFileSync(installSh, 'utf8');
  assert.ok(sh.includes(`warn "${WINDOWS.replace(/^vibead: /u, '')}"`), 'install.sh warn() prints the same sentence');
  assert.match(sh, /^warn\(\) \{ printf 'vibead: %s\\n'/mu);
});

// Since beta.29 SHA256SUMS also covers the npm launcher tarball (signed with
// the kits). Its line comes first here on purpose: the installers must still
// pick their platform's kit line and install exactly as before.
function addLauncherLine(dir, version) {
  const tgz = join(dir, `vibead-cli-${version}.tgz`);
  writeFileSync(tgz, 'fake launcher tarball\n');
  writeFileSync(join(dir, 'SHA256SUMS'), `${sha(tgz)}  vibead-cli-${version}.tgz\n` + readFileSync(join(dir, 'SHA256SUMS'), 'utf8'));
}

test('install.sh: a SHA256SUMS that also lists the launcher tarball installs the kit as before', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  const { dir } = release(box.rel, '0.1.0-beta.99');
  addLauncherLine(dir, '0.1.0-beta.99');
  const r = runSh(box);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Checksum verified\./);
  assert.match(r.stdout, /Installed VibeAd 0\.1\.0-beta\.99/);
  assert.ok(existsSync(join(box.home, '.vibead/versions/0.1.0-beta.99-linux-x64/vibead-beta')));
});

// vibead/vibead-ai#235: zero-step setup is the same kit command as the npm
// postinstall. The install-notice wording was approved in vibead-ai#254, so the
// switch is 1; with it set back to 0 the installer runs `vibead enable`.
test('install.sh: zero-step is on by default (the switch is 1): a terminal install runs the kit wire with no opt-in', { skip: (!linuxX64 || !which('script')) && 'needs Linux x64 and script(1)' }, () => {
  assert.match(readFileSync(installSh, 'utf8'), /^ZERO_STEP_CONSENT_APPROVED=1$/m);
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99');
  const r = runTty(box, '');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const log = readFileSync(join(box.home, 'kit.log'), 'utf8');
  assert.match(log, /args=__wrapperless wire --announce/);
  assert.doesNotMatch(log, /args=enable/);
});

test('install.sh: with the switch set back to 0 the default runs `vibead enable` and no zero-step wire', { skip: (!linuxX64 || !which('script')) && 'needs Linux x64 and script(1)' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99');
  const off = switchedOff(box);
  const env = { HOME: box.home, PATH: basePath, SHELL: '/bin/bash', VIBEAD_RELEASE_BASE: box.base, VIBEAD_TEST_RELEASE: '1', VIBEAD_MANIFEST_URL: box.manifest };
  const r = spawnSync('script', ['-qec', `sh '${off}'`, '/dev/null'], { encoding: 'utf8', env, input: '' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const log = readFileSync(join(box.home, 'kit.log'), 'utf8');
  assert.match(log, /args=enable tty=yes/);
  assert.doesNotMatch(log, /__wrapperless/);
});

test('install.sh: with a terminal, runs the kit wire once without reading the terminal, and an N to N+1 upgrade runs it again from the new kit', { skip: (!linuxX64 || !which('script')) && 'needs Linux x64 and script(1)' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99');
  const first = runTty(box, '');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /FAKE NOTICE[\r\n]+vibead disable/);
  let log = readFileSync(join(box.home, 'kit.log'), 'utf8');
  assert.equal(log, 'kit=0.1.0-beta.99 args=__wrapperless wire --announce tty=no launcher_on_path=yes\n', 'no enable prompt, stdin is not the terminal');
  release(box.rel, '0.1.0-beta.100');
  const upgrade = runTty(box, '');
  assert.equal(upgrade.status, 0, upgrade.stdout + upgrade.stderr);
  log = readFileSync(join(box.home, 'kit.log'), 'utf8');
  assert.match(log.split('\n')[1], /^kit=0\.1\.0-beta\.100 args=__wrapperless wire --announce tty=no launcher_on_path=yes$/);
  // The launcher path the agents' hooks call did not move, so no manual step is needed.
  assert.equal(readlinkSync(join(box.home, '.local/bin/vibead')), join(box.home, '.vibead/bin/vibead'));
  assert.equal(execFileSync(join(box.home, '.vibead/bin/vibead'), ['--version'], { encoding: 'utf8' }).trim(), '0.1.0-beta.100');
});

test('install.sh: CI, no terminal or root wire nothing at install; the first vibead run does it', { skip: (!linuxX64 || !which('script')) && 'needs Linux x64 and script(1)' }, () => {
  const ci = sandbox();
  release(ci.rel, '0.1.0-beta.99');
  const underCi = runTty(ci, '', { CI: 'true' });
  assert.equal(underCi.status, 0, underCi.stdout + underCi.stderr);
  assert.match(underCi.stdout, /Setup finishes the first time you run vibead\./);
  assert.ok(!existsSync(join(ci.home, 'kit.log')), 'CI: the kit did not run');

  const piped = sandbox();
  release(piped.rel, '0.1.0-beta.99');
  const noTty = runSh(piped);
  assert.equal(noTty.status, 0, noTty.stderr);
  assert.match(noTty.stdout, /Setup finishes the first time you run vibead\./);
  assert.ok(!existsSync(join(piped.home, 'kit.log')), 'no terminal: the kit did not run');

  const root = sandbox();
  release(root.rel, '0.1.0-beta.99');
  const fakeBin = join(root.home, 'fakebin');
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, 'id'), '#!/bin/sh\n[ "$1" = -u ] && { echo 0; exit 0; }\nexec /usr/bin/id "$@"\n');
  chmodSync(join(fakeBin, 'id'), 0o755);
  const asRoot = runTty(root, '', { PATH: `${fakeBin}:${basePath}`, SUDO_USER: 'someone' });
  assert.equal(asRoot.status, 0, asRoot.stdout + asRoot.stderr);
  assert.match(asRoot.stdout, /Setup finishes the first time you run vibead\./);
  assert.ok(!existsSync(join(root.home, 'kit.log')), 'root: nothing is wired from the installer');
});

// beta.36 (CLI Tester D6): install.sh creates ~/.local/bin (and ~/.local) when they are
// missing; it records exactly those in ~/.vibead/created-dirs so `vibead uninstall` can
// remove them when empty. A folder that already existed is never recorded.
test('install.sh: records only the launcher folders it created in ~/.vibead/created-dirs', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const fresh = sandbox();
  release(fresh.rel, '0.1.0-beta.99');
  assert.equal(runSh(fresh).status, 0);
  assert.deepEqual(readFileSync(join(fresh.home, '.vibead/created-dirs'), 'utf8').split('\n').filter(Boolean), [join(fresh.home, '.local/bin'), join(fresh.home, '.local')]);
  const had = sandbox();
  release(had.rel, '0.1.0-beta.99');
  mkdirSync(join(had.home, '.local'));
  assert.equal(runSh(had).status, 0);
  assert.deepEqual(readFileSync(join(had.home, '.vibead/created-dirs'), 'utf8').split('\n').filter(Boolean), [join(had.home, '.local/bin')], '~/.local was already there');
  const both = sandbox();
  release(both.rel, '0.1.0-beta.99');
  mkdirSync(join(both.home, '.local/bin'), { recursive: true });
  assert.equal(runSh(both).status, 0);
  assert.ok(!existsSync(join(both.home, '.vibead/created-dirs')), 'nothing created, nothing recorded');
  const outside = sandbox();
  release(outside.rel, '0.1.0-beta.99');
  const elsewhere = mkdtempSync(join(tmpdir(), 'vibead-bin-'));
  assert.equal(runSh(outside, { VIBEAD_BIN_DIR: join(elsewhere, 'a/b') }).status, 0);
  assert.ok(!existsSync(join(outside.home, '.vibead/created-dirs')), 'a bin dir outside HOME is never recorded');
  for (const b of [fresh, had, both, outside]) rmSync(b.home, { recursive: true, force: true });
  rmSync(elsewhere, { recursive: true, force: true });
});

// beta.36 (CLI Tester): on Windows shells (Git Bash, MSYS, Cygwin) install.sh pointed at
// install.ps1, which has no Windows build to install. It says Windows is not supported yet.
test('install.sh: a Windows shell or another system gets one honest line and no install', () => {
  for (const [os, line] of [['MINGW64_NT-10.0-19045', 'vibead: Windows is not supported yet.'], ['MSYS_NT-10.0', 'vibead: Windows is not supported yet.'], ['CYGWIN_NT-10.0', 'vibead: Windows is not supported yet.'], ['FreeBSD', 'vibead: unsupported system FreeBSD (macOS and Linux x64 only).']]) {
    const s = sandbox();
    const bin = join(s.home, 'stub'); mkdirSync(bin);
    writeFileSync(join(bin, 'uname'), `#!/bin/sh\ncase "$1" in -s) echo '${os}' ;; -m) echo x86_64 ;; *) echo '${os}' ;; esac\n`); chmodSync(join(bin, 'uname'), 0o755);
    const r = spawnSync('sh', [installSh], { encoding: 'utf8', env: { HOME: s.home, PATH: `${bin}:/usr/bin:/bin`, VIBEAD_RELEASE_BASE: s.base, VIBEAD_TEST_RELEASE: '1', VIBEAD_VERSION: '0.1.0-beta.99' } });
    assert.equal(r.status, 1, os);
    assert.ok(r.stderr.split('\n').includes(line), `${os}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr + r.stdout, /\bnpm\b|WSL/u, `${os}: no npm or WSL advice`);
    assert.doesNotMatch(r.stderr + r.stdout, /install\.ps1|PowerShell/u, os);
    assert.equal(existsSync(join(s.home, '.vibead')), false, `${os}: nothing installed`);
    rmSync(s.home, { recursive: true, force: true });
  }
});

// Beta kit (0.1.0-beta.42): `vibead whoami` exits 1 for signed-out and for
// errors, and refreshes a stored session over the network. `vibead status`
// always exits 0 and prints the full report. The installer uses an attributes-
// only macOS Keychain lookup (no -w/-g) and the credentials file. It never
// runs secret-tool. On Linux with a session bus it asks the Secret Service
// whether an item exists (SearchItems) and does not read the secret.
const SIGNED_OUT_LINE = "Account: signed out. Ads still show, but you're not earning. Run `vibead login`.";

function lastLine(stdout) {
  const lines = stdout.replace(/\r/g, '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.at(-1) ?? '';
}

function credentialsFile(session, site = 'https://www.vibead.ai') {
  return JSON.stringify({ [site]: JSON.stringify(session) }) + '\n';
}

function writeCredentials(home, session, site) {
  mkdirSync(join(home, '.vibead'), { recursive: true });
  writeFileSync(join(home, '.vibead', 'credentials'), credentialsFile(session, site), { mode: 0o600 });
}

function stubBin(home, name, body) {
  const bin = join(home, 'stubbin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, name), body);
  chmodSync(join(bin, name), 0o755);
  return `${bin}:${basePath}`;
}

test('install.sh: signed out, the account line is the last line on every successful path', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const endings = [
    ['no tty', {}, 'Setup finishes the first time you run vibead.'],
    ['VIBEAD_NO_ENABLE', { VIBEAD_NO_ENABLE: '1' }, 'Next: vibead enable'],
  ];
  for (const [label, env, before] of endings) {
    const box = sandbox();
    release(box.rel, '0.1.0-beta.99');
    const r = runSh(box, env);
    assert.equal(r.status, 0, `${label}\n${r.stdout}${r.stderr}`);
    assert.equal(lastLine(r.stdout), SIGNED_OUT_LINE, label);
    assert.equal(r.stdout.replace(/\r/g, '').split(SIGNED_OUT_LINE).length, 2, `${label}: printed once`);
    assert.ok(r.stdout.replace(/\r/g, '').indexOf(before) < r.stdout.replace(/\r/g, '').indexOf(SIGNED_OUT_LINE), label);
    assert.doesNotMatch(r.stderr, /Account|signed out/);
    assert.ok(!existsSync(join(box.home, 'kit.log')), `${label}: the check does not run the kit`);
    rmSync(box.home, { recursive: true, force: true });
  }

  const off = sandbox();
  release(off.rel, '0.1.0-beta.99');
  const offScript = switchedOff(off);
  const noTtySwitch = spawnSync('sh', [offScript], {
    encoding: 'utf8', detached: true,
    env: { HOME: off.home, PATH: basePath, SHELL: '/bin/bash', VIBEAD_RELEASE_BASE: off.base, VIBEAD_TEST_RELEASE: '1', VIBEAD_MANIFEST_URL: off.manifest },
  });
  assert.equal(noTtySwitch.status, 0, noTtySwitch.stdout + noTtySwitch.stderr);
  assert.equal(lastLine(noTtySwitch.stdout), SIGNED_OUT_LINE, 'switch off, no tty');
  assert.match(noTtySwitch.stdout, /Next: vibead enable {3}\(reviews and approves the changes\)/);
  assert.ok(noTtySwitch.stdout.indexOf('Next: vibead enable') < noTtySwitch.stdout.indexOf(SIGNED_OUT_LINE));
  rmSync(off.home, { recursive: true, force: true });
});

test('install.sh: signed out, a terminal install still ends on the account line', { skip: (!linuxX64 || !which('script')) && 'needs Linux x64 and script(1)' }, () => {
  const wire = sandbox();
  release(wire.rel, '0.1.0-beta.99');
  const wired = runTty(wire, '');
  assert.equal(wired.status, 0, wired.stdout + wired.stderr);
  assert.equal(lastLine(wired.stdout), SIGNED_OUT_LINE, 'wire --announce');
  assert.match(wired.stdout, /vibead disable/);
  assert.ok(wired.stdout.indexOf('vibead disable') < wired.stdout.replace(/\r/g, '').indexOf(SIGNED_OUT_LINE));

  const ci = sandbox();
  release(ci.rel, '0.1.0-beta.99');
  const underCi = runTty(ci, '', { CI: 'true' });
  assert.equal(underCi.status, 0, underCi.stdout + underCi.stderr);
  assert.equal(lastLine(underCi.stdout), SIGNED_OUT_LINE, 'CI');
  assert.match(underCi.stdout, /Setup finishes the first time you run vibead\./);
  assert.ok(!existsSync(join(ci.home, 'kit.log')), 'CI: the kit did not run');

  const root = sandbox();
  release(root.rel, '0.1.0-beta.99');
  const fakeBin = join(root.home, 'fakebin');
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, 'id'), '#!/bin/sh\n[ "$1" = -u ] && { echo 0; exit 0; }\nexec /usr/bin/id "$@"\n');
  chmodSync(join(fakeBin, 'id'), 0o755);
  const asRoot = runTty(root, '', { PATH: `${fakeBin}:${basePath}` });
  assert.equal(asRoot.status, 0, asRoot.stdout + asRoot.stderr);
  assert.equal(lastLine(asRoot.stdout), SIGNED_OUT_LINE, 'root');
  assert.match(asRoot.stdout, /Setup finishes the first time you run vibead\./);

  const skipped = sandbox();
  release(skipped.rel, '0.1.0-beta.99');
  const declined = runTty(skipped, '', { FAKE_DECLINE: '1' }, switchedOff(skipped));
  assert.equal(declined.status, 0, declined.stdout + declined.stderr);
  assert.equal(lastLine(declined.stdout), SIGNED_OUT_LINE, 'setup skipped');
  assert.match(declined.stdout, /Setup skipped\. Run `vibead enable` any time\./);

  for (const box of [wire, ci, root, skipped]) rmSync(box.home, { recursive: true, force: true });
});

test('install.sh: signed in (credentials file or keychain) prints no account line', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const fileBox = sandbox();
  release(fileBox.rel, '0.1.0-beta.99');
  writeCredentials(fileBox.home, { email: 'person@example.com', refresh_token: 'rt-test' });
  const fromFile = runSh(fileBox);
  assert.equal(fromFile.status, 0, fromFile.stdout + fromFile.stderr);
  assert.doesNotMatch(fromFile.stdout + fromFile.stderr, /Account|signed out/);
  assert.equal(lastLine(fromFile.stdout), 'Setup finishes the first time you run vibead.');
  rmSync(fileBox.home, { recursive: true, force: true });

  const chain = sandbox();
  release(chain.rel, '0.1.0-beta.99');
  const path = stubBin(chain.home, 'secret-tool', '#!/bin/sh\necho called >> "$HOME/secret-tool.log"\nexit 0\n');
  stubBin(chain.home, 'gdbus', '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HOME/gdbus.log"\necho "([objectpath \'/org/freedesktop/secrets/collection/login/1\'], @ao [])"\nexit 0\n');
  const fromChain = runSh(chain, { PATH: path, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/vibead-test-bus' });
  assert.equal(fromChain.status, 0, fromChain.stdout + fromChain.stderr);
  assert.doesNotMatch(fromChain.stdout + fromChain.stderr, /Account|signed out|objectpath|refresh_token/);
  assert.equal(lastLine(fromChain.stdout), 'Setup finishes the first time you run vibead.');
  assert.equal(existsSync(join(chain.home, 'secret-tool.log')), false, 'secret-tool is not consulted');
  assert.match(readFileSync(join(chain.home, 'gdbus.log'), 'utf8'), /SearchItems/);
  assert.doesNotMatch(readFileSync(join(chain.home, 'gdbus.log'), 'utf8'), /Unlock|GetSecret/);
  rmSync(chain.home, { recursive: true, force: true });

  // An empty keyring is not a session. The credentials file still counts.
  const emptyRing = sandbox();
  release(emptyRing.rel, '0.1.0-beta.99');
  const emptyPath = stubBin(emptyRing.home, 'gdbus', '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HOME/gdbus.log"\necho "(@ao [], @ao [])"\nexit 0\n');
  writeCredentials(emptyRing.home, { email: 'person@example.com', refresh_token: 'rt-test' });
  const fromEmpty = runSh(emptyRing, { PATH: emptyPath, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/vibead-test-bus' });
  assert.equal(fromEmpty.status, 0, fromEmpty.stdout + fromEmpty.stderr);
  assert.doesNotMatch(fromEmpty.stdout + fromEmpty.stderr, /Account|signed out|refresh_token/);
  rmSync(emptyRing.home, { recursive: true, force: true });

  // VIBEAD_CREDENTIAL_STORE=file is the CLI's "skip the keyring" mode, so the
  // file check still decides even when a session bus is set.
  const forced = sandbox();
  release(forced.rel, '0.1.0-beta.99');
  const forcedPath = stubBin(forced.home, 'secret-tool', '#!/bin/sh\necho called >> "$HOME/secret-tool.log"\nexit 0\n');
  stubBin(forced.home, 'gdbus', '#!/bin/sh\necho called >> "$HOME/gdbus.log"\nexit 0\n');
  const fromForced = runSh(forced, { PATH: forcedPath, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/vibead-test-bus', VIBEAD_CREDENTIAL_STORE: 'file' });
  assert.equal(fromForced.status, 0, fromForced.stdout + fromForced.stderr);
  assert.equal(lastLine(fromForced.stdout), SIGNED_OUT_LINE, 'file store, no credentials file');
  assert.equal(existsSync(join(forced.home, 'secret-tool.log')), false);
  assert.equal(existsSync(join(forced.home, 'gdbus.log')), false, 'file store does not ask the keyring');
  rmSync(forced.home, { recursive: true, force: true });
});

test('install.sh: a Linux session bus with no keyring item prints the signed-out line', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99');
  const path = stubBin(box.home, 'secret-tool', '#!/bin/sh\necho called >> "$HOME/secret-tool.log"\nexit 0\n');
  stubBin(box.home, 'gdbus', '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HOME/gdbus.log"\necho "(@ao [], @ao [])"\nexit 0\n');
  const r = runSh(box, { PATH: path, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/vibead-test-bus' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(lastLine(r.stdout), SIGNED_OUT_LINE);
  assert.equal(r.stdout.replace(/\r/g, '').split(SIGNED_OUT_LINE).length, 2, 'printed once');
  assert.equal(existsSync(join(box.home, 'secret-tool.log')), false);
  const log = readFileSync(join(box.home, 'gdbus.log'), 'utf8');
  assert.match(log, /org\.freedesktop\.Secret\.Service\.SearchItems/);
  assert.match(log, /\{'service': 'vibead', 'account': 'https:\/\/www\.vibead\.ai'\}/);
  assert.doesNotMatch(log, /<'[^']*'>/);
  assert.doesNotMatch(log, /Unlock|GetSecret|secret-tool/);
  assert.doesNotMatch(r.stdout + r.stderr, /objectpath|refresh_token/);
  rmSync(box.home, { recursive: true, force: true });

  // A call that fails, or a site that is not safe to pass through, prints nothing.
  for (const [label, script, env] of [
    ['gdbus fails', '#!/bin/sh\necho called >> "$HOME/gdbus.log"\nexit 1\n', { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/vibead-test-bus' }],
    ['odd site', '#!/bin/sh\necho called >> "$HOME/gdbus.log"\nexit 0\n', { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/vibead-test-bus', VIBEAD_SITE_URL: "https://www.vibead.ai'" }],
  ]) {
    const other = sandbox();
    release(other.rel, '0.1.0-beta.99');
    const otherPath = stubBin(other.home, 'gdbus', script);
    const out = runSh(other, { PATH: otherPath, ...env });
    assert.equal(out.status, 0, `${label}\n${out.stdout}${out.stderr}`);
    assert.doesNotMatch(out.stdout + out.stderr, /Account|signed out/, label);
    assert.equal(lastLine(out.stdout), 'Setup finishes the first time you run vibead.', label);
    if (label === 'odd site') assert.equal(existsSync(join(other.home, 'gdbus.log')), false, label);
    rmSync(other.home, { recursive: true, force: true });
  }
});

const hasGlib = spawnSync('python3', ['-c', 'import gi; gi.require_version("GLib","2.0"); from gi.repository import GLib'], { encoding: 'utf8' }).status === 0;

// The argument gdbus sends is a{ss}. Angle brackets are a{sv} and GLib's
// parser, the one gdbus uses, rejects them for SearchItems.
test('install.sh: the SearchItems argument is a{ss}, and the angle-bracket form is not', { skip: !hasGlib && 'needs PyGObject GLib to parse the GVariant' }, () => {
  const code = readFileSync(installSh, 'utf8').split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
  assert.match(code, /\{'service': 'vibead', 'account': '\$1'\}/);
  assert.doesNotMatch(code, /<'[^']*'>/);
  const sample = "{'service': 'vibead', 'account': 'https://www.vibead.ai'}";
  const bad = "{'service': <'vibead'>, 'account': <'https://www.vibead.ai'>}";
  const r = spawnSync('python3', ['-c', `
import gi
gi.require_version('GLib', '2.0')
from gi.repository import GLib
def parse(text):
    try:
        GLib.Variant.parse(GLib.VariantType.new('a{ss}'), text)
        return 'ok'
    except Exception:
        return 'bad'
print(parse(${JSON.stringify(sample)}))
print(parse(${JSON.stringify(bad)}))
`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'ok\nbad\n');
});

test('install.sh: a failed or timed-out session check prints nothing extra and still installs', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const cases = [];

  const timed = sandbox();
  release(timed.rel, '0.1.0-beta.99');
  cases.push(['timeout exits 124', timed, { PATH: stubBin(timed.home, 'timeout', '#!/bin/sh\nexit 124\n') }]);

  const dir = sandbox();
  release(dir.rel, '0.1.0-beta.99');
  mkdirSync(join(dir.home, '.vibead', 'credentials'), { recursive: true });
  cases.push(['credentials not a file', dir, {}]);

  const hung = sandbox();
  release(hung.rel, '0.1.0-beta.99');
  const hungPath = stubBin(hung.home, 'secret-tool', '#!/bin/sh\necho called >> "$HOME/secret-tool.log"\nexec sleep 30\n');
  stubBin(hung.home, 'gdbus', '#!/bin/sh\necho called >> "$HOME/gdbus.log"\nexec sleep 30\n');
  cases.push(['secret-tool is not run', hung, {
    PATH: hungPath,
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/vibead-test-bus',
  }]);

  for (const [label, box, env] of cases) {
    const started = Date.now();
    const r = runSh(box, env);
    const elapsed = Date.now() - started;
    assert.equal(r.status, 0, `${label}\n${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /Installed VibeAd 0\.1\.0-beta\.99/, label);
    assert.equal(lastLine(r.stdout), 'Setup finishes the first time you run vibead.', label);
    assert.doesNotMatch(r.stdout + r.stderr, /Account|signed out|secret-tool|refresh_token/, label);
    assert.ok(elapsed < 12000, `${label}: check took ${elapsed}ms`);
    if (label === 'secret-tool is not run') {
      assert.ok(elapsed < 8000, `${label}: took ${elapsed}ms`);
      assert.equal(existsSync(join(box.home, 'secret-tool.log')), false);
      assert.equal(existsSync(join(box.home, 'gdbus.log')), true, 'the keyring probe was attempted');
    }
    rmSync(box.home, { recursive: true, force: true });
  }
});

test('install.sh: never calls security with -w or -g, and never runs secret-tool', () => {
  const code = readFileSync(installSh, 'utf8').split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
  assert.ok(code.includes('security find-generic-password -s vibead -a "$1" >/dev/null'), code);
  for (const line of code.split('\n')) {
    if (!/\bsecurity\b/.test(line)) continue;
    assert.doesNotMatch(line, /(^|[\s=])-[wg](\s|$)/, line);
  }
  assert.doesNotMatch(code, /\bsecret-tool\b/);
  assert.match(code, /org\.freedesktop\.Secret\.Service\.SearchItems/);
  assert.match(code, /\{'service': 'vibead', 'account': '\$1'\}/);
  assert.doesNotMatch(code, /<'[^']*'>/);
  assert.doesNotMatch(code, /Unlock|GetSecrets|--interactive/);
});

test('install.sh: a failed install does not print the account line', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, '0.1.0-beta.99', { corrupt: true });
  const r = runSh(box);
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stdout + r.stderr, /Account|signed out/);
  rmSync(box.home, { recursive: true, force: true });
});

// cli#63: cosign v2.4.1 rejects the v0.3 bundle unless --new-bundle-format is set.
// v2.6.0 and v3 read it without that flag. A failed verify installs nothing.
function cosignStub(home, version, mode) {
  const body = `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/cosign.log"
if [ "$1" = version ]; then
  printf 'GitVersion: v${version}\\n'
  exit 0
fi
case '${mode}' in
  flag) printf '%s' "$*" | grep -q -- '--new-bundle-format' && exit 0; exit 1 ;;
  plain) printf '%s' "$*" | grep -q -- '--new-bundle-format' && exit 1; exit 0 ;;
  never) exit 1 ;;
esac
exit 1
`;
  return stubBin(home, 'cosign', body);
}

function nothingInstalled(home) {
  assert.equal(existsSync(join(home, '.vibead')), false);
  assert.equal(existsSync(join(home, '.local')), false);
}

test('install.sh: cosign v2.4.1 verifies with --new-bundle-format; v2.6.0 and v3 do not need it', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const cases = [
    ['2.4.1', 'flag'],
    ['2.5.0', 'flag'],
    ['2.6.0', 'plain'],
    ['3.1.4', 'plain'],
  ];
  for (const [version, mode] of cases) {
    const box = sandbox();
    release(box.rel, '0.1.0-beta.99');
    writeFileSync(join(box.rel, 'download', 'v0.1.0-beta.99', 'SHA256SUMS.sigstore.json'), '{}\n');
    const path = cosignStub(box.home, version, mode);
    const r = runSh(box, { PATH: path });
    assert.equal(r.status, 0, `${version}\n${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /Signature verified \(Sigstore\)\./, version);
    const log = readFileSync(join(box.home, 'cosign.log'), 'utf8');
    const verifies = log.split('\n').filter(line => line.includes('verify-blob'));
    if (mode === 'flag') {
      assert.equal(verifies.length, 2, `${version}: ${log}`);
      assert.doesNotMatch(verifies[0], /--new-bundle-format/);
      assert.match(verifies[1], /--new-bundle-format/);
    } else {
      assert.equal(verifies.length, 1, `${version}: ${log}`);
      assert.doesNotMatch(log, /--new-bundle-format/, version);
    }
    rmSync(box.home, { recursive: true, force: true });
  }
});

test('install.sh: a failed signature check or a missing bundle installs nothing', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const old = sandbox();
  release(old.rel, '0.1.0-beta.99');
  writeFileSync(join(old.rel, 'download', 'v0.1.0-beta.99', 'SHA256SUMS.sigstore.json'), '{}\n');
  const oldRun = runSh(old, { PATH: cosignStub(old.home, '2.4.1', 'never') });
  assert.notEqual(oldRun.status, 0, oldRun.stdout + oldRun.stderr);
  assert.match(oldRun.stderr, /This release needs cosign 2\.6\.0 or newer \(found v2\.4\.1\)\. Upgrade cosign, or remove it from PATH to install with the checksum only\. Nothing was installed\./);
  assert.doesNotMatch(oldRun.stdout + oldRun.stderr, /Signature verified/);
  nothingInstalled(old.home);
  const oldLog = readFileSync(join(old.home, 'cosign.log'), 'utf8');
  assert.equal(oldLog.split('\n').filter(line => line.includes('verify-blob')).length, 2, oldLog);
  rmSync(old.home, { recursive: true, force: true });

  const modern = sandbox();
  release(modern.rel, '0.1.0-beta.99');
  writeFileSync(join(modern.rel, 'download', 'v0.1.0-beta.99', 'SHA256SUMS.sigstore.json'), '{}\n');
  const modernRun = runSh(modern, { PATH: cosignStub(modern.home, '3.1.4', 'never') });
  assert.notEqual(modernRun.status, 0, modernRun.stdout + modernRun.stderr);
  assert.match(modernRun.stderr, /Could not verify the signature of SHA256SUMS\. Nothing was installed\./);
  assert.doesNotMatch(modernRun.stderr, /v2\.6\.0 or newer/);
  nothingInstalled(modern.home);
  const modernLog = readFileSync(join(modern.home, 'cosign.log'), 'utf8');
  assert.equal(modernLog.split('\n').filter(line => line.includes('verify-blob')).length, 1, modernLog);
  assert.doesNotMatch(modernLog, /--new-bundle-format/);
  rmSync(modern.home, { recursive: true, force: true });

  const missing = sandbox();
  release(missing.rel, '0.1.0-beta.99');
  const missingRun = runSh(missing, { PATH: cosignStub(missing.home, '2.6.5', 'plain') });
  assert.notEqual(missingRun.status, 0, missingRun.stdout + missingRun.stderr);
  assert.match(missingRun.stderr, /Could not download the signature of SHA256SUMS\. Nothing was installed\./);
  assert.doesNotMatch(missingRun.stderr, /Could not verify the signature/);
  nothingInstalled(missing.home);
  assert.equal(existsSync(join(missing.home, 'cosign.log')), false, 'cosign is not run when the bundle is missing');
  rmSync(missing.home, { recursive: true, force: true });
});

// CLI Tester re-check: VIBEAD_RELEASE_BASE is test-only. Left in a profile without
// VIBEAD_TEST_RELEASE=1, install.sh refuses it and writes nothing.
test('install.sh: VIBEAD_RELEASE_BASE without VIBEAD_TEST_RELEASE=1 is refused, nothing installed', () => {
  const s = sandbox();
  for (const flag of [{}, { VIBEAD_TEST_RELEASE: '0' }]) {
    const r = spawnSync('sh', [installSh], { encoding: 'utf8', env: { HOME: s.home, PATH: basePath, SHELL: '/bin/bash', VIBEAD_RELEASE_BASE: s.base, VIBEAD_MANIFEST_URL: s.manifest, ...flag } });
    assert.equal(r.status, 1, r.stderr);
    assert.ok(r.stderr.split('\n').includes('vibead install: VIBEAD_RELEASE_BASE is for tests only. Unset it, or also set VIBEAD_TEST_RELEASE=1.'), r.stderr);
    assert.equal(existsSync(join(s.home, '.vibead')), false);
    assert.equal(existsSync(join(s.home, '.local')), false);
  }
  rmSync(s.home, { recursive: true, force: true });
});

// Install-time shadow warning. Byte-exact line: the link just installed, the
// version just installed, the earlier launcher, and that other channel's
// remove command. Run against the real install.sh and a local mirror.
const SHADOW_VERSION = '0.1.0-beta.99';
const shadowLine = (other, installed, version, remove) =>
  `VibeAd: another vibead is installed at ${other}. You're running ${installed} (${version}). To keep only this one, run: ${remove}`;

function writeExe(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function runOnPath(box, path, shell = 'sh') {
  // `sh` is dash here. `bash --posix` is the macOS /bin/sh shape (bash as sh).
  const args = shell === 'bash-posix' ? ['--posix', installSh] : [installSh];
  const bin = shell === 'bash-posix' ? 'bash' : shell;
  return spawnSync(bin, args, {
    encoding: 'utf8', detached: true,
    env: { HOME: box.home, PATH: path, SHELL: '/bin/bash', VIBEAD_RELEASE_BASE: box.base, VIBEAD_TEST_RELEASE: '1', VIBEAD_MANIFEST_URL: box.manifest },
  });
}

const installedLink = box => join(box.home, '.local/bin/vibead');

function assertShadow(r, line) {
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stderr, `${line}\n`);
  assert.equal(r.stderr.split(line).length - 1, 1);
  assert.doesNotMatch(r.stdout, /another vibead/);
  assert.match(r.stdout, new RegExp(`Installed VibeAd ${SHADOW_VERSION.replaceAll('.', '\\.')}`));
}

function assertNoShadow(r) {
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /Installed VibeAd 0\.1\.0-beta\.99/);
}

function npmEarlier(box) {
  writeExe(join(box.home, 'prefix/lib/node_modules/@vibead/cli/bin/vibead.mjs'), '#!/bin/sh\necho npm\n');
  const early = join(box.home, 'early-npm');
  mkdirSync(early);
  symlinkSync('../prefix/lib/node_modules/@vibead/cli/bin/vibead.mjs', join(early, 'vibead'));
  return early;
}

function brewEarlier(box) {
  writeExe(join(box.home, 'brew/Cellar/vibead/0.1.0/bin/vibead'), '#!/bin/sh\necho brew\n');
  const early = join(box.home, 'early-brew');
  mkdirSync(early);
  symlinkSync('../brew/Cellar/vibead/0.1.0/bin/vibead', join(early, 'vibead'));
  return early;
}

// 1-based PATH slots. Empty directories fill the rest so the bound is real.
function pathAt(box, earlyDir, earlyAt, binAt) {
  const bin = dirname(installedLink(box));
  const slots = [];
  for (let i = 1; i <= Math.max(earlyAt, binAt); i++) {
    if (i === earlyAt) slots.push(earlyDir);
    else if (i === binAt) slots.push(bin);
    else {
      const d = join(box.home, 'slots', String(i));
      mkdirSync(d, { recursive: true });
      slots.push(d);
    }
  }
  return `${slots.join(':')}:${basePath}`;
}

test('install.sh: shadowed by an earlier npm launcher prints the npm remove line', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  for (const shell of ['sh', 'bash', 'bash-posix']) {
    const box = sandbox();
    release(box.rel, SHADOW_VERSION);
    const early = npmEarlier(box);
    const link = installedLink(box);
    const r = runOnPath(box, `${early}:${dirname(link)}:${basePath}`, shell);
    assertShadow(r, shadowLine(join(early, 'vibead'), link, SHADOW_VERSION, 'npm rm -g @vibead/cli'));
    rmSync(box.home, { recursive: true, force: true });
  }
});

test('install.sh: shadowed by an earlier Homebrew launcher prints the brew remove line', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, SHADOW_VERSION);
  const early = brewEarlier(box);
  const link = installedLink(box);
  const r = runOnPath(box, `${early}:${dirname(link)}:${basePath}`);
  assertShadow(r, shadowLine(join(early, 'vibead'), link, SHADOW_VERSION, 'brew uninstall vibead'));
  rmSync(box.home, { recursive: true, force: true });
});

test('install.sh: shadowed by an older curl-style launcher prints rm of that path', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, SHADOW_VERSION);
  const early = join(box.home, 'early-curl');
  const other = join(early, 'vibead');
  writeExe(other, '#!/bin/sh\n# Installed by https://www.vibead.ai/install. Points at the current version.\nprintf old\\n');
  const link = installedLink(box);
  const r = runOnPath(box, `${early}:${dirname(link)}:${basePath}`);
  assertShadow(r, shadowLine(other, link, SHADOW_VERSION, `rm ${other}`));
  rmSync(box.home, { recursive: true, force: true });
});

test('install.sh: a different file under ~/.vibead is a curl shadow even without the header', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, SHADOW_VERSION);
  const early = join(box.home, '.vibead/older');
  const other = join(early, 'vibead');
  writeExe(other, '#!/bin/sh\nprintf old\\n');
  const link = installedLink(box);
  const r = runOnPath(box, `${early}:${dirname(link)}:${basePath}`);
  assertShadow(r, shadowLine(other, link, SHADOW_VERSION, `rm ${other}`));
  rmSync(box.home, { recursive: true, force: true });
});

test('install.sh: no shadow warning when the new link is first, including a duplicate PATH entry', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  for (const order of ['first', 'duplicate']) {
    const box = sandbox();
    release(box.rel, SHADOW_VERSION);
    const early = npmEarlier(box);
    const bin = dirname(installedLink(box));
    const path = order === 'first' ? `${bin}:${early}:${basePath}` : `${bin}:${bin}:${early}:${basePath}`;
    const r = runOnPath(box, path);
    assertNoShadow(r);
    rmSync(box.home, { recursive: true, force: true });
  }
});

test('install.sh: no shadow warning when an earlier PATH entry is the same install via a symlink', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, SHADOW_VERSION);
  const early = join(box.home, 'early-same');
  mkdirSync(early);
  symlinkSync(join(box.home, '.vibead/bin/vibead'), join(early, 'vibead'));
  const bin = dirname(installedLink(box));
  const r = runOnPath(box, `${early}:${bin}:${basePath}`);
  assertNoShadow(r);
  rmSync(box.home, { recursive: true, force: true });
});

test('install.sh: no shadow warning for an unrelated vibead', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, SHADOW_VERSION);
  const early = join(box.home, 'early-other');
  writeExe(join(early, 'vibead'), '#!/bin/sh\necho not vibead\n');
  const bin = dirname(installedLink(box));
  const r = runOnPath(box, `${early}:${bin}:${basePath}`);
  assertNoShadow(r);
  rmSync(box.home, { recursive: true, force: true });
});

test('install.sh: an unreadable PATH directory still exits 0', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, SHADOW_VERSION);
  const blocked = join(box.home, 'blocked');
  mkdirSync(blocked);
  chmodSync(blocked, 0);
  const broken = join(box.home, 'broken');
  mkdirSync(broken);
  symlinkSync(join(box.home, 'missing-vibead-target'), join(broken, 'vibead'));
  const bin = dirname(installedLink(box));
  try {
    const r = runOnPath(box, `${blocked}:${broken}:${bin}:${basePath}`);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stderr, '');
    assert.match(r.stdout, /Installed VibeAd 0\.1\.0-beta\.99/);
    assert.equal(execFileSync(installedLink(box), ['--version'], { encoding: 'utf8' }).trim(), SHADOW_VERSION);
  } finally {
    chmodSync(blocked, 0o755);
    rmSync(box.home, { recursive: true, force: true });
  }
});

test('install.sh: a shadow at PATH entry 63 still warns when the new link is entry 64', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, SHADOW_VERSION);
  const early = npmEarlier(box);
  const link = installedLink(box);
  const r = runOnPath(box, pathAt(box, early, 63, 64));
  assertShadow(r, shadowLine(join(early, 'vibead'), link, SHADOW_VERSION, 'npm rm -g @vibead/cli'));
  rmSync(box.home, { recursive: true, force: true });
});

test('install.sh: a shadow past the 64 PATH entry bound is silent and the install exits 0', { skip: !linuxX64 && 'Linux x64 only' }, () => {
  const box = sandbox();
  release(box.rel, SHADOW_VERSION);
  const early = npmEarlier(box);
  const r = runOnPath(box, pathAt(box, early, 64, 65));
  assertNoShadow(r);
  rmSync(box.home, { recursive: true, force: true });
});
