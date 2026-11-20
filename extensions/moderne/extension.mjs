// Moderne extension for GitHub Copilot. It hands this session the messages that agents on a Moderne
// changeset send it with `mod agent send`, and it shows a changeset's activity in a canvas.
//
// Messages arrive in an inbox directory that mod owns: the one in MOD_AGENT_INBOX when
// `mod copilot chat` started Copilot, or the one the moderne_attach tool makes when it starts
// `mod agent attach`. For each <id>.json that mod writes there, this calls session.send in immediate
// mode, so a busy agent gets the message in its current turn. It then writes <id>.sent.json or
// <id>.failed.json, and <id>.taken.json when the session's user.message event for the message arrives.
//
// A session that `mod agent attach` opens stays open in Moderne when its process ends. This records
// each one for the Copilot session, and a Copilot process that starts again in that session picks
// them up with `mod agent attach --session`, so their addresses stay the same. Each record also names
// the folder Copilot keeps its sessions in. At startup and every hour, this closes with
// `mod agent close` the sessions recorded for a Copilot session whose folder there is gone, which is
// how a deleted one leaves it.
//
// The moderne-changeset canvas is canvas.html, served from a loopback server, and reads Moderne
// through `mod graphql` with the fixed queries below.
//
// The moderne-install canvas is install.html, served the same way. It shows a Moderne DX install as
// the Moderne M assembling itself, and reads the install's progress with INSTALL_STATUS_ARGS.
//
// stdout is Copilot's JSON-RPC channel, so this never prints. Logs go to stderr, which Copilot
// keeps in its logs directory.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
    accessSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
    renameSync, rmSync, statSync, watch, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { CanvasError, createCanvas, joinSession } from "@github/copilot-sdk/extension";

const RESCAN_MS = 5_000; // watch events can be missed
const ATTACH_TIMEOUT_MS = 120_000; // the first run of mod can download its distribution
const READ_TIMEOUT_MS = 120_000;
const CLOSE_TIMEOUT_MS = 120_000;
const SWEEP_MS = 3_600_000;
const WARN_AFTER_FAILED_CLOSES = 3; // a close that fails this many sweeps in a row is said in the timeline
const STOP_GRACE_MS = 3_000; // Copilot kills an extension 5 seconds after SIGTERM
const CANVAS_PAGE = new URL("./canvas.html", import.meta.url);
const INSTALL_PAGE = new URL("./install.html", import.meta.url);
// How the install canvas reads a Moderne DX install's progress. A placeholder: mod has no such command
// yet. It prints one JSON object, which statusOf takes the fields of; see the README for its shape.
const INSTALL_STATUS_ARGS = ["dx", "status", "--json"];
const STATUS_TIMEOUT_MS = 60_000;
const INSTALL_PHASES = ["discovering", "ingesting", "indexing", "ready", "failed"];
// What `mod agent close --json` answers when Moderne has the session closed: by it, before it, or never there.
const CLOSED_RESULTS = ["CLOSED", "ALREADY_ENDED", "NOT_FOUND"];

// What the canvas reads, and all it may read. ε is the Global Organization, whose changesets are
// every changeset the user can see. Rows take the fields Moderne's Activity view does: exported
// data tables, visualizations, and commit jobs with their tallies. Agents are read on the changeset
// and on each one under it, since an agent can join several. Of each changeset's message board only
// the count is read here; BOARD reads one board when the page opens it. Messages to agents are not
// read: the Copilot session that sent one already shows it.
// pullRequestStatus asks the SCM once per open pull request, so only PULL_REQUESTS reads it, for
// one commit job when the page asks.
const CHANGESET = `
query ModerneChangeset($id: ID!) {
  organization(id: "ε") {
    changeset: changesets(first: 1, where: { id: { _eq: $id } }) {
      edges {
        organization { id name }
        node {
          ...Changeset
          parent { __typename id name }
          review { agents { ...Agent prompt } messageBoard { messages(first: 0) { count } } }
        }
      }
    }
    children: changesets(first: 50, where: { parent: { id: { _eq: $id } } },
                         orderBy: [{ field: CREATED_AT, direction: DESC }]) {
      count
      edges {
        organization { id name }
        node {
          ...Changeset
          review { agents { ...Agent } messageBoard { messages(first: 0) { count } } }
        }
      }
    }
  }
}

fragment Agent on Agent {
  id name tool status startedAt finishedAt seenAt
  user { email username }
  heartbeat {
    receivedAt state stateDetail lastProgressAt model effort host
    currentOperation { name command startedAt }
  }
  revisions { __typename }
}

fragment Changeset on OrganizationChangeset {
  __typename id name createdAt lastUpdatedAt childCount
  user { email username }
  ... on OrganizationRecipeRunRunning { runningTotals: totals { timeSavings } }
  ... on OrganizationRecipeRunFinished { totals { timeSavings } }
  ... on OrganizationSearch { searchFinishedAt: finishedAt error }
  commits(first: 5) {
    count
    edges {
      node {
        __typename id message
        user { email username }
        tally: repositories(first: 0) { count succeededCount noChangesCount failedCount }
        results: repositories(first: 10, where: { status: { _eq: SUCCEEDED } }) {
          edges { node { __typename repository { path } ... on RepositoryCommitSucceeded { resultLink } } }
        }
        ... on OrganizationCommitQueued { startedAt }
        ... on OrganizationCommitRunning { startedAt }
        ... on OrganizationCommitFinished { startedAt }
        ... on OrganizationCommitCanceled { finishedAt }
        ... on OrganizationCommitError { finishedAt errorMessage }
      }
    }
  }
  exports: dataTables(first: 10, where: { format: { _in: [CSV, XLSX] } }) {
    edges {
      node {
        __typename
        ... on DataTableQueued { id instanceName queuedAt user { email username } dataTable { name } }
        ... on DataTableProcessing { id instanceName startedAt user { email username } dataTable { name } }
        ... on DataTableFinished { id instanceName finishedAt user { email username } dataTable { name } }
      }
    }
  }
  visualizations(first: 10) {
    edges {
      node {
        __typename
        ... on VisualizationProcessing { id startedAt descriptor { displayName } user { email username } }
        ... on VisualizationFinished { id startedAt descriptor { displayName } user { email username } }
        ... on VisualizationError { id startedAt descriptor { displayName } user { email username } }
      }
    }
  }
}`;

