// The moderne_start_agent tool. It starts `mod copilot chat` on this machine in a terminal of its own, toward one
// objective, so the agent is Moderne's and keeps running after the tool returns. The Copilot app shows it once its
// folder is added there.
//
// An agent that repeats does its first pass at once. Copilot CLI runs `--prompt "/every 6h <goal>"` as the slash
// command, but its first pass then waits for the interval. So the prompt asks the agent to schedule itself with
// Copilot CLI's manage_schedule tool, then do the first pass now.
//
// The extension names the agent's changeset before it starts, in MOD_PARENT_CHANGESET, where mod copilot chat
// files what its agent makes. So the moderne-changeset canvas can show the agent's passes as they come.
//
// Each agent works in a folder of its own, named by its changeset, beside the working set: <working set>-agents/<id>.
// mod files an agent's work under whatever changeset its folder has checked out, so agents that shared the working set
// filed under one another's, and checked out over each other. Inside the working set, mod would build their clones
// along with the organization.
//
// Two agents on one objective collide, so the tool starts none while an agent works in Moderne that the model hasn't
// judged to be on another objective. Only the model can compare objectives, so it names the changesets of the ones
// it judged in `besides`, and an agent that started since is still caught. Moderne says which agents work: a chat left
// open and idle stays RUNNING, but not `working`.
import { randomInt } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { cliHome, failure, findMod, isFolder, log } from "./host.mjs";
import { openTerminal, quoteSh, terminalFor } from "./terminal.mjs";
import { cliModernes } from "./unbox.mjs";

const CHANGESET_CANVAS_ID = "moderne-changeset";
const BASE_62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
// What an agent's own terminal must not carry over from a mod chat this Copilot runs under.
const CHAT_ENV = ["MOD_AGENT_SESSION", "MOD_AGENT_INBOX", "MOD_AGENT_TOOL", "MOD_PARENT_ORGANIZATION"];
// A working agent's heartbeat keeps its changeset near the top of the last-updated order.
const SCANNED = 50;
const PROMPT_SHOWN = 300;
const IN_A_TURN = ["STARTING", "WORKING", "STALLED"];
const RUNNING_AGENTS = `
query ModerneRunningAgents {
  organization(id: "ε") {
    changesets(first: ${SCANNED}, where: {_not: {parent: {}}}, orderBy: [{field: LAST_UPDATED_AT, direction: DESC}]) {
      edges { organization { name } node { id review { agents { working tool prompt startedAt user { email } heartbeat { host state } } } } }
    }
  }
}`;

/**
 * The tool, and the start that the code graph canvas's buttons call too. `getSession` answers the joined session.
 * `graphql(query, variables, profile)` reads Moderne with `mod graphql` in a CLI profile, answering { data, error }.
 */
