import { describe, expect, it, vi } from "vitest";
import {
  applyRoleToolPolicies,
  canonicalJson,
  createRoleEntries,
  removeAllBmEntries,
  roleConfigRevision,
  writeRoleConfig,
  type ConfigPaseo,
  type RoleConfigWrite,
} from "../plugin/server/config-writer";
import {
  ROLE_NAMES,
  ROLE_PROFILE_NOTES,
  paseoToolsPolicyOfAlias,
  roleAliasEntry,
  roleId,
  rolePaseoToolsPolicy,
  roleProfileEntry,
} from "../plugin/server/setup-roles";
import { fallbackAliasEntry } from "../plugin/server/fallback-settings";
import { DashboardError } from "../plugin/shared/contracts";
import { fakePaseo } from "./helpers/fake-paseo";

/**
 * Delta 20260921 §4.3.4, ADR-008 D3: the plugin's only write path to Paseo's
 * config. The shared fake (test/helpers/fake-paseo.ts `applyConfigPatch`)
 * behaves like Paseo's `config.patch` (proposal S10): `providers` merged per
 * alias — and, as Paseo 0.9.2's `applyMutableProviderConfigToOverrides` does,
 * `paseoTools` merged one level further — `removeProviders` deletes,
 * `agentProfiles` replaced whole.
 */

type Profile = Record<string, unknown>;

/** The shared fake Paseo holding this configuration. */
function daemonWith(initial: { providers: Record<string, Record<string, unknown>>; agentProfiles: Profile[] }) {
  const fake = fakePaseo<ConfigPaseo>({ config: initial });
  return {
    paseo: fake.paseo,
    patches: fake.patches,
    state: () => fake.config<typeof initial>(),
    set: (next: typeof initial) => fake.setConfig(next),
    /** Runs `change` once, between the write's first read and its patch (a concurrent writer). */
    concurrently: (change: () => void) => {
      const apply = fake.api.config.patch.getMockImplementation()!;
      fake.api.config.patch.mockImplementationOnce(async (patch) => {
        change();
        return apply(patch);
      });
    },
    getCalls: () => fake.api.config.get.mock.calls.length,
  };
}

const ROOM = { id: "room-lead", name: "Lead", provider: "room-lead", model: "gpt-5", notes: "paseo-room" };
const initial = () => ({
  providers: {
    "bm-worker": { extends: "claude", label: "Worker", paseoTools: { enabled: true, disabledTools: ["x"] } },
    "bm-reviewer": { extends: "codex", label: "Reviewer" },
    "room-lead": { extends: "codex" },
  },
  agentProfiles: [
    ROOM,
    { id: "bm-worker", name: "Worker", provider: "bm-worker", model: "claude-opus-5", thinkingOptionId: "high", icon: "bot" },
    { id: "bm-reviewer", name: "Reviewer", provider: "bm-reviewer", model: "gpt-5.6-sol" },
  ],
});

describe("roleConfigRevision", () => {
  it("is stable under key order and ignores non-bm providers, but covers the whole profile array", () => {
    const a = initial();
    const b = { providers: { "room-lead": { extends: "claude" }, "bm-reviewer": { label: "Reviewer", extends: "codex" }, "bm-worker": a.providers["bm-worker"] }, agentProfiles: a.agentProfiles };
    expect(roleConfigRevision(b)).toBe(roleConfigRevision(a));
    const roomChanged = { ...a, agentProfiles: [{ ...ROOM, model: "gpt-6" }, ...a.agentProfiles.slice(1)] };
    expect(roleConfigRevision(roomChanged)).not.toBe(roleConfigRevision(a));
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });
});

