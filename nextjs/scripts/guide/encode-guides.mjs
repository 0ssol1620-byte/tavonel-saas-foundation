// Guide videos: encode the recordings into public/guide/, cut a poster from each, rebuild the captions
// from GUIDE-SCRIPTS.json, refresh public/guide/manifest.json and write a local receipt.
//
// Input: raw/<guide>-<variant>.frames/ (JPEG screencast frames) and raw/<guide>-<variant>.beats.json
// (each frame's time and each cue's start, from record-guide.mjs). Output per take: H.264 High, yuv420p,
// 30 fps, no audio, +faststart, CRF 20 (desktop) / 21 (phone), preset slow. The recorded picture
// (desktop 1920x912, phone 780x1280) is padded at the bottom with an empty dark caption bar to the
// player's aspect ratio (desktop 1920x1200 = 1280:800, phone 780x1688 = 390:844). The captions are WebVTT
// and are drawn by the player over that bar (components/guide/guide-media.module.css sizes them), so a
// cue never lies on the UI it describes and no text is burned into the pixels.
//
// Checks (fail closed, exit 1): captions carry no digit and none of the banned words; KO and EN have
// the same cues; every duration is inside its target window; every poster <= 140 KB; every desktop
// MP4 <= DESKTOP_MAX.
//
// DESKTOP_MAX / PHONE_MAX stay at the decimal 3 MB the 2026-11-09 takes were held to (1280x800 Baseline, CRF 30).
// The 2026-11-30 MCP take, 1920x1200 High at CRF 20, measured 2.27 MB, so no cap was re-derived or raised.
//
// manifest.json: every top-level field (sourceRelease, rights, howRecorded, ...) is carried over as a
// person wrote it; only `files` is measured and rewritten, and only for the guides encoded in this run
// (the other guides' entries are carried over untouched).
//
// usage: node nextjs/scripts/guide/encode-guides.mjs
//   GUIDE_WORK     scratch directory holding raw/ from record-guide.mjs (required)
//   GUIDE_ONLY     comma list of guides to encode (default: every guide that has a raw beats log)
//   GUIDE_OUT      where the media and manifest go (default: nextjs/public/guide)
//   GUIDE_RECEIPTS local receipt with absolute paths and digests (default: $GUIDE_WORK/../guide-receipts.json)
//   FILM_FFMPEG    ffmpeg binary with libx264 (required); ffprobe is looked up next to it
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GUIDE_WORK } from "./terminal-replay.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RAW = join(GUIDE_WORK, "raw");
const OUT = process.env.GUIDE_OUT ?? join(HERE, "..", "..", "public", "guide");
const RECEIPTS = process.env.GUIDE_RECEIPTS ?? join(GUIDE_WORK, "..", "guide-receipts.json");
const FFMPEG = process.env.FILM_FFMPEG;
if (!FFMPEG || !existsSync(FFMPEG)) throw new Error(`no ffmpeg at ${FFMPEG ?? "(unset)"}; set FILM_FFMPEG to an ffmpeg binary with libx264`);
const FFPROBE = FFMPEG.replace(/ffmpeg(\.exe)?$/, "ffprobe$1");
if (!existsSync(FFPROBE)) throw new Error(`no ffprobe at ${FFPROBE}`);
const DESKTOP_MAX = 3_000_000; // unchanged from the 2026-11-09 takes: the new 1920x1200 High take measured 2.27 MB, so no re-derivation
const PHONE_MAX = 3_000_000;
const POSTER_MAX = 140 * 1024;
const FPS = 30;
const BAR_COLOR = "0x0d0f12";
const GUIDES = {
  "guide-1-explore": { window: [100, 120], poster: "g1-region" },
  "guide-2-mcp": { window: [60, 100], poster: "g2-config" },
  "guide-3-api": { window: [100, 120], poster: "g3-compare" },
};
const VARIANTS = {
  desktop: { crf: 20, aspect: [1280, 800], max: DESKTOP_MAX },
  phone: { crf: 21, aspect: [390, 844], max: PHONE_MAX },
};
const BANNED = [/\bverified\b/i, /\baccuracy\b/i, /\bSDK\b/, /upload your/i, /coming soon/i];

mkdirSync(OUT, { recursive: true });
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const posix = (p) => p.replace(/\\/g, "/");
const failures = [];
const fail = (message) => { failures.push(message); console.error(`FAIL ${message}`); };

