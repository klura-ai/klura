'use strict';

// Builds the tarball that is published to npm.
//
// cheerio pins parse5 and css-what to release lines that carry open security
// advisories and has no release that moves off them. `overrides` in
// package.json gives this checkout the patched versions, but overrides do not
// travel to whoever installs the package. Bundling cheerio does: the tarball
// then carries cheerio together with the patched copies this checkout resolved.
//
// `bundleDependencies` cannot simply live in package.json: with overrides
// beside it, `npm install` in this checkout runs out of memory (npm 11). So it
// is added for the length of `npm pack` and taken out again.
//
// `overrides` is taken out of the packed manifest for the same length of time.
// It has done its work once the patched copies are bundled, and npm 10, which
// ships with Node 22, fails an install of a package that bundles dependencies
// and overrides one by reference: "Unable to resolve reference $css-what".
//
//   npm run pack:release [-- <output directory>]
//   npm publish <the tarball it prints>

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const semver = require('semver');

const root = path.resolve(__dirname, '..');
const manifestPath = path.join(root, 'package.json');
const BUNDLED = ['cheerio'];
// The first versions without the advisories the bundle exists to avoid.
const MINIMUM = { parse5: [8, 1, 1], 'css-what': [8, 1, 0] };

if (process.argv.includes('--refuse-folder-publish')) {
  process.stderr.write(
    'Publish the tarball, not the folder: `npm run pack:release`, then `npm publish <tarball>`.\n' +
      'A folder publish would ship without the patched HTML libraries.\n',
  );
  process.exit(1);
}

function run(command, args) {
  execFileSync(command, args, { cwd: root, stdio: 'inherit' });
}

function installedVersion(name) {
  const manifest = path.join(root, 'node_modules', name, 'package.json');
  return JSON.parse(fs.readFileSync(manifest, 'utf8')).version;
}

function atLeast(version, minimum) {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < minimum.length; index += 1) {
    if (parts[index] !== minimum[index]) return parts[index] > minimum[index];
  }
  return true;
}

for (const [name, minimum] of Object.entries(MINIMUM)) {
  const version = installedVersion(name);
  if (!atLeast(version, minimum)) {
    throw new Error(
      `${name} ${version} is installed; the bundle needs ${minimum.join('.')} or newer. Run npm install.`,
    );
  }
}

/** The package directories under one node_modules folder. */
function packagesIn(modules) {
  if (!fs.existsSync(modules)) return [];
  return fs
    .readdirSync(modules)
    .filter((name) => !name.startsWith('.'))
    .flatMap((name) =>
      name.startsWith('@')
        ? fs.readdirSync(path.join(modules, name)).map((scoped) => path.join(modules, name, scoped))
        : [path.join(modules, name)],
    );
}

/** The manifest Node would load for `dependency` from `directory`, inside `top`. */
function resolveManifest(directory, dependency, top) {
  for (let at = directory; at.startsWith(top); at = path.dirname(at)) {
    const candidate = path.join(at, 'node_modules', dependency, 'package.json');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Every dependency, in the tree under `top`, that is present in a version its
 * dependent's manifest does not ask for. The overrides put them there.
 */
function misdeclared(top, directories) {
  const found = [];
  const seen = new Set();
  const visit = (directory) => {
    if (seen.has(directory)) return;
    seen.add(directory);
    const manifestFile = path.join(directory, 'package.json');
    if (!fs.existsSync(manifestFile)) return;
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    for (const [dependency, range] of Object.entries(manifest.dependencies ?? {})) {
      const resolved = resolveManifest(directory, dependency, top);
      if (resolved === null) continue;
      const { version } = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      if (!semver.satisfies(version, range)) {
        found.push({ manifestFile, dependency, range, version });
      }
      visit(path.dirname(resolved));
    }
  };
  directories.forEach(visit);
  return found;
}

/**
 * Makes each bundled library declare the version of a dependency it is shipped
 * with. Without this the tarball holds a tree that contradicts its own
 * manifests, and `npm ci` refuses every project that depends on it:
 * "Missing: parse5@7.3.0 from lock file". Returns how to put the files back.
 */
function declareShippedVersions() {
  const originals = new Map();
  const bundled = BUNDLED.map((name) => path.join(root, 'node_modules', name));
  for (const { manifestFile, dependency, version } of misdeclared(root, bundled)) {
    if (!originals.has(manifestFile)) originals.set(manifestFile, fs.readFileSync(manifestFile));
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    manifest.dependencies[dependency] = `^${version}`;
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return () => {
    for (const [manifestFile, content] of originals) fs.writeFileSync(manifestFile, content);
  };
}

const destination = path.resolve(process.argv[2] ?? root);
run('npm', ['run', 'check']);
run('npm', ['test']);
run('npm', ['run', 'build']);

const original = fs.readFileSync(manifestPath, 'utf8');
let tarball;
let restoreBundled = () => {};
try {
  const manifest = JSON.parse(original);
  manifest.bundleDependencies = BUNDLED;
  delete manifest.overrides;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  // The build digest covers package.json, and the MCP server refuses to start
  // when the installed files do not match it. So it is written again for the
  // manifest that is packed, not the one the build above saw.
  run('node', ['scripts/write-build-info.js']);
  restoreBundled = declareShippedVersions();
  // The build above is the one being packed; `prepack` would only repeat it.
  run('npm', ['pack', '--ignore-scripts', '--pack-destination', destination]);
  tarball = path.join(destination, `klura-runtime-${manifest.version}.tgz`);
} finally {
  restoreBundled();
  fs.writeFileSync(manifestPath, original);
  run('node', ['scripts/write-build-info.js']);
}

// Check the tarball itself, the way an installed copy checks itself at start.
const unpacked = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-pack-'));
try {
  execFileSync('tar', ['-xzf', tarball, '-C', unpacked]);
  const packed = path.join(unpacked, 'package');
  if (JSON.parse(fs.readFileSync(path.join(packed, 'package.json'), 'utf8')).overrides) {
    throw new Error('the packed manifest still has overrides, which npm 10 cannot install');
  }
  require(path.join(packed, 'scripts', 'write-build-info.js')).assertRuntimeBuildFresh(packed);
  const contradictions = misdeclared(packed, packagesIn(path.join(packed, 'node_modules')));
  if (contradictions.length > 0) {
    const list = contradictions
      .map(({ manifestFile, dependency, range, version }) => {
        const owner = path.relative(packed, path.dirname(manifestFile));
        return `${owner} asks for ${dependency} ${range} and ships ${version}`;
      })
      .join('; ');
    throw new Error(`the tarball contradicts its own manifests, which npm ci refuses: ${list}`);
  }
} finally {
  fs.rmSync(unpacked, { recursive: true, force: true });
}
process.stdout.write(`Checked ${tarball}\n`);
