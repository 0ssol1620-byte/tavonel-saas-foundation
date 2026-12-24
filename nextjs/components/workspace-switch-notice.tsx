"use client";

import { useEffect, useRef, useState, type Ref } from "react";
import { loadSwitchOptions, switchWorkspace, SWITCH_COPY, type SwitchOption, type SwitchOptions, type TokenReader } from "@/lib/workspace-switch";

type ViewProps = {
  options: SwitchOptions | null;
  selected: string;
  busy: boolean;
  error: string | null;
  onSelect: (workspaceKey: string) => void;
  onSwitch: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
  /** Standing offer rather than the answer to a 404: neutral wording, and silent when the list cannot be read. */
  ambient?: boolean;
};

/** Nothing until the list is read, and nothing when the person has no other workspace. */
export function WorkspaceSwitchView({ options, selected, busy, error, onSelect, onSwitch, buttonRef, ambient = false }: ViewProps) {
  if (options === null) return null;
  if (!options.ok) return ambient ? null : <p className="notice static" role="status" aria-live="polite">{SWITCH_COPY.listFailed}</p>;
  if (options.options.length === 0) return null;
  return (
    <div className="notice static">
      <p><strong>{ambient ? SWITCH_COPY.ambientHeading : SWITCH_COPY.heading}</strong> {ambient ? SWITCH_COPY.ambientBody : SWITCH_COPY.body}</p>
      <label>{SWITCH_COPY.field}{" "}
        <select value={selected} disabled={busy} onChange={(event) => onSelect(event.target.value)}>
          {options.options.map((item: SwitchOption) => <option key={item.workspaceKey} value={item.workspaceKey}>{item.label}</option>)}
        </select>
      </label>{" "}
      <button ref={buttonRef} type="button" disabled={busy || selected === ""} aria-busy={busy} onClick={onSwitch}>{SWITCH_COPY.button}</button>
      {/* Always present, so a screen reader hears the text when it arrives. */}
      <p role="status" aria-live="polite">{busy ? SWITCH_COPY.working : error}</p>
    </div>
  );
}

/**
  Mounted by the workspace shell (`ambient`) on Home and Knowledge: offers the person's other active workspaces. It holds no token:
  `getToken` is read only while loading the list and when the button is pressed.
*/
export default function WorkspaceSwitchNotice({ getToken, reload = () => window.location.reload(), ambient }: { getToken: TokenReader; reload?: () => void; ambient?: boolean }) {
  const [options, setOptions] = useState<SwitchOptions | null>(null);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  // A caller's inline function changes every render; the latest one is read at use, so the list loads once.
  const readToken = useRef(getToken);
  readToken.current = getToken;

  useEffect(() => {
    let live = true;
    void loadSwitchOptions(() => readToken.current()).then((result) => {
      if (!live) return;
      setOptions(result);
      if (result.ok) setSelected(result.options[0]?.workspaceKey ?? "");
    });
    return () => { live = false; };
  }, []);

  // A disabled button drops focus; after a refusal the control that was pressed gets it back.
  useEffect(() => {
    if (!busy && error) button.current?.focus();
  }, [busy, error]);

  const onSwitch = async () => {
    setBusy(true);
    setError(null);
    const result = await switchWorkspace(() => readToken.current(), selected, reload);
    if (!result.ok) { setError(result.sentence); setBusy(false); }
  };
  return <WorkspaceSwitchView options={options} selected={selected} busy={busy} error={error} onSelect={setSelected} onSwitch={() => void onSwitch()} buttonRef={button} ambient={ambient} />;
}
