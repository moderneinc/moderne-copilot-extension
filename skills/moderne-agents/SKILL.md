---
name: moderne-agents
description: Decide who does work across many repositories with Moderne. Answer a question here with Moderne's MCP tools, however many repositories it reads, and change the repository open here yourself. Start an agent with moderne_start_agent when code changes in repositories beyond this one, or an objective is kept up over time. Follow work already underway with the moderne-changesets skill. Use whenever the user asks to search, change, upgrade, migrate or fix code across an organization or many repositories. Inside an agent that mod copilot chat started, the objective is this conversation's own, so do the work here.
---

# Who does the work

Three kinds of request reach this conversation. Tell them apart by where the result lands, not by how many repositories it reads.

- **A question**, such as "which repositories still use JUnit 4?", or a change to the repository open here. Do it in this conversation. Moderne's MCP tools search, navigate and run recipes across every repository without cloning them. An answer for the user stays here.
- **Code to change in repositories beyond this one**, such as "upgrade all of these repositories to Java 25", or an objective to keep up, such as "fix new vulnerabilities every 6 hours". Start an agent with `moderne_start_agent`. Its changes land in a changeset that people review, and the work outlives this conversation. Don't do the agent's work here.
- **Work already underway**, such as "how is the Java 25 upgrade going?" Follow its agent with the `moderne-changesets` skill, and steer it there.

When it is unclear whether the user means only the repository open here, ask once: this repository, or every repository in the organization?

A question often turns into an objective, as "which repositories still use JUnit 4?" leads to "fix them". Then start an agent. Give it the objective in the user's words, and name what this conversation found by its changeset id rather than retelling it.

## When this conversation is the agent

Inside an agent that `mod copilot chat` started, from the Copilot app or from another conversation, `MOD_AGENT_TOOL` is set, such as to `copilot chat`. Before you start an agent or say you would, run `echo "$MOD_AGENT_TOOL"`. There `moderne_start_agent` starts nothing too, and answers that this conversation is the agent. Then the objective is yours: do the work in this conversation yourself, as AGENTS.md in the working set says, and file it in the agent's changeset. Don't tell the user to start an agent somewhere else.

## Start an agent

`moderne_start_agent` starts `mod copilot chat` on this machine in a terminal of its own, so the agent keeps working after this conversation ends. Its first pass runs at once. An agent with `every`, such as `6h`, works on it again on that interval. It works in a folder of its own, named by its changeset, beside the working set of the Moderne the CLI's active profile uses, and in that Moderne's CLI profile. Pass `moderne`, a profile's name, for another Moderne, or `workingSet` when the user names another folder.

Relay what the tool answers. It says where the agent runs. It names the changeset the agent's passes fill, and opens the `moderne-changeset` canvas on it. The first time, it also says how to watch the agent in the Copilot app. Give the user those steps once. When agents already work in Moderne, the tool starts nothing and lists them, so you can offer to follow one that is on the same objective.

An agent that must outlive this laptop belongs on a team machine. The `moderne-team-agents` skill covers that.
