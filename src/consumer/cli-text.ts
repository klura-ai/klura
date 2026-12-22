// What the consumer CLI prints for a person.
//
// Every command's result is one JSON value, and that is what a script gets:
// with `--json`, or whenever stdout is not a terminal. Someone typing
// `klura search weather` into a terminal is not a script, and a single line of
// canonical JSON reads to them as a malfunction. This renders the results a
// newcomer meets first; anything it does not know is still shown whole, as
// indented JSON, so no result is ever hidden behind a summary.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonRecord = { [key: string]: Json };

function isRecord(value: Json | undefined): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: Json | undefined): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function records(value: Json | undefined): JsonRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function indented(value: Json | undefined): string {
  return JSON.stringify(value ?? null, null, 2);
}

const FAILURE_HINTS: Record<string, string> = {
  package_not_found: 'No tool has that name. `klura search` lists what the catalog has.',
  capability_not_found: 'The tool has no such capability. `klura show <package>` lists them.',
  version_not_found: 'The catalog has no such version of that tool.',
  package_not_installed: 'Install it first: `klura install <package>`.',
  registry_unavailable: 'The catalog could not be reached. Check the connection and try again.',
  runtime_incompatible: 'This tool needs a newer klura: `npm install -g @klura/runtime`.',
  invalid_input: 'The input does not match what the capability accepts. `klura show` lists it.',
};

/** A failure code, what it concerned, and what to do about it when that is known. */
export function consumerFailureText(code: string, detail = ''): string {
  const hint = FAILURE_HINTS[code];
  const headline = detail ? `Failed: ${code} — ${detail}` : `Failed: ${code}`;
  return hint ? `${headline}\n${hint}` : headline;
}

function capabilityLines(capabilities: JsonRecord[], packageId: string): string[] {
  return capabilities.map((capability) => {
    const run = capability.run_supported === true ? '  (call or run)' : '';
    return `  ${packageId}.${text(capability.capability)}${run}\n      ${text(capability.description)}`;
  });
}

function searchText(result: JsonRecord): string {
  const items = records(result.items);
  if (items.length === 0) {
    const query = text(result.query);
    return query ? `No tool matches "${query}".` : 'The catalog is empty.';
  }
  const lines = items.flatMap((item) => {
    const count = records(item.capabilities).length;
    return [
      `${text(item.package_id)}  ${text(item.display_name)}`,
      `    ${text(item.description)}`,
      `    ${count} ${count === 1 ? 'capability' : 'capabilities'}`,
      '',
    ];
  });
  lines.push('Next: klura show <package>');
  if (result.next_cursor) lines.push(`More: add --cursor ${text(result.next_cursor)}`);
  return lines.join('\n');
}

function inputLines(schema: Json | undefined): string[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(schema.properties).map(([name, property]) => {
    const type = isRecord(property) ? text(property.type) : '';
    return `  ${name}  ${type}${required.includes(name) ? ', required' : ''}`;
  });
}

function exampleInput(schema: Json | undefined): string {
  if (!isRecord(schema) || !isRecord(schema.properties)) return '{}';
  const required = Array.isArray(schema.required) ? schema.required : [];
  const sample: JsonRecord = {};
  for (const [name, property] of Object.entries(schema.properties)) {
    if (!required.includes(name)) continue;
    const type = isRecord(property) ? property.type : null;
    if (type === 'number' || type === 'integer') sample[name] = 0;
    else if (type === 'boolean') sample[name] = false;
    else sample[name] = '…';
  }
  return JSON.stringify(sample);
}

