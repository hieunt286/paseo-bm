import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ANSWER_SWITCHES, MISSION_CLASSES } from "../autonomy";
import { INTEGRATION_CI_MODES } from "../coordination";
import { agentIdSchema, tierSchema, workspaceIdSchema } from "./persisted";

/**
 * Missions and their Mains (missions design §3.3, §3.4; ADR-029):
 * `missions.create` and `mission.ensure`.
 * Import from `shared/contracts.ts`, which re-exports this module.
 */

/**
 * `missions.create` — with a `name` and a `code`, writes an open mission
 * (`createdBy: owner`) and creates its Main in the Missions home; without
 * either (the Command Center's "New mission"), creates an unassigned Main,
 * whose brief asks the owner for them (§3.3). `missionId` is null then.
 * `answers` is where the new mission's switch starts (ADR-053 decision 3);
 * absent, where new missions start (`missions.list`'s `newMissionAnswers`).
 * `effects` other than that start needs `confirmed: true`.
 * Refused input → `E_MISSION_INVALID`; the Main cannot be created →
 * `E_PROVIDER_UNAVAILABLE`.
 */
export const missionsCreateRpc = defineRpc({
  name: "missions.create",
  input: z.object({
    name: z.string().max(80).optional(),
    code: z.string().max(8).optional(),
    repos: z.array(workspaceIdSchema).max(50).optional(),
    goal: z.string().max(4_000).optional(),
    answers: z.enum(ANSWER_SWITCHES).optional(),
    confirmed: z.boolean().optional(),
  }),
  output: z.object({
    missionId: z.string().nullable(),
    agentId: agentIdSchema,
    created: z.boolean(),
    toolsNotice: z.string().nullable().optional(),
    setupNotice: z.string().nullable().optional(),
  }),
});

export type MissionsCreateInput = z.infer<typeof missionsCreateRpc.input>;
export type MissionsCreateOutput = z.infer<typeof missionsCreateRpc.output>;

/**
 * `mission.ensure` — the live Main of an open mission (`findMain`), created in
 * the Missions home when there is none. `replace: "owner"` creates a successor
 * whatever the current Main is; `"outdated"` only when it runs older
 * instructions (§3.4). The old Main is marked `bm.replacedBy`, never archived;
 * `replacedMainId` names it. An unknown or closed mission → `E_MISSION_INVALID`.
 */
export const missionEnsureRpc = defineRpc({
  name: "mission.ensure",
  input: z.object({
    missionId: z.string().min(1),
    replace: z.enum(["outdated", "owner"]).optional(),
  }),
  output: z.object({
    agentId: agentIdSchema,
    created: z.boolean(),
    replacedMainId: agentIdSchema.nullable(),
    toolsNotice: z.string().nullable().optional(),
  }),
});

export type MissionEnsureInput = z.infer<typeof missionEnsureRpc.input>;
export type MissionEnsureOutput = z.infer<typeof missionEnsureRpc.output>;

// ---------------------------------------------------------------------------
// The Missions screen (missions design §10.4): read RPCs and the owner's change.
// ---------------------------------------------------------------------------

/** What a Main is doing now, from its Paseo status (§10.2). */
export const mainStateSchema = z.enum(["idle", "working", "stopped", "none"]);
/** A mission class (`shared/autonomy.ts`). */
const missionClassNameSchema = z.enum(MISSION_CLASSES);

/** A mission's line in one repo (delivery line design §4.9, `shared/mission-state.ts` `MissionStatePlacement`). */
const missionLineFields = {
  branch: z.string(),
  target: z.string(),
  state: z.string(),
  dirty: z.boolean().nullable(),
  ahead: z.number().int().nullable(),
  behind: z.number().int().nullable(),
  lastCommitAt: z.string().nullable(),
  pushed: z.boolean().nullable(),
  mr: z.object({ url: z.string(), state: z.string().nullable(), mergeable: z.boolean().nullable() }).nullable(),
  ci: z.string().nullable(),
  readAt: z.string().nullable(),
};

/**
 * One lane of a repo (delivery line design §19.1, §19.8): its branch and
 * workspace, the active requests working in it (with their live Workers and
 * since when), and, once its work merged, since when it is free; a merge git
 * refused waits as `mergePending` (§19.2).
 */
