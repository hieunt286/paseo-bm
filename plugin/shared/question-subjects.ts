/**
 * The one registry of question subjects that code owns (delivery line design
 * §7.4; ADR-035 decision 6; REQ-213 c): the subjects paseo-bm asks itself
 * (`plugin`) or that no longer open (`retired`). The materialiser reads it
 * (`isCodeSubject`).
 *
 * Owner precedents are retired with the autonomy policy (ADR-053 decision 3),
 * and with them the eligibility rules of this module (simplification plan P6):
 * `precedent: false` stays on each entry as stored, and no precedent answers
 * any question.
 *
 * This module is `shared/`: no Node and no React Native imports.
 */

/** The subject of the one owner decision a request gets past its review cap (delivery line design §5.4). */
export const REVIEW_CAP_SUBJECT = "review-cap";
/** The subject of the owner's one integration card per mission and repo (delivery line design §4.3). */
export const INTEGRATION_SUBJECT = "integration";
/** The subject of the owner's one local-merge card per mission and repo (ADR-045 decision 4). */
export const LOCAL_MERGE_SUBJECT = "local-merge";

/**
 * The subjects code owns. `askedBy: "plugin"`: paseo-bm opens the question
 * itself; `"retired"`: a legacy subject that may still be stored but no
 * longer opens. `precedent: false`: no precedent answers it.
 */
export const CODE_SUBJECTS = {
  "review-cap": { precedent: false, askedBy: "plugin" },
  "review-budget": { precedent: false, askedBy: "retired" },
  integration: { precedent: false, askedBy: "plugin", when: "once per mission and repository" },
  "local-merge": { precedent: false, askedBy: "plugin", when: "once per mission and repository" },
} as const;

export type CodeSubject = keyof typeof CODE_SUBJECTS;

/** True for a subject in `CODE_SUBJECTS`. */
export function isCodeSubject(subject: string | null | undefined): subject is CodeSubject {
  return typeof subject === "string" && Object.prototype.hasOwnProperty.call(CODE_SUBJECTS, subject);
}
