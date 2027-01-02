/*
  The supersededBy / freshnessWarning fields of GET /api/v1/world/{id} and POST .../ask, drawn.

  The upload screen promises that "Worlds built from the older file will say so"; this is where
  the World and Ask screens say it. Nothing is drawn unless the server sent a freshness warning.
  Types only from lib/source-replacement: that module also holds server-only reads.
*/
import type { SupersessionNotice } from "@/lib/source-replacement";
import type { PageLocale } from "@/lib/workspace-failure-copy";

const COPY = {
  en: {
    SOURCE_SUPERSEDED: {
      title: "This World uses an older version of a file",
      body: "A newer version replaced at least one of its sources, and a newer active World holds it. What you see here describes the older version.",
      action: "Open the newer World",
    },
    NEWER_SOURCE_VERSION_UPLOADED: {
      title: "A newer version of a source file has been uploaded",
      body: "This World still describes the older version. For current facts, compile the newer file and activate that World.",
      action: "Go to Sources",
    },
    newer: "Newer World",
  },
  ko: {
    SOURCE_SUPERSEDED: {
      title: "이 World는 이전 버전의 파일을 사용합니다",
      body: "소스 중 하나 이상이 새 버전으로 대체되었고, 새 버전을 담은 활성 World가 있습니다. 여기 보이는 내용은 이전 버전 기준입니다.",
      action: "최신 World 열기",
    },
    NEWER_SOURCE_VERSION_UPLOADED: {
      title: "소스 파일의 새 버전이 업로드되었습니다",
      body: "이 World는 아직 이전 버전을 기준으로 합니다. 최신 내용을 보려면 새 파일을 컴파일하고 그 World를 활성화하세요.",
      action: "Sources로 이동",
    },
    newer: "최신 World",
  },
} as const;

/** What the server said, or null: a body without a known warning code draws nothing. */
export function readSupersession(body: unknown): SupersessionNotice | null {
  const { supersededBy, freshnessWarning } = (body ?? {}) as SupersessionNotice;
  const code = freshnessWarning?.code;
  if (code !== "SOURCE_SUPERSEDED" && code !== "NEWER_SOURCE_VERSION_UPLOADED") return null;
  const successor = /^collection-[a-f0-9]{32}$/.test(supersededBy?.collectionId ?? "")
    && /^sha256:[a-f0-9]{64}$/.test(supersededBy?.manifestDigest ?? "") ? supersededBy : undefined;
  return { freshnessWarning, ...(successor ? { supersededBy: successor } : {}) };
}

/** A notice together with the World it was read for, so it is never shown beside another one. */
export type WorldSupersession = { collectionId: string; manifestDigest: string; notice: SupersessionNotice };

/**
 * Ask answers from the active World. The answer's own notice is the newest statement; before
 * there is one, the World read counts only when it was read for that same active revision.
 */
export function askSupersession(
  answer: unknown,
  read: WorldSupersession | null,
  active: { collectionId: string | undefined; manifestDigest: string | undefined },
): SupersessionNotice | null {
  if (!active.collectionId || !active.manifestDigest) return null;
  if (answer) return readSupersession(answer);
  return read?.collectionId === active.collectionId && read.manifestDigest === active.manifestDigest ? read.notice : null;
}

export default function SourceSupersededBanner({ notice, surface, locale }: {
  notice: SupersessionNotice | null;
  surface: "world" | "ask";
  locale: PageLocale;
}) {
  if (!notice?.freshnessWarning) return null;
  const { supersededBy, freshnessWarning } = notice;
  // A viewer who is named no successor gets the Sources route, never a dead "open newer" button.
  const code = supersededBy ? "SOURCE_SUPERSEDED" : "NEWER_SOURCE_VERSION_UPLOADED";
  const copy = COPY[locale][code];
  const href = supersededBy
    ? `/workspace/${surface}?collection=${supersededBy.collectionId}&manifest=${encodeURIComponent(supersededBy.manifestDigest)}`
    : "/workspace/sources";
  return (
    <div className="source-superseded-banner" role="alert" data-code={freshnessWarning.code}>
      <strong>{copy.title}</strong>
      <p>{copy.body}</p>
      {supersededBy ? (
        <small>{COPY[locale].newer}: {supersededBy.collectionId.replace("collection-", "").slice(0, 12)}</small>
      ) : null}
      <a href={href}>{copy.action}</a>
    </div>
  );
}
