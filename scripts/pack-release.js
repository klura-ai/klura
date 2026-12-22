'use strict';

// Builds and checks the tarball that is published to npm.
//
//   npm run pack:release [-- <output directory>]
//   npm publish <the tarball it prints>
//
// The tarball is checked itself, after packing, for the faults that reached
// npm before these checks existed: a build digest that does not match the
// packed files (the MCP server then refuses to start), `overrides` in the
// manifest (npm 10 cannot install it), and bundled libraries (`npm ci` refuses
// a tree that contradicts its own manifests).

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

if (process.argv.includes('--refuse-folder-publish')) {
  process.stderr.write(
    'Publish the tarball, not the folder: `npm run pack:release`, then `npm publish <tarball>`.\n' +
      'The tarball is the one that was tested and checked.\n',
  );
  process.exit(1);
}

function run(command, args) {
  execFileSync(command, args, { cwd: root, stdio: 'inherit' });
}

const destination = path.resolve(process.argv[2] ?? root);
run('npm', ['run', 'check']);
run('npm', ['test']);
run('npm', ['run', 'build']);
// The build above is the one being packed; `prepack` would only repeat it.
run('npm', ['pack', '--ignore-scripts', '--pack-destination', destination]);

const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const tarball = path.join(destination, `klura-runtime-${version}.tgz`);
const unpacked = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-pack-'));
try {
  execFileSync('tar', ['-xzf', tarball, '-C', unpacked]);
  const packed = path.join(unpacked, 'package');
  const manifest = JSON.parse(fs.readFileSync(path.join(packed, 'package.json'), 'utf8'));
  if (manifest.overrides) {
    throw new Error('the packed manifest has overrides, which npm 10 cannot install');
  }
  if (manifest.bundleDependencies || fs.existsSync(path.join(packed, 'node_modules'))) {
    throw new Error('the tarball bundles libraries; `npm ci` refuses the trees that came of that');
  }
  // The check an installed copy runs on itself when the MCP server starts.
  require(path.join(packed, 'scripts', 'write-build-info.js')).assertRuntimeBuildFresh(packed);
} finally {
  fs.rmSync(unpacked, { recursive: true, force: true });
}
process.stdout.write(`Checked ${tarball}\n`);
