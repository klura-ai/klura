'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BUILD_INFO_SCHEMA_VERSION = 1;
const BUILD_INFO_RELATIVE_PATH = path.join('dist', 'build-info.json');
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;

class RuntimeBuildIntegrityError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'RuntimeBuildIntegrityError';
    this.code = code;
    Object.assign(this, details);
  }
}

function comparePaths(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function portableRelative(root, absolute) {
  return path.relative(root, absolute).split(path.sep).join('/');
}

function collectFiles(root, relativeDir, accepts) {
  const absoluteDir = path.join(root, relativeDir);
  if (!fs.existsSync(absoluteDir)) return [];
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
      } else if (entry.isFile() && accepts(absolute)) {
        files.push(absolute);
      }
    }
  };
  visit(absoluteDir);
  return files;
}

function existingFiles(root, relatives) {
  return relatives
    .map((relative) => path.join(root, relative))
    .filter((absolute) => fs.existsSync(absolute) && fs.statSync(absolute).isFile());
}

function uniqueSortedEntries(entries) {
  const byRelative = new Map();
  for (const entry of entries) {
    byRelative.set(entry.relative, entry.absolute);
  }
  return [...byRelative.entries()]
    .sort(([left], [right]) => comparePaths(left, right))
    .map(([relative, absolute]) => ({ relative, absolute }));
}

function digestEntries(entries, domain) {
  const hash = crypto.createHash('sha256');
  hash.update(`${domain}\0`);
  for (const { relative, absolute } of uniqueSortedEntries(entries)) {
    const content = fs.readFileSync(absolute);
    hash.update(relative);
    hash.update('\0');
    hash.update(String(content.byteLength));
    hash.update('\0');
    hash.update(content);
  }
  return hash.digest('hex');
}

function digestFiles(root, files, domain) {
  return digestEntries(
    files.map((absolute) => ({ relative: portableRelative(root, absolute), absolute })),
    domain,
  );
}

function collectDirectRuntimeFiles(runtimeRoot) {
  return [
    ...existingFiles(runtimeRoot, [
      'package.json',
      'mcp-server.js',
      'consumer.js',
      'consumer.d.ts',
      'factory-compiler.js',
      'factory-compiler.d.ts',
      'SKILL.md',
      'scripts/build-staged.js',
      'scripts/write-build-info.js',
      'scripts/installed-read-equivalence.json',
      'browser/isolated/Dockerfile',
      'browser/isolated/start-browser.sh',
    ]),
    ...collectFiles(runtimeRoot, 'bin', (file) => file.endsWith('.js')),
    ...collectFiles(runtimeRoot, 'agent', (file) => file.endsWith('.js')),
  ];
}

function collectSourceFiles(runtimeRoot) {
  const sourceRoot = path.join(runtimeRoot, 'src');
  if (!fs.existsSync(sourceRoot)) return null;
  return [
    ...collectFiles(runtimeRoot, 'src', (file) => file.endsWith('.ts')),
    ...existingFiles(runtimeRoot, ['tsconfig.json']),
    ...collectDirectRuntimeFiles(runtimeRoot),
  ];
}

function collectCompiledArtifactFiles(artifactDirectory) {
  return collectFiles(
    artifactDirectory,
    '.',
    (file) => file.endsWith('.js') || file.endsWith('.d.ts') || file === path.join(artifactDirectory, 'reference-index.md'),
  );
}

function readPackageVersion(runtimeRoot) {
  const packagePath = path.join(runtimeRoot, 'package.json');
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
  } catch (error) {
    throw new RuntimeBuildIntegrityError(
      'runtime_build_invalid',
      `runtime_build_invalid: cannot read ${packagePath}.`,
      { cause: error },
    );
  }
  if (!parsed || typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new RuntimeBuildIntegrityError(
      'runtime_build_invalid',
      'runtime_build_invalid: package.json does not contain a runtime version.',
    );
  }
  return parsed.version;
}

function computeSourceDigest(runtimeRoot) {
  const sourceFiles = collectSourceFiles(runtimeRoot);
  if (sourceFiles === null) return null;
  return digestFiles(runtimeRoot, sourceFiles, 'klura-runtime-source-v1');
}

