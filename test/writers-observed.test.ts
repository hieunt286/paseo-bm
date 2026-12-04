import { describe, expect, it } from "vitest";
import type { TraceRecord } from "../plugin/shared/contracts";
import { spansOverlap, turnPairsOf, workspaceFileOf, writersObservedOf, writtenFilesOf } from "../scripts/eval/eval-metrics/turn-writes";
import { MANAGER, WORKER, WORKSPACE_DIRECTORY, WORKSPACE_ID, at, file, turn } from "./fixtures/orchestrator-traces";

/**
 * `writers-observed` as the evaluation counts it (autonomy design §F.1;
 * REQ-161; `scripts/eval/eval-metrics/turn-writes.ts`): two agents of one workspace
 * with edit or write evidence on the same file in overlapping turns. The pure
 * detection only; the live watch and its alert are retired.
 */

const OTHER = "agent-worker-2";
const REVIEWER = "agent-reviewer";
const DIR = WORKSPACE_DIRECTORY;
const noDirectory = () => null;
const inWorkspace = () => DIR;

/** One turn of `agentId` from minute `from` to minute `to` that wrote `paths`. */
function wrote(agentId: string, from: number | null, to: number, paths: string[], over: Partial<TraceRecord> = {}): TraceRecord {
  return turn({
    agentId,
    role: "worker",
    turnId: `${agentId}-${from}`,
    startedAt: from === null ? null : at(from),
    endedAt: at(to),
    at: at(to),
    evidence: paths.map((path) => file(path, at(to), agentId)),
    ...over,
  });
}

describe("the pairing: spans and agents", () => {
  it("overlaps half-open: a turn that starts the millisecond another ends does not overlap it", () => {
    expect(spansOverlap({ start: 0, end: 10 }, { start: 5, end: 15 })).toBe(true);
    expect(spansOverlap({ start: 0, end: 10 }, { start: 10, end: 20 })).toBe(false);
    expect(spansOverlap({ start: 2, end: 3 }, { start: 0, end: 10 })).toBe(true);
  });

  it("pairs two agents only; a turn without a time leaves its pairs unknown", () => {
    const a = { agentId: "a", start: 0, end: 10 };
    const a2 = { agentId: "a", start: 5, end: 15 };
    const b = { agentId: "b", start: 8, end: 20 };
    const c = { agentId: "c", start: null, end: 20 };
    expect(turnPairsOf([a, a2])).toEqual({ overlapping: [], unknown: [] });
    expect(turnPairsOf([a, a2, b, c])).toEqual({ overlapping: [[a, b], [a2, b]], unknown: [[a, c], [a2, c], [b, c]] });
  });
});

describe("one file, relative to the workspace folder", () => {
  it("matches the absolute and the relative form of one file, and resolves . and ..", () => {
    expect(workspaceFileOf(`${DIR}/src/math.js`, DIR)).toBe("src/math.js");
    expect(workspaceFileOf("src/math.js", DIR)).toBe("src/math.js");
    expect(workspaceFileOf("./src/../src//math.js", DIR)).toBe("src/math.js");
    expect(workspaceFileOf(`${DIR}/./src/math.js`, `${DIR}/`)).toBe("src/math.js");
  });

  it("ignores a write outside the workspace folder: an absolute path not below it, a relative one climbing above it", () => {
    expect(workspaceFileOf("/tmp/scratch.txt", DIR)).toBeNull();
    expect(workspaceFileOf(`${DIR}-other/src/math.js`, DIR)).toBeNull();
    expect(workspaceFileOf("../elsewhere/math.js", DIR)).toBeNull();
    expect(workspaceFileOf("src/../../math.js", DIR)).toBeNull();
    expect(workspaceFileOf("", DIR)).toBeNull();
  });

  it("without the folder, compares paths as written", () => {
    expect(workspaceFileOf(`${DIR}/src/math.js`, null)).toBe(`${DIR}/src/math.js`);
    expect(workspaceFileOf("src/math.js", null)).toBe("src/math.js");
  });

  it("reads edit and write evidence and the files a shell command writes, each file once", () => {
    const shell = (detail: string, cwd?: string) => ({ kind: "shell" as const, detail, agentId: WORKER, at: at(4), ...(cwd === undefined ? {} : { cwd }) });
    const record = wrote(WORKER, 0, 5, ["src/a.js", `${DIR}/src/a.js`, "/tmp/x"], {
      evidence: [
        file("src/a.js", at(1)),
        file(`${DIR}/src/a.js`, at(2)),
        file("/tmp/x", at(3)),
        // The 2026-10-09 field run: Workers write files with a here-document, which leaves no file evidence.
        shell("cat > src/routes/invoice.js <<'EOF'\nexport const x = 1;\nEOF"),
        shell("echo done >> notes.md && npm test 2>/dev/null", DIR),
        shell("node gen.js | tee -a lib/out.json > /dev/null", `${DIR}/src`),
        shell("echo hi > $OUT; echo > \"/tmp/scratch\""),
        shell("cat src/a.js; grep -rn x src"),
        shell("echo 'unclosed > src/c.js"),
      ],
    });
    expect(writtenFilesOf(record, DIR)).toEqual(["src/a.js", "src/routes/invoice.js", "notes.md", "src/lib/out.json"]);
  });
});