const PULL_REQUESTS = `
query ModernePullRequests($id: ID!, $commit: ID!) {
  organization(id: "ε") {
    changesets(first: 1, where: { id: { _eq: $id } }) {
      edges {
        node {
          commits(first: 1, where: { id: { _eq: $commit } }) {
            edges {
              node {
                repositories(first: 15, where: { status: { _eq: SUCCEEDED } }) {
                  edges {
                    node {
                      repository { path }
                      ... on PullRequestCommitSucceeded { resultLink pullRequestStatus { ...PullRequest } }
                      ... on ForkAndPullRequestCommitSucceeded { resultLink pullRequestStatus { ...PullRequest } }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}

fragment PullRequest on PullRequestStatus { state mergeable buildState review { reviewDecision } }`;

// One changeset's message board, read when the page opens it: the team's name, the topics, and the
// messages in the order posted, 100 at a time.
const BOARD = `
query ModerneBoard($id: ID!, $after: String) {
  organization(id: "ε") {
    changesets(first: 1, where: { id: { _eq: $id } }) {
      edges {
        node {
          id
          review {
            name
            messageBoard {
              topics
              messages(first: 100, after: $after) {
                count
                pageInfo { hasNextPage endCursor }
                edges { node { id topic postedAt message agent { id name tool } } }
              }
            }
          }
        }
      }
    }
  }
}`;
const BOARD_PAGES = 10; // a board past 1,000 messages shows its first 1,000

// The queries the moderne_attach tool's answer gives the agent, to read the changeset as the canvas
// does. Copilot's web fetch refuses the canvas's loopback address, and the canvas's JSON is the page's.
const READ_CHANGESET = `
query($id: ID!) {
  organization(id: "ε") {
    changesets(first: 1, where: {id: {_eq: $id}}) { edges { node { ...Changeset } } }
    children: changesets(first: 50, where: {parent: {id: {_eq: $id}}},
                         orderBy: [{field: CREATED_AT, direction: DESC}]) {
      count
      edges { node { ...Changeset } }
    }
  }
}
fragment Changeset on OrganizationChangeset {
  __typename id name createdAt
  ... on OrganizationRecipeRunFinished { totals { repositoriesWithResults repositoriesWithErrors timeSavings } }
  ... on OrganizationSearch { query finishedAt error }
  review {
    name
    agents { name tool status finishedAt heartbeat { state stateDetail } }
    messageBoard { topics messages(first: 0) { count } }
  }
  commits(first: 5) { edges { node { __typename message } } }
}`;

// A null topic filter fails in Moderne, so the whole filter is the variable.
const READ_BOARD = `
query($id: ID!, $after: String, $where: MessageBoardMessageWhereInput) {
  organization(id: "ε") {
    changesets(first: 1, where: {id: {_eq: $id}}) {
      edges { node { review { messageBoard {
        messages(first: 100, after: $after, where: $where) {
          edges { node { topic postedAt message agent { name } } }
          pageInfo { hasNextPage endCursor }
        }
      } } } }
    }
  }
}`;

const inboxes = new Map(); // inbox directory -> { watcher, timer }
const attached = new Map(); // changeset id -> { child, address: Promise<string> }
const pending = new Map(); // messageId from session.send -> path of the message's .taken.json
const recent = []; // latest user.message ids, for one that arrives before session.send returns
const views = new Map(); // changeset id -> Promise<{ server, url }> of the server showing it
const panels = new Map(); // canvas instanceId -> changeset id it shows
const reads = new Map(); // read key -> Promise of its answer, so one mod process serves every asker
const failedCloses = new Map(); // session address -> closes that failed in a row, in this process
let installView = null; // Promise<{ server, url }> of the install canvas's server, while a panel shows it
const installPanels = new Set(); // canvas instanceIds showing the install
const finalesShown = new Set(); // installs whose finale a panel has played, by their startedAt
let sweeping = false;
let stopping = false;

function log(message) {
    process.stderr.write(`[moderne] ${new Date().toISOString()} ${message}\n`);
}
process.stderr.on("error", () => {});

const session = await joinSession({
    tools: [{
        name: "moderne_attach",
        description: "Attach this session to a Moderne changeset so other agents on it can message you. Returns your address.",
        parameters: {
            type: "object",
            properties: {
                changeset: { type: "string", description: "The changeset id, such as 20261027120000-AbCdE." },
            },
            required: ["changeset"],
        },
        handler: (args) => attach(args?.changeset),
    }],
    canvases: [createCanvas({
        id: "moderne-changeset",
        displayName: "Moderne changeset",
        description: "A Moderne changeset, the changesets under it, the agents working on each and their message boards, read live.",
        inputSchema: {
            type: "object",
            properties: {
                changeset: { type: "string", description: "The changeset id, such as 20261027120000-AbCdE." },
            },
            required: ["changeset"],
        },
        open: openCanvas,
        onClose: ({ instanceId }) => {
            const id = panels.get(instanceId);
            panels.delete(instanceId);
            release(id);
        },
    }), createCanvas({
        id: "moderne-install",
        displayName: "Moderne DX install",
        description: "A Moderne DX install as it ingests repositories and builds the code search index, read live.",
        inputSchema: { type: "object", properties: {} },
        open: openInstall,
        onClose: ({ instanceId }) => {
            installPanels.delete(instanceId);
            releaseInstall();
        },
    })],
});

