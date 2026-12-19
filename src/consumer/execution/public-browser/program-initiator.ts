/**
 * Attributes browser requests to the reviewed page program by their initiator
 * stacks. The program's source runs under a `//# sourceURL` label unique to
 * its scope; Chromium reports each request's initiator stack in
 * `Network.requestWillBeSent`, keyed by the network id the Fetch domain's
 * pause carries too.
 */

/** The shape of a reviewed program's source label; nothing else counts as one. */
export const PROGRAM_SOURCE_URL_PATTERN_V1 =
  /^klura-program-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.js$/;

/** How long a request that would fail the task as the program's waits for
 *  Chromium's `Network.requestWillBeSent`, which may arrive after the pause. */
export const PROGRAM_INITIATOR_WAIT_MS_V1 = 200;

/** Who issued a request, read from its initiator stack: the reviewed program
 *  (a frame runs under its source label), the page (a reported initiator
 *  without one), or unknown (Chromium reported no initiator in time). */
export type BrowserRequestInitiatorV1 = 'program' | 'page' | 'unknown';

const MAX_TRACKED_INITIATORS_V1 = 4096;
const MAX_INITIATOR_STACK_DEPTH_V1 = 64;

/** The network id of a `Network.requestWillBeSent` event and the program
 *  source labels among its initiator stack's frames, synchronous and async. */
export function parseRequestInitiator(
  value: unknown,
): { network_id: string; labels: readonly string[] } | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as { requestId?: unknown; initiator?: unknown };
  if (typeof record.requestId !== 'string') return null;
  const initiator = record.initiator;
  if (!initiator || typeof initiator !== 'object') return null;
  const labels: string[] = [];
  let stack = (initiator as { stack?: unknown }).stack;
  for (let depth = 0; depth < MAX_INITIATOR_STACK_DEPTH_V1; depth += 1) {
    if (!stack || typeof stack !== 'object') break;
    const frames = (stack as { callFrames?: unknown }).callFrames;
    if (Array.isArray(frames)) {
      for (const frame of frames as unknown[]) {
        const url = (frame as { url?: unknown } | null)?.url;
        if (
          typeof url === 'string' &&
          PROGRAM_SOURCE_URL_PATTERN_V1.test(url) &&
          !labels.includes(url)
        ) {
          labels.push(url);
        }
      }
    }
    stack = (stack as { parent?: unknown }).parent;
  }
  return { network_id: record.requestId, labels };
}

/**
 * The source labels each request's initiator stack carries, by network id.
 * Bounded, so a busy page cannot grow it without limit; an entry is dropped
 * when its load finishes or fails.
 */
export class BrowserRequestInitiatorTrackerV1 {
  private readonly labels = new Map<string, readonly string[]>();
  private readonly waiters = new Map<string, Set<() => void>>();

  record(raw: unknown): void {
    const recorded = parseRequestInitiator(raw);
    if (recorded === null) return;
    this.labels.delete(recorded.network_id);
    if (this.labels.size >= MAX_TRACKED_INITIATORS_V1) {
      const oldest = this.labels.keys().next().value;
      if (oldest !== undefined) this.labels.delete(oldest);
    }
    this.labels.set(recorded.network_id, recorded.labels);
    const waiters = this.waiters.get(recorded.network_id);
    if (waiters === undefined) return;
    this.waiters.delete(recorded.network_id);
    for (const wake of [...waiters]) wake();
  }

  forget(networkId: string): void {
    this.labels.delete(networkId);
  }

  /** Judges the request against the current program's label, waiting briefly
   *  for an initiator Chromium has not reported yet. */
  async attribute(
    networkId: string | null,
    label: string | null,
    closed: () => boolean,
  ): Promise<BrowserRequestInitiatorV1> {
    if (networkId === null || label === null) return 'unknown';
    const known = this.read(networkId, label);
    if (known !== null || closed()) return known ?? 'unknown';
    await new Promise<void>((resolve) => {
      const waiters = this.waiters.get(networkId) ?? new Set<() => void>();
      this.waiters.set(networkId, waiters);
      const wake = (): void => {
        clearTimeout(timer);
        waiters.delete(wake);
        if (waiters.size === 0 && this.waiters.get(networkId) === waiters) {
          this.waiters.delete(networkId);
        }
        resolve();
      };
      const timer = setTimeout(wake, PROGRAM_INITIATOR_WAIT_MS_V1);
      waiters.add(wake);
    });
    return this.read(networkId, label) ?? 'unknown';
  }

  /** Releases every waiter and drops what was recorded. */
  clear(): void {
    for (const waiters of [...this.waiters.values()]) for (const wake of [...waiters]) wake();
    this.labels.clear();
  }

  private read(networkId: string, label: string): BrowserRequestInitiatorV1 | null {
    const labels = this.labels.get(networkId);
    if (labels === undefined) return null;
    return labels.includes(label) ? 'program' : 'page';
  }
}