function probe(file) {
  const j = JSON.parse(execFileSync(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,profile,width,height,pix_fmt,r_frame_rate,bit_rate:format=duration", "-of", "json", file], { encoding: "utf8" }));
  const v = j.streams[0];
  return {
    durationSeconds: Number(j.format.duration),
    codec: v.codec_name,
    profile: v.profile,
    pixFmt: v.pix_fmt,
    fps: v.r_frame_rate,
    bitRate: Number(v.bit_rate),
    width: v.width,
    height: v.height,
  };
}
const stamp = (s) => {
  const ms = Math.round(s * 1000);
  return `${String(Math.floor(ms / 60000)).padStart(2, "0")}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
};
const entry = (file, extra = {}) => ({ file, bytes: statSync(join(OUT, file)).size, sha256: sha256(join(OUT, file)), ...extra });

const encoderVersion = execFileSync(FFMPEG, ["-hide_banner", "-version"], { encoding: "utf8" }).split("\n")[0];
const scripts = JSON.parse(readFileSync(join(HERE, "GUIDE-SCRIPTS.json"), "utf8")).guides;
const only = process.env.GUIDE_ONLY ? process.env.GUIDE_ONLY.split(",") : Object.keys(GUIDES);
const files = [];
const takes = [];
for (const [guide, spec] of Object.entries(GUIDES)) {
  if (!only.includes(guide)) continue;
  for (const b of scripts[guide].beats) {
    for (const lang of ["ko", "en"]) {
      if (/\d/.test(b[lang])) fail(`${guide} ${b.id} ${lang} caption carries a digit: ${b[lang]}`);
      for (const word of BANNED) if (word.test(b[lang])) fail(`${guide} ${b.id} ${lang} caption uses ${word}`);
    }
  }
  for (const [variant, v] of Object.entries(VARIANTS)) {
    const name = `${guide}-${variant}`;
    const beatsLog = join(RAW, `${name}.beats.json`);
    if (!existsSync(beatsLog)) { console.error(`skip ${name}: no ${beatsLog}`); continue; }
    const beats = JSON.parse(readFileSync(beatsLog, "utf8"));
    const framesDir = join(RAW, `${name}.frames`);
    const mp4 = join(OUT, `${name}.mp4`);

    // The frames are a variable-rate list (a frame arrives when the page changes); the concat demuxer holds
    // each one until the next arrives, and fps=30 turns that into a constant-rate video.
    const frames = beats.frames;
    const list = [];
    const first = frames.findIndex((f) => f.at >= 0);
    const start = Math.max(0, first - 1); // the frame that was on screen at time 0
    for (let i = start; i < frames.length; i++) {
      const at = Math.max(0, frames[i].at);
      const next = i + 1 < frames.length ? frames[i + 1].at : beats.endSeconds;
      list.push(`file '${posix(join(framesDir, frames[i].file))}'`, `duration ${Math.max(0.001, next - at).toFixed(4)}`);
    }
    list.push(`file '${posix(join(framesDir, frames[frames.length - 1].file))}'`); // concat ignores the last duration
    const listFile = join(RAW, `${name}.frames.txt`);
    writeFileSync(listFile, `${list.join("\n")}\n`);

    const shot = probe(join(framesDir, frames[Math.floor(frames.length / 2)].file));
    if (shot.width !== beats.frame.width || shot.height !== beats.frame.height) { fail(`${name}: frames are ${shot.width}x${shot.height}, recorded frame size is ${beats.frame.width}x${beats.frame.height}`); continue; }
    const fw = beats.frame.width;
    const finalH = Math.round((fw * v.aspect[1]) / v.aspect[0]);
    let crf = v.crf;
    for (;;) {
      execFileSync(FFMPEG, [
        "-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", listFile,
        "-vf", `fps=${FPS},scale=in_range=full:out_range=limited:flags=lanczos,format=yuv420p,pad=${fw}:${finalH}:0:0:color=${BAR_COLOR}`,
        "-c:v", "libx264", "-profile:v", "high", "-preset", "slow", "-crf", String(crf), "-r", String(FPS),
        "-t", beats.endSeconds.toFixed(3), "-movflags", "+faststart", "-an", mp4,
      ]);
      if (statSync(mp4).size <= v.max || crf >= v.crf + 6) break;
      crf += 1;
    }
    const info = probe(mp4);
    if (info.codec !== "h264" || info.profile !== "High" || info.pixFmt !== "yuv420p") fail(`${name} is ${info.codec} ${info.profile} ${info.pixFmt}`);
    if (info.durationSeconds < spec.window[0] || info.durationSeconds > spec.window[1]) fail(`${name} runs ${info.durationSeconds}s, outside ${spec.window.join("-")}s`);
    if (statSync(mp4).size > v.max) fail(`${name} is ${statSync(mp4).size} bytes, over ${v.max} bytes`);
    if (Math.abs(info.width / info.height - v.aspect[0] / v.aspect[1]) > 0.002) fail(`${name} is ${info.width}x${info.height}, not ${v.aspect.join(":")}`);

    const cue = beats.cues.find((c) => c.id === spec.poster);
    const at = Math.max(cue.start, cue.end - 0.8);
    const poster = join(OUT, `${name}.jpg`);
    let q = 2;
    for (;;) {
      execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-ss", at.toFixed(2), "-i", mp4, "-frames:v", "1", "-q:v", String(q), poster]);
      if (statSync(poster).size <= POSTER_MAX || q >= 31) break;
      q += 1;
    }
    if (statSync(poster).size > POSTER_MAX) fail(`${name}.jpg is ${statSync(poster).size} bytes`);

    // Captions are rebuilt from the recorder's logged cue times and the final GUIDE-SCRIPTS.json,
    // so a wording fix after recording needs no re-recording (timing is the recorder's, text is the script's).
    const text = new Map(scripts[guide].beats.map((b) => [b.id, b]));
    const cues = {};
    for (const lang of ["ko", "en"]) {
      const body = beats.cues.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(Math.min(c.end, info.durationSeconds))}\n${text.get(c.id)[lang]}\n`).join("\n");
      writeFileSync(join(OUT, `${name}.${lang}.vtt`), `WEBVTT\n\n${body}`);
      cues[lang] = (body.match(/-->/g) ?? []).length;
    }
    if (cues.ko !== cues.en || cues.en !== beats.cues.length) fail(`${name} cue counts differ`);

    files.push(
      entry(`${name}.en.vtt`, { cues: cues.en }),
      entry(`${name}.jpg`),
      entry(`${name}.ko.vtt`, { cues: cues.ko }),
      entry(`${name}.mp4`, {
        guide,
        variant,
        width: info.width,
        height: info.height,
        durationSeconds: Math.round(info.durationSeconds * 100) / 100,
        codec: `H.264 ${info.profile} (libx264 crf ${crf}), ${info.pixFmt}, ${FPS} fps, no audio`,
        recordedAt: beats.startedAt,
      }),
    );
    takes.push({
      name,
      crf,
      probe: info,
      poster: { frameAtSeconds: Number(at.toFixed(2)), jpegQ: q, cue: spec.poster },
      frames: { count: frames.length, directory: posix(framesDir), format: "JPEG q95 (Chrome Page.startScreencast)", listSha256: sha256(listFile) },
      recording: { startedAt: beats.startedAt, endSeconds: beats.endSeconds, viewport: beats.viewport, deviceScaleFactor: beats.deviceScaleFactor, frame: beats.frame, playwright: beats.playwright, beatsLog: posix(beatsLog), beatsLogSha256: sha256(beatsLog) },
    });
    console.log(`${name}: ${info.width}x${info.height} ${info.durationSeconds}s ${statSync(mp4).size} B crf ${crf}; poster ${statSync(poster).size} B q ${q}`);
  }
}

