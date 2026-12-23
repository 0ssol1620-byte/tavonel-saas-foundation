// Guide videos: run a guide's terminal session for real and keep what it printed.
//
// Every command below is executed by Git Bash in a fresh, empty working directory, with every
// TAVONEL_* variable removed from the environment. The api session has no key. The mcp session
// makes one authenticated, read-only call: its key is handed to the shell as WORKSPACE_KEY, no
// command prints it, and the capture is refused if the key appears anywhere in it. stdout,
// stderr, exit code, start time and wall-clock duration are written to terminal/<session>.json
// (committed next to this file) exactly as captured. The replay page the recorder films is generated from that file and from
// nothing else, so no line of terminal output in the videos is typed by hand.
//
// usage: node nextjs/scripts/guide/capture-terminal.mjs <mcp|api>
//   GUIDE_WORK  scratch directory for the downloads and transcript (required)
//   GUIDE_BASH  the Bash that runs each command (default: bash on PATH; on Windows, Git Bash's bash.exe)
//   GUIDE_API_KEY  a workspace API key, mcp session only (required there; never written anywhere)
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { GUIDE_WORK } from "./terminal-replay.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASH = process.env.GUIDE_BASH ?? "bash";

const INIT = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"guide-recording","version":"1"}}}';
const INITIALIZED = '{"jsonrpc":"2.0","method":"notifications/initialized"}';
const LIST = '{"jsonrpc":"2.0","id":2,"method":"tools/list"}';
const CALL = '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_worlds","arguments":{"limit":3}}}';

// The mcp session's display filter, written into its work directory as show.mjs. It prints the
// fields the video is about and shortens collection ids; it adds nothing the server did not send.
const SHOW = `let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const short = (id) => id.slice(0, 19) + "…";
  for (const m of s.trim().split("\\n").map((l) => JSON.parse(l))) {
    const r = m.result ?? {};
    if (m.error) console.log("error " + JSON.stringify(m.error));
    if (r.serverInfo) console.log("initialize  " + r.serverInfo.name + " " + r.serverInfo.version + "  protocol " + r.protocolVersion);
    if (r.tools) {
      console.log("tools/list  " + r.tools.length + " tools");
      for (const t of r.tools) console.log("  " + t.name.padEnd(18) + (t.annotations.readOnlyHint ? "read-only" : "WRITES"));
    }
    if (r.content) {
      console.log("tools/call  list_worlds  isError=" + r.isError);
      if (r.isError) { console.log(r.content[0].text); process.exitCode = 1; continue; }
      const body = JSON.parse(r.content[0].text);
      console.log("  " + body.code + "  " + body.collections.length + " on this page" + (body.page.nextCursor ? ", more follow" : ""));
      for (const c of body.collections) console.log("  " + short(c.collectionId) + "  revision " + c.revision);
    }
  }
});
`;
const pinCheck = (file, key) =>
  String.raw`test "sha256:$(sha256sum ${file} | cut -d' ' -f1)" = "$(node -p "require('./channel.json').assets.${key}.sha256")" && echo "match: ${file} = channel.json assets.${key}.sha256"`;