function capabilityDetailText(packageId: string, capability: JsonRecord): string {
  const summary = isRecord(capability.summary) ? capability.summary : {};
  const name = `${packageId}.${text(summary.capability)}`;
  const origins = [capability.request_origins, capability.navigation_origins]
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .map((origin) => text(origin))
    .filter(Boolean);
  const timeouts = isRecord(capability.call_timeouts) ? capability.call_timeouts : {};
  const seconds = Math.round(Number(timeouts.total_timeout_ms ?? 0) / 1000);
  const lines = [name, `  ${text(summary.description)}`, ''];
  const inputs = inputLines(capability.input_schema);
  lines.push('Input:', ...(inputs.length > 0 ? inputs : ['  none']), '');
  lines.push(`Reaches: ${origins.join(', ') || 'no site'}`);
  lines.push(
    `Limits: ${text(capability.max_target_requests_per_call)} requests per call` +
      (seconds > 0 ? `, ${seconds} s` : ''),
  );
  const authentication = isRecord(capability.authentication) ? capability.authentication : {};
  if (authentication.mode && authentication.mode !== 'none') {
    lines.push(`Sign-in: ${text(authentication.mode)} (klura login ${packageId})`);
  }
  lines.push('', `Try: klura call ${name} --input '${exampleInput(capability.input_schema)}'`);
  lines.push('Whole contract: add --json');
  return lines.join('\n');
}

function showText(result: JsonRecord): string {
  const tool = isRecord(result.package) ? result.package : {};
  const packageId = text(tool.package_id);
  if (isRecord(result.capability)) return capabilityDetailText(packageId, result.capability);
  const domains = Array.isArray(tool.domains) ? tool.domains.map((domain) => text(domain)) : [];
  return [
    `${text(tool.display_name)}  (${packageId} ${text(tool.stable_version)})`,
    `  ${text(tool.description)}`,
    `  Sites: ${domains.join(', ')}`,
    '',
    ...capabilityLines(records(tool.capabilities), packageId),
    '',
    `Next: klura install ${packageId}`,
    `      klura show ${packageId}.<capability>`,
  ].join('\n');
}

function installText(result: JsonRecord): string {
  const artifact = isRecord(result.artifact) ? result.artifact : {};
  const name = `${text(artifact.package_id)} ${text(artifact.version)}`;
  if (result.action === 'already_active') return `${name} is already installed.`;
  return `Installed ${name}.\nNext: klura show ${text(artifact.package_id)}`;
}

function installedText(result: JsonRecord): string {
  const items = records(result.items);
  if (items.length === 0) return 'Nothing is installed yet. Find a tool with `klura search`.';
  const lines = items.map((item) => `${text(item.package_id)}  ${text(item.version)}`);
  if (result.next_cursor) lines.push(`More: add --cursor ${text(result.next_cursor)}`);
  return lines.join('\n');
}

function callText(result: JsonRecord): string {
  const outcome = isRecord(result.result) ? result.result : {};
  if (outcome.kind === 'outcome') {
    const note = outcome.outcome_class === 'success' ? '' : `(${text(outcome.outcome_class)}) `;
    return `${note}${indented(outcome.data)}`;
  }
  return consumerFailureText(text(outcome.code) || text(outcome.kind), text(outcome.reason));
}

/**
 * A result as a person reads it. Total: a kind without a dedicated rendering
 * is printed as indented JSON.
 */
export function renderConsumerText(value: unknown): string {
  const result = value as Json;
  if (!isRecord(result)) return indented(result);
  switch (result.kind) {
    case 'package_search':
      return searchText(result);
    case 'package_detail':
    case 'capability_detail':
      return showText(result);
    case 'install_result':
      return installText(result);
    case 'installed_packages':
      return installedText(result);
    case 'remove_result':
      return result.action === 'removed'
        ? `Removed ${text(result.package_id)}.`
        : `${text(result.package_id)} was not installed.`;
    case 'doctor':
      return [
        `Local state: ${text(result.local_state)}`,
        `Installed tools: ${text(result.installed_packages)}`,
      ].join('\n');
    case 'call':
      return callText(result);
    case 'consumer_failure':
      return consumerFailureText(text(result.code), text(result.package_id));
    default:
      return indented(result);
  }
}