export const missionLaneSchema = z.object({
  lane: z.number().int().min(1),
  branch: z.string(),
  workspaceId: z.string().nullable(),
  state: z.string(),
  requests: z.array(z.object({ requestId: z.string(), topic: z.string(), workerIds: z.array(z.string()), since: z.string() })),
  freeSince: z.string().nullable(),
  mergedAt: z.string().nullable(),
  mergePending: z.object({ since: z.string(), reason: z.string(), files: z.array(z.string()) }).nullable(),
});

/** Two lanes in use of one repo changing the same files (§19.3): the Main was told at `toldAt` (null when an older build told it). */
export const missionOverlapSchema = z.object({
  lanes: z.tuple([z.number().int().min(1), z.number().int().min(1)]),
  files: z.array(z.string()),
  toldAt: z.string().nullable(),
});

/**
 * One line of In flight's Waiting part (§19.8): a held request (§19.6) with
 * what it waits for and where it will start, or a tell to a busy Worker
 * (§19.5) — still waiting for its turn's end (`queued`; `held` by the wake
 * gate), or steered into it (`steered`; `replaced` when Paseo replaced the
 * turn instead). `owner`: the owner's words.
 */
export const missionWaitingSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("held"),
    id: z.string(),
    topic: z.string(),
    after: z.array(z.object({ requestId: z.string(), topic: z.string().nullable() })),
    state: z.enum(["held", "waiting-stopped"]),
    since: z.string(),
    /** The repo it will start in; null when it is not known. */
    repo: z.string().nullable(),
    /** It asked for a free or new lane (`lane: "new"`). */
    newLane: z.boolean(),
    /** Its place in an approved line (ADR-045 decision 5); absent for other held work and from an older server. */
    step: z.object({ n: z.number().int(), of: z.number().int(), title: z.string() }).optional(),
    /** Why it is `waiting-stopped`; absent otherwise and from an older server. */
    why: z.string().optional(),
  }),
  z.object({
    kind: z.literal("tell"),
    id: z.string(),
    requestId: z.string(),
    workerId: z.string(),
    owner: z.boolean(),
    text: z.string(),
    state: z.enum(["queued", "held", "steered", "replaced"]),
    since: z.string(),
  }),
]);

/**
 * Where the mission's line stands (ADR-045 decision 5): the step it is at.
 * `requestId` is the newest request of a started step's chain, null for a step
 * not started; `why` says what it waits for or why it stopped, null otherwise.
 */
export const missionLineSchema = z.object({
  n: z.number().int(),
  of: z.number().int(),
  title: z.string(),
  state: z.enum(["running", "blocked", "stopped", "done"]),
  requestId: z.string().nullable(),
  why: z.string().nullable(),
});

/** Where one of the owner's standing grants for a repo stands. */
const missionGrantStateSchema = z.object({
  state: z.enum(["allowed", "waiting", "not-now", "revoked", "none"]),
  /** When it was allowed or revoked; null otherwise. */
  at: z.string().nullable(),
  /** The card's id (`m:<missionId>:<n>`); null when none was opened. */
  decisionId: z.string().nullable(),
});

/**
 * The repo row's placement (delivery line design §4.9, artboards I and J):
 * its line, and push and merge request — allowed since the grant, waiting
 * for the owner on the open integration card, not now, revoked, or not asked
 * yet.
 */
export const missionPlacementSchema = z.object({
  ...missionLineFields,
  integration: missionGrantStateSchema,
  /** ADR-045 decision 4: the local fast-forward, read as push and merge request are. Optional: an older server sends none. */
  localMerge: missionGrantStateSchema.optional(),
  /** Delivery line design §19.8 (mockup Q, R): the repo's live lanes, lane 1 first. Optional: an older server sends none. */
  lanes: z.array(missionLaneSchema).optional(),
  /** `MAX_LANES` (§19.1): "3 of 7 lanes". */
  maxLanes: z.number().int().positive().optional(),
  /** §19.3: two lanes in use that change the same files, as the Main was told. */
  overlaps: z.array(missionOverlapSchema).optional(),
});

/** A repository of a mission, by its project name; `placement` only in `mission.get`'s summary, for a repo the mission has a worktree of (absent from an older server). */
export const missionRepoSchema = z.object({ workspaceId: workspaceIdSchema, name: z.string(), placement: missionPlacementSchema.optional() });

