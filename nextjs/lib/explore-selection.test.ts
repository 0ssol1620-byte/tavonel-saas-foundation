import { describe, expect, it } from "vitest";
import {
  applySelectionToUrl,
  DEEP_LINK_GUARD_SCRIPT,
  DEEP_LINK_PENDING_ATTRIBUTE,
  DEFAULT_EXPLORE_VIEW,
  EXPLORE_VIEWS,
  exploreViewFromQuery,
  objectIdFromQuery,
  previewObjectId,
} from "./explore-selection";
import { createExploreSelectionStore } from "../components/explore/selection-store";
import type { VisualLayout, VisualWorldModel } from "./visual-world-model";

const node = (id: string, kind: VisualWorldModel["nodes"][number]["kind"]) => ({
  id,
  label: id,
  kind,
  state: "candidate" as const,
  evidenceRefs: [`region-${id}`],
  evidenceCount: 1,
  degree: 1,
});

const model = {
  nodes: [node("doc-1", "Document"), node("field-1", "Entity"), node("doc-2", "Document")],
} as unknown as VisualWorldModel;

const layout = {
  width: 1600,
  height: 1000,
  placements: [
    { id: "doc-1", x: 100, y: 100, role: "hub", column: 0, tier: 0 },
    { id: "field-1", x: 800, y: 400, role: "leaf", column: 1, tier: 0 },
    { id: "doc-2", x: 100, y: 500, role: "hub", column: 0, tier: 1 },
  ],
  edges: [],
} as unknown as VisualLayout;

describe("deep-link guard script", () => {
  const marks = (search: string) => {
    const set: string[] = [];
    new Function("window", "document", DEEP_LINK_GUARD_SCRIPT)(
      { location: { search } },
      { documentElement: { setAttribute: (name: string) => set.push(name) } },
    );
    return set;
  };

  it("marks a load whose URL names something other than the entry act", () => {
    for (const search of ["?act=evidence&evidence=r-1", "?evidence=r-1", "?object=n", "?act=world", "?act=change"]) {
      expect(marks(search), search).toEqual([DEEP_LINK_PENDING_ATTRIBUTE]);
    }
  });

  it("leaves the entry load alone", () => {
    for (const search of ["", "?question=1", "?view=table", "?act=constructor"]) {
      expect(marks(search), search).toEqual([]);
    }
  });
});

describe("explore view query", () => {
  it("accepts the three named views and rejects anything else to Globe", () => {
    expect(EXPLORE_VIEWS).toEqual(["globe", "graph", "table"]);
    expect(DEFAULT_EXPLORE_VIEW).toBe("globe");
    expect(exploreViewFromQuery("globe")).toBe("globe");
    expect(exploreViewFromQuery("graph")).toBe("graph");
    expect(exploreViewFromQuery("table")).toBe("table");
    expect(exploreViewFromQuery(["table", "graph"])).toBe("table");
    expect(exploreViewFromQuery("constructor")).toBe("globe");
    expect(exploreViewFromQuery("")).toBe("globe");
    expect(exploreViewFromQuery(null)).toBe("globe");
    expect(exploreViewFromQuery(undefined)).toBe("globe");
  });
});

describe("explore object query", () => {
  it("resolves only ids the shipped model carries", () => {
    expect(objectIdFromQuery("doc-1", model.nodes)).toBe("doc-1");
    expect(objectIdFromQuery(["field-1"], model.nodes)).toBe("field-1");
    expect(objectIdFromQuery("doc-that-never-existed", model.nodes)).toBeNull();
    expect(objectIdFromQuery("constructor", model.nodes)).toBeNull();
    expect(objectIdFromQuery("", model.nodes)).toBeNull();
    expect(objectIdFromQuery(null, model.nodes)).toBeNull();
  });
});

describe("preview object", () => {
  it("is the same id the spotlight previews and the canvas focuses first", () => {
    // A field before the filings, regardless of placement order.
    expect(previewObjectId(model, layout)).toBe("field-1");
  });

  it("falls back to the first drawn object when the composition has no field", () => {
    const onlyDocs = { nodes: [node("doc-1", "Document"), node("doc-2", "Document")] } as unknown as VisualWorldModel;
    expect(previewObjectId(onlyDocs, layout)).toBe("doc-1");
  });
});

describe("selection URL sync", () => {
  const url = (search: string) => new URL(`https://tavonel.com/explore${search}`);

  it("writes object and evidence, deletes them when cleared, and leaves other params alone", () => {
    const both = applySelectionToUrl(url("?act=world&question=2"), { objectId: "field-1", evidenceId: "region-field-1" });
    expect(both.searchParams.get("act")).toBe("world");
    expect(both.searchParams.get("question")).toBe("2");
    expect(both.searchParams.get("object")).toBe("field-1");
    expect(both.searchParams.get("evidence")).toBe("region-field-1");
    const cleared = applySelectionToUrl(both, { objectId: null, evidenceId: null });
    expect(cleared.searchParams.has("object")).toBe(false);
    expect(cleared.searchParams.has("evidence")).toBe(false);
    expect(cleared.searchParams.get("act")).toBe("world");
  });

  it("omits the default Globe view and writes Graph/Table explicitly", () => {
    expect(applySelectionToUrl(url("?view=table"), { view: "globe" }).searchParams.has("view")).toBe(false);
    expect(applySelectionToUrl(url("?act=world"), { view: "table" }).searchParams.get("view")).toBe("table");
    expect(applySelectionToUrl(url("?act=world"), { view: "graph" }).searchParams.get("view")).toBe("graph");
  });
});

describe("shared selection store", () => {
  it("holds one snapshot all views read and only notifies when something changes", () => {
    const store = createExploreSelectionStore({ selectedId: null, evidenceId: "region-1", view: "globe" });
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    store.setState({ selectedId: "field-1" });
    store.setState({ selectedId: "field-1" });
    expect(notifications).toBe(1);
    expect(store.getState()).toEqual({ selectedId: "field-1", evidenceId: "region-1", view: "globe" });
    store.setState({ view: "table", evidenceId: "region-2" });
    expect(notifications).toBe(2);
    expect(store.getState()).toEqual({ selectedId: "field-1", evidenceId: "region-2", view: "table" });
    unsubscribe();
    store.setState({ selectedId: "doc-1" });
    expect(notifications).toBe(2);
  });
});
