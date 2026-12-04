'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const { computeSourceDigest, RuntimeBuildIntegrityError, writeRuntimeBuildInfo } = require('./write-build-info.js');

function compileTypeScript({ runtimeRoot, stagingDirectory }) {
  const typescriptCli = require.resolve('typescript/bin/tsc', { paths: [runtimeRoot] });
  const result = childProcess.spawnSync(
    process.execPath,
    [
      typescriptCli,
      '--project',
      path.join(runtimeRoot, 'tsconfig.json'),
      '--outDir',
      stagingDirectory,
    ],
    {
      cwd: runtimeRoot,
      stdio: 'inherit',
    },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const error = new Error(
      `TypeScript compilation failed${result.signal ? ` with signal ${result.signal}` : ` with exit code ${result.status}`}.`,
    );
    error.code = 'typescript_compile_failed';
    error.exitCode = result.status;
    error.signal = result.signal;
    throw error;
  }

  // File-based clients can open the same compact index exposed over MCP.
  const { resolveReferenceResource } = require(path.join(stagingDirectory, 'response/reference-sections.js'));
  fs.writeFileSync(path.join(stagingDirectory, 'reference-index.md'), resolveReferenceResource('klura://reference').text);
}

function generateRuntimeBuildInfo({ runtimeRoot, stagingDirectory }) {
  return writeRuntimeBuildInfo(runtimeRoot, stagingDirectory);
}

function installStagedDistribution({ runtimeRoot, stagingDirectory }) {
  const distributionDirectory = path.join(runtimeRoot, 'dist');
  const previousDistributionDirectory = `${stagingDirectory}-previous`;
  let previousDistributionMoved = false;

  try {
    if (fs.existsSync(distributionDirectory)) {
      fs.renameSync(distributionDirectory, previousDistributionDirectory);
      previousDistributionMoved = true;
    }
    fs.renameSync(stagingDirectory, distributionDirectory);
  } catch (error) {
    if (
      previousDistributionMoved &&
      !fs.existsSync(distributionDirectory) &&
      fs.existsSync(previousDistributionDirectory)
    ) {
      try {
        fs.renameSync(previousDistributionDirectory, distributionDirectory);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'Staged build installation failed and the previous dist could not be restored.',
        );
      }
    }
    throw error;
  }

  if (previousDistributionMoved) {
    fs.rmSync(previousDistributionDirectory, { recursive: true, force: true });
  }
}

function buildRuntime(options = {}) {
  const runtimeRoot = path.resolve(options.runtimeRoot ?? path.resolve(__dirname, '..'));
  const compile = options.compile ?? compileTypeScript;
  const generateBuildInfo = options.generateBuildInfo ?? generateRuntimeBuildInfo;
  const stagingDirectory = fs.mkdtempSync(path.join(runtimeRoot, '.dist-stage-'));

  try {
    const sourceAtStart = computeSourceDigest(runtimeRoot);
    compile({ runtimeRoot, stagingDirectory });
    const info = generateBuildInfo({ runtimeRoot, stagingDirectory });
    if (info.source_digest !== sourceAtStart) {
      throw new RuntimeBuildIntegrityError(
        'runtime_build_stale',
        'Runtime source changed during compilation. Run the build again to compile the current source.',
      );
    }
    installStagedDistribution({ runtimeRoot, stagingDirectory });
    return info;
  } finally {
    if (fs.existsSync(stagingDirectory)) {
      fs.rmSync(stagingDirectory, { recursive: true, force: true });
    }
  }
}

module.exports = {
  buildRuntime,
  compileTypeScript,
  generateRuntimeBuildInfo,
  installStagedDistribution,
};

if (require.main === module && process.argv.length > 2) {
  const help = process.argv.length === 3 && ['--help', '-h'].includes(process.argv[2]);
  (help ? process.stdout : process.stderr).write('Usage: node scripts/build-staged.js\n');
  process.exitCode = help ? 0 : 2;
} else if (require.main === module) {
  try {
    const info = buildRuntime();
    process.stdout.write(`${info.build_id}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
