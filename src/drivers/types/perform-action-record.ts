/**
 * Single entry in `Session.performActionHistory`. The action, selector, and
 * optional value captured as-passed by the agent — these translate 1:1 into
 * recorded-path steps during end_drive auto-synthesis.
 */
export interface PerformActionRecord {
  /** Native submit of a text form with no submitter name/value pair. */
  textFormSubmit?: true;
  at: number;
  action: string;
  selector?: string;
  value?: string;
  key?: string;
  url?: string;
  /**
   * The `locators` object the perform_action resolved against — a11y role /
   * name + css selector + alternatives. Preserving this instead of just the raw
   * selector makes the synthesized recorded-path robust to locale and minor DOM
   * shifts at warm time.
   */
  locators?: Record<string, unknown>;
  /**
   * Structural skeleton of the page at the moment this action fired. Stamped
   * only on mutating actions (click / type / fill_editor / select); absent on
   * navigate / key_press / wait. At end_drive time, synthesize-on-close
   * copies this onto the generated recorded-path step as `_fingerprint`, and
   * the warm-execute step loop compares it against a live re-capture to
   * detect that the page drifted between discovery and warm run. Runtime-
   * internal; never authored by the LLM.
   *
   * Concrete shape is `PageFingerprint` from
   * `strategies/page-fingerprint.ts`; typed as `unknown` here to avoid a
   * cross-module import in the driver-interface file.
   */
  page_fingerprint?: unknown;
}