session.on("user.message", (event) => {
    const messageId = event.data?.messageId;
    const taken = pending.get(messageId);
    if (taken) {
        pending.delete(messageId);
        writeJson(taken, { takenAt: new Date().toISOString() });
    } else if (messageId) {
        recent.push(messageId);
        if (recent.length > 20) {
            recent.shift();
        }
    }
});

if (process.env.MOD_AGENT_INBOX) {
    watchInbox(process.env.MOD_AGENT_INBOX);
}

// The Moderne sessions this Copilot session attached to before are picked up again at once.
for (const { changeset, session: id } of recorded()) {
    if (!attached.has(changeset)) {
        resume(changeset, id);
    }
}

// The Moderne sessions of Copilot sessions deleted on this machine are closed now, and every hour.
const sweeper = setInterval(sweepNow, SWEEP_MS);
sweepNow();

// Copilot stops an extension with SIGTERM or by closing its stdin. If the process exits some
// other way, such as the bootstrap's exit when Copilot is gone, the exit handler kills what is left.
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
process.stdin.once("close", () => shutdown("Copilot closed stdin"));
process.once("exit", () => attached.forEach(({ child }) => kill(child)));

async function shutdown(reason) {
    if (stopping) {
        return;
    }
    stopping = true;
    log(`stopping: ${reason}`);
    clearInterval(sweeper);
    [...inboxes.keys()].forEach((dir) => unwatchInbox(dir));
    const entries = [...attached.values()];
    await Promise.all(entries.map(({ child }) => stop(child)));
    // A child's close event, which also removes its inbox, can come after this process exits.
    entries.forEach(({ inbox }) => removeInbox(inbox));
    process.exit(0);
}

// The id in a changeset id or a moderne://changeset/<id>, or null when it names none.
function changesetIdOf(changeset) {
    const id = String(changeset ?? "").trim().replace(/^moderne:\/\/changeset\//, "");
    return /^\w[\w.-]*$/.test(id) ? id : null;
}

function isSessionId(id) {
    return typeof id === "string" && /^\w[\w-]*$/.test(id);
}

// Where mod keeps its own files, which outlive Copilot's processes.
function cliHome() {
    return process.env.MODERNE_CLI_HOME || join(homedir(), ".moderne", "cli");
}

// The records of the Moderne sessions each Copilot session on this machine attached to, one file each.
function recordsDir() {
    return join(cliHome(), "agent", "copilot-sessions");
}

// This Copilot session's record, or null when its id names no file.
function recordFile() {
    const id = session.sessionId;
    return isSessionId(id) ? join(recordsDir(), `${id}.json`) : null;
}

// Where Copilot keeps this machine's sessions, a folder each: the parent of this session's own folder.
// Undefined when Copilot gives no workspace path.
function sessionsHome() {
    const workspace = session.workspacePath;
    return typeof workspace === "string" && workspace ? dirname(resolve(workspace)) : undefined;
}

// A record is { sessionsHome, sessions: [{ changeset, session }] }, one session per changeset. One
// written before it named the sessions home is the list alone. Null when there is none, or it can't be read.
function readRecord(file) {
    let read;
    try {
        read = JSON.parse(readFileSync(file, "utf8"));
    } catch {
        return null;
    }
    const sessions = Array.isArray(read) ? read : Array.isArray(read?.sessions) ? read.sessions : [];
    return {
        sessionsHome: typeof read?.sessionsHome === "string" ? read.sessionsHome : undefined,
        sessions: sessions.filter((e) => changesetIdOf(e?.changeset) === e?.changeset && isSessionId(e?.session))
            .map((e) => ({ changeset: e.changeset, session: e.session })),
    };
}

// Written beside its final name, under a name of this process's own since several may sweep one record.
function writeRecord(file, record) {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(tmp, JSON.stringify(record) + "\n");
        renameSync(tmp, file);
    } catch (e) {
        rmSync(tmp, { force: true });
        log(`could not write ${file}: ${e.message}`);
    }
}

// Each { changeset, session } this Copilot session recorded.
function recorded() {
    const file = recordFile();
    return (file && readRecord(file)?.sessions) || [];
}

// Records the session attach opened or picked up on the changeset, in place of the one before. The
// record also names the sessions home, which a record written before lacks.
function remember(changeset, id) {
    const file = recordFile();
    if (!file) {
        return;
    }
    const record = readRecord(file) ?? { sessions: [] };
    const home = sessionsHome() ?? record.sessionsHome;
    if (record.sessionsHome === home && record.sessions.some((e) => e.changeset === changeset && e.session === id)) {
        return;
    }
    writeRecord(file, {
        sessionsHome: home,
        sessions: [...record.sessions.filter((e) => e.changeset !== changeset), { changeset, session: id }],
    });
}

function sweepNow() {
    sweep().catch((e) => log(`could not sweep: ${e.message}`));
}

