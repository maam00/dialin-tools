import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runEdition } from '../../modules/photos/edition.mjs';

const cli = fileURLToPath(new URL('../../scripts/dialin.mjs', import.meta.url));
const invoke = (args, env = {}) => spawnSync(process.execPath, [cli, 'photos', 'edition', ...args], {
  encoding: 'utf8', timeout: 6000, env: { ...process.env, DIALIN_PYTHON: 'missing-by-design', ...env },
});
const mac = { skip: process.platform !== 'darwin' };
const base = ['--input', 'Finished edit', '--out', 'New edition'];

function fixture(t, script) {
  const home = mkdtempSync(join(tmpdir(), 'dialin-edition-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const app = join(home, 'Applications', 'FujiKit Darkroom.app');
  const bin = join(app, 'Contents', 'MacOS');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'Darkroom'), '#!/usr/bin/env node\n' + script, { mode: 0o755 });
  return { home, app };
}

test('edition help needs no Python, app, or macOS', () => {
  const result = invoke(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /hash-verified Sequence/);
  assert.match(result.stdout, /--sample with 0\.7\.1/);
  if (process.platform !== 'darwin') assert.match(invoke(base).stderr, /requires macOS/);
});

test('edition rejects invalid requests and any camera commands before launch', () => {
  for (const args of [[], ['--input', 'x'], [...base, '--raw'], [...base, '--input', 'other'],
    ['--sample'], [...base, '--sample'], ['--sample', ...base], ['--sample', '--sample', '--out', 'new'],
    [...base, '--app', '/bin/sh'], [...base, '--title', '--usb'], [...base, '--count', '0'], [...base, '--count', '21']]) {
    const result = invoke(args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
  }
});

test('edition dispatches directly to the explicit or installed app and preserves native JSON', mac, (t) => {
  const { home, app } = fixture(t, `
    console.error('printing');
    console.log(JSON.stringify({ schema_version: 'dialin.edition.v1', args: process.argv.slice(2) }));
  `);
  const title = 'A "quiet" day & night; $HOME';
  const explicit = invoke(['--app', app, '--count', '12', ...base, '--title', title]);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(explicit.stderr.trim(), 'printing');
  assert.deepEqual(JSON.parse(explicit.stdout).args, ['--edition', ...base, '--title', title, '--count', '12']);
  const installed = invoke(base, { HOME: home });
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(JSON.parse(installed.stdout).args, ['--edition', ...base]);
});

test('no success output for missing app, partial output, or failed native command', mac, (t) => {
  const { app } = fixture(t, "console.log('partial'); process.exitCode = Number(process.env.STUB_EXIT);");
  for (const [bundle, stub, status] of [[app + '.missing.app', 0, 1], [app, 0, 1], [app, 7, 7]]) {
    const result = invoke([...base, '--app', bundle], { STUB_EXIT: String(stub) });
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout, '');
  }
});

test('SIGTERM reaches Darkroom and the bridge cleans up its listeners', mac, async (t) => {
  const { home, app } = fixture(t, `
    const fs = require('node:fs');
    const marker = process.argv[4];
    process.on('SIGTERM', () => { fs.writeFileSync(marker + '.done', ''); process.exit(0); });
    fs.writeFileSync(marker, '');
    setTimeout(() => process.exit(1), 5000);
  `);
  const marker = join(home, 'ready');
  const listeners = process.listenerCount('SIGTERM');
  const status = runEdition(['--app', app, '--input', marker, '--out', 'unused']);
  for (let i = 0; i < 100 && !existsSync(marker); i++) await pause(25);
  assert.ok(existsSync(marker));
  process.emit('SIGTERM', 'SIGTERM');
  assert.equal(await status, 143);
  assert.ok(existsSync(marker + '.done'));
  assert.equal(process.listenerCount('SIGTERM'), listeners);
});

test('old or unreadable bundles never launch, and the first supported release works', mac, (t) => {
  const { home, app } = fixture(t, `
    require('node:fs').writeFileSync(process.argv[4], '');
    console.log(JSON.stringify({schema_version: 'dialin.edition.v1'}));
  `);
  const marker = join(home, 'launched');
  const plist = join(app, 'Contents', 'Info.plist');
  const args = ['--app', app, '--input', marker, '--out', 'unused'];
  for (const version of ['0.5.1', 'broken', '0.6.0', '0.10.0', '1.0.0']) {
    writeFileSync(plist, version === 'broken' ? 'invalid' :
      `<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`);
    const result = invoke(args);
    if (version === '0.5.1' || version === 'broken') {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /0\.6\.0 or later/);
      assert.equal(result.stdout, '');
      assert.equal(existsSync(marker), false);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.ok(existsSync(marker));
      rmSync(marker);
    }
  }
});

