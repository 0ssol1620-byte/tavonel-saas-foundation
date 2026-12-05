"use client";

import Link from "next/link";
import type { Route } from "next";
import { useEffect, useState } from "react";
import type { ConnectLocale } from "@/lib/connect/consent-locale";
import type { FixtureScenario } from "@/lib/connect/ui-fixture";
import type { ConnectUiPort } from "@/lib/connect/ui-port";
import { UI_COPY } from "./copy";
import { DeviceApproval } from "./device-approval";
import { SampleBadge } from "./parts";
import { ThisComputerPanel } from "./this-computer-panel";
import s from "./connect.module.css";

/**
 * Chooses the port for the connect screens and mounts one of them.
 *
 * `fixture` loads the sample adapter on demand (a separate chunk, so a real page never carries it). `unavailable` is what a
 * page shows until the HTTP adapter for CN-05/CN-06 exists: no screen, no sentence that depends on a feature that has not
 * landed, and a way back. The seam: replace the `unavailable` branch with `createHttpConnectPort(...)` and nothing else changes.
 */
export function ConnectSurface({ mode, scenario, locale, view, initialCode }: {
  mode: "fixture" | "unavailable";
  scenario: FixtureScenario;
  locale: ConnectLocale;
  view: "computer" | "device";
  initialCode?: string;
}) {
  const [port, setPort] = useState<ConnectUiPort | null>(null);

  useEffect(() => {
    if (mode !== "fixture") return;
    let live = true;
    void import("@/lib/connect/ui-fixture").then((module) => { if (live) setPort(module.createFixturePort(scenario)); });
    return () => { live = false; };
  }, [mode, scenario]);

  if (mode === "unavailable") {
    const copy = UI_COPY[locale].unavailable;
    return (
      <section className={s.root} aria-labelledby="cn-unavailable">
        <h2 id="cn-unavailable" className={s.title}>{copy.title}</h2>
        <p>{copy.text}</p>
        <Link className={s.link} href={"/connect/agent" as Route} prefetch={false}>{copy.link}</Link>
      </section>
    );
  }
  if (!port) return <p role="status" className={s.muted}>{UI_COPY[locale].computer.loading}</p>;
  return (
    <div className={s.root}>
      <SampleBadge locale={locale} />
      {view === "device" ? <DeviceApproval port={port} locale={locale} initialCode={initialCode} /> : <ThisComputerPanel port={port} locale={locale} />}
    </div>
  );
}
