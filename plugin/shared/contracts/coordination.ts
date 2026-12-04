import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { coordinationChangeSchema, ownerCoordinationSettingsSchema } from "../coordination";

// ---------------------------------------------------------------------------
// Settings → Coordination (autonomy design §G.7, ADR-021): the owner's
// surface for how the plugin coordinates a mission's agents
// (`shared/coordination.ts`). These two RPCs are the only way to read and set
// it: no agent tool does. Moved here from the retired Orchestrator's contracts
// (ADR-053 decision 1).
// ---------------------------------------------------------------------------

/**
 * `coordination.settings` — reads only. The owner's switches (ADR-053
 * decision 8: `line.supervised`, `cleanup.archive`, `rollover.contextTokens`),
 * each missing or out-of-bounds one at its default, and their defaults. No
 * usable data folder, or a store that cannot be read, reads as the defaults.
 * Every other figure is a constant and is not shown.
 */
export const coordinationSettingsRpc = defineRpc({
  name: "coordination.settings",
  input: z.object({}),
  output: z.object({ settings: ownerCoordinationSettingsSchema, defaults: ownerCoordinationSettingsSchema }),
});

/**
 * `coordination.set` — the owner sets one switch `{ key, value }` and gets
 * every switch back. An unknown or retired key, a key that became a constant
 * (ADR-053 decision 8), or a value out of its bounds → `E_COORDINATION_INVALID`; no usable data folder →
 * `E_DATA_HOME_UNAVAILABLE`; a store written by a newer paseo-bm, or one that
 * cannot be written → `E_COORDINATION_WRITE_FAILED`. Nothing is written on any
 * refusal. Sends nothing to any agent.
 */
export const coordinationSetRpc = defineRpc({
  name: "coordination.set",
  input: coordinationChangeSchema,
  output: z.object({ settings: ownerCoordinationSettingsSchema }),
});

export type CoordinationSettingsOutput = z.infer<typeof coordinationSettingsRpc.output>;
export type CoordinationSetOutput = z.infer<typeof coordinationSetRpc.output>;