// Closes in Moderne the sessions of the Copilot sessions deleted on this machine. A Copilot session exists
// exactly while its folder in the sessions home does, and an archived one keeps its folder, so its sessions
// stay away. Several Copilot processes may sweep at once: a close is safe to repeat, and a record another
// sweep deleted is done.
async function sweep() {
    if (sweeping || stopping) {
        return;
    }
    sweeping = true;
    try {
        const home = sessionsHome();
        const own = home && isSessionId(session.sessionId) ? join(home, session.sessionId) : null;
        if (!own || !existsSync(own)) {
            log(`not closing the sessions of deleted Copilot sessions: ${own ? `${own} is missing` : "Copilot gave no workspace path"}`);
            return;
        }
        let names;
        try {
            names = readdirSync(recordsDir());
        } catch {
            return; // no record yet
        }
        for (const name of names) {
            const id = name.endsWith(".json") ? name.slice(0, -".json".length) : null;
            const file = join(recordsDir(), name);
            const record = isSessionId(id) && id !== session.sessionId ? readRecord(file) : null;
            if (stopping || !record?.sessionsHome || resolve(record.sessionsHome) !== home || existsSync(join(home, id))) {
                continue;
            }
            const closed = new Set();
            for (const entry of record.sessions) {
                if (!stopping && await closeSession(entry, id)) {
                    closed.add(`${entry.changeset}/${entry.session}`);
                }
            }
            forget(file, closed);
        }
    } finally {
        sweeping = false;
    }
}

// Closes a session of a deleted Copilot session, and answers whether Moderne has it closed now. A close
// that fails is logged each time, and said in the timeline once it has failed several sweeps in a row.
async function closeSession({ changeset, session: id }, copilotSession) {
    const address = `${changeset}/${id}`;
    const { result, error } = await runClose(address);
    if (result) {
        failedCloses.delete(address);
        log(`closed ${address} of deleted Copilot session ${copilotSession}: ${result}`);
        return true;
    }
    const failed = (failedCloses.get(address) ?? 0) + 1;
    failedCloses.set(address, failed);
    log(`could not close ${address} of deleted Copilot session ${copilotSession} (${failed} in a row): ${error}`);
    if (failed === WARN_AFTER_FAILED_CLOSES && !stopping) {
        session.log(`Moderne session ${address}, left by a deleted Copilot session, could not be closed: ${error}`,
            { level: "warning" }).catch(() => {});
    }
    return false;
}

// Runs `mod agent close <address> --json`, and answers with its result, or the error when it has none.
function runClose(address) {
    return new Promise((answer) => {
        const mod = findMod();
        if (!mod) {
            return answer({ error: "Cannot find the Moderne CLI. Install mod, or put it on the PATH." });
        }
        const child = spawnMod(mod, ["agent", "close", address, "--json"]);
        let out = "";
        let err = "";
        let timedOut = false;
        child.stdout.on("data", (data) => (out += data));
        child.stderr.on("data", (data) => (err += data));
        child.stdin.on("error", () => {});
        child.stdin.end();
        const timer = setTimeout(() => {
            timedOut = true;
            kill(child);
        }, CLOSE_TIMEOUT_MS);
        child.on("error", (e) => {
            clearTimeout(timer);
            answer({ error: e.message });
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            const result = code === 0 ? out.split(/\r?\n/).map(closeResult).find(Boolean) : undefined;
            answer(result ? { result } : {
                error: timedOut ? `mod agent close did not finish within ${CLOSE_TIMEOUT_MS / 1000} seconds.` :
                    wentWrong(err) || `mod agent close exited with ${code}.`,
            });
        });
    });
}

function closeResult(line) {
    try {
        const result = JSON.parse(line)?.result;
        return CLOSED_RESULTS.includes(result) ? result : undefined;
    } catch {
        return undefined; // not the result line
    }
}

// Takes the sessions Moderne has closed out of the record as it reads now, since another sweep may have
// changed it, and deletes the record once it holds none. A record another sweep deleted is done.
function forget(file, closed) {
    const record = readRecord(file);
    if (!record) {
        return;
    }
    const left = record.sessions.filter((e) => !closed.has(`${e.changeset}/${e.session}`));
    if (left.length) {
        if (left.length < record.sessions.length) {
            writeRecord(file, { sessionsHome: record.sessionsHome, sessions: left });
        }
        return;
    }
    try {
        rmSync(file, { force: true });
        log(`removed ${file}`);
    } catch (e) {
        log(`could not remove ${file}: ${e.message}`);
    }
}

function watchInbox(dir) {
    log(`watching ${dir}`);
    inboxes.set(dir, { watcher: null, timer: setInterval(() => scan(dir), RESCAN_MS) });
    scan(dir);
}

function unwatchInbox(dir) {
    const inbox = inboxes.get(dir);
    inboxes.delete(dir);
    clearInterval(inbox?.timer);
    inbox?.watcher?.close();
}

function removeInbox(dir) {
    try {
        rmSync(dir, { recursive: true, force: true });
    } catch (e) {
        log(`could not remove ${dir}: ${e.message}`);
    }
}

// Delivers each message that has no .sent.json or .failed.json yet.
function scan(dir) {
    const inbox = inboxes.get(dir);
    if (!inbox) {
        return;
    }
    let names;
    try {
        names = new Set(readdirSync(dir));
    } catch {
        // Not made yet, or mod removed it.
        inbox.watcher?.close();
        inbox.watcher = null;
        return;
    }
    if (!inbox.watcher) {
        try {
            const watcher = watch(dir, () => scan(dir));
            watcher.on("error", () => {
                watcher.close();
                if (inbox.watcher === watcher) {
                    inbox.watcher = null;
                }
            });
            inbox.watcher = watcher;
        } catch {
            // The rescan still finds messages.
        }
    }
    for (const name of names) {
        const id = name.endsWith(".json") ? name.slice(0, -".json".length) : null;
        if (id && !/\.(sent|failed|taken)$/.test(id) && !names.has(`${id}.sent.json`) && !names.has(`${id}.failed.json`)) {
            deliver(dir, id).catch((e) => log(`could not deliver ${id}: ${e}`));
        }
    }
}

