"use client";

/*
  One selection store for Globe, Graph and Table (audit X-01..X-05).

  The stage owns one instance per mount and hands it down through context. Every view reads
  `selectedId`, `evidenceId` and `view` from the same snapshot through `useSyncExternalStore`,
  and every view mutates it through the same actions, so selecting an object in any view is the
  same state change everywhere -- and the stage persists that state to the URL query.
*/

import { createContext, useContext, useSyncExternalStore } from "react";
import type { ExploreView } from "@/lib/explore-selection";

export type ExploreSelectionState = {
  selectedId: string | null;
  evidenceId: string;
  view: ExploreView;
};

export type ExploreSelectionActions = {
  /** Select an object in the current view without leaving it. */
  selectObject: (id: string) => void;
  /** Select an object and open its source evidence (World/Change "Open evidence"). */
  openEvidence: (id: string) => void;
  /** Select a source region inside the open object. */
  selectRegion: (regionId: string) => void;
  /** Switch the shared view (Globe / Graph / Table). */
  setView: (view: ExploreView) => void;
};

export type ExploreSelectionStore = {
  getState: () => ExploreSelectionState;
  setState: (patch: Partial<ExploreSelectionState>) => void;
  subscribe: (listener: () => void) => () => void;
};

export function createExploreSelectionStore(initial: ExploreSelectionState): ExploreSelectionStore {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    setState(patch) {
      const next = { ...state, ...patch };
      if (next.selectedId === state.selectedId && next.evidenceId === state.evidenceId && next.view === state.view) return;
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type ExploreSelectionContextValue = {
  store: ExploreSelectionStore;
  actions: ExploreSelectionActions;
};

export const ExploreSelectionContext = createContext<ExploreSelectionContextValue | null>(null);

/*
  A view rendered outside the stage (a server-markup test, a story) still reads the same contract
  from a private empty store rather than throwing. Inside the stage the provider's store is always
  the one every view shares.
*/
const detachedStore = createExploreSelectionStore({ selectedId: null, evidenceId: "", view: "globe" });
const detachedActions: ExploreSelectionActions = {
  selectObject: () => {},
  openEvidence: () => {},
  selectRegion: () => {},
  setView: (view) => detachedStore.setState({ view }),
};
const detachedContext: ExploreSelectionContextValue = { store: detachedStore, actions: detachedActions };

export function useExploreSelection(): ExploreSelectionState & ExploreSelectionActions & { store: ExploreSelectionStore } {
  const context = useContext(ExploreSelectionContext) ?? detachedContext;
  const { store, actions } = context;
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  return { ...state, ...actions, store };
}
