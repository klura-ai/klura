// Stable topic addresses point at live contracts. Only the associations
// below are authored here; no tool inputs or strategy fields are copied.
import type { JsonSchema, ToolDef } from '../public/mcp-tool';
import { REF_LINKS as R, TOOL_NAMES as T, type RefLink, type ToolName } from '../vocab';
import { renderZodSkeleton } from '../strategies/schemas/zod-helpers';
import { fetchSchema } from '../strategies/schemas/strategy';
import { paramDocSchema } from '../strategies/schemas/notes';
import { interruptEntrySchema } from '../strategies/schemas/interrupts';
import { CHECKPOINT_KINDS } from '../checkpoints/types';
import { ANCHOR_TYPES, WS_FIELDS } from '../strategies/validate/constants';

type Topic = (heading: string) => string;

// Import registries at read time: tool modules themselves import the help
// resolver when formatting errors. Listing the topics needs no tool handlers.
function tools(): ToolDef[] {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return (require('../tools/registry') as typeof import('../tools/registry')).TOOL_REGISTRY;
}

function catalog(): typeof import('../strategies/schema-catalog') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../strategies/schema-catalog') as typeof import('../strategies/schema-catalog');
}

function inputType(schema: JsonSchema): string {
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum))
    return schema.enum.map((value) => JSON.stringify(value)).join(' | ');
  const union = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(union)) return union.map(inputType).join(' | ');
  if (Array.isArray(schema.type)) return schema.type.join(' | ');
  if (schema.type === 'array' && schema.items && typeof schema.items === 'object') {
    return `array<${inputType(schema.items as JsonSchema)}>`;
  }
  return typeof schema.type === 'string' ? schema.type : 'any';
}

function formatTools(definitions: ToolDef[]): string {
  return definitions
    .map(({ name, inputSchema }) => {
      const fields = (inputSchema.properties ?? {}) as Record<string, JsonSchema>;
      const required = new Set(Array.isArray(inputSchema.required) ? inputSchema.required : []);
      const inputs = Object.entries(fields).map(
        ([field, schema]) => `${field}${required.has(field) ? '' : '?'}: ${inputType(schema)}`,
      );
      return `- \`${name}(${inputs.join(', ')})\``;
    })
    .join('\n');
}

function section(body: () => string): Topic {
  return (heading) => `## ${heading}\n\n${body()}`;
}

function toolTopic(...names: ToolName[]): Topic {
  return section(() => {
    const definitions = tools();
    return formatTools(
      names.map((name) => {
        const tool = definitions.find((def) => def.name === name);
        if (!tool) throw new Error(`Missing registered tool: ${name}`);
        return tool;
      }),
    );
  });
}

// Prerequisite kinds without a dedicated topic share capability-prereq.
// Use the same attribution as the canonical validators so a newly registered
// kind routed there also appears in help.
function schemaTopic(slug: RefLink): Topic {
  return section(() => {
    const schema = catalog().getSaveStrategySchema();
    const matching = Object.entries({ ...schema.tiers, ...schema.prereqs }).filter(
      ([, item]) => item.reference_slug === slug,
    );
    return matching
      .map(([name, item]) => `### ${name}\n\n\`\`\`\n${item.shape_skeleton}\n\`\`\``)
      .join('\n\n');
  });
}

function graphContracts(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { GRAPHS } = require('../graphs') as typeof import('../graphs');
  return Object.values(GRAPHS)
    .map((graph) => {
      const edges = graph.transitions.map(
        ({ from, on, to, when }) =>
          `- ${from} → ${typeof to === 'string' ? to : to.status} (${on}${when ? ', conditional' : ''})`,
      );
      return [`### ${graph.name} (entry: ${graph.entryPhase})`, ...edges].join('\n');
    })
    .join('\n\n');
}

// Historical topics are kept in their original order for prefix lookups.
// Topics about legacy investigation workflows resolve to read-only evidence.
export const GENERATED_TOPICS: Record<RefLink, Topic> = {
  [R.consumerTools]: section(() =>
    formatTools(tools().filter((t) => t.responseSurface === 'consumer')),
  ),
  [R.packageExport]: toolTopic(T.exportPlatformPackage),
  [R.localPackage]: toolTopic(T.installLocalPackage, T.describeInstalledPackage),
  [R.graphs]: section(graphContracts),
  [R.fetchSchema]: schemaTopic(R.fetchSchema),
  [R.capabilityPrereq]: schemaTopic(R.capabilityPrereq),
  [R.tagPrereq]: schemaTopic(R.tagPrereq),
  [R.selfVerifyingStrategies]: toolTopic(T.getStrategyHealth, T.reviewStrategyCandidate),
  [R.jsEval]: schemaTopic(R.jsEval),
  [R.interrupts]: section(() => renderZodSkeleton(interruptEntrySchema)),
  [R.pageScriptSchema]: schemaTopic(R.pageScriptSchema),
  [R.pageScriptAnchors]: section(() => `notes.anchor_type: ${ANCHOR_TYPES.join(' | ')}`),
  [R.recordedPathSchema]: schemaTopic(R.recordedPathSchema),
  [R.popups]: toolTopic(T.getA11yTree, T.getScreenshot),
  [R.identities]: toolTopic(T.startSession, T.selectPackageAccount),
  [R.capabilityCache]: section(() => `cache: ${fetchSchema.shape.cache.description}`),
  [R.listenerSchema]: toolTopic(T.startListener, T.getEvents, T.stopListener),
  [R.executeErrorsClassificationAndRecovery]: toolTopic(T.getStrategyEvents, T.getStrategyHealth),
  [R.rediscoverGate]: section(graphContracts),
  [R.stepHealingResponseFormat]: toolTopic(T.patchStep, T.resumeExecution),
  [R.capabilityParameters]: section(
    () => `notes.params entries\n\n${renderZodSkeleton(paramDocSchema)}`,
  ),
  [R.discoveryArtifact]: toolTopic(T.getDiscoveryArtifactField),
  [R.reverseEngineerPlaybook]: toolTopic(T.getPlatformLogbook),
  [R.contextBoundReplaybook]: toolTopic(T.getPlatformLogbook),
  [R.debuggerSurface]: toolTopic(T.listBreakpoints),
  [R.platformSurfaceMap]: toolTopic(T.getPlatformLogbook),
  [R.networkLogDiscoveryWorkflow]: toolTopic(T.getNetworkLog),
  [R.websocketProtocol]: section(() => WS_FIELDS.join(', ')),
  [R.rePatternChoice]: toolTopic(T.getPlatformLogbook),
  [R.tryGenerator]: toolTopic(T.getDiscoveryArtifactField),
  [R.triage]: toolTopic(T.submitTriagePlan),
  [R.triageSurfaceBinding]: toolTopic(T.submitTriagePlan),
  [R.revisitPrompt]: toolTopic(T.getStrategyHealth, T.getPlatformLogbook),
  [R.checkpoints]: section(() =>
    [CHECKPOINT_KINDS.join(', '), toolTopic(T.ackCheckpoint)('ack_checkpoint')].join('\n\n'),
  ),
  [R.interruptions]: toolTopic(T.listInterruptionResolvers, T.resolveInterruption),
  [R.reverseEngineerMode]: toolTopic(T.getPlatformLogbook),
  [R.saveStrategySchema]: () => catalog().renderSaveStrategySchemaMarkdown(),
};