// Exercise integrity checks offline, without shipping the original NASA photographs.
function sampleFixture(t) {
  const { home, app } = fixture(t, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const folder = args[args.indexOf('--out') + 1] + '/Edition';
    fs.mkdirSync(folder, { recursive: true });
    if (process.env.CONFLICT) fs.writeFileSync(folder + '/CREDITS.txt', 'existing');
    console.log(JSON.stringify({ schema_version: 'dialin.edition.v1', args }));
  `);
  const version = (v) => writeFileSync(join(app, 'Contents', 'Info.plist'),
    `<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${v}</string></dict></plist>`);
  version('0.7.1');
  const folder = join(app, 'Contents', 'Resources', 'Sample');
  const examples = join(home, 'examples', 'photos', 'earth-from-orbit');
  const module = join(home, 'modules', 'photos');
  for (const dir of [folder, examples, module]) mkdirSync(dir, { recursive: true });
  copyFileSync(new URL('../../modules/photos/edition.mjs', import.meta.url), join(module, 'edition.mjs'));
  const photo = join(folder, 'orbit.jpg');
  const credits = join(folder, 'CREDITS.txt');
  writeFileSync(photo, 'abc');
  writeFileSync(credits, 'NASA ID123\n');
  writeFileSync(join(examples, 'sources.json'), JSON.stringify({ assets: [
    { filename: 'orbit.jpg', bytes: 3, sha256: createHash('sha256').update('abc').digest('hex'), nasa_id: 'ID123' },
  ] }));
  const run = (out, options = [], env = {}) => spawnSync(process.execPath, [
    '--input-type=module', '-e', "import {runEdition} from './edition.mjs'; process.exitCode = await runEdition(process.argv.slice(1));",
    '--', '--sample', '--out', out, ...options,
  ], { cwd: module, encoding: 'utf8', timeout: 6000, env: { ...process.env, HOME: home, ...env } });
  return { home, app, folder, version, photo, credits, run };
}

test('sample resolves installed and explicit bundles, applies defaults and keeps credits', mac, (t) => {
  const { home, app, folder, run } = sampleFixture(t);
  for (const custom of [false, true]) {
    const out = join(home, custom ? 'Custom' : 'Default');
    const flags = custom ? ['--title', 'Blue', '--count', '1'] : ['--title', 'Earth from orbit', '--count', '5'];
    const result = run(out, custom ? ['--app', app, ...flags] : []);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).args, ['--edition', '--input', folder, '--out', out, ...flags]);
    assert.equal(readFileSync(join(out, 'Edition', 'CREDITS.txt'), 'utf8'), 'NASA ID123\n');
    assert.equal(run(out).status, 1);
  }
  const out = join(home, 'Conflict');
  const result = run(out, [], { CONFLICT: '1' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(readFileSync(join(out, 'Edition', 'CREDITS.txt'), 'utf8'), 'existing');
});

test('sample rejects incompatible apps, unsafe output and changed or linked resources before launch', mac, (t) => {
  const { home, app, folder, version, photo, credits, run } = sampleFixture(t);
  const reject = (out = join(home, 'Output')) => {
    const result = run(out);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(existsSync(out), false);
    return result.stderr;
  };
  version('0.7.0');
  assert.match(reject(), /0\.7\.1/);
  version('0.7.1');
  reject(join(app, 'Output'));
  writeFileSync(photo, 'bad');
  reject();
  writeFileSync(photo, 'abc');
  const extra = join(folder, 'unexpected.jpg');
  writeFileSync(extra, 'extra');
  reject();
  rmSync(extra);
  writeFileSync(credits, 'wrong credits');
  reject();
  rmSync(credits);
  reject();
  writeFileSync(join(home, 'elsewhere'), 'NASA ID123\n');
  symlinkSync(join(home, 'elsewhere'), credits);
  reject();
});