/** A mission as the list shows it (§10.2, artboards A and C). */
export const missionSummarySchema = z.object({
  missionId: z.string(),
  code: z.string(),
  name: z.string(),
  state: z.enum(["open", "closed"]),
  createdAt: z.string(),
  closedAt: z.string().nullable(),
  main: z.object({ agentId: agentIdSchema.nullable(), state: mainStateSchema }),
  /** The stored mission level, as 0.9.0 reads it; the page shows `answers`. */
  level: z.number().int().min(0).max(4),
  /** The stored cells delegated, in `MISSION_CLASSES` order, as 0.9.0 reads them. */
  delegated: z.array(missionClassNameSchema),
  /** ADR-053 decision 3: who answers the Workers' questions — the owner, the Main for technical ones, or the Main for technical and effect ones. */
  answers: z.enum(ANSWER_SWITCHES),
  repos: z.array(missionRepoSchema),
  liveWorkers: z.number().int().min(0),
  requests: z.number().int().min(0),
  /** Met criteria of those not dropped. */
  criteria: z.object({ met: z.number().int().min(0), total: z.number().int().min(0) }),
  /** Open decisions the owner answers for the mission: `q:` of its requests in the owner's Inbox and its `m:` cards. */
  questions: z.number().int().min(0),
  /** ADR-036 (delivery line design §17.1): the owner's `integration.ci`, only in `mission.get`'s summary; off: the repo rows show no CI. Absent (`missions.list`, an older server): CI as the placements give it. */
  ci: z.enum(INTEGRATION_CI_MODES).optional(),
});

/**
 * `missions.list` — every mission (missions design §10.4): open first, newest
 * first, then closed, newest closed first. Reads only.
 */
export const missionsListRpc = defineRpc({
  name: "missions.list",
  input: z.object({}),
  output: z.object({
    missions: z.array(missionSummarySchema),
    /** ADR-053 decision 3: where a new mission's switch starts, which the New mission form shows. Optional: an older server sends none. */
    newMissionAnswers: z.enum(ANSWER_SWITCHES).optional(),
  }),
});

/** One row of "Workers by repository" (§10.2, artboard B): a roster request. */
export const missionRowSchema = z.object({
  repo: missionRepoSchema,
  requestId: z.string(),
  /** The request's title (its first report's, else the owner's words cut to one line); null when none is known. */
  topic: z.string().nullable(),
  /** Its newest live Worker, else its newest Worker; null when none. */
  workerId: agentIdSchema.nullable(),
  phase: z.enum(["working", "finished", "stopped", "blocked"]),
  /** ADR-053 decision 8: its tier, as its newest report sized it (the request registry); null before one. Optional: an older server sends none. */
  tier: tierSchema.nullable().optional(),
  /** The ids (`Qn`) of its open questions for the owner. */
  ownerQuestions: z.array(z.string()),
  /** Its live peer links, by partner repository, with their message counts. */
  links: z.array(z.object({ repo: missionRepoSchema, messages: z.number().int().min(0) })),
});

/** The mission state (mission runtime design §2.1, `shared/mission-state.ts`) as `mission.get` carries it. */
export const missionStateSchema = z.object({
  at: z.string(),
  mission: z.object({
    missionId: z.string(),
    code: z.string(),
    name: z.string(),
    state: z.enum(["open", "closed"]),
    goal: z.string(),
    charterConfirmed: z.boolean(),
    repos: z.array(z.object({ workspaceId: z.string(), name: z.string().nullable() })),
    mainId: z.string().nullable(),
    mainHistory: z.array(z.object({ agentId: z.string(), from: z.string(), to: z.string().nullable(), reason: z.string() })),
  }),
  criteria: z.object({ met: z.number().int().min(0), total: z.number().int().min(0), open: z.array(z.object({ id: z.string(), text: z.string() })) }),
  requests: z.array(
    z.object({
      requestId: z.string(),
      workspaceId: z.string(),
      repo: z.string().nullable(),
      topic: z.string(),
      workerId: z.string().nullable(),
      state: z.enum(["working", "undelivered", "waiting-owner", "waiting-main", "waiting-other", "finished", "stopped"]),
      lastReport: z.object({ phase: z.string(), at: z.string(), line: z.string() }).nullable(),
      followUpAt: z.string().nullable(),
      waitingOn: z.string().nullable(),
      /** Delivery line design §2.7: the request this one continues, the one that continues it, and its place in its chain. Optional: an older server sends none. */
      continuationOf: z.string().nullable().optional(),
      continuedBy: z.string().nullable().optional(),
      chainPosition: z.number().int().positive().nullable().optional(),
      /** Delivery line design §4.6: a placement request's finish committed on its branch, its CI, and the commit it reported. Optional: an older server sends none. */
      committed: z.boolean().nullable().optional(),
      verified: z.enum(["verified", "ci-red", "pending", "unverified"]).nullable().optional(),
      commit: z.string().nullable().optional(),
    }),
  ),
  /** Delivery line design §4.9: one line per repo with a placement. Optional: an older server sends none. */
  placements: z
    .array(z.object({ repo: z.string(), name: z.string().nullable(), workspaceId: z.string().nullable(), ...missionLineFields, grant: z.object({ at: z.string() }).nullable() }))
    .optional(),
  questions: z.array(
    z.object({
      id: z.string(),
      requestId: z.string().nullable(),
      qn: z.string().nullable(),
      class: z.string(),
      subject: z.string().nullable(),
      decider: z.enum(["code", "main", "orchestrator", "owner"]),
      recommend: z.boolean(),
      askedAt: z.string(),
      question: z.string(),
      recommended: z.string().nullable(),
    }),
  ),
  asks: z.array(
    z.object({ id: z.string(), askedAt: z.string(), question: z.string(), options: z.array(z.string()), recommended: z.string().nullable().optional(), byMain: z.boolean().optional() }),
  ),
  links: z.array(
    z.object({
      linkId: z.string(),
      route: z.string(),
      kind: z.string(),
      direction: z.enum(["out", "in"]),
      partner: z.string(),
      state: z.string(),
      waitingSince: z.string().nullable(),
      gist: z.string(),
    }),
  ),
  owner: z.array(z.object({ at: z.string(), from: z.enum(["owner", "main"]), text: z.string() })),
  journal: z.array(z.object({ at: z.string(), kind: z.string(), by: z.string(), text: z.string() })),
  unknown: z.array(z.string()),
});