const SESSIONS = {
  mcp: [
    "curl -fsS https://tavonel.com/developer/channel.json -o channel.json",
    "curl -fsSO https://tavonel.com/developer/tavonel-mcp.mjs",
    pinCheck("tavonel-mcp.mjs", "mcp"),
    "node tavonel-mcp.mjs --version",
    String.raw`npm pack --silent "$MCP_PACKAGE"`,
    String.raw`npm install --silent --no-audit --no-fund ./tavonel-mcp-0.1.4.tgz && node -p "'installed tavonel-mcp ' + require('./node_modules/tavonel-mcp/package.json').version"`,
    String.raw`cmp tavonel-mcp.mjs node_modules/tavonel-mcp/tavonel-mcp.mjs && echo "same bytes: the public download and the 0.1.4 package"`,
    "npx --no-install tavonel-mcp < handshake.jsonl | node show.mjs",
    "tail -n 1 call.jsonl",
    String.raw`TAVONEL_API_KEY="$WORKSPACE_KEY" npx --no-install tavonel-mcp < call.jsonl | node show.mjs`,
    String.raw`TAVONEL_API_KEY="$WORKSPACE_KEY" npx --no-install tavonel-mcp --doctor | sed -E 's/(collection-[0-9a-f]{8})[0-9a-f]{24}/\1…/'`,
  ],
  api: [
    "curl -sS -D headers.txt -o sample-world.json https://tavonel.com/reproducibility/sample-world",
    String.raw`grep -i '^content-digest' headers.txt`,
    String.raw`printf 'sha-256=:%s:\n' "$(openssl dgst -sha256 -binary sample-world.json | base64 -w0)"`,
    String.raw`test "$(grep -i '^content-digest' headers.txt | tr -d '\r' | cut -d' ' -f2)" = "sha-256=:$(openssl dgst -sha256 -binary sample-world.json | base64 -w0):" && echo "match: Content-Digest = sha-256 of the bytes received"`,
    "curl -fsS https://tavonel.com/developer/channel.json -o channel.json",
    "curl -fsSO https://tavonel.com/developer/tavonel-public-sample.py",
    pinCheck("tavonel-public-sample.py", "recipePublicSample"),
    "py -3.13 -I tavonel-public-sample.py",
    "curl -fsSO https://tavonel.com/developer/tavonel-cli.mjs",
    pinCheck("tavonel-cli.mjs", "cli"),
    "node tavonel-cli.mjs status",
  ],
};

const session = process.argv[2];
const commands = SESSIONS[session];
if (!commands) throw new Error("usage: node capture-terminal.mjs <mcp|api>");

// Downloads are untrusted data: each session gets its own new, empty directory.
const work = join(GUIDE_WORK, "terminal", `work-${session}`);
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("TAVONEL_") && k !== "GUIDE_API_KEY"));
const key = session === "mcp" ? (process.env.GUIDE_API_KEY ?? "").trim() : "";
if (session === "mcp") {
  if (!key) throw new Error("set GUIDE_API_KEY to a workspace API key");
  env.WORKSPACE_KEY = key;
  env.MCP_PACKAGE = join(HERE, "..", "..", "..", "packages", "tavonel-mcp").replace(/\\/g, "/");
  writeFileSync(join(work, "show.mjs"), SHOW);
  writeFileSync(join(work, "handshake.jsonl"), `${INIT}\n${INITIALIZED}\n${LIST}\n`);
  writeFileSync(join(work, "call.jsonl"), `${INIT}\n${INITIALIZED}\n${CALL}\n`);
}

const steps = [];
for (const command of commands) {
  const startedAt = new Date().toISOString();
  const t = performance.now();
  const r = spawnSync(BASH, ["-o", "pipefail", "-c", command], { cwd: work, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const ms = Math.round(performance.now() - t);
  steps.push({ command, startedAt, ms, exitCode: r.status, stdout: r.stdout, stderr: r.stderr });
  process.stderr.write(`[${r.status}] ${ms}ms  ${command.slice(0, 90)}\n`);
}

const capture = {
  schema: "tavonel.guide-terminal-capture.v1",
  session,
  capturedAt: steps[0].startedAt,
  shell: `${BASH} -c <command>`,
  node: process.version,
  environment: session === "mcp"
    ? "fresh empty working directory; every TAVONEL_* variable removed; one workspace API key in WORKSPACE_KEY, never printed"
    : "fresh empty working directory; every TAVONEL_* variable removed; no API key",
  steps,
};
const body = `${JSON.stringify(capture, null, 2)}\n`;
// Fail closed, before anything is written: no key in the capture, and the mcp session has no failed step.
if (key && (body.includes(key) || /tvnl_(live|test)_[A-Za-z0-9]/.test(body))) throw new Error("the capture contains a key; not written");
if (session === "mcp" && (steps.some((s) => s.exitCode !== 0) || /isError=true|API_KEY_MISSING|\bFAIL\b/.test(body))) {
  console.error(steps.filter((s) => s.exitCode !== 0).map((s) => `${s.command}\n${s.stdout}${s.stderr}`).join("\n"));
  throw new Error("an mcp step failed; not written");
}
writeFileSync(join(HERE, "terminal", `${session}.json`), body);
writeFileSync(
  join(GUIDE_WORK, "terminal", `${session}.transcript.txt`),
  steps.map((s) => `$ ${s.command}\n${s.stdout}${s.stderr}`).join(""),
);
console.log(`${session}.json sha256 ${createHash("sha256").update(body).digest("hex")}`);
