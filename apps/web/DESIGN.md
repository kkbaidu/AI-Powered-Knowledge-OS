---
name: Atlas
description: The familiar chat layout, finished to the standard of Claude.ai and Vercel. Monochrome, hairline-divided, one type family, light and dark from the OS.
colors:
  sheet: "#ffffff"
  rail: "#fafafa"
  subtle: "#f4f4f4"
  hover: "#ededed"
  hairline: "#ebebeb"
  hairline-strong: "#dcdcdc"
  ink: "#0a0a0a"
  ink-secondary: "#404040"
  muted: "#6f6f6f"
  faint: "#8f8f8f"
  primary: "#0a0a0a"
  on-primary: "#ffffff"
  danger: "#d4292f"
  danger-surface: "#fdf1f1"
  sheet-dark: "#0a0a0a"
  rail-dark: "#0f0f0f"
  ink-dark: "#ededed"
  muted-dark: "#a0a0a0"
typography:
  display:
    fontFamily: Geist
    fontSize: 2rem
    fontWeight: 600
    lineHeight: 1.15
    letterSpacing: -0.035em
  title:
    fontFamily: Geist
    fontSize: 1.5rem
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: -0.03em
  answer:
    fontFamily: Geist
    fontSize: 1rem
    fontWeight: 400
    lineHeight: 1.72
  body:
    fontFamily: Geist
    fontSize: 0.93rem
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: Geist
    fontSize: 0.75rem
    fontWeight: 500
    lineHeight: 1.4
  code:
    fontFamily: Geist Mono
    fontSize: 0.84rem
    fontWeight: 400
    lineHeight: 1.65
  numeral:
    fontFamily: Geist Mono
    fontSize: 0.68rem
    fontWeight: 500
    lineHeight: 1
rounded:
  xs: 5px
  sm: 8px
  md: 12px
  lg: 20px
  full: 9999px
spacing:
  rail: 264px
  sheet: 420px
  measure: 46rem
  bar: 3.5rem
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.sm}"
    height: 2.5rem
    padding: 0 1rem
  send:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.full}"
    size: 2rem
  composer:
    backgroundColor: "{colors.sheet}"
    rounded: "{rounded.lg}"
    padding: 0.8rem 0.6rem 0.6rem 1rem
  question:
    backgroundColor: "{colors.subtle}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: 0.65rem 1rem
  cite:
    backgroundColor: "{colors.hover}"
    textColor: "{colors.ink-secondary}"
    typography: "{typography.numeral}"
    rounded: "{rounded.xs}"
    height: 1.15rem
  cite-selected:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
  source-chip:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.sm}"
    height: 1.9rem
---

# Design System: Atlas

## Overview

**Creative North Star: "The Reading Room."** A quiet, well-lit room where the answer and the document it came from sit side by side. The layout is the category standard on purpose (chosen 2026-12-11, quality bar Claude.ai and Vercel/v0); craft is the differentiator. Calm, precise, serious. Anti-references: playful (gradients, glows, emoji, illustration), blue-tinted generic chat bubbles, everything boxed in cards.

## Colors

Restrained: neutrals carry the whole surface; the only hue is red, and it means an error.

