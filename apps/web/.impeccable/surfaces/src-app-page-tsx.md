---
version: 1
slug: "src-app-page-tsx"
primary_target: "src/app/page.tsx"
related_targets: ["src/components"]
---

# Surface: Atlas chat app (apps/web)

Scope: sign-in, conversation sidebar, chat thread, composer, source panel. Mode: operate.
Audience and job: see PRODUCT.md (staff checking answers against sources; reviewers judging craft).
Constraints: all current behaviour kept (streaming, stop, citations, delete, session restore, 2,000-char cap); no new dependencies.

## Direction contract

THESIS: The chat layout everyone already knows, finished to Claude.ai / Vercel standard, so the only new thing a visitor notices is that every answer shows its sources. Refuses the vibe-coded default: blue-tinted bubbles, everything in rounded cards, generic spacing.

OWN-WORLD: Monochrome neutrals (white sheet, #fafafa rail, hairline #ebebeb borders, near-black ink and near-black primary), light and dark from the OS setting. Geist for everything, Geist Mono for code and citation numerals. Square-ish 8-12px radii, hairlines over shadows, one soft shadow on the composer only. Red only for errors.

STORY: The visitor sees past conversations grouped by date, asks in a centred composer, watches the answer stream with a calm thinking state, reads numbered citations, sees the answer's sources listed beneath it, opens one and reads the passage beside the answer, copies the answer.

FIRST VIEWPORT: Desktop 1440: 260px rail (mark, org, New chat, dated groups, account at foot) | thread at 720px measure under a hairline title bar | 400px source sheet when open. Empty conversation: greeting and composer centred together in the viewport. Primary action: the composer's send button, bottom of thread.

FORM: canon (the category standard) chosen on the direction page; seed:9b3516961cfa95f3. Quality bar named by the user: Claude.ai, Vercel / v0.

FINISH: "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance"
