"use client";

import { Check, Copy, KeyRound, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { DEVELOPER_SCOPES, type DeveloperScope } from "@/lib/developer-contracts";
import { formatDay } from "@/lib/format";
import { plainScope } from "@/lib/plain-language";
import { failureSentence } from "@/lib/workspace-failure-copy";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";
import ConsumerVerificationPanel from "@/components/consumer-verification-panel";
import { CONNECT_AI_SCOPES } from "@/components/workspace/connect-ai-panel";
import AgentAccessPanel from "@/components/workspace/agent-access-panel";

type ApiKey = {
  keyId: string;
  name: string;
  prefix: string;
  scopes: DeveloperScope[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** Listed from remoteMcpKeys (token_kind mcp), never inferred from the name. */
  remoteMcp?: true;
};

/**
 * The sentence under the inventory when the server read more keys than it lists (`truncated` from
 * GET /api/developer/keys, DEVELOPER_INVENTORY_LIMIT in lib/developer-store.ts). Only an explicit
 * `true` says older keys exist; the server always sends both booleans.
 */
export function olderKeysNote(truncated: unknown): string | null {
  const flags = truncated !== null && typeof truncated === "object" ? truncated as Record<string, unknown> : {};
  if (flags.keys === true && flags.remoteMcpKeys === true) return "Showing the newest 100 keys and the newest 100 remote MCP connections; older ones exist.";
  if (flags.keys === true) return "Showing the newest 100; older keys exist.";
  if (flags.remoteMcpKeys === true) return "Showing the newest 100 remote MCP connections; older ones exist.";
  return null;
}

/**
 * The first line of a key's status. A remote MCP connection's own key lasts an hour; with refresh on
 * (`days` from GET /api/developer/keys, absent when off) it is replaced as the client uses it, so the
 * key's expiry date would say the connection ends when it does not.
 */
export function keyStatusLine(key: Pick<ApiKey, "revokedAt" | "expiresAt" | "remoteMcp">, days: number | null, format: (iso: string) => string): string {
  if (key.revokedAt) return "Revoked";
  if (key.remoteMcp && days !== null) return `Renews while used · up to ${days} days without use`;
  return key.expiresAt ? `Expires ${format(key.expiresAt)}` : "No expiry";
}

async function sessionToken() {
  const client = getSupabaseBrowserClient();
  const { data } = client ? await client.auth.getSession() : { data: { session: null } };
  return data.session?.access_token ?? null;
}

/** The page's in-page confirmation (WO-WS-1), so a revoke never opens a native browser dialog. */
type ConfirmInPage = (message: string, confirmLabel: string) => Promise<boolean>;

export default function DeveloperPanel({ confirm, trial = false }: { confirm: ConfirmInPage; trial?: boolean }) {
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [name, setName] = useState("Local compiler agent");
  const [expiresInDays, setExpiresInDays] = useState("90");
  const [scopes, setScopes] = // A free evaluation's key is read-only, so it starts from the read scopes rather than a set it would be refused.
  const [scopes, setScopes] = useState<DeveloperScope[]>(trial ? [...CONNECT_AI_SCOPES] : ["connections:read", "connections:sync", "documents:intake", "documents:read", "collections:read", "worlds:read", "ask:read"]);
  const [createdToken, setCreatedToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("Reading API key inventory.");
  const [olderNote, setOlderNote] = useState<string | null>(null);
  const [refreshDays, setRefreshDays] = useState<number | null>(null);

  const load = async () => {
    const token = await sessionToken();
    if (!token) {
      setNotice("Session expired. Sign in again before reading developer access.");
      return;
    }
    const response = await fetch("/api/developer/keys", { headers: { authorization: `Bearer ${token}` } });
    const json = await response.json() as { code?: string; keys?: ApiKey[]; remoteMcpKeys?: ApiKey[]; truncated?: unknown; remoteMcpRefreshDays?: unknown };
    if (!response.ok || !Array.isArray(json.keys)) {
      setNotice(`API keys could not be read. ${failureSentence(json.code, response.status)}`);
      return;
    }
    setOlderNote(olderKeysNote(json.truncated));
    setRefreshDays(typeof json.remoteMcpRefreshDays === "number" && json.remoteMcpRefreshDays > 0 ? json.remoteMcpRefreshDays : null);
    // Live remote MCP keys first, read apart from the hand-made ones so neither crowds the other out.
    setKeys([...(json.remoteMcpKeys ?? []).map((key) => ({ ...key, remoteMcp: true as const })), ...json.keys]);
    setNotice(json.keys.length > 0 ? `${json.keys.filter((key) => !key.revokedAt).length} active key(s).` : "No API key has been issued.");
  };

  useEffect(() => { void load(); }, []);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setCreatedToken(null);
    setCopied(false);
    try {
      const token = await sessionToken();
      if (!token) {
        setNotice("Session expired. Sign in again before creating a key.");
        return;
      }
      const response = await fetch("/api/developer/keys", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ name, scopes, expiresInDays: Number(expiresInDays) }),
      });
      const json = await response.json() as { code?: string; key?: ApiKey; token?: string };
      if (!response.ok || !json.key || !json.token) {
        setNotice(`API key was not created. ${failureSentence(json.code, response.status)}`);
        return;
      }
      setKeys((current) => [json.key!, ...(current ?? [])]);
      setCreatedToken(json.token);
      setNotice(`${json.key.name} was created. Its token is visible once in this browser.`);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (key: ApiKey) => {
    if (!(await confirm(`Revoke ${key.name}? Clients using this key will stop immediately.`, "Revoke key"))) return;
    setBusy(true);
    try {
      const token = await sessionToken();
      if (!token) return;
      const response = await fetch(`/api/developer/keys/${key.keyId}`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
      if (!response.ok) {
        const json = await response.json().catch(() => ({})) as { code?: string };
        setNotice(`API key was not revoked. ${failureSentence(json.code, response.status)}`);
        return;
      }
      setKeys((current) => (current ?? []).map((item) => item.keyId === key.keyId ? { ...item, revokedAt: new Date().toISOString() } : item));
      if (createdToken?.includes(key.prefix)) setCreatedToken(null);
      setNotice(`${key.name} was revoked.`);
    } finally {
      setBusy(false);
    }
  };

  const copyToken = async () => {
    if (!createdToken) return;
    await navigator.clipboard.writeText(createdToken);
    setCopied(true);
  };

  return (
    <section className="developer-studio" aria-labelledby="developer-title">
      <header className="studio-heading">
        <div>
          <p className="eyebrow">Developer access</p>
          <h2 id="developer-title">One scope at a time. One plaintext reveal.</h2>
        </div>
        <a href="/api/openapi" target="_blank" rel="noreferrer">OpenAPI 3.1</a>
      </header>
      <p className="connection-notice" role="status">{notice}</p>
      {createdToken ? (
        <div className="token-reveal" role="status">
          <div><strong>Store this token now.</strong><small>Only its SHA-256 digest remains on the server. Reloading this page removes the plaintext.</small></div>
          <code>{createdToken}</code>
          <button type="button" onClick={() => void copyToken()}>{copied ? <Check size={15} /> : <Copy size={15} />}{copied ? "Copied" : "Copy token"}</button>
        </div>
      ) : null}
      <div className="developer-layout">
        <form className="api-key-form" onSubmit={create}>
          <label htmlFor="key-name">Key name</label>
          <input id="key-name" required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} />
          <label htmlFor="key-expiry">Expiry</label>
          <select id="key-expiry" value={expiresInDays} onChange={(event) => setExpiresInDays(event.target.value)}>
            <option value="30">30 days</option>
            <option value="90">90 days</option>
            <option value="180">180 days</option>
            <option value="365">365 days</option>
          </select>
          {/* /api/mcp refuses a key holding any scope outside these five (checkBearer in lib/remote-mcp.ts), so this preset is the one that works there. */}
          <button type="button" className="btn btn-ghost" onClick={() => setScopes([...CONNECT_AI_SCOPES])}>Use MCP read-only scopes</button>
          <fieldset>
            <legend>Scopes</legend>
            {DEVELOPER_SCOPES.map((scope) => (
              <label key={scope}>
                <input type="checkbox" checked={scopes.includes(scope)} onChange={(event) => setScopes((current) => event.target.checked ? [...current, scope] : current.filter((item) => item !== scope))} />
                <span title={scope}>{plainScope(scope)}</span>
              </label>
            ))}
          </fieldset>
          <button type="submit" disabled={busy || !name.trim() || scopes.length === 0}>{busy ? "Hashing and recording..." : "Create scoped key"}</button>
        </form>
        <div className="developer-readout">
          <div className="developer-tools">
            <article><b>CLI</b><code>node tavonel-cli.mjs status</code><a href="/developer/tavonel-cli.mjs" download>Download zero-dependency CLI</a></article>
            <article><b>MCP</b><code>node tavonel-mcp.mjs</code><a href="/developer/tavonel-mcp.mjs" download>Download read-only MCP bridge</a></article>
            <article><b>Source agent</b><code>python tavonel-source-agent.py --help</code><a href="/developer/tavonel-source-agent.py" download>Download local connector agent</a></article>
            <article><b>SDK contract</b><code>Authorization: Bearer tvnl_live_...</code><a href="/developer/README.md" target="_blank" rel="noreferrer">Read setup and safety contract</a></article>
          </div>
          <div className="api-key-list" aria-live="polite">
            {keys === null ? <p className="world-empty">API key inventory has not been read yet.</p> : null}
            {keys?.length === 0 ? <p className="world-empty">Create a least-privilege key for the CLI, agent, or MCP bridge.</p> : null}
            {keys?.map((key) => (
              <article key={key.keyId} data-revoked={key.revokedAt ? "true" : "false"}>
                <KeyRound size={16} aria-hidden="true" />
                <div><strong>{key.name}</strong><small>{key.remoteMcp ? `tvnl_mcp_${key.prefix}_... · remote MCP connection` : `tvnl_live_${key.prefix}_...`} · {key.scopes.map(plainScope).join(" · ")}</small><small>{keyStatusLine(key, refreshDays, (iso) => formatDay(iso) ?? iso)}{key.lastUsedAt ? ` · last used ${formatDay(key.lastUsedAt) ?? key.lastUsedAt}` : " · never used"}</small></div>
                {!key.revokedAt ? <button type="button" className="icon-action" disabled={busy} onClick={() => void revoke(key)} aria-label={`Revoke ${key.name}`}><Trash2 size={15} /></button> : null}
              </article>
            ))}
            {olderNote ? <p className="world-empty">{olderNote}</p> : null}
          </div>
        </div>
      </div>
      <AgentAccessPanel />
      <ConsumerVerificationPanel />
    </section>
  );
}