function artifactEntries(runtimeRoot, artifactDirectory) {
  const compiledArtifactFiles = collectCompiledArtifactFiles(artifactDirectory);
  if (compiledArtifactFiles.length === 0) {
    throw new RuntimeBuildIntegrityError(
      'runtime_build_invalid',
      'runtime_build_invalid: compiled runtime artifacts are missing. Run `npm run build`.',
    );
  }
  return [
    ...compiledArtifactFiles.map((absolute) => ({
      relative: path.posix.join('dist', portableRelative(artifactDirectory, absolute)),
      absolute,
    })),
    ...collectDirectRuntimeFiles(runtimeRoot).map((absolute) => ({
      relative: portableRelative(runtimeRoot, absolute),
      absolute,
    })),
  ];
}

function computeArtifactDigest(runtimeRoot, artifactDirectory = path.join(runtimeRoot, 'dist')) {
  return digestEntries(artifactEntries(runtimeRoot, artifactDirectory), 'klura-runtime-artifact-v1');
}

// These generators only run during discovery. Their output (including any
// generated JavaScript) is part of the compiled capability in the receipt key.
// Save gates, the installed verifier, its dependencies and unknown files stay in scope.
const readAuthoringFiles = new Set([
  'dist/factory/public-package/discovered-page.js',
  'dist/factory/public-package/discovered-list.js',
  'dist/response/public-read-rows.js',
  'dist/response/published-json-rows.js',
]);

function verifiedReadRuntime(root) {
  const info = readRuntimeBuildInfo(root);
  const entries = artifactEntries(root, path.join(root, 'dist'));
  if (digestEntries(entries, 'klura-runtime-artifact-v1') !== info.artifact_digest) {
    throw new RuntimeBuildIntegrityError('runtime_build_invalid', 'Runtime files differ from the recorded build.');
  }
  const lock = path.join(root, 'node_modules', '.package-lock.json');
  const hasLock = fs.existsSync(lock);
  const legacy = entries.filter(({relative}) =>
    !relative.endsWith('.d.ts') && relative !== 'SKILL.md' && relative !== 'dist/reference-index.md');
  if (hasLock) legacy.push({relative:'node_modules/.package-lock.json', absolute:lock});
  const execution = legacy.filter(({relative}) => !readAuthoringFiles.has(relative));
  const identity = hasLock ? installedReadIdentity(root, execution) : {digest:info.build_id, previous:[]};
  return {info, hasLock, legacy, execution, ...identity};
}

// The build integrity check above covers the equivalence record itself. Hash
// every ordinary execution byte, including this helper and the dependency
// lock, before looking up a reviewed transition. A change to the compiled
// capability is checked separately by the receipt's input key.
function installedReadIdentity(root, execution) {
  const recordPath = 'scripts/installed-read-equivalence.json';
  const entries = execution.filter(entry => entry.relative !== recordPath);
  const exact = digestEntries(entries, 'klura-public-installed-read-v2');
  if (entries.length === execution.length) return {digest:exact, previous:[]};
  const record = JSON.parse(fs.readFileSync(path.join(root, recordPath), 'utf8'));
  if (typeof record?.execution !== 'string' || !DIGEST_PATTERN.test(record.execution) ||
      typeof record.compatible_with !== 'string' || !DIGEST_PATTERN.test(record.compatible_with)) {
    throw new RuntimeBuildIntegrityError('runtime_build_invalid', 'Invalid installed read compatibility record.');
  }
  const previous = record.previous_builds === undefined ? [] : record.previous_builds;
  if (!Array.isArray(previous) || previous.some(entry => !entry ||
      typeof entry.build !== 'string' || !DIGEST_PATTERN.test(entry.build) ||
      typeof entry.digest !== 'string' || !DIGEST_PATTERN.test(entry.digest))) {
    throw new RuntimeBuildIntegrityError('runtime_build_invalid', 'Invalid previous installed read builds.');
  }
  return exact === record.execution
    ? {digest:record.compatible_with, previous}
    : {digest:exact, previous:[]};
}

