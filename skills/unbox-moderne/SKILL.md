---
name: unbox-moderne
description: Unbox a Moderne for a GitHub organization, or add another organization to it. Finds the Moderne DX of the user's Code Genome Project token, or connects to the Moderne the user already has, sets up the Moderne CLI for it, builds the organization's LSTs on this machine and draws the build. Use when the user asks to unbox, set up, initialize, create, start or provision Moderne, or Moderne DX, for a GitHub organization, or to add an organization to their Moderne. Also use it when the user asks for a Moderne session on this machine, including one that repeats, such as "every 6 hours" or "keep watching".
---

# Unbox a Moderne

Moderne is what `mod copilot chat` sessions drive to change code across many repositories at once. Each customer has a Moderne of their own, such as `https://acme.moderne.io`. The Code Genome Project starts it the first time the customer unboxes, and finds it after that. Unboxing fills it with the LSTs of one or more GitHub organizations, built on this machine. Use the address the tool reports.

## Start it

1. Call `moderne_unbox`. Pass `organization` only if the user named it. The tool asks for anything missing itself.
2. The tool's first question asks which Moderne. It lists each Moderne the Moderne CLI has a profile for, and a new connection. A new connection takes either a Code Genome Project token or the URL of a Moderne the user already has, such as `acme.moderne.io`. A new customer gives the token. An existing customer gives their Moderne's URL. Tell the user they can give either. Where the CLI has no profile for a Moderne, the tool asks for the token or address at once. It asks in a dialog, or in the canvas where there are no dialogs.
3. Never ask for the token in the conversation, so it never passes through you. If the user pastes it anyway, don't repeat it. Call the tool and let it ask.
4. Relay what the tool answers. A failure says what to do, so pass it on as it is worded. If the Code Genome Project can't start a Moderne for the user, the failure says why and what to ask Moderne.

The token tells Moderne which Moderne is the user's. An address or a profile names it. Once the Moderne CLI on this machine is signed in to it, the canvas asks about the organization. What it asks depends on what Moderne's store has:

- **LSTs already.** The canvas says which GitHub organizations they come from, such as `github.com/github`. Then it asks whether to add another.
- **No LSTs yet.** The canvas asks which GitHub organization to build.
- **No store.** Some Moderne, such as one Moderne hosts, keeps no LSTs from this machine. Then nothing is built here. The canvas ends at ready and offers to open Moderne.

If the user picks Not now, nothing builds. The Moderne CLI is still set up for it.

## Add another organization

Call `moderne_unbox` again when the user wants another GitHub organization in their Moderne, or wants to use another Moderne, such as `app.moderne.io`. Pass `organization` if they named it.

The user picks the Moderne's profile in the first question. A profile signed in to it needs no token. The tool asks which organization to add, in a dialog where there is one. Then it starts its build. Decline or Cancel in the dialog adds none. Every organization of a Moderne builds in the same folder, `~/moderne/<host>`. A Moderne that keeps no LSTs from this machine builds nothing. Its profile becomes the active one, and Copilot's Moderne MCP server points at it.

If the CLI's sign-in no longer works, the tool says so. The CLI signs in again, as below. Then the canvas asks about the organization.

One build runs at a time in a Moderne's folder. If one is still running there, the tool says so. Wait for its message, then call the tool again.

## While it comes up

The tool returns once the user has given the token or the address. For an address, Moderne is up already, so the canvas goes straight to the CLI. For a token, the `moderne-unbox` canvas shows Moderne coming up: its machine, its name and its certificate. A Moderne that is already running takes moments. One the Code Genome Project starts now takes a few minutes. Don't wait in a loop and don't poll. The extension sends you a message as each step finishes:

1. The Moderne CLI on this machine needs the user to sign in. The CLI opens the sign-in page in their browser. The canvas says "Sign in with your browser" and has a button that opens the page, in case no browser opened. An older CLI uses a code instead. Then the canvas shows the code, and the user enters it on that page. Ask the user to sign in, as the message says. The CLI waits up to 10 minutes. The sign-in makes a personal access token in the user's name, named after this machine, which replaces one an earlier sign-in here made. The CLI keeps it, so this comes only when the CLI has no sign-in to Moderne that works.
2. Moderne is up. The Moderne CLI on this machine uses it. If this machine had `mod`, the extension used that one. Otherwise it installed the CLI with `curl -fsSL <address>/cli | bash`. The message says which. It also says what Moderne's store has. The canvas asks about the organization. Tell the user to answer it there.
3. The build started: `mod publish ~/moderne/<host> --sync-csv github://github.com/<org> --organization <org> --code-graph`, on this machine. Moderne keeps the other organizations it has, and `--organization` builds only this one. The `moderne-code-graph` canvas draws it as it parses. It takes about a minute for each repository.
4. The build finished, with how many LSTs were published and how many failed.

