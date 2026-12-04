import fs from 'fs';
import path from 'path';
// pool / tokenCache / listenerManager lifecycle + provider wiring lives in
// ./runtime-state. Importing it here is enough to run the init at module-load
// time.
import './runtime-state';

// Absolute path to SKILL.md inside the installed klura package. At runtime
// __dirname is <pkg>/dist, so SKILL.md sits one level up. Consumers (mcp,
// benchmark, ClawHub skill) should resolve via `require('@klura/runtime').SKILL_MD_PATH`
// rather than guessing relative paths.
export const SKILL_MD_PATH = path.join(__dirname, '..', 'SKILL.md');
/** Compatibility path for clients that open the generated resource index as a file. */
export const REFERENCE_MD_PATH = path.join(__dirname, 'reference-index.md');

/** Read SKILL.md from the installed @klura/runtime package. */
export function getSkillMd(): string {
  return fs.readFileSync(SKILL_MD_PATH, 'utf-8');
}

/** Return the generated index of help topics for this installation. */
export function getReferenceMd(): string {
  return fs.readFileSync(REFERENCE_MD_PATH, 'utf-8');
}

// ---- Agent guardrail ----

// `markExternalMcpHost` is called by `mcp/index.js` when an external MCP host
// connects; `isDrivenByExternalMcpHost` is read by the CLI agent shim
// (`runtime/agent/`) to refuse to run a second LLM underneath that host. See
// runtime-state/mcp-host.ts.
export { markExternalMcpHost, isDrivenByExternalMcpHost } from './runtime-state/mcp-host';

// ---- Re-exports from non-tool modules ----

export { readObservedCapabilities, readUrlGraph, readFormsSeen } from './working-dir/logbook';

export { assertNoPendingInterruption } from './tools/helpers';
export { assertNoPendingCheckpoint, ackCheckpoint } from './checkpoints/api';

export {
  resolveReferenceResource,
  listReferenceSections,
  parseReferenceSections,
  slugifyHeading,
  generateReferenceToc,
  findReferenceSection,
} from './response/reference-sections';
export type { ReferenceSection } from './response/reference-sections';

export type { InterruptionEnvelope } from './tools/helpers';
export type { CheckpointEnvelope } from './checkpoints';
export {
  registerCheckpointHandler,
  unregisterCheckpointHandler,
  listCheckpointHandlers,
  CHECKPOINT_KINDS,
  composeAckHint,
} from './checkpoints';
export type {
  CheckpointKind,
  CheckpointEvent,
  CheckpointResolution,
  CheckpointHandler,
} from './checkpoints';

export {
  registerSaveConfirmationDecider,
  unregisterSaveConfirmationDecider,
  getRegisteredSaveConfirmationDecider,
} from './audit/lift/save-confirmation-decider';
export type {
  SaveConfirmationDecider,
  SaveConfirmationDecision,
} from './audit/lift/save-confirmation-decider';

// Interruption registry — public surface for scenarios, enterprise plugins,
// and the `list_interruption_resolvers` / `resolve_interruption` MCP tools.
export {
  registerInterruptionHandler,
  unregisterInterruptionHandler,
  listInterruptionHandlers,
  invokeInterruptionHandler,
} from './interruptions';
export type {
  InterruptionEvent,
  InterruptionResolution,
  InterruptionHandler,
} from './interruptions';

export {
  classifyUrlParams,
  computeReverseEngineerHandoff,
} from './phases/drive/drive-to-triage-handoff';
export { endDrive } from './phases/drive/end-drive-orchestrator';
export { advanceOrderedSave } from './phases/ordered-save-advance';

// Session-scope — the single owner of per-session teardown. Subsystems (and
// plugin / scenario authors) holding session-keyed state register a named
// disposer at the write site; `pool.endDrive` disposes the scope on every
// path where the session id dies. See runtime/src/pool/session-scope.ts.
export {
  onSessionDispose,
  removeSessionDisposeHook,
  adoptChildSession,
  releaseChildSession,
  parentSessionOf,
  childSessionsOf,
  hasSessionScope,
  disposeSessionScope,
} from './pool/session-scope';
export type { SessionDisposeHook, SessionDisposeFailure } from './pool/session-scope';

