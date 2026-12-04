/**
 * The owner's two Coordination RPCs (autonomy design §G.7, ADR-021),
 * `coordination.settings` and `coordination.set`, over the store of
 * `coordination-store.ts`; moved out of the store with the RPC kit (code
 * review 2026-09-30 §3.2).
 *
 * These settings are the owner's: the RPCs are called by Settings, and no
 * agent tool sets them. They show and set the owner's three switches only
 * (ADR-053 decision 8); every other figure is a constant.
 *
 * `coordination.set` checks the change before the data folder is looked at;
 * then no usable data folder → `E_DATA_HOME_UNAVAILABLE`, and a newer or
 * unwritable store → `E_COORDINATION_WRITE_FAILED`. Every refusal writes
 * nothing.
 */
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  coordinationSetRpc,
  coordinationSettingsRpc,
  type CoordinationSetOutput,
  type CoordinationSettingsOutput,
} from "../shared/contracts";
import { DEFAULT_COORDINATION_SETTINGS, liveCoordinationChangeSchema, ownerCoordinationOf, type CoordinationSettings } from "../shared/coordination";
import { createCoordinationStore, invalidCoordinationChange } from "./coordination-store";
import { coded, readOr, requireDataHome, type RpcHomeDeps, type RpcLogDeps } from "./rpc-kit";

/** Where the data folder is found, where an unreadable store is reported (`console.warn` by default), and the clock. */
export type CoordinationRpcDeps = RpcHomeDeps & RpcLogDeps & { now?: () => Date };

/**
 * The settings in effect, for the plugin's own readers (the review cap,
 * rollover, a Main's compaction): the constants and the owner's switches
 * (ADR-053 decision 8). No usable data folder, or a store that cannot be
 * read, reads as the defaults: the unreadable store costs one log line.
 * Never throws.
 */
export function readCoordinationSettings(deps: CoordinationRpcDeps = {}): CoordinationSettings {
  return readOr(deps, "the coordination settings", DEFAULT_COORDINATION_SETTINGS, (home) => createCoordinationStore(home).read());
}

/** `coordination.settings`: reads only; the owner's switches and their defaults (ADR-053 decision 8). */
export function handleCoordinationSettings(deps: CoordinationRpcDeps = {}): CoordinationSettingsOutput {
  return { settings: ownerCoordinationOf(readCoordinationSettings(deps)), defaults: ownerCoordinationOf(DEFAULT_COORDINATION_SETTINGS) };
}

/**
 * `coordination.set`. The change is checked before the data folder is looked
 * at, so a refusal never depends on the machine; every refusal writes nothing.
 */
export function handleCoordinationSet(input: unknown, deps: CoordinationRpcDeps = {}): CoordinationSetOutput {
  // A key that became a constant (ADR-053 decision 8) or a retired one is refused here, as any unknown one: E_COORDINATION_INVALID.
  const change = liveCoordinationChangeSchema.safeParse(input);
  if (!change.success) throw invalidCoordinationChange(input);
  const home = requireDataHome(deps, "save");
  const store = createCoordinationStore(home);
  return coded("E_COORDINATION_WRITE_FAILED", "save the coordination settings", () => ({ settings: ownerCoordinationOf(store.set(input)) }));
}

export function registerCoordinationRpcs(server: PluginServerContext, deps: CoordinationRpcDeps = {}): void {
  server.handle(coordinationSettingsRpc, () => handleCoordinationSettings(deps));
  server.handle(coordinationSetRpc, (input) => handleCoordinationSet(input, deps));
}