export function moderneAgents(getSession, graphql) {
    const told = new Set(); // the steps to watch in the Copilot app that this process has told the model

    const tool = {
        name: "moderne_start_agent",
        description: "Start an agent that changes code across Moderne organizations toward one objective, such as \"upgrade " +
            "every repository to Java 25\" or \"keep our dependencies free of known vulnerabilities\". It runs mod copilot chat " +
            "on this machine in a terminal of its own, and keeps running after this conversation ends. Use it when the user " +
            "wants code changed in repositories beyond the one open here, or an objective kept up over time. Don't use it for " +
            "a question, however many repositories the question reads. Answer that here with Moderne's MCP tools. When it is " +
            "unclear whether the user means only the repository open here, ask them once. Never use Copilot's own child " +
            "sessions or scheduled tasks for an objective. The agent's work shows in the moderne-changeset canvas.",
        parameters: {
            type: "object",
            properties: {
                goal: { type: "string", description: "The objective, in the user's words, with the Moderne organization it is for when the user named one. When this conversation found something it builds on, such as a search's changeset, name that by its id rather than retelling it." },
                every: { type: "string", description: "How often the agent works on it again, such as 6h, 30m or 1d. Leave it out for an agent that works on it once." },
                workingSet: { type: "string", description: "The working set's folder, as an absolute path. Leave it out to use the one of the Moderne the CLI's active profile uses, where moderne_unbox built it." },
                moderne: { type: "string", description: "A Moderne the CLI has a profile for, whose working set and profile to use: the profile's name, or the Moderne's host." },
                besides: { type: "array", items: { type: "string" }, description: "The changesets of the agents this tool listed as already working, when none of them works toward this objective." },
            },
            required: ["goal"],
        },
        handler: (args) => start(args ?? {}),
    };

    // Starts the agent and answers what the model reads. A failure is returned, not thrown, so the model sees why.
    async function start({ goal, every, workingSet, moderne, besides }) {
        const what = String(goal ?? "").trim();
        if (!what) {
            return failure("Couldn't start the agent", "Give the agent an objective.");
        }
        const interval = String(every ?? "").trim() ? intervalOf(every) : null;
        if (interval === undefined) {
            return failure("Couldn't start the agent", `"${String(every).trim()}" is not an interval, such as 6h, 30m or 1d.`);
        }
        let place;
        let mod;
        try {
            place = await placeOf(workingSet, moderne);
            mod = findMod();
            if (!mod) {
                throw new Error("Cannot find the Moderne CLI. Install mod, or put it on the PATH.");
            }
        } catch (e) {
            return failure("Couldn't start the agent", e.message);
        }
        const judged = new Set((Array.isArray(besides) ? besides : besides ? [besides] : []).map((id) => String(id).trim()));
        const read = await graphql(RUNNING_AGENTS, {}, place.profile);
        const working = read.data ? workingChangesets(read.data).filter((c) => !judged.has(c.id)) : [];
        if (working.length) {
            return underway(working);
        }
        let changeset;
        let where;
        try {
            changeset = newChangesetId();
            place = { ...place, workingSet: place.folder, folder: agentFolder(place.folder, changeset) };
            mkdirSync(place.folder, { recursive: true });
            const dir = startedDir(changeset);
            mkdirSync(dir, { recursive: true });
            const prompt = join(dir, "prompt.md");
            writeFileSync(prompt, promptOf(what, interval) + "\n");
            const script = writeScript(dir, { mod, ...place, changeset, prompt });
            const terminal = terminalFor({ script, folder: place.folder, title: titleOf(what) });
            if (!terminal) {
                throw new Error("There is no terminal on this machine to start it in. Set MODERNE_TERMINAL to a program that opens one.");
            }
            log(`starting an agent in ${place.folder} on changeset ${changeset}: ${terminal.command} ${terminal.args.join(" ")}`);
            where = await openTerminal(terminal, join(dir, "terminal.log"));
        } catch (e) {
            return failure("Couldn't start the agent", e.message);
        }
        const canvas = await openChangesetCanvas(changeset);
        return answerOf({ where, ...place, changeset, interval, canvas, unread: read.data ? null : read.error });
    }

    // The answer the model relays: where the agent runs, how its passes reach the changeset canvas, and the steps
    // to watch it in the Copilot app that the user hasn't been told yet.
    function answerOf({ where, folder, workingSet, profile, changeset, interval, canvas, unread }) {
        const lines = [
            `The agent started in ${where} on this machine. It runs mod copilot chat in ${folder}, a folder of its own ` +
            `beside the working set ${workingSet}` + (profile ? `, with the Moderne CLI profile ${profile}.` : "."),
            interval
                ? `Its first pass runs now. It then works on it again every ${interval}. The agent schedules that itself.`
                : "It works on its objective now.",
        ];
        if (trusts(folder) === false) {
            lines.push(`Copilot first asks in that window whether to trust ${folder}. The agent starts once the user answers there.`);
        }
        lines.push(`The agent files its work under changeset ${changeset} in Moderne. Its passes show in the ` +
            `moderne-changeset canvas on that changeset. ` + (canvas
            ? "That canvas is open now. It fills in once the first pass makes the changeset."
            : `Open the moderne-changeset canvas with changeset ${changeset} so the user can watch it grow.`));
        const steps = [];
        if (!told.has("cli-sessions")) {
            told.add("cli-sessions");
            steps.push("In Settings → Sessions, set Show Copilot CLI Session to a range, such as Last 7 days, rather than Off. " +
                "The extension can't tell what it is set to.");
        }
        const added = appHasFolder(folder);
        if (added !== true && !told.has(`folder ${folder}`)) {
            told.add(`folder ${folder}`);
            steps.push(`Choose File → Add Local Folder or Repository and pick ${folder} itself. The app lists only the agents in a folder it has, not in one under it.` +
                (added === null ? " The extension can't tell whether it is added already." : ""));
        }
        if (steps.length) {
            lines.push("To watch the agent itself in the Copilot app, tell the user these steps once:",
                ...steps.map((step) => `- ${step}`),
                "The agent then shows under Sessions with its transcript and canvases. It can't join a Copilot app project.");
        } else {
            lines.push(`The agent shows in the Copilot app under Sessions, in ${folder}.`);
        }
        if (unread) {
            lines.push(`Moderne couldn't be read to check whether another agent already works toward this objective: ${unread}`);
        }
        lines.push("From here on, this conversation follows the agent. Answer what it has done from its changeset, and don't " +
            "do its work here. Don't start a Copilot child session or a scheduled task for this objective as well.");
        return lines.join("\n");
    }

    // The changeset canvas on the agent's changeset, opened by the extension itself. Answers whether it opened.
    async function openChangesetCanvas(changeset) {
        try {
            await getSession().rpc.canvas.open({ canvasId: CHANGESET_CANVAS_ID, instanceId: `${CHANGESET_CANVAS_ID}-${changeset}`,
                input: { changeset } });
            return true;
        } catch (e) {
            log(`could not open the changeset canvas: ${e.message}`);
            return false;
        }
    }

    // Inside an agent that mod copilot chat started, the same tool starts nothing. The model reaches for it when an
    // objective comes in, and its answer says the objective is this agent's own, so the model does the work itself.
    const inAgentTool = {
        ...tool,
        handler: () => {
            const changeset = process.env.MOD_PARENT_CHANGESET;
            return "Nothing started. This conversation is already a Moderne agent, which mod copilot chat started. The " +
                "objective is yours: do the work here yourself, as AGENTS.md in the working set says" +
                (changeset ? `, and file it under changeset ${changeset}.` : ".") +
                " Tell the user you are working on it, not that this tool started nothing. Don't tell them to start an " +
                "agent somewhere else, and don't use Copilot's own child sessions or scheduled tasks for it.";
        },
    };

    return { tool, inAgentTool, start };
}

