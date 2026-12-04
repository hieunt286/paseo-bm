import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASE_INSTRUCTIONS,
  HAND_PATH_HEADING,
  MANAGER_HAND_PATH,
  REVIEWER_HAND_PATH,
  WORKER_HAND_PATH,
  RUNTIME_FACTS_HEADING,
  currentInstructions,
  fullInstructions,
  reviewCapLine,
  creationProjectOf,
  runtimeFactsOf,
  runtimeFactsText,
} from "../plugin/server/role-instructions";
import { createCoordinationStore } from "../plugin/server/coordination-store";
import { forgetModes } from "../plugin/server/role-mode";
import { currentInstructionsHash, instructionsHashOf, roleTextOf } from "../plugin/server/instructions-label";
import { ROLE_PROMPT_SEPARATOR, applyRoleInstructions, type AgentCreateRequest } from "../plugin/server/role-hook";

/**
 * delta 20260917c §4.6, owner decision Q22: Paseo refuses a Worker created
 * without a mode before any hook runs (K10), so the Manager still passes one —
 * a concrete value the plugin writes into its instructions, instead of a
 * selection rule and an `inspect_provider` call.
 *
 * Errata 2026-09-18 (owner decision Q1a of req-20260918T035101Z): Paseo refuses
 * a Reviewer that a `bypassPermissions` Worker creates without a mode too, so
 * the Worker gets the same kind of line for its Reviewer.
 */

const LINE = "Worker mode: `bypassPermissions` — pass it as `settings.modeId` when you create a Worker.";
const DEFAULT_REVIEW = { maxRereviews: 3, callsPerBatch: 3 };
const REVIEWER_LINE = "Reviewer mode: `auto` — pass it as `settings.modeId` when you create a Reviewer.";
const HAND = { manager: MANAGER_HAND_PATH, worker: WORKER_HAND_PATH, reviewer: REVIEWER_HAND_PATH } as const;
/** An unbound agent's Runtime facts (design §16.12): the heading, the fact lines, then its hand path. */
const unbound = (role: keyof typeof HAND, ...lines: string[]) => `${RUNTIME_FACTS_HEADING}\n\n${lines.length === 0 ? "" : `${lines.join("\n")}\n\n`}${HAND[role]}`;

describe("runtimeFactsText", () => {
  it("states the Worker mode for the Manager, word for word", () => {
    expect(runtimeFactsText("manager", { workerModeId: "bypassPermissions" })).toBe(unbound("manager", LINE));
  });

  it("states the Reviewer mode for the Worker, word for word", () => {
    expect(runtimeFactsText("worker", { reviewerModeId: "auto" })).toBe(unbound("worker", REVIEWER_LINE));
  });

  it("writes no mode line without a mode, or for the other roles: an unbound agent's facts are then its hand path alone", () => {
    expect(runtimeFactsText("manager", {})).toBe(unbound("manager"));
    expect(runtimeFactsText("manager", { workerModeId: "  " })).toBe(unbound("manager"));
    expect(runtimeFactsText("manager", { workerModeId: null })).toBe(unbound("manager"));
    expect(runtimeFactsText("manager", { reviewerModeId: "auto" })).toBe(unbound("manager"));
    expect(runtimeFactsText("worker", {})).toBe(unbound("worker"));
    expect(runtimeFactsText("worker", { reviewerModeId: "  " })).toBe(unbound("worker"));
    expect(runtimeFactsText("worker", { reviewerModeId: null })).toBe(unbound("worker"));
    expect(runtimeFactsText("worker", { workerModeId: "bypassPermissions" })).toBe(unbound("worker"));
    expect(runtimeFactsText("reviewer", { workerModeId: "bypassPermissions" })).toBe(unbound("reviewer"));
    expect(runtimeFactsText("reviewer", { reviewerModeId: "auto" })).toBe(unbound("reviewer"));
  });
});