### Neutral
- **Sheet** (#ffffff / dark #0a0a0a): the thread and the source sheet.
- **Rail** (#fafafa / dark #0f0f0f): the conversation rail, one step off the sheet.
- **Subtle** (#f4f4f4): the user's question, code, the passage.
- **Hover** (#ededed): hover and the active conversation; also the resting cite.
- **Hairline** (#ebebeb) and **Hairline strong** (#dcdcdc): every division. Borders, not shadows.
- **Ink** (#0a0a0a), **Ink secondary** (#404040), **Muted** (#6f6f6f, 5:1 on white), **Faint** (#8f8f8f, placeholders only).

### Primary
- **Primary** (#0a0a0a / dark #ededed): send, sign in, the selected citation. Primary is ink, not a colour.

### Named Rules
**The One Hue Rule.** Red appears only for errors and destructive hover. No accent colour; selection is ink.

## Typography

One family, Geist, self-hosted through next/font; Geist Mono only for code and numerals (citation numbers, character count). Tracking tightens as size grows.

### Hierarchy
- **Display** (600, 2rem, 1.15, -0.035em): the empty-conversation greeting, second clause in Muted.
- **Title** (600, 1.5rem): sign-in heading.
- **Answer** (400, 1rem, 1.72): answers; the reading text gets the most room.
- **Body** (400, 0.93rem): UI text, conversation titles (0.89rem).
- **Label** (500, 0.75rem, Muted): date groups, passage label.

## Layout

Three columns on desktop: 264px rail | thread at a 46rem measure | 420px source sheet when a citation is open. Every column starts with a 3.5rem bar under one hairline so the three tops align. An empty conversation centres the greeting and the composer together. Below 860px the rail becomes a drawer and the sheet a bottom sheet; touch targets grow to 44px.

## Elevation & Depth

Flat with tonal layering. Two shadows only: the composer's soft lift (it is the one object you act on) and floating drawers on phones. Everything else divides with hairlines.

## Shapes

Radii step 5 / 8 / 12 / 20px: 5 for citation numerals, 8 for buttons, chips and inputs, 20 for the composer and the question bubble. The send button is a circle.

## Components

- **Composer:** one rounded field; textarea grows with content; a row beneath shows the search scope, the character count past 80%, and the circular send (Stop while streaming).
- **Citation:** a small mono numeral in a Hover tint; selected turns Primary.
- **Grounding:** under a checked answer, a Muted line in the actions row: a check and "Every sentence is in its sources", or "Underlined sentences aren't in their sources", then "· Searched Operations" (up to three names, then a count, all of them in the title). A sentence its sources don't back keeps its Ink but takes a 1.5px dotted Muted underline: a caution, not an error, so never red. While the check runs, "Checking each sentence against its sources…" breathes like the other waiting labels. An answer nothing backs is replaced by "Not found in your documents" (Ink, 500) and a Muted line saying where it searched and what to try; when the AI did write something, "Show what the AI wrote anyway" (quiet text link) reveals it, indented behind a 2px hairline in Ink 2 with every sentence underlined. Its sources row is hidden.
- **Rating:** after Copy in an answer's actions row, a thumbs up and a thumbs down (icon buttons, Muted). Pressed fills the thumb in Ink, never a colour; pressing it again takes the rating back. A thumbs down saves at once, then opens a form inline under the row (never a modal), rising 4px into place over 180ms: "What was wrong with it?" (Ink 2, 500), reasons as radio chips (hairline-strong border, 8px radius; chosen is an Ink border on Hover), an optional note, a Muted line saying admins see the question and answer but not who flagged it, then Send (Primary) and Not now (quiet). Once sent, "Flagged · Out of date" sits beside the thumbs as a quiet text link that reopens the form. On phones every button in the row is 44px.
- **Sources row:** under each answer, one chip per cited source (numeral + document name); opens the sheet. While streaming it lists only the sources the answer has cited so far. When a cited source holds only some rows of a spreadsheet, a Muted line follows: "From part of a long table. For a full list or a total, check the spreadsheet." The line is left out when the answer cites a figure Atlas worked out from every row.
- **Source sheet:** bar with the numeral, document with section, page, then the passage on Subtle, and a full-width secondary button, "Open at page N" (PDF), "Open at slide N", "Open at row N" or "Open in document", with an expand icon. For a figure worked out from a spreadsheet, the passage gives way to the working: what was worked out and its conditions (0.88rem), the result (1.2rem, 600, tabular numerals) or a hairline list with one value per group, then in Muted how many rows it used and what it left out, then the rows as a table.
- **Document viewer:** the source sheet widened (up to 52rem; the answer keeps at least 22rem beside it, the Reading Room). Bar: Back to the passage, numeral, document name (truncated) · workspace in Muted, Download original, Close; Escape steps back, then closes. The body sits on the Rail grey. A PDF is the real page on paper white with a soft offset shadow, under a sticky row: previous, "Page **4** of 12" in tabular numerals, next, and "Back to the passage" when elsewhere; the passage's text is marked in yellow multiplied onto the print. DOCX, Markdown and text are a reading column (40rem, Sheet, 1.75 line height) with section titles as headings and the passage marked in the Mark tint, scrolled to the middle. A table there, and in the source sheet, is a hairline table in a Line border (0.84rem), its cited rows in the Mark tint, scrolling sideways when it's wide. A spreadsheet is its rows as a hairline table in tabular numerals, figures to the right, headings and row numbers fixed while it scrolls, cited rows in the Mark tint, with "Show earlier rows" and "Show later rows" as quiet text links. On phones it takes the whole screen. Opened from the Documents page, it fills the main column instead: Back to the workspace, the name · workspace, and Download in the bar, nothing marked, and a PDF page at most 52rem wide.
- **Conversation rail:** grouped Today / Yesterday / Previous 7 days / Previous 30 days / month; delete fades in on hover or focus.
- **View switch:** Chats / Documents / Agents, plus Audit for roles with audit.read; a segmented control at the top of the rail, one row, each tab as wide as its label.
- **Drop zone:** a quiet dashed hairline box above the list, never a hero; the whole column takes drops and shows a dashed veil while a file is over it. On touch it reads "Choose files to add".
- **Document row:** hairline-divided; file icon, name, then kind · size · time in Muted; status with its icon; download and delete as icon buttons. Failure text in Danger under the name, saying what to do. A ready document's name opens it in the document viewer (ADR-073): it looks like the name, with a faint underline on hover; one that isn't ready says why under the name, in Muted.
- **Layout switch:** at the right of a workspace's count line ("Private · 3 documents"), two icon buttons, list and grid, in the view switch's style: Hover track, the pressed one Raised with Ink. Shown once there are documents. A preference of this browser, the same in every workspace (ADR-074).
- **Document tile (grid):** tiles in columns at least 10.5rem wide (9.5rem on phones, two across), 0.75rem apart. Each is flat with a hairline border and a 12px radius, never a shadow: the one place the page uses boxes, because a grid of files is read as objects, as in Drive or Finder. Its face is a 16:10 Subtle panel inset 0.3rem, with the file icon at 30px and the kind ("PDF", "Word") in Ink 2 under it; then the name on up to two lines (500), size · time in Muted, any note, then the status and the row's buttons. The whole tile opens a ready document (the name's button stretched over it; the buttons sit above); hover strengthens the border to Hairline strong and the face to Hover, pressing darkens the face, and the focus ring goes round the tile. No press scale: the tile would move between press and release. On phones the status takes its own line over the 44px buttons.
- **Workspace settings:** reached from Settings in the workspace's bar (roles with workspace.manage), with a back button to its documents. Sections divided by hairlines, never cards: Details (name and who can see it, one Save), Members (people in Ink at 500 with the email in Muted, remove as an icon button, then a select of everyone else in the organization and Add), Archive or Restore. Archiving is reversible, so it is a secondary button, not Danger.
- **Google Drive (workspace settings):** a section between Members and Archive, for roles with integration.manage. Not connected: one Muted line on what syncing does, and Connect Google Drive (secondary). Choosing a folder: "Connected as **address**", a trail ("My Drive › Policies", earlier steps as quiet text links, the current one in Ink at 500), then the folders as hairline-divided rows (folder icon, name, chevron; shared drives say so in small Muted type) in a list that scrolls past 18rem, then Sync "Folder" (Primary; never at My Drive itself, so the whole drive is never synced by accident). Syncing: "Syncing **folder** from **address**", then one Muted line in tabular numerals ("12 documents · 2 left out · Synced 6m ago", or "Syncing now"), "What was left out" as a disclosure listing each file with its reason, then Sync now (secondary, with the sync icon), Change folder (quiet) and Disconnect (quiet Danger, confirmed, saying how many documents leave and that the files stay in Drive). A stopped sync is the Danger notice saying what to do, with Connect again. A cancelled connection says nothing: it was the person's choice. In the document list a synced file reads "From Google Drive" in the tag style of agent notes and has no delete button (its place is kept, so download stays in one column).
- **Sign in, sign up and joining:** one centred column (22rem) on the Sheet: mark, Title, one Muted line, fields, one Primary button, then the other way in as an underlined text link in small Muted type. Opened from an invitation link, the heading says what you are joining ("Join Acme"), the line says who invited you as what, and the invited address is filled in. The same column serves checking your email (the address in Ink at 500, and Send the link again as a secondary button), forgetting a password, choosing a new one, a link that no longer works, creating an organization, and accepting an invitation while signed in; "Forgot password?" sits at the right of the Password label, in small Muted type; when the API offers Google, "Continue with Google" comes first, full width, in Google's own button colours (white with a #747775 line, or #131314 with #8e918f in dark) with its four-colour G, then a hairline divider reading "or with email" in small Muted type; when the invitation is for another address, it says both addresses in Ink 2 with them at 500, and offers Switch account. Never a card around it.
- **Organization menu:** the foot of the rail is one button (avatar, organization, role, up-down chevrons). It opens a Raised menu above itself with a hairline border and the float shadow: your email in Muted, your organizations with a check on the current one, then Team, Answer quality (roles with quality.read) and New organization, then Sign out, groups split by hairlines. It rises 4px and fades in over 160ms from its bottom edge.
- **Team:** a page like workspace settings: sections split by hairlines, never cards. Invite people (email, role, Send invite; then a Muted line with a check, the address in Ink, and Copy link at the right), People (avatar, name in Ink at 500 with "(you)" in Muted, email in Muted; the role as a small select only where you could give that role, else Muted text; remove as an icon button), Invitations (address, then role, days left and who invited in Muted; withdraw as an icon button). Roles you could not give are never offered.
- **Answer quality:** reached from the organization menu (roles with quality.read); the rail lists the period (last 7, 30 or 90 days) like the audit filters. A Muted line says nobody is named, then one summary line between hairlines: the numbers in Ink at 600 with tabular numerals, each followed by a Muted label, never metric cards. Two sections divided by hairlines: Flagged answers and Questions your documents couldn't answer. A row is the question in Ink at 500, then facts in Muted (the reason in Ink 2 at 500, the time, how the answer stood against its sources, or times asked and where it searched), the note in quotes in Ink 2, the cited documents with a file icon, and "Show the answer" as a quiet text link revealing the answer on Subtle.
- **Audit row:** hairline-divided under a Muted day heading; one sentence in Ink 2 with the names in Ink at 500 weight, then time and IP in Muted, and the event number in mono at the right edge (the number the chain check names). The check's result sits above the list: intact on Rail with a hairline and a shield; broken as the Danger notice.

## Do's and Don'ts

### Do
- Divide with hairlines; keep surfaces flat.
- Keep motion to state: 120-280ms, ease-out for responses, the drawer curve for panels, reduced-motion respected.
- Gate hover effects behind `(hover: hover) and (pointer: fine)`; press feedback is `scale(0.97)`.

### Don't
- Don't add a brand hue, gradients, glows, or gradient text.
- Don't wrap content in cards; the thread is not a list of boxes.
- Don't animate keyboard-driven actions.