// Where the prompt and script of an agent this machine started on the changeset are kept.
function startedDir(changeset) {
    return join(cliHome(), "agent", "started", changeset);
}

/** The agent this machine started on the changeset: its objective, and when it started, as an ISO time. Null for none. */
export function startedOn(changeset) {
    const prompt = join(startedDir(changeset), "prompt.md");
    try {
        return { objective: readFileSync(prompt, "utf8").trim().split(/\r?\n/)[0], at: statSync(prompt).mtime.toISOString() };
    } catch {
        return null;
    }
}

// The changesets that agents work on now, each with its agents, most recently active first.
function workingChangesets(data) {
    const changesets = new Map();
    for (const edge of data?.organization?.changesets?.edges ?? []) {
        const id = edge?.node?.id;
        const agents = (edge?.node?.review?.agents ?? []).filter((a) => a?.working === true);
        if (id && agents.length && !changesets.has(id)) {
            changesets.set(id, { id, organization: edge.organization?.name, agents });
        }
    }
    return [...changesets.values()];
}

// The answer when agents are working: what each works toward, so the model can tell whether one is on this objective.
function underway(changesets) {
    const ids = changesets.map((c) => c.id);
    return [
        "Started nothing yet. These agents already work in Moderne, most recently active first:",
        ...changesets.map(described),
        "If one of them works toward this objective, don't start another. Tell the user, and offer to follow that one " +
        "instead: open the moderne-changeset canvas on its changeset, with instanceId moderne-changeset-<changeset id>, and say " +
        "what it has done so far, as the moderne-changesets skill says. While it works, `mod agent send` steers it. Tell the " +
        "user about another agent only when it may work toward this objective.",
        `If none of them works toward this objective, call moderne_start_agent again with besides ${JSON.stringify(ids)}.`,
    ].join("\n");
}