// Creating <id>.sent.json.tmp exclusively claims the message, so it is sent once even when two
// copies of this extension watch one inbox. A claim left by a crash means the message is never sent.
async function deliver(dir, id) {
    const file = (suffix) => join(dir, id + suffix);
    try {
        closeSync(openSync(file(".sent.json.tmp"), "wx"));
    } catch {
        return;
    }
    if (existsSync(file(".sent.json")) || existsSync(file(".failed.json"))) {
        rmSync(file(".sent.json.tmp"), { force: true });
        return;
    }
    try {
        const { prompt, source } = JSON.parse(readFileSync(file(".json"), "utf8"));
        if (typeof prompt !== "string" || !prompt) {
            throw new Error("The message has no prompt.");
        }
        const messageId = await session.send({ prompt, mode: "immediate", source: source || "agent-moderne" });
        writeJson(file(".sent.json"), { messageId, sentAt: new Date().toISOString() });
        log(`sent ${id} as ${messageId}`);
        if (recent.includes(messageId)) {
            writeJson(file(".taken.json"), { takenAt: new Date().toISOString() });
        } else {
            pending.set(messageId, file(".taken.json"));
        }
    } catch (e) {
        writeJson(file(".failed.json"), { error: e.message, failedAt: new Date().toISOString() });
        rmSync(file(".sent.json.tmp"), { force: true });
        log(`could not send ${id}: ${e.message}`);
    }
}

// Writes to <path>.tmp and renames it into place, so mod never reads half a file.
function writeJson(path, value) {
    try {
        writeFileSync(`${path}.tmp`, JSON.stringify(value) + "\n");
        renameSync(`${path}.tmp`, path);
    } catch (e) {
        log(`could not write ${path}: ${e.message}`);
    }
}

// The moderne_attach tool's answer. A failure is returned, not thrown, since Copilot tells the agent only
// that a tool which throws failed, and not why.
async function attach(changeset) {
    const id = changesetIdOf(changeset);
    if (!id) {
        return failure("Couldn't attach",
            `"${String(changeset ?? "").trim()}" is not a changeset id, such as 20261027120000-AbCdE.`);
    }
    let address;
    try {
        if (!attached.has(id)) {
            // The session this Copilot session attached to on the changeset before, picked up again.
            attached.set(id, start(id, recorded().find((e) => e.changeset === id)?.session));
        }
        address = await attached.get(id).address;
    } catch (e) {
        return failure(`Couldn't attach to changeset ${id}`, e.message || String(e));
    }
    return `Attached to changeset ${id} as ${address}.\n` +
        "Messages to this address arrive here as user messages. When you message another session with " +
        "`mod agent send`, name this address so it can answer.\n\n" + reading(id);
}

// How the agent reads the changeset, its children and their message boards with mod graphql.
function reading(id) {
    const command = (variables, query) => `    mod graphql ${variables} '${query.replaceAll("\n", "\n      ")}'`;
    return [
        "Read the changeset with `mod graphql`. The canvas is the user's view of it. This reads the changeset and " +
        "the changesets under it, newest first: what each is, how its run went, the agents on it, and the topics " +
        "on its message board.",
        command(`-f id=${id}`, READ_CHANGESET),
        "An agent whose tool ends in attach, like this session, is watching, not working. What the agents tried " +
        "and found is on the message boards, one for each changeset. This reads one board, 100 messages at a " +
        "time. `-f after=<endCursor>` reads the next 100. `-F where='{\"topic\": {\"_startsWith\": \"<topic>\"}}'` " +
        "reads one topic and the topics under it.",
        command("-f id=<changeset id>", READ_BOARD),
        "An agent's prompt says what it was asked to do. " +
        "`mod graphql '{ __type(name: \"OrganizationChangeset\") { fields { name description } } }'` " +
        "lists a type's other fields.",
    ].join("\n\n");
}

// A tool result that the agent reads as a failure, with the reason.
function failure(what, reason) {
    return { textResultForLlm: `${what}: ${reason}`, resultType: "failure", error: reason };
}

// Picks a recorded session up again without waiting for a tool call. When that fails, the timeline says
// why, and the record stays for the next try.
function resume(changeset, id) {
    let entry;
    try {
        entry = start(changeset, id);
    } catch (e) {
        entry = { address: Promise.reject(e) };
    }
    if (entry.child) {
        attached.set(changeset, entry);
    }
    entry.address.catch((e) => {
        log(`could not pick up ${changeset}/${id}: ${e.message}`);
        if (!stopping) {
            session.log(`Moderne session ${changeset}/${id} was not picked up again: ${wentWrong(e.message) || e.message}`,
                { level: "warning" }).catch(() => {});
        }
    });
}

