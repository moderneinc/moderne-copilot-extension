# Developing the Moderne plugin for GitHub Copilot

What the plugin holds, how it works, and how to test it. [README.md](README.md) is for people who use it.

## What it holds

Ask Copilot to set up Moderne for a GitHub organization. The extension connects to the user's Moderne, signs the Moderne CLI in to it and builds the organization's LSTs on this machine. A canvas draws the code in 3D while Moderne parses it. Ask again to add another organization.

Copilot can then start an agent, a `mod copilot chat` that works toward one objective across every repository. It runs once or on a schedule, such as every 6 hours, in a terminal of its own. Another canvas shows the changeset it works on. Agents on the same changeset can message each other, and the extension hands each message to the Copilot session it was sent to.

The plugin keeps three uses of Copilot apart:

- A question, however many repositories it reads, or a change to the repository open in Copilot. Copilot does that itself, with the tools of Moderne's MCP server.
- Code to change in repositories beyond that one, or an objective to keep up over time. An agent does that, in a `mod copilot chat` of its own, since the work outlives the conversation.
- Work already underway. Copilot follows its agent and steers it, from the agent's changeset.

The `moderne-agents` skill carries that rule. Copilot defers the extension's tools and the MCP server's, so the model sees only their names until it searches for one. A skill's description is always in front of it. Before it starts an agent, the tool reads which agents already work in Moderne. It starts none while one works that the model hasn't judged to be on another objective, so two agents never work toward one objective. The model names the ones it judged in `besides`. Moderne says whether each agent works, in `working`. A chat left open and idle stays RUNNING, so RUNNING alone says nothing of work.

Inside a `mod copilot chat`, Copilot loads the plugin too. There `MOD_AGENT_TOOL` is set, and the extension offers `moderne_attach`, the changeset canvas and a `moderne_start_agent` that starts nothing. The model reaches for that tool when an objective comes in, so its answer says the objective is this agent's own, to do here as AGENTS.md says. AGENTS.md also says how a chat's agent starts more agents. The extension still hands the chat its messages. mod gives the chat a Moderne MCP server of its own, which files the agent's recipe runs under its changeset. So for that session, the extension switches off the hosted Moderne servers in `mcp-config.json` that reach the same Moderne under another name.

What the plugin tells users names agents, their objectives and their changesets, as Moderne's own pages do. It never calls them sessions.

| Kind | Name | What it is for |
|---|---|---|
| Tool | `moderne_unbox` | Set up Moderne, or add an organization to it |
| Tool | `moderne_start_agent` | Start an agent, a `mod copilot chat`, on this machine |
| Tool | `moderne_attach` | Follow a changeset from this Copilot session, so its agents can message it |
| Canvas | `moderne-unbox` | Moderne being set up, step by step, and how to sign in |
| Canvas | `moderne-code-graph` | A build, drawn in 3D as it parses |
| Canvas | `moderne-changeset` | A changeset and the runs and searches under it, with what each changed or found, grouped by kind of change |
| Skill | `moderne-agents` | Whether Copilot answers here, starts an agent, or follows one already working |
| Skill | `unbox-moderne` | When and how Copilot sets up Moderne, and what comes after |
| Skill | `moderne-team-agents` | Agents on the team's own machines, with a container image and a guide for teammates |
| Skill | `moderne-fresh-lsts` | Keeping the LSTs current, on a schedule or on every push |
| Skill | `moderne-changesets` | Answering which agents work, what a changeset holds and what the agent behind it did |

## How setup works

The user picks a Moderne, in a dialog or in the canvas. The list has each Moderne the Moderne CLI has a profile for, with the active profile's first, and a new connection. A new connection takes one of two things, which Copilot never sees:

- A Code Genome Project token, which Moderne gives a new customer. It starts with `cgp_`. The Code Genome Project starts the customer's Moderne the first time, which takes a few minutes. After that it finds the one they have.
- The address of a Moderne the user has, such as `acme.moderne.io`.

Then the extension:

