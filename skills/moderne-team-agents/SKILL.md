---
name: moderne-team-agents
description: Set up mod copilot chat agents that run for days on machines the user's team runs, and write a guide teammates can follow to start their own. Covers a container image with Copilot CLI and the Moderne CLI, the tokens it needs, and keeping an agent going. Use when the user wants agents to run remotely, unattended, for a long time, or for their whole team. For an agent on this machine, use the moderne_start_agent tool instead.
---

# Agents on the team's machines

A `mod copilot chat` agent is Copilot driving Moderne toward one objective, such as "upgrade every repository to Java 25". An agent on a large objective works for hours or days. One that keeps an objective up, such as fixing new vulnerabilities, comes back to it with `/every`. So it belongs on a machine that stays up, not on a laptop that sleeps.

For an agent on this machine, call `moderne_start_agent`, even one that repeats, such as "every 6 hours". It starts `mod copilot chat` in a terminal of its own, and the Copilot app can show it. Never use Copilot's own child sessions or scheduled tasks for an objective. This skill is for agents that must outlive this laptop.

Every team runs long-lived machines its own way: Kubernetes, ECS, Azure Container Apps, Codespaces, plain VMs. This skill helps the user make a container image for their way, and a guide their teammates can follow.

## Ask first

Ask these one at a time, and offer the likely answer:

1. Where does the team run long-lived machines or containers? The guide's start command depends on it.
2. Which build tools do the repositories need? Agents build and test what they change. Read the working set of the first build (`.moderne/publish/*/repos.csv` lists the repositories, and each build's log names its tool), or ask.
3. Where should the image's files and the guide live? A repository of the team's own is best, so teammates can find them.

## Make the image

`Dockerfile` and `entrypoint.sh` beside this skill are the starting point. Copy them, then:

- Replace `MODERNE_URL` with the user's Moderne, such as `https://acme.moderne.io`.
- Add the build tools the repositories need where the Dockerfile says so. Keep the JDK the repositories target. The Moderne CLI downloads others it needs.
- Keep secrets out of the image. The entrypoint reads them from the environment at start.

The container needs these at start, from the platform's own secret store:

| Variable | What it is |
|---|---|
| `MOD_TENANT_AUTHORIZATION` | A Moderne token. Each teammate makes their own on Moderne's web page, under their profile. |
| `COPILOT_GITHUB_TOKEN` | A GitHub fine-grained personal access token with the Copilot Requests permission, for Copilot CLI. |
| `GH_TOKEN` | A GitHub token that can push branches and open pull requests in the organization. It can be the same token if it has both permissions. |

The entrypoint signs both CLIs in, then starts the agent in tmux, so it survives the person who started it disconnecting. Anyone with a shell on the container attaches with `tmux attach -t moderne`.

## Write the guide

Write the guide from `guide-template.md` beside this skill, in the place the user chose. Fill in their Moderne's address, their platform's commands to build the image and to start, list and stop an agent, and where each teammate puts their tokens. Keep it short. A teammate should start an agent in a few minutes by following it.

## Keep agents going

Inside an agent's chat, `/every <interval> <prompt>` runs a pass on a schedule, such as `/every 12h check for new vulnerability advisories and fix what they reach`. Keep the interval under any idle timeout the platform has, or turn that timeout off for these containers.

Moderne sees each agent, so anyone on the team can follow it from Moderne's web page, or from Copilot with the `moderne-changesets` skill. To watch an agent's own transcript from the Copilot app, the GitHub organization needs the Copilot policy that stores local sessions in the cloud. That is the organization owner's setting.