// Starts `mod agent attach`, which prints one JSON line once its session is open, then writes the
// session's messages into the inbox until its stdin closes. With the id of a session it opened before,
// it picks that session up again, or opens a new one when it cannot.
function start(changeset, previous) {
    const mod = findMod();
    if (!mod) {
        throw new Error("Cannot find the Moderne CLI. Install mod, or put it on the PATH.");
    }
    const inbox = mkdtempSync(join(tmpdir(), "moderne-inbox-"));
    const again = isSessionId(previous) ? ["--session", previous] : [];
    log(`starting ${mod} agent attach ${changeset} ${again.join(" ")}`.trimEnd());
    // Outside Windows mod gets its own process group: Copilot signals the extension's whole group
    // when it stops it, and mod should see its stdin close first.
    const child = spawnMod(mod, ["agent", "attach", changeset, ...again, "--inbox", inbox, "--json"],
        { detached: process.platform !== "win32" });
    child.stdin.on("error", () => {});
    const errors = [];
    createInterface({ input: child.stderr }).on("line", (line) => {
        log(`mod: ${line}`);
        errors.push(line);
        if (errors.length > 10) {
            errors.shift();
        }
    });
    const entry = { child, inbox };
    entry.address = new Promise((resolve, reject) => {
        let opened = null;
        const timer = setTimeout(() => {
            reject(new Error(`mod agent attach did not open a session within ${ATTACH_TIMEOUT_MS / 1000} seconds.`));
            stop(child);
        }, ATTACH_TIMEOUT_MS);
        createInterface({ input: child.stdout }).on("line", (line) => {
            let address;
            let id;
            try {
                ({ address, session: id } = JSON.parse(line));
            } catch {
                // not the session line
            }
            if (opened || typeof address !== "string" || !isSessionId(id)) {
                log(`mod: ${line}`);
                return;
            }
            opened = address;
            clearTimeout(timer);
            watchInbox(inbox);
            remember(changeset, id);
            if (again.length && id !== previous) {
                session.log(`Moderne session ${changeset}/${previous} could not be picked up again. ` +
                    `Messages now go to ${address}.`, { level: "warning" }).catch(() => {});
            }
            resolve(address);
        });
        child.on("error", reject);
        child.on("close", (code, signal) => {
            clearTimeout(timer);
            reject(new Error(wentWrong(errors.join("\n")) || `mod agent attach exited with ${signal ?? code}.`));
            unwatchInbox(inbox);
            removeInbox(inbox);
            if (attached.get(changeset) === entry) {
                attached.delete(changeset);
            }
            log(`mod agent attach ${changeset} ended with ${signal ?? code}`);
            // The session stays open in Moderne, which keeps its messages.
            if (opened && !stopping) {
                session.log(`mod agent attach stopped. Messages to ${opened} wait in Moderne. ` +
                    `Attaching to changeset ${changeset} again picks the session up.`, { level: "warning" })
                    .catch(() => {});
            }
        });
    });
    return entry;
}

// Closing stdin tells mod agent attach to exit, which leaves its session open in Moderne. SIGTERM
// follows if it is still running a few seconds later.
function stop(child) {
    if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        child.once("exit", resolve);
        child.stdin.end();
        setTimeout(() => {
            kill(child);
            resolve();
        }, STOP_GRACE_MS);
    });
}

function kill(child) {
    if (child.exitCode !== null || child.signalCode !== null) {
        return;
    }
    if (process.platform === "win32") {
        // cmd.exe runs mod.cmd, which runs Java, so end the whole tree.
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
        child.kill("SIGTERM");
    }
}

// The canvas shows one changeset, named by its input. Panels showing the same changeset share its
// server, so opening it again, from any panel, answers with the same URL.
async function openCanvas({ instanceId, input }) {
    const id = changesetIdOf(input?.changeset);
    if (!id) {
        throw new CanvasError("invalid_changeset",
            `"${String(input?.changeset ?? "").trim()}" is not a changeset id, such as 20261027120000-AbCdE.`);
    }
    const before = panels.get(instanceId);
    panels.set(instanceId, id);
    if (before !== id) {
        release(before);
    }
    if (!views.has(id)) {
        views.set(id, serve(id));
    }
    try {
        const { url } = await views.get(id);
        return { url, title: `Changeset ${id}` };
    } catch (e) {
        views.delete(id);
        throw e;
    }
}

// Stops a changeset's server once no panel shows it.
function release(id) {
    if (!id || [...panels.values()].includes(id)) {
        return;
    }
    const view = views.get(id);
    views.delete(id);
    view?.then(({ server }) => {
        server.close();
        server.closeAllConnections();
    }, () => {});
}