function computePublicReadEvidenceIdentity(runtimeRoot) {
  const {digest, previous} = verifiedReadRuntime(runtimeRoot);
  return {digest, previous};
}

function computePublicReadRuntimeDigest(runtimeRoot) {
  return verifiedReadRuntime(runtimeRoot).digest;
}

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

// The v1 -> v2 transition also moved the receipt lookup and taught discovery
// to supply published rows and verified URL bindings. Admit only the reviewed
// byte pairs for those changes. Any later gate or verifier edit needs new
// evidence. Ordinary v2 lookups do not use this transition table.
const reviewedLegacyChanges = new Map([
  ['dist/factory/public-package/platform-export.js', [
    'e99f54392f7a1b62a7ba5100bcb42dc54f70b27d083f1ffc2cb11f6fb907f22e',
    'ab35952a5d6c7c22021da326433eb8096e0531b8a1f2f5634f7daa03ed51c31e']],
  ['dist/factory/public-package/read-call-evidence.js', [
    'fb1ce89b9f707d8107c8ef2bb46ccacae10216cbbe9c142ef29c817c155d8fd9',
    'e7c725eb49580bcba60ef49f1f9b209b9af11ac656adb636e34e11e58ff8874f']],
  ['dist/tools/save-strategy.js', [
    '03052d8766470f7229f0a09c0a99003be5dc663e3d2c6dbc7ade569bf7ca4be0',
    '0bf7221a2d1216d77ba0dbee7ceec8ec9baf1bd6f0eaf390ca36bd14fec05ffe',
    '25890e1edb7bdac15f643e865dee27d45ac55f54166888f52be33b69e50f41a1']],
  ['dist/audit/lift/save-policy.js', [
    'b49af73cdd4fbfef471d677a76679bb427492199836f186696496a735ad73443',
    '92123d635f950faaa0bc341e6a7b50924387dde0bc6960d27fb462cf75972b54']],
  ['dist/audit/lift/save-strategy-classifiers.js', [
    '248c62ba2d65369ac3c47509ecfdff7014466b64f9df545d16d4fcd6253b6da4',
    'a252468737fe132de1e560116a9e86829c1c26a966ed0df05db75559505baeda']],
  ['dist/tools/perform-action.js', [
    '467a52bbc0d9bb1bc1be6844ced04a4f33ea197ea0bfb80a8dde37734f9bf273',
    'fe3dac6243cfe21a2b8d837d7f18c6108711e95f6854becdf8241dd4834c28fb',
    '3b1d1dae77ccc2ba496408c45cb48da3dab16ac239ff890368a732f10651f799']],
]);

// These reviewed byte pairs change discovery journal ownership or checkpoint
// the top-level landing of an ordered anonymous redirect.
// Receipts from either earlier key format must still match all execution files.
const discoveryJournalChanges = new Map([
  ['dist/tools/start-session.js', [
    '6a8c26c01179f284f9bd627bb2fbf8e54ec0047779d78dd579276e6c3851d751',
    '59e493928b515b83e3501fe5de3b6ff3807a6f4aca6bf4ae0578e880736ffe3b']],
  ['dist/phases/drive/build-capture-events.js', [
    '24f7909ae3eb80571b35b9224e1decd2fdb1622608a30dd1c71143a89718781a',
    '65130e19f9eef4fef56684ce4a8371389901b0683c925dad6ede823e99718760']],
  ['dist/working-dir/capture-journal.js', [
    '2c62a02c2119aa89455bf7d73ecfdd98f21de90be46b875816eb3f7f7f98a619',
    'efd19a4cc7f1662641c8347c9ec90c39868adff50a5ea501db62f45652d8f3d4']],
  ['dist/working-dir/recover-journals.js', [
    'd25f86a89205378d20a1501658e4c5be2851d94ad3337745ca13819440726b3f',
    'b7b0bc26ecf19f2cb1de021d657e700763e4c4a7c2b2c76e5778c133fcf25303']],
]);