describe("writersObservedOf: the collisions of a workspace", () => {
  it("two agents, overlapping turns, one file → one collision, the earlier start first", () => {
    const first = wrote(WORKER, 0, 10, ["src/math.js"]);
    const second = wrote(OTHER, 5, 15, ["src/math.js"]);
    const found = writersObservedOf([second, first], inWorkspace);
    expect(found.unknown).toEqual([]);
    expect(found.collisions).toEqual([{ workspaceId: WORKSPACE_ID, file: "src/math.js", turns: [first, second] }]);
  });

  it("one agent twice → none", () => {
    expect(writersObservedOf([wrote(WORKER, 0, 10, ["src/math.js"]), wrote(WORKER, 5, 15, ["src/math.js"])], inWorkspace)).toEqual({ collisions: [], unknown: [] });
  });

  it("no overlap → none, turns that touch included", () => {
    const records = [wrote(WORKER, 0, 10, ["src/math.js"]), wrote(OTHER, 10, 15, ["src/math.js"]), wrote(REVIEWER, 20, 25, ["src/math.js"], { role: "reviewer" })];
    expect(writersObservedOf(records, inWorkspace)).toEqual({ collisions: [], unknown: [] });
  });

  it("two files of one pair are two collisions; a file only one of them wrote is none", () => {
    const found = writersObservedOf([wrote(WORKER, 0, 10, ["src/a.js", "src/b.js", "README.md"]), wrote(OTHER, 5, 15, ["src/b.js", "src/a.js"])], inWorkspace);
    expect(found.collisions.map((collision) => collision.file)).toEqual(["src/a.js", "src/b.js"]);
  });

  it("a missing start → unknown, never a collision nor none", () => {
    const found = writersObservedOf([wrote(WORKER, null, 10, ["src/math.js"]), wrote(OTHER, 5, 15, ["src/math.js"])], inWorkspace);
    expect(found.collisions).toEqual([]);
    expect(found.unknown).toHaveLength(1);
    expect(found.unknown[0]).toMatchObject({ file: "src/math.js" });
  });

  it("a write outside the workspace is ignored", () => {
    const records = [wrote(WORKER, 0, 10, ["/tmp/notes.txt"]), wrote(OTHER, 5, 15, ["/tmp/notes.txt"])];
    expect(writersObservedOf(records, inWorkspace)).toEqual({ collisions: [], unknown: [] });
  });

  it("the relative (Codex) and absolute (Claude) paths of one file match", () => {
    const found = writersObservedOf([wrote(WORKER, 0, 10, [`${DIR}/src/math.js`]), wrote(OTHER, 5, 15, ["src/math.js"])], inWorkspace);
    expect(found.collisions.map((collision) => collision.file)).toEqual(["src/math.js"]);
    // Without the folder they cannot be placed, and are compared as written.
    expect(writersObservedOf([wrote(WORKER, 0, 10, [`${DIR}/src/math.js`]), wrote(OTHER, 5, 15, ["src/math.js"])], noDirectory).collisions).toEqual([]);
  });

  it("a reused turn id is not confused: turns are told apart by their times", () => {
    // Paseo reuses turn ids inside one agent (AGENTS.md): two turns of WORKER, both "foreground-turn-1".
    const early = wrote(WORKER, 0, 5, ["src/math.js"], { turnId: "foreground-turn-1" });
    const late = wrote(WORKER, 20, 30, ["src/math.js"], { turnId: "foreground-turn-1" });
    const other = wrote(OTHER, 25, 35, ["src/math.js"], { turnId: "foreground-turn-1" });
    const found = writersObservedOf([early, late, other], inWorkspace);
    expect(found.collisions).toEqual([{ workspaceId: WORKSPACE_ID, file: "src/math.js", turns: [late, other] }]);
  });

  it("any two agents count: a Manager or a Reviewer writing is itself notable", () => {
    const found = writersObservedOf([wrote(MANAGER, 0, 10, ["src/math.js"], { role: "manager" }), wrote(REVIEWER, 5, 15, ["src/math.js"], { role: "reviewer" })], inWorkspace);
    expect(found.collisions).toHaveLength(1);
  });

  it("keeps workspaces apart: one path in two projects is two files", () => {
    const found = writersObservedOf([wrote(WORKER, 0, 10, ["src/math.js"]), wrote(OTHER, 5, 15, ["src/math.js"], { workspaceId: "wks_other" })], () => null);
    expect(found.collisions).toEqual([]);
  });
});

