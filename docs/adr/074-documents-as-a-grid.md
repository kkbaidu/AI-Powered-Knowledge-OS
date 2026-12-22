# ADR-074: Documents as a grid

- Status: accepted
- Builds on: [ADR-022](022-web-documents.md), [ADR-073](073-opening-a-document-from-its-list.md)

## Context

A workspace showed its documents only as a list: one row per file, with the name, kind, size,
status and buttons. That is good for comparing details. It is slower for picking out one file
by its type, for example the one spreadsheet among ten PDFs. People asked to switch between a
list and a grid, as in Drive or Finder. ADR-073 had just made a document open from the list,
so the grid had to open documents too.

## Decision

- **A switch on the count line, not in the bar.** Two icon buttons, list and grid, sit at the
  right of "Private · 3 documents", next to the files they arrange. In the workspace bar, beside
  Add files and Settings, they cut the workspace's name to "M…" on a phone. They look like the
  rail's view switch, so they read as the same kind of control. They are `aria-pressed` buttons
  with names ("Show as a grid"), and they appear only once there are documents to arrange.
- **The choice is remembered in this browser** (`localStorage`, `atlas.documentsLayout`) and is
  the same in every workspace. Anything stored that isn't "grid" reads as the list, which was
  how things looked before. It isn't in the address: how a page is arranged is the reader's
  preference, so a shared link opens the way the person who opens it likes to see it.
- **A tile shows what a row shows, arranged differently.** The row and the tile are built from
  the same parts (the name, its details, notes, status and the buttons for dates, download and
  delete), so the two views can't drift apart. The tile's face is a large file icon with its
  kind ("PDF", "Word"), so its details line leaves the kind out instead of saying it twice. The
  name gets two lines: long file names are common, and the end of a name often tells two
  versions apart.
- **The whole tile opens the document.** The name's button is stretched over the tile with an
  `::after`, and the tile's buttons sit above it. There is one button for screen readers and
  keyboards, the focus ring goes round the whole tile, and a document that isn't ready yet isn't
  clickable, as in the list.
- **Hairline-bordered tiles, the one exception to "no cards".** DESIGN.md divides with hairlines,
  not boxes, but a grid of files is read as objects. Tiles stay flat, with a hairline border and
  no shadow.
- **No press scale on a tile.** The app scales every button to 0.97 while it is pressed. On a
  stretched button, that transform makes the button the box its `::after` fills, so the
  tile-wide target shrinks to the name between press and release, and the click lands on the
  tile, not the button. Pressing darkens the face instead.

## Known limitations

- **No previews.** The face shows the kind of file, not its first page. A real thumbnail would
  mean downloading and drawing each file, at up to 20 MB each, on every visit to the list. The
  right way is a thumbnail the worker makes once while it reads the file.
- **Files being uploaded stay rows.** They last seconds and have no kind or size yet.
- **One preference per browser,** not per person: it doesn't follow someone to another
  computer.

## Interview notes

- **Why a stretched button and not an `onClick` on the tile?** A clickable `<li>` isn't a control:
  the keyboard can't reach it and a screen reader doesn't name it. Adding a role and a tab stop
  would duplicate the name's button. One real button covering the tile keeps one control.
- **What went wrong on the way?** Clicking the tile's face did nothing. The click arrived on the
  `<li>`, not the button: pressing scaled the button, the transform shrank its `::after` to the
  button's own box, so press and release fell on different elements and the browser sent the
  click to the element holding both. Found by recording each click's target in the browser,
  not by reading the CSS.
- **Why `localStorage` and not the address or the server?** It's a display preference with no
  meaning to anyone else. In the address, a shared link would force the sender's layout on the
  reader. On the server, it would need a table, an endpoint and a migration for one bit.
