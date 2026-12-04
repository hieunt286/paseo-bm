import { describe, expect, it } from "vitest";
import { LEGACY_REVIEW_BUDGET_SUBJECT } from "../plugin/shared/decisions";
import { CODE_SUBJECTS, INTEGRATION_SUBJECT, REVIEW_CAP_SUBJECT, isCodeSubject } from "../plugin/shared/question-subjects";

/**
 * The one registry of question subjects that code owns (delivery line design
 * §7.4; ADR-035 decision 6; REQ-213 c). Precedents are retired (ADR-053
 * decision 3), and with them the eligibility rules (simplification plan P6).
 * Pure: no data folder.
 */

const ORDINARY = "test-db";

describe("the registry", () => {
  it("names review-cap and integration (asked by paseo-bm) and the retired review-budget, none answered by a precedent", () => {
    expect(CODE_SUBJECTS).toEqual({
      "review-cap": { precedent: false, askedBy: "plugin" },
      "review-budget": { precedent: false, askedBy: "retired" },
      integration: { precedent: false, askedBy: "plugin", when: "once per mission and repository" },
      "local-merge": { precedent: false, askedBy: "plugin", when: "once per mission and repository" },
    });
    // Delivery line design §4.3: the owner's integration card is never a precedent's.
    expect(isCodeSubject(INTEGRATION_SUBJECT)).toBe(true);
    expect(isCodeSubject(REVIEW_CAP_SUBJECT)).toBe(true);
    expect(isCodeSubject(LEGACY_REVIEW_BUDGET_SUBJECT)).toBe(true);
    expect(isCodeSubject(ORDINARY)).toBe(false);
    expect(isCodeSubject("constructor")).toBe(false);
    expect(isCodeSubject(null)).toBe(false);
  });
});
