/**
 * The names of paseo-bm's own agent tools per role, as a bound agent gets them
 * (`toolFacesFor(role, true)` in `bm-tools.ts`), for the client's Tools &
 * skills section. The client shows names only; importing `bm-tools.ts` there
 * would bundle every schema and description. `test/plugin-tools-screen.test.ts`
 * keeps these lists equal to `toolFacesFor`.
 *
 * Pure: no imports.
 */
export const BM_TOOL_NAMES = {
  manager: ["bm_create_worker", "bm_tell_worker", "bm_answers", "bm_peers", "bm_peer_reply", "bm_mission", "bm_mission_start", "bm_mission_update", "bm_answer_worker", "bm_answer_fallback", "bm_hold_cancel", "bm_hold_release", "bm_owner_question", "bm_memory", "bm_repo", "bm_link_workers", "bm_decisions"],
  worker: ["bm_report", "bm_questions", "bm_create_reviewer", "bm_rereview", "bm_peers", "bm_ask_project", "bm_peer_reply", "bm_memory", "bm_reply"],
  reviewer: ["bm_review"],
} as const satisfies Record<"manager" | "worker" | "reviewer", readonly string[]>;
