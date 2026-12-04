import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { buildRuntime } = require('../scripts/build-staged.js');
const {
  assertRuntimeBuildFresh,
  computeArtifactDigest,
  computeSourceDigest,
  computePublicReadRuntimeDigest,
  computePublicReadEvidenceIdentity,
  writeRuntimeBuildInfo,
} = require('../scripts/write-build-info.js');

function writeFixtureFile(root, relative, content) {
  const destination = path.join(root, relative);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, content);
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-staged-build-'));
  writeFixtureFile(root, 'package.json', '{"name":"fixture-runtime","version":"1.0.0"}\n');
  writeFixtureFile(root, 'tsconfig.json', '{}\n');
  writeFixtureFile(root, 'src/index.ts', 'export const current = true;\n');
  writeFixtureFile(root, 'SKILL.md', '# Fixture skill\n');
  writeFixtureFile(root, 'dist/orphan.js', '"use strict"; exports.orphan = true;\n');
  writeFixtureFile(root, 'dist/nested/previous.d.ts', 'export declare const previous: true;\n');
  writeFixtureFile(root, 'dist/build-info.json', '{"previous":true}\n');
  return root;
}

function snapshotDirectory(directory) {
  const entries = [];
  const visit = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      const relative = path.relative(directory, absolute).split(path.sep).join('/');
      if (entry.isDirectory()) {
        entries.push([relative, 'directory']);
        visit(absolute);
      } else {
        entries.push([relative, 'file', fs.readFileSync(absolute, 'base64')]);
      }
    }
  };
  visit(directory);
  return entries;
}

function stagingEntries(runtimeRoot) {
  return fs.readdirSync(runtimeRoot).filter((entry) => entry.startsWith('.dist-stage-'));
}

test('read compatibility requires the complete reviewed execution and a verified record', (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFixtureFile(root, 'node_modules/.package-lock.json', '{}');
  writeRuntimeBuildInfo(root);
  const prior = computePublicReadRuntimeDigest(root);
  writeFixtureFile(root, 'dist/schema-generator.js', 'exports.infer = () => "object";');
  writeRuntimeBuildInfo(root);
  const current = computePublicReadRuntimeDigest(root);
  assert.notEqual(current, prior);
  const file = 'scripts/installed-read-equivalence.json';
  const previous = [{build:'b'.repeat(64), digest:'c'.repeat(64)}];
  writeFixtureFile(root, file, JSON.stringify({execution:current, compatible_with:prior, previous_builds:previous}));
  assert.throws(() => computePublicReadRuntimeDigest(root), /differ from the recorded build/);
  writeRuntimeBuildInfo(root);
  assert.deepEqual(computePublicReadEvidenceIdentity(root), {digest:prior, previous});
  writeFixtureFile(root, 'node_modules/.package-lock.json', '{"different":true}');
  assert.notEqual(computePublicReadRuntimeDigest(root), prior);
  assert.deepEqual(computePublicReadEvidenceIdentity(root).previous, []);
  writeFixtureFile(root, 'node_modules/.package-lock.json', '{}');
  writeFixtureFile(root, 'dist/reader.js', 'exports.newReader = true;');
  writeRuntimeBuildInfo(root);
  assert.notEqual(computePublicReadRuntimeDigest(root), prior);
  assert.deepEqual(computePublicReadEvidenceIdentity(root).previous, []);
  writeFixtureFile(root, file, JSON.stringify({execution:current, compatible_with:prior, previous_builds:[{build:'wrong', digest:prior}]}));
  writeRuntimeBuildInfo(root);
  assert.throws(() => computePublicReadEvidenceIdentity(root), /Invalid previous installed read builds/);
});

