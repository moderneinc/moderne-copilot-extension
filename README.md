# Moderne extension for GitHub Copilot

This extension unboxes a Moderne for a GitHub organization, and connects a GitHub Copilot session to a Moderne changeset.

- **`unbox-moderne` skill and `moderne_unbox` tool.** Ask Copilot to unbox Moderne, or to add another organization to it. See [Unbox a Moderne](#unbox-a-moderne).
- **`moderne-unbox` canvas.** The Moderne mark breathes while a Moderne comes up, with what is happening now below it.
- **`moderne-sessions` and `moderne-fresh-lsts` skills.** Long-lived `mod copilot chat` sessions on the team's own machines, with a container image and a guide for teammates. Keeping the LSTs fresh, on a schedule with `/every` or on every push with GitHub Actions.
- **Messages.** Agents working on a changeset message each other with `mod agent send`. The extension hands the session each message sent to it, as a user message.
- **`moderne_start_session` tool.** Starts a long-lived `mod copilot chat` session on this machine toward one goal, in a terminal of its own. With `every`, such as `6h`, its first pass runs at once and it repeats on that interval. See [Start a session](#start-a-session).
- **`moderne_attach` tool.** Attaches the session to a changeset by running `mod agent attach`, and returns the session's address. Other agents send messages to that address. The answer also says how to read the changeset and its message boards with `mod graphql`.
- **`moderne-changeset` canvas.** Shows a changeset and the changesets under it, with a column for each agent marking the changesets it works on, who is watching from Copilot, and the data tables and commit jobs, read with `mod graphql`.
- **`moderne-code-graph` canvas.** Draws the code that `mod build --code-graph` parses in a working set, in 3D, while it parses it. It shows the working set's latest build, and the next one once it starts. It takes the working set's folder as an absolute path, and reads the build's `code-graph.db` itself, with no `mod` process. The drawing is [@moderneinc/code-graph](https://github.com/moderneinc/moderne-code-graph). The two files the canvas needs from it are in `extensions/moderne/vendor/`, and `node scripts/vendor-code-graph.mjs <package folder>` replaces them with a newer build.

The changeset features need the [Moderne CLI](https://docs.moderne.io/user-documentation/moderne-cli/getting-started/cli-intro/), installed and logged in. Unboxing sets it up. It uses a `mod` already on the machine, or installs one. Then it signs that `mod` in to the Moderne.

## Unbox a Moderne

Ask Copilot to unbox Moderne, or set it up, for a GitHub organization. The Code Genome Project starts a customer's Moderne DX the first time their Code Genome Project token asks for one, and answers with the one they have after that. The `unbox-moderne` skill has Copilot call `moderne_unbox`, which:

1. Asks for the user's Code Genome Project token, which Moderne gives them, or the address of a Moderne they already have. One field takes either. A token starts with `cgp_`. An address such as `acme.moderne.io` or `https://acme.moderne.io/` is made `https://acme.moderne.io`. Anything else is asked again, with a note. It asks in the host's dialog, or in the `moderne-unbox` canvas where the host has none. The token never reaches the agent. An address skips CGP. See [A Moderne the user has](#a-moderne-the-user-has).
2. Asks the Code Genome Project for the Moderne DX of that token, at `POST /dx/instance`. CGP answers with the customer's DX, such as `acme.moderne.io`, and starts it first if they have none. While a DX comes up, CGP reports its steps: its machine, its name and its certificate. The canvas shows each one as it comes, and goes on asking with `GET /dx/instance`, which starts nothing. If CGP can't start a DX, or one fails, its answer says why. The tool passes that on as it is worded. CGP's answer also says how people sign in to the DX. For a DX it starts now, that is `"signIn": "github"`. A DX it started before has an admin user instead. CGP answers its name and password to the customer's own token.
3. Once CGP says the DX is ready and DX answers, drops the CGP token and sets up the Moderne CLI for DX. Each `mod config moderne login` makes a new personal access token, so the CLI keeps a sign-in that works. The commands' output goes to `dx/<name>-install.log`.
   - If this machine has no `mod`, it runs DX's installer, `curl -fsSL <url>/cli | bash`, with no token. That installs the Moderne CLI and adds DX's store as where its LSTs go.
   - A CLI with profiles, from `mod config profiles list --json`, keeps DX in a profile of its own. The tool uses a profile whose tenant is DX, else the active profile while it has no tenant, else a profile named after DX's host and port, with a dash for the colon, as DX's installer names it. It makes that profile with `mod config profiles create` where it is missing. Then `mod config profiles use` makes it the active profile, unless it is already. Every `mod` command the tool runs for DX names that profile in `MODERNE_PROFILE`, so a profile changed meanwhile can't misdirect it. The launch's file keeps the profile's name. The agent's messages name the active profile once, and the commands they give need no `MODERNE_PROFILE`.
   - If the CLI points at DX already, the tool reads the store's `repos.csv` with the CLI's own token, from `mod config get tenant.authorization --reveal`. 200 or 404 means the sign-in works, so it stays. 401 means the token expired or was revoked, so the CLI signs in again. 403 means the user's account lacks the `lst:publish` scope. The tool stops with a message that says so, since signing in again wouldn't help.
   - A CLI with no profiles that points at another Moderne is asked first, in the canvas. Then `mod config moderne edit <url>` points it at DX. A CLI or profile that points nowhere is pointed at DX too.
   - Before `edit`, the tool reads `<api>/cli/config`. Where it names an `authServerUrl`, `edit` gets it as `--auth-server-url`. The CLI guesses the auth server of a host under `moderne.io` by its name, and that realm is wrong for a DX that CGP starts, whose realm is `dx`. SaaS has no `/cli/config`, so `edit` names none there. A profile that points at DX already but names another auth server is pointed again before the CLI signs in. `mod config get tenant.authBaseUrl` says which one it names. That edit drops the profile's token, so a profile whose sign-in works is left as it is.
   - The CLI signs in with `mod login -y`. mod opens the sign-in page in the browser and prints it. The canvas says "Sign in with your browser", and its button opens the page in case no browser opened. A mod from before that refuses at once, since there is no terminal. Then `mod login -y --device-code` runs. mod prints a page and a code. The canvas shows the code. Its button opens the page. The agent asks the user to sign in there. The code lasts 10 minutes. Once the user signs in, mod makes a personal access token in their name. A login that fails ends the launch with what mod said.
   - Then `mod config lsts artifacts maven add <api>/lst/publish` names DX's store, unless `mod config lsts artifacts maven show` lists it already.

   The agent's message says how the user signs in to Moderne's web page. They sign in to the CLI the same way. For a DX with `"signIn": "github"`, the user signs in with their GitHub account. For a DX with an admin user, the user signs in as that user, with the password the canvas copies. The agent hears the admin user's name, never the password. A DX that named itself before CGP started any has neither. It takes the account Moderne gave the user.
4. Reads the store's `repos.csv` with the CLI's token. If the store has LSTs, the canvas says which organizations they come from, such as `github.com/github`. Then it asks whether to add another. Otherwise it asks which organization to build. This question comes after the tool returned. The Copilot app may not show a dialog asked then, so the canvas asks it. If the user picks Not now, nothing builds.
5. Starts `mod publish ~/moderne/<name> --sync-csv github://github.com/<org> --organization <org> --code-graph` in the background, publishing to DX's `<api>/lst/publish`, and opens the `moderne-code-graph` canvas on it. DX joins the organization's listing into its store's `repos.csv`. It replaces that organization's rows and keeps the others. `mod` reads the joined file back, so `--organization` keeps the build to this organization. `mod` matches the name to the listing's `org1`, GitHub's own spelling, with case aside, so `bloomberg-beta` names `Bloomberg-Beta`. Once the build ends, the canvas offers to open Moderne, and a few `mod copilot chat` sessions to start. For a DX with an admin user, it also copies the password.

The agent gets a message as each step finishes, and the skill tells it what to talk about while the build runs.

### A Moderne the user has

An existing customer gives the address of their Moderne, such as `acme.moderne.io`. The tool asks CGP nothing. The Moderne is up already, so the canvas goes straight to the CLI. The launch's file records `"via": "address"`, where a token's records `"via": "cgp"`.

- The tool reads the installer at `<url>/cli`, which needs no sign-in. A Moderne that keeps the LSTs `mod publish` sends names that store in it as `MODERNE_LST_PUBLISH_URL`, as Moderne DX does. A SaaS tenant names none. That store's address gives the API's too, which `mod config moderne edit` gets as `--api` when it isn't `api.<host>`. The launch's file records `store`.
- The CLI is set up as for a token: the same profile, the same reuse rule and the same sign-in. With no store, the tool checks the sign-in with `mod graphql`, asking `currentUser { email }` as the CLI's own check does. mod fails that with "did not accept the token" or "Not logged in" where the token doesn't work, and the CLI signs in.
- With a store, the canvas asks about the organization and builds it, as for a token. With none, it ends at ready and offers to open Moderne. Nothing is built, and calling the tool again says there is no organization to add.

Calling `moderne_unbox` again adds another organization. Once the Moderne CLI is signed in to a Moderne this machine unboxed, the tool needs no token and doesn't call CGP. It reads the store's `repos.csv` with the CLI's own token, asks which organization to add, and starts its build. It asks in the host's dialog where there is one. Accept builds the organization. Decline or Cancel builds none. A 401 from the store signs the CLI in again first. Then the canvas asks. A 403 stops with the message about `lst:publish`. A build makes DX's profile the active one again, where another was made active since. Every organization builds in the same folder, `~/moderne/<name>`, since `--sync-csv` clones and deletes one repository at a time. DX keeps the other organizations' rows, and `--organization` builds only the one added. The code graph canvas draws each build in turn. While a build runs, the tool starts no other, and says so.

### Copilot's Moderne MCP server

Once the CLI is signed in, the tool binds Copilot's hosted Moderne MCP server to the same tenant, so the agent's MCP calls reach the Moderne the CLI works with. It does so when the tool is called again too.

- Copilot keeps its MCP servers in `mcp-config.json`, in the folder the CLI's installer uses: `COPILOT_HOME`, then `copilot` or `.copilot` under `XDG_CONFIG_HOME`, then `~/.copilot`. The hosted Moderne servers there are the `http` ones whose URL is a Moderne tenant's `/mcp`, such as `https://api.dev.moderne.io/mcp`. Each is pointed at this tenant's API with `/mcp`, with `Authorization: Bearer` and the token `mod config get tenant.authorization --reveal` gives in the DX's profile. It keeps its name and its other settings. The `X-Moderne-Platform-Version` header goes, since the CLI no longer sends it (moderne-cli#5406). With no such server, one named `moderne-saas` is added. The stdio `moderne` server, `mod mcp`, and every other server stay as they are.
- A file whose servers match already isn't written. Otherwise it is written whole to a file beside it, in its own mode, and moved into place, so Copilot never reads half of it. Copilot's own writer lock, `.mcp-writer.lock`, has no interface outside Copilot.
- Copilot reads `mcp-config.json` for new sessions. The tool also restarts the changed servers in this session, with `session.rpc.mcp.restartServer`, or `startServer` for one it added. Where the session can't, the agent hears that a new Copilot session uses the Moderne MCP server.
- The token never reaches the agent or the logs.

Each Moderne is recorded in `dx/<name>.json` under the Moderne CLI's home, which only its owner can read. It names the organizations this machine built and the latest build. It also has what CGP said about signing in to the DX: `"signIn": "github"`, or the admin user and its password. It keeps the CGP token only until the DX is ready. A Copilot session that stops before the CLI is set up picks the launch up again when it starts.

`MODERNE_DX_CGP_URL` points the tool at another Code Genome Project, as it does for DX.

To try the flow before CGP and DX serve it, `node test/stand-in.mjs <folder>` runs a stand-in for both on loopback. It prints a token, and the `MODERNE_DX_CGP_URL` to start Copilot with. The rest is real: the `mod` on the PATH builds the organization and publishes its LSTs to the stand-in, which keeps them in the folder. `copilot --plugin-dir <this repository>` loads this plugin without installing it.

The stand-in plays a customer with no Moderne yet. The tool's `POST /dx/instance` starts one, named `github`. CGP reports one more of its steps done every `STAND_IN_STEP_MS` (8 seconds by default), so the canvas shows each step. Its store is empty, so unboxing asks which organization to build. Its admin password is made up each time the stand-in starts. `STAND_IN_DX` plays another customer:

- `STAND_IN_DX=existing`: the Moderne is up already. Its store lists five repositories of GitHub's `github` organization, so unboxing asks whether to add another organization.
- `STAND_IN_DX=empty`: the Moderne is up already. Its store has no LSTs yet. Give it a folder with no `repos.csv`.
- `STAND_IN_DX=refuse`: CGP can't start a Moderne for the customer, so it answers 503.

Like DX, the stand-in's store joins each `repos.csv` a CLI writes into the one it keeps. The rows of the organizations the file names in `org1` replace theirs, and the other organizations' rows stay. A file with no `org1` column replaces everything.

Unboxing points the `mod` on this machine at the stand-in. So start Copilot with `MODERNE_CLI_HOME` set to a folder of its own, to keep the CLI you work with as it is. The stand-in's installer, for a machine with no `mod`, installs nothing.

The stand-in has no sign-in page, so sign that CLI in to it before unboxing. It prints the DX's address and the token its store takes:

```sh
MODERNE_CLI_HOME=<folder> mod config moderne edit <DX>
printf '%s\n' '<CLI token>' | MODERNE_CLI_HOME=<folder> mod config moderne login -y --with-token
```

Unboxing then keeps that sign-in, since the store takes its token.

## Start a session

`moderne_start_session` takes a `goal`, and `every` for a session that repeats. It starts `mod copilot chat <working set> --prompt @<file>` on this machine. The working set and the CLI profile are those of the Moderne that `moderne_unbox` set up last, or of the one named in `moderne`. `workingSet` names another folder. The code graph canvas's session buttons start a session the same way.

- **Where it runs.** A new cmux tab when the extension runs inside cmux. Else a new Ghostty window, or a Terminal window, on macOS. A new Windows Terminal or console window on Windows. On Linux, the terminal in `TERMINAL`, or the first one found. `MODERNE_TERMINAL` names another program, which gets the session's script as its one argument.
- **How it repeats.** Copilot CLI runs `--prompt "/every 6h <goal>"` as the slash command, but its first pass then waits 6 hours. So the prompt asks the session to call Copilot CLI's `manage_schedule` tool first, then do its first pass at once.
- **Its changeset.** The extension names the changeset in `MOD_PARENT_CHANGESET`, where `mod copilot chat` files what its agent makes. It opens the `moderne-changeset` canvas on it, so each pass shows there as it comes.
- **Watching it in the Copilot app.** The app shows a Copilot CLI session once Settings → Sessions → Show Copilot CLI Sessions is on and its folder is added under Sessions. The answer says so once. It leaves out the folder when the app's own database lists it already. The setting can't be read from outside the app.

Each session's prompt and script are in `agent/started/<changeset>/` under the Moderne CLI's home.

## Install

The extension is a Copilot plugin. This repository is a plugin marketplace with the one plugin, `moderne`.

In the GitHub Copilot app:

1. Open Customize. Choose Add, then Manage marketplaces.
2. Enter `moderneinc/moderne-copilot-extension` and choose Add. Close the dialog.
3. Search Customize for `moderne`. Choose Install on the `moderne` plugin.

Then start a new session and ask Copilot to set up Moderne. The app runs the extension with no setting to change.

With Copilot CLI:

```sh
copilot plugin marketplace add moderneinc/moderne-copilot-extension
copilot plugin install moderne@moderne-copilot-extension
```

`copilot plugin install moderneinc/moderne-copilot-extension` also installs it, but Copilot has deprecated installs that skip a marketplace.

`mod` does not install the extension.

The Copilot CLI loads extensions only with experimental features on: start it with `copilot --experimental`, or run `/settings experimental on`.

## Tests

```sh
npm test
```

The tests need Node 22 or later. They run the extension against a stub of the Copilot SDK and a stand-in `mod`, so they need neither Copilot nor Moderne. `npm test -- attach canvasServe` runs only the scenarios named. Each run leaves its files in `test/work`. On Windows, the scenarios that rely on POSIX signals or symlinks are skipped.
