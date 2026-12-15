"use client";

import { useEffect, useState } from "react";
import { loadSwitchOptions, switchWorkspace, SWITCH_COPY, type SwitchOption, type SwitchOptions } from "@/lib/workspace-switch";

type ViewProps = {
  options: SwitchOptions | null;
  selected: string;
  busy: boolean;
  error: string | null;
  onSelect: (workspaceKey: string) => void;
  onSwitch: () => void;
};

/** Nothing until the list is read, and nothing when the person has no other workspace. */
export function WorkspaceSwitchView({ options, selected, busy, error, onSelect, onSwitch }: ViewProps) {
  if (options === null) return null;
  if (!options.ok) return <p className="notice static">{SWITCH_COPY.listFailed}</p>;
  if (options.options.length === 0) return null;
  return (
    <div className="notice static">
      <p><strong>{SWITCH_COPY.heading}</strong> {SWITCH_COPY.body}</p>
      <label>{SWITCH_COPY.field}{" "}
        <select value={selected} disabled={busy} onChange={(event) => onSelect(event.target.value)}>
          {options.options.map((item: SwitchOption) => <option key={item.workspaceKey} value={item.workspaceKey}>{item.label}</option>)}
        </select>
      </label>{" "}
      <button type="button" disabled={busy || selected === ""} onClick={onSwitch}>{busy ? SWITCH_COPY.working : SWITCH_COPY.button}</button>
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}

/** Shown beside a 404 from a collection load: offers the person's other active workspaces. */
export default function WorkspaceSwitchNotice({ token, reload = () => window.location.reload() }: { token: string; reload?: () => void }) {
  const [options, setOptions] = useState<SwitchOptions | null>(null);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void loadSwitchOptions(token).then((result) => {
      if (!live) return;
      setOptions(result);
      if (result.ok) setSelected(result.options[0]?.workspaceKey ?? "");
    });
    return () => { live = false; };
  }, [token]);

  const onSwitch = async () => {
    setBusy(true);
    setError(null);
    const result = await switchWorkspace(token, selected, reload);
    if (!result.ok) { setError(result.sentence); setBusy(false); }
  };
  return <WorkspaceSwitchView options={options} selected={selected} busy={busy} error={error} onSelect={setSelected} onSwitch={() => void onSwitch()} />;
}
