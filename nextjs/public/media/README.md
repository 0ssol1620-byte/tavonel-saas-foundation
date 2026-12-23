# public/media

Files for the home page film slot (the 40-second Tavonel C1 promo). Drop the files in with exactly these names; no code change is needed.

| File | Required | What it is |
| --- | --- | --- |
| `tavonel-c1-promo-v12-final.mp4` | yes | The film, H.264 and AAC, 1280x720, 40 seconds, English narration, with the English subtitles burned in. The slot becomes a player when this file exists. |
| `tavonel-c1-promo-v12-poster.jpg` | no | A still shown before play, 1280x720: the film at 1.5 s (the presenter facing the camera, eyes open, mouth closed). Kept at this size on purpose: the poster is fetched eagerly with the home page, and the earlier 1920x1080 still cost 139 KB of the LCP budget (2026-12-12 Lighthouse). 59 KB. |

The film's English subtitles are burned into the picture, so there is no separate WebVTT track and the slot attaches no `<track>`.

The names live in `nextjs/lib/v34/film-quiet-proof.ts`. Until the mp4 exists the slot shows a title frame with a link to the product guide.

## Earlier cut

The 72-second "THE QUIET PROOF" film (`quiet-proof-16x9.mp4`, `quiet-proof-16x9-poster.jpg`, `quiet-proof-16x9.en.vtt`) is no longer in this folder: the home slot stopped playing it and the files were removed on 2026-12-23. Git history keeps them (they are present at commit `e4f0541b`); its build record is `docs/FILM_QUIET_PROOF_BUILD_2026-12-11.md`.
