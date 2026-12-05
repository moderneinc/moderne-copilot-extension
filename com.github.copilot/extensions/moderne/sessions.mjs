// The moderne_start_session tool. It starts `mod copilot chat` on this machine in a terminal of its own, toward one
// goal, so the session is Moderne's and keeps running after the tool returns. The Copilot app shows it once its
// folder is added there.
//
// A session that repeats does its first pass at once. Copilot CLI runs `--prompt "/every 6h <goal>"` as the slash
// command, but its first pass then waits for the interval. So the prompt asks the session to schedule itself with
// Copilot CLI's manage_schedule tool, then do the first pass now.
//
// The extension names the session's changeset before it starts, in MOD_PARENT_CHANGESET, where mod copilot chat
// files what its agent makes. So the moderne-changeset canvas can show the session's passes as they come.
import { randomInt } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { cliHome, failure, findMod, isFolder, log } from "./host.mjs";
import { openTerminal, quoteSh, terminalFor } from "./terminal.mjs";

const CHANGESET_CANVAS_ID = "moderne-changeset";
const BASE_62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
// What a session's own terminal must not carry over from a mod chat this Copilot runs under.
const CHAT_ENV = ["MOD_AGENT_SESSION", "MOD_AGENT_INBOX", "MOD_AGENT_TOOL", "MOD_PARENT_ORGANIZATION"];

/** The tool, and the start that the code graph canvas's buttons call too. `getSession` answers the joined session. */
export function moderneSessions(getSession) {
    const told = new Set(); // the steps to watch in the Copilot app that this process has told the agent

    const tool = {
        name: "moderne_start_session",
        description: "Start a long-lived Moderne session on this machine. It runs mod copilot chat toward one goal, in a " +
            "terminal of its own, so it keeps running after this call. With `every`, its first pass runs now and it repeats " +
            "on that interval. Use this whenever the user asks for a Moderne session, including one that repeats or keeps " +
            "watching, such as \"every 6 hours\". Never use Copilot's own child sessions or scheduled tasks for that. The " +
            "session shows in the Copilot app. Its passes show in the moderne-changeset canvas.",
        parameters: {
            type: "object",
            properties: {
                goal: { type: "string", description: "What the session works toward, and when it is done, in the user's words." },
                every: { type: "string", description: "How often the session repeats, such as 6h, 30m or 1d. Leave it out for a session that runs once." },
                workingSet: { type: "string", description: "The working set's folder, as an absolute path. Leave it out to use the one of the Moderne that moderne_unbox set up." },
                moderne: { type: "string", description: "The name of the Moderne that moderne_unbox set up, whose working set and CLI profile to use." },
            },
            required: ["goal"],
        },
        handler: (args) => start(args ?? {}),
    };

    // Starts the session and answers what the agent reads. A failure is returned, not thrown, so the agent sees why.
    async function start({ goal, every, workingSet, moderne }) {
        const what = String(goal ?? "").trim();
        if (!what) {
            return failure("Couldn't start the session", "Give the session a goal.");
        }
        const interval = String(every ?? "").trim() ? intervalOf(every) : null;
        if (interval === undefined) {
            return failure("Couldn't start the session", `"${String(every).trim()}" is not an interval, such as 6h, 30m or 1d.`);
        }
        let place;
        let changeset;
        let where;
        try {
            place = placeOf(workingSet, moderne);
            const mod = findMod();
            if (!mod) {
                throw new Error("Cannot find the Moderne CLI. Install mod, or put it on the PATH.");
            }
            changeset = newChangesetId();
            const dir = join(cliHome(), "agent", "started", changeset);
            mkdirSync(dir, { recursive: true });
            const prompt = join(dir, "prompt.md");
            writeFileSync(prompt, promptOf(what, interval) + "\n");
            const script = writeScript(dir, { mod, ...place, changeset, prompt });
            const terminal = terminalFor({ script, folder: place.folder, title: titleOf(what) });
            if (!terminal) {
                throw new Error("There is no terminal on this machine to start it in. Set MODERNE_TERMINAL to a program that opens one.");
            }
            log(`starting a Moderne session in ${place.folder} on changeset ${changeset}: ${terminal.command} ${terminal.args.join(" ")}`);
            where = await openTerminal(terminal, join(dir, "terminal.log"));
        } catch (e) {
            return failure("Couldn't start the session", e.message);
        }
        const canvas = await openChangesetCanvas(changeset);
        return answerOf({ where, ...place, changeset, interval, canvas });
    }

    // The answer the agent relays: where the session runs, how its passes reach the changeset canvas, and the steps
    // to watch it in the Copilot app that the user hasn't been told yet.
    function answerOf({ where, folder, profile, changeset, interval, canvas }) {
        const lines = [
            `The Moderne session started in ${where} on this machine. It runs mod copilot chat in ${folder}` +
            (profile ? ` with the Moderne CLI profile ${profile}.` : "."),
            interval
                ? `Its first pass runs now. It then runs again every ${interval}. The session schedules that itself.`
                : "It works on its goal now.",
        ];
        if (trusts(folder) === false) {
            lines.push(`Copilot first asks in that window whether to trust ${folder}. The session starts once the user answers there.`);
        }
        lines.push(`The session files its work under changeset ${changeset} in Moderne. Its passes show in the ` +
            `moderne-changeset canvas on that changeset. ` + (canvas
            ? "That canvas is open now. It fills in once the first pass makes the changeset."
            : `Open the moderne-changeset canvas with changeset ${changeset} so the user can watch it grow.`));
        const steps = [];
        if (!told.has("cli-sessions")) {
            told.add("cli-sessions");
            steps.push("Turn on Settings → Sessions → Show Copilot CLI Sessions. The extension can't tell whether it is on.");
        }
        const added = appHasFolder(folder);
        if (added !== true && !told.has(`folder ${folder}`)) {
            told.add(`folder ${folder}`);
            steps.push(`Click + next to Sessions, choose Local folder or repository, and pick ${folder}.` +
                (added === null ? " The extension can't tell whether it is added already." : ""));
        }
        if (steps.length) {
            lines.push("To watch the session itself in the Copilot app, tell the user these steps once:",
                ...steps.map((step) => `- ${step}`),
                "The session then shows under Sessions with its transcript and canvases. It can't join a Copilot app project.");
        } else {
            lines.push(`The session shows in the Copilot app under Sessions, in ${folder}.`);
        }
        lines.push("Don't start a Copilot child session or a scheduled task for this goal as well.");
        return lines.join("\n");
    }

    // The changeset canvas on the session's changeset, opened by the extension itself. Answers whether it opened.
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

    return { tool, start };
}

