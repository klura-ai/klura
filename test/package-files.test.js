import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('published runtime contains deterministic build metadata and its verifier', () => {
  assert.ok(packageJson.files.includes('dist/build-info.json'));
  assert.ok(packageJson.files.includes('scripts/build-staged.js'));
  assert.ok(packageJson.files.includes('scripts/write-build-info.js'));
  assert.ok(packageJson.files.includes('scripts/installed-read-equivalence.json'));
});

// `npm pack` is the one subprocess in the suite that reads the whole checkout.
// Its stderr is the only place it explains itself, so capture it and put it in
// the assertion — otherwise a failure here surfaces as a bare "Command failed"
// with no way to tell a packaging regression from an environment problem.
function packRuntime(destination) {
  const result = spawnSync(
    'npm',
    [
      '--cache',
      path.join(destination, 'npm-cache'),
      'pack',
      '--ignore-scripts',
      '--silent',
      '--pack-destination',
      destination,
    ],
    { cwd: root, encoding: 'utf8', env: { ...process.env, HUSKY: '0' } },
  );
  assert.equal(
    result.status,
    0,
    `npm pack failed (status ${result.status}, signal ${result.signal}):\n${result.stderr}`,
  );
  const archives = fs.readdirSync(destination).filter(name => name.endsWith('.tgz'));
  assert.equal(archives.length, 1, 'npm pack must produce exactly one local archive');
  return path.join(destination, archives[0]);
}

test('packed runtime resolves consumer, compiler, MCP, and agent entrypoints', () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-runtime-pack-'));
  try {
    const archive = packRuntime(temporary);
    execFileSync('tar', ['-xzf', archive, '-C', temporary]);
    const artifact = path.join(temporary, 'package');
    assert.equal(fs.existsSync(path.join(artifact, 'REFERENCE.md')), false);
    assert.ok(fs.statSync(path.join(artifact, 'dist', 'reference-index.md')).isFile());
    const packagedBuildInfo = JSON.parse(
      fs.readFileSync(path.join(artifact, 'dist', 'build-info.json'), 'utf8'),
    );
    const buildVerifier = createRequire(import.meta.url)(
      path.join(artifact, 'scripts', 'write-build-info.js'),
    );
    assert.deepEqual(buildVerifier.assertRuntimeBuildFresh(artifact), packagedBuildInfo);
    const environment = {
      ...process.env,
      NODE_PATH: [path.join(root, 'node_modules'), process.env.NODE_PATH]
        .filter(Boolean)
        .join(path.delimiter),
    };
    const entrypointCheck = [
      'const consumer = require(process.argv[1]);',
      'const compiler = require(process.argv[2]);',
      'const mcp = require(process.argv[3]);',
      'const agent = require(process.argv[4]);',
      "if (typeof consumer.KluraConsumerClientV1 !== 'function') process.exit(1);",
      "if (typeof compiler.compileStaticRegistryIndex !== 'function') process.exit(1);",
      "if (typeof mcp.createKluraMcpServer !== 'function') process.exit(1);",
      "if (typeof agent.runAgentTask !== 'function') process.exit(1);",
    ].join('');
    execFileSync(
      process.execPath,
      [
        '-e',
        entrypointCheck,
        path.join(artifact, 'consumer.js'),
        path.join(artifact, 'factory-compiler.js'),
        path.join(artifact, 'mcp-server.js'),
        path.join(artifact, 'agent', 'index.js'),
      ],
      { env: environment },
    );
    assert.equal(
      execFileSync(process.execPath, [path.join(artifact, 'bin', 'klura.js'), '--version'], {
        encoding: 'utf8',
        env: environment,
      }),
      `${packageJson.version}\n`,
    );
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