test('staged build replaces dist without legitimizing orphaned artifacts', () => {
  const root = fixture();
  try {
    const info = buildRuntime({
      runtimeRoot: root,
      compile: ({ runtimeRoot, stagingDirectory }) => {
        assert.equal(fs.existsSync(path.join(runtimeRoot, 'dist', 'orphan.js')), true);
        writeFixtureFile(stagingDirectory, 'index.js', '"use strict"; exports.current = true;\n');
        writeFixtureFile(stagingDirectory, 'index.d.ts', 'export declare const current: true;\n');
        writeFixtureFile(stagingDirectory, 'index.js.map', '{"version":3}\n');
      },
    });

    assert.equal(fs.existsSync(path.join(root, 'dist', 'orphan.js')), false);
    assert.equal(fs.existsSync(path.join(root, 'dist', 'nested', 'previous.d.ts')), false);
    assert.equal(fs.existsSync(path.join(root, 'dist', 'index.js')), true);
    assert.equal(fs.existsSync(path.join(root, 'dist', 'index.js.map')), true);
    assert.equal(info.source_digest, computeSourceDigest(root));
    assert.equal(info.artifact_digest, computeArtifactDigest(root));
    assert.deepEqual(assertRuntimeBuildFresh(root), info);
    assert.deepEqual(stagingEntries(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('compile failure preserves the previous dist byte for byte', () => {
  const root = fixture();
  try {
    const before = snapshotDirectory(path.join(root, 'dist'));
    assert.throws(
      () =>
        buildRuntime({
          runtimeRoot: root,
          compile: ({ stagingDirectory }) => {
            writeFixtureFile(stagingDirectory, 'partial.js', '"use strict";\n');
            throw new Error('synthetic compile failure');
          },
        }),
      /synthetic compile failure/,
    );

    assert.deepEqual(snapshotDirectory(path.join(root, 'dist')), before);
    assert.deepEqual(stagingEntries(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('metadata failure preserves the previous dist byte for byte', () => {
  const root = fixture();
  try {
    const before = snapshotDirectory(path.join(root, 'dist'));
    assert.throws(
      () =>
        buildRuntime({
          runtimeRoot: root,
          compile: ({ stagingDirectory }) => {
            writeFixtureFile(stagingDirectory, 'next.js', '"use strict"; exports.next = true;\n');
          },
          generateBuildInfo: () => {
            throw new Error('synthetic metadata failure');
          },
        }),
      /synthetic metadata failure/,
    );

    assert.deepEqual(snapshotDirectory(path.join(root, 'dist')), before);
    assert.deepEqual(stagingEntries(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('public read proof identity survives help-only builds and changes with executable or dependency changes', () => {
  const root = fixture();
  const { computePublicReadRuntimeDigest, writeRuntimeBuildInfo } = require('../scripts/write-build-info.js');
  try {
    const stamp = () => writeRuntimeBuildInfo(root);
    const identity = () => computePublicReadRuntimeDigest(root);
    const original = stamp();
    assert.equal(identity(), original.build_id);
    writeFixtureFile(root, 'node_modules/.package-lock.json', '{"packages":{}}');
    const proven = identity();
    writeFixtureFile(root, 'dist/response/published-json-rows.js', 'changed discovery-only row selection');
    stamp();
    assert.equal(identity(), proven);
    writeFixtureFile(root, 'SKILL.md', '# Updated author instructions');
    writeFixtureFile(root, 'dist/reference-index.md', '# Updated reference');
    writeFixtureFile(root, 'dist/nested/previous.d.ts', 'export interface Renamed {}');
    assert.throws(identity, /differ from the recorded build/);
    assert.notEqual(stamp().build_id, original.build_id);
    assert.equal(identity(), proven);
    writeFixtureFile(root, 'node_modules/.package-lock.json', '{"packages":{"changed":{}}}');
    assert.notEqual(identity(), proven);
    writeFixtureFile(root, 'node_modules/.package-lock.json', '{"packages":{}}');
    for (const name of ['dist/new-module.js', 'mcp-server.js', 'browser/isolated/start-browser.sh',
      'dist/consumer/call.js', 'dist/tools/save-strategy.js', 'dist/factory/public-package/read-call-evidence.js',
      'dist/audit/lift/save-policy.js']) {
      writeFixtureFile(root, name, 'changed');
      stamp();
      assert.notEqual(identity(), proven, name);
      fs.unlinkSync(path.join(root, name));
    }
    stamp();
    assert.equal(identity(), proven);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('a source edit during compilation preserves the previous installed build', () => {
  const root = fixture();
  try {
    const before = snapshotDirectory(path.join(root, 'dist'));
    assert.throws(() => buildRuntime({
      runtimeRoot: root,
      compile({ stagingDirectory }) {
        writeFixtureFile(stagingDirectory, 'index.js', 'exports.current = true;');
        writeFixtureFile(root, 'src/index.ts', 'export const current = false;');
      },
    }), { code: 'runtime_build_stale' });
    assert.deepEqual(snapshotDirectory(path.join(root, 'dist')), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('build help and unsupported arguments leave the installed runtime in place', () => {
  const root = fixture();
  try {
    const scripts = path.join(root, 'scripts');
    fs.mkdirSync(scripts);
    for (const name of ['build-staged.js','write-build-info.js'])
      fs.copyFileSync(require.resolve('../scripts/' + name), path.join(scripts,name));
    const directory = path.join(root,'dist');
    const before = snapshotDirectory(directory);
    for (const [arg, status] of [['--help',0], ['-h',0], ['--unknown',2]]) {
      const result = spawnSync(process.execPath, [path.join(scripts,'build-staged.js'),arg], {encoding:'utf8'});
      assert.equal(result.status,status);
      assert.match(result.stdout + result.stderr,/Usage:/);
      assert.deepEqual(snapshotDirectory(directory),before);
    }
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
  }
});