describe("writeRoleConfig", () => {
  it("writes one patch that changes only the named bm-* entries; every other profile stays byte-identical", async () => {
    const daemon = daemonWith(initial());
    const revision = roleConfigRevision(daemon.state());
    const result = await writeRoleConfig(daemon.paseo, {
      expectedRevision: revision,
      providers: { "bm-worker": { extends: "opencode" } },
      profiles: { "bm-worker": { model: "anthropic/claude-sonnet-4-6", thinkingOptionId: null, modeId: "bytes" } },
    });
    expect(daemon.patches).toHaveLength(1);
    const after = daemon.state();
    expect(after.providers["bm-worker"]).toEqual({ extends: "opencode", label: "Worker", paseoTools: { enabled: true, disabledTools: ["x"] } });
    expect(after.agentProfiles[1]).toEqual({ id: "bm-worker", name: "Worker", provider: "bm-worker", model: "anthropic/claude-sonnet-4-6", modeId: "bytes", icon: "bot" });
    // `null` removed the key rather than writing null.
    expect(after.agentProfiles[1]).not.toHaveProperty("thinkingOptionId");
    expect(JSON.stringify(after.agentProfiles[0])).toBe(JSON.stringify(ROOM));
    expect(JSON.stringify(after.agentProfiles[2])).toBe(JSON.stringify(initial().agentProfiles[2]));
    expect(result.revision).toBe(roleConfigRevision(after));
  });

  it("writes nothing when the revision changed since the user opened the screen", async () => {
    const daemon = daemonWith(initial());
    const stale = roleConfigRevision(daemon.state());
    daemon.set({ ...daemon.state(), agentProfiles: [{ ...ROOM, model: "gpt-6" }, ...daemon.state().agentProfiles.slice(1)] });
    await expect(writeRoleConfig(daemon.paseo, { expectedRevision: stale, profiles: { "bm-worker": { model: "x" } } })).rejects.toMatchObject({
      code: "E_ROLE_SETTINGS_CONFLICT",
    });
    expect(daemon.paseo.config.patch).not.toHaveBeenCalled();
  });

  it("sends no agentProfiles array at all when no role profile changes", async () => {
    const daemon = daemonWith(initial());
    await writeRoleConfig(daemon.paseo, {
      expectedRevision: roleConfigRevision(daemon.state()),
      providers: { "bm-worker-fallback-1": { extends: "codex", label: "Worker (fallback 1)", paseoTools: { enabled: true } } },
    });
    expect(daemon.patches[0]).not.toHaveProperty("agentProfiles");
    expect(daemon.state().providers["bm-worker-fallback-1"]).toEqual({ extends: "codex", label: "Worker (fallback 1)", paseoTools: { enabled: true } });
  });

  it("deletes a bm-* alias with removeProviders", async () => {
    const daemon = daemonWith({ ...initial(), providers: { ...initial().providers, "bm-worker-fallback-2": { extends: "pi" } } });
    await writeRoleConfig(daemon.paseo, { expectedRevision: roleConfigRevision(daemon.state()), removeProviders: ["bm-worker-fallback-2"] });
    expect(daemon.patches[0]).toEqual({ removeProviders: ["bm-worker-fallback-2"] });
    expect(daemon.state().providers).not.toHaveProperty("bm-worker-fallback-2");
  });

  it("refuses anything outside its scope, before any write", async () => {
    const daemon = daemonWith(initial());
    const revision = roleConfigRevision(daemon.state());
    const cases: Array<Omit<RoleConfigWrite, "expectedRevision">> = [
      { providers: { "room-lead": { extends: "claude" } } },
      { removeProviders: ["room-lead"] },
      { removeProviders: ["bm-worker"] },
      { providers: { "bm-manager": { extends: "claude" } } },
      { profiles: { "room-lead": { model: "x" } } },
      { profiles: { "bm-manager": { model: "x" } } },
    ];
    for (const write of cases) {
      await expect(writeRoleConfig(daemon.paseo, { expectedRevision: revision, ...write })).rejects.toMatchObject({ code: "E_ROLE_SETTINGS_INVALID" });
    }
    expect(daemon.paseo.config.patch).not.toHaveBeenCalled();
  });

  it("checks its OWN entries on the read-back (Q15 a): a write Paseo did not keep is an error", async () => {
    const daemon = daemonWith(initial());
    const revision = roleConfigRevision(daemon.state());
    daemon.paseo.config.patch = vi.fn(async () => ({}));
    await expect(
      writeRoleConfig(daemon.paseo, { expectedRevision: revision, providers: { "bm-worker": { extends: "pi" } }, profiles: { "bm-worker": { model: "qwen" } } }),
    ).rejects.toMatchObject({ code: "E_ROLE_SETTINGS_WRITE_FAILED", message: expect.stringContaining("provider bm-worker, profile bm-worker") });
  });

  it("reports a removal the read-back still shows", async () => {
    const daemon = daemonWith({ ...initial(), providers: { ...initial().providers, "bm-worker-fallback-2": { extends: "pi" } } });
    daemon.paseo.config.patch = vi.fn(async () => ({}));
    await expect(
      writeRoleConfig(daemon.paseo, { expectedRevision: roleConfigRevision(daemon.state()), removeProviders: ["bm-worker-fallback-2"] }),
    ).rejects.toMatchObject({ code: "E_ROLE_SETTINGS_WRITE_FAILED", message: expect.stringContaining("removal of provider bm-worker-fallback-2") });
  });

  it("accepts a read-back where another writer changed an unrelated profile after the write", async () => {
    const daemon = daemonWith(initial());
    const revision = roleConfigRevision(daemon.state());
    const original = daemon.paseo.config.patch;
    daemon.paseo.config.patch = vi.fn(async (patch: Record<string, unknown>) => {
      const result = await original(patch);
      daemon.state().agentProfiles[0] = { ...ROOM, model: "gpt-6" };
      return result;
    });
    const result = await writeRoleConfig(daemon.paseo, { expectedRevision: revision, profiles: { "bm-worker": { model: "claude-sonnet-5" } } });
    expect(result.revision).toBe(roleConfigRevision(daemon.state()));
  });

  it("reports the daemon's refusal as E_ROLE_SETTINGS_WRITE_FAILED", async () => {
    const daemon = daemonWith(initial());
    daemon.paseo.config.patch = vi.fn(async () => {
      throw new Error("invalid config: agentProfiles[1].model");
    });
    const failure = writeRoleConfig(daemon.paseo, { expectedRevision: roleConfigRevision(daemon.state()), profiles: { "bm-worker": { model: "x" } } });
    await expect(failure).rejects.toBeInstanceOf(DashboardError);
    await expect(failure).rejects.toMatchObject({ code: "E_ROLE_SETTINGS_WRITE_FAILED" });
  });

  it("runs two writes one after the other, so the second sees the first", async () => {
    const daemon = daemonWith(initial());
    const revision = roleConfigRevision(daemon.state());
    const first = writeRoleConfig(daemon.paseo, { expectedRevision: revision, profiles: { "bm-worker": { model: "a" } } });
    // Queued behind the first: by the time it reads, the revision has moved on.
    const second = writeRoleConfig(daemon.paseo, { expectedRevision: revision, profiles: { "bm-reviewer": { model: "b" } } });
    await expect(first).resolves.toMatchObject({ revision: expect.any(String) });
    await expect(second).rejects.toMatchObject({ code: "E_ROLE_SETTINGS_CONFLICT" });
    expect(daemon.patches).toHaveLength(1);
  });

  it("KNOWN LIMIT (owner question Q15): a change landing between its read and its patch is overwritten and cannot be reported", async () => {
    const daemon = daemonWith(initial());
    const revision = roleConfigRevision(daemon.state());
    daemon.concurrently(() => {
      const state = daemon.state();
      state.agentProfiles[0] = { ...ROOM, model: "gpt-6" };
    });
    await writeRoleConfig(daemon.paseo, { expectedRevision: revision, profiles: { "bm-worker": { model: "claude-sonnet-5" } } });
    // The whole array written back restores room-lead as it was read: the
    // read-back equals the first read, so there is nothing left to report.
    expect(daemon.state().agentProfiles[0]).toEqual(ROOM);
    expect(daemon.getCalls()).toBe(2);
  });
});

