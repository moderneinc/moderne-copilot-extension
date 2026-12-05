// The extension's entry point: messages between agents on a Moderne changeset, the moderne_attach tool and
// the moderne-changeset canvas. It joins the session with the tools and canvases of unbox.mjs, sessions.mjs
// and code-graph.mjs too.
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
// The canvas is canvas.html, served from a loopback server. It reads Moderne only through
// `mod graphql` with the fixed queries below.
//
// stdout is Copilot's JSON-RPC channel, so this never prints. Logs go to stderr.
import {
    closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, watch,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { CanvasError, createCanvas, joinSession } from "@github/copilot-sdk/extension";
import { canvasViews, serveCanvas } from "./canvas-server.mjs";
import { codeGraphCanvas } from "./code-graph.mjs";
import { cliHome, failure, findMod, kill, log, spawnMod, wentWrong } from "./host.mjs";
import { moderneSessions } from "./sessions.mjs";
import { launchOf, unbox } from "./unbox.mjs";

const RESCAN_MS = 5_000; // watch events can be missed
const ATTACH_TIMEOUT_MS = 120_000; // the first run of mod can download its distribution
const READ_TIMEOUT_MS = 120_000;
const CLOSE_TIMEOUT_MS = 120_000;
const SWEEP_MS = 3_600_000;
const WARN_AFTER_FAILED_CLOSES = 3; // a close that fails this many sweeps in a row is said in the timeline
const STOP_GRACE_MS = 3_000; // Copilot kills an extension 5 seconds after SIGTERM
const CANVAS_PAGE = new URL("./canvas.html", import.meta.url);
// What `mod agent close --json` answers when Moderne has the session closed: by it, before it, or never there.
const CLOSED_RESULTS = ["CLOSED", "ALREADY_ENDED", "NOT_FOUND"];
const NO_MOD = "Cannot find the Moderne CLI. Install mod, or put it on the PATH.";

// What the canvas reads, and all it may read. ε is the Global Organization, whose changesets are
// every changeset the user can see. Rows take the fields Moderne's Activity view does: exported
// data tables, visualizations, and commit jobs with their tallies. Agents are read on the changeset
// and on each one under it, since an agent can join several. Of each changeset's message board only
// the count is read here. BOARD reads one board when the page opens it. Messages to agents are not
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

// One changeset's message board, read when the page opens it, 100 messages at a time.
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
const attached = new Map(); // changeset id -> { child, inbox, address: Promise<string> }
const pending = new Map(); // messageId from session.send -> path of the message's .taken.json
const recent = []; // latest user.message ids, for one that arrives before session.send returns
const reads = new Map(); // read key -> Promise of its answer, so one mod process serves every asker
// Panels showing the same changeset share its server, so opening it again, from any panel, answers with the same URL.
const changesetViews = canvasViews((id) => serveCanvas(`changeset ${id}`, (request) => respond(request, id)));
const failedCloses = new Map(); // session address -> closes that failed in a row, in this process
let sweeping = false;
let stopping = false;

// The session exists only once it has joined, so the other tools and canvases read it through this.
const unboxer = unbox(() => session);
const sessionStarter = moderneSessions(() => session);

// The input of both the moderne_attach tool and the moderne-changeset canvas.
const CHANGESET_INPUT = {
    type: "object",
    properties: {
        changeset: { type: "string", description: "The changeset id, such as 20261027120000-AbCdE." },
    },
    required: ["changeset"],
};

const session = await joinSession({
    tools: [{
        name: "moderne_attach",
        description: "Attach this session to a Moderne changeset so other agents on it can message you. Returns your address.",
        parameters: CHANGESET_INPUT,
        handler: (args) => attach(args?.changeset),
    }, unboxer.tool, sessionStarter.tool],
    canvases: [createCanvas({
        id: "moderne-changeset",
        displayName: "Moderne changeset",
        description: "A Moderne changeset, the changesets under it, the agents working on each and their message boards, read live.",
        inputSchema: CHANGESET_INPUT,
        open: openCanvas,
        onClose: ({ instanceId }) => changesetViews.close(instanceId),
    }), codeGraphCanvas(log, { getSession: () => session, launchOf, startSession: sessionStarter.start }), unboxer.canvas],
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

for (const { changeset, session: id } of recorded()) {
    if (!attached.has(changeset)) {
        resume(changeset, id);
    }
}

const sweeper = setInterval(sweepNow, SWEEP_MS);
sweepNow();

// A Moderne this Copilot session was unboxing when its last process stopped goes on coming up.
unboxer.resume();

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
    [...inboxes.keys()].forEach(unwatchInbox);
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

function notAChangesetId(changeset) {
    return `"${String(changeset ?? "").trim()}" is not a changeset id, such as 20261027120000-AbCdE.`;
}

function isSessionId(id) {
    return typeof id === "string" && /^\w[\w-]*$/.test(id);
}

// The <id> of a file named <id>.json, or null.
function jsonStem(name) {
    return name.endsWith(".json") ? name.slice(0, -".json".length) : null;
}

// A warning in the session's timeline.
function warn(message) {
    session.log(message, { level: "warning" }).catch(() => {});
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

// The id of the session this Copilot session recorded on the changeset, if any.
function recordedSession(changeset) {
    return recorded().find((e) => e.changeset === changeset)?.session;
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
            const id = jsonStem(name);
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
        warn(`Moderne session ${address}, left by a deleted Copilot session, could not be closed: ${error}`);
    }
    return false;
}

// Runs `mod agent close <address> --json`, and answers with its result, or the error when it has none.
function runClose(address) {
    return new Promise((answer) => runMod(["agent", "close", address, "--json"], undefined, CLOSE_TIMEOUT_MS, (run) => {
        if (run.error !== undefined) {
            return answer({ error: run.error });
        }
        const result = run.code === 0 ? run.out.split(/\r?\n/).map(closeResult).find(Boolean) : undefined;
        answer(result ? { result } : {
            error: run.timedOut ? `mod agent close did not finish within ${CLOSE_TIMEOUT_MS / 1000} seconds.` :
                wentWrong(run.err) || `mod agent close exited with ${run.code}.`,
        });
    }));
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
        const id = jsonStem(name);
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
        return failure("Couldn't attach", notAChangesetId(changeset));
    }
    let address;
    try {
        if (!attached.has(id)) {
            attached.set(id, start(id, recordedSession(id)));
        }
        address = await attached.get(id).address;
    } catch (e) {
        return failure(`Couldn't attach to changeset ${id}`, e.message || String(e));
    }
    return `Attached to changeset ${id} as ${address}.\n` +
        "Messages to this address arrive here as user messages. When you message another session with " +
        "`mod agent send`, name this address so it can answer.\n\n" + howToRead(id);
}

// How the agent reads the changeset, its children and their message boards with mod graphql.
function howToRead(id) {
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

// Picks a recorded session up again without waiting for a tool call. When that fails, the timeline says
// why, and the record stays for the next try.
function resume(changeset, id) {
    let address;
    try {
        const entry = start(changeset, id);
        attached.set(changeset, entry);
        address = entry.address;
    } catch (e) {
        address = Promise.reject(e);
    }
    address.catch((e) => {
        log(`could not pick up ${changeset}/${id}: ${e.message}`);
        if (!stopping) {
            warn(`Moderne session ${changeset}/${id} was not picked up again: ${wentWrong(e.message) || e.message}`);
        }
    });
}

// Starts `mod agent attach`, which prints one JSON line once its session is open, then writes the
// session's messages into the inbox until its stdin closes. With the id of a session it opened before,
// it picks that session up again, or opens a new one when it cannot.
function start(changeset, previous) {
    const mod = findMod();
    if (!mod) {
        throw new Error(NO_MOD);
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
                warn(`Moderne session ${changeset}/${previous} could not be picked up again. Messages now go to ${address}.`);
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
            if (opened && !stopping) {
                warn(`mod agent attach stopped. Messages to ${opened} wait in Moderne. ` +
                    `Attaching to changeset ${changeset} again picks the session up.`);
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

// The canvas shows one changeset, named by its input.
async function openCanvas({ instanceId, input }) {
    const id = changesetIdOf(input?.changeset);
    if (!id) {
        throw new CanvasError("invalid_changeset", notAChangesetId(input?.changeset));
    }
    return { url: await changesetViews.show(instanceId, id), title: `Changeset ${id}` };
}

// The page only reads.
async function respond({ req, url, route, send }, id) {
    if (req.method !== "GET") {
        return false;
    }
    const sendJson = (value) => send(200, "application/json", JSON.stringify(value));
    if (route === "") {
        return send(200, "text/html; charset=utf-8", readFileSync(CANVAS_PAGE));
    }
    if (route === "changeset") {
        const answer = await read(`changeset ${id}`, CHANGESET, { id });
        // The address this Copilot session attached as, so the page can tell it from other watchers.
        const own = recordedSession(id);
        return sendJson({ changeset: id, self: own ? `${id}/${own}` : null, ...answer });
    }
    if (route === "pulls") {
        // The changeset that holds the commit job: this one or one under it.
        const changeset = changesetIdOf(url.searchParams.get("changeset"));
        const commit = url.searchParams.get("commit") ?? "";
        if (!changeset || !/^[\w-]{1,64}$/.test(commit)) {
            return send(400, "text/plain", "Bad request");
        }
        return sendJson(await read(`pulls ${changeset} ${commit}`, PULL_REQUESTS, { id: changeset, commit }));
    }
    if (route === "board") {
        // This changeset's board or the board of one under it.
        const changeset = changesetIdOf(url.searchParams.get("changeset"));
        if (!changeset) {
            return send(400, "text/plain", "Bad request");
        }
        return sendJson(await readBoard(changeset));
    }
    return false;
}

// Reads a board a page at a time, up to BOARD_PAGES, into one answer shaped like the first page's.
// The pages are shared with other reads in flight, so the answer is a copy.
async function readBoard(id) {
    const messagesOf = (answer) => answer.data?.organization?.changesets?.edges?.[0]?.node?.review?.messageBoard?.messages;
    let whole = null;
    let after = null;
    for (let page = 0; page < BOARD_PAGES; page++) {
        const answer = await read(`board ${id} ${after ?? ""}`, BOARD, after ? { id, after } : { id });
        const messages = messagesOf(answer);
        if (!whole) {
            whole = structuredClone(answer);
        } else if (messages) {
            messagesOf(whole).edges.push(...messages.edges);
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
// read fell short, why. A response can hold data and errors both.
function graphql(query, variables) {
    return new Promise((resolve) => {
        const answer = (data, error) => resolve({ readAt: new Date().toISOString(), data: data ?? null, error: error ?? null });
        const started = Date.now();
        const args = Object.entries(variables).flatMap(([name, value]) => ["-f", `${name}=${value}`]);
        runMod(["graphql", ...args, "-"], query, READ_TIMEOUT_MS, (run) => {
            if (run.error !== undefined) {
                return answer(null, run.error);
            }
            let response = null;
            try {
                response = JSON.parse(run.out);
            } catch {
                // no response printed
            }
            const errors = (response?.errors ?? []).map((e) => e.message).join("\n");
            log(`read ${variables.id} with mod graphql in ${Date.now() - started} ms, exit ${run.code}`);
            answer(response?.data, run.timedOut ? `Moderne did not answer within ${READ_TIMEOUT_MS / 1000} seconds.` :
                errors || (run.code === 0 ? null : wentWrong(run.err) || `mod graphql exited with ${run.code}.`));
        });
    });
}

// Runs mod with input on stdin, and kills it once timeoutMs pass. Calls done with { error } when mod cannot
// run, and with { code, out, err, timedOut } when it closes. Both can come, and the first is the answer.
function runMod(args, input, timeoutMs, done) {
    const mod = findMod();
    if (!mod) {
        return done({ error: NO_MOD });
    }
    const child = spawnMod(mod, args);
    let out = "";
    let err = "";
    let timedOut = false;
    child.stdout.on("data", (data) => (out += data));
    child.stderr.on("data", (data) => (err += data));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const timer = setTimeout(() => {
        timedOut = true;
        kill(child);
    }, timeoutMs);
    child.on("error", (e) => {
        clearTimeout(timer);
        done({ error: e.message });
    });
    child.on("close", (code) => {
        clearTimeout(timer);
        done({ code, out, err, timedOut });
    });
}
