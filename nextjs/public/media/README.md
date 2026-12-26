# public/media

Files for the home page film slot: the Tavonel C1 brand film, v13.9.2 (English only). The 28-second hero loop and its poster live here; the full 89-second film is one folder over, in `public/film/`.

| File | Required | What it is |
| --- | --- | --- |
| `tavonel-hero-loop-v13-9-2-28s-en.mp4` | yes | The hero loop: H.264 video only (no audio track), 1920x1080, 16:9, 28 seconds, English subtitles burned in. The slot becomes a player when this file exists. It plays muted on repeat, started by the player only when the visitor allows motion (`prefers-reduced-motion: no-preference`); under reduce the poster shows and no video bytes are fetched. 5,547,535 B. |
| `tavonel-hero-loop-v13-9-2-poster.jpg` | no | A still shown before the loop and while it is paused, 1280x720: the film at 0 s. Kept at this size on purpose: the poster is the page's one high-priority preload, and the source still (1920x1080 PNG, 1.1 MB) would cost LCP budget the way the 1920x1080 poster did before (2026-12-12 Lighthouse). 60,639 B. |

The full film (`tavonel-brand-film-v13-9-2-en.mp4`, H.264 + AAC, 1920x1080, 16:9, 89 seconds, English narration with the English subtitles burned in, 57,390,183 B) is served from `public/film/` at `/film/tavonel-brand-film-v13-9-2-en.mp4`, under the year-long immutable cache header the `/film/:path*` rule already sets. The hero's "Watch the full film" control opens it in a dialog with sound and native controls. It is deliberately not in this folder: everything here is traced into the "/" serverless function (`outputFileTracingIncludes` in `next.config.mjs`), and the 57 MB film would ride along in the bundle.

Both cuts carry their English subtitles burned into the picture, so the slot attaches no separate WebVTT track.

The names live in `nextjs/lib/v34/film-quiet-proof.ts`. Until the loop mp4 exists the slot shows a title frame with a link to the product guide.

## Earlier cuts

- The 40-second Tavonel C1 promo (`tavonel-c1-promo-v12-final.mp4`, `tavonel-c1-promo-v12-poster.jpg`) was removed from this folder on 2026-12-26; git history keeps it (it is present at commit `45804fa`).
- The 72-second "THE QUIET PROOF" film (`quiet-proof-16x9.mp4`, `quiet-proof-16x9-poster.jpg`, `quiet-proof-16x9.en.vtt`) was removed on 2026-12-23; git history keeps it (present at commit `e4f0541b`); its build record is `docs/FILM_QUIET_PROOF_BUILD_2026-12-11.md`.