// ── createRoleEntries (0.4.0, ADR-012 decision 4) ──────────────────────────

const rolesToCreate = () =>
  Object.fromEntries(
    ROLE_NAMES.map((role) => [
      roleId(role),
      { alias: roleAliasEntry(role, "claude"), profile: roleProfileEntry(role, "claude-opus-5") },
    ]),
  );

/** A machine with no paseo-bm entries at all: a fresh install from npm. */
const bare = () => ({ providers: { "room-lead": { extends: "codex" } }, agentProfiles: [ROOM] });

describe("createRoleEntries", () => {

  it("creates all three in one patch, the Reviewer with Paseo tools off", async () => {
    const daemon = daemonWith(bare());

    const result = await createRoleEntries(daemon.paseo, rolesToCreate());

    expect(result.created).toEqual(["bm-manager", "bm-worker", "bm-reviewer"]);
    expect(daemon.patches).toHaveLength(1);
    expect(daemon.patches[0]!.providers).toEqual({
      "bm-manager": { extends: "claude", label: "Beads Manager", paseoTools: rolePaseoToolsPolicy("manager") },
      "bm-worker": { extends: "claude", label: "Beads Worker", paseoTools: rolePaseoToolsPolicy("worker") },
      "bm-reviewer": { extends: "claude", label: "Beads Reviewer", paseoTools: { enabled: false } },
    });
    expect(daemon.state().providers["bm-reviewer"]).toHaveProperty("paseoTools", { enabled: false });
  });

  it("appends the profiles at the end and leaves every other entry byte-identical", async () => {
    const daemon = daemonWith(bare());

    await createRoleEntries(daemon.paseo, rolesToCreate());

    const profiles = daemon.state().agentProfiles;
    expect(profiles[0]).toEqual(ROOM);
    expect(profiles.map((entry) => entry.id)).toEqual(["room-lead", "bm-manager", "bm-worker", "bm-reviewer"]);
    expect(profiles[1]).toEqual({
      id: "bm-manager",
      name: "Beads Manager",
      provider: "bm-manager",
      model: "claude-opus-5",
      notes: ROLE_PROFILE_NOTES.manager,
    });
  });

  it("writes no command, env, modeId or thinkingOptionId", async () => {
    const daemon = daemonWith(bare());

    await createRoleEntries(daemon.paseo, rolesToCreate());

    const written = JSON.stringify(daemon.patches[0]);
    for (const key of ["command", "env", "modeId", "thinkingOptionId"]) expect(written).not.toContain(key);
  });

  it("creates only what is missing and never touches what is there", async () => {
    const daemon = daemonWith(initial());
    const worker = structuredClone(daemon.state().providers["bm-worker"]);
    const workerProfile = structuredClone(daemon.state().agentProfiles[1]);

    const result = await createRoleEntries(daemon.paseo, rolesToCreate());

    expect(result.created).toEqual(["bm-manager"]);
    expect(Object.keys(daemon.patches[0]!.providers as object)).toEqual(["bm-manager"]);
    expect(daemon.state().providers["bm-worker"]).toEqual(worker);
    expect(daemon.state().agentProfiles[1]).toEqual(workerProfile);
  });

  it("creates the missing half of a half-created role", async () => {
    const daemon = daemonWith({
      providers: { "bm-manager": { extends: "codex", label: "Mine" } },
      agentProfiles: [{ id: "bm-worker", name: "W", provider: "bm-worker", model: "m" }],
    });

    await createRoleEntries(daemon.paseo, rolesToCreate());

    // The alias it already had is kept as it was; only the missing halves are written.
    expect(daemon.state().providers["bm-manager"]).toEqual({ extends: "codex", label: "Mine" });
    expect(daemon.state().agentProfiles.map((entry) => entry.id)).toEqual(["bm-worker", "bm-manager", "bm-reviewer"]);
    expect(Object.keys(daemon.patches[0]!.providers as object)).toEqual(["bm-worker", "bm-reviewer"]);
  });

  it("patches nothing when all three are there", async () => {
    const daemon = daemonWith({
      providers: { "bm-manager": {}, "bm-worker": {}, "bm-reviewer": {} },
      agentProfiles: ROLE_NAMES.map((role) => ({ id: roleId(role) })),
    });

    const result = await createRoleEntries(daemon.paseo, rolesToCreate());

    expect(result.created).toEqual([]);
    expect(daemon.patches).toHaveLength(0);
  });

  it("reports a refused patch as E_SETUP_ROLES_FAILED with the daemon's message", async () => {
    const daemon = daemonWith(bare());
    vi.spyOn(daemon.paseo.config, "patch").mockRejectedValueOnce(new Error("Request failed: providers is read-only"));

    await expect(createRoleEntries(daemon.paseo, rolesToCreate())).rejects.toMatchObject({
      code: "E_SETUP_ROLES_FAILED",
      message: "E_SETUP_ROLES_FAILED: Request failed: providers is read-only",
    });
  });

  it("reports a read-back that lost an entry, and does not patch again", async () => {
    const daemon = daemonWith(bare());
    // The daemon answers the patch, then shows a config without what was sent.
    vi.spyOn(daemon.paseo.config, "patch").mockImplementationOnce(async () => ({}));

    await expect(createRoleEntries(daemon.paseo, rolesToCreate())).rejects.toMatchObject({ code: "E_SETUP_ROLES_FAILED" });
    expect(daemon.patches).toHaveLength(0);
  });

  it("refuses an id that is not one of the three main roles, the retired bm-orchestrator included (ADR-053 decision 1)", async () => {
    const daemon = daemonWith(bare());

    await expect(
      createRoleEntries(daemon.paseo, { "bm-worker-fallback-1": { alias: {}, profile: {} } }),
    ).rejects.toMatchObject({ code: "E_SETUP_ROLES_FAILED" });
    await expect(
      createRoleEntries(daemon.paseo, { "bm-orchestrator": { alias: {}, profile: {} } }),
    ).rejects.toMatchObject({ code: "E_SETUP_ROLES_FAILED", message: 'E_SETUP_ROLES_FAILED: "bm-orchestrator" is not one of the three main roles' });
    expect(daemon.patches).toHaveLength(0);
  });
});