// ---- Vocabulary (drift-prevention const maps) ----

export {
  TOOL_NAMES,
  AUDIT_KINDS,
  WARNING_KINDS,
  DECISION_VALUES,
  REF_LINKS,
  refUrl,
} from './vocab';
export type { ToolName, AuditKind, WarningKind, DecisionValue, RefLink } from './vocab';

// ---- Tool registry (single source of truth for MCP descriptions) ----

export type { ToolDef, JsonSchema } from './tools/types';
export { TOOL_REGISTRY } from './tools/registry';

// ---- Tool-surface re-exports ----

export { startSession, GRAPH_MODES } from './tools/start-session';
export type { StartSessionResult } from './tools/start-session';

export {
  performAction,
  getA11yTree,
  getActionHistory,
  getNetworkLog,
} from './tools/perform-action';
export type { ActionResult } from './tools/perform-action';

export { saveStrategy, updateStrategy } from './tools/save-strategy';

export { submitTriagePlan } from './tools/submit-triage-plan';
export type { SubmitTriagePlanArgs, SubmitTriagePlanResult } from './tools/submit-triage-plan';
export type { TriagePlan, DefenseSurface } from './working-dir/schema';

// Session-phase machine — exported for plugin / scenario authors who want
// to read the current phase or dispatch transitions from outside the
// runtime's tool tree.
export { dispatch as dispatchPhaseEvent } from './phases/state-machine';
export {
  currentPhase,
  currentSpec,
  checkAdmissibility as checkPhaseAdmissibility,
  UNIVERSAL_TOOLS,
} from './phases/registry';
export {
  assertToolAdmissible,
  assertToolAdmissibleBySessionId,
  tickPhaseCounter,
} from './phases/middleware';
export type {
  SessionPhase,
  PhaseSpec,
  PhaseEvent,
  PhaseEventKind,
  ToolPhaseCategory,
  ToolPhasePolicy,
} from './phases/types';
export {
  ToolNotAdmissibleError,
  SessionPhaseTransitionError,
  SESSION_PHASES,
  TOOL_PHASE_CATEGORIES,
} from './phases/types';
export {
  CATEGORY_PHASES,
  phaseAllowedTools,
  phaseExhaustedTools,
  toolPhasePolicies,
} from './phases/tool-catalog';

// Public, runtime-state-bound entry point for the saved-strategy executor.
// The lower-level `execute` in `runtime/src/execution/index.ts` takes pool +
// tokenCache as positional args; this wrapper binds them from runtime
// state so callers (daemon CLI bridge, programmatic Node consumers) get
// the four-arg shape they expect.
import { execute as executeCore } from './execution';
import type { ExecuteResult } from './execution/types';
import { collectExecutionDiagnosticEvidence } from './execution/diagnostic-evidence';
import { pool as runtimePool, tokenCache as runtimeTokenCache } from './runtime-state';
import { loadStrategies } from './strategies/skills';
import type { StrategyTier } from './vocab';

export async function execute(
  platform: string,
  capability: string,
  args: Record<string, unknown> = {},
  opts: {
    identity?: string;
    /** Run only the strategy saved at this tier, skipping the cascade. A
     *  capability can hold several tiers that answer in different shapes; a
     *  caller comparing or packaging one of them needs that one's answer,
     *  not whichever the cascade reaches first. */
    tier?: StrategyTier;
    _suppressStrategyState?: boolean;
    _collectDiagnosticEvidence?: boolean;
  } = {},
): Promise<ExecuteResult> {
  const tier = opts.tier;
  const only =
    tier === undefined
      ? undefined
      : loadStrategies(platform, capability).filter((strategy) => strategy.strategy === tier);
  if (only !== undefined && only.length === 0) {
    throw new Error(`no active ${tier} strategy is saved for ${platform}/${capability}`);
  }
  const invoke = (): Promise<ExecuteResult> =>
    executeCore(platform, capability, args, runtimePool, runtimeTokenCache, {
      identity: opts.identity,
      _suppressStrategyState: opts._suppressStrategyState,
      ...(only === undefined ? {} : { _strategyOverride: only }),
    });
  if (!opts._collectDiagnosticEvidence) return invoke();
  const { result, evidence } = await collectExecutionDiagnosticEvidence(invoke);
  return { ...result, diagnosticEvidence: evidence };
}

