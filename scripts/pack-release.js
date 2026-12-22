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

const destination = path.resolve(process.argv[2] ?? root);
run('npm', ['run', 'check']);
run('npm', ['test']);
run('npm', ['run', 'build']);

const original = fs.readFileSync(manifestPath, 'utf8');
let tarball;
try {
  const manifest = JSON.parse(original);
  manifest.bundleDependencies = BUNDLED;
  delete manifest.overrides;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  // The build digest covers package.json, and the MCP server refuses to start
  // when the installed files do not match it. So it is written again for the
  // manifest that is packed, not the one the build above saw.
  run('node', ['scripts/write-build-info.js']);
  // The build above is the one being packed; `prepack` would only repeat it.
  run('npm', ['pack', '--ignore-scripts', '--pack-destination', destination]);
  tarball = path.join(destination, `klura-runtime-${manifest.version}.tgz`);
} finally {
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
} finally {
  fs.rmSync(unpacked, { recursive: true, force: true });
}
process.stdout.write(`Checked ${tarball}\n`);