describe("the texts that send a user to Setup", () => {
  it("names Setup, not the retired installer, when a main role is missing or would be removed", async () => {
    const daemon = daemonWith(bare());
    const revision = roleConfigRevision(daemon.state());
    const write = (patch: Partial<RoleConfigWrite>) =>
      writeRoleConfig(daemon.paseo, { expectedRevision: revision, ...patch } as RoleConfigWrite);

    await expect(write({ providers: { "bm-worker": { extends: "claude" } } })).rejects.toThrow(
      'provider "bm-worker" is not registered; open Beads Manager → Settings, which creates it',
    );
    await expect(write({ profiles: { "bm-worker": { model: "m" } } })).rejects.toThrow(
      'profile "bm-worker" is not registered; open Beads Manager → Settings, which creates it',
    );
    await expect(write({ removeProviders: ["bm-worker"] })).rejects.toThrow(
      'provider "bm-worker" is a main role; only "Remove paseo-bm\'s settings" in Settings removes it',
    );
    expect(daemon.patches).toHaveLength(0);
  });
});

describe("the retired bm-orchestrator is no role profile for the writer (ADR-053 decision 1)", () => {
  const REFUSED = 'the plugin only edits the bm-manager, bm-worker and bm-reviewer profiles, not "bm-orchestrator"';

  it("never edits its profile on a machine that still has it, and writes nothing", async () => {
    const config = initial();
    const daemon = daemonWith({
      providers: { ...config.providers, "bm-orchestrator": { extends: "claude", label: "Beads Orchestrator", paseoTools: { enabled: false } } },
      agentProfiles: [...config.agentProfiles, { id: "bm-orchestrator", name: "Beads Orchestrator", provider: "bm-orchestrator", model: "claude-opus-5" }],
    });

    await expect(
      writeRoleConfig(daemon.paseo, { expectedRevision: roleConfigRevision(daemon.state()), profiles: { "bm-orchestrator": { model: "gpt-5.6-sol" } } }),
    ).rejects.toMatchObject({ code: "E_ROLE_SETTINGS_INVALID", message: `E_ROLE_SETTINGS_INVALID: ${REFUSED}` });
    expect(daemon.patches).toHaveLength(0);
  });

  it("never creates it from a settings save", async () => {
    const daemon = daemonWith(initial());

    await expect(
      writeRoleConfig(daemon.paseo, { expectedRevision: roleConfigRevision(daemon.state()), profiles: { "bm-orchestrator": { model: "m" } } }),
    ).rejects.toThrow(REFUSED);
    expect(daemon.patches).toHaveLength(0);
  });

  it("never writes its provider alias or a fallback of it, and still removes one (simplification plan P6)", async () => {
    const config = initial();
    const daemon = daemonWith({
      providers: { ...config.providers, "bm-orchestrator": { extends: "claude", label: "Beads Orchestrator" }, "bm-orchestrator-fallback-1": { extends: "codex", label: "Orchestrator (fallback 1)" } },
      agentProfiles: config.agentProfiles,
    });
    for (const id of ["bm-orchestrator", "bm-orchestrator-fallback-1", "bm-orchestrator-fallback-2"]) {
      await expect(
        writeRoleConfig(daemon.paseo, { expectedRevision: roleConfigRevision(daemon.state()), providers: { [id]: { extends: "claude" } } }),
      ).rejects.toMatchObject({ code: "E_ROLE_SETTINGS_INVALID", message: `E_ROLE_SETTINGS_INVALID: provider "${id}" belongs to the retired Orchestrator; the plugin only removes it` });
    }
    expect(daemon.patches).toHaveLength(0);
    await writeRoleConfig(daemon.paseo, { expectedRevision: roleConfigRevision(daemon.state()), removeProviders: ["bm-orchestrator-fallback-1"] });
    expect(daemon.patches).toEqual([{ removeProviders: ["bm-orchestrator-fallback-1"] }]);
  });
});

