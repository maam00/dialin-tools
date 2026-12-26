import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

const usage = 'dialin photos edition (--input FOLDER | --sample) --out NEW_FOLDER [--title TEXT] [--count N] [--app PATH.app]';
const help = `${usage}

Create a PDF magazine, a 4:5 carousel and matte Stories locally with FujiKit Darkroom on macOS.
Use a JPEG/PNG folder for automatic picks (1–20, default 12), or the full photos finish
folder to preserve its hash-verified Sequence and title. An explicit title overrides the title.
Use --sample with 0.7.1 or later for the eight bundled NASA images (default title Earth from orbit,
5 automatic picks). Keep Edition/CREDITS.txt with the sample layouts. Choose --sample or --input.
Choose a new output outside the input. No camera, Python, network or API key required.
Install FujiKit Darkroom.app 0.6.0 or later in ~/Applications or /Applications, or pass its bundle with --app.`;

function parse(args) {
  const options = new Map();
  for (let i = 0; i < args.length;) {
    const flag = args[i++];
    if (flag === '--sample' && !options.has(flag)) { options.set(flag, true); continue; }
    const value = args[i++];
    if (!['--input', '--out', '--title', '--count', '--app'].includes(flag) || options.has(flag)
        || !value?.trim() || value.startsWith('--')) return;
    options.set(flag, value);
  }
  const sample = options.has('--sample');
  if (sample === options.has('--input') || !options.has('--out')) return;
  if (sample) {
    if (!options.has('--title')) options.set('--title', 'Earth from orbit');
    if (!options.has('--count')) options.set('--count', '5');
  }
  if (options.has('--count') && !/^(?:[1-9]|1[0-9]|20)$/.test(options.get('--count'))) return;
  if (options.has('--app') && !/\.app\/?$/i.test(options.get('--app'))) return;
  // No forwarding of arbitrary native commands. The executable only receives the local edition route.
  const native = ['--edition'];
  for (const flag of ['--input', '--out', '--title', '--count']) {
    if (options.has(flag)) native.push(flag, options.get(flag));
  }
  return { native, app: options.get('--app'), sample, out: options.get('--out') };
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
function versionError(path, sample) {
  const plist = join(dirname(path), '..', 'Info.plist');
  const minimum = sample ? '0.7.1' : '0.6.0';
  const unknown = `Cannot verify the Darkroom version. Install FujiKit Darkroom ${minimum} or later.`;
  try {
    if (!statSync(plist).isFile()) return unknown;
  } catch (error) {
    // A development fixture can supply just the executable.
    return !sample && error.code === 'ENOENT' ? undefined : unknown;
  }
  const result = spawnSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist],
    { encoding: 'utf8', timeout: 3000, maxBuffer: 4096 });
  const version = result.stdout?.trim();
  if (result.status !== 0 || !/^\d+\.\d+(?:\.\d+)?$/.test(version)) return unknown;
  const [major, minor, patch = 0] = version.split('.').map(Number);
  if (major === 0 && (sample ? minor < 7 || (minor === 7 && patch < 1) : minor < 6)) {
    return `Found FujiKit Darkroom ${version}. Install ${minimum} or later for photos edition, or select it with --app PATH.app.`;
  }
}

// Verify the packaged pictures against the existing public NASA manifest before giving
// the directory to Darkroom's recursive folder reader. Never fall back to a download.
function sampleResources(path) {
  const contents = dirname(dirname(path));
  const resources = join(contents, 'Resources');
  const folder = join(resources, 'Sample');
  if (![contents, resources, folder].every((dir) => lstatSync(dir).isDirectory())) throw Error();
  const manifest = new URL('../../examples/photos/earth-from-orbit/sources.json', import.meta.url);
  const { assets } = JSON.parse(readFileSync(manifest, 'utf8'));
  const entries = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.name !== '.DS_Store' || !entry.isFile());
  if (entries.length !== assets.length + 1 || !entries.every((entry) => entry.isFile())) throw Error();
  for (const { filename, bytes, sha256 } of assets) {
    const source = join(folder, filename);
    if (!entries.some((entry) => entry.name === filename) || lstatSync(source).size !== bytes ||
        createHash('sha256').update(readFileSync(source)).digest('hex') !== sha256) throw Error();
  }
  const file = join(folder, 'CREDITS.txt');
  const info = lstatSync(file);
  if (!info.isFile() || !info.size || info.size > 64 * 1024) throw Error();
  const credits = readFileSync(file);
  if (!assets.every(({ nasa_id }) => credits.includes(nasa_id))) throw Error();
  return { folder, credits };
}

function newOutputOutsideApp(path, out) {
  try {
    const destination = join(realpathSync(dirname(resolve(out))), basename(resolve(out)));
    const bundle = realpathSync(resolve(dirname(path), '..', '..'));
    return relative(bundle, destination).startsWith('..' + sep) &&
      !lstatSync(destination, { throwIfNoEntry: false });
  } catch { return false; }
}

function preserveCredits(out, credits) {
  const folder = join(out, 'Edition');
  if (!lstatSync(out).isDirectory() || !lstatSync(folder).isDirectory()) throw Error();
  const file = join(folder, 'CREDITS.txt');
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (!existing) writeFileSync(file, credits, { flag: 'wx', mode: 0o600 });
  else if (!existing.isFile() || existing.size !== credits.length || !credits.equals(readFileSync(file))) throw Error();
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
  const reason = versionError(path, request.sample);
  if (reason) { console.error(reason); return 1; }
  let sample;
  if (request.sample) {
    if (!newOutputOutsideApp(path, request.out)) {
      console.error('Choose a new output folder outside the app bundle with an existing parent.');
      return 1;
    }
    try {
      sample = sampleResources(path);
      request.native.splice(1, 0, '--input', sample.folder);
    } catch {
      console.error('Cannot verify the bundled NASA sample. Install FujiKit Darkroom 0.7.1 or later.');
      return 1;
    }
  }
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
          if (sample) {
            try {
              if (result.schema_version !== 'dialin.edition.v1') throw Error();
              preserveCredits(request.out, sample.credits);
            } catch {
              console.error('Could not confirm the sample edition and credits. Inspect the output before retrying.');
              return done(1);
            }
          }
          console.log(output.trim());
          return done(0);
        }
      } catch { /* Never print a partial or invalid result as success. */ }
      console.error('Expected a JSON receipt from Darkroom. Check the output folder before retrying.');
      done(1);
    });
  });
}
