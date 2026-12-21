"use client";

/*
  Globe / Graph / Table: one composition, three explicit readings (audit X-02, X-12).

  A real segmented control of pressed buttons rather than a pair of hidden toggles, so the
  current view is announced and the same selection is carried across all three. Globe stays
  offered at every width; Change offers Graph and Table because it has no globe layer.
*/

import { EXPLORE_VIEWS, type ExploreView } from "@/lib/explore-selection";
import styles from "./explore-stage.module.css";

const VIEW_LABEL: Record<ExploreView, string> = {
  globe: "Globe",
  graph: "Graph",
  table: "Table",
};

export default function ExploreViewSwitch({
  value,
  onChange,
  views = EXPLORE_VIEWS,
}: {
  value: ExploreView;
  onChange: (view: ExploreView) => void;
  views?: readonly ExploreView[];
}) {
  return (
    <div className={styles.viewSwitch} role="group" aria-label="World view" data-explore-view-switch="">
      {views.map((view) => (
        <button
          key={view}
          type="button"
          aria-pressed={value === view}
          data-view-option={view}
          onClick={() => onChange(view)}
        >
          {VIEW_LABEL[view]}
        </button>
      ))}
    </div>
  );
}