// ── The Paseo-tools policy of every role alias (autonomy design §A.10, REQ-116) ──

describe("applyRoleToolPolicies and the policy through a role's life", () => {
  /** A machine set up before the policy existed: main roles, fallbacks, one alias of the user's, one non-bm provider. */
  const beforePolicy = () => ({
    providers: {
      claude: { enabled: true },
      "bm-manager": { extends: "claude", label: "Beads Manager", paseoTools: { enabled: true } },
      "bm-worker": { extends: "codex", label: "Beads Worker", paseoTools: { enabled: true, disabledTools: ["x"] }, env: { MINE: "1" } },
      "bm-reviewer": { extends: "codex", label: "Beads Reviewer" },
      "bm-orchestrator": { extends: "claude", label: "Beads Orchestrator" },
      "bm-manager-fallback-1": { extends: "codex", label: "Manager (fallback 1)", paseoTools: { enabled: true } },
      "bm-worker-fallback-2": { extends: "opencode", label: "Worker (fallback 2)", paseoTools: { enabled: true } },
      "bm-reviewer-fallback-1": { extends: "claude", label: "Reviewer (fallback 1)", paseoTools: { enabled: true, disabledTools: ["y"] } },
      "bm-mine": { extends: "claude", note: "the user's own" },
    } as Record<string, Record<string, unknown>>,
    agentProfiles: [ROOM, ...ROLE_NAMES.map((role) => roleProfileEntry(role, "m"))],
  });
  const expected: Record<string, unknown> = {
    "bm-manager": rolePaseoToolsPolicy("manager"),
    "bm-worker": rolePaseoToolsPolicy("worker"),
    "bm-reviewer": { enabled: false },
    "bm-manager-fallback-1": rolePaseoToolsPolicy("manager"),
    "bm-worker-fallback-2": rolePaseoToolsPolicy("worker"),
    "bm-reviewer-fallback-1": { enabled: false },
  };

  it("gives every role alias and fallback alias exactly its policy, in one patch of paseoTools alone", async () => {
    const daemon = daemonWith(beforePolicy());

    const result = await applyRoleToolPolicies(daemon.paseo, paseoToolsPolicyOfAlias);

    expect(result.updated).toEqual(Object.keys(expected));
    expect(daemon.patches).toEqual([{ providers: Object.fromEntries(Object.entries(expected).map(([id, policy]) => [id, { paseoTools: policy }])) }]);
    const after = daemon.state().providers;
    for (const [id, policy] of Object.entries(expected)) {
      // `enabled: false` switches every tool off whatever list Paseo merged in beside it.
      expect(after[id]!.paseoTools, id).toMatchObject(policy as object);
      const withoutPolicy = (entry: Record<string, unknown>) => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "paseoTools"));
      expect(withoutPolicy(after[id]!), id).toEqual(withoutPolicy(beforePolicy().providers[id]!));
    }
    expect(after["bm-worker"]!.paseoTools).toEqual(rolePaseoToolsPolicy("worker"));
    expect(after["bm-worker"]!.env).toEqual({ MINE: "1" });
    expect(after["bm-mine"]).toEqual({ extends: "claude", note: "the user's own" });
    // The retired Orchestrator's alias has no policy any more (ADR-053 decision 1): left as it was.
    expect(after["bm-orchestrator"]).toEqual({ extends: "claude", label: "Beads Orchestrator" });
    expect(after["claude"]).toEqual({ enabled: true });
    expect(daemon.state().agentProfiles).toEqual(beforePolicy().agentProfiles);
  });

  it("sends nothing when every alias already holds its policy", async () => {
    const daemon = daemonWith(beforePolicy());
    await applyRoleToolPolicies(daemon.paseo, paseoToolsPolicyOfAlias);

    const again = await applyRoleToolPolicies(daemon.paseo, paseoToolsPolicyOfAlias);

    expect(again.updated).toEqual([]);
    expect(daemon.patches).toHaveLength(1);
  });

  it("reports a policy Paseo did not keep, and does not patch again", async () => {
    const daemon = daemonWith(beforePolicy());
    (daemon.paseo.config.patch as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => ({}));

    await expect(applyRoleToolPolicies(daemon.paseo, paseoToolsPolicyOfAlias)).rejects.toMatchObject({ code: "E_SETUP_ROLES_FAILED" });
    expect(daemon.patches).toHaveLength(0);
  });

  it("keeps the policy when the role settings are saved (a new base provider, a new model)", async () => {
    const daemon = daemonWith(beforePolicy());
    await applyRoleToolPolicies(daemon.paseo, paseoToolsPolicyOfAlias);

    await writeRoleConfig(daemon.paseo, {
      expectedRevision: roleConfigRevision(daemon.state()),
      providers: { "bm-reviewer": { extends: "claude" }, "bm-worker": { extends: "claude" } },
      profiles: { "bm-reviewer": { model: "opus" } },
    });

    expect(daemon.state().providers["bm-reviewer"]).toEqual({ extends: "claude", label: "Beads Reviewer", paseoTools: { enabled: false } });
    expect(daemon.state().providers["bm-worker"]).toEqual({
      extends: "claude",
      label: "Beads Worker",
      paseoTools: rolePaseoToolsPolicy("worker"),
      env: { MINE: "1" },
    });
  });

  it("a fallback alias saved from the screen carries its role's policy", () => {
    expect(fallbackAliasEntry("worker", 1, "codex")).toEqual({ extends: "codex", label: "Worker (fallback 1)", paseoTools: rolePaseoToolsPolicy("worker") });
    expect(fallbackAliasEntry("manager", 2, "claude")).toEqual({ extends: "claude", label: "Manager (fallback 2)", paseoTools: rolePaseoToolsPolicy("manager") });
    expect(fallbackAliasEntry("reviewer", 3, "codex")).toEqual({ extends: "codex", label: "Reviewer (fallback 3)", paseoTools: { enabled: false } });
  });

  it("the cleanup removes the policies with the aliases, and nothing else", async () => {
    const daemon = daemonWith(beforePolicy());
    await applyRoleToolPolicies(daemon.paseo, paseoToolsPolicyOfAlias);

    const removed = await removeAllBmEntries(daemon.paseo, null);

    expect(removed.removedProviders.sort()).toEqual([...Object.keys(expected), "bm-mine", "bm-orchestrator"].sort());
    expect(daemon.state().providers).toEqual({ claude: { enabled: true } });
    expect(JSON.stringify(daemon.state())).not.toContain("paseoTools");
    expect(daemon.state().agentProfiles).toEqual([ROOM]);
  });
});
