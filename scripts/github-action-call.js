'use strict';

// The step behind action.yml: installs the tool's package, calls one
// capability and writes the returned data to a file. It fails the step, with
// the tool's own code and reason, when the answer is anything but a success.
//
// Everything comes in through the environment, never through the command
// line, so a workflow input cannot become part of a shell command.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function fail(message) {
  process.stderr.write(`::error::${message.replace(/\r?\n/g, ' ')}\n`);
  process.exit(1);
}

function klura(args) {
  let text;
  try {
    text = execFileSync('klura', [...args, '--json'], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
  } catch (error) {
    // A failed call still answers on stdout; only a crash leaves it empty.
    text = typeof error.stdout === 'string' ? error.stdout : '';
  }
  try {
    return JSON.parse(text);
  } catch {
    return fail(`klura ${args[0]} did not answer with JSON`);
  }
}

function main() {
  const tool = process.env.KLURA_TOOL ?? '';
  const match = /^([a-z0-9][a-z0-9-]*)\.([a-z0-9_]+)$/.exec(tool);
  if (!match) fail(`tool must be package.capability, for example open-meteo.get_forecast`);
  const rawInput = process.env.KLURA_INPUT || '{}';
  try {
    JSON.parse(rawInput);
  } catch {
    fail('input is not valid JSON');
  }
  const output = process.env.KLURA_OUTPUT || 'klura-result.json';

  const installed = klura(['install', match[1]]);
  if (installed.kind === 'failure') {
    fail(`could not install ${match[1]}: ${installed.code}`);
  }

  const answer = klura(['call', tool, '--input', rawInput]);
  const result = answer.result ?? answer;
  if (result.kind !== 'outcome' || result.outcome_class !== 'success') {
    const reason = result.reason ? `: ${result.reason}` : '';
    fail(`${tool} returned ${result.code ?? result.outcome_class ?? result.kind}${reason}`);
  }

  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(result.data, null, 2)}\n`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `file=${output}\ncase=${result.case_id ?? ''}\n`);
  }
  process.stdout.write(`${tool}: ${result.case_id ?? 'ok'}, written to ${output}\n`);
}

main();
