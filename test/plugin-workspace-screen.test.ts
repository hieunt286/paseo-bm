import { describe, expect, it, vi } from "vitest";
import { allNodes, pressables, renderTree, texts, type RNode } from "./helpers/element-tree";

/**
 * Delta 20260918f: the shared bead row and status tabs of `ui.tsx`, expanded
 * with the element-tree helper (hook-free views only). `react-native` is
 * replaced by the named stand-ins of test/stubs/react-native.ts. Which screens
 * draw them, which hold their state in hooks, is read from the source in
 * view-source.test.ts. The screen header and the board the Beads board drew
 * went with it (ADR-053 decision 8).
 */

// The root tsconfig has no `jsx`, so the .tsx module is loaded through a
// non-literal specifier that `tsc --noEmit` does not resolve.
const uiPath = "../plugin/client/ui.tsx";
const { BeadRowCard, StatusTabs } = (await import(uiPath)) as {
  BeadRowCard: (props: Record<string, unknown>) => unknown;
  StatusTabs: (props: Record<string, unknown>) => unknown;
};

const styles = {
  secondaryButton: { name: "secondaryButton" },
  secondaryButtonText: { name: "secondaryButtonText" },
  title: { name: "title" },
  card: { name: "card" },
  sectionTitle: { name: "sectionTitle" },
  body: { name: "body" },
  chipRow: { name: "chipRow" },
  button: { name: "button" },
  buttonText: { name: "buttonText" },
};
const theme = {
  colors: new Proxy({}, { get: (_target, key) => `#${String(key)}` }),
};

describe("one bead row for the Beads in this chat panel (S4)", () => {
  const bead = { id: "bm-1", title: "Lock an account", status: "in_progress", ready: false };
  const row = (open: boolean) =>
    renderTree(BeadRowCard({ bead, open, onToggle: vi.fn(), meta: "META", detail: "DETAIL", styles, theme }));

  it("draws the title at full contrast, not bold, and ▸ while closed; the meta; no detail", () => {
    const tree = row(false);
    const [press] = pressables(tree);
    expect(press!.props.accessibilityState).toEqual({ expanded: false });
    const title = allNodes(tree).find((node) => node.type === "Text")!;
    expect(texts(tree)[0]).toBe("▸ Lock an account");
    expect(title.props.numberOfLines).toBe(2);
    expect(title.props.style).toEqual([styles.sectionTitle, { fontWeight: "400", color: "#foreground" }]);
    expect(press!.children).toContain("META");
    expect(JSON.stringify(tree)).not.toContain("DETAIL");
  });

  it("shows ▾, the whole title and the detail once opened", () => {
    const tree = row(true);
    expect(texts(tree)[0]).toBe("▾ Lock an account");
    expect(allNodes(tree).find((node) => node.type === "Text")!.props.numberOfLines).toBeUndefined();
    expect((tree[0] as RNode).children.at(-1)).toBe("DETAIL");
  });
});

describe("the status tabs (delta 20260925 §3.1)", () => {
  it("names the tabs for a screen reader, marks the chosen one, and reports a press", () => {
    const onSelect = vi.fn();
    const tree = renderTree(
      StatusTabs({
        tabs: [
          { key: "in_progress", label: "In progress", count: 2 },
          { key: "blocked", label: "Blocked", count: 0 },
        ],
        selected: "blocked",
        onSelect,
        styles,
      }),
    );
    const list = allNodes(tree).find((node) => node.props.accessibilityRole === "tablist")!;
    expect(list).toBeDefined();
    const tabs = allNodes(tree).filter((node) => node.props.accessibilityRole === "tab");
    expect(tabs.map((tab) => tab.props.accessibilityState)).toEqual([{ selected: false }, { selected: true }]);
    expect(texts(tree)).toEqual(["In progress 2", "Blocked 0"]);
    expect(tabs[1]!.props.style).toBe(styles.button);
    expect(tabs[0]!.props.style).toBe(styles.secondaryButton);
    (tabs[0]!.props.onPress as () => void)();
    expect(onSelect).toHaveBeenCalledWith("in_progress");
  });
});
