import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const usage = 'dialin photos edition --input FOLDER --out NEW_FOLDER [--title TEXT] [--count 12] [--app PATH.app]';
const help = `${usage}

Create a PDF magazine, a 4:5 carousel and matte Stories locally with FujiKit Darkroom on macOS.
Use a JPEG/PNG folder for automatic picks (1–20, default 12), or the full photos finish
folder to preserve its hash-verified Sequence and title. An explicit title overrides the title.
Choose a new output outside the input. No camera, Python, network or model required.
Install FujiKit Darkroom.app 0.6.0 or later in ~/Applications or /Applications, or pass its bundle with --app.`;

function parse(args) {
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (!['--input', '--out', '--title', '--count', '--app'].includes(flag) || options.has(flag)
        || !value?.trim() || value.startsWith('--')) return;
    options.set(flag, value);
  }
  if (!options.has('--input') || !options.has('--out')) return;
  if (options.has('--count') && !/^(?:[1-9]|1[0-9]|20)$/.test(options.get('--count'))) return;
  if (options.has('--app') && !/\.app\/?$/i.test(options.get('--app'))) return;
  // No forwarding of arbitrary native commands. The executable only receives the local edition route.
  const native = ['--edition'];
  for (const flag of ['--input', '--out', '--title', '--count']) {
    if (options.has(flag)) native.push(flag, options.get(flag));
  }
  return { native, app: options.get('--app') };
}

function executable(app) {
  const bundles = app ? [resolve(app)] : [
    join(homedir(), 'Applications', 'FujiKit Darkroom.app'), '/Applications/FujiKit Darkroom.app',
  ];
  for (const bundle of bundles) {
    const path = join(bundle, 'Contents', 'MacOS', 'Darkroom');
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch { /* Try the next installed bundle. */ }
  }
}

// Older app bundles ignore --edition and open a window instead of returning a receipt.
function versionError(path) {
  const plist = join(dirname(path), '..', 'Info.plist');
  const unknown = 'Cannot verify the Darkroom version. Install FujiKit Darkroom 0.6.0 or later.';
  try {
    if (!statSync(plist).isFile()) return unknown;
  } catch (error) {
    // A development fixture can supply just the executable.
    return error.code === 'ENOENT' ? undefined : unknown;
  }
  const result = spawnSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist],
    { encoding: 'utf8', timeout: 3000, maxBuffer: 4096 });
  const version = result.stdout?.trim();
  if (result.status !== 0 || !/^\d+\.\d+(?:\.\d+)?$/.test(version)) return unknown;
  const [major, minor] = version.split('.').map(Number);
  if (major === 0 && minor < 6) {
    return `Found FujiKit Darkroom ${version}. Install 0.6.0 or later for photos edition, or select it with --app PATH.app.`;
  }
}

export async function runEdition(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) { console.log(help); return 0; }
  const request = parse(args);
  if (!request) { console.error(`Usage: ${usage}`); return 2; }
  if (process.platform !== 'darwin') { console.error('photos edition requires macOS and FujiKit Darkroom.'); return 1; }
  const path = executable(request.app);
  if (!path) {
    console.error('Cannot find FujiKit Darkroom. Install the app with edition support or specify --app PATH.app.');
    return 1;
  }
  const reason = versionError(path);
  if (reason) { console.error(reason); return 1; }
  return new Promise((done) => {
    const child = spawn(path, request.native, { stdio: ['ignore', 'pipe', 'inherit'] });
    // Keep progress on stderr. Publish a single JSON receipt only after a successful exit.
    let output = '', interrupted = 0, failed = false;
    const interrupt = () => { interrupted ||= 130; child.kill('SIGINT'); };
    const terminate = () => { interrupted ||= 143; child.kill('SIGTERM'); };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text) => {
      if (failed) return;
      if (output.length + text.length > 1024 * 1024) { failed = true; child.kill('SIGTERM'); }
      else output += text;
    });
    child.once('error', () => { failed = true; });
    child.once('close', (code, signal) => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      if (interrupted) return done(interrupted);
      if (failed) { console.error('Darkroom could not run or returned excessive output.'); return done(1); }
      if (code !== 0) return done(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1));
      try {
        const result = JSON.parse(output);
        if (result && typeof result === 'object' && !Array.isArray(result)) {
          console.log(output.trim());
          return done(0);
        }
      } catch { /* Never print a partial or invalid result as success. */ }
      console.error('Expected a JSON receipt from Darkroom. Check the output folder before retrying.');
      done(1);
    });
  });
}