function described({ id, organization, agents }) {
    const prompt = agents.map((a) => String(a.prompt ?? "").replace(/\s+/g, " ").trim()).find(Boolean);
    const objective = prompt
        ? `"${prompt.length > PROMPT_SHOWN ? `${prompt.slice(0, PROMPT_SHOWN)}…` : prompt}"`
        : "no prompt, so its objective is only in its own terminal";
    const first = agents[0];
    const host = agents.map((a) => a.heartbeat?.host).find(Boolean);
    const state = (agents.some((a) => IN_A_TURN.includes(a.heartbeat?.state)) ? "working" : "between turns") +
        (host ? ` on ${host}` : "");
    const on = organization && organization !== "ε" ? ` on ${organization}` : "";
    return `- Changeset ${id}${on}, started by ${first.user?.email ?? "someone"} on ${String(first.startedAt ?? "").slice(0, 10)}, ` +
        `${state}: ${objective}`;
}

// The agent's prompt. An agent that repeats schedules itself first, then does its first pass.
function promptOf(goal, interval) {
    if (!interval) {
        return goal;
    }
    return `${goal}\n\nRepeat this every ${interval}. First call manage_schedule with action "create", ` +
        `interval "${interval}" and this prompt:\n\n${goal}\n\nThen do the first pass now. Each pass picks up where the last one stopped.`;
}

// An interval as manage_schedule takes it, such as 6h, from "6h", "6 hours" or "every 6 hours". Undefined for anything else.
function intervalOf(text) {
    const match = /^(?:every\s+)?(\d{1,4})\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)$/i.exec(String(text).trim());
    return match && Number(match[1]) > 0 ? `${Number(match[1])}${match[2][0].toLowerCase()}` : undefined;
}

// The folder the agent works in and the CLI profile it uses. The folder is the one the model names, or else the
// working set of the Moderne it names, or else that of the Moderne the CLI's active profile uses, or of another the
// CLI has a profile for, the most recently changed. Each is where moderne_unbox builds a Moderne's organizations.
// A Moderne that keeps no LSTs from this machine has no build there, so its folder is made for the agent, which
// brings in only what it needs. The profile is that Moderne's.
async function placeOf(workingSet, moderne) {
    const known = await cliModernes();
    let chosen;
    if (moderne) {
        const name = String(moderne).trim();
        chosen = known.find((m) => m.id === name || m.host === name);
        if (!chosen) {
            throw new Error(`The Moderne CLI has no profile for a Moderne named "${name}".`);
        }
    }
    let folder;
    if (workingSet) {
        const given = String(workingSet).trim();
        if (!isAbsolute(given)) {
            throw new Error(`"${given}" is not an absolute path. Give the working set's folder, such as /home/me/repos.`);
        }
        folder = resolve(given);
        chosen ??= known.find((m) => resolve(m.workingSet) === folder);
    } else {
        chosen ??= known.find((m) => m.active) ??
            known.filter((m) => isFolder(m.workingSet)).sort((a, b) => changedAt(b.workingSet) - changedAt(a.workingSet))[0];
        if (!chosen) {
            throw new Error("There is no working set to start it in. Pass workingSet, or set up a Moderne with moderne_unbox first.");
        }
        folder = resolve(chosen.workingSet);
        mkdirSync(folder, { recursive: true });
    }
    if (!isFolder(folder)) {
        throw new Error(`There is no folder at ${folder}.`);
    }
    return { folder, profile: chosen?.profile ?? null };
}