If the user picks Not now, a message says so. No build follows.

A `mod` with profiles keeps each Moderne in a profile of its own, so unboxing never repoints another Moderne's setup. It uses the profile that already has this Moderne. Else it uses an active profile that has no Moderne yet. Else it makes a profile named after this Moderne's host, such as `acme.moderne.io`. That profile becomes the active one. The message that says Moderne is up names it. Plain `mod` commands then reach this Moderne, so give the user the commands from the messages as they are.

An older `mod` has no profiles. If it is signed in to another Moderne, the canvas asks whether to switch it. A message tells you so. Tell the user to answer it there.

Copilot's Moderne MCP server follows the same Moderne. Once the CLI is signed in, the extension points that server at this Moderne, with the CLI's sign-in, and restarts it in this session. If a message says to start a new Copilot session for it, tell the user. Until then its tools reach the Moderne they reached before.

Tell the user about each step in a sentence of your own. The extension's messages start with `[Moderne]`, which only tells you they come from the extension and not from the user. Never write that tag to the user. Never print a token.

For a token, the message that says Moderne is up says how the user signs in to Moderne's web page. They sign in to the CLI the same way. For an address, the user knows how they sign in, so the message doesn't say. A Moderne the Code Genome Project starts now lets them sign in with their GitHub account. While it holds only public code, anyone with a GitHub account can sign in. Once it holds private code, only members of the GitHub organizations that code comes from can sign in. A Moderne it started before has an admin user instead. The message names that user. The canvas has its password and copies it for the user. Don't ask for the password. Never print it. A Moderne the Code Genome Project didn't start takes the account Moderne gave the user.

## While the build runs

The first build takes a while, so use the time. Ask the user two things, one at a time:

- Does their team want long-lived `mod copilot chat` sessions on machines of their own? The `moderne-sessions` skill covers that.
- Should the LSTs stay fresh as commits land? The `moderne-fresh-lsts` skill covers that.

The first build's message reminds you. Later builds don't.

## When it is done

The code graph canvas offers to open Moderne in the browser. It also offers a few `mod copilot chat` sessions to start, such as fixing vulnerable dependencies. For a Moderne with an admin user, it copies the password too. When the user picks a session, the extension starts it as `moderne_start_session` does. A message from the extension says where it started and how to watch it. Relay it.

## Start a Moderne session

When the user asks for a Moderne session, call `moderne_start_session` with the goal in their words. That includes a session that repeats or keeps watching, such as "watch for vulnerabilities every 6 hours". Pass `every` for it, such as `6h`. Never use Copilot's own child sessions or scheduled tasks for a Moderne session.

The tool starts `mod copilot chat` on this machine in a terminal of its own, so the session is Moderne's and keeps running. Its first pass runs at once. A session with `every` then repeats on that interval. It uses the working set and the CLI profile of the Moderne the CLI's active profile uses, where the tool built. Pass `moderne`, a profile's name, for another Moderne, or `workingSet` when the user names another folder.

Relay what the tool answers. It says where the session runs. It names the changeset the session's passes fill, and opens the `moderne-changeset` canvas on it. The first time, it also says how to watch the session in the Copilot app. Give the user those steps once.

A session that must outlive this laptop belongs on a team machine. The `moderne-sessions` skill covers that.

## If something fails

- **The build can't list or clone private repositories.** `mod` lists them with the token in GITHUB_TOKEN, else with `git credential fill`. Copilot keeps GITHUB_TOKEN from the extension, so this machine needs a git credential helper that knows github.com. `gh auth setup-git` sets one up. Then run the publish command from the build message again.
- **A repository fails to build.** The build's log, and each repository's in `<folder>/.moderne/build/`, say why. The others still publish.
- **The Code Genome Project can't start a Moderne, it refuses the token, or the Moderne doesn't come up.** Relay the message. It names what to ask Moderne about.
- **The CLI doesn't sign in, or its code expires.** Relay the message. It says what the CLI said. Calling `moderne_unbox` again shows a new code.
- **Moderne won't take LSTs from the user's account.** The message names the `lst:publish` scope. An admin of their Moderne grants it. Signing in again won't help.
