# Image markup

Draw on a PNG or JPEG before you send it to an agent.

This is a third-party plugin for [Acorn](https://github.com/jamesmacfie/acorn). It is not bundled
with the app. You install it from a folder, and Acorn asks you to approve it first.

## What it does

Attach an image to an agent turn and the composer draws a chip for it. With this plugin installed,
that chip gains an **Edit** control. Pressing it opens a small editor: a pen, a text tool, six
colours, three widths, undo, redo, and reset.

Apply stores the marked-up image as a new attachment and asks the composer to swap it into the
draft. The agent receives the version you drew on. The original is never modified, and never sent.

Cancel throws the marks away. So does closing the overlay, pressing Escape, or navigating away.
Nothing is saved until you press Apply.

Every other file type keeps the chip Acorn draws for it. Uninstall the plugin and the chip comes
back, with the attachment and the draft untouched.

## What it asks for

One permission: `agents.draftAttachments`. That is a seam the agents plugin publishes, and it does
exactly two things. It reads one unsent image of the task you are looking at, and it stores an
altered copy as a new attachment.

The trust prompt names it, and it names nothing else. This plugin asks for no filesystem access, no
secrets, no network, no ability to run commands, and no Acorn API scopes.

## What it never sees

- Any attachment on a task other than the one you are editing. The capability checks ownership, and
  a refusal says only that the attachment is not editable.
- A file path. Acorn hands over bytes; where they are stored is not something this plugin learns.
- The agents plugin's own routes. A plugin cannot call another plugin's routes, and this one does
  not try.

What you type into a caption stays in the browser frame until it becomes pixels. It is never logged
and never put in an error message.

Built for Acorn plugin API 5 on the `acorn-1` baseline.

## Install

Build it, then point Acorn at the folder:

```sh
pnpm install
pnpm check     # typecheck, tests, build, and the two-runtime bundle check
```

In Acorn, go to **Settings** and then **Plugins**, choose **Local folder**, and pick the `dist`
directory, not the repository root. `dist` is the package: it holds `acorn-plugin.json` and the two
files that manifest names, and nothing else. The root holds `node_modules` and the sources, which an
installed plugin has no use for.

Picking the root gets you `acorn-plugin.json is missing or does not match the plugin manifest
schema`, because the manifest lives in `dist`. `pnpm verify` checks that `dist` is installable, so run
it if the install is refused.

Restart the node. The roster row turns green, and the trust prompt names `agents.draftAttachments`.

The agents plugin has to be installed. This one declares it as a requirement, so without it the
plugin does not load at all, and the roster row says which id was missing.

## Keys

| Key | Does |
| --- | --- |
| `Cmd/Ctrl+Z` | Undo |
| `Cmd/Ctrl+Shift+Z` or `Cmd/Ctrl+Y` | Redo |
| `Cmd/Ctrl+Enter` | With a caption open, add it. Otherwise, Apply. |
| `Escape` | Cancel the caption you are typing. Press it again to close the editor. |

## Limits

- PNG and JPEG. A PNG stays a PNG and a JPEG stays a JPEG, at quality 0.92.
- 10 MiB per stored file, which is the agents store's own ceiling.
- 8,192 pixels a side and 40 megapixels decoded. A heavily compressed PNG can be small on disk and
  far too large in memory, so the editor checks the decoded size before it allocates anything.
- 1,000 marks per image, 20,000 points per stroke, 2,000 characters per caption. Hitting one of
  these refuses the mark and says so. Nothing is silently dropped.

Nothing is resized, converted, or re-compressed to fit a limit. If your image does not fit, the
editor says so and stays open.

## Develop

```sh
pnpm lint      # tsc --noEmit
pnpm test      # vitest: the edit model, the wire guards, the node routes
pnpm build     # dist/node.js and dist/client.js
pnpm verify    # imports the built bundle twice and checks it picked the right runtime
pnpm dev       # both builds in watch mode
```

`pnpm verify` does two things. It confirms `dist` is installable, which is the failure above. Then
the part worth understanding: the manifest names one client file, and Acorn loads it two ways: in a Web Worker to draw the composer preview as a tree, and in an iframe to draw the
editor. `src/client/index.ts` branches on `typeof document`. If that branch is wrong the worker
throws at import time and the slot quietly draws a placeholder, so the check imports the built file
under both conditions and asserts which mount it reached.

Tests run in bare Node. The pieces with awkward logic are the ones that do not need a DOM: history
and caps, coordinate mapping under a scaled canvas, filename suffixes, raster draw order, the wire
guards, and the route handler against a fake capability. The canvas editor and the remote preview
are not unit tested. A stub canvas records that a call happened, not what it drew, so a test against
one would prove the code ran rather than that the pixels are right. The manual pass below is what
covers them.

### Depending on the SDK

`acorn-plugin-sdk` and `acorn-plugin-types` are not on npm. `package.json` resolves both from
`../acorn/packages/`, so this repo expects Acorn checked out beside it. Build those two packages
once in the Acorn repo before installing here:

```sh
cd ../acorn && pnpm --filter acorn-plugin-types build && pnpm --filter acorn-plugin-sdk build
```

Once they are published, replace the two `file:` specifiers with versions.

### Styling the editor

The overlay's CSS uses only tokens the bridge projects onto `:root`, listed as `FRAME_TOKENS` in
Acorn's `client-core/kit/tokens/tokenAxes.ts`. A name outside that set is not an error: the
declaration quietly falls back, so an invented `--surface-hover` looks like it works until you notice
the wrong colour, and a missing `--font-ui` renders the whole editor in the browser's serif default.
Check a new token against that list before using it.

### Layout

```text
src/acorn-plugin.json    the manifest. The build copies it into dist, which is what you install.
src/shared/routes.ts     the two route paths, and their parser. Both halves import it.
src/shared/wire.ts       what the preview hands the editor and gets back, with guards.
src/node/               a route adapter over agents.draftAttachments. No state.
src/client/index.ts      the one branch that picks a runtime.
src/client/preview/      the composer chip, as a tree of Acorn's own components.
src/client/editor/       the overlay: a pure edit model, and the canvas and DOM around it.
```

The editor deliberately contains no Solid. The preview already pulls Solid's universal renderer into
the bundle, and adding the DOM renderer beside it would put two Solid instances in one file to save
a few assignments.

### Manual pass

Automated tests do not cover these, and they are where the bugs are:

1. The pen follows the pointer at all four corners of the image on a Retina display.
2. All three widths are useful on both a phone screenshot and a high-resolution photo.
3. A caption lands where you clicked and stays aligned when you resize the overlay.
4. Escape cancels a caption before it closes the editor.
5. A JPEG with a non-default EXIF rotation exports at the orientation the editor displayed.
6. Disconnecting the node mid-load and mid-upload both recover.
7. A real agent turn visibly contains the image you drew on.

## Design

The brief is `docs/future/agent-attachment-image.md` in the Acorn repo. Read it before changing the
route contract, the wire shapes, or who owns the draft.

Two ownership rules hold the whole thing up:

- This plugin never touches the draft. The draft is client state in the composer, and only the
  composer can prove your attachment still occupies that slot when the result comes back.
- The node half never claims a replacement committed. It stores a candidate and stops. If the
  composer refuses the swap, your original stays and the candidate is collected later.