describe("fullInstructions with Runtime facts", () => {
  const base = BASE_INSTRUCTIONS.manager;

  it("is the base and the hand path with no facts (unbound), and the base, byte for byte, for a bound agent", () => {
    expect(fullInstructions("manager", {})).toBe(`${base.trimEnd()}\n\n${unbound("manager")}\n`);
    expect(fullInstructions("manager")).toBe(`${base.trimEnd()}\n\n${unbound("manager")}\n`);
    expect(fullInstructions("manager", { bound: true })).toBe(base);
  });

  it("puts the facts after the role text", () => {
    expect(fullInstructions("manager", { workerModeId: "bypassPermissions" })).toBe(`${base.trimEnd()}\n\n${unbound("manager", LINE)}\n`);
  });

  it("puts the Worker's Reviewer mode after its role text, then its hand path: nothing the owner writes is appended (autonomy design §B.8)", () => {
    const text = fullInstructions("worker", { reviewerModeId: "auto" });
    expect(text).toBe(`${BASE_INSTRUCTIONS.worker.trimEnd()}\n\n${unbound("worker", REVIEWER_LINE)}\n`);
  });
});

describe("runtimeFactsOf", () => {
  const paseo = (listModes: (provider: string) => unknown) => ({ providers: { listModes: vi.fn(listModes) } });

  it("picks the Worker mode with the hook's own rule, from the bm-worker list", async () => {
    const api = paseo(async () => ({
      modes: [
        { id: "plan", colorTier: "planning" },
        { id: "default", colorTier: "safe" },
        { id: "bypassPermissions", colorTier: "dangerous" },
      ],
    }));
    expect(await runtimeFactsOf("manager", api)).toEqual({ workerModeId: "bypassPermissions" });
    expect(api.providers.listModes).toHaveBeenCalledWith("bm-worker");
  });

  it("looks nothing up for the Reviewer", async () => {
    const api = paseo(async () => ({ modes: [] }));
    expect(await runtimeFactsOf("reviewer", api)).toEqual({});
    expect(api.providers.listModes).not.toHaveBeenCalled();
  });

  const CODEX = [
    { id: "auto", colorTier: "moderate" },
    { id: "auto-review", colorTier: "moderate" },
    { id: "full-access", colorTier: "dangerous" },
  ];
  const CLAUDE = [
    { id: "plan", colorTier: "planning" },
    { id: "default", colorTier: "safe" },
    { id: "acceptEdits", colorTier: "moderate" },
    { id: "auto", colorTier: "moderate" },
    { id: "bypassPermissions", colorTier: "dangerous" },
  ];
  const withProfile = (api: object, modeId: string) => ({
    ...api,
    config: { get: async () => ({ config: { agentProfiles: [{ id: "bm-reviewer", modeId }] } }) },
  });

  it("picks the Reviewer mode for the Worker with the hook's Reviewer rule, from the bm-reviewer list", async () => {
    const codex = paseo(async () => ({ modes: CODEX }));
    expect(await runtimeFactsOf("worker", codex)).toEqual({ reviewerModeId: "auto" });
    expect(codex.providers.listModes).toHaveBeenCalledWith("bm-reviewer");
    expect(codex.providers.listModes).not.toHaveBeenCalledWith("bm-worker");
    expect(await runtimeFactsOf("worker", paseo(async () => ({ modes: CLAUDE })))).toEqual({ reviewerModeId: "auto" });
  });

  it("lets a safe mode set by hand on the bm-reviewer profile win, but never a dangerous one", async () => {
    expect(await runtimeFactsOf("worker", withProfile(paseo(async () => ({ modes: CLAUDE })), "default"))).toEqual({
      reviewerModeId: "default",
    });
    expect(await runtimeFactsOf("worker", withProfile(paseo(async () => ({ modes: CODEX })), "full-access"))).toEqual({
      reviewerModeId: "auto",
    });
  });

  it("gives the Worker the static fallback `auto`, never the profile's dangerous mode, when no bm-reviewer list was ever read", async () => {
    // Before delta 20260918g this gave no line at all, and the Worker's first
    // Reviewer creation was refused (owner decisions Q4 a, Q9 a).
    forgetModes();
    const log = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unreadable = withProfile(paseo(async () => { throw new Error("daemon busy"); }), "full-access");
    expect(await runtimeFactsOf("worker", unreadable, undefined, log)).toEqual({ reviewerModeId: "auto" });
    expect(await runtimeFactsOf("worker", {}, undefined, log)).toEqual({ reviewerModeId: "auto" });
    expect(log.mock.calls.map((call) => call[0])).toEqual([
      '[paseo-bm] could not read the modes of bm-reviewer; the Worker is told to pass the fallback Reviewer mode "auto" (static fallback).',
      '[paseo-bm] could not read the modes of bm-reviewer; the Worker is told to pass the fallback Reviewer mode "auto" (static fallback).',
    ]);
    // modesFor still logs each failed lookup itself.
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("falls back on the last bm-reviewer list read in this run, through the same rule", async () => {
    forgetModes();
    const listed = paseo(async () => ({ modes: [{ id: "default", colorTier: "safe" }, { id: "yolo", colorTier: "dangerous" }] }));
    expect(await runtimeFactsOf("worker", listed)).toEqual({ reviewerModeId: "default" });
    const log = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await runtimeFactsOf("worker", paseo(async () => { throw new Error("daemon busy"); }), undefined, log)).toEqual({ reviewerModeId: "default" });
    expect(String(log.mock.calls[0]![0])).toMatch(/^\[paseo-bm\] could not read the modes of bm-reviewer; the Worker is told to pass the fallback Reviewer mode "default" \(last list read at \d{4}-\d{2}-\d{2}T/);
    warn.mockRestore();
  });

  it("logs an unexpected failure instead of swallowing it", async () => {
    const log = vi.fn();
    const hostile = {
      get providers(): never {
        throw new Error("host exploded");
      },
    };
    expect(await runtimeFactsOf("worker", hostile, undefined, log)).toEqual({});
    expect(log).toHaveBeenCalledWith("[paseo-bm] reading the Runtime facts of worker failed: host exploded");
  });

  it("returns no facts, and logs, when the modes cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await runtimeFactsOf("manager", paseo(async () => { throw new Error("daemon busy"); }))).toEqual({});
    expect(await runtimeFactsOf("manager", {})).toEqual({});
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe("currentInstructions (the manager.ensure path)", () => {
  it("writes the same Runtime facts the agent.create hook would", async () => {
    const api = {
      providers: { listModes: async () => ({ modes: [{ id: "full-access", colorTier: "dangerous" }, { id: "auto", colorTier: "moderate" }] }) },
    };
    const text = await currentInstructions("manager", api, { homedir: () => "/nonexistent-home-for-test" });
    expect(text).toBe(fullInstructions("manager", { workerModeId: "full-access" }));
    expect(text).toContain("Worker mode: `full-access`");
  });

  it("adds the Reviewer mode to the Worker and never adds facts to the Reviewer", async () => {
    const api = { providers: { listModes: async () => ({ modes: [{ id: "full-access", colorTier: "dangerous" }, { id: "auto", colorTier: "moderate" }] }) } };
    const worker = await currentInstructions("worker", api, { homedir: () => "/nonexistent-home-for-test" });
    // With no data folder the review cap reads its defaults (delivery line design §5.6).
    expect(worker).toBe(fullInstructions("worker", { reviewerModeId: "auto", reviewCap: DEFAULT_REVIEW }));
    expect(worker).toContain("Reviewer mode: `auto`");
    expect(await currentInstructions("reviewer", api, { homedir: () => "/nonexistent-home-for-test" })).toBe(fullInstructions("reviewer", {}));
  });
});

describe("Runtime facts by provider capability (delta 20260921 §4.2.3, REQ-063 c)", () => {
  const paseo = (listModes: (provider: string) => unknown, providers?: Record<string, unknown>, profiles: unknown[] = []) => ({
    providers: { listModes: vi.fn(listModes) },
    ...(providers === undefined ? {} : { config: { get: async () => ({ config: { providers, agentProfiles: profiles } }) } }),
  });
  const OPENCODE = [{ id: "bytes" }, { id: "review" }];

  it("says 'none' for a child whose provider has no modes, word for word", () => {
    expect(runtimeFactsText("manager", { workerModeNone: true })).toBe(
      unbound("manager", "Worker mode: none — do not pass `settings.modeId` when you create a Worker; Paseo sets it."),
    );
    expect(runtimeFactsText("worker", { reviewerModeNone: true })).toBe(
      unbound("worker", "Reviewer mode: none — do not pass `settings.modeId` when you create a Reviewer; Paseo sets it."),
    );
    expect(runtimeFactsText("reviewer", { reviewerModeNone: true })).toBe(unbound("reviewer"));
  });

  it("names none for a Pi Worker or Reviewer", async () => {
    expect(await runtimeFactsOf("manager", paseo(async () => ({ modes: [] })))).toEqual({ workerModeNone: true });
    expect(await runtimeFactsOf("worker", paseo(async () => ({ modes: [] })))).toEqual({ reviewerModeNone: true });
  });

  it("names the OpenCode agent the hook would pass: the profile's if listed, else the first", async () => {
    expect(await runtimeFactsOf("manager", paseo(async () => ({ modes: OPENCODE })))).toEqual({ workerModeId: "bytes" });
    expect(await runtimeFactsOf("worker", paseo(async () => ({ modes: OPENCODE }), {}, [{ id: "bm-reviewer", modeId: "review" }]))).toEqual({
      reviewerModeId: "review",
    });
  });

  it("tells the fallback `auto` only when bm-reviewer runs on Claude or Codex (or its base cannot be read)", async () => {
    forgetModes();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing = async () => {
      throw new Error("daemon busy");
    };
    const log = vi.fn();
    expect(await runtimeFactsOf("worker", paseo(failing, { "bm-reviewer": { extends: "codex" } }), undefined, log)).toEqual({ reviewerModeId: "auto" });
    expect(await runtimeFactsOf("worker", paseo(failing, { "bm-reviewer": { extends: "opencode" } }), undefined, log)).toEqual({});
    expect(log.mock.calls.at(-1)?.[0]).toBe("[paseo-bm] could not read the modes of bm-reviewer (base provider opencode); the Worker is told no Reviewer mode.");
    warn.mockRestore();
  });

  it("tells the creators, in their hand path, to pass exactly what the Runtime facts say — whose 'none' line says to pass nothing", async () => {
    const flat = (text: string) => text.replace(/\s+/g, " ");
    // Bead 81y2.24: the 'none' rule is the fact line's own (pinned word for word above). Design §16.12: creating by
    // hand is an unbound agent's, so the hand path, not the role file, points at the mode.
    expect(flat(MANAGER_HAND_PATH)).toContain("`settings.modeId` exactly as your `## Runtime facts` say");
    expect(flat(WORKER_HAND_PATH)).toContain("`settings.modeId` exactly as your `## Runtime facts` say");
    expect(runtimeFactsText("manager", { workerModeNone: true })).toContain("do not pass `settings.modeId`");
    expect(runtimeFactsText("worker", { reviewerModeNone: true })).toContain("do not pass `settings.modeId`");
  });
});

/**
 * The Manager's `Worker skills` line (design delta 20260924-instruction-quality
 * §3, PRD delta 20260924-worker-autonomy REQ-035a): the plugin checks the
 * required skills for the provider `bm-worker` extends, instead of the Manager
 * reading skill directories itself.
 */
describe("Worker skills in the Manager's Runtime facts", () => {
  const status = (missingForCodex: string[]) => () => ({
    checkedAt: "",
    dirs: { shared: "", claude: "", codex: "", pi: "", opencode: "" },
    skills: ["feature-workflow", "polishing-beads", "architecture-premise-audit"].map((name) => ({
      name,
      required: name !== "architecture-premise-audit",
      claude: "ok" as const,
      codex: missingForCodex.includes(name) ? ("missing" as const) : ("ok" as const),
      pi: "missing" as const,
      opencode: "missing" as const,
      problem: null,
    })),
    missingRequired: { claude: 0, codex: 0, pi: 0, opencode: 0 },
    installCommand: "",
  });
  const paseoExtending = (base: string | null) => ({
    providers: { listModes: vi.fn(async () => { throw new Error("no modes here"); }) },
    config: { get: async () => ({ config: { providers: base === null ? {} : { "bm-worker": { extends: base } } } }) },
  });

  it("names the required skills the Worker's provider lacks, and only required ones", async () => {
    const facts = await runtimeFactsOf("manager", paseoExtending("codex"), "/repo", () => {}, status(["polishing-beads", "architecture-premise-audit"]));
    expect(facts.workerSkillsMissing).toEqual(["polishing-beads"]);
    expect(runtimeFactsText("manager", facts)).toBe(
      unbound("manager", "Worker skills: missing `polishing-beads` — tell the user once, when you confirm the Worker, that it works with lower quality, and point to Beads Manager → Settings → Tools & skills."),
    );
  });

  it("says all present, and sits after the mode line", async () => {
    const facts = await runtimeFactsOf("manager", paseoExtending("claude"), "/repo", () => {}, status(["polishing-beads"]));
    expect(facts.workerSkillsMissing).toEqual([]);
    expect(runtimeFactsText("manager", { workerModeId: "bypassPermissions", workerSkillsMissing: [] })).toBe(unbound("manager", LINE, "Worker skills: all present."));
  });

  it("writes no line when the provider or the skills cannot be read, and never throws", async () => {
    expect((await runtimeFactsOf("manager", paseoExtending(null), "/repo", () => {}, status([]))).workerSkillsMissing).toBeUndefined();
    const log: string[] = [];
    const broken = () => {
      throw new Error("EACCES");
    };
    expect((await runtimeFactsOf("manager", paseoExtending("codex"), "/repo", (m) => log.push(m), broken)).workerSkillsMissing).toBeUndefined();
    expect(log.join("\n")).toContain("checking the Worker's skills failed");
    // The Worker and the Reviewer never get the line.
    expect(runtimeFactsText("worker", { workerSkillsMissing: ["x"] })).toBe(unbound("worker"));
  });
});

/**
 * ADR-053 decision 3: the owner's precedents are retired. No role's prompt
 * carries an `## Owner precedents` part, whatever an earlier build left in the
 * data folder, and the role text stays whole.
 */
describe("no owner precedents in a new agent's prompt (ADR-053 decision 3)", () => {
  // The host below lists no modes: its one log line per lookup is not what these tests read.
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the role text whole after the facts: the bm.instructions label stays the role file's", () => {
    const text = fullInstructions("worker", {});
    expect(text).toBe(`${BASE_INSTRUCTIONS.worker.trimEnd()}\n\n${unbound("worker")}\n`);
    // agent-labels.ts labels an agent whose prompt holds its role text; the label is that text's hash.
    expect(text).toContain(roleTextOf("worker"));
    expect(currentInstructionsHash("worker")).toBe(instructionsHashOf(BASE_INSTRUCTIONS.worker));
  });

  it("gives a Manager created by manager.ensure none, even with a precedents file an earlier build left in the data folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "bm-precedent-facts-"));
    try {
      const dir = join(root, ".paseo-bm", "autonomy");
      mkdirSync(dir, { recursive: true });
      const entry = {
        id: "p:mine",
        scope: "ws-1",
        subject: "subject-mine",
        text: "Answer mine.",
        sourceDecisionId: null,
        createdAt: "2026-09-22T10:00:00.000Z",
        expiresAt: "2099-10-20T10:00:00.000Z",
        supersededBy: null,
      };
      writeFileSync(join(dir, "precedents.json"), JSON.stringify({ version: 1, entries: [entry, { ...entry, id: "p:global", scope: "*", subject: "subject-global" }] }));
      const text = await currentInstructions("manager", {}, { homedir: () => root, workspaceId: "ws-1" });
      const noWorkspace = await currentInstructions("manager", {}, { homedir: () => root });
      expect(text).toBe(fullInstructions("manager", {}));
      expect(noWorkspace).toBe(fullInstructions("manager", {}));
      // What follows the role file (which still names the heading) holds no precedents part.
      const facts = text.slice(BASE_INSTRUCTIONS.manager.trimEnd().length);
      for (const absent of ["## Owner precedents", "subject-mine", "subject-global"]) expect(facts).not.toContain(absent);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Delivery line design §5.6: the review cap is made of `review.maxRereviews` and `review.callsPerBatch` —
// constants at 3 since ADR-053 decision 8, no longer the owner's settings — and a new Worker is told it in its
// Runtime facts. The line's own parameters are still tested pure (`reviewCapLine`).
describe("the review cap in a new Worker's Runtime facts", () => {
  const CAP_LINE = "Review: up to 2 re-reviews per batch while blocking findings fall; cap per request: Small 4, Medium 8, Large 16 calls.";
  const review = { maxRereviews: 2, callsPerBatch: 4 };

  it("states the re-reviews and each tier's cap after the Reviewer mode, word for word, and only for the Worker", () => {
    expect(reviewCapLine(DEFAULT_REVIEW)).toBe("Review: up to 3 re-reviews per batch while blocking findings fall; cap per request: Small 3, Medium 6, Large 12 calls.");
    expect(reviewCapLine(review)).toBe(CAP_LINE);
    expect(runtimeFactsText("worker", { reviewerModeId: "auto", reviewCap: review })).toBe(unbound("worker", REVIEWER_LINE, CAP_LINE));
    expect(runtimeFactsText("worker", { reviewCap: review })).toBe(unbound("worker", CAP_LINE));
    // A bound Worker keeps the line: its tools enforce the cap, and the role file points at the line.
    expect(runtimeFactsText("worker", { bound: true, reviewerModeId: "auto", reviewCap: review })).toBe(`${RUNTIME_FACTS_HEADING}\n\n${CAP_LINE}`);
    for (const role of ["manager", "reviewer"] as const) expect(runtimeFactsText(role, { reviewCap: review }), role).toBe(unbound(role));
  });

  it("reads it when a Worker is created, never without the creation's lookup, and never for another role", async () => {
    const reviewCap = vi.fn(() => review);
    const api = { providers: { listModes: async () => ({ modes: [{ id: "auto", colorTier: "moderate" }] }) } };
    expect(await runtimeFactsOf("worker", api, "/repo", () => {}, undefined, { workspaceId: "ws-1", reviewCap })).toEqual({
      reviewerModeId: "auto",
      reviewCap: review,
    });
    expect(await runtimeFactsOf("worker", api, "/repo", () => {})).toEqual({ reviewerModeId: "auto" });
    expect((await runtimeFactsOf("manager", api, "/repo", () => {}, () => ({ skills: [] }) as never, { workspaceId: "ws-1", reviewCap })).reviewCap).toBeUndefined();
    expect(reviewCap).toHaveBeenCalledOnce();
    // A read that throws costs the line nothing: the defaults, and one log line.
    const log = vi.fn();
    const facts = await runtimeFactsOf("worker", api, "/repo", log, undefined, { reviewCap: () => { throw new Error("EACCES"); } });
    expect(facts.reviewCap).toEqual(DEFAULT_REVIEW);
    expect(log).toHaveBeenCalledWith("[paseo-bm] reading the review cap for a new Worker failed: EACCES");
  });

  it("gives a Worker created through currentInstructions the fixed review cap: a file that still stores review.maxRereviews 2 and review.callsPerBatch 4 is ignored (ADR-053 decision 8)", async () => {
    const root = mkdtempSync(join(tmpdir(), "bm-budget-facts-"));
    try {
      const store = createCoordinationStore(join(root, ".paseo-bm"));
      expect(() => store.set({ key: "review.maxRereviews", value: 2 })).toThrow("review.maxRereviews is no longer a setting: it is fixed at 3");
      expect(() => store.set({ key: "review.callsPerBatch", value: 4 })).toThrow("review.callsPerBatch is no longer a setting: it is fixed at 3");
      mkdirSync(join(root, ".paseo-bm", "coordination"), { recursive: true });
      writeFileSync(store.path, JSON.stringify({ version: 1, review }));
      const api = { providers: { listModes: async () => ({ modes: [{ id: "auto", colorTier: "moderate" }] }) } };
      const worker = await currentInstructions("worker", api, { homedir: () => root });
      expect(worker).toBe(fullInstructions("worker", { reviewerModeId: "auto", reviewCap: DEFAULT_REVIEW }));
      expect(worker.endsWith(`${REVIEWER_LINE}\n${reviewCapLine(DEFAULT_REVIEW)}\n\n${WORKER_HAND_PATH}\n`)).toBe(true);
      expect(worker).not.toContain(CAP_LINE);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * ADR-053 decision 4: there is no action boundary. No role's Runtime facts
 * carry an `Action boundary` line (nor the Worker's scratch-folder clause that
 * rode on it), and a project whose stored policy still has the switch on
 * changes neither the facts nor the child mode its creator is told.
 */
describe("no Action boundary line in any role's Runtime facts (ADR-053 decision 4)", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bm-boundary-facts-"));
    process.env.PASEO_BM_HOME = home;
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    delete process.env.PASEO_BM_HOME;
    rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const ROLES = ["manager", "worker", "reviewer"] as const;
  /** What a role's prompt adds after its role file: the Runtime facts. */
  const factsOf = (role: (typeof ROLES)[number], prompt: string): string => {
    expect(prompt.startsWith(BASE_INSTRUCTIONS[role].trimEnd())).toBe(true);
    return prompt.slice(BASE_INSTRUCTIONS[role].trimEnd().length);
  };

  it.each(ROLES)("the %s's Runtime facts, bound or not, carry no Action boundary line and no scratch clause", (role) => {
    const full = { workerModeId: "bypassPermissions", reviewerModeId: "auto", workerSkillsMissing: [] as string[], reviewCap: DEFAULT_REVIEW };
    for (const facts of [{}, full, { ...full, bound: true }]) {
      const text = runtimeFactsText(role, facts);
      expect(text).not.toMatch(/^Action boundary:/m);
      expect(text).not.toContain("mktemp");
      expect(factsOf(role, fullInstructions(role, facts))).not.toMatch(/Action boundary/);
    }
  });

  it("a project whose stored switch is still on: the same facts and child modes as anywhere else, and no line", async () => {
    // The retired autonomy policy an earlier build wrote, with this project's switch on.
    mkdirSync(join(home, "autonomy"), { recursive: true });
    writeFileSync(join(home, "autonomy", "policy.json"), JSON.stringify({ version: 1, projects: {}, challenger: {}, boundary: { "ws-on": { enabled: true, at: "2026-10-01T08:00:00.000Z" } } }));
    const claude = [{ id: "plan", colorTier: "planning" }, { id: "default", colorTier: "safe" }, { id: "auto", colorTier: "moderate" }, { id: "bypassPermissions", colorTier: "dangerous" }];
    const api = {
      providers: { listModes: async () => ({ modes: claude }) },
      config: { get: async () => ({ config: { providers: { "bm-worker": { extends: "claude" }, "bm-reviewer": { extends: "claude" } }, agentProfiles: [] } }) },
    };
    const onManager = await currentInstructions("manager", api, { workspaceId: "ws-on" });
    expect(onManager).toContain("Worker mode: `bypassPermissions` —");
    expect(factsOf("manager", onManager)).not.toMatch(/Action boundary/);
    const worker = await runtimeFactsOf("worker", api, "/on", () => {}, undefined, { workspaceOf: async () => "ws-on" });
    expect(worker.reviewerModeId).toBe("auto");
    expect(factsOf("worker", fullInstructions("worker", worker))).not.toMatch(/Action boundary/);
    // The project of a creation carries no switch any more.
    expect(await creationProjectOf("/on", { workspaceOf: async () => "ws-on" })).toEqual({ workspaceId: "ws-on", repoKey: "ws-on" });
    expect(await creationProjectOf("/on", {})).toEqual({ workspaceId: null, repoKey: null });
  });
});

describe("a bound agent's Runtime facts and an unbound agent's hand path (design §16.5, §16.12; ADR-027 decision 9)", () => {
  it("says the agent is bound when the creation hook kept its token URL", async () => {
    const api = { providers: { listModes: vi.fn(async () => ({ modes: [] })) } };
    const lookup = { reviewCap: () => DEFAULT_REVIEW };
    expect(await runtimeFactsOf("reviewer", api, "/repo", () => {}, undefined, { ...lookup, bound: true })).toEqual({ bound: true });
    expect(await runtimeFactsOf("reviewer", api, "/repo", () => {}, undefined, lookup)).toEqual({});
  });

  it.each(["manager", "worker", "reviewer"] as const)("gives the %s's `### Without paseo-bm's tools` part to an unbound agent only", (role) => {
    expect(runtimeFactsText(role, {})).toContain(`\n${HAND_PATH_HEADING}\n`);
    expect(fullInstructions(role, {})).toContain(HAND[role]);
    expect(runtimeFactsText(role, { bound: true })).not.toContain(HAND_PATH_HEADING);
    expect(fullInstructions(role, { bound: true })).toBe(BASE_INSTRUCTIONS[role]);
    // The role file itself never carries it.
    expect(BASE_INSTRUCTIONS[role]).not.toContain(HAND_PATH_HEADING);
  });

  it("drops the child mode line for a bound Manager or Worker: its tools create the child with its mode (§16.6)", () => {
    expect(runtimeFactsText("manager", { bound: true, workerModeId: "bypassPermissions", workerSkillsMissing: [] })).toBe(`${RUNTIME_FACTS_HEADING}\n\nWorker skills: all present.`);
    expect(runtimeFactsText("worker", { bound: true, reviewerModeNone: true })).toBe("");
    expect(runtimeFactsText("manager", { bound: true, workerModeNone: true })).toBe("");
  });

  it("gives an unbound Worker the BM-REPORT phase line with `stopped` (base PRD REQ-025 c)", () => {
    expect(runtimeFactsText("worker", {})).toContain("\nphase: received | beads-done | blocked | finished | stopped\n");
  });

  it("keeps the facts reader working on an unbound agent's prompt: BM-SETTINGS' mode line", () => {
    const facts = runtimeFactsText("worker", { reviewerModeNone: true }).split("\n");
    expect(facts.filter((line) => / mode: /.test(line))).toEqual(["Reviewer mode: none — do not pass `settings.modeId` when you create a Reviewer; Paseo sets it."]);
  });

  it("the creation hook rebuilds a Manager prompt built before it knew the agent is bound, without the hand path (manager.ensure)", () => {
    const facts = { workerModeId: "auto", workerSkillsMissing: [] as string[] };
    const prebuilt = fullInstructions("manager", facts);
    const request = (systemPrompt: string) => ({ config: { provider: "bm-manager", cwd: "/repo", systemPrompt } }) as unknown as AgentCreateRequest;
    // Unbound: the prompt the creator built is kept as it is.
    expect(applyRoleInstructions(request(prebuilt), facts)).toBeUndefined();
    // Bound: rebuilt from the hook's own facts, the hand path and the mode line gone, anything after the separator kept.
    const bound = { ...facts, bound: true };
    const rebuilt = applyRoleInstructions(request(prebuilt), bound)?.config.systemPrompt;
    expect(rebuilt).toBe(fullInstructions("manager", bound));
    expect(rebuilt).not.toContain(HAND_PATH_HEADING);
    const withExtra = applyRoleInstructions(request(`${prebuilt}${ROLE_PROMPT_SEPARATOR}Owner's own prompt.`), bound)?.config.systemPrompt;
    expect(withExtra).toBe(`${fullInstructions("manager", bound)}${ROLE_PROMPT_SEPARATOR}Owner's own prompt.`);
    // A bound prompt already without the hand path is kept.
    expect(applyRoleInstructions(request(fullInstructions("manager", bound)), bound)).toBeUndefined();
    // With no facts line left, the bound text is the base alone.
    expect(applyRoleInstructions(request(fullInstructions("manager", {})), { bound: true })?.config.systemPrompt).toBe(BASE_INSTRUCTIONS.manager);
  });
});