// One bounded transition for receipts that predate canonical-document packages.
// Compare the full locked execution image, including all gates, to the reviewed
// builds. The registration helper itself is checked separately. Receipts still
// have to match the exact old build, compiled capability, input and profile.
const beforeCanonicalDocument = new Map([
  ['8ddb3a5999ddab31cb277808aedf5919c07a9d5d9eac2102dd75ae0ecef998c9', '8a6e715558e523298e98658441ba4910ff1cc1d0f6c7b4ba8af9f97483b4ac5d'],
  ['78b787bfa41f4f0e79db2156e17e03de2de14edb4d3a022001ccc23bc7ab1134', '9e5c94396c9f12a660c001fbbf971b5485b50c7038553d194a3c039707f448cb'],
  ['eb484f161209d9739534034b7911a339f009e2f396c564a8f0d08f8dbddca9e2', '90121e2a51f6955c43406b64a6ac5360ae5e9c684c428c410b09f1d4fe292e31'],
]);
function canonicalDocumentTransition(old, current, oldHelper) {
  if (current.info.runtime_version !== '0.7.8') return false;
  const fingerprint = runtime => digestEntries(runtime.execution.filter(entry =>
    entry.relative !== 'scripts/write-build-info.js'), 'klura-read-0.7.8-document-transition-v1');
  const original = '6ea4f91bc83b5a7c01d0ff6fbb66b46663fe5ac63ee7a1db30fe4f718300fad8';
  // Only the save-time placeholder scan changed. An already verified package
  // runs the identical installed reader, navigation policy and verifier.
  const corrected = 'b320700b92ea32b789afb3f530f1a7e773d1a8d90b7552092c4e498fecbe42fc';
  // Open-document discovery and receipt lookup changed in this build.
  // Installed execution, route restrictions and fixture validation are identical.
  const openDocument = '9e7cfe1e346ac152c24029daecfb44600e19534279856bb6472a4dcc706056e8';
  // This revision corrects a discovery warning and admits the previous
  // canonical reader during lookup. Every installed call and replay gate is unchanged.
  const clarifiedAck = 'f936e0a1886caf1a4934b7ca2b5f5b5bba47b98d0538c22ee44a93e7240a1e77';
  // Draft recovery changes discovery and save input only. Installed verification
  // and the compiled public package remain unchanged.
  const readDraft = 'ad2aa65c29e74271b6d458697d47cbc28b9cd910c9e60886a50a321a05808f2f';
  // js_eval now reports display bounds and the phase after a page transition.
  // The compiled package, its navigation policy and the installed caller are identical.
  const previewWindow = '3df920950cf5d3f1b85950f8dc137f64051364d1a097093acc15d45e58086e90';
  // Chrome's wire-header observations govern discovery evidence only.
  // The installed verifier still proves each exact package against its inputs.
  const wireHeaders = '16a432636335200b47ebca8e832cbca88346b447fcd8e18cd181d4a01adace22';
  // Only the discovery tool presents sampled JSON names. The installed caller,
  // verification checks and package sources are byte-identical.
  const capturedJsonFields = '83e86645d3f40e8b73ece8496bb589248b9717da18212bbfdf3d42bf4924cef0';
  const generations = [original, corrected, openDocument, clarifiedAck, readDraft, previewWindow, wireHeaders, capturedJsonFields];
  const destination = generations.indexOf(fingerprint(current));
  if (destination < 0) return false;
  if (old.info.runtime_version === '0.7.8') {
    const historicalHelpers = [
      'eb2649d72e4cbe1188d88f69b0f9c6965f8406e34707a5a2f678782c0637d100',
      '67c997f21e2c54ccc105d2d3b318c329c43277ae97c4e4bf2452e5acbe23e4af',
      '6e4a9e7c2f605d741c543da12de0b5cb17e331add8fd759345c4a8b0e398562c',
      '1aefac7eb926d8bb8939d1b091440ffc931ac9f4fbac4eb73e0d82616d4d2033',
      '6368818c9eae3a5f1b7fa9a94f563a322d19bdd36246a86f08188df2dbce1d6c',
      '6b018743761fa5d85b1dd7786f942d1cea4450fccdffb28c5e7697ca70e463cb',
      'd7aa65032065f018cdde421a4f05192785ac039f643c96ea88673a1c98daf61f',
    ];
    const source = historicalHelpers.indexOf(oldHelper);
    return source >= 0 && source < destination && fingerprint(old) === generations[source];
  }
  const expected = beforeCanonicalDocument.get(oldHelper);
  return Boolean(expected && old.info.runtime_version === '0.7.7' && fingerprint(old) === expected);
}

