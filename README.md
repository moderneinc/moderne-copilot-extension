# Moderne extension for GitHub Copilot

This extension connects a GitHub Copilot session to a Moderne changeset.

- **Messages.** Agents working on a changeset message each other with `mod agent send`. The extension hands the session each message sent to it, as a user message.
- **`moderne_attach` tool.** Attaches the session to a changeset by running `mod agent attach`, and returns the session's address. Other agents send messages to that address. The answer also says how to read the changeset and its message boards with `mod graphql`.
- **`moderne-changeset` canvas.** Shows a changeset and the changesets under it, with a column for each agent marking the changesets it works on, who is watching from Copilot, and the data tables and commit jobs, read with `mod graphql`.
- **`moderne-install` canvas.** Shows a Moderne DX install as the Moderne M assembling itself: tiles inside the M lock in as repositories are ingested, and the line M draws in while the code search index builds. How much of the M is locked follows the share of repositories ingested, so it reads the same for an install of ten minutes or of days. It reads the install with `mod dx status --json`.

It needs the [Moderne CLI](https://docs.moderne.io/user-documentation/moderne-cli/getting-started/cli-intro/), installed and logged in.

## The install status

`mod dx status --json` does not exist yet: the install canvas is built against the shape below, and the command is the one line `INSTALL_STATUS_ARGS` in `extension.mjs`. The canvas reads the first line of output that is a JSON object with a `phase` it knows, keeps only these fields, and checks each.

```json
{
  "phase": "discovering | ingesting | indexing | ready | failed",
  "reposDone": 164,
  "reposTotal": 380,
  "indexPercent": 42,
  "latest": [{ "repo": "acme/payments-api", "at": "2026-11-20T15:20:00Z" }],
  "startedAt": "2026-11-20T15:00:00Z",
  "url": "https://…",
  "message": "Shown while discovering, or why the install failed."
}
```

`reposTotal` may be null while repositories are still being found. `indexPercent` may be null when the index build cannot say; the canvas then draws the line M in slowly and makes no promise. `latest` is newest first, and the canvas says when none has finished in 30 minutes. `url` is where code search opens once the install is ready. `startedAt` names the install, so the finale plays once: a panel opened after another played it shows the finished M.

## Install

Install it as a Copilot plugin, for the Copilot app and for Copilot sessions you attach to a changeset. This repository is a plugin marketplace with the one plugin, `moderne`:

```sh
copilot plugin marketplace add moderneinc/moderne-copilot-extension
copilot plugin install moderne@moderne-copilot-extension
```

In the Copilot app, add the repository as a marketplace and install `moderne` from it. `copilot plugin install moderneinc/moderne-copilot-extension` also installs it, but Copilot has deprecated installs that skip a marketplace.

`mod` does not install the extension.

The Copilot CLI loads extensions only with experimental features on: start it with `copilot --experimental`, or run `/settings experimental on`.

## Tests

```sh
npm test
```

The tests need Node 22 or later. They run the extension against a stub of the Copilot SDK and a stand-in `mod`, so they need neither Copilot nor Moderne. `npm test -- attach canvasServe` runs only the scenarios named. Each run leaves its files in `test/work`. On Windows, the scenarios that rely on POSIX signals or symlinks are skipped.
