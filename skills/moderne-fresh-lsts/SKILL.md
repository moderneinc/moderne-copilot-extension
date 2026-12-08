---
name: moderne-fresh-lsts
description: Keep a Moderne's LSTs fresh as commits land, so mod copilot chat agents and searches see today's code. Either an agent republishes each GitHub organization on a schedule with /every, or a GitHub Actions workflow builds a repository's LST on every push to its default branch. Use when the user asks how to keep Moderne up to date, or after a first build.
---

# Keep the LSTs fresh

Moderne works from LSTs, which are built from the code as it was at a commit. When commits land, the LSTs fall behind until something builds them again. There are two ways, and a team can use both.

Ask the user which fits, one question at a time. Recommend the schedule first, since it needs nothing in the repositories.

## On a schedule, from an agent

A `mod copilot chat` agent republishes each organization every 12 hours. `mod publish` skips a repository whose default branch hasn't moved since its last LST, so a pass costs little when little changed.

Each GitHub organization is its own listing. `mod publish <folder> --sync-csv github://github.com/<org> --organization <org>` refreshes that organization's repositories. Moderne keeps the other organizations' rows in its list, and `mod` reads that whole list back, so `--organization` keeps the build to this one. So a refresh names each organization the Moderne holds. Either run the command once for each organization, or give one `/every` objective that lists them all. Never run `--sync-csv` without a listing to mean all of them. In a folder that built before, it rebuilds only the organization that folder built last.

1. The agent runs on a machine that stays up. The `moderne-team-agents` skill sets one up. On this machine it works only while the machine is awake. Moderne takes LSTs only from accounts with the `lst:publish` scope, so that machine's Moderne CLI signs in with such an account's token.
2. Start the agent with this as its objective, filling in the folder and the organizations. `moderne_unbox` named them when it said what the Moderne has.

   ```
   Keep the LSTs of these GitHub organizations fresh: <org>, <org>.
   For each one, run mod publish <folder> --sync-csv github://github.com/<org> --organization <org>.
   Then say which repositories failed to build, and why, in a sentence each.
   ```

3. Have it repeat every 12 hours: `every: "12h"` on `moderne_start_agent` on this machine, or `/every 12h` with the same objective in the agent's chat on a team machine.

The folder is the one the builds used, `~/moderne/<name>`, or any folder on the agent's machine. One folder serves every organization, since a publish clones and deletes one repository at a time. A repository an organization's listing no longer has drops out of Moderne on its next pass. When the user adds an organization to Moderne, add it to the objective too.

## On every push, from GitHub Actions

A workflow in a repository builds its LST on every push to its default branch and publishes it to Moderne. `mod publish` merges that repository's row into Moderne's list without touching the others. Use it for the repositories that change most, or for all of them through an organization ruleset that requires the workflow.

1. Copy `moderne-lst.yml` beside this skill to `.github/workflows/moderne-lst.yml` in the repository.
2. Replace `MODERNE_URL` with the user's Moderne, such as `https://acme.moderne.io`.
3. Set up the build tools the repository needs, where the workflow says so. The build runs the repository's own build tool.
4. Add a repository or organization secret `MODERNE_TOKEN`: a Moderne token of an account with the `lst:publish` scope. Moderne takes LSTs only from such accounts. The account's owner makes the token on Moderne's web page, under their profile.

The workflow installs the Moderne CLI from the user's Moderne, signed in with that token. That also sets Moderne as the place LSTs publish to.

## Which to pick

| | Schedule | Every push |
|---|---|---|
| Fresh within | 12 hours, or the interval chosen | minutes |
| Runs on | one machine for every organization | GitHub's runners, per repository |
| Changes repositories | no | a workflow file in each |
| New repositories | picked up on the next pass | need the workflow added |