function legacyReadRegistration(originalRoot, runtimeRoot) {
  const old = verifiedReadRuntime(originalRoot);
  const current = verifiedReadRuntime(runtimeRoot);
  const helper = 'scripts/write-build-info.js';
  const oldHelper = hash(fs.readFileSync(path.join(originalRoot, helper)));
  const legacyV1 = oldHelper === 'eb484f161209d9739534034b7911a339f009e2f396c564a8f0d08f8dbddca9e2';
  const beforeJournalOwnership = oldHelper === '78b787bfa41f4f0e79db2156e17e03de2de14edb4d3a022001ccc23bc7ab1134';
  const beforeRedirectCheckpoint = oldHelper === '92fb9f4cf35ee99ca114713385d35899d2e399d72bc88d8efa2e1bbb3032e368';
  if (!old.hasLock || !current.hasLock ||
      hash(fs.readFileSync(path.join(runtimeRoot, helper))) !== hash(fs.readFileSync(__filename)))
    throw Error('Expected an audited earlier snapshot and the current installed read runtime with dependency locks.');
  if (canonicalDocumentTransition(old, current, oldHelper)) {
    return {build:old.info.build_id, digest:legacyV1 ? digestEntries(old.legacy, 'klura-public-installed-read-v1') : old.digest, execution:current.digest};
  }
  if (!legacyV1 && !beforeJournalOwnership && !beforeRedirectCheckpoint)
    throw Error('The earlier installed read execution contract differs or has no audited transition.');
  const files = new Map(current.execution.map(entry => [entry.relative, entry]));
  const equivalent = old.execution.map(entry => {
    const replacement = files.get(entry.relative);
    if (!replacement) return entry;
    if (entry.relative === helper) return replacement;
    const change = discoveryJournalChanges.get(entry.relative) ?? (legacyV1 ? reviewedLegacyChanges.get(entry.relative) : undefined);
    if (change && hash(fs.readFileSync(replacement.absolute)) === change[0] &&
        change.slice(1).includes(hash(fs.readFileSync(entry.absolute)))) return replacement;
    return entry;
  });
  if (digestEntries(equivalent, 'klura-public-installed-read-v2') !== current.digest)
    throw Error('The legacy installed verifier, runtime or dependencies differ from the current read execution contract.');
  return {build:old.info.build_id, digest:legacyV1 ? digestEntries(old.legacy, 'klura-public-installed-read-v1') : old.digest, execution:current.digest};
}

function registrationText({build,digest,execution}) {
  const checksum = hash(JSON.stringify([1,build,digest,execution]));
  return JSON.stringify({version:1,build,digest,execution,checksum}) + '\n';
}

// Only these reviewed historical execution images enforced canonical document
// routes. The caller still checks the registered build, inputs and receipt.
const canonicalReadExecutions = new Set([
  '16d52eecb3ef4f722b45a00cd2a892dbfdf579cb132eafb3cb65c8e7121e745c',
  'ffbe754ab9e25d558dcda8338cf2456101c9bc0c5169dd31770841d031a5b139',
  '0183e37cfe2a9ed61ec9efc64ad3a146ee18f8bf00361b1d8db95a64b14a3121',
  '495a4c2b3dbecf26e3b2e332750e26f91b5bad947a270d56a454b145e087c8ce',
  '43672b12abbf9b06c4c534eda8c3e254dc16c79a49592ec8522a9f873a1d19f3',
  'c58ba85cdf5520f1e67a0488e682402f2b6b2db201b207423ff31e5e39c92519',
]);
function registeredLegacyReadRuntimes(receiptDir, execution, canonicalOnly = false) {
  if (!DIGEST_PATTERN.test(execution)) throw Error('Invalid read execution digest.');
  const dir = path.join(receiptDir,'.compatible-runtimes',execution);
  let entries;
  try { entries = fs.readdirSync(dir); }
  catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  return entries.filter(file => /^[a-f0-9]{64}\.json$/.test(file)).sort().map(file => {
    const text = fs.readFileSync(path.join(dir,file),'utf8');
    const record = JSON.parse(text);
    if (record.build !== file.slice(0,-5) || record.execution !== execution ||
        typeof record.digest !== 'string' || !DIGEST_PATTERN.test(record.digest) || registrationText(record) !== text)
      throw Error('The local legacy read-runtime registration is inconsistent.');
    return {build:record.build,digest:record.digest};
  }).filter(record => !canonicalOnly || canonicalReadExecutions.has(record.digest));
}

