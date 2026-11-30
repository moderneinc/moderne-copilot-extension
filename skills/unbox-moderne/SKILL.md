---
name: unbox-moderne
description: Unbox a Moderne for a GitHub organization, or add another organization to it. Finds the Moderne DX of the user's Code Genome Project token, sets up the Moderne CLI for it, builds the organization's LSTs on this machine and draws the build. Use when the user asks to unbox, set up, initialize, create, start or provision Moderne, or Moderne DX, for a GitHub organization, or to add an organization to their Moderne.
---

# Unbox a Moderne

Moderne is what `mod copilot chat` sessions drive to change code across many repositories at once. Moderne starts each customer's own Moderne ahead of time, such as `https://acme.moderne.io`. Unboxing fills it with the LSTs of one or more GitHub organizations, built on this machine. Use the address the tool reports.

## Start it

1. Call `moderne_unbox`. Pass `organization` only if the user named it. The tool asks for anything missing itself.
2. Never ask for the Code Genome Project token in the conversation. The tool asks for it first, in a dialog, or in the canvas where there are no dialogs. So the token never passes through you. If the user pastes it anyway, don't repeat it. Call the tool and let it ask.
3. Relay what the tool answers. A failure says what to do, so pass it on as it is worded. If Moderne hasn't started one for the user yet, the failure says to ask Moderne to start one.

The token tells Moderne which Moderne is the user's. What the tool asks next depends on what its store has:

- **LSTs already.** The tool says which GitHub organizations they come from, such as `github.com/github`. Then it asks whether to add another.
- **No LSTs yet.** The tool asks which GitHub organization to build.

If the user picks Not now, nothing builds. The Moderne CLI is still set up for it. The tool's answer says what it found.

## Add another organization

Call `moderne_unbox` again when the user wants another GitHub organization in their Moderne. Pass `organization` if they named it.

Once the Moderne CLI on this machine is signed in to a Moderne the tool unboxed, the tool doesn't ask for the token again. It asks which organization to add, and starts its build. Every organization builds in the same folder, `~/moderne/<name>`.

One build runs at a time. If one is still running, the tool says so. Wait for its message, then call the tool again.

## While it comes up

The tool returns once the user has answered its questions. Then the `moderne-unbox` canvas shows Moderne coming up. A Moderne that is already running takes moments. One that Moderne started only just now takes a few minutes. Don't wait in a loop and don't poll. The extension sends you a message as each step finishes:

1. Moderne is up, and the Moderne CLI on this machine uses it. If this machine had `mod`, the extension pointed that mod at Moderne and signed it in with a token Moderne gave it, as Moderne's installer does. Otherwise it installed the CLI with `curl -fsSL <address>/cli | bash`, signed in with that token. The message says which. If the CLI didn't take the token, the message says so too. Tell the user they can sign it in with `mod login`. The build doesn't need it.
2. The build started: `mod publish ~/moderne/<name> --sync-csv github://github.com/<org> --code-graph`, on this machine. The `moderne-code-graph` canvas draws it as it parses. It takes about a minute for each repository.
3. The build finished, with how many LSTs were published and how many failed.

If the user added no organization, the first message says so, and no build follows.

If the `mod` on this machine is signed in to another Moderne, the canvas asks whether to switch it, and a message tells you so. Tell the user to answer it there.

Tell the user about each step in a sentence of your own. The extension's messages start with `[Moderne]`, which only tells you they come from the extension and not from the user. Never write that tag to the user. Never print a token. The user signs in to Moderne's web page with the account Moderne gave them.

## While the build runs

The first build takes a while, so use the time. Ask the user two things, one at a time:

- Does their team want long-lived `mod copilot chat` sessions on machines of their own? The `moderne-sessions` skill covers that.
- Should the LSTs stay fresh as commits land? The `moderne-fresh-lsts` skill covers that.

The first build's message reminds you. Later builds don't.

## When it is done

The code graph canvas offers to open Moderne in the browser, and a few `mod copilot chat` sessions to start, such as fixing vulnerable dependencies. When the user picks one, a message from the extension says which. Help them start it.

## If something fails

- **The build can't list or clone private repositories.** `mod` lists them with the token in GITHUB_TOKEN, else with `git credential fill`. Copilot keeps GITHUB_TOKEN from the extension, so this machine needs a git credential helper that knows github.com. `gh auth setup-git` sets one up. Then run the publish command from the build message again.
- **A repository fails to build.** The build's log, and each repository's in `<folder>/.moderne/build/`, say why. The others still publish.
- **The user has no Moderne yet, Moderne refuses the token, or Moderne doesn't come up.** Relay the message. It names what to ask Moderne about.
