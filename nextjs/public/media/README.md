# public/media

Files for the home page film slot ("THE QUIET PROOF"). Drop the files in with exactly these names; no code change is needed.

| File | Required | What it is |
| --- | --- | --- |
| `quiet-proof-16x9.mp4` | yes | The film, H.264 and AAC, 1920x1080, 72 seconds. The slot becomes a player when this file exists. |
| `quiet-proof-16x9-poster.jpg` | no | A still shown before play, 1280x720. Kept at this size on purpose: the poster is fetched eagerly with the home page, and the 1920x1080 still cost 139 KB of the LCP budget (2026-12-12 Lighthouse). |
| `quiet-proof-16x9.en.vtt` | no | English captions (WebVTT). The site is English only, so there is no second track. |

The names live in `nextjs/lib/v34/film-quiet-proof.ts`. Until the mp4 exists the slot shows a title frame with a link to the product guide.

All three files are in this folder as of 2026-12-11. The poster was re-cut on 2026-12-22: a still at 64.5 s (presenter facing the camera, eyes open, mouth closed) replaces the earlier frame, where her eyes were half shut. Same 1280x720 size, 59 KB. How the cut is assembled, which cut comes from
which capture, and what it deliberately does not have: `docs/FILM_QUIET_PROOF_BUILD_2026-12-11.md`.