const manifestPath = join(OUT, "manifest.json");
const previous = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
const encoded = new Set(files.map((f) => f.file));
const carried = (previous.files ?? []).filter((f) => !encoded.has(f.file));
const merged = [...carried, ...files].sort((a, b) => a.file.localeCompare(b.file));
writeFileSync(manifestPath, `${JSON.stringify({ ...previous, files: merged }, null, 2)}\n`);

const receipt = (f) => ({ path: posix(join(HERE, f)), sha256: sha256(join(HERE, f)) });
writeFileSync(RECEIPTS, `${JSON.stringify({
  schema: "tavonel.guide-video-receipts.v2",
  generatedAt: new Date().toISOString(),
  out: posix(OUT),
  manifest: { path: posix(manifestPath), sha256: sha256(manifestPath) },
  encoder: { binary: posix(FFMPEG), version: encoderVersion, sha256: sha256(FFMPEG) },
  terminalCaptures: { mcp: receipt("terminal/mcp.json"), api: receipt("terminal/api.json") },
  scripts: ["GUIDE-SCRIPTS.json", "record-guide.mjs", "capture-terminal.mjs", "terminal-replay.mjs", "encode-guides.mjs"].map(receipt),
  files,
  takes,
  checks: { failures },
}, null, 2)}\n`);
console.log(`${files.length} files -> ${posix(OUT)}; receipt ${posix(RECEIPTS)}; ${failures.length} failures`);
if (failures.length) process.exit(1);