// Register once for an existing function's local evidence directory. Its
// original receipts and timestamps stay untouched. The scoped metadata follows
// the receipts through the ordinary isolated export and verification mounts.
function registerLegacyReadRuntime(originalRoot, receiptDir, runtimeRoot = path.resolve(__dirname,'..')) {
  const record = legacyReadRegistration(originalRoot,runtimeRoot);
  if (!fs.statSync(receiptDir).isDirectory()) throw Error('Expected an existing function evidence directory.');
  const dir = path.join(receiptDir,'.compatible-runtimes',record.execution);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const dest = path.join(dir,record.build+'.json');
  const tmp = path.join(dir,'.'+crypto.randomUUID());
  const text = registrationText(record);
  try {
    fs.writeFileSync(tmp,text,{flag:'wx',mode:0o600});
    try { fs.linkSync(tmp,dest); }
    catch (err) {
      if (err.code !== 'EEXIST' || fs.readFileSync(dest,'utf8') !== text) throw err;
    }
  } finally { fs.rmSync(tmp,{force:true}); }
  return record;
}

function validateBuildInfo(value, runtimeRoot) {
  const valid =
    value &&
    value.schema_version === BUILD_INFO_SCHEMA_VERSION &&
    typeof value.runtime_version === 'string' &&
    DIGEST_PATTERN.test(value.source_digest) &&
    DIGEST_PATTERN.test(value.artifact_digest) &&
    DIGEST_PATTERN.test(value.build_id) &&
    value.build_id === value.artifact_digest;
  if (!valid) {
    throw new RuntimeBuildIntegrityError(
      'runtime_build_invalid',
      'runtime_build_invalid: dist/build-info.json has an invalid shape. Run `npm run build`.',
    );
  }
  const packageVersion = readPackageVersion(runtimeRoot);
  if (value.runtime_version !== packageVersion) {
    throw new RuntimeBuildIntegrityError(
      'runtime_build_invalid',
      `runtime_build_invalid: build metadata is for runtime ${value.runtime_version}, but package.json is ${packageVersion}. Run \`npm run build\`.`,
      { current_build_id: value.build_id },
    );
  }
  return value;
}

function readRuntimeBuildInfo(runtimeRoot = path.resolve(__dirname, '..')) {
  const buildInfoPath = path.join(runtimeRoot, BUILD_INFO_RELATIVE_PATH);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
  } catch (error) {
    throw new RuntimeBuildIntegrityError(
      'runtime_build_invalid',
      'runtime_build_invalid: dist/build-info.json is missing or unreadable. Run `npm run build` before starting klura.',
      { cause: error },
    );
  }
  return validateBuildInfo(parsed, runtimeRoot);
}

function buildInfoFor(runtimeRoot, artifactDirectory) {
  const sourceDigest = computeSourceDigest(runtimeRoot);
  if (sourceDigest === null) {
    throw new RuntimeBuildIntegrityError(
      'runtime_build_invalid',
      'runtime_build_invalid: runtime/src is missing, so build metadata cannot be generated.',
    );
  }
  const artifactDigest = computeArtifactDigest(runtimeRoot, artifactDirectory);
  return {
    schema_version: BUILD_INFO_SCHEMA_VERSION,
    runtime_version: readPackageVersion(runtimeRoot),
    source_digest: sourceDigest,
    artifact_digest: artifactDigest,
    build_id: artifactDigest,
  };
}

