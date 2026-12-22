// Writes index.html from the template with a snapshot of the live catalog, so
// the page lists the tools before (and without) its own request to the registry.
import { readFileSync, writeFileSync } from 'node:fs';

const REGISTRY_INDEX = 'https://registry.klura.ai/v1/index.signed.json';
const here = (name) => new URL(name, import.meta.url);

const response = await fetch(REGISTRY_INDEX);
if (!response.ok) throw new Error(`registry answered ${response.status}`);
const { payload } = await response.json();
const catalog = Object.values(payload.packages)
  .map((entry) => ({
    id: entry.package_id,
    name: entry.display_name,
    description: entry.description,
    domains: entry.domains,
    tags: entry.tags,
    capabilities: Object.entries(entry.versions[entry.stable_version].capabilities).map(
      ([id, capability]) => ({ id, description: capability.description, run: capability.run_supported }),
    ),
  }))
  .sort((a, b) => a.name.localeCompare(b.name));
if (catalog.length === 0) throw new Error('the registry lists no packages');

const template = readFileSync(here('index.template.html'), 'utf8');
if (!template.includes('__CATALOG__')) throw new Error('the template has no catalog placeholder');
// `<` is escaped so no description can close the script element it sits in.
const snapshot = JSON.stringify(catalog).replaceAll('<', '\\u003c');
writeFileSync(here('index.html'), template.replace('__CATALOG__', () => snapshot));
const capabilities = catalog.reduce((total, tool) => total + tool.capabilities.length, 0);
console.log(`index.html: ${catalog.length} tools, ${capabilities} capabilities`);