// Each path starts with a random token, and the Host header must name this server, so that neither
// another local process nor a web page (by DNS rebinding) can read Moderne as the user through it.
// No CORS headers are sent.
async function serve(id) {
    const token = randomBytes(32).toString("base64url");
    const server = createServer((req, res) => {
        respond(req, res, id, token, server.address().port).catch((e) => {
            log(`canvas request failed: ${e.message}`);
            res.destroy();
        });
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    log(`showing changeset ${id} on port ${port}`);
    return { server, url: `http://127.0.0.1:${port}/${token}/` };
}

// The route a request names, or null when it is not a GET to this server under its token.
function routeOf(req, token, port) {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const [, given, route, ...rest] = url.pathname.split("/");
    const expected = Buffer.from(token);
    const actual = Buffer.from(given ?? "");
    if (req.headers.host !== `127.0.0.1:${port}` || req.method !== "GET" || rest.length > 0 ||
        actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        return null;
    }
    return { route, url };
}

function sender(res) {
    return (status, type, body) => {
        res.writeHead(status, {
            "Content-Type": type,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        });
        res.end(body);
    };
}

async function respond(req, res, id, token, port) {
    const send = sender(res);
    const { route, url } = routeOf(req, token, port) ?? {};
    if (route === undefined) {
        return send(404, "text/plain", "Not found");
    }
    if (route === "") {
        return send(200, "text/html; charset=utf-8", readFileSync(CANVAS_PAGE));
    }
    if (route === "changeset") {
        const answer = await read(`changeset ${id}`, CHANGESET, { id });
        // The address this Copilot session attached as, so the page can tell it from other watchers.
        const own = recorded().find((e) => e.changeset === id)?.session;
        return send(200, "application/json", JSON.stringify({ changeset: id, self: own ? `${id}/${own}` : null, ...answer }));
    }
    if (route === "pulls") {
        // The changeset that holds the commit job: this one or one under it.
        const changeset = changesetIdOf(url.searchParams.get("changeset"));
        const commit = url.searchParams.get("commit") ?? "";
        if (!changeset || !/^[\w-]{1,64}$/.test(commit)) {
            return send(400, "text/plain", "Bad request");
        }
        const answer = await read(`pulls ${changeset} ${commit}`, PULL_REQUESTS, { id: changeset, commit });
        return send(200, "application/json", JSON.stringify(answer));
    }
    if (route === "board") {
        // This changeset's board or the board of one under it.
        const changeset = changesetIdOf(url.searchParams.get("changeset"));
        if (!changeset) {
            return send(400, "text/plain", "Bad request");
        }
        return send(200, "application/json", JSON.stringify(await readBoard(changeset)));
    }
    send(404, "text/plain", "Not found");
}

// The install canvas shows the one install this machine's mod knows of, so it takes no input, and every
// panel showing it shares one server.
async function openInstall({ instanceId }) {
    installPanels.add(instanceId);
    installView ??= serveInstall();
    try {
        const { url } = await installView;
        return { url, title: "Moderne DX install" };
    } catch (e) {
        installView = null;
        throw e;
    }
}

function releaseInstall() {
    if (installPanels.size > 0 || !installView) {
        return;
    }
    const view = installView;
    installView = null;
    view.then(({ server }) => {
        server.close();
        server.closeAllConnections();
    }, () => {});
}

async function serveInstall() {
    const token = randomBytes(32).toString("base64url");
    const server = createServer((req, res) => {
        respondInstall(req, res, token, server.address().port).catch((e) => {
            log(`install canvas request failed: ${e.message}`);
            res.destroy();
        });
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    log(`showing the install on port ${port}`);
    return { server, url: `http://127.0.0.1:${port}/${token}/` };
}

// progress answers the install's status and whether its finale has played; finale?install=<startedAt>
// records that a panel played it, so a panel opened later shows the finished M at once.
async function respondInstall(req, res, token, port) {
    const send = sender(res);
    const { route, url } = routeOf(req, token, port) ?? {};
    if (route === undefined) {
        return send(404, "text/plain", "Not found");
    }
    if (route === "") {
        return send(200, "text/html; charset=utf-8", readFileSync(INSTALL_PAGE));
    }
    if (route === "progress") {
        const answer = await readStatus();
        const finaleShown = !!answer.status?.startedAt && finalesShown.has(answer.status.startedAt);
        return send(200, "application/json", JSON.stringify({ ...answer, finaleShown }));
    }
    if (route === "finale") {
        const install = url.searchParams.get("install") ?? "";
        if (!/^[\w:.+-]{1,64}$/.test(install)) {
            return send(400, "text/plain", "Bad request");
        }
        finalesShown.add(install);
        return send(204, "text/plain", "");
    }
    send(404, "text/plain", "Not found");
}

// One mod process per read, shared by every panel asking while it runs.
function readStatus() {
    if (!reads.has("install status")) {
        reads.set("install status", runStatus().finally(() => reads.delete("install status")));
    }
    return reads.get("install status");
}

// Runs the status command, and answers with the status in it, or why there is none.
function runStatus() {
    return new Promise((resolve) => {
        const answer = (status, error) => resolve({ readAt: new Date().toISOString(), status: status ?? null, error: error ?? null });
        const mod = findMod();
        if (!mod) {
            return answer(null, "Cannot find the Moderne CLI. Install mod, or put it on the PATH.");
        }
        const child = spawnMod(mod, INSTALL_STATUS_ARGS);
        let out = "";
        let err = "";
        let timedOut = false;
        child.stdout.on("data", (data) => (out += data));
        child.stderr.on("data", (data) => (err += data));
        child.stdin.on("error", () => {});
        child.stdin.end();
        const timer = setTimeout(() => {
            timedOut = true;
            kill(child);
        }, STATUS_TIMEOUT_MS);
        child.on("error", (e) => {
            clearTimeout(timer);
            answer(null, e.message);
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            const status = code === 0 ? out.split(/\r?\n/).map(statusOf).find(Boolean) : undefined;
            answer(status, status ? null : timedOut ? `mod ${INSTALL_STATUS_ARGS[0]} did not answer within ${STATUS_TIMEOUT_MS / 1000} seconds.` :
                code === 0 ? "mod printed no install status." : wentWrong(err) || `mod ${INSTALL_STATUS_ARGS.join(" ")} exited with ${code}.`);
        });
    });
}

// The status in a line of the command's output, with only the fields the page reads, each checked;
// undefined when the line is not one.
function statusOf(line) {
    let read;
    try {
        read = JSON.parse(line);
    } catch {
        return undefined; // not the status line
    }
    if (!INSTALL_PHASES.includes(read?.phase)) {
        return undefined;
    }
    const count = (n) => (Number.isInteger(n) && n >= 0 ? n : null);
    const time = (t) => (typeof t === "string" && !Number.isNaN(Date.parse(t)) ? t : null);
    const total = count(read.reposTotal);
    const done = count(read.reposDone);
    return {
        phase: read.phase,
        reposDone: done === null ? null : total === null ? done : Math.min(done, total),
        reposTotal: total,
        indexPercent: typeof read.indexPercent === "number" && read.indexPercent >= 0 ? Math.min(read.indexPercent, 100) : null,
        latest: (Array.isArray(read.latest) ? read.latest : [])
            .filter((e) => typeof e?.repo === "string" && e.repo.length <= 200)
            .slice(0, 4)
            .map((e) => ({ repo: e.repo, at: time(e.at) })),
        startedAt: time(read.startedAt),
        url: typeof read.url === "string" && /^https:\/\//.test(read.url) ? read.url : null,
        message: typeof read.message === "string" ? read.message.slice(0, 500) : null,
    };
}

// Reads a board a page at a time, up to BOARD_PAGES, into one answer shaped like the first page's.
// The pages are shared with other reads in flight, so the answer is a copy.
async function readBoard(id) {
    let whole = null;
    let after = null;
    for (let page = 0; page < BOARD_PAGES; page++) {
        const answer = await read(`board ${id} ${after ?? ""}`, BOARD, after ? { id, after } : { id });
        const messages = answer.data?.organization?.changesets?.edges?.[0]?.node?.review?.messageBoard?.messages;
        if (!whole) {
            whole = structuredClone(answer);
        } else if (messages) {
            whole.data.organization.changesets.edges[0].node.review.messageBoard.messages.edges.push(...messages.edges);
        }
        if (answer.error) {
            whole.error = answer.error;
        }
        if (answer.error || !messages?.pageInfo?.hasNextPage) {
            break;
        }
        after = messages.pageInfo.endCursor;
    }
    return whole;
}

// One mod process per question: the panels and the refresh button asking while it runs share it.
function read(key, query, variables) {
    if (!reads.has(key)) {
        reads.set(key, graphql(query, variables).finally(() => reads.delete(key)));
    }
    return reads.get(key);
}

// Runs `mod graphql` with the query on stdin. Answers with the data Moderne returned and, when the
// read fell short, why; a response can hold data and errors both.
function graphql(query, variables) {
    return new Promise((resolve) => {
        const answer = (data, error) => resolve({ readAt: new Date().toISOString(), data: data ?? null, error: error ?? null });
        const mod = findMod();
        if (!mod) {
            return answer(null, "Cannot find the Moderne CLI. Install mod, or put it on the PATH.");
        }
        const started = Date.now();
        const args = Object.entries(variables).flatMap(([name, value]) => ["-f", `${name}=${value}`]);
        const child = spawnMod(mod, ["graphql", ...args, "-"]);
        let out = "";
        let err = "";
        let timedOut = false;
        child.stdout.on("data", (data) => (out += data));
        child.stderr.on("data", (data) => (err += data));
        child.stdin.on("error", () => {});
        child.stdin.end(query);
        const timer = setTimeout(() => {
            timedOut = true;
            kill(child);
        }, READ_TIMEOUT_MS);
        child.on("error", (e) => {
            clearTimeout(timer);
            answer(null, e.message);
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            let response = null;
            try {
                response = JSON.parse(out);
            } catch {
                // no response printed
            }
            const errors = (response?.errors ?? []).map((e) => e.message).join("\n");
            log(`read ${variables.id} with mod graphql in ${Date.now() - started} ms, exit ${code}`);
            answer(response?.data, timedOut ? `Moderne did not answer within ${READ_TIMEOUT_MS / 1000} seconds.` :
                errors || (code === 0 ? null : wentWrong(err) || `mod graphql exited with ${code}.`));
        });
    });
}

// What mod said went wrong, without the wrapper's own lines and download progress.
function wentWrong(stderr) {
    const lines = stderr.split(/\r?\n|\r/)
        .filter((line) => line.trim() && !line.startsWith("[modw]") && !/^[\s#=O-]+(\d+(\.\d+)?%)?\s*$/.test(line));
    const at = lines.findIndex((line) => line.includes("What went wrong"));
    return (at >= 0 ? lines.slice(at + 1) : lines).filter((line) => !/^MOD FAILED/.test(line)).join("\n").slice(0, 1000);
}

// mod.cmd needs cmd.exe on Windows, so there the command is one line, its arguments quoted when
// they need it. Callers pass only checked ids and the paths this extension made.
function spawnMod(mod, args, options = {}) {
    if (process.platform === "win32") {
        const line = [mod, ...args].map((arg) => (/^[\w@+=:,./\\-]+$/.test(arg) ? arg : `"${arg}"`)).join(" ");
        return spawn(line, { ...options, shell: true, windowsHide: true });
    }
    return spawn(mod, args, options);
}

// GUI apps on macOS start with a minimal PATH, so after the PATH this looks where the installers put mod.
function findMod() {
    const windows = process.platform === "win32";
    const home = homedir();
    const dirs = [
        ...(process.env.PATH ?? "").split(delimiter),
        join(cliHome(), "bin"),
        ...(windows
            ? [join(process.env.ChocolateyInstall || "C:\\ProgramData\\chocolatey", "lib", "mod", "tools")]
            : [join(home, ".local", "bin"), join(home, "bin"), "/opt/homebrew/bin", "/usr/local/bin"]),
    ];
    for (const dir of dirs.filter((d) => isAbsolute(d))) {
        const file = join(dir, windows ? "mod.cmd" : "mod");
        try {
            if (statSync(file).isFile()) {
                accessSync(file, constants.X_OK);
                return file;
            }
        } catch {
            // not here
        }
    }
    return null;
}
