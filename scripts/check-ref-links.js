#!/usr/bin/env node
// Check links against the help topics available in this runtime build.
const fs = require('fs');
const path = require('path');

const RUNTIME_ROOT = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(RUNTIME_ROOT, '..');
const { listReferenceSections } = require('../dist/response/reference-sections.js');
const { REF_LINKS } = require('../dist/vocab/index.js');

// Files to scan for klura://reference#X usages.
const SCAN_DIRS = [
  path.join(RUNTIME_ROOT, 'src'),
  path.join(RUNTIME_ROOT, 'docs'),
  path.join(WORKSPACE_ROOT, 'mcp'),
];
const SCAN_FILES = [
  path.join(RUNTIME_ROOT, 'SKILL.md'),
  path.join(RUNTIME_ROOT, 'README.md'),
  path.join(RUNTIME_ROOT, 'ARCHITECTURE.md'),
];

function* walkFiles(dir, filter) {
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let stat;
    try {
      stat = fs.statSync(cur);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      if (cur.includes('node_modules') || cur.includes('dist') || cur.endsWith('.git')) continue;
      for (const entry of fs.readdirSync(cur)) stack.push(path.join(cur, entry));
    } else if (filter(cur)) {
      yield cur;
    }
  }
}

function findUsages() {
  const usages = []; // {slug, file, line}
  const filter = (p) => /\.(ts|js|md)$/.test(p);
  const targets = [...SCAN_FILES];
  for (const dir of SCAN_DIRS) {
    for (const f of walkFiles(dir, filter)) targets.push(f);
  }
  for (const file of targets) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const re = /klura:\/\/reference#([a-z][a-z0-9-]*)/g;
      let m;
      while ((m = re.exec(lines[i])) !== null) {
        usages.push({ slug: m[1], file, line: i + 1 });
      }
    }
  }
  return usages;
}

function main() {
  const topics = new Set(listReferenceSections().map(section => section.slug));
  const usages = findUsages();
  const errors = [];
  for (const { slug, file, line } of usages) {
    if (!topics.has(slug)) errors.push(`${path.relative(WORKSPACE_ROOT, file)}:${line}: unknown help topic #${slug}`);
  }
  for (const [key, slug] of Object.entries(REF_LINKS)) {
    if (!topics.has(slug)) errors.push(`REF_LINKS.${key}: unknown help topic #${slug}`);
  }
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`check-ref-links: ${usages.length} links resolve across ${topics.size} runtime topics`);
  }
}

main();