function writeRuntimeBuildInfo(
  runtimeRoot = path.resolve(__dirname, '..'),
  artifactDirectory = path.join(runtimeRoot, 'dist'),
) {
  const info = buildInfoFor(runtimeRoot, artifactDirectory);
  const destination = path.join(artifactDirectory, 'build-info.json');
  const serialized = `${JSON.stringify(info, null, 2)}\n`;
  if (fs.existsSync(destination) && fs.readFileSync(destination, 'utf8') === serialized) {
    return info;
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(temporary, serialized, { flag: 'wx' });
    fs.renameSync(temporary, destination);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      /* Atomic rename consumes the temporary file. */
    }
  }
  return info;
}

function assertSourceMatchesBuild(runtimeRoot, info) {
  const sourceDigest = computeSourceDigest(runtimeRoot);
  if (sourceDigest !== null && sourceDigest !== info.source_digest) {
    throw new RuntimeBuildIntegrityError(
      'runtime_build_stale',
      'runtime_build_stale: runtime source does not match the compiled build. Run `npm run build` and restart the MCP process.',
      {
        current_build_id: info.build_id,
        expected_source_digest: info.source_digest,
        actual_source_digest: sourceDigest,
      },
    );
  }
}

function assertArtifactsMatchBuild(runtimeRoot, info) {
  const artifactDigest = computeArtifactDigest(runtimeRoot);
  if (artifactDigest !== info.artifact_digest) {
    throw new RuntimeBuildIntegrityError(
      'runtime_build_invalid',
      'runtime_build_invalid: compiled runtime artifacts do not match dist/build-info.json. Run `npm run build` and restart the MCP process.',
      {
        current_build_id: info.build_id,
        expected_artifact_digest: info.artifact_digest,
        actual_artifact_digest: artifactDigest,
      },
    );
  }
}

function assertRuntimeBuildFresh(runtimeRoot = path.resolve(__dirname, '..')) {
  const info = readRuntimeBuildInfo(runtimeRoot);
  assertSourceMatchesBuild(runtimeRoot, info);
  assertArtifactsMatchBuild(runtimeRoot, info);
  return info;
}

function assertLoadedRuntimeBuildCurrent(
  loadedBuildInfo,
  runtimeRoot = path.resolve(__dirname, '..'),
) {
  const current = readRuntimeBuildInfo(runtimeRoot);
  if (current.build_id !== loadedBuildInfo.build_id) {
    throw new RuntimeBuildIntegrityError(
      'runtime_process_stale',
      `runtime_process_stale: this MCP process loaded build ${loadedBuildInfo.build_id.slice(0, 12)}, but the package now contains ${current.build_id.slice(0, 12)}. Restart the MCP process.`,
      {
        loaded_build_id: loadedBuildInfo.build_id,
        current_build_id: current.build_id,
      },
    );
  }
  assertSourceMatchesBuild(runtimeRoot, current);
  assertArtifactsMatchBuild(runtimeRoot, current);
  return current;
}

module.exports = {
  RuntimeBuildIntegrityError,
  assertLoadedRuntimeBuildCurrent,
  assertRuntimeBuildFresh,
  computeArtifactDigest,
  computePublicReadRuntimeDigest,
  computePublicReadEvidenceIdentity,
  registeredLegacyReadRuntimes,
  registerLegacyReadRuntime,
  computeSourceDigest,
  readRuntimeBuildInfo,
  writeRuntimeBuildInfo,
};

if (require.main === module) {
  try {
    if (process.argv[2] === '--register-read-runtime' && process.argv.length === 5) {
      const record = registerLegacyReadRuntime(path.resolve(process.argv[3]), path.resolve(process.argv[4]));
      process.stdout.write(JSON.stringify(record) + '\n');
    } else if (process.argv.length === 2) {
      const info = writeRuntimeBuildInfo();
      process.stdout.write(`${info.build_id}\n`);
    } else throw Error('Usage: write-build-info.js [--register-read-runtime SNAPSHOT FUNCTION_EVIDENCE_DIRECTORY]');
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