// The session's prompt. A session that repeats schedules itself first, then does its first pass.
function promptOf(goal, interval) {
    if (!interval) {
        return goal;
    }
    return `${goal}\n\nThis session repeats every ${interval}. First call manage_schedule with action "create", ` +
        `interval "${interval}" and this prompt:\n\n${goal}\n\nThen do the first pass now. Each pass picks up where the last one stopped.`;
}

// An interval as manage_schedule takes it, such as 6h, from "6h", "6 hours" or "every 6 hours". Undefined for anything else.
function intervalOf(text) {
    const match = /^(?:every\s+)?(\d{1,4})\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)$/i.exec(String(text).trim());
    return match && Number(match[1]) > 0 ? `${Number(match[1])}${match[2][0].toLowerCase()}` : undefined;
}

// The folder the session works in and the CLI profile it uses. The folder is the one the agent names, or else the
// working set of the Moderne it names, or of the one moderne_unbox set up last. The profile is that Moderne's.
function placeOf(workingSet, moderne) {
    const known = launches();
    let launch;
    if (moderne) {
        const name = String(moderne).trim();
        launch = known.find((l) => l.name === name);
        if (!launch) {
            throw new Error(`No Moderne named "${name}" was unboxed on this machine.`);
        }
    }
    let folder;
    if (workingSet) {
        const given = String(workingSet).trim();
        if (!isAbsolute(given)) {
            throw new Error(`"${given}" is not an absolute path. Give the working set's folder, such as /home/me/repos.`);
        }
        folder = resolve(given);
        launch ??= known.find((l) => resolve(l.workingSet) === folder);
    } else {
        launch ??= known.sort((a, b) => String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")))[0];
        if (!launch) {
            throw new Error("There is no working set to start it in. Pass workingSet, or set up a Moderne with moderne_unbox first.");
        }
        folder = resolve(launch.workingSet);
    }
    if (!isFolder(folder)) {
        throw new Error(`There is no folder at ${folder}.`);
    }
    return { folder, profile: typeof launch?.profile === "string" && launch.profile ? launch.profile : null };
}

// The Moderne launches moderne_unbox recorded on this machine, as { name, workingSet, profile, startedAt }.
function launches() {
    const dir = join(cliHome(), "dx");
    let names;
    try {
        names = readdirSync(dir).filter((name) => /^[a-z0-9-]+\.json$/.test(name));
    } catch {
        return [];
    }
    return names.map((name) => {
        try {
            const record = JSON.parse(readFileSync(join(dir, name), "utf8"));
            return typeof record?.workingSet === "string" && isAbsolute(record.workingSet) ? record : null;
        } catch {
            return null;
        }
    }).filter(Boolean);
}

// The script the terminal runs: mod copilot chat in the folder, filing under the changeset, in the profile.
function writeScript(dir, { mod, folder, profile, changeset, prompt }) {
    if (process.platform === "win32") {
        // A batch file reads % as the start of a variable.
        const escape = (s) => String(s).replaceAll("%", "%%");
        const file = join(dir, "start.cmd");
        writeFileSync(file, [
            "@echo off",
            "rem A Moderne session that Moderne's Copilot extension started.",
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
        "# A Moderne session that Moderne's Copilot extension started.",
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
