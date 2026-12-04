# paseo-bm — Orchestrator (Technical Design, archived)

| Field | Value |
|---|---|
| Status | **Archived** on 2026-12-03: [ADR-053](../adr/ADR-053-one-coordinator-one-authority-rule-enforced-session-size.md) decision 1 retired the Orchestrator and its governor; the Main of each mission is the only coordinator |
| Full text | [Archived copy](../archive/design/paseo-bm-orchestrator.md), the design as built at the `v0.9.0` tag |
| Why this page exists | Code comments, tests and archived records cite "Orchestrator design §n"; each heading below keeps its number and says where that part lives now, if anywhere |

## 1. Scope
Retired with the Orchestrator. An Orchestrator still open on a machine is retitled, relabelled and archived once idle (`plugin/server/retired-orchestrator.ts`; [autonomy design](paseo-bm-autonomy.md)).

## 2. Architecture
Retired. The plugin's parts are in the [base design](paseo-bm.md).

## 3. The Orchestrator agent
Retired: no Orchestrator is created, and the Command Center no longer opens one. A code comment citing §3, §3.1–§3.3 refers to the [archived copy](../archive/design/paseo-bm-orchestrator.md#3-the-orchestrator-agent).

## 4. Rules (signals)
One rule is left, `review.over-budget` (`plugin/shared/review-cap.ts`), read by the stall watcher; the review cap is in the [delivery line design](paseo-bm-delivery-line.md). The scoring and the rest of the catalogue (§4.1–§4.3) are in the [archived copy](../archive/design/paseo-bm-orchestrator.md#4-rules-signals).

## 5. The Orchestrator's tools
Retired with its MCP endpoint (§5.1–§5.5). Its stored data under `<data folder>/orchestrator/` is read by the evaluation replay only ([evaluation design](paseo-bm-evaluation.md)).

## 6. The stall pass (REQ-073)
Replaced by the stall watcher (`plugin/server/stall-watcher.ts`, `stall-store.ts`): a Worker reminded once, its Main after 15 minutes, the owner's `request-stalled` alert 30 minutes later. See the [autonomy design](paseo-bm-autonomy.md) (alerts) and PRD [REQ-222](../product/paseo-bm-prd.md#62-missions-and-the-delivery-line).

## 6A. Autopilot and the owner's word in chat (ADR-015, REQ-082)
Retired before ADR-053; who may answer is now the one authority rule and the mission's answer switch ([autonomy design](paseo-bm-autonomy.md)).

## 6B. Coordinating running work (ADR-016)
Retired: `BM-COMMAND` is no longer sent (§6B.1), split, merge and arbitration cards are withdrawn (§6B.2), the live danger watch is gone (§6B.3), and so are the endpoint's tools (§6B.4), the fresh Orchestrator (§6B.6) and `orchestrator.state` (§6B.7). The gate categories of §6B.5 remain as words that name an effect class (`plugin/shared/gate-categories.ts`), read by the integration grant's effectful actions ([missions design](paseo-bm-missions.md)).

## 7. Delivering commands (REQ-076)
Retired; notices reach agents through the notice queue ([base design](paseo-bm.md)).

## 8. RPC
The `orchestrator.*` RPCs are removed; the current list is in the [base design](paseo-bm.md).

## 9. Opening the Orchestrator from the surface header (REQ-071, autonomy design §A.12)
Retired; the Command Center offers Open Beads Manager, Open Beads mission, Open Beads Inbox and New mission.

## 10. Security and boundaries (REQ-074, REQ-079, REQ-080)
The plugin's boundaries are in the [base design](paseo-bm.md).

## 11. The first design: what is kept, what is removed
History; see the [archived copy](../archive/design/paseo-bm-orchestrator.md#11-the-first-design-what-is-kept-what-is-removed).

## 12. Testing
History; see the [archived copy](../archive/design/paseo-bm-orchestrator.md#12-testing).

## 13. Open questions
History; see the [archived copy](../archive/design/paseo-bm-orchestrator.md#13-open-questions).

## 14. Revision History
In the [archived copy](../archive/design/paseo-bm-orchestrator.md#14-revision-history). 2026-12-03: archived under ADR-053; this page left as a pointer.
