// An ordered public read already says what is being read and how it will be
// verified. When its author calls save_strategy while still driving, the
// runtime ends the drive itself instead of answering "not available in this
// phase" and spending a round on a call the author would make verbatim.
import { pool } from '../runtime-state';
import { activePublicReadOrder } from '../working-dir/public-read-order';
import { endDrive } from './drive/end-drive-orchestrator';
import { currentPhase } from './registry';

/** Ends the drive of the ordered session so the save can run. Returns the
 *  `end_drive` answer when that call needs the author (its own audit), and
 *  undefined when the save should proceed. Throws the save's rejection, with
 *  the session still driving, when the evidence is not complete yet. */
export async function advanceOrderedSave(
  sessionId: string,
  saveArgs?: Record<string, unknown>,
): Promise<unknown> {
  const order = activePublicReadOrder();
  if (!order) return undefined;
  let session;
  try {
    session = pool.getSession(sessionId);
  } catch {
    return undefined;
  }
  if (
    currentPhase(session) !== 'drive' ||
    session.graph !== 'discover' ||
    session.platform !== order.platform ||
    session.publicReadOrderKey !== order.key ||
    (session.identity && session.identity !== 'default') ||
    !session.declaredCapabilities?.some((declared) => declared.capability === order.capability)
  )
    return undefined;
  // Evidence is collected while driving. A save that still needs a page opened
  // answers with that step and leaves the session where the step can be taken.
  if (saveArgs) {
    const { precheckOrderedSave } = await import('../tools/save-strategy');
    await precheckOrderedSave(saveArgs);
  }
  const answer = await endDrive(sessionId, { orderedSave: true });
  return currentPhase(session) === 'drive' ? answer : undefined;
}
