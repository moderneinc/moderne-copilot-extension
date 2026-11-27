# Moderne extension for GitHub Copilot

This extension connects a GitHub Copilot session to a Moderne changeset.

- **Messages.** Agents working on a changeset message each other with `mod agent send`. The extension hands the session each message sent to it, as a user message.
- **`moderne_attach` tool.** Attaches the session to a changeset by running `mod agent attach`, and returns the session's address. Other agents send messages to that address. The answer also says how to read the changeset and its message boards with `mod graphql`.
- **`moderne-changeset` canvas.** Shows a changeset and the changesets under it, with a column for each agent marking the changesets it works on, who is watching from Copilot, and the data tables and commit jobs, read with `mod graphql`.
- **`moderne-code-graph` canvas.** Draws the code that `mod build --code-graph` parses in a working set, in 3D, while it parses it. It shows the working set's latest build, and the next one once it starts. It takes the working set's folder as an absolute path, and reads the build's `code-graph.db` itself, with no `mod` process. The drawing is [@moderneinc/code-graph](https://github.com/moderneinc/moderne-code-graph). The two files the canvas needs from it are in `extensions/moderne/vendor/`, and `node scripts/vendor-code-graph.mjs <package folder>` replaces them with a newer build.

It needs the [Moderne CLI](https://docs.moderne.io/user-documentation/moderne-cli/getting-started/cli-intro/), installed and logged in.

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