// The agent's own folder: <working set>-agents/<changeset>.
function agentFolder(workingSet, changeset) {
    return join(`${workingSet.replace(/[\\/]+$/, "")}-agents`, changeset);
}

function changedAt(folder) {
    try {
        return statSync(folder).mtimeMs;
    } catch {
        return 0;
    }
}

// The script the terminal runs: mod copilot chat in the folder, filing under the changeset, in the profile.
function writeScript(dir, { mod, folder, profile, changeset, prompt }) {
    if (process.platform === "win32") {
        // A batch file reads % as the start of a variable.
        const escape = (s) => String(s).replaceAll("%", "%%");
        const file = join(dir, "start.cmd");
        writeFileSync(file, [
            "@echo off",
            "rem An agent that Moderne's Copilot extension started.",
            `cd /d "${escape(folder)}"`,
            ...CHAT_ENV.map((name) => `set "${name}="`),
            `set "MOD_PARENT_CHANGESET=${changeset}"`,
            `set "MODERNE_PROFILE=${profile ? escape(profile) : ""}"`,
            `call "${escape(mod)}" copilot chat "${escape(folder)}" --prompt "@${escape(prompt)}"`,
            "",
        ].join("\r\n"));
        return file;
    }
    const file = join(dir, "start.sh");
    writeFileSync(file, [
        "#!/bin/sh",
        "# An agent that Moderne's Copilot extension started.",
        `cd ${quoteSh(folder)} || exit 1`,
        `unset ${CHAT_ENV.join(" ")}`,
        `MOD_PARENT_CHANGESET=${quoteSh(changeset)}`,
        "export MOD_PARENT_CHANGESET",
        profile ? `MODERNE_PROFILE=${quoteSh(profile)}\nexport MODERNE_PROFILE` : "unset MODERNE_PROFILE",
        `${quoteSh(mod)} copilot chat ${quoteSh(folder)} --prompt ${quoteSh(`@${prompt}`)}`,
        "status=$?",
        "if [ \"$status\" -ne 0 ]; then",
        "    echo",
        "    echo \"mod copilot chat stopped with exit code $status.\"",
        "    printf 'Press Enter to close this window. '",
        "    read -r answer",
        "fi",
        "",
    ].join("\n"), { mode: 0o755 });
    return file;
}

// A changeset id as Moderne mints them: the time in UTC, then five characters.
function newChangesetId() {
    const time = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    return `${time}-${Array.from({ length: 5 }, () => BASE_62[randomInt(62)]).join("")}`;
}

function titleOf(goal) {
    return `Moderne: ${goal.split(/\r?\n/)[0].replace(/[^\w .,:-]/g, "").slice(0, 60)}`;
}

function copilotHome() {
    return process.env.COPILOT_HOME || join(homedir(), ".copilot");
}

// Whether the Copilot app lists the folder under Sessions, from its own database. Null when that can't be read.
function appHasFolder(folder) {
    let db;
    try {
        const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
        db = new DatabaseSync(join(copilotHome(), "data.db"), { readOnly: true });
        return db.prepare("SELECT main_repo_path FROM projects").all().some((row) => resolve(String(row.main_repo_path)) === folder);
    } catch {
        return null;
    } finally {
        try {
            db?.close();
        } catch {
            // already closed
        }
    }
}

// Whether Copilot trusts the folder already, from its config. Null when that can't be read.
function trusts(folder) {
    try {
        const text = readFileSync(join(copilotHome(), "config.json"), "utf8").replace(/^\s*\/\/.*$/gm, "");
        const trusted = JSON.parse(text).trustedFolders;
        if (!Array.isArray(trusted)) {
            return false;
        }
        return trusted.some((t) => {
            const dir = resolve(String(t));
            return folder === dir || folder.startsWith(dir.endsWith("/") || dir.endsWith("\\") ? dir : `${dir}${sep}`);
        });
    } catch {
        return null;
    }
}