/** `mission.get` — one mission's page (§10.2, artboards B and D). Unknown → `E_MISSION_INVALID`. Reads only. */
export const missionGetRpc = defineRpc({
  name: "mission.get",
  input: z.object({ missionId: z.string().min(1) }),
  output: z.object({
    summary: missionSummarySchema,
    charter: z.object({
      goal: z.string(),
      nonGoals: z.array(z.string()),
      confirmedAt: z.string().nullable(),
      criteria: z.array(z.object({ id: z.string(), text: z.string(), status: z.enum(["open", "met", "dropped"]), at: z.string().nullable() })),
      budget: z.object({ requests: z.number().nullable(), workers: z.number().nullable(), reviewCalls: z.number().nullable(), days: z.number().nullable() }).nullable(),
    }),
    rows: z.array(missionRowSchema),
    contracts: z.array(
      z.object({ id: z.string(), title: z.string(), provider: missionRepoSchema, consumers: z.array(missionRepoSchema), version: z.number().int(), updatedAt: z.string() }),
    ),
    /** The newest journal lines, newest first (at most 50). */
    journal: z.array(z.object({ at: z.string(), kind: z.string(), by: z.string(), text: z.string() })),
    plan: z.object({ text: z.string(), updatedAt: z.string().nullable() }),
    /** What is in flight and whom it waits on (mission runtime design §2, §7); absent from an older server. */
    inFlight: missionStateSchema.optional(),
    /** The mission's Mains with when and why each changed (mission runtime design §7); absent from an older server. */
    mainHistory: z.array(z.object({ agentId: z.string(), from: z.string(), to: z.string().nullable(), reason: z.string() })).optional(),
    /** In flight's Waiting part (delivery line design §19.8): the newest `MISSION_WAITING_SHOWN`, oldest first; absent from an older server. */
    waiting: z.array(missionWaitingSchema).optional(),
    /** The mission's line, null with none (ADR-045 decision 5); absent from an older server. */
    line: missionLineSchema.nullable().optional(),
  }),
});

/**
 * `mission.change` — the owner's own change from the screen (§10.4), applied
 * at once on the `m:` card's path: name, code, repositories to add, close.
 * Refused (a taken code, an unlisted repo, closing while a Worker runs, a
 * closed or unknown mission, no change) → `E_MISSION_INVALID` with the reasons.
 */
export const missionChangeRpc = defineRpc({
  name: "mission.change",
  input: z.object({
    missionId: z.string().min(1),
    name: z.string().min(1).max(80).optional(),
    code: z.string().min(1).max(8).optional(),
    addRepos: z.array(workspaceIdSchema).min(1).max(20).optional(),
    close: z.literal(true).optional(),
  }),
  output: z.object({ summary: missionSummarySchema }),
});

