"use client";







import "@/app/tavonel-workspace.css";
import { useEffect, useState } from "react";
import { postGoogleViewerLinkRequest } from "@/lib/google-drive-viewer-link-request";
import v34 from "@/components/v34/tokens.module.css";
import styles from "./page.module.css";

export default function GoogleDriveAccessPage() {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("oauth") === "linked") {
      setMessage("Returned from Google. Source access is checked when you request data.");
    }
  }, []);

  async function linkGoogleAccount() {
    setBusy(true);
    setMessage("");
    try {
      const result = await postGoogleViewerLinkRequest("authorize");
      if (!result.ok) {
        setMessage(result.code);
        return;
      }
      if (typeof result.authorizationUrl !== "string") {
        setMessage("GOOGLE_VIEWER_LINK_FAILED");
        return;
      }
      window.location.assign(result.authorizationUrl);
    } catch {
      setMessage("GOOGLE_VIEWER_LINK_FAILED");
    } finally {
      setBusy(false);
    }
  }

  async function unlinkGoogleAccount() {
    setBusy(true);
    setMessage("");
    try {
      const result = await postGoogleViewerLinkRequest("revoke");
      setMessage(result.ok ? "Google Drive identity link removed." : result.code);
    } catch {
      setMessage("GOOGLE_VIEWER_UNLINK_FAILED");
    } finally {
      setBusy(false);
    }
  }

  // D-03: carry the V34 token scope on <main> so the light ground, copy and controls resolve.
  return <main id="main" tabIndex={-1} className={`${v34.site} ${v34.paper} ${styles.page}`}>
    <div className={styles.inner}>
      <h1>Link your Google Drive identity</h1>
      <p>This verifies which Google Drive user you are. TAVONEL reads the Drive user permission ID using the read-only Drive metadata scope.</p>
      <p>This identity link does not create a connector, import files, or store a Google refresh token. Access is denied when this link is missing, revoked, or older than 24 hours.</p>
      <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={busy} onClick={linkGoogleAccount}>Continue to Google and link identity</button>
        <button type="button" className={styles.secondary} disabled={busy} onClick={unlinkGoogleAccount}>Remove my Google Drive identity link</button>
      </div>
      <p className={styles.status} role="status" aria-live="polite">{message}</p>
    </div>
  </main>;
}
