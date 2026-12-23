# THE QUIET PROOF — how this cut was built (2026-12-11)

> 2026-12-23: this cut is retired. The three `quiet-proof-16x9.*` files were removed from
> `nextjs/public/media/`; recover them with
> `git checkout e4f0541b -- "nextjs/public/media/quiet-proof-16x9*"`. The record below is kept as written.

The film in `nextjs/public/media/quiet-proof-16x9.mp4` is 72.000 s, 1920x1080, 24 fps, H.264 High + AAC
48 kHz stereo, faststart. 1,728 frames, cut to the frame table in
`deliverables/tavonel-director-bible-and-corpus-v2-2026-12-10.md` §5-1. The narration is
`deliverables/quiet_proof_assets/audio/narration_full_72s_-16LUFS.wav` (-16 LUFS, TP -1.5 dBTP).

## Cut table

| Cut | Frames | What is on screen | Where the picture comes from |
| ---: | ---: | --- | --- |
| 01 | 84 | Actor, medium shot | `quiet_proof_assets/actor/cut01_actor_1080p_24fps.mp4` (RunPod Wan 2.1 I2V + InfiniteTalk, SeedVR2 upscale) |
| 02 | 72 | Actor, same camera | `quiet_proof_assets/actor/cut02_actor_1080p_24fps.mp4` |
| 03 | 84 | World Studio, slow push-in | Real screen still `quiet_proof_assets/screen/stills/world_studio_active_overview.jpg`, 1.000 → 1.055 push |
| 04 | 96 | Use with AI: one MCP URL, read-only | Live capture of `/workspace/use-with-ai` on tavonel.com (Chrome, headless CDP, 1920x1080) |
| 05 | 96 | Preflight: 2 files staged, estimate $3.20 / max $4.80 | Live capture of the workspace preflight panel (two 40-page SEC slices staged) |
| 06 | 84 | The same panel scrolled to the decision ("never charged above the maximum") and Upload & compile | same take as 05, frames 96-179 |
| 07 | 132 | Pages landing into three stacks | Rendered motion, `work/qpbuild/motion.py` (PIL), cut 07 |
| 08 | 144 | Answer → page 4 → bounding box → zoom | `quiet_proof_assets/screen/cut08_citation_bbox_1920x1080_24fps.mp4` (live `/explore` capture) |
| 09 | 108 | 46 sources, 13 need review, "review required before reading can continue" | Live capture of `/workspace` → Knowledge |
| 10 | 156 | Your World, drawn: 936 objects, 683 relations | `quiet_proof_assets/screen/cut10_world_graph_1920x1080_24fps.mp4` |
| 11 | 110 | Review record typed → Activate reviewed candidate | `quiet_proof_assets/screen/cut11_activate_1920x1080_24fps.mp4` |
| 12 | 173 | A prepared answer with the page attached (page 4 highlighted) | Live capture of `/explore` (public sample) |
| 13 | 101 | Two compiles compared: 27 → 35 objects, +8 new, +9 relations | Live capture of `/demo` (labelled PUBLIC SAMPLE · SYNTHETIC DATA on screen) |
| 14 | 96 | "Tables and formulas are not read as structure yet." / "One file: up to 80 pages, 25 MB." | Rendered motion, cut 14 |
| 15 | 120 | Actor, closed-mouth smile | `quiet_proof_assets/actor/cut15_actor_1080p_24fps.mp4` |
| 16 | 72 | Endcard: TAVONEL, "50 pages free. No card.", tavonel.com, AI-actor credit | Rendered motion, cut 16 |

## What this cut does not have

- **Cuts 04-06 and 12-13 are live captures of the public product, but not of the agent chat.** The MCP
  preflight card that an agent shows in a chat has no web surface of its own; cut 05/06 therefore show the
  workspace's own preflight, which states the same numbers (`Estimated`, `Maximum`) before anything runs.
  Cut 09 shows the review queue rather than a side-by-side contradiction; the contradiction review screen
  needs a held candidate to be open in a signed-in session.
- **Colour grade, grain and vignette from bible §1-4/§1-6 are not applied.** The product screens keep their
  own white point; the actor cuts are as delivered by the RunPod pipeline.
- **No Korean subtitle track.** The English WebVTT (`quiet-proof-16x9.en.vtt`) is cut to the narration's own
  measured speech times (`quiet_proof_assets/audio/tts_report.json`).
- The mouth detail of the actor's three cuts is the known limit of the InfiniteTalk takes (see
  `deliverables/quiet_proof_assets/REPORT.md` §6).

## Rebuild

`work/qpbuild/build.sh` (this repository's copy is the same script) normalises every segment to 1920x1080 /
24 fps / yuv420p, asserts each segment's frame count, concatenates, and muxes the narration. The screen
captures were taken with Chrome's DevTools protocol at a 1920x1080 viewport, one screenshot per frame at a
fixed scroll position, then encoded at 24 fps; the motion cuts are rendered frame by frame with PIL.

## The player's one control

The film slot first shipped a native `<video controls>` that nothing ever exercised, because the file did
not exist. With the file in place the V34 keyboard walk found what the native chrome does: play, timeline,
mute and fullscreen are four focus stops that resolve to the same host element, which the walk reports as a
keyboard trap, and the host carries no focus ring the page can style. The slot now renders the picture
inert and one real `Play the film` button (labelled, 44px, its own ring) that starts and pauses it; the
element still has `preload="none"`, no autoplay, no loop, no mute, and the English captions track.
