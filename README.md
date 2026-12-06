# Moderne for GitHub Copilot

A Copilot plugin that sets up [Moderne](https://docs.moderne.io) for a GitHub organization and lets Copilot drive it. Moderne builds a lossless semantic tree (LST) of each repository, then searches and changes code across all of them at once. The plugin works in the GitHub Copilot app and in Copilot CLI.

## What it does

Ask Copilot to set up Moderne for a GitHub organization. The extension connects to the user's Moderne, signs the Moderne CLI in to it and builds the organization's LSTs on this machine. A canvas draws the code in 3D while Moderne parses it. Ask again to add another organization.

Copilot can then start a `mod copilot chat` session that works toward one goal across every repository. It runs once or on a schedule, such as every 6 hours, in a terminal of its own. Another canvas shows the changeset it works on. Agents on the same changeset can message each other, and the extension hands each message to the Copilot session it was sent to.

| Kind | Name | What it is for |
|---|---|---|
| Tool | `moderne_unbox` | Set up Moderne, or add an organization to it |
| Tool | `moderne_start_session` | Start a `mod copilot chat` session on this machine |
| Tool | `moderne_attach` | Attach this Copilot session to a changeset, so other agents can message it |
| Canvas | `moderne-unbox` | Moderne being set up, step by step, and how to sign in |
| Canvas | `moderne-code-graph` | A build, drawn in 3D as it parses |
| Canvas | `moderne-changeset` | A changeset and the runs and searches under it, with what each changed or found, grouped by kind of change |
| Skill | `unbox-moderne` | When and how Copilot sets up Moderne and starts sessions |
| Skill | `moderne-sessions` | Sessions on the team's own machines, with a container image and a guide for teammates |
| Skill | `moderne-fresh-lsts` | Keeping the LSTs current, on a schedule or on every push |
| Skill | `moderne-changesets` | Answering what a changeset holds and what the agent behind it did |

## Install

The plugin is `moderne`, and this repository is its marketplace.

In the GitHub Copilot app:

1. Open Customize. Choose Add, then Manage marketplaces.
2. Enter `moderneinc/moderne-copilot-extension` and choose Add. Close the dialog.
3. Search Customize for `moderne`. Choose Install on the `moderne` plugin.

Then start a new session and ask Copilot to set up Moderne.

With Copilot CLI:

```sh
copilot plugin marketplace add moderneinc/moderne-copilot-extension
copilot plugin install moderne@moderne-copilot-extension
```

Copilot CLI loads extensions only with experimental features on. Start it with `copilot --experimental`, or run `/settings experimental on`. The Copilot app needs no setting.

## How setup works

The user picks a Moderne, in a dialog or in the canvas. The list has each Moderne the Moderne CLI has a profile for, with the active profile's first, and a new connection. A new connection takes one of two things, which Copilot never sees:

- A Code Genome Project token, which Moderne gives a new customer. It starts with `cgp_`. The Code Genome Project starts the customer's Moderne the first time, which takes a few minutes. After that it finds the one they have.
- The address of a Moderne the user has, such as `acme.moderne.io`.

Then the extension:

1. Uses the `mod` on this machine, or installs the Moderne CLI from the user's Moderne.
2. Signs the CLI in, unless its sign-in works already. The CLI opens the sign-in page in the browser. A Moderne that the Code Genome Project starts signs people in with their GitHub account.
3. Asks which GitHub organization to build, or whether to add another one. A Moderne that keeps no LSTs from this machine, such as a hosted one, stops here.
4. Builds the organization in the background with `mod publish ~/moderne/<host> --sync-csv github://github.com/<org> --organization <org> --code-graph`. It clones, builds and publishes one repository at a time while the code graph canvas draws it.
5. When the build ends, offers to open Moderne and to start a session, such as "Fix vulnerable dependencies".

Copilot gets a message as each step finishes, so it can tell the user what is happening.

## Sessions

`moderne_start_session` starts `mod copilot chat <working set> --prompt @<file>` toward a goal, in a terminal of its own. That is a new cmux tab when Copilot runs inside cmux. Otherwise it is a Ghostty or Terminal window on macOS, a Windows Terminal or console window on Windows, or the first terminal found on Linux. `MODERNE_TERMINAL` names another program.

With `every`, such as `6h`, the session repeats through Copilot CLI's `/every`. Its prompt asks it to schedule the repeat first and do its first pass at once. Every pass lands in the same changeset, which the `moderne-changeset` canvas shows. The Copilot app lists the session once Settings → Sessions → Show Copilot CLI Sessions is on.

## What it changes on the machine

- A Moderne CLI with profiles gets a profile for this Moderne, which becomes the active one. An older CLI that points at another Moderne is switched only after the user agrees.
- In Copilot's `mcp-config.json`, the hosted Moderne MCP server is pointed at the same Moderne with the CLI's token. If there is none, one named `moderne-saas` is added. Other servers stay as they are.
- Builds run in a working set, `~/moderne/<host>`, with a dash for each dot and colon of the Moderne's host. What `mod` writes under its `.moderne` folder says which organization it built last and whether a build is still running.
- The output of the setup commands and of each build goes to `moderne-unbox/<host>-install.log` and `-publish.log` in the system's temporary folder. Only their owner can read that folder.
- Under the Moderne CLI's home, `~/.moderne/cli` or `MODERNE_CLI_HOME`, `agent/started/<changeset>/` has each session's prompt and script.

The extension keeps no record of its own about a Moderne. The CLI's profiles say which Modernes there are. Files that earlier versions kept under the CLI home's `dx` folder are removed when the extension starts.

Tokens never reach the agent or the logs. The Code Genome Project token stays in the extension's memory until the Moderne is ready, and is never written down.

## Development

The plugin follows [Agent Plugins 1.0](https://github.com/agentplugins/agent-plugins-spec/blob/main/spec/1.0.0.md). `plugin.json` is at the root and the skills are in `skills/`. The extension is in `com.github.copilot/extensions/moderne/`, where Copilot looks for it. `copilot --plugin-dir <this repository>` loads the plugin without installing it.

| File in the extension | What it holds |
|---|---|
| `extension.mjs` | The entry point: messages between agents, `moderne_attach`, and reading Moderne with `mod graphql` |
| `changeset-canvas.mjs`, `changes.mjs` | The changeset canvas, and how it groups a run's changes into kinds |
| `unbox.mjs` | `moderne_unbox` and its canvas |
| `sessions.mjs`, `terminal.mjs` | `moderne_start_session`, and the terminal each session opens |
| `code-graph.mjs` | The code graph canvas |
| `host.mjs` | Finding and running `mod` |
| `canvas-server.mjs` | The loopback server each canvas's page comes from |
| `*.html` | The canvases' pages |
| `no-dashboard-available.svg` | moderne-ui's DevCenter drawing, which the changeset canvas shows until something has run |
| `vendor/` | The code graph drawing, from [@moderneinc/code-graph](https://www.npmjs.com/package/@moderneinc/code-graph) |

It uses these Copilot SDK features:

- `joinSession` with tools, and canvases made with `createCanvas`. A canvas is a page served on loopback, so it runs in the Copilot app's WebKit view.
- `session.send` in immediate mode, to hand a busy agent a message from another agent in its current turn.
- `session.ui.elicitation` for questions. Where the host has no dialogs, the canvas asks instead.
- `session.rpc.canvas.open`, to open a canvas from a tool.
- A canvas action, `selection`, that Copilot calls through `invoke_canvas_action` to read what the user has open in the changeset canvas.
- `session.rpc.mcp.startServer` and `restartServer`, after it changes `mcp-config.json`.

### Tests

```sh
npm test
```

The tests need Node 22 or later. They run the extension against a stub of the Copilot SDK and a stand-in `mod`, so they need neither Copilot nor Moderne. `npm test -- attach canvasServe` runs only the scenarios named. Each run leaves its files in `test/work`. On Windows, the scenarios that rely on POSIX signals or symlinks are skipped.

### Try setup with a stand-in Moderne

`node test/stand-in.mjs <folder>` runs a stand-in for the Code Genome Project and a Moderne on loopback. It prints a Code Genome Project token to give setup, and the `MODERNE_DX_CGP_URL` to start Copilot with. The real `mod` on the PATH builds and publishes to it, and it keeps the LSTs in the folder.

By default it plays a new customer, whose Moderne comes up one step every 8 seconds (`STAND_IN_STEP_MS`). `STAND_IN_DX` plays another:

- `existing`: a Moderne that has LSTs for five repositories already.
- `empty`: a Moderne with no LSTs yet.
- `refuse`: the Code Genome Project can't start a Moderne.

Setup points `mod` at the stand-in, so give Copilot a `MODERNE_CLI_HOME` of its own. The stand-in has no sign-in page, so sign that CLI in first with the `DX` address and `CLI token` the stand-in prints:

```sh
MODERNE_CLI_HOME=<cli home> mod config moderne edit <DX>
printf '%s\n' '<CLI token>' | MODERNE_CLI_HOME=<cli home> mod config moderne login -y --with-token
```

### Update the code graph drawing

`node scripts/vendor-code-graph.mjs <package folder>` copies a newer build of `@moderneinc/code-graph` into `com.github.copilot/extensions/moderne/vendor/`.

## License

The [Moderne Source Available License](LICENSE.md).