export { resumeExecution } from './tools/execute';

export { getStrategyHealth } from './tools/health';
export type {
  GetStrategyHealthArgs,
  GetStrategyHealthResult,
  StrategyHealthEntry,
} from './tools/health';

export { listInterruptionResolvers, resolveInterruption } from './tools/interruption-tools';
export type { ResolveInterruptionArgs } from './tools/interruption-tools';

export { declareCapability } from './tools/declare-capability';
export type { DeclareCapabilityArgs } from './tools/declare-capability';

export { abortSession } from './tools/abort_session';
export type { AbortSessionArgs, AbortSessionResult } from './tools/abort_session';

export {
  addResumePointer,
  addDiscoveryNote,
  recordObservedCapability,
  saveVerifiedExpression,
  getDiscoveryArtifactField,
} from './tools/discovery-artifact-tools';
export type {
  AddResumePointerArgs,
  AddDiscoveryNoteArgs,
  RecordObservedCapabilityArgs,
  SaveVerifiedExpressionArgs,
  GetDiscoveryArtifactFieldArgs,
} from './tools/discovery-artifact-tools';

export { getUnusedSignerDiscoveryTools, getSessionObligation } from './tools/session-envelopes';

export { startRemote, stopRemote, waitForRemote, setStartRemoteHandler } from './tools/remote';
export type { StartRemoteHandler } from './tools/remote';

export { status, startListener, stopListener, getEvents, listListeners } from './tools/listeners';

export {
  listPlatformSkills,
  getSavedSkillsSummaryMd,
  getStrategy,
  getPlatformLogbook,
  liftRate,
  liftRateFormatted,
  clearAll,
  clearSkills,
} from './tools/skills-query';
export type { GetStrategyArgs } from './tools/skills-query';

export {
  getConfig,
  describeConfigTool,
  configureSetting,
  restartRuntime,
} from './tools/config-tools';

// ---- Existing tools/ re-exports (modules that already lived under tools/) ----

export { tryGenerator, tryGeneratorInPage, buildNextSaveHint } from './tools/generators';
export type {
  TryGeneratorArgs,
  TryGeneratorResult,
  TryGeneratorInPageArgs,
} from './tools/generators';

export {
  explainWsFrameStructure,
  inspectWsFrame,
  findInWsFrame,
  pinWsFrame,
} from './tools/ws-frames';
export type {
  ExplainWsFrameStructureArgs,
  InspectWsFrameArgs,
  FindInWsFrameArgs,
  PinWsFrameArgs,
  PinWsFrameResult,
} from './tools/ws-frames';

export { triggerReferenceSend } from './tools/trigger-reference-send';
export type {
  TriggerReferenceSendArgs,
  TriggerReferenceSendResult,
} from './tools/trigger-reference-send';

export {
  getJsSource,
  getSendEncoder,
  searchJsSourceTool,
  readJsFunctionTool,
  listLoadedScriptsTool,
  jsEval,
  installPageInitScript,
  removePageInitScript,
} from './tools/js-tools';
export type {
  GetJsSourceArgs,
  GetSendEncoderArgs,
  SearchJsSourceArgs,
  ReadJsFunctionArgs,
  ListLoadedScriptsArgs,
  JsEvalArgs,
  InstallPageInitScriptArgs,
  RemovePageInitScriptArgs,
} from './tools/js-tools';

export {
  evaluateInIframe,
  evaluateInIframeChain,
  evaluateInWorker,
} from './tools/context-bound-eval';
export type {
  EvaluateInIframeArgs,
  EvaluateInIframeChainArgs,
  EvaluateInWorkerArgs,
} from './tools/context-bound-eval';

export {
  setBreakpointTool,
  removeBreakpointTool,
  listBreakpointsTool,
  waitForPauseTool,
  getFrameScopeTool,
  evaluateOnFrameTool,
  stepTool,
  resumeTool,
} from './tools/debugger';

export { getScreenshot, getAttribute, findInPage } from './tools/page-helpers';

export * from './public-api';
