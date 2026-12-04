// What a js_eval read-draft preview reports about the ordered document example
// it stands for. Split out of js-tools.ts.
import { retainedDocumentReview } from '../factory/public-package/discovered-page';
import { orderedReadEvidence } from '../factory/public-package/ordered-read-evidence';
import {
  retainedCaptureProblem,
  retainedDocumentForCapture,
  retainedResultProblem,
} from '../response/retained-document';
import type { PublicReadOrder } from '../working-dir/public-read-order';
import { currentPhase } from '../phases/registry';
import type { Session } from '../drivers/types/session';

export interface DocumentExample {
  url: string;
  status: 'captured' | 'unavailable';
  reason?: string;
  next_step?: string;
  save_arguments?: Record<string, string>;
  review?: ReturnType<typeof retainedDocumentReview>;
  phase?: string;
}

// Fills in what a captured ordered example leaves the agent to do next.
export function describeCapturedExample(
  session: Session,
  order: PublicReadOrder,
  draftId: string,
  perInput: boolean | undefined,
  documentExample: DocumentExample,
): void {
  const captures = session.intercepted.map((r) => ({
    ...r,
    observed_retained_document: retainedDocumentForCapture(session, r),
  }));
  const review = retainedDocumentReview(order, captures);
  const ready = review?.save_arguments;
  if (ready?.read_draft_id === draftId) {
    documentExample.review = review;
    documentExample.phase = currentPhase(session);
    documentExample.save_arguments = { ...ready, session_id: session.id };
    const phase = currentPhase(session);
    documentExample.next_step =
      'All ordered document examples are already captured. Call save_strategy with these ' +
      'save_arguments now' +
      (phase === 'drive' ? '; Klura ends the drive itself.' : '.');
  } else if (
    orderedReadEvidence({ order, captures, readDraftId: draftId, reader: 'expression' }).derived
  ) {
    documentExample.next_step =
      'All ordered examples are already captured. Call save_strategy with only ' +
      'platform, capability and session_id' +
      (currentPhase(session) === 'drive' ? '; Klura ends the drive itself.' : '.');
  } else {
    documentExample.next_step =
      'Preview the same expression for each remaining ordered example' +
      (perInput ? ' (same page, args set to that example)' : ' (on its own page)') +
      ', then call save_strategy with only platform, capability and session_id.';
  }
}

type CapturedDocument = Session['intercepted'][number];

export function unavailableDocumentReason(
  doc: CapturedDocument | undefined,
  initialDocument: CapturedDocument | undefined,
  result: unknown,
): string {
  const captureProblem = doc
    ? retainedCaptureProblem(doc)
    : 'no captured document was loaded at this address; open the example page with perform_action navigate first.';
  if (captureProblem !== undefined) return captureProblem;
  if (doc !== initialDocument) return 'The active document changed during the preview.';
  return retainedResultProblem(doc, result);
}