1. Uses the `mod` on this machine, or installs the Moderne CLI from the user's Moderne.
2. Signs the CLI in, unless its sign-in works already. The CLI opens the sign-in page in the browser. A Moderne that the Code Genome Project starts signs people in with their GitHub account.
3. Asks which GitHub organization to build, or whether to add another one. A Moderne that keeps no LSTs from this machine, such as a hosted one, stops here.
4. Builds the organization in the background with `mod publish ~/moderne/<host> --sync-csv github://github.com/<org> --organization <org> --code-graph`. It clones, builds and publishes one repository at a time while the code graph canvas draws it.
5. When the build ends, offers to open Moderne and to start an agent, such as "Fix vulnerable dependencies".

Copilot gets a message as each step finishes, so it can tell the user what is happening.

## Agents

`moderne_start_agent` starts `mod copilot chat <folder> --prompt @<file>` toward an objective, in a terminal of its own. That is a new cmux tab when Copilot runs inside cmux. Otherwise it is a Ghostty or Terminal window on macOS, a Windows Terminal or console window on Windows, or the first terminal found on Linux. `MODERNE_TERMINAL` names another program.

With `every`, such as `6h`, the agent repeats through Copilot CLI's `/every`. Its prompt asks it to schedule the repeat first and do its first pass at once. Every pass lands in the same changeset, which the `moderne-changeset` canvas shows. The Copilot app lists the agent once Settings → Sessions → Show Copilot CLI Session is set to a range, such as Last 7 days, rather than Off, and its folder is added with File → Add Local Folder or Repository.

Each agent works in a folder of its own, named by its changeset, beside the working set: `<working set>-agents/<changeset>`. mod files an agent's work under whatever changeset its folder has checked out, so agents that shared the working set filed under one another's, and checked out over each other. The working set is the one the model names, or else the one of the Moderne the CLI's active profile uses. A Moderne that keeps no LSTs from this machine, such as app.moderne.io, has no build there, so the tool makes the folder.

## What it changes on the machine

- A Moderne CLI with profiles gets a profile for this Moderne, which becomes the active one. An older CLI that points at another Moderne is switched only after the user agrees.
- In Copilot's `mcp-config.json`, the hosted Moderne MCP server is pointed at the same Moderne with the CLI's token. If there is none, one named `moderne-saas` is added. Other servers stay as they are.
- Builds run in a working set, `~/moderne/<host>`, with a dash for each dot and colon of the Moderne's host. Each agent works in `~/moderne/<host>-agents/<changeset>`. What `mod` writes under its `.moderne` folder says which organization it built last and whether a build is still running.
- The output of the setup commands and of each build goes to `moderne-unbox/<host>-install.log` and `-publish.log` in the system's temporary folder. Only their owner can read that folder.
- Under the Moderne CLI's home, `~/.moderne/cli` or `MODERNE_CLI_HOME`, `agent/started/<changeset>/` has each agent's prompt and script.

The extension keeps no record of its own about a Moderne. The CLI's profiles say which Modernes there are. Files that earlier versions kept under the CLI home's `dx` folder are removed when the extension starts.

Tokens never reach the agent or the logs. The Code Genome Project token stays in the extension's memory until the Moderne is ready, and is never written down.

## Layout

The plugin follows [Agent Plugins 1.0](https://github.com/agentplugins/agent-plugins-spec/blob/main/spec/1.0.0.md). `plugin.json` is at the root and the skills are in `skills/`. The extension is in `com.github.copilot/extensions/moderne/`, where Copilot looks for it. `copilot --plugin-dir <this repository>` loads the plugin without installing it.

| File in the extension | What it holds |
|---|---|
| `extension.mjs` | The entry point: messages between agents, `moderne_attach`, and reading Moderne with `mod graphql` |
| `changeset-canvas.mjs`, `changes.mjs` | The changeset canvas, and how it groups a run's changes into kinds |
| `unbox.mjs` | `moderne_unbox` and its canvas |
| `agents.mjs`, `terminal.mjs` | `moderne_start_agent`, and the terminal each agent opens |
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

## Tests

```sh
npm test
```

The tests need Node 22 or later. They run the extension against a stub of the Copilot SDK and a stand-in `mod`, so they need neither Copilot nor Moderne. `npm test -- attach canvasServe` runs only the scenarios named. Each run leaves its files in `test/work`. On Windows, the scenarios that rely on POSIX signals or symlinks are skipped.

## Try setup with a stand-in Moderne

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

## Update the code graph drawing

`node scripts/vendor-code-graph.mjs <package folder>` copies a newer build of `@moderneinc/code-graph` into `com.github.copilot/extensions/moderne/vendor/`.