/**
 * `mission.answer-switch` — the owner sets who answers the mission's Workers'
 * questions (ADR-053 decision 3): `owner`, `technical` or `effects`; `effects`
 * needs `confirmed: true`. Written only when it changes, with a journal line.
 * Refused (an unknown or closed mission, `effects` unconfirmed) →
 * `E_MISSION_INVALID` with the reasons.
 */
export const missionAnswerSwitchRpc = defineRpc({
  name: "mission.answer-switch",
  input: z.object({ missionId: z.string().min(1), answers: z.enum(ANSWER_SWITCHES), confirmed: z.boolean().optional() }),
  output: z.object({ summary: missionSummarySchema }),
});

/**
 * `mission.integration.revoke` — the owner's revoke of a mission's standing
 * integration grant for one repo (delivery line design §4.3): `revokedAt` is
 * set, the placement's live Workers get `BM-SETTINGS`, the journal a
 * `decision` line. No worktree of the repo, or no grant to revoke →
 * `E_MISSION_INVALID`. `what: "local-merge"` revokes the local fast-forward
 * instead (ADR-045 decision 4); absent is `push`.
 */
export const missionIntegrationRevokeRpc = defineRpc({
  name: "mission.integration.revoke",
  input: z.object({ missionId: z.string().min(1), repo: workspaceIdSchema, what: z.enum(["push", "local-merge"]).optional() }),
  output: z.object({ revokedAt: z.string(), notified: z.number().int().min(0) }),
});

/**
 * `mission.integration.ask` — the owner's "Ask me again" (delivery line design
 * §4.3): a fresh owner-only integration card for the mission's worktree of
 * one repo, after "Not now" or a revoke. A card already open, a grant that
 * holds, no ready worktree of the repo, or a mission not open →
 * `E_MISSION_INVALID`. `what: "local-merge"` asks about the local fast-forward
 * instead (ADR-045 decision 4); absent is `push`.
 */
export const missionIntegrationAskRpc = defineRpc({
  name: "mission.integration.ask",
  input: z.object({ missionId: z.string().min(1), repo: workspaceIdSchema, what: z.enum(["push", "local-merge"]).optional() }),
  output: z.object({ decisionId: z.string() }),
});

export type MissionIntegrationAskInput = z.infer<typeof missionIntegrationAskRpc.input>;
export type MissionIntegrationAskOutput = z.infer<typeof missionIntegrationAskRpc.output>;
export type MissionIntegrationRevokeInput = z.infer<typeof missionIntegrationRevokeRpc.input>;
export type MissionIntegrationRevokeOutput = z.infer<typeof missionIntegrationRevokeRpc.output>;

/** `memory.list` — one repository's project memory, active entries newest first (§10.2, artboard F). Reads only. */
export const memoryListRpc = defineRpc({
  name: "memory.list",
  input: z.object({ workspaceId: workspaceIdSchema }),
  output: z.object({
    workspaceId: workspaceIdSchema,
    name: z.string(),
    total: z.number().int().min(0),
    entries: z.array(
      z.object({
        id: z.string(),
        kind: z.enum(["decision", "precedent", "fact", "convention", "contract"]),
        text: z.string(),
        source: z.string(),
        by: z.object({ role: z.enum(["owner", "main", "worker", "plugin"]), agentId: z.string().nullable() }),
        at: z.string(),
      }),
    ),
  }),
});

export type MissionSummary = z.infer<typeof missionSummarySchema>;
export type MissionRow = z.infer<typeof missionRowSchema>;
export type MissionPlacement = z.infer<typeof missionPlacementSchema>;
export type MissionLane = z.infer<typeof missionLaneSchema>;
export type MissionOverlap = z.infer<typeof missionOverlapSchema>;
export type MissionWaiting = z.infer<typeof missionWaitingSchema>;
export type MissionLine = z.infer<typeof missionLineSchema>;
export type MissionsListOutput = z.infer<typeof missionsListRpc.output>;
export type MissionGetOutput = z.infer<typeof missionGetRpc.output>;
export type MissionChangeInput = z.infer<typeof missionChangeRpc.input>;
export type MissionChangeOutput = z.infer<typeof missionChangeRpc.output>;
export type MissionAnswerSwitchInput = z.infer<typeof missionAnswerSwitchRpc.input>;
export type MissionAnswerSwitchOutput = z.infer<typeof missionAnswerSwitchRpc.output>;
export type MemoryListOutput = z.infer<typeof memoryListRpc.output>;
