// Drives Moderne's Copilot extension against a stub of the Copilot SDK (copilot-sdk-stub) and a stand-in mod
// (fake-mod/mod.cjs), with no Copilot and no Moderne.
// Usage: node test/driver.mjs [scenario ...]
//
// Everything a run makes goes to test/work: the extension laid out as the plugin has it, the stub where node
// resolves @github/copilot-sdk from there, a launcher for the stand-in mod, and each scenario's files in runs/.
import { spawn } from "node:child_process";
import { createServer, request } from "node:http";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, symlinkSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, runInContext } from "node:vm";
import { DatabaseSync } from "node:sqlite";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..", "com.github.copilot", "extensions", "moderne");
const WORK = join(HERE, "work");
const EXT_DIR = join(WORK, "extensions", "moderne");
const EXT = join(EXT_DIR, "extension.mjs");
const RUNS = join(WORK, "runs");
const FAKE_MOD_DIR = join(WORK, "bin");
const WINDOWS = process.platform === "win32";
const CS = "20261111120000-AbCdE";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setUp() {
    rmSync(WORK, { recursive: true, force: true });
    mkdirSync(EXT_DIR, { recursive: true });
    cpSync(join(HERE, "copilot-sdk-stub"), join(WORK, "node_modules", "@github", "copilot-sdk"), { recursive: true });
    mkdirSync(FAKE_MOD_DIR);
    const fakeMod = join(HERE, "fake-mod", "mod.cjs");
    if (WINDOWS) {
        // The extension runs mod.cmd through cmd.exe there.
        writeFileSync(join(FAKE_MOD_DIR, "mod.cmd"), `@"${process.execPath}" "${fakeMod}" %*\r\n`);
    } else {
        writeFileSync(join(FAKE_MOD_DIR, "mod"), `#!${process.execPath}\nrequire(${JSON.stringify(fakeMod)});\n`, { mode: 0o755 });
    }
}

// The PATH of an extension: these folders, then the system's own, which hold no mod.
const pathOf = (...dirs) => [...dirs, ...(WINDOWS ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"])]
    .join(delimiter);

// A folder the extension made for an inbox under the run's temporary folder, as the stand-in mod logs its arguments.
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const inboxArg = (dir) => `${escapeRegExp(JSON.stringify(join(dir, "tmp", "moderne-inbox-")).slice(1, -1))}[^"]+`;

let failures = 0;
function check(name, ok, detail) {
    if (!ok) {
        failures++;
    }
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail !== undefined ? `  :: ${JSON.stringify(detail)}` : ""}`);
}

function prepare(name, transform) {
    const dir = join(RUNS, name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "tmp"), { recursive: true });
    // The plugin's folder as it ships, then the entry point, which a scenario may change.
    cpSync(SRC, EXT_DIR, { recursive: true });
    const source = readFileSync(join(SRC, "extension.mjs"), "utf8");
    writeFileSync(EXT, transform ? transform(source) : source);
    return dir;
}

// Each run keeps its records in a CLI home of its own, and its home is a folder of its own, so neither the
// real ~/.moderne/cli nor a real mod is ever reached. Unless a scenario names its own, the terminal and the browser are
// stand-ins, so a session or a page the extension opens never reaches the machine running the tests.
let started = 0;
function startExt(dir, env, options = {}) {
    const environment = {
        HOME: join(dir, "home"),
        PATH: pathOf(FAKE_MOD_DIR),
        TMPDIR: join(dir, "tmp"),
        MODERNE_CLI_HOME: join(dir, "cli-home"),
        HARNESS_OUT: join(dir, "out.jsonl"),
        HARNESS_EXT: String(++started),
        FAKE_MOD_LOG: join(dir, "fake-mod.log"),
        FAKE_MOD_STATE: join(dir, "fake-mod-state.json"),
        FAKE_LOGIN_TOKEN: LOGIN_TOKEN,
        ...(WINDOWS ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
            TEMP: join(dir, "tmp"), TMP: join(dir, "tmp") } : {}),
        ...env,
    };
    environment.MODERNE_TERMINAL ??= fakeTerminal(dir).file;
    environment.BROWSER ??= fakeBrowser(dir, join(dir, "opened.txt"));
    if (WINDOWS) {
        environment.USERPROFILE = environment.HOME;
    }
    const child = spawn(process.execPath, [EXT], {
        ...options,
        env: environment,
        stdio: ["pipe", "pipe", "pipe"],
    });
    const run = { child, stdout: "", stderr: "" };
    child.stdout.on("data", (d) => (run.stdout += d));
    child.stderr.on("data", (d) => (run.stderr += d));
    run.exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal, at: Date.now() })));
    return run;
}

const records = (dir) => existsSync(join(dir, "out.jsonl"))
    ? readFileSync(join(dir, "out.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
const sends = (dir) => records(dir).filter((r) => r.kind === "send");
const tools = (dir) => records(dir).filter((r) => r.kind === "tool");
// Whether a tool call returned the failure result the agent reads: "<what>: <reason>". Copilot tells the agent
// only that a tool which throws failed, so a call that threw (error is set) fails this.
const failedWith = (call, what, reason) => call?.error === undefined && call?.result?.resultType === "failure" &&
    call.result.textResultForLlm === `${what}: ${reason}` && call.result.error === reason;
const fakeLog = (dir) => existsSync(join(dir, "fake-mod.log")) ? readFileSync(join(dir, "fake-mod.log"), "utf8") : "";
const fakePids = (dir) => [...fakeLog(dir).matchAll(/pid=(\d+) start/g)].map((m) => Number(m[1]));
// The arguments of each mod started, in order.
const fakeStarts = (dir) => [...fakeLog(dir).matchAll(/pid=\d+ start (\[.*?\]) ppid=/g)].map((m) => JSON.parse(m[1]));
const COPILOT_SESSION = "4111ea82-581c-4dd6-9ed2-7586b5437d77";
const recordOf = (dir, home = join(dir, "cli-home"), id = COPILOT_SESSION) => join(home, "agent", "copilot-sessions", `${id}.json`);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
// The sessions a record lists, whether it names the sessions home or, written before, is the list alone.
const sessionsIn = (file) => {
    const read = readJson(file);
    return Array.isArray(read) ? read : read.sessions;
};
// The closes each fake mod was asked for, in order: the address, and the extension that asked.
const fakeCloseCalls = (dir) => [...fakeLog(dir).matchAll(/pid=\d+ close (\[.*?\]) by=(\d+)$/gm)]
    .map((m) => ({ args: JSON.parse(m[1]), address: JSON.parse(m[1])[2], by: Number(m[2]) }));
const fakeCloses = (dir) => fakeCloseCalls(dir).map((c) => c.address);
const SWEEP_SKIP = "not closing the sessions of deleted Copilot sessions";
const iso = (s) => typeof s === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s);

function put(inbox, id, body) { // the way mod writes: .tmp, then rename
    writeFileSync(join(inbox, `${id}.json.tmp`), JSON.stringify(body));
    renameSync(join(inbox, `${id}.json.tmp`), join(inbox, `${id}.json`));
}

async function until(fn, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (fn()) {
            return true;
        }
        await sleep(50);
    }
    return fn();
}

function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

const scenarios = {
    async delivery() {
        const dir = prepare("delivery");
        const inbox = join(dir, "inbox");
        mkdirSync(inbox);
        put(inbox, "a", { id: "a", prompt: "Message from goal: from a", source: "agent-moderne" });
        put(inbox, "b", { id: "b", prompt: "already sent" });
        writeFileSync(join(inbox, "b.sent.json"), "{}");

        const run = startExt(dir, { MOD_AGENT_INBOX: inbox, TAKE_DELAY_MS: "300" });
        await until(() => existsSync(join(inbox, "a.taken.json")));
        await sleep(300);
        const tPut = Date.now();
        put(inbox, "h", { id: "h", prompt: "Message from goal: from h" });
        await until(() => existsSync(join(inbox, "h.taken.json")));
        const sendH = sends(dir).find((r) => r.options.prompt.endsWith("from h"));
        check("delivery: the watch delivers a new message at once", sendH && sendH.t - tPut < 1000, sendH && sendH.t - tPut);

        // mod removes the inbox and makes it again: the rescan picks the new one up. The extension sees the files
        // go and can write one while they do, which fails the removal with ENOTEMPTY, so it tries again.
        rmSync(inbox, { recursive: true, maxRetries: 10, retryDelay: 50 });
        await sleep(1200);
        mkdirSync(inbox);
        const tPutI = Date.now();
        put(inbox, "i", { id: "i", prompt: "Message from goal: from i" });
        await until(() => existsSync(join(inbox, "i.sent.json")), 8000);
        const sendI = sends(dir).find((r) => r.options.prompt.endsWith("from i"));
        check("delivery: a removed and remade inbox is picked up again", !!sendI, fakeLog(dir));
        console.log(`      (remade inbox: sent after ${sendI ? sendI.t - tPutI : "-"} ms)`);
        await until(() => existsSync(join(inbox, "i.taken.json")));

        const tClose = Date.now();
        run.child.stdin.end();
        const exit = await run.exited;
        check("delivery: closing stdin stops the extension with code 0", exit.code === 0, exit);
        check("delivery: it stops quickly with nothing attached", exit.at - tClose < 1000, exit.at - tClose);
        check("delivery: stderr names why it stopped", run.stderr.includes("stopping: Copilot closed stdin"), run.stderr);
        check("delivery: nothing on stdout", run.stdout === "", run.stdout);

        const prompts = sends(dir).map((s) => s.options.prompt);
        check("delivery: sends a, h and i once each, and none of the others", JSON.stringify(prompts) === JSON.stringify(
            ["Message from goal: from a", "Message from goal: from h", "Message from goal: from i"]), prompts);
        // The first inbox went away with a's and h's acks; i lives in the remade one.
        const sent = readJson(join(inbox, "i.sent.json"));
        check("delivery: .sent.json of the remade inbox carries the messageId", sent.messageId === sendI?.messageId, { sent, sendI });
        check("delivery: .taken.json written there too", iso(readJson(join(inbox, "i.taken.json")).takenAt));
        check("delivery: no .tmp left behind", readdirSync(inbox).every((f) => !f.endsWith(".tmp")), readdirSync(inbox));
    },
};

scenarios.acks = async function () {
    const dir = prepare("acks");
    const inbox = join(dir, "inbox");
    mkdirSync(inbox);
    put(inbox, "a", { id: "a", prompt: "Message from goal: from a" });
    put(inbox, "b", { id: "b", prompt: "already sent" });
    writeFileSync(join(inbox, "b.sent.json"), "{}");
    put(inbox, "c", { id: "c", prompt: "already failed" });
    writeFileSync(join(inbox, "c.failed.json"), "{}");
    put(inbox, "d", { id: "d" });
    writeFileSync(join(inbox, "e.json.tmp"), "{\"prompt\":\"half writ");
    put(inbox, "f", { id: "f", prompt: "claimed by a sender that crashed" });
    writeFileSync(join(inbox, "f.sent.json.tmp"), "");
    writeFileSync(join(inbox, "g.sent.json"), "{}");
    put(inbox, "x", { id: "x", prompt: "Message from goal: boom" });

    const run = startExt(dir, { MOD_AGENT_INBOX: inbox, SEND_FAIL: "boom" });
    await until(() => existsSync(join(inbox, "a.taken.json")) && existsSync(join(inbox, "x.failed.json")));
    await sleep(300);
    const sent = readJson(join(inbox, "a.sent.json"));
    const send = sends(dir).find((r) => r.options.prompt.endsWith("from a"));
    check("acks: .sent.json carries the messageId send returned", sent.messageId === send?.messageId, { sent, send });
    check("acks: sentAt is ISO-8601 UTC", iso(sent.sentAt), sent);
    check("acks: .taken.json has takenAt", iso(readJson(join(inbox, "a.taken.json")).takenAt));
    const failedD = readJson(join(inbox, "d.failed.json"));
    check("acks: a message without a prompt fails", failedD.error === "The message has no prompt." && iso(failedD.failedAt), failedD);
    check("acks: it is never handed to the session", !sends(dir).some((s) => s.options.prompt === undefined));
    const failedX = readJson(join(inbox, "x.failed.json"));
    check("acks: a send that throws writes .failed.json", failedX.error === "fake send failure" && iso(failedX.failedAt), failedX);
    check("acks: a failed message has no .sent.json or claim left", !existsSync(join(inbox, "x.sent.json")) && !existsSync(join(inbox, "x.sent.json.tmp")));
    const prompts = sends(dir).map((s) => s.options.prompt).sort();
    check("acks: only a and x reach session.send (b, c acked; e half written; f claimed; g an ack)",
        JSON.stringify(prompts) === JSON.stringify(["Message from goal: boom", "Message from goal: from a"]), prompts);
    check("acks: every send is immediate with source agent-moderne",
        sends(dir).every((s) => s.options.mode === "immediate" && s.options.source === "agent-moderne"), sends(dir));
    check("acks: no stray files", readdirSync(inbox).sort().join(" ") ===
        "a.json a.sent.json a.taken.json b.json b.sent.json c.failed.json c.json d.failed.json d.json e.json.tmp f.json f.sent.json.tmp g.sent.json x.failed.json x.json",
        readdirSync(inbox).sort());

    // restart: nothing is sent again
    run.child.kill("SIGTERM");
    const exit = await run.exited;
    check("acks: SIGTERM stops it with code 0", exit.code === 0 && run.stderr.includes("stopping: SIGTERM"), { exit, stderr: run.stderr });
    const before = sends(dir).length;
    const again = startExt(dir, { MOD_AGENT_INBOX: inbox });
    await sleep(1500);
    check("acks: a restart sends nothing twice", sends(dir).length === before, sends(dir).slice(before));
    again.child.stdin.end();
    await again.exited;
    check("acks: nothing on stdout", run.stdout === "" && again.stdout === "", run.stdout + again.stdout);
};

scenarios.takenBeforeSendReturns = async function () {
    const dir = prepare("taken-before");
    const inbox = join(dir, "inbox");
    mkdirSync(inbox);
    const run = startExt(dir, { MOD_AGENT_INBOX: inbox, TAKE: "before" });
    await sleep(300);
    put(inbox, "a", { id: "a", prompt: "Message from goal: idle session" });
    const ok = await until(() => existsSync(join(inbox, "a.taken.json")), 3000);
    check("taken before send returns: .taken.json still written", ok, readdirSync(inbox));
    run.child.stdin.end();
    await run.exited;
};

scenarios.twoWatchers = async function () {
    const dir = prepare("two-watchers");
    const inbox = join(dir, "inbox");
    mkdirSync(inbox);
    const one = startExt(dir, { MOD_AGENT_INBOX: inbox });
    const two = startExt(dir, { MOD_AGENT_INBOX: inbox });
    await until(() => one.stderr.includes(`watching ${inbox}`) && two.stderr.includes(`watching ${inbox}`));
    for (let i = 0; i < 30; i++) {
        put(inbox, `m${i}`, { id: `m${i}`, prompt: `Message from goal: ${i}` });
    }
    await until(() => readdirSync(inbox).filter((f) => f.endsWith(".taken.json")).length === 30, 8000);
    await sleep(6000); // past a rescan
    const prompts = sends(dir).map((s) => s.options.prompt);
    check("two watchers: each of 30 messages is sent exactly once", prompts.length === 30 && new Set(prompts).size === 30, prompts.length);
    check("two watchers: both took part", new Set(sends(dir).map((s) => s.pid)).size === 2, [...new Set(sends(dir).map((s) => s.pid))]);
    one.child.stdin.end();
    two.child.stdin.end();
    await Promise.all([one.exited, two.exited]);
};

scenarios.nothingWithoutInbox = async function () {
    const dir = prepare("idle");
    const run = startExt(dir, {});
    await sleep(800);
    const join_ = records(dir).find((r) => r.kind === "join");
    check("idle: registers three tools, moderne_attach, moderne_unbox and moderne_start_agent",
        sameJson(join_?.tools.map((t) => t.name), ["moderne_attach", "moderne_unbox", "moderne_start_agent"]), join_);
    check("idle: no hooks or other session config", JSON.stringify(join_?.configKeys) === JSON.stringify(["tools", "canvases"]), join_?.configKeys);
    check("idle: no tool skips permission", join_?.tools.every((t) => t.skipPermission === undefined), join_?.tools);
    console.log(`      (tool: ${JSON.stringify(join_?.tools[0])})`);
    check("idle: no mod started", fakeLog(dir) === "", fakeLog(dir));
    check("idle: no inbox made", readdirSync(join(dir, "tmp")).length === 0, readdirSync(join(dir, "tmp")));
    check("idle: no record made", !existsSync(join(dir, "cli-home")));
    check("idle: logs only that it does not sweep, with no workspace path",
        run.stderr.trim().split("\n").length === 1 && run.stderr.includes(`${SWEEP_SKIP}: Copilot gave no workspace path`), run.stderr);
    run.child.kill("SIGTERM");
    const exit = await run.exited;
    check("idle: SIGTERM stops it with code 0", exit.code === 0, exit);
};

scenarios.attach = async function () {
    const dir = prepare("attach");
    const run = startExt(dir, {
        CALL_TOOL: JSON.stringify([{ changeset: CS }, { changeset: `moderne://changeset/${CS}` }]),
        FAKE_MSG_PROMPT: "Message from goal-agent at 20261111120000-AbCdE/20261111115000-GoAl1: what is your address?",
    });
    await until(() => tools(dir).length === 2);
    const [first, second] = tools(dir);
    const address = `${CS}/20261111150000-FaKe1`;
    check("attach: tells the agent what to tell the user, then its address", first?.result?.startsWith(`Attached to changeset ${CS}. Tell the user only`) &&
        first.result.includes(`What follows is for you, not the user.\n\nYour address is ${address}.`), first);
    check("attach: says messages arrive as user messages and to name the address",
        /arrive here as user messages/.test(first?.result) && /`mod agent send`, and name your address/.test(first?.result), first?.result);
    check("attach: says the user supervises the work, so answers are about the work and not how they were found",
        /The user supervises this changeset's work and steers it\./.test(first?.result) && /Leave out how you found it/.test(first?.result), first?.result);
    check("attach: says how to read the changeset and its boards with mod graphql",
        first?.result?.includes(`    mod graphql -f id=${CS} '\n      query($id: ID!) {`) &&
        first?.result?.includes("    mod graphql -f id=<changeset id> '\n      query($id: ID!, $after: String, $where: MessageBoardMessageWhereInput) {"),
        first?.result);
    console.log(`      (result: ${JSON.stringify(first?.result)})`);
    check("attach: a second call for the same changeset returns the same address", second?.result === first?.result, second);
    check("attach: mod is started once per changeset", fakePids(dir).length === 1, fakeLog(dir));
    check("attach: mod gets agent attach <changeset> --inbox <dir> --json",
        new RegExp(`start \\["agent","attach","${CS}","--inbox","${inboxArg(dir)}","--json"\\]`).test(fakeLog(dir)), fakeLog(dir));
    await until(() => /inbox has 20261111150100-MsG01\.taken\.json/.test(fakeLog(dir)));
    const send = sends(dir)[0];
    check("attach: the message mod wrote reaches the session", send?.options.prompt.startsWith("Message from goal-agent") && send?.options.mode === "immediate", send);
    check("attach: mod sees .sent.json and .taken.json", /\.sent\.json \{"messageId":"msg-/.test(fakeLog(dir)) && /\.taken\.json \{"takenAt":"/.test(fakeLog(dir)), fakeLog(dir));
    check("attach: stdout noise and stderr are logged, not returned",
        run.stderr.includes("mod: noise on stdout") && run.stderr.includes("mod: [modw] wrapper noise"), run.stderr);
    const inboxDir = readdirSync(join(dir, "tmp"))[0];

    const t0 = Date.now();
    run.child.kill("SIGTERM");
    const exit = await run.exited;
    check("attach: SIGTERM stops the extension with code 0", exit.code === 0, exit);
    check("attach: mod gets stdin EOF and exits", /stdin EOF/.test(fakeLog(dir)) && /exit 0 after EOF/.test(fakeLog(dir)), fakeLog(dir));
    check("attach: the extension waits only for mod (well under 3 s)", exit.at - t0 < 1500, exit.at - t0);
    await sleep(200);
    check("attach: no mod left running", fakePids(dir).every((p) => !alive(p)), fakePids(dir));
    check("attach: the inbox is removed", !existsSync(join(dir, "tmp", inboxDir)), readdirSync(join(dir, "tmp")));
    check("attach: nothing on stdout", run.stdout === "", run.stdout);
};

scenarios.attachGroupSigterm = async function () {
    // Copilot signals the extension's whole process group; mod must still see stdin close first.
    const dir = prepare("attach-group-sigterm");
    const run = startExt(dir, { CALL_TOOL: JSON.stringify([{ changeset: CS }]) }, { detached: true });
    await until(() => tools(dir).length === 1);
    process.kill(-run.child.pid, "SIGTERM");
    const exit = await run.exited;
    const log = fakeLog(dir);
    check("group SIGTERM: mod sees stdin EOF, not SIGTERM", /stdin EOF/.test(log) && !/SIGTERM/.test(log), log);
    check("group SIGTERM: extension exits 0", exit.code === 0, exit);
    await sleep(200);
    check("group SIGTERM: no mod left running", fakePids(dir).every((p) => !alive(p)), fakePids(dir));
};

scenarios.attachIgnoresEof = async function () {
    const dir = prepare("attach-ignores-eof");
    const run = startExt(dir, { CALL_TOOL: JSON.stringify([{ changeset: CS }]), FAKE_IGNORE_EOF: "1" });
    await until(() => tools(dir).length === 1);
    const t0 = Date.now();
    run.child.kill("SIGTERM");
    const exit = await run.exited;
    const log = fakeLog(dir);
    check("ignores EOF: mod gets EOF first, then SIGTERM", log.indexOf("stdin EOF") >= 0 && log.indexOf("SIGTERM") > log.indexOf("stdin EOF"), log);
    check("ignores EOF: SIGTERM comes about 3 s later", exit.at - t0 >= 2900 && exit.at - t0 < 4000, exit.at - t0);
    check("ignores EOF: extension exits 0", exit.code === 0, exit);
    await sleep(200);
    check("ignores EOF: no mod left running", fakePids(dir).every((p) => !alive(p)), fakePids(dir));
};

scenarios.attachExtensionKilled = async function () {
    const dir = prepare("attach-killed");
    const run = startExt(dir, { CALL_TOOL: JSON.stringify([{ changeset: CS }]) });
    await until(() => tools(dir).length === 1);
    run.child.kill("SIGKILL");
    await run.exited;
    // The stand-in mod logs the EOF and its exit one after the other, so wait for the exit.
    const ok = await until(() => /exit 0 after EOF/.test(fakeLog(dir)), 3000);
    check("killed hard: mod still sees stdin EOF and exits", ok && /stdin EOF/.test(fakeLog(dir)), fakeLog(dir));
    await sleep(200);
    check("killed hard: no mod left running", fakePids(dir).every((p) => !alive(p)), fakePids(dir));
};

scenarios.attachProcessExit = async function () {
    // The bootstrap calls process.exit(0) when Copilot is gone; the exit handler kills mod.
    const dir = prepare("attach-process-exit", (s) => s + "\nsetTimeout(() => process.exit(0), 2500);\n");
    const run = startExt(dir, { CALL_TOOL: JSON.stringify([{ changeset: CS }]), FAKE_IGNORE_EOF: "1" });
    await run.exited;
    await sleep(300);
    check("process.exit: mod gets SIGTERM from the exit handler", /SIGTERM/.test(fakeLog(dir)), fakeLog(dir));
    check("process.exit: no mod left running", fakePids(dir).every((p) => !alive(p)), fakePids(dir));
};

scenarios.attachFails = async function () {
    const dir = prepare("attach-fails");
    const run = startExt(dir, { CALL_TOOL: JSON.stringify([{ changeset: CS }, { changeset: CS }]), FAKE_FAIL: "1" });
    await until(() => tools(dir).length === 2);
    const [first, second] = tools(dir);
    check("mod fails: the tool returns a failure carrying mod's stderr",
        failedWith(first, `Couldn't attach to changeset ${CS}`, "Not logged in to Moderne. Run mod config moderne login."), first);
    check("mod fails: a later call tries again", fakePids(dir).length === 2 && sameJson(second?.result, first?.result), { pids: fakePids(dir), second });
    await sleep(200);
    check("mod fails: no inbox left", readdirSync(join(dir, "tmp")).length === 0, readdirSync(join(dir, "tmp")));
    run.child.stdin.end();
    await run.exited;
};

// The changeset is not there, as when a goal has not made it yet. The agent reads what mod said went wrong,
// without the wrapper's noise or mod's banner.
scenarios.attachNoChangeset = async function () {
    const dir = prepare("attach-no-changeset");
    const why = `No changeset ${CS} was found on https://dev.moderne.io`;
    const run = startExt(dir, { CALL_TOOL: JSON.stringify([{ changeset: CS }]), FAKE_FAIL_WHY: why });
    await until(() => tools(dir).length === 1);
    const call = tools(dir)[0];
    check("no changeset: the tool returns a failure with mod's reason, and does not throw",
        failedWith(call, `Couldn't attach to changeset ${CS}`, why), call);
    console.log(`      (result: ${JSON.stringify(call?.result)})`);
    check("no changeset: mod's report is still logged on stderr", run.stderr.includes(`mod: ${why}`), run.stderr);
    await sleep(200);
    check("no changeset: no inbox left", readdirSync(join(dir, "tmp")).length === 0, readdirSync(join(dir, "tmp")));
    run.child.stdin.end();
    await run.exited;
};

scenarios.attachEndsOnItsOwn = async function () {
    const dir = prepare("attach-ends");
    const run = startExt(dir, { CALL_TOOL: JSON.stringify([{ changeset: CS }]), FAKE_EXIT_AFTER_MS: "500" });
    await until(() => records(dir).some((r) => r.kind === "log"));
    const log = records(dir).find((r) => r.kind === "log");
    check("ends on its own: a warning says messages wait in Moderne, not that the session ended",
        log?.message === `Stopped following changeset ${CS}. Messages to ${CS}/20261111150000-FaKe1 wait in Moderne. ` +
        "Following it again picks them up." && log.options.level === "warning", log);
    console.log(`      (warning: ${JSON.stringify(log?.message)})`);
    check("ends on its own: the record keeps the session", sameJson(sessionsIn(recordOf(dir, undefined, "harness")),
        [{ changeset: CS, session: "20261111150000-FaKe1" }]), existsSync(recordOf(dir, undefined, "harness")));
    await sleep(200);
    check("ends on its own: the inbox is removed", readdirSync(join(dir, "tmp")).length === 0, readdirSync(join(dir, "tmp")));
    run.child.stdin.end();
    const exit = await run.exited;
    check("ends on its own: the extension still stops cleanly", exit.code === 0, exit);
};

scenarios.attachTimeout = async function () {
    const dir = prepare("attach-timeout", (s) => s.replace("const ATTACH_TIMEOUT_MS = 120_000;", "const ATTACH_TIMEOUT_MS = 1_500;"));
    const run = startExt(dir, { CALL_TOOL: JSON.stringify([{ changeset: CS }]), FAKE_HANG: "1" });
    await until(() => tools(dir).length === 1);
    check("timeout: the tool returns a failure saying mod did not open a session",
        failedWith(tools(dir)[0], `Couldn't attach to changeset ${CS}`, "mod agent attach did not open a session within 1.5 seconds."), tools(dir)[0]);
    await until(() => /exit 0 after EOF/.test(fakeLog(dir)), 4000);
    check("timeout: mod is stopped", /stdin EOF/.test(fakeLog(dir)), fakeLog(dir));
    await sleep(300);
    check("timeout: no inbox left", readdirSync(join(dir, "tmp")).length === 0, readdirSync(join(dir, "tmp")));
    run.child.stdin.end();
    await run.exited;
};

scenarios.attachBadInput = async function () {
    const dir = prepare("attach-bad-input");
    const run = startExt(dir, { CALL_TOOL: JSON.stringify([{ changeset: "-rf" }, { changeset: "a b" }, {}, { changeset: "x;rm -rf /" }]) });
    await until(() => tools(dir).length === 4);
    for (const t of tools(dir)) {
        check(`bad input ${JSON.stringify(t.args)}: refused with a failure result`, failedWith(t, "Couldn't attach",
            `"${String(t.args.changeset ?? "").trim()}" is not a changeset id, such as 20261027120000-AbCdE.`), t);
    }
    console.log(`      (result: ${JSON.stringify(tools(dir)[0]?.result)})`);
    check("bad input: mod never started", fakePids(dir).length === 0, fakeLog(dir));
    run.child.stdin.end();
    await run.exited;
};

scenarios.findMod = async function () {
    // GUI PATH, mod only under ~/.moderne/cli/bin (as the installer puts it), symlinked like mod -> modw
    const dir = prepare("find-mod");
    const home = join(dir, "home");
    mkdirSync(join(home, ".moderne", "cli", "bin"), { recursive: true });
    symlinkSync(join(FAKE_MOD_DIR, "mod"), join(home, ".moderne", "cli", "bin", "modw"));
    symlinkSync("modw", join(home, ".moderne", "cli", "bin", "mod"));
    mkdirSync(join(home, "notmod", "mod"), { recursive: true }); // a directory named mod on the PATH is skipped
    const run = startExt(dir, { HOME: home, MODERNE_CLI_HOME: undefined, PATH: pathOf(join(home, "notmod")),
        HARNESS_SESSION_ID: COPILOT_SESSION, CALL_TOOL: JSON.stringify([{ changeset: CS }]) });
    await until(() => tools(dir).length === 1);
    check("find mod: found in ~/.moderne/cli/bin with a GUI PATH", tools(dir)[0]?.result?.startsWith("Attached"), tools(dir)[0]);
    check("find mod: logs which mod it started", run.stderr.includes(`starting ${join(home, ".moderne", "cli", "bin", "mod")} agent attach`), run.stderr);
    check("record: without MODERNE_CLI_HOME it is under ~/.moderne/cli", sameJson(sessionsIn(recordOf(dir, join(home, ".moderne", "cli"))),
        [{ changeset: CS, session: "20261111150000-FaKe1" }]), readdirSync(join(home, ".moderne", "cli")));
    run.child.stdin.end();
    await run.exited;

    const dir2 = prepare("find-mod-missing");
    const home2 = join(dir2, "home");
    mkdirSync(home2);
    const run2 = startExt(dir2, { HOME: home2, MODERNE_CLI_HOME: undefined, PATH: pathOf(), CALL_TOOL: JSON.stringify([{ changeset: CS }]) });
    await until(() => tools(dir2).length === 1);
    check("find mod: says so when mod is nowhere", failedWith(tools(dir2)[0], `Couldn't attach to changeset ${CS}`,
        "Cannot find the Moderne CLI. Install mod, or put it on the PATH."), tools(dir2)[0]);
    check("find mod: no inbox made when mod is missing", readdirSync(join(dir2, "tmp")).length === 0);
    run2.child.stdin.end();
    await run2.exited;

    const dir3 = prepare("find-mod-cli-home");
    const cliHome = join(dir3, "cli-home");
    mkdirSync(join(cliHome, "bin"), { recursive: true });
    symlinkSync(join(FAKE_MOD_DIR, "mod"), join(cliHome, "bin", "mod"));
    const run3 = startExt(dir3, { HOME: join(dir3, "nohome"), MODERNE_CLI_HOME: cliHome, PATH: pathOf(), CALL_TOOL: JSON.stringify([{ changeset: CS }]) });
    await until(() => tools(dir3).length === 1);
    check("find mod: honors MODERNE_CLI_HOME", tools(dir3)[0]?.result?.startsWith("Attached"), tools(dir3)[0]);
    run3.child.stdin.end();
    await run3.exited;
};

// --- one Moderne session for the life of a Copilot session -----------------------------------------

const FAKE1 = "20261111150000-FaKe1";
const FAKE2 = "20261111160000-FaKe2";
const CS2 = "20261111130000-XyZ12";
const WAIT = 20_000; // a busy machine starts node and the fake mod slowly

function writeRecord(dir, entries, home = join(dir, "cli-home"), id = COPILOT_SESSION) {
    mkdirSync(dirname(recordOf(dir, home, id)), { recursive: true });
    writeFileSync(recordOf(dir, home, id), JSON.stringify(entries));
}

scenarios.recordAndPickUp = async function () {
    const dir = prepare("record-and-pick-up");
    // The first Copilot process: the agent attaches, then Copilot stops the process.
    const first = startExt(dir, { HARNESS_SESSION_ID: COPILOT_SESSION, CALL_TOOL: JSON.stringify([{ changeset: CS }]) });
    await until(() => tools(dir).length === 1, WAIT);
    const address = `${CS}/${FAKE1}`;
    check("record: the tool returns the address", tools(dir)[0]?.result?.includes(`Your address is ${address}.`), tools(dir)[0]);
    check("record: the first attach opens a new session, with no --session",
        sameJson(fakeStarts(dir)[0]?.slice(0, 4), ["agent", "attach", CS, "--inbox"]), fakeStarts(dir));
    check("record: written for the Copilot session once attach opened it",
        existsSync(recordOf(dir)) && sameJson(sessionsIn(recordOf(dir)), [{ changeset: CS, session: FAKE1 }]),
        existsSync(recordOf(dir)) && readFileSync(recordOf(dir), "utf8"));
    check("record: under MODERNE_CLI_HOME/agent/copilot-sessions, one file per Copilot session, no .tmp left",
        sameJson(readdirSync(dirname(recordOf(dir))), [`${COPILOT_SESSION}.json`]), readdirSync(dirname(recordOf(dir))));
    first.child.stdin.end();
    const exit = await first.exited;
    check("record: Copilot stopping the process closes mod's stdin", exit.code === 0 && /stdin EOF/.test(fakeLog(dir)), fakeLog(dir));
    check("record: kept when the process stops", sameJson(sessionsIn(recordOf(dir)), [{ changeset: CS, session: FAKE1 }]));
    check("record: no warning in the timeline on a stop", !records(dir).some((r) => r.kind === "log"), records(dir).filter((r) => r.kind === "log"));

    // A new Copilot process in the same session: it picks the session up at once, before any tool call.
    const second = startExt(dir, { HARNESS_SESSION_ID: COPILOT_SESSION,
        FAKE_MSG_PROMPT: "Message from lead@acme.com through Moderne: sent while you were away" });
    await until(() => fakeStarts(dir).length === 2 && /picked up/.test(fakeLog(dir)), WAIT);
    const starts = fakeStarts(dir);
    check("pick up: a new process starts mod agent attach <changeset> --session <id> --inbox <dir> --json with no tool call",
        new RegExp(`^\\["agent","attach","${CS}","--session","${FAKE1}","--inbox","${inboxArg(dir)}","--json"\\]$`)
            .test(JSON.stringify(starts[1])) && tools(dir).length === 1, starts[1]);
    await until(() => /inbox has 20261111150100-MsG01\.taken\.json/.test(fakeLog(dir)), WAIT);
    const send = sends(dir).find((s) => s.options.prompt.endsWith("sent while you were away"));
    check("pick up: a message written once the session is picked up reaches Copilot", send?.options.mode === "immediate", sends(dir));
    check("pick up: the record stays as it was", sameJson(sessionsIn(recordOf(dir)), [{ changeset: CS, session: FAKE1 }]));
    check("pick up: no warning in the timeline", !records(dir).some((r) => r.kind === "log"), records(dir).filter((r) => r.kind === "log"));
    second.child.stdin.end();
    await second.exited;

    // A third process, where the agent calls moderne_attach while the pickup is under way: it shares that mod.
    const third = startExt(dir, { HARNESS_SESSION_ID: COPILOT_SESSION, CALL_TOOL: JSON.stringify([{ changeset: CS }]) });
    await until(() => tools(dir).length === 2, WAIT);
    check("attach again: answers the same address", tools(dir)[1]?.result === tools(dir)[0]?.result, tools(dir)[1]);
    check("attach again: picks the session up rather than opening another, with one mod",
        fakeStarts(dir).length === 3 && fakeStarts(dir)[2].includes("--session"), fakeStarts(dir));
    third.child.stdin.end();
    await third.exited;

    // Another Copilot session on this machine has a record of its own, so it picks nothing up.
    const other = startExt(dir, { HARNESS_SESSION_ID: "another-copilot-session" });
    await sleep(1000);
    check("another Copilot session picks nothing up", fakeStarts(dir).length === 3, fakeStarts(dir));
    other.child.stdin.end();
    await other.exited;
    await sleep(200);
    check("pick up: no mod left running", fakePids(dir).every((p) => !alive(p)), fakePids(dir));
};

scenarios.recordUpdatedWhenPickUpFails = async function () {
    const dir = prepare("record-updated");
    writeRecord(dir, [{ changeset: CS, session: FAKE1 }, { changeset: CS2, session: "20261111140000-OlD02" }]);
    const run = startExt(dir, { HARNESS_SESSION_ID: COPILOT_SESSION, FAKE_PICKUP_FAILS: "1",
        CALL_TOOL: JSON.stringify([{ changeset: CS }]), CALL_TOOL_DELAY_MS: "2000" });
    await until(() => records(dir).filter((r) => r.kind === "log").length === 2 && tools(dir).length === 1, WAIT);
    check("new session: one mod per recorded changeset, each with its --session",
        sameJson(fakeStarts(dir).map((a) => a.slice(2, 5)).sort(), [[CS, "--session", FAKE1], [CS2, "--session", "20261111140000-OlD02"]]),
        fakeStarts(dir));
    const recorded = sessionsIn(recordOf(dir)).sort((a, b) => a.changeset.localeCompare(b.changeset));
    check("new session: the record names the session attach reported for each changeset",
        sameJson(recorded, [{ changeset: CS, session: FAKE2 }, { changeset: CS2, session: FAKE2 }]), recorded);
    const warnings = records(dir).filter((r) => r.kind === "log").map((r) => r.message).sort();
    check("new session: the timeline says the address changed",
        warnings.includes(`Following changeset ${CS} again under a new address. Messages now go to ${CS}/${FAKE2}.`) &&
        records(dir).filter((r) => r.kind === "log").every((r) => r.options.level === "warning"), warnings);
    console.log(`      (warning: ${JSON.stringify(warnings[0])})`);
    check("new session: mod's reason is logged", run.stderr.includes(`mod: Unable to pick up session ${FAKE1}: it ended CANCELED. Opening a new session.`), run.stderr);
    check("new session: moderne_attach answers the new address, with no other mod",
        tools(dir)[0]?.result?.includes(`Your address is ${CS}/${FAKE2}.`) && fakeStarts(dir).length === 2, { tool: tools(dir)[0], starts: fakeStarts(dir) });
    run.child.stdin.end();
    await run.exited;
};

scenarios.pickUpFailsThenAttachTriesAgain = async function () {
    const dir = prepare("pick-up-fails");
    writeRecord(dir, [{ changeset: CS, session: FAKE1 }]);
    const run = startExt(dir, { HARNESS_SESSION_ID: COPILOT_SESSION, FAKE_FAIL_ONCE: join(dir, "failed-once"),
        CALL_TOOL: JSON.stringify([{ changeset: CS }]), CALL_TOOL_DELAY_MS: "2500" });
    await until(() => tools(dir).length === 1, WAIT);
    const log = records(dir).find((r) => r.kind === "log");
    check("pick up fails: the timeline says why, in mod's own words",
        log?.message === `Stopped following changeset ${CS}: Unable to read the sessions on changeset ${CS}` &&
        log.options.level === "warning", log);
    check("pick up fails: moderne_attach later picks the recorded session up",
        fakeStarts(dir).length === 2 && fakeStarts(dir).every((a) => a[3] === "--session" && a[4] === FAKE1) &&
        tools(dir)[0]?.result?.includes(`Your address is ${CS}/${FAKE1}.`), { starts: fakeStarts(dir), tool: tools(dir)[0] });
    check("pick up fails: the record stays", sameJson(sessionsIn(recordOf(dir)), [{ changeset: CS, session: FAKE1 }]));
    run.child.stdin.end();
    await run.exited;
};

scenarios.recordEdgeCases = async function () {
    // A record that cannot be read is no record: nothing is picked up, and the next attach rewrites it.
    const dir = prepare("record-unreadable");
    mkdirSync(dirname(recordOf(dir)), { recursive: true });
    writeFileSync(recordOf(dir), "{not json");
    const run = startExt(dir, { HARNESS_SESSION_ID: COPILOT_SESSION, CALL_TOOL: JSON.stringify([{ changeset: CS }]), CALL_TOOL_DELAY_MS: "800" });
    await until(() => tools(dir).length === 1, WAIT);
    check("unreadable record: no pickup, and the attach opens a new session",
        fakeStarts(dir).length === 1 && !fakeStarts(dir)[0].includes("--session"), fakeStarts(dir));
    check("unreadable record: rewritten after the attach", sameJson(sessionsIn(recordOf(dir)), [{ changeset: CS, session: FAKE1 }]));
    run.child.stdin.end();
    await run.exited;

    // A Copilot session id that cannot name a file gets no record, and attach still works.
    const dir2 = prepare("record-no-session-id");
    const run2 = startExt(dir2, { HARNESS_SESSION_ID: "../escape", CALL_TOOL: JSON.stringify([{ changeset: CS }]) });
    await until(() => tools(dir2).length === 1, WAIT);
    check("no usable session id: attach works", tools(dir2)[0]?.result?.startsWith("Attached"), tools(dir2)[0]);
    check("no usable session id: no record anywhere", !existsSync(join(dir2, "cli-home")) && !existsSync(join(dir2, "escape.json")),
        existsSync(join(dir2, "cli-home")) && readdirSync(join(dir2, "cli-home")));
    run2.child.stdin.end();
    await run2.exited;

    // A record entry that names no session or no changeset is skipped.
    const dir3 = prepare("record-bad-entries");
    writeRecord(dir3, [{ changeset: "-rf", session: FAKE1 }, { changeset: CS, session: "--json" }, { changeset: CS }, null, "x"]);
    const run3 = startExt(dir3, { HARNESS_SESSION_ID: COPILOT_SESSION });
    await sleep(1000);
    check("bad entries: none is picked up", fakeStarts(dir3).length === 0, fakeStarts(dir3));
    run3.child.stdin.end();
    await run3.exited;
};

// --- closing the sessions of deleted Copilot sessions ------------------------------------------------

const DELETED = "0d1e7ed0-0000-4000-8000-000000000001";
const DELETED2 = "0d1e7ed0-0000-4000-8000-000000000002";
const ALIVE = "a11ce000-0000-4000-8000-000000000003";
const ELSEWHERE = "e15e0000-0000-4000-8000-000000000004";
const OLD = "01d00000-0000-4000-8000-000000000005";
const SECOND = "5ec0d000-0000-4000-8000-000000000006";
const CS3 = "20261111140000-ThRe3";
const left = (n) => ({ changeset: [CS, CS2, CS3][n % 3], session: `20261111170000-LeFt${n}` });

// A Copilot sessions home that holds this session's folder, and what makes the extension that session.
function sessionsHome(dir, { own = true } = {}) {
    const home = join(dir, "copilot-home", "session-state");
    mkdirSync(own ? join(home, COPILOT_SESSION) : home, { recursive: true });
    return { home, env: { HARNESS_SESSION_ID: COPILOT_SESSION, HARNESS_WORKSPACE_PATH: join(home, COPILOT_SESSION) } };
}

const recordText = (dir, id) => readFileSync(recordOf(dir, undefined, id), "utf8");
const timeline = (dir) => records(dir).filter((r) => r.kind === "log");

scenarios.sweepClosesDeletedSessions = async function () {
    const dir = prepare("sweep-closes-deleted");
    const { home, env } = sessionsHome(dir);
    mkdirSync(join(home, ALIVE));
    const [a, b, c] = [left(0), left(1), left(2)];
    writeRecord(dir, { sessionsHome: home, sessions: [a, b, c] }, undefined, DELETED);
    writeRecord(dir, { sessionsHome: home, sessions: [left(3)] }, undefined, ALIVE);
    writeRecord(dir, { sessionsHome: join(dir, "another-copilot-home"), sessions: [left(4)] }, undefined, ELSEWHERE);
    writeRecord(dir, [left(5)], undefined, OLD);
    writeRecord(dir, { sessionsHome: home, sessions: [left(6)] }, undefined, COPILOT_SESSION);
    const before = { [ALIVE]: recordText(dir, ALIVE), [ELSEWHERE]: recordText(dir, ELSEWHERE), [OLD]: recordText(dir, OLD) };
    const run = startExt(dir, { ...env, FAKE_CLOSE_RESULTS: JSON.stringify({
        [`${b.changeset}/${b.session}`]: "ALREADY_ENDED", [`${c.changeset}/${c.session}`]: "NOT_FOUND" }) });
    await until(() => !existsSync(recordOf(dir, undefined, DELETED)), WAIT);
    await sleep(1000);
    const address = (e) => `${e.changeset}/${e.session}`;
    check("sweep: the sessions of a Copilot session whose folder is gone are closed with mod agent close <address> --json",
        sameJson(fakeCloseCalls(dir).map((x) => x.args).sort(), [a, b, c].map((e) => ["agent", "close", address(e), "--json"]).sort()),
        fakeCloseCalls(dir));
    check("sweep: its record is removed once Moderne has each closed, now, before, or never there",
        !existsSync(recordOf(dir, undefined, DELETED)));
    check("sweep: a record whose Copilot session folder exists is untouched", recordText(dir, ALIVE) === before[ALIVE]);
    check("sweep: a record from another sessions home is untouched", recordText(dir, ELSEWHERE) === before[ELSEWHERE]);
    check("sweep: a record without a sessions home is untouched", recordText(dir, OLD) === before[OLD]);
    check("sweep: this session's own record is kept", sameJson(sessionsIn(recordOf(dir)), [left(6)]));
    check("sweep: each close is logged on stderr",
        run.stderr.includes(`closed ${address(a)} of deleted Copilot session ${DELETED}: CLOSED`) &&
        run.stderr.includes(`closed ${address(b)} of deleted Copilot session ${DELETED}: ALREADY_ENDED`) &&
        run.stderr.includes(`closed ${address(c)} of deleted Copilot session ${DELETED}: NOT_FOUND`), run.stderr);
    check("sweep: the timeline stays quiet", timeline(dir).length === 0, timeline(dir));
    run.child.stdin.end();
    await run.exited;
};

scenarios.sweepNeedsItsOwnFolder = async function () {
    const dir = prepare("sweep-no-own-folder");
    const { home, env } = sessionsHome(dir, { own: false });
    writeRecord(dir, { sessionsHome: home, sessions: [left(0)] }, undefined, DELETED);
    const run = startExt(dir, env);
    await until(() => run.stderr.includes(SWEEP_SKIP), WAIT);
    await sleep(800);
    check("no own folder: nothing is swept", fakeCloses(dir).length === 0 && existsSync(recordOf(dir, undefined, DELETED)), fakeLog(dir));
    check("no own folder: says so on stderr", run.stderr.includes(`${SWEEP_SKIP}: ${join(home, COPILOT_SESSION)} is missing`), run.stderr);
    run.child.stdin.end();
    await run.exited;

    const dir2 = prepare("sweep-no-workspace-path");
    const { home: home2 } = sessionsHome(dir2);
    writeRecord(dir2, { sessionsHome: home2, sessions: [left(0)] }, undefined, DELETED);
    const run2 = startExt(dir2, { HARNESS_SESSION_ID: COPILOT_SESSION });
    await until(() => run2.stderr.includes(SWEEP_SKIP), WAIT);
    await sleep(800);
    check("no workspace path: nothing is swept", fakeCloses(dir2).length === 0 && existsSync(recordOf(dir2, undefined, DELETED)), fakeLog(dir2));
    check("no workspace path: says so on stderr", run2.stderr.includes(`${SWEEP_SKIP}: Copilot gave no workspace path`), run2.stderr);
    run2.child.stdin.end();
    await run2.exited;
};

scenarios.sweepKeepsWhatItCannotClose = async function () {
    const dir = prepare("sweep-close-fails");
    const { home, env } = sessionsHome(dir);
    const [a, b] = [left(0), left(1)];
    writeRecord(dir, { sessionsHome: home, sessions: [a, b] }, undefined, DELETED);
    const run = startExt(dir, { ...env, FAKE_CLOSE_FAIL: b.session });
    await until(() => /closed .* CLOSED/.test(fakeLog(dir)) && fakeLog(dir).includes(`close failed ${b.changeset}/${b.session}`), WAIT);
    await sleep(800);
    check("failed close: the record keeps the session Moderne could not close, and drops the one it closed",
        sameJson(readJson(recordOf(dir, undefined, DELETED)), { sessionsHome: home, sessions: [b] }), recordText(dir, DELETED));
    check("failed close: logged on stderr with mod's reason",
        run.stderr.includes(`could not close ${b.changeset}/${b.session} of deleted Copilot session ${DELETED} (1 in a row): ` +
            `Unable to read the sessions on changeset ${b.changeset}`), run.stderr);
    check("failed close: the timeline stays quiet after one failure", timeline(dir).length === 0, timeline(dir));
    run.child.stdin.end();
    await run.exited;

    // Every sweep after, here one a second, tries again. The third failure in a row is said in the timeline, once.
    const dir2 = prepare("sweep-close-fails-again", (s) => s.replace("const SWEEP_MS = 3_600_000;", "const SWEEP_MS = 1_000;"));
    const { home: home2, env: env2 } = sessionsHome(dir2);
    writeRecord(dir2, { sessionsHome: home2, sessions: [b] }, undefined, DELETED);
    const run2 = startExt(dir2, { ...env2, FAKE_CLOSE_FAIL: b.session, FAKE_CLOSE_DELAY_MS: "50" });
    await until(() => (fakeLog(dir2).match(/close failed/g) || []).length >= 5, WAIT);
    const warnings = timeline(dir2);
    check("failed again: each sweep tries again", (fakeLog(dir2).match(/close failed/g) || []).length >= 5, fakeLog(dir2));
    check("failed again: the timeline hears of it once, after three failures in a row",
        warnings.length === 1 && warnings[0].options.level === "warning" && warnings[0].message ===
        `A deleted Copilot session still follows changeset ${b.changeset} in Moderne. It could not stop: ` +
        `Unable to read the sessions on changeset ${b.changeset}`, warnings);
    console.log(`      (warning: ${JSON.stringify(warnings[0]?.message)})`);
    check("failed again: the record stays for the next sweep", sameJson(sessionsIn(recordOf(dir2, undefined, DELETED)), [b]));
    run2.child.stdin.end();
    await run2.exited;
};

scenarios.twoSweepsAtOnce = async function () {
    const dir = prepare("sweep-two-at-once");
    const { home, env } = sessionsHome(dir);
    mkdirSync(join(home, SECOND));
    const state = join(dir, "moderne-state");
    mkdirSync(state);
    const sessions = [left(0), left(1), left(2)];
    writeRecord(dir, { sessionsHome: home, sessions }, undefined, DELETED);
    writeRecord(dir, { sessionsHome: home, sessions: [left(3)] }, undefined, DELETED2);
    const moderne = { FAKE_MODERNE_STATE: state, FAKE_CLOSE_DELAY_MS: "500" };
    const one = startExt(dir, { ...env, ...moderne });
    const two = startExt(dir, { ...env, ...moderne, HARNESS_SESSION_ID: SECOND, HARNESS_WORKSPACE_PATH: join(home, SECOND) });
    await until(() => !existsSync(recordOf(dir, undefined, DELETED)) && !existsSync(recordOf(dir, undefined, DELETED2)), WAIT);
    await sleep(2500);
    const calls = fakeCloseCalls(dir);
    const all = [...sessions, left(3)].map((e) => `${e.changeset}/${e.session}`);
    check("two sweeps: both records are removed",
        !existsSync(recordOf(dir, undefined, DELETED)) && !existsSync(recordOf(dir, undefined, DELETED2)), readdirSync(dirname(recordOf(dir))));
    check("two sweeps: both extensions swept", new Set(calls.map((c) => c.by)).size === 2, calls);
    check("two sweeps: every session was closed, some twice", all.every((a) => calls.some((c) => c.address === a)), calls);
    console.log(`      (${calls.length} closes for ${all.length} sessions)`);
    check("two sweeps: a session closed by the other sweep counts as closed",
        (fakeLog(dir).match(/: ALREADY_ENDED/g) || []).length === calls.length - all.length, fakeLog(dir));
    check("two sweeps: nothing failed, on either side", ![one, two].some((r) => /could not/.test(r.stderr)), one.stderr + two.stderr);
    check("two sweeps: no file left half written", readdirSync(dirname(recordOf(dir))).every((f) => !f.endsWith(".tmp")),
        readdirSync(dirname(recordOf(dir))));
    check("two sweeps: the timeline stays quiet", timeline(dir).length === 0, timeline(dir));
    one.child.stdin.end();
    two.child.stdin.end();
    const exits = await Promise.all([one.exited, two.exited]);
    check("two sweeps: both stop cleanly", exits.every((e) => e.code === 0), exits);
};

scenarios.recordNamesItsSessionsHome = async function () {
    // A record written before it named the sessions home gains it when its session is picked up again.
    const dir = prepare("record-gains-home");
    const { home, env } = sessionsHome(dir);
    writeRecord(dir, [{ changeset: CS, session: FAKE1 }]);
    const run = startExt(dir, env);
    await until(() => /picked up/.test(fakeLog(dir)) && !Array.isArray(readJson(recordOf(dir))), WAIT);
    check("sessions home: an older record gains it when its session is picked up again",
        sameJson(readJson(recordOf(dir)), { sessionsHome: home, sessions: [{ changeset: CS, session: FAKE1 }] }), recordText(dir, COPILOT_SESSION));
    run.child.stdin.end();
    await run.exited;

    const dir2 = prepare("record-home-on-attach");
    const { home: home2, env: env2 } = sessionsHome(dir2);
    const run2 = startExt(dir2, { ...env2, CALL_TOOL: JSON.stringify([{ changeset: CS }]) });
    await until(() => tools(dir2).length === 1, WAIT);
    check("sessions home: written on attach, as the parent of the session's workspace path",
        sameJson(readJson(recordOf(dir2)), { sessionsHome: home2, sessions: [{ changeset: CS, session: FAKE1 }] }), recordText(dir2, COPILOT_SESSION));
    run2.child.stdin.end();
    await run2.exited;
};

// --- canvas -------------------------------------------------------------------------------------

const FIXTURES = join(HERE, "fixtures");
const ROOT = "20261108042531-nYfvW";
const RUN = "20261202094922-AcMe1";
const SEARCH = "20261203045716-AcMe2";
const TENANT = "https://acme.moderne.io";

function get(url, { host, method = "GET", origin, body } = {}) {
    return new Promise((resolve) => {
        const u = new URL(url);
        const headers = { ...(host ? { Host: host } : {}), ...(origin ? { Origin: origin } : {}) };
        const req = request({ host: "127.0.0.1", port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
            let body = "";
            res.on("data", (d) => (body += d));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on("error", (e) => resolve({ status: 0, error: e.code }));
        req.end(body);
    });
}

const opens = (dir) => records(dir).filter((r) => r.kind === "canvas.open");
const graphqlBegins = (dir, kind) => (fakeLog(dir).match(new RegExp(`graphql begin ${kind}`, "g")) || []).length;

scenarios.canvasServe = async function () {
    const dir = prepare("canvas-serve");
    const run = startExt(dir, {
        FAKE_GRAPHQL_DIR: FIXTURES,
        FAKE_TENANT: TENANT,
        CANVAS_OPS: JSON.stringify([
            { open: { instanceId: "a", input: { changeset: ROOT } } },
            { open: { instanceId: "a", input: { changeset: `moderne://changeset/${ROOT}` } } },
            { open: { instanceId: "b", input: { changeset: ROOT } } },
            { open: { instanceId: "c", input: { changeset: "not an id" } } },
        ]),
    });
    await until(() => records(dir).filter((r) => r.kind.startsWith("canvas.")).length === 4);
    const declared = records(dir).find((r) => r.kind === "join").canvases[0];
    check("canvas: declared as moderne-changeset, Moderne changeset, input { changeset }",
        declared.id === "moderne-changeset" && declared.displayName === "Moderne changeset" &&
        JSON.stringify(declared.inputSchema.required) === '["changeset"]', declared);
    check("canvas: declares one action, selection, that takes no input",
        sameJson(declared.actions?.map((a) => [a.name, a.inputSchema]), [["selection", { type: "object", properties: {} }]]), declared.actions);
    console.log(`      (description: ${JSON.stringify(declared.description)})`);
    check("canvas: still only the three tools", records(dir).find((r) => r.kind === "join").tools.length === 3);
    const urls = opens(dir).map((r) => r.result.url);
    check("canvas: open answers a loopback URL with a token path", /^http:\/\/127\.0\.0\.1:\d+\/[\w-]{43}\/$/.test(urls[0]), urls[0]);
    check("canvas: opening again, by id or moderne:// form, from any panel, answers the same URL", urls.length === 3 && new Set(urls).size === 1, urls);
    check("canvas: title names the changeset", opens(dir)[0].result.title === `Changeset ${ROOT}`, opens(dir)[0].result);
    const bad = records(dir).find((r) => r.kind === "canvas.error");
    check("canvas: a bad id is refused with a CanvasError", bad?.code === "invalid_changeset", bad);

    const url = urls[0];
    const port = new URL(url).port;
    const page = await get(url);
    check("canvas: serves the page", page.status === 200 && page.headers["content-type"] === "text/html; charset=utf-8" &&
        page.body.includes("<title>Moderne changeset</title>"), page.status);
    const drawn = [...page.body.matchAll(/<svg [^>]*data-drawing="([a-z]+)"/g)].map((m) => m[1]);
    const shown = [...page.body.match(/const BLANK = \{([\s\S]*?)\n\};/)[1].matchAll(/: \["([a-z]+)"/g)].map((m) => m[1]);
    check("canvas: the page carries a drawing for every state with nothing run", shown.length === 9 && shown.every((d) => drawn.includes(d)), { shown, drawn });
    check("canvas: no-store, nosniff, no-referrer, and no CORS headers", page.headers["cache-control"] === "no-store" &&
        page.headers["x-content-type-options"] === "nosniff" && page.headers["referrer-policy"] === "no-referrer" &&
        !Object.keys(page.headers).some((h) => h.startsWith("access-control")), page.headers);
    const answer = await get(url + "changeset");
    const body = JSON.parse(answer.body || "{}");
    check("canvas: changeset route answers the read", answer.status === 200 && body.changeset === ROOT &&
        body.data?.organization?.changeset?.edges?.[0]?.node?.id === ROOT && body.error === null && !!body.readAt, answer.body.slice(0, 200));
    check("canvas: a changeset this machine started no agent on has no start", body.started === null, body.started);
    check("canvas: mod graphql got -f id=<changeset> and the query on stdin", /graphql begin changeset \{"id":"20261108042531-nYfvW"\}/.test(fakeLog(dir)), fakeLog(dir));
    check("canvas: the read names the Moderne the CLI uses, for links", body.web === TENANT, body.web);

    const token = new URL(url).pathname.split("/")[1];
    const wrongToken = url.replace(token, token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"));
    const refusals = {
        "wrong token": await get(wrongToken + "changeset"),
        "short token": await get(`http://127.0.0.1:${port}/${token.slice(0, 10)}/changeset`),
        "no token": await get(`http://127.0.0.1:${port}/changeset`),
        "Host localhost": await get(url + "changeset", { host: `localhost:${port}` }),
        "Host of another site": await get(url + "changeset", { host: "evil.example" }),
        "POST": await get(url + "changeset", { method: "POST" }),
        "extra path": await get(url + "changeset/more"),
        "unknown route": await get(url + "graphql"),
        "token without slash": await get(url.slice(0, -1)),
    };
    for (const [name, res] of Object.entries(refusals)) {
        check(`canvas: refuses ${name} with 404`, res.status === 404 && !res.body.includes("organization"), { status: res.status, body: res.body });
    }
    const before = graphqlBegins(dir, "changeset");
    const burst = await Promise.all([get(url + "changeset"), get(url + "changeset"), get(url + "changeset")]);
    check("canvas: three reads at once share one mod process", graphqlBegins(dir, "changeset") - before === 1 &&
        burst.every((r) => r.status === 200), graphqlBegins(dir, "changeset") - before);

    check("canvas: nothing on stdout", run.stdout === "", run.stdout);
    run.child.stdin.end();
    await run.exited;
};

// What a run changed, read for the peek under its row: its repositories in one read, then each one's files in a read of
// its own, grouped by kind of change and by file.
const peekOf = async (url, changeset, updated = "t1") => {
    let answer;
    for (const end = Date.now() + WAIT; Date.now() < end; await sleep(100)) {
        answer = JSON.parse((await get(url + `peek?changeset=${changeset}&updated=${updated}`)).body || "{}");
        if (answer.reading === false) {
            break;
        }
    }
    return answer;
};
const readsOf = (dir, kind) => [...fakeLog(dir).matchAll(new RegExp(`graphql begin ${kind} (\\{.*\\})`, "g"))].map((m) => JSON.parse(m[1]));

scenarios.canvasPeek = async function () {
    const dir = prepare("canvas-peek");
    const run = startExt(dir, { FAKE_GRAPHQL_DIR: FIXTURES, FAKE_TENANT: TENANT,
        CANVAS_OPS: JSON.stringify([{ open: { instanceId: `moderne-changeset-${ROOT}`, input: { changeset: ROOT } } }]) });
    await until(() => opens(dir).length === 1, WAIT);
    const url = opens(dir)[0].result.url;
    const bad = [await get(url + "peek"), await get(url + "peek?changeset=bad%20id"), await get(url + `peek?changeset=${RUN}&updated=${"x".repeat(41)}`)];
    check("peek: refuses a missing or bad changeset, or a long updated, with 400", bad.every((r) => r.status === 400), bad.map((r) => r.status));

    const peek = await peekOf(url, RUN);
    check("peek: lists the repositories the run changed, with their files, and how many there are",
        peek.kind === "run" && peek.count === 5 && sameJson(peek.repositories.map((r) => [r.path, r.files]),
            [["acme/hooks", 1], ["acme/lms", 2], ["acme/rails", 1], ["acme/linter", 1]]), peek);
    const path = (key) => peek.repositories.find((r) => r.key === key)?.path;
    check("peek: groups the repositories by kind of change", sameJson(peek.kinds.map((k) => [k.label, k.repositories.map(path)]), [
        ["rack 3.2.x → 3.2.9", ["acme/hooks", "acme/rails", "acme/linter"]],
        ["rack 3.0.11 → 3.0.18", ["acme/lms"]],
    ]), peek.kinds);
    const reads = readsOf(dir, "files");
    check("peek: reads each repository's files in a mod graphql of its own, named by origin, path and branch",
        sameJson(reads.map((v) => [v.id, v.origin, v.path, v.branch]).sort(), [
            [RUN, "github.com", "acme/hooks", "main"], [RUN, "github.com", "acme/linter", "main"],
            [RUN, "github.com", "acme/lms", "master"], [RUN, "github.com", "acme/rails", "main"]]), reads);

    await peekOf(url, RUN);
    check("peek: asked again for the same update, reads nothing again", readsOf(dir, "repositories").length === 1 && readsOf(dir, "files").length === 4,
        [readsOf(dir, "repositories").length, readsOf(dir, "files").length]);
    await peekOf(url, RUN, "t2");
    check("peek: after Moderne updated the run, lists it again but keeps files whose count is the same",
        readsOf(dir, "repositories").length === 2 && readsOf(dir, "files").length === 4, [readsOf(dir, "repositories").length, readsOf(dir, "files").length]);

    const lms = peek.repositories.find((r) => r.path === "acme/lms");
    const files = JSON.parse((await get(url + `files?changeset=${RUN}&repository=${encodeURIComponent(lms.key)}`)).body || "{}");
    check("files: answers a repository's files with their diffs", files.error === null && files.count === 2 &&
        sameJson(files.files.map((f) => f.path), ["Gemfile.lock", "gems/http/Gemfile.lock"]) && files.files.every((f) => f.diff.includes("+    rack (3.0.18)")), files);
    const unknown = [await get(url + `files?changeset=${RUN}&repository=nope`), await get(url + `files?changeset=20261111111111-NoPee&repository=${encodeURIComponent(lms.key)}`)];
    check("files: refuses a repository the peek did not list with 400", unknown.every((r) => r.status === 400), unknown.map((r) => r.status));

    const search = await peekOf(url, SEARCH);
    check("peek: a search lists where it found something, and has no kinds of change", search.kind === "search" && sameJson(search.kinds, []) &&
        sameJson(search.repositories.map((r) => r.path), ["acme/raft"]), search);
    check("peek: and reads a search's files with its matches marked", readsOf(dir, "matches").length === 1 && readsOf(dir, "matches")[0].path === "acme/raft",
        readsOf(dir, "matches"));
    run.child.stdin.end();
    await run.exited;
};

// The page says what the user has open, and Copilot reads it through the canvas's selection action.
scenarios.canvasSelection = async function () {
    const dir = prepare("canvas-selection");
    const instanceId = `moderne-changeset-${ROOT}`;
    const run = startExt(dir, { FAKE_GRAPHQL_DIR: FIXTURES, FAKE_TENANT: TENANT,
        CANVAS_OPS: JSON.stringify([
            { open: { instanceId, input: { changeset: ROOT } } },
            { action: { instanceId: "elsewhere", actionName: "selection" } },
            { action: { instanceId, actionName: "selection" } },
            { wait: 6000 },
            { action: { instanceId, actionName: "selection" } },
            { wait: 60000 },
        ]) });
    await until(() => opens(dir).length === 1, WAIT);
    const url = opens(dir)[0].result.url;
    const origin = new URL(url).origin;
    const peek = await peekOf(url, RUN);
    const lms = peek.repositories.find((r) => r.path === "acme/lms");
    const chosen = { organization: "ALL/Acme", run: { id: RUN, name: "Upgrade Rack", kind: "recipe run", runs: 2 },
        group: "rack 3.0.11 → 3.0.18", repository: { key: lms.key, path: lms.path } };
    const post = (body, options) => get(url + "selection", { method: "POST", body: JSON.stringify(body), ...options });
    const refused = await post(chosen, {});
    check("selection: a POST that is not from the page is refused with 404", refused.status === 404, refused.status);
    const badBody = [await post({ run: { id: "not an id" } }, { origin }), await get(url + "selection", { method: "POST", body: "not json", origin })];
    check("selection: refuses a selection it can't read with 400", badBody.every((r) => r.status === 400), badBody.map((r) => r.status));
    const taken = await post(chosen, { origin });
    check("selection: takes the page's selection", taken.status === 204, taken);

    await until(() => records(dir).filter((r) => r.kind.startsWith("canvas.action") || r.kind === "canvas.error").length === 3, 12_000);
    const [elsewhere] = records(dir).filter((r) => r.kind === "canvas.error");
    check("selection: a panel that isn't open is refused with a CanvasError that says how panels are named",
        elsewhere?.code === "not_open" && elsewhere.error.includes(`moderne-changeset-<changeset id>`), elsewhere);
    const [before, after] = records(dir).filter((r) => r.kind === "canvas.action").map((r) => r.result);
    check("selection: before the user opens anything, says nothing is open", before?.changeset === ROOT && before.open === null, before);
    check("selection: then names the run, the kind of change and the repository, with links to Moderne",
        after?.open?.id === RUN && after.open.name === "Upgrade Rack" && after.open.runs === 2 &&
        after.open.link === `${TENANT}/results/ALL%2FAcme/${RUN}` && after.change === "rack 3.0.11 → 3.0.18" &&
        after.repository?.path === "acme/lms" && after.repository.link === `${TENANT}/results/ALL%2FAcme/${RUN}?repo=acme%2Flms`, after);
    check("selection: and says how to read the rest of the run with mod study",
        after?.readMore?.some((line) => line.includes(`mod study moderne://changeset/${RUN} --data-table SourcesFileResults`)) &&
        after.readMore.some((line) => line.includes("--patches")), after?.readMore);
    check("selection: with the diffs of the repository's files", sameJson(after?.diffs?.map((d) => d.path), ["Gemfile.lock", "gems/http/Gemfile.lock"]) &&
        after.diffs.every((d) => d.diff.includes("+    rack (3.0.18)")) && after.filesInRepository === 2, after?.diffs);
    run.child.stdin.end();
    await run.exited;
};

// The page's Ask Copilot button puts what is open in the chat box, as a pill the user's next message carries.
scenarios.canvasAsk = async function () {
    for (const failing of [false, true]) {
        const dir = prepare(failing ? "canvas-ask-fails" : "canvas-ask");
        const instanceId = `moderne-changeset-${ROOT}`;
        const run = startExt(dir, { FAKE_GRAPHQL_DIR: FIXTURES, FAKE_TENANT: TENANT, ...(failing ? { STUB_ATTACH_FAIL: "1" } : {}),
            CANVAS_OPS: JSON.stringify([{ open: { instanceId, input: { changeset: ROOT } } }]) });
        await until(() => opens(dir).length === 1, WAIT);
        const url = opens(dir)[0].result.url;
        const origin = new URL(url).origin;
        const peek = await peekOf(url, RUN);
        const lms = peek.repositories.find((r) => r.path === "acme/lms");
        const chosen = { organization: "ALL/Acme", run: { id: RUN, name: "Upgrade Rack", kind: "recipe run", runs: 1 },
            group: "rack 3.0.11 → 3.0.18", repository: { key: lms.key, path: lms.path } };
        const ask = (body, options) => get(url + "ask", { method: "POST", body: JSON.stringify(body), ...options });
        if (failing) {
            const res = await ask(chosen, { origin });
            check("ask: when Copilot won't take it, says to ask in the chat instead", res.status === 502 &&
                JSON.parse(res.body || "{}").error === "Copilot didn't take it. Ask in the chat, and Copilot can read what is open here.", res);
        } else {
            const refused = [await ask(chosen, {}), await ask({ run: null }, { origin })];
            check("ask: refuses a POST not from the page, and one with nothing open", refused[0].status === 404 && refused[1].status === 400,
                refused.map((r) => r.status));
            const res = await ask(chosen, { origin });
            const pushed = records(dir).find((r) => r.kind === "attachments")?.params;
            const [pill] = pushed?.attachments ?? [];
            check("ask: puts the kind of change and the repository in the chat box, bound to the panel", res.status === 204 &&
                pushed.instanceId === instanceId && pill?.type === "extension_context" && pill.title === "rack 3.0.11 → 3.0.18 in lms", pushed);
            check("ask: with what the selection action answers, diffs and all", pill?.payload?.open?.id === RUN &&
                pill.payload.repository?.path === "acme/lms" && pill.payload.diffs?.length === 2 && pill.payload.readMore?.length > 0, pill?.payload);
        }
        run.child.stdin.end();
        await run.exited;
    }
};

scenarios.canvasReadFails = async function () {
    const dir = prepare("canvas-read-fails");
    const run = startExt(dir, { FAKE_GRAPHQL_DIR: FIXTURES, FAKE_GRAPHQL_FAIL: "1",
        CANVAS_OPS: JSON.stringify([{ open: { instanceId: "a", input: { changeset: ROOT } } }]) });
    await until(() => opens(dir).length === 1);
    const body = JSON.parse((await get(opens(dir)[0].result.url + "changeset")).body);
    check("read fails: the answer carries the API's error and no data", body.error === "Fake failure from the API" && body.data === null, body);
    run.child.stdin.end();
    await run.exited;

    const dir2 = prepare("canvas-no-mod");
    const home = join(dir2, "home");
    mkdirSync(home);
    const run2 = startExt(dir2, { HOME: home, PATH: pathOf(), CANVAS_OPS: JSON.stringify([{ open: { instanceId: "a", input: { changeset: ROOT } } }]) });
    await until(() => opens(dir2).length === 1);
    const body2 = JSON.parse((await get(opens(dir2)[0].result.url + "changeset")).body);
    check("read fails: says when mod is nowhere", body2.error === "Cannot find the Moderne CLI. Install mod, or put it on the PATH.", body2);
    run2.child.stdin.end();
    await run2.exited;
};

scenarios.canvasLifetime = async function () {
    const dir = prepare("canvas-lifetime");
    const run = startExt(dir, {
        FAKE_GRAPHQL_DIR: FIXTURES,
        CANVAS_OPS: JSON.stringify([
            { open: { instanceId: "a", input: { changeset: ROOT } } },
            { open: { instanceId: "b", input: { changeset: ROOT } } },
            { wait: 1500 },
            { close: { instanceId: "a" } },
            { wait: 1500 },
            { close: { instanceId: "b" } },
            { wait: 1500 },
            { open: { instanceId: "c", input: { changeset: "20261108022410-spdOz" } } },
            { wait: 1500 },
            { open: { instanceId: "c", input: { changeset: "20261111154811-DAtUb" } } },
            { wait: 60000 },
        ]),
    });
    await until(() => opens(dir).length === 2);
    const url = opens(dir)[0].result.url;
    await until(() => records(dir).some((r) => r.kind === "canvas.close" && r.op.instanceId === "a"));
    check("lifetime: still served while another panel shows it", (await get(url)).status === 200);
    await until(() => records(dir).some((r) => r.kind === "canvas.close" && r.op.instanceId === "b"));
    await sleep(200);
    check("lifetime: closed once no panel shows it", (await get(url)).status === 0);
    await until(() => opens(dir).length === 4);
    const [, , spdOz, datub] = opens(dir).map((r) => r.result.url);
    await sleep(200);
    check("lifetime: a panel switched to another changeset gets that one's URL", spdOz !== datub && (await get(datub)).status === 200);
    check("lifetime: and the changeset it left is no longer served", (await get(spdOz)).status === 0);
    run.child.kill("SIGTERM");
    const exit = await run.exited;
    check("lifetime: SIGTERM still stops it with code 0", exit.code === 0, exit);
};

// The vendored Node reader of @moderneinc/code-graph, which can also write made-up runs into a working set.
const codeGraphReader = () => import(pathToFileURL(join(SRC, "vendor", "code-graph-node.mjs")).href);

// The first event of a server-sent event stream, parsed, or what came back when there was none within ms.
function firstEvent(url, ms = 10_000) {
    return new Promise((resolve) => {
        const u = new URL(url);
        let settled = false;
        const settle = (answer) => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                req.destroy();
                resolve(answer);
            }
        };
        const timer = setTimeout(() => settle({ status: -1, data: null }), ms);
        const req = request({ host: "127.0.0.1", port: u.port, path: u.pathname + u.search }, (res) => {
            let text = "";
            res.on("data", (d) => {
                text += d;
                const line = text.split("\n").find((l) => l.startsWith("data: ") && text.includes(`${l}\n`));
                if (line) {
                    settle({ status: res.statusCode, type: res.headers["content-type"], data: JSON.parse(line.slice(6)) });
                }
            });
            res.on("end", () => settle({ status: res.statusCode, type: res.headers["content-type"], data: null, body: text }));
        });
        req.on("error", (e) => settle({ status: 0, error: e.code }));
        req.end();
    });
}

scenarios.codeGraphServe = async function () {
    const dir = prepare("code-graph-serve");
    const workingSet = join(dir, "working-set");
    const graph = await codeGraphReader();
    const runDirectory = join(workingSet, ".moderne", "build", graph.commandId());
    graph.writeSyntheticRun(runDirectory, { repositories: 3, seed: 7 });
    // A made-up run carries an id of its own, whatever its folder is called.
    const runId = graph.readRecording(runDirectory).run.id;
    const open = (instanceId, workingSet) => ({ canvas: "moderne-code-graph", open: { instanceId, input: { workingSet } } });
    const run = startExt(dir, {
        CANVAS_OPS: JSON.stringify([
            open("a", workingSet),
            open("b", workingSet),
            open("c", "relative/folder"),
            open("d", join(dir, "no-such-folder")),
            { wait: 8000 },
            { canvas: "moderne-code-graph", close: { instanceId: "a" } },
            { canvas: "moderne-code-graph", close: { instanceId: "b" } },
            { wait: 60000 },
        ]),
    });
    await until(() => records(dir).filter((r) => r.kind.startsWith("canvas.")).length === 4);
    const join_ = records(dir).find((r) => r.kind === "join");
    const declared = join_.canvases.find((c) => c.id === "moderne-code-graph");
    check("code graph: declared as moderne-code-graph, Moderne code graph, input { workingSet }",
        declared?.displayName === "Moderne code graph" && JSON.stringify(declared.inputSchema.required) === '["workingSet"]' &&
        !declared.actions, declared);
    console.log(`      (description: ${JSON.stringify(declared?.description)})`);
    check("code graph: the changeset canvas is still first", join_.canvases[0].id === "moderne-changeset", join_.canvases.map((c) => c.id));
    const urls = opens(dir).map((r) => r.result.url);
    check("code graph: open answers a loopback URL with a token path", /^http:\/\/127\.0\.0\.1:\d+\/[\w-]{43}\/$/.test(urls[0]), urls[0]);
    check("code graph: a second panel on the same working set gets the same URL", urls.length === 2 && urls[0] === urls[1], urls);
    check("code graph: the title names the working set's folder", opens(dir)[0].result.title === "Code graph of working-set",
        opens(dir)[0].result);
    const refused = records(dir).filter((r) => r.kind === "canvas.error").map((r) => r.code);
    check("code graph: a relative path and a missing folder are refused with a CanvasError",
        JSON.stringify(refused) === '["invalid_working_set","invalid_working_set"]', refused);

    const url = urls[0];
    const port = new URL(url).port;
    const page = await get(url);
    check("code graph: serves the page", page.status === 200 && page.headers["content-type"] === "text/html; charset=utf-8" &&
        page.body.includes("<title>Moderne code graph</title>"), page.status);
    check("code graph: no-store, nosniff, no-referrer, and no CORS headers", page.headers["cache-control"] === "no-store" &&
        page.headers["x-content-type-options"] === "nosniff" && page.headers["referrer-policy"] === "no-referrer" &&
        !Object.keys(page.headers).some((h) => h.startsWith("access-control")), page.headers);
    const script = await get(url + "code-graph.iife.js");
    check("code graph: serves the view's script", script.status === 200 &&
        script.headers["content-type"] === "text/javascript; charset=utf-8" && script.body.includes("ModerneCodeGraph"), script.status);
    const first = await firstEvent(url + "code-graph/events");
    check("code graph: streams the working set's latest run", first.status === 200 &&
        String(first.type).startsWith("text/event-stream") && first.data?.run?.[2] === runId, { ...first, data: JSON.stringify(first.data)?.slice(0, 200) });
    const recording = await get(url + "code-graph/recording");
    check("code graph: answers the requests beside the stream", recording.status === 200 &&
        JSON.parse(recording.body || "{}").run?.[2] === runId, recording.status);

    const token = new URL(url).pathname.split("/")[1];
    const wrongToken = url.replace(token, token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"));
    const refusals = {
        "wrong token": await get(wrongToken + "code-graph/recording"),
        "no token": await get(`http://127.0.0.1:${port}/code-graph/recording`),
        "Host localhost": await get(url + "code-graph/recording", { host: `localhost:${port}` }),
        "Host of another site": await get(url + "code-graph.iife.js", { host: "evil.example" }),
        "POST": await get(url + "code-graph/recording", { method: "POST" }),
        "unknown route": await get(url + "changeset"),
        "unknown code graph route": await get(url + "code-graph/database"),
        "token without slash": await get(url.slice(0, -1)),
    };
    for (const [name, res] of Object.entries(refusals)) {
        check(`code graph: refuses ${name} with 404`, res.status === 404 && !res.body.includes("ModerneCodeGraph") &&
            !res.body.includes(runId), { status: res.status, body: res.body?.slice(0, 100) });
    }

    await until(() => records(dir).filter((r) => r.kind === "canvas.close").length === 2, 15_000);
    await sleep(200);
    check("code graph: closed once no panel shows it", (await get(url)).status === 0);
    run.child.kill("SIGTERM");
    const exit = await run.exited;
    // Node on Windows ends a process it signals at once, with no handler run, so there is no code to check.
    if (!WINDOWS) {
        check("code graph: SIGTERM still stops it with code 0", exit.code === 0, exit);
    }
};

// A panel opened before the build: the stream waits for a run, and the build's run comes as it starts.
scenarios.codeGraphFollows = async function () {
    const dir = prepare("code-graph-follows");
    const workingSet = join(dir, "working-set");
    mkdirSync(workingSet, { recursive: true });
    const run = startExt(dir, {
        CANVAS_OPS: JSON.stringify([
            { canvas: "moderne-code-graph", open: { instanceId: "a", input: { workingSet } } },
            { wait: 60000 },
        ]),
    });
    await until(() => opens(dir).length === 1);
    const url = opens(dir)[0].result.url;
    const waiting = firstEvent(url + "code-graph/events", 20_000);
    await sleep(1500);
    const graph = await codeGraphReader();
    const build = graph.simulateRun(workingSet, { repositories: 2, seed: 3, speed: 200 });
    const first = await waiting;
    build.stop();
    check("code graph: a stream opened before the build gets its run once it starts", first.status === 200 &&
        typeof first.data?.run?.[2] === "string" && build.directory.endsWith(first.data.run[2]),
        { status: first.status, run: first.data?.run, directory: build.directory });
    run.child.kill("SIGTERM");
    await run.exited;
};

// --- unboxing a Moderne ---------------------------------------------------------------------------

const CGP_TOKEN = "cgp_test_token_1234567890";
// The CLI's token before a launch, the one its device-code login makes, and two that DX's store refuses: one that
// expired, and one whose account lacks lst:publish.
const CLI_TOKEN = "mat-test-cli-token";
const LOGIN_TOKEN = "mat-test-login-token";
const EXPIRED_TOKEN = "mat-test-expired-token";
const NO_SCOPE_TOKEN = "mat-test-no-scope-token";
// What the fake mod's device-code login prints.
const DEVICE_URL = "https://login.acme.example/auth/realms/acme/device";
const USER_CODE = "WDJB-MJHT";
const REPOS_CSV = "/lst/publish/io/moderne/organization/sources/repos/1.0.0/repos-1.0.0.csv";
// A store's repos.csv: three repositories of github by their org1 and origin, one of openrewrite by its clone URL
// alone, and one of inkscape on gitlab.com by its scp-like clone URL alone.
const STORED = "cloneUrl,branch,origin,path,org1\n" +
    "https://github.com/github/gitignore.git,main,github.com,github/gitignore,github\n" +
    "https://github.com/github/linguist.git,main,github.com,github/linguist,github\r\n" +
    "https://github.com/github/markup.git,master,github.com,github/markup,github\n" +
    "\"https://github.com/openrewrite/rewrite.git\",main,,openrewrite/rewrite,\n" +
    "git@gitlab.com:inkscape/inkscape.git,master,,inkscape/inkscape,\n";
const STORED_SAYS = "github.com/github (3 repositories), github.com/openrewrite (1 repository) and gitlab.com/inkscape (1 repository)";
const CANT_START = "CGP can't start a Moderne DX on this server yet. Ask Moderne to start one.";
// The admin user CGP answers for a DX it started.
const ADMIN = { name: "admin", password: "pw-test-admin-1" };

// A stand-in Code Genome Project. For CGP_TOKEN, /dx/instance answers with "acme", the customer's Moderne DX: POST
// finds it or starts it, and GET only asks. Its first `starting` answers say STARTING, with one more of its `steps`
// done at each, and the rest say READY. A STARTING answer to POST is a 202. `signIn` is how people sign in to the
// DX, as "github" for one CGP starts now. A DX with no `signIn` names ADMIN as its admin unless `admin` is false.
// `answer` replaces every answer, as { status, body }, or as a function of the call and how many came before it.
// Each call keeps the state it answered.
async function fakeCgp(dxUrl, { answer, starting = 0, signIn = null, admin = !signIn, steps = ["machine", "name", "certificate"] } = {}) {
    const calls = [];
    let answers = 0;
    const server = createServer((req, res) => {
        const call = { t: Date.now(), method: req.method, url: req.url, auth: req.headers.authorization ?? null };
        calls.push(call);
        const json = (status, body) => {
            res.writeHead(status, { "Content-Type": "application/json" });
            res.end(JSON.stringify(body));
        };
        if (req.headers.authorization !== `Bearer ${CGP_TOKEN}`) {
            return json(401, { problem: "That token is not one the Code Genome Project knows." });
        }
        if (!["GET", "POST"].includes(req.method) || req.url !== "/dx/instance") {
            return json(404, { problem: "No such route." });
        }
        if (answer) {
            const { status, body } = typeof answer === "function" ? answer(call, answers++) : answer;
            call.state = body?.state;
            return json(status, body);
        }
        call.state = ++answers > starting ? "READY" : "STARTING";
        const done = call.state === "READY" ? steps.length : answers - 1;
        json(call.state === "STARTING" && req.method === "POST" ? 202 : 200, {
            name: "acme",
            url: dxUrl,
            api: dxUrl,
            state: call.state,
            steps: steps.map((id, i) => ({ id, state: i < done ? "DONE" : i === done ? "RUNNING" : "WAITING" })),
            ...(signIn ? { signIn } : {}),
            ...(admin ? { admin: ADMIN } : {}),
        });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    return { server, calls, url: `http://127.0.0.1:${server.address().port}` };
}

// The auth server the stand-in DX at `url` names: realm dx, where the CLI would guess one named after the host.
const authServerOf = (url) => `${url}/auth/realms/dx/`;

// A stand-in Moderne DX: /cli/config, /graphql, which answers currentUser to a token it takes, and /cli, an installer
// that takes `installSeconds`. The installer names the store in MODERNE_LST_PUBLISH_URL, as DX's does. It writes the
// MOD_TENANT_AUTHORIZATION it was run with to `installed`. It puts the stand-in mod in the CLI's home and adds DX's
// store as where LSTs go, as DX's installer does with no terminal. The store answers repos.csv with `repos`, and 404
// while `repos` is null, as before a first publish. It takes CLI_TOKEN and LOGIN_TOKEN. It answers NO_SCOPE_TOKEN
// with 403, and any other token with 401. With `store` false it plays a Moderne that keeps no LSTs, as a SaaS tenant:
// its installer names no store, and repos.csv is 404. Its /cli/config names realm dx, as a DX that CGP starts does,
// at authServerOf(). With `cliConfig` false it has no /cli/config, as SaaS.
async function fakeDx(installed, { repos = null, installSeconds = 0, store = true, cliConfig = true } = {}) {
    const calls = [];
    const takes = (req) => [`Bearer ${CLI_TOKEN}`, `Bearer ${LOGIN_TOKEN}`].includes(req.headers.authorization);
    const server = createServer((req, res) => {
        calls.push({ t: Date.now(), method: req.method, url: req.url, auth: req.headers.authorization ?? null });
        const here = `http://127.0.0.1:${server.address().port}`;
        if (req.method === "GET" && req.url === "/cli/config" && cliConfig) {
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ authServerUrl: authServerOf(here) }));
        }
        if (req.method === "POST" && req.url === "/graphql") {
            req.resume();
            if (!takes(req)) {
                return res.writeHead(401).end();
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ data: { currentUser: { email: "user@acme.example" } } }));
        }
        if (req.method === "GET" && req.url === "/cli") {
            res.writeHead(200, { "Content-Type": "text/x-shellscript" });
            return res.end(`${store ? `MODERNE_LST_PUBLISH_URL='${here}/lst/publish'\n` : ""}#!/bin/sh\necho "Installing Moderne CLI..."\n` +
                `${installSeconds ? `sleep ${installSeconds}\n` : ""}` +
                `printf '%s' "$MOD_TENANT_AUTHORIZATION" > '${installed}'\n` +
                `mkdir -p "$MODERNE_CLI_HOME/bin" && ln -sf '${join(FAKE_MOD_DIR, "mod")}' "$MODERNE_CLI_HOME/bin/mod"\n` +
                `"$MODERNE_CLI_HOME/bin/mod" config lsts artifacts maven add '${here}/lst/publish'\n`);
        }
        if (req.method === "GET" && req.url === REPOS_CSV) {
            if (req.headers.authorization === `Bearer ${NO_SCOPE_TOKEN}`) {
                return res.writeHead(403).end();
            }
            if (!takes(req)) {
                return res.writeHead(401).end();
            }
            if (repos === null || !store) {
                return res.writeHead(404).end();
            }
            res.writeHead(200, { "Content-Type": "text/csv" });
            return res.end(repos);
        }
        res.writeHead(404).end();
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    return { server, calls, url: `http://127.0.0.1:${server.address().port}` };
}

function post(url, body, { origin } = {}) {
    return new Promise((resolve) => {
        const u = new URL(url);
        const text = body === undefined ? "" : JSON.stringify(body);
        const req = request({ host: "127.0.0.1", port: u.port, path: u.pathname + u.search, method: "POST",
            headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text),
                ...(origin ? { Origin: origin } : {}) } }, (res) => {
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode }));
        });
        req.on("error", (e) => resolve({ status: 0, error: e.code }));
        req.end(text);
    });
}

const rpcOpens = (dir, canvasId) => records(dir).filter((r) => r.kind === "canvas.rpc-open" && r.canvasId === canvasId);
// What earlier versions kept for each Moderne. Nothing is written there now.
const oldLaunches = (dir) => join(dir, "cli-home", "dx");
// The folder of the temporary folder the CLI's setup and the builds log to, and a Moderne's working set, as unbox names
// them from its host.
const logsDir = (dir) => join(dir, "tmp", "moderne-unbox");
const nameOfHost = (url) => new URL(url).host.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const workingSetFor = (dir, url) => join(dir, "home", "moderne", nameOfHost(url));
// The first dialog's answers, where the CLI has a profile for a Moderne: one of those, or a new connection.
const pickModerne = (id) => ({ action: "accept", content: { moderne: id } });
const NEW_CONNECTION = pickModerne("other");
const fakePublishes = (dir) => [...fakeLog(dir).matchAll(/publish (\[.*?\]) store=("[^"]*"|null) auth=("[^"]*"|null) profile=(\S+)$/gm)]
    .map((m) => ({ args: JSON.parse(m[1]), store: JSON.parse(m[2]), auth: JSON.parse(m[3]), profile: m[4] }));
// The commands that changed the stand-in mod's settings, in order: their arguments, and for login the tenant it
// signed in to. configuredIn() names the profile each one changed.
const fakeConfigures = (dir) => [...fakeLog(dir).matchAll(/configure (\[.*?\]) profile=\S+(?: tenant=(\S+))?$/gm)]
    .map((m) => ({ args: JSON.parse(m[1]), ...(m[2] ? { tenant: m[2] } : {}) }));
const configuredIn = (dir) => [...fakeLog(dir).matchAll(/configure \[.*?\] profile=(\S+)/gm)].map((m) => m[1]);
// The profiles the stand-in mod created and made active, in order, as "create <name>" and "use <name>".
const profileChanges = (dir) => [...fakeLog(dir).matchAll(/profiles (create|use) (\S+)$/gm)].map((m) => `${m[1]} ${m[2]}`);
const modState = (dir) => readJson(join(dir, "fake-mod-state.json"));
// What each changed: edit, login or artifacts.
const changed = (c) => (c.args[0] === "login" ? "login" : c.args[2]);
const logins = (dir) => fakeConfigures(dir).filter((c) => changed(c) === "login");
const tokensMade = (dir) => (fakeLog(dir).match(/login made a token/g) ?? []).length;
// The login of a mod from before the browser login: it refuses `mod login` with no terminal, so the device code follows.
const LOGIN_ARGS = ["login", "-y", "--device-code"];
const refusedLogins = (dir) => (fakeLog(dir).match(/login refused, no terminal/g) ?? []).length;
const installLog = (dir) => (existsSync(logsDir(dir)) ? readdirSync(logsDir(dir)).filter((f) => f.endsWith("-install.log"))
    .map((f) => readFileSync(join(logsDir(dir), f), "utf8")).join("") : "");
const elicitations = (dir) => records(dir).filter((r) => r.kind === "elicitation");
// The fields a dialog asked for, by id.
const askedFor = (elicitation) => Object.keys(elicitation?.params?.requestedSchema?.properties ?? {});
// Whether any of what the agent reads, or the extension logs, holds one of the tokens or the admin's password.
const leaks = (dir, run) => [JSON.stringify(sends(dir)), JSON.stringify(tools(dir)), run.stderr]
    .some((text) => [CGP_TOKEN, CLI_TOKEN, LOGIN_TOKEN, EXPIRED_TOKEN, ADMIN.password].some((secret) => text.includes(secret)));
const statusAt = async (page) => JSON.parse((await get(page + "status")).body || "null");
// A BROWSER that writes the address it was given to `opened`, as codeGraphNext's does.
function fakeBrowser(dir, opened) {
    const browser = join(dir, WINDOWS ? "browser.cmd" : "browser");
    writeFileSync(browser, WINDOWS ? `@echo %1> "${opened}"\r\n` : `#!/bin/sh\nprintf '%s' "$1" > '${opened}'\n`, { mode: 0o755 });
    return browser;
}

// The address the fake BROWSER wrote, once it has written it. cmd.exe hands a .cmd an address with & in it quoted, so the
// quotes are left out.
const openedUrl = (opened) => (existsSync(opened) ? readFileSync(opened, "utf8").trim().replace(/^"(.*)"$/, "$1") : "");

// Reads the canvas's status until it asks the question `id`.
async function untilAsked(page, id, ms = 20_000) {
    return untilStatus(page, (status) => status?.question?.id === id, ms);
}

// Reads the canvas's status until `wanted` holds for it, and answers the last status read.
async function untilStatus(page, wanted, ms = 20_000) {
    let status = null;
    for (const end = Date.now() + ms; Date.now() < end && !wanted(status); await sleep(100)) {
        status = await statusAt(page);
    }
    return status;
}

// The canvas the extension opened, once it has.
async function unboxPage(dir, ms = 15_000) {
    await until(() => rpcOpens(dir, "moderne-unbox").length >= 1, ms);
    return rpcOpens(dir, "moderne-unbox")[0]?.result?.url;
}

// A customer's Moderne that CGP finds running, with LSTs in its store. The token is asked in a dialog. The CLI points
// nowhere yet, so it is pointed at DX and signs in with the device code, as the admin user. Then the canvas asks
// whether to add another organization. The organization builds, and the canvas ends with the admin user and its password.
scenarios.unbox = async function () {
    const dir = prepare("unbox");
    const installed = join(dir, "installed.txt");
    const opened = join(dir, "opened.txt");
    const dx = await fakeDx(installed, { repos: STORED });
    const cgp = await fakeCgp(dx.url);
    const host = new URL(dx.url).host;
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        FAKE_LOGIN_MS: "1500", // the user signs in this long after the code shows
        BROWSER: fakeBrowser(dir, opened),
        ELICIT: JSON.stringify([{ action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    await until(() => tools(dir).length === 1, 15_000);
    const call = tools(dir)[0];
    check("unbox: the only dialog asks for the token alone, never as a tool argument",
        sameJson(elicitations(dir).map(askedFor), [["token"]]) && !JSON.stringify(call.args).includes("cgp_"), elicitations(dir));
    check("unbox: CGP is asked for the token's DX with POST, which finds the one the customer has", cgp.calls.length >= 1 &&
        cgp.calls[0].method === "POST" && cgp.calls.every((c) => c.url === "/dx/instance" && c.auth === `Bearer ${CGP_TOKEN}`),
        cgp.calls);
    check("unbox: the tool says Moderne is already running, and that the Moderne CLI is set up next",
        typeof call.result === "string" && call.result.includes(`Moderne at ${dx.url} is already running.`) &&
        call.result.includes("Next the Moderne CLI on this machine is set up for it."), call);
    const page = await unboxPage(dir);
    const origin = page && new URL(page).origin;
    check("unbox: the canvas opens once the user gave the token", !!page, records(dir).map((r) => r.kind));
    const signing = await untilStatus(page, (s) => s?.phase === "signing-in");
    check("unbox: while the CLI signs in, the canvas shows its code, with the admin user's password to copy",
        signing?.headline === "Sign in as admin" && signing.code === USER_CODE && signing.detail === host &&
        sameJson(signing.admin, ADMIN), signing);
    check("unbox: the agent hears to have the user sign in from the canvas, as the admin user", sends(dir).some((s) =>
        s.options.prompt.includes(`needs the user to sign in to ${host}`) &&
        s.options.prompt.includes("sign in as admin, with the password the canvas copies")), sends(dir).map((s) => s.options.prompt));
    check("unbox: the canvas's button opens the sign-in page that mod printed",
        (await post(page + "sign-in", undefined, { origin })).status === 204 && await until(() => openedUrl(opened)) &&
        openedUrl(opened) === DEVICE_URL, openedUrl(opened));
    const html = (await get(page)).body;
    check("unbox: the page has a place for the code and the button", html.includes('id="code"') &&
        html.includes(">Open the sign-in page</button>"));
    check("unbox: the page shows the Moderne mark, named Moderne for screen readers, with no progress in it",
        /<svg id="mark" class="mark" role="img" aria-label="Moderne"/.test(html) && !html.includes("assembled"));
    const add = await untilAsked(page, "add");
    check("unbox: once the CLI is signed in, the canvas asks whether to add another organization, saying what the store has",
        add?.question?.text === `This Moderne already has LSTs for ${STORED_SAYS}.` &&
        sameJson(add.question.choices?.map((c) => c.label), ["Add it", "Not now"]), add);
    check("unbox: the store is read with the token the CLI's login made, and nothing goes to /cli/token",
        dx.calls.some((c) => c.url === REPOS_CSV && c.auth === `Bearer ${LOGIN_TOKEN}`) &&
        !dx.calls.some((c) => c.url === "/cli/token"), dx.calls);
    check("unbox: the page's answer is taken", (await post(page + "answer",
        { id: "add", values: { organization: "spring-petclinic" }, choice: "add" }, { origin })).status === 204);
    await until(() => fakePublishes(dir).length === 1, 20_000);
    check("unbox: the mod on this machine is pointed at DX, signs in to it once with the device code and publishes to DX's store",
        sameJson(fakeConfigures(dir), [
            { args: ["config", "moderne", "edit", dx.url, "--api", dx.url, "--auth-server-url", authServerOf(dx.url)] },
            { args: LOGIN_ARGS, tenant: dx.url },
            { args: ["config", "lsts", "artifacts", "maven", "add", `${dx.url}/lst/publish`] },
        ]) && tokensMade(dir) === 1, fakeConfigures(dir));
    check("unbox: no request reaches DX's installer", !existsSync(installed) && !dx.calls.some((c) => c.url === "/cli"), dx.calls);
    check("unbox: on a fresh machine, the active profile is set up, with no profile made or switched",
        profileChanges(dir).length === 0 && configuredIn(dir).every((p) => p === "default") && fakePublishes(dir)[0]?.profile === "default" &&
        sends(dir).some((s) => s.options.prompt.includes("The Moderne CLI's active profile is default.")),
        { changes: profileChanges(dir), configuredIn: configuredIn(dir) });
    check("unbox: the install log has each command mod ran, and no token", installLog(dir).includes(
        "$ MODERNE_PROFILE=default mod login -y --device-code") && refusedLogins(dir) === 1 &&
        ![CGP_TOKEN, LOGIN_TOKEN].some((t) => installLog(dir).includes(t)),
        installLog(dir));
    const [publish] = fakePublishes(dir);
    const workingSet = workingSetFor(dir, dx.url);
    check("unbox: the build publishes the organization to DX's store with the CLI's token, and builds only that organization",
        sameJson(publish?.args, ["publish", workingSet, "--sync-csv", "github://github.com/spring-petclinic", "--organization",
            "spring-petclinic", "--code-graph"]) && publish.store === `${dx.url}/lst/publish` && publish.auth === `Bearer ${LOGIN_TOKEN}`,
        publish);
    check("unbox: CGP is asked once, since its Moderne is READY", cgp.calls.length === 1, cgp.calls);
    await until(() => rpcOpens(dir, "moderne-code-graph").length === 1);
    const graph = rpcOpens(dir, "moderne-code-graph")[0];
    check("unbox: the code graph canvas opens on the build, naming the Moderne by its CLI profile", graph?.input?.workingSet === workingSet &&
        graph?.input?.moderne === "default" && /^http:\/\/127\.0\.0\.1:\d+\/[\w-]+\/$/.test(graph?.result?.url ?? ""), graph);
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    const learned = JSON.parse((await get(graph.result.url + "moderne")).body || "null");
    check("unbox: the code graph canvas learns the Moderne, and the admin user this process set it up with",
        learned?.url === dx.url && sameJson(learned.admin, ADMIN) && learned.buildEnded === true, learned);
    check("unbox: nothing is kept in the CLI home's dx folder", !existsSync(oldLaunches(dir)));
    if (!WINDOWS) {
        check("unbox: only its owner can read the logs' folder", (statSync(logsDir(dir)).mode & 0o077) === 0);
    }
    const told = sends(dir).map((s) => s.options.prompt);
    check("unbox: the agent hears that Moderne is up, the build started and the build finished",
        told.some((p) => p.includes("Moderne is up")) && told.some((p) => p.includes("build of spring-petclinic started")) &&
        told.some((p) => p.includes("Published 3 LSTs")), told);
    check("unbox: the agent hears the admin user, and that the canvas has its password, so it doesn't ask", told.some((p) =>
        p.includes("Moderne is up") && p.includes("signs in to its web page as admin. The moderne-unbox canvas has the password, " +
            "so don't ask for it.")), told);
    check("unbox: the agent hears that the Moderne CLI on this machine now uses DX", told.some((p) =>
        p.includes(`The Moderne CLI on this machine now uses ${host} and is signed in to it.`)), told);
    check("unbox: no message to the agent, tool result or log line holds a token or the admin's password", !leaks(dir, run), told);
    const status = await statusAt(page);
    check("unbox: the canvas ends ready, with the admin user and its password", status?.phase === "ready" &&
        status.progress === 1 && status.url === dx.url && sameJson(status.admin, ADMIN), status);
    check("unbox: the page copies the password, and says to sign in as the admin user",
        html.includes(">Copy the password</button>") && html.includes("Sign in as ${status.admin.name}."));
    check("unbox: the canvas takes no answer from another origin", (await post(page + "answer", { id: "start" })).status === 404);
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

// unbox.html's script, run against a stand-in for the few DOM calls it makes. It answers the page's show() and the mark.
function unboxPageScript({ reducedMotion }) {
    const script = readFileSync(join(SRC, "unbox.html"), "utf8").match(/<script>([\s\S]*?)<\/script>/)[1];
    const element = () => {
        const classes = new Set();
        return {
            classes, style: {}, dataset: {},
            classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name), on) },
            setAttribute() {}, addEventListener() {}, replaceChildren() {}, append() {}, focus() {},
            querySelector: () => null, querySelectorAll: () => [],
        };
    };
    const elements = new Map();
    const document = {
        getElementById: (id) => elements.get(id) ?? elements.set(id, element()).get(id),
        querySelectorAll: () => [], createElement: element,
    };
    const context = createContext({ document, matchMedia: () => ({ matches: reducedMotion }),
        fetch: () => new Promise(() => {}), setTimeout: () => 0, clearTimeout() {}, addEventListener() {} });
    runInContext(script, context);
    return { show: context.show, mark: document.getElementById("mark") };
}

// canvas.html's script, run against a stand-in for the DOM it uses, with `answer` for each read of the changeset. It
// answers what the page shows, and how long it waits before it reads again.
async function changesetPage(answer) {
    const script = readFileSync(join(SRC, "canvas.html"), "utf8").match(/<script>([\s\S]*?)<\/script>/)[1];
    class Node {
        children = [];
        content = { querySelector: () => null };
        dataset = {};
        style = {};
        classList = { add() {}, remove() {}, toggle() {} };
        append(...children) { this.children.push(...children); }
        replaceChildren(...children) { this.children = children; }
        set textContent(text) { this.children = [text]; }
        get text() { return this.children.map((c) => (c instanceof Node ? c.text : String(c))).join(" "); }
        setAttribute() {}
        addEventListener() {}
        querySelectorAll() { return []; }
    }
    const elements = new Map();
    const element = (id) => elements.get(id) ?? elements.set(id, new Node()).get(id);
    let wait = null;
    const context = createContext({
        Node, URL, Intl,
        document: { hidden: false, getElementById: element, createElement: () => new Node(), createElementNS: () => new Node(),
            addEventListener() {}, querySelectorAll: () => [] },
        localStorage: { getItem: () => null, setItem() {} },
        fetch: async () => ({ ok: true, json: async () => answer }),
        setTimeout: (_, ms) => (wait = ms), clearTimeout() {},
    });
    runInContext(script, context);
    await until(() => wait !== null);
    return { main: element("main").text, title: element("title").text, wait };
}

// An agent makes its changeset once its chat opens, seconds after the canvas does. Until then the canvas says it is starting.
scenarios.changesetStarting = async function () {
    const answer = (startedMsAgo, edges = []) => ({ changeset: ROOT, readAt: new Date().toISOString(), error: null, web: "https://acme.moderne.io",
        started: startedMsAgo === null ? null : { objective: "Upgrade every repository to Java 25.", at: new Date(Date.now() - startedMsAgo).toISOString() },
        data: { organization: { changeset: { edges }, children: { count: 0, edges: [] } } } });
    const just = await changesetPage(answer(2_000));
    check("starting: the canvas of an agent that was just started says so, and looks again within seconds",
        just.title === "Upgrade every repository to Java 25." && just.main.includes("The agent is starting") && just.wait === 3_000, just);
    const waiting = await changesetPage(answer(300_000));
    check("starting: an agent still starting after a minute is looked for less often",
        waiting.main.includes("The agent is starting") && waiting.wait === 10_000, waiting);
    const unstarted = await changesetPage(answer(660_000));
    check("starting: after ten minutes the canvas says the agent hasn't started",
        unstarted.main.includes("The agent hasn't started") && unstarted.wait === 30_000, unstarted);
    const unknown = await changesetPage(answer(null));
    check("starting: a changeset no agent was started on here is still one Moderne doesn't have",
        unknown.main.includes("No changeset") && unknown.main.includes("Moderne has none with this id that you can see.") &&
        unknown.title === `Changeset ${ROOT}` && unknown.wait === 30_000, unknown);
    const node = { __typename: "OrganizationRevision", id: ROOT, name: "Upgrade to Java 25", createdAt: new Date().toISOString(),
        review: { agents: [{ tool: "copilot chat", status: "RUNNING", heartbeat: { state: "WORKING" } }] } };
    const there = await changesetPage(answer(8_000, [{ organization: { id: "ALL", name: "ALL" }, node }]));
    check("starting: once Moderne has the changeset, the canvas shows it",
        there.title === "Upgrade to Java 25" && there.main.includes("The agent is working.") && there.wait === 10_000, there);
};

// The mark breathes while the launch works. It holds still while the page asks or once Moderne is ready, and dims on a
// failure. With reduced motion it never breathes.
scenarios.unboxMark = async function () {
    const phases = ["waiting", "finding", "starting", "signing-in", "asking", "ready", "failed"];
    const classesBy = (reducedMotion) => {
        const { show, mark } = unboxPageScript({ reducedMotion });
        return Object.fromEntries(phases.map((phase) => {
            show({ phase, headline: phase, detail: "acme.moderne.io", progress: 0.5 });
            return [phase, [...mark.classes].join(" ")];
        }));
    };
    const moving = classesBy(false);
    check("unbox mark: it pulses while finding, starting or signing in, and holds still asking, ready or failed, dimmed on a failure",
        sameJson(moving, { waiting: "", finding: "pulse", starting: "pulse", "signing-in": "pulse", asking: "", ready: "",
            failed: "dim" }), moving);
    const reduced = classesBy(true);
    check("unbox mark: with reduced motion it never pulses", Object.values(reduced).every((c) => !c.includes("pulse")), reduced);
};

// With no dialogs, the canvas asks for the token. Then, once the CLI is signed in, it asks which organization to build,
// for a store with no LSTs yet.
scenarios.unboxInCanvas = async function () {
    const dir = prepare("unbox-in-canvas");
    const installed = join(dir, "installed.txt");
    const dx = await fakeDx(installed);
    const cgp = await fakeCgp(dx.url);
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{ organization: "spring-petclinic" }]),
    });
    await until(() => tools(dir).length === 1);
    check("unbox in the canvas: with no dialogs, the tool says the canvas asks", typeof tools(dir)[0].result === "string" &&
        tools(dir)[0].result.includes("canvas is open and asks"), tools(dir)[0]);
    await until(() => rpcOpens(dir, "moderne-unbox").length >= 1);
    const page = rpcOpens(dir, "moderne-unbox")[0].result.url;
    const origin = new URL(page).origin;
    const asking = await statusAt(page);
    check("unbox in the canvas: the page asks for a token or an address, in one field, with no choice",
        asking?.phase === "asking" && sameJson(asking.question?.fields?.map((f) => f.id), ["token"]) && !asking.question.choices &&
        asking.question.fields[0].label === "Code Genome Project token or Moderne URL" &&
        asking.question.fields[0].description === "A token starts with cgp_. A URL looks like acme.moderne.io.", asking);
    check("unbox in the canvas: an answer that is neither is asked again, with a note", (await post(page + "answer",
        { id: "start", values: { token: "not a token" } }, { origin })).status === 204 &&
        (await untilAsked(page, "start-2"))?.message === "That is not a Code Genome Project token or a Moderne URL.");
    check("unbox in the canvas: an answer must come from the page's own origin",
        (await post(page + "answer", { id: "start", values: { token: CGP_TOKEN } }, { origin: "http://evil.example" })).status === 404);
    check("unbox in the canvas: the page's answer is taken", (await post(page + "answer",
        { id: "start-2", values: { token: CGP_TOKEN }, choice: "ok" }, { origin })).status === 204);
    const first = await untilAsked(page, "organization");
    check("unbox in the canvas: a store with no LSTs yet gets asked which organization to build, under the Moderne's name",
        first?.headline === "Which GitHub organization should Moderne build?" && first.detail === new URL(dx.url).host &&
        first.question.text === "This Moderne has no LSTs yet." &&
        sameJson(first.question.choices?.map((c) => c.label), ["Build it", "Not now"]) &&
        first.question.fields[0].value === "spring-petclinic", first);
    check("unbox in the canvas: the page's organization is taken", (await post(page + "answer",
        { id: "organization", values: { organization: "spring-petclinic" }, choice: "build" }, { origin })).status === 204);
    await until(() => fakePublishes(dir).length === 1, 20_000);
    await until(() => sends(dir).some((s) => s.options.prompt.includes("The build of spring-petclinic started")), 10_000);
    check("unbox in the canvas: the rest goes on as with dialogs", sameJson(logins(dir), [{ args: LOGIN_ARGS, tenant: dx.url }]) &&
        !existsSync(installed) && fakePublishes(dir)[0]?.args?.[3] === "github://github.com/spring-petclinic" &&
        fakePublishes(dir)[0].auth === `Bearer ${LOGIN_TOKEN}`, { configures: fakeConfigures(dir), publishes: fakePublishes(dir) });
    check("unbox in the canvas: the agent hears what the store had, and that the build started", sends(dir).some((s) =>
        s.options.prompt.includes(`Moderne is up at ${dx.url}. It has no LSTs yet.`)) && sends(dir).some((s) =>
        s.options.prompt.includes("The build of spring-petclinic started")), sends(dir).map((s) => s.options.prompt));
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

// A mod from before profiles points at another Moderne, so it is asked whether to switch. The Copilot app can leave a
// dialog asked after the tool returned unseen, so the question goes to the canvas.
scenarios.unboxTenantInCanvas = async function () {
    const dir = prepare("unbox-tenant-in-canvas");
    const installed = join(dir, "installed.txt");
    const dx = await fakeDx(installed, { repos: STORED });
    const cgp = await fakeCgp(dx.url);
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        FAKE_TENANT: "https://app.moderne.io",
        FAKE_NO_PROFILES: "1", // a mod from before profiles asks
        FAKE_TENANT_TOKEN: CLI_TOKEN,
        ELICIT: JSON.stringify([NEW_CONNECTION, { action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    const page = await unboxPage(dir);
    const origin = new URL(page).origin;
    const status = await untilAsked(page, "tenant");
    check("unbox, CLI question: the canvas asks it, though the host has dialogs",
        sameJson(status?.question?.choices?.map((c) => c.id), ["yes", "no"]) &&
        sameJson(elicitations(dir).map(askedFor), [["moderne"], ["token"]]), { status, records: records(dir).map((r) => r.kind) });
    const listed = elicitations(dir)[0]?.params?.requestedSchema?.properties?.moderne;
    check("unbox, CLI question: a mod from before profiles lists the Moderne it calls, then another",
        sameJson(listed?.oneOf?.map((o) => o.const), ["app.moderne.io", "other"]) && listed.default === "app.moderne.io", listed);
    check("unbox, CLI question: the agent hears that the canvas asks", sends(dir).some((s) =>
        s.options.prompt.includes("canvas asks the user whether the Moderne CLI should use")), sends(dir).map((s) => s.options.prompt));
    check("unbox, CLI question: the page's answer is taken", (await post(page + "answer", { id: "tenant", choice: "yes" }, { origin })).status === 204);
    await untilAsked(page, "add");
    await post(page + "answer", { id: "add", values: { organization: "spring-petclinic" }, choice: "add" }, { origin });
    await until(() => fakePublishes(dir).length === 1, 20_000);
    check("unbox, CLI question: after yes, the mod is pointed at DX and signs in to it, though it had a token for the other",
        sameJson(fakeConfigures(dir).slice(0, 2), [{ args: ["config", "moderne", "edit", dx.url, "--api", dx.url, "--auth-server-url", authServerOf(dx.url)] }, { args: LOGIN_ARGS, tenant: dx.url }]) &&
        !dx.calls.some((c) => c.auth === `Bearer ${CLI_TOKEN}`) && fakePublishes(dir)[0]?.auth === `Bearer ${LOGIN_TOKEN}`,
        { configures: fakeConfigures(dir), publishes: fakePublishes(dir), dx: dx.calls });
    check("unbox, CLI question: a mod from before profiles gets no profile, and the agent hears of none",
        profileChanges(dir).length === 0 &&
        !sends(dir).some((s) => s.options.prompt.includes("active profile")), sends(dir).map((s) => s.options.prompt));
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

scenarios.unboxRefused = async function () {
    const dir = prepare("unbox-refused");
    const cgp = await fakeCgp("http://127.0.0.1:9", { answer: { status: 403, body: { problem: "That is not a customer's token." } } });
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        ELICIT: JSON.stringify([{ action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    await until(() => tools(dir).length === 1);
    check("unbox refused: the agent reads CGP's reason", failedWith(tools(dir)[0], "Couldn't unbox Moderne",
        "That is not a customer's token."), tools(dir)[0]);
    check("unbox refused: nothing is recorded", !existsSync(join(dir, "cli-home", "dx")));
    run.child.kill("SIGTERM");
    await run.exited;
    cgp.server.close();
};

// CGP can't start a DX for a customer who has none. Its problem is worded for the user, so the agent and the canvas
// show it as it is.
scenarios.unboxCantStart = async function () {
    const dir = prepare("unbox-cant-start");
    const cgp = await fakeCgp("http://127.0.0.1:9", { answer: { status: 503, body: { problem: CANT_START } } });
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        ELICIT: JSON.stringify([{ action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    await until(() => tools(dir).length === 1 && rpcOpens(dir, "moderne-unbox").length >= 1);
    check("unbox, CGP can't start one: the agent reads CGP's problem as it is worded",
        failedWith(tools(dir)[0], "Couldn't unbox Moderne", CANT_START), tools(dir)[0]);
    const status = await statusAt(rpcOpens(dir, "moderne-unbox")[0].result.url);
    check("unbox, CGP can't start one: the canvas shows it as it is worded", status?.phase === "failed" &&
        status.headline === "Couldn't unbox Moderne" && status.message === CANT_START, status);
    check("unbox, CGP can't start one: CGP is asked once, with POST, and nothing is recorded", cgp.calls.length === 1 &&
        cgp.calls[0].method === "POST" && !existsSync(join(dir, "cli-home", "dx")), cgp.calls);
    run.child.kill("SIGTERM");
    await run.exited;
    cgp.server.close();
};

// A DX that FAILED at a step CGP could not finish, such as getting its certificate. Its problem is passed on as it is
// worded.
scenarios.unboxStepFailed = async function () {
    const dir = prepare("unbox-step-failed");
    const problem = "acme.moderne.io has no certificate yet. Moderne is looking at it.";
    const cgp = await fakeCgp("http://127.0.0.1:9", { answer: { status: 200, body: {
        name: "acme", url: "https://acme.moderne.io", api: "https://api.acme.moderne.io", state: "FAILED", problem,
        steps: [{ id: "machine", state: "DONE" }, { id: "name", state: "DONE" }, { id: "certificate", state: "FAILED" }],
    } } });
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        ELICIT: JSON.stringify([{ action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    await until(() => tools(dir).length === 1);
    check("unbox, a step failed: the agent reads CGP's problem as it is worded", failedWith(tools(dir)[0], "Couldn't unbox Moderne",
        problem), tools(dir)[0]);
    check("unbox, a step failed: nothing more is asked, and nothing is recorded", elicitations(dir).length === 1 &&
        !existsSync(join(dir, "cli-home", "dx")), elicitations(dir));
    run.child.kill("SIGTERM");
    await run.exited;
    cgp.server.close();
};

// A DX that CGP started, and that FAILED while the canvas followed it. The canvas and the agent show CGP's problem,
// and nothing builds.
scenarios.unboxFailsStarting = async function () {
    const dir = prepare("unbox-fails-starting");
    const dx = await fakeDx(join(dir, "installed.txt"));
    const problem = "acme's machine did not start. Moderne is looking at it.";
    const steps = (machine) => [{ id: "machine", state: machine }, { id: "name", state: "WAITING" }, { id: "certificate", state: "WAITING" }];
    const cgp = await fakeCgp(dx.url, { answer: (call, before) => (before === 0
        ? { status: 202, body: { name: "acme", url: dx.url, api: dx.url, state: "STARTING", steps: steps("RUNNING"), admin: ADMIN } }
        : { status: 200, body: { name: "acme", url: dx.url, api: dx.url, state: "FAILED", steps: steps("FAILED"), problem } }) });
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        ELICIT: JSON.stringify([{ action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    await until(() => sends(dir).some((s) => s.options.prompt.includes(problem)), 15_000);
    check("unbox, failed while starting: the agent hears CGP's problem as it is worded", sends(dir).some((s) =>
        s.options.prompt === `[Moderne] Moderne did not start: ${problem}`), sends(dir).map((s) => s.options.prompt));
    const status = await statusAt(rpcOpens(dir, "moderne-unbox")[0].result.url);
    check("unbox, failed while starting: the canvas shows it as it is worded", status?.phase === "failed" &&
        status.headline === "Moderne did not start" && status.message === problem, status);
    check("unbox, failed while starting: nothing is set up or built", fakeConfigures(dir).length === 0 &&
        fakePublishes(dir).length === 0 && !dx.calls.some((c) => c.url === "/cli/token"), { log: fakeLog(dir), dx: dx.calls });
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

scenarios.unboxDismissed = async function () {
    const dir = prepare("unbox-dismissed");
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: "http://127.0.0.1:9",
        ELICIT: JSON.stringify([{ action: "cancel" }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    await until(() => tools(dir).length === 1);
    check("unbox dismissed: closing the dialog starts nothing", tools(dir)[0].result === "The user closed the dialog, so nothing was started.",
        tools(dir)[0]);
    run.child.kill("SIGTERM");
    await run.exited;
};

// The user picks Not now: nothing builds, and the mod on this machine is still pointed at the Moderne and signed in.
// It is an older DX, one that named itself before CGP started any, so CGP reports no machine and no admin.
scenarios.unboxNotNow = async function () {
    const dir = prepare("unbox-not-now");
    const installed = join(dir, "installed.txt");
    const dx = await fakeDx(installed);
    const cgp = await fakeCgp(dx.url, { admin: false, steps: ["name", "certificate"] });
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        FAKE_LOGIN_MS: "1000",
        ELICIT: JSON.stringify([{ action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{ organization: "spring-petclinic" }]),
    });
    const page = await unboxPage(dir);
    const signing = await untilStatus(page, (s) => s?.phase === "signing-in");
    check("unbox, not now: with no admin user, the canvas says to sign in to Moderne, with no password",
        signing?.headline === "Sign in to Moderne" && signing.code === USER_CODE && signing.admin === null, signing);
    const first = await untilAsked(page, "organization");
    check("unbox, not now: a store with no LSTs yet gets asked which organization to build, with the agent's filled in",
        first?.question?.text === "This Moderne has no LSTs yet." && first.question.fields[0].value === "spring-petclinic" &&
        sameJson(first.question.choices?.map((c) => c.label), ["Build it", "Not now"]) && elicitations(dir).length === 1, first);
    await post(page + "answer", { id: "organization", values: { organization: "spring-petclinic" }, choice: "later" },
        { origin: new URL(page).origin });
    await until(() => sends(dir).some((s) => s.options.prompt.includes("no build started")), 10_000);
    await sleep(500);
    check("unbox, not now: nothing builds", fakePublishes(dir).length === 0 && rpcOpens(dir, "moderne-code-graph").length === 0,
        fakeLog(dir));
    check("unbox, not now: the mod on this machine is still pointed at the Moderne, and signed in to it",
        sameJson(fakeConfigures(dir).map(changed), ["edit", "login", "artifacts"]) && !existsSync(installed), fakeConfigures(dir));
    check("unbox, not now: the agent hears that the store has no LSTs", sends(dir).some((s) =>
        s.options.prompt.includes(`Moderne is up at ${dx.url}. It has no LSTs yet.`)), sends(dir).map((s) => s.options.prompt));
    check("unbox, not now: the agent hears that Moderne is up, and how to add an organization later", sends(dir).some((s) =>
        s.options.prompt.includes("no build started") && s.options.prompt.includes("call moderne_unbox again")),
        sends(dir).map((s) => s.options.prompt));
    check("unbox, not now: with no admin user, the agent hears the user signs in with the account Moderne gave them",
        sends(dir).some((s) => s.options.prompt.includes("Moderne is up") && s.options.prompt.includes("account Moderne gave them") &&
            !s.options.prompt.includes("password")), sends(dir).map((s) => s.options.prompt));
    check("unbox, not now: nothing is kept in the CLI home's dx folder", !existsSync(oldLaunches(dir)));
    const status = await statusAt(rpcOpens(dir, "moderne-unbox")[0].result.url);
    check("unbox, not now: the canvas ends ready, with no admin user", status?.phase === "ready" && status.admin === null, status);
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

// A customer with no DX yet: POST starts one, which says STARTING before CGP has its machine or its name. So nothing
// asks DX anything until CGP says READY. The canvas follows CGP's steps, which GET asks after. People sign in to a DX
// CGP starts now with their GitHub account, so it has no admin. The CLI signs in that way. Then the canvas asks which
// organization to build.
scenarios.unboxStarting = async function () {
    const dir = prepare("unbox-starting");
    const installed = join(dir, "installed.txt");
    const dx = await fakeDx(installed);
    const cgp = await fakeCgp(dx.url, { starting: 3, signIn: "github" });
    const host = new URL(dx.url).host;
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "600",
        FAKE_LOGIN_MS: "1500", // so the canvas shows the CLI's step long enough to be read
        ELICIT: JSON.stringify([{ action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    const page = await unboxPage(dir);
    // Each headline the canvas showed until the build started, with its phase and how far its bar was filled. The
    // question is answered as it comes.
    const seen = [];
    let question = null;
    for (const end = Date.now() + 25_000; Date.now() < end && fakePublishes(dir).length === 0; await sleep(50)) {
        const status = await statusAt(page);
        if (status && status.headline !== seen.at(-1)?.headline) {
            seen.push({ phase: status.phase, headline: status.headline, progress: status.progress, code: status.code });
        }
        if (status?.question?.id === "organization" && !question) {
            question = status;
            await post(page + "answer", { id: "organization", values: { organization: "spring-petclinic" }, choice: "build" },
                { origin: new URL(page).origin });
        }
    }
    const machine = seen.findIndex((s) => s.headline === "Starting its machine");
    const naming = seen.findIndex((s) => s.headline === `Naming it ${host}`);
    const certificate = seen.findIndex((s) => s.headline === "Getting its certificate");
    check("unbox, starting: the canvas follows CGP's steps, and its bar fills as each finishes", machine >= 0 &&
        naming > machine && certificate > naming && [machine, naming, certificate].every((i) => seen[i].phase === "starting") &&
        seen[machine].progress < seen[naming].progress && seen[naming].progress < seen[certificate].progress, seen);
    check("unbox, starting: POST starts the DX, with a 202, and GET follows it", cgp.calls[0]?.method === "POST" &&
        cgp.calls[0].state === "STARTING" && cgp.calls.length > 1 && cgp.calls.slice(1).every((c) => c.method === "GET"), cgp.calls);
    const ready = cgp.calls.find((c) => c.state === "READY");
    check("unbox, starting: nothing asks DX anything until CGP says READY", !!ready && dx.calls.length > 0 &&
        dx.calls.every((c) => c.t >= ready.t) && cgp.calls.filter((c) => c.state === "STARTING").length === 3,
        { cgp: cgp.calls, dx: dx.calls });
    check("unbox, starting: the tool says Moderne is starting, and that the Moderne CLI is set up next",
        typeof tools(dir)[0]?.result === "string" && tools(dir)[0].result.includes(`Moderne at ${dx.url} is starting.`) &&
        tools(dir)[0].result.includes("Next the Moderne CLI on this machine is set up for it."), tools(dir)[0]);
    check("unbox, starting: then the canvas says the mod on this machine is pointed at it",
        seen.some((s) => s.phase === "starting" && s.headline === `Pointing the Moderne CLI at ${host}`), seen);
    check("unbox, starting: then it says to sign in with GitHub, with the code",
        seen.some((s) => s.phase === "signing-in" && s.headline === "Sign in with GitHub" && s.code === USER_CODE), seen);
    check("unbox, starting: once the CLI is signed in, the canvas asks which organization to build, saying the store has no LSTs yet",
        question?.question?.text === "This Moderne has no LSTs yet." && elicitations(dir).length === 1, question);
    check("unbox, starting: once it is READY, the mod is pointed at it, signs in once and the organization builds",
        sameJson(logins(dir), [{ args: LOGIN_ARGS, tenant: dx.url }]) && !existsSync(installed) &&
        fakePublishes(dir)[0]?.args?.[3] === "github://github.com/spring-petclinic", { configures: fakeConfigures(dir), publishes: fakePublishes(dir) });
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    // Everything the agent read: the extension's messages and the tool's result.
    const read = [...sends(dir).map((s) => s.options.prompt), ...tools(dir).map((t) => JSON.stringify(t.result))];
    check("unbox, starting: the agent hears to have the user sign in with their GitHub account", read.some((p) =>
        p.includes(`needs the user to sign in to ${host}`) && p.endsWith("enter the code it shows and sign in with their GitHub account.")), read);
    check("unbox, starting: the agent hears that the user signs in with their GitHub account, and nothing of a password or an admin",
        read.some((p) => p.includes("Moderne is up") && p.includes(" The user signs in to its web page with their GitHub account. ")) &&
        !read.some((p) => /password|web page as /i.test(p)), read);
    const done = await statusAt(page);
    check("unbox, starting: the canvas ends ready with the GitHub sign-in, and no password", done?.phase === "ready" &&
        done.signIn === "github" && done.admin === null, done);
    check("unbox, starting: the page says to sign in with GitHub", (await get(page)).body.includes('"Sign in with GitHub."'));
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

// A DX behind a load balancer: CGP gets its certificate and its name before its machine serves. CGP holds it there so
// the canvas can be read. The canvas still says it is starting the machine. The M counts the two steps done.
scenarios.unboxMachineLast = async function () {
    const dir = prepare("unbox-machine-last");
    const dx = await fakeDx(join(dir, "installed.txt"));
    const steps = [{ id: "certificate", state: "DONE" }, { id: "name", state: "DONE" }, { id: "machine", state: "RUNNING" }];
    const cgp = await fakeCgp(dx.url, { answer: (call) => ({ status: call.method === "POST" ? 202 : 200,
        body: { name: "acme", url: dx.url, api: dx.url, state: "STARTING", steps, signIn: "github" } }) });
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        ELICIT: JSON.stringify([{ action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    await until(() => tools(dir).length === 1 && rpcOpens(dir, "moderne-unbox").length >= 1, 15_000);
    const page = rpcOpens(dir, "moderne-unbox")[0].result.url;
    let status = null;
    for (const end = Date.now() + 10_000; Date.now() < end && status?.phase !== "starting"; await sleep(100)) {
        status = await statusAt(page);
    }
    // 0.2 and 0.07 are the weights of the certificate's step and the name's.
    check("unbox, machine last: the canvas says it is starting the machine, and the M counts the certificate and the name",
        status?.headline === "Starting its machine" && status.progress >= 0.2 + 0.07, status);
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

// The user keeps a mod from before profiles signed in where it is. Moderne is still running, so the canvas doesn't
// say it failed to start.
scenarios.unboxTenantKept = async function () {
    const dir = prepare("unbox-tenant-kept");
    const installed = join(dir, "installed.txt");
    const dx = await fakeDx(installed, { repos: STORED });
    const cgp = await fakeCgp(dx.url);
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        FAKE_TENANT: "https://app.moderne.io",
        FAKE_NO_PROFILES: "1", // a mod from before profiles asks
        ELICIT: JSON.stringify([NEW_CONNECTION, { action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    await until(() => rpcOpens(dir, "moderne-unbox").length >= 1, 15_000);
    const page = rpcOpens(dir, "moderne-unbox")[0].result.url;
    await untilAsked(page, "tenant");
    await post(page + "answer", { id: "tenant", choice: "no" }, { origin: new URL(page).origin });
    let status = null;
    for (const end = Date.now() + 10_000; Date.now() < end && status?.phase !== "failed"; await sleep(100)) {
        status = await statusAt(page);
    }
    check("unbox, CLI kept: the canvas says the CLI stays as it was, not that Moderne did not start",
        status?.headline === "The Moderne CLI stays as it was" && status.message.includes("stays signed in to https://app.moderne.io"), status);
    check("unbox, CLI kept: the mod is left as it was, and nothing is installed or built", fakeConfigures(dir).length === 0 &&
        !existsSync(installed) && fakePublishes(dir).length === 0, fakeLog(dir));
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

// With no mod on this machine, DX's installer runs, with no token. It puts mod in the CLI's home and adds DX's store,
// as it does with no terminal. Then that mod is pointed at DX and signs in, and it builds.
scenarios.unboxInstalls = async function () {
    const dir = prepare("unbox-installs");
    const installed = join(dir, "installed.txt");
    const dx = await fakeDx(installed, { repos: STORED, installSeconds: 1 });
    const cgp = await fakeCgp(dx.url);
    const host = new URL(dx.url).host;
    const run = startExt(dir, {
        PATH: pathOf(),
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        MOD_TENANT_AUTHORIZATION: "mat-from-the-environment",
        ELICIT: JSON.stringify([{ action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    const page = await unboxPage(dir);
    const seen = [];
    for (const end = Date.now() + 20_000; Date.now() < end && fakePublishes(dir).length === 0; await sleep(50)) {
        const status = await statusAt(page);
        if (status && status.headline !== seen.at(-1)) {
            seen.push(status.headline);
        }
        if (status?.question?.id === "add") {
            await post(page + "answer", { id: "add", values: { organization: "spring-petclinic" }, choice: "add" },
                { origin: new URL(page).origin });
        }
    }
    check("unbox, no mod: the canvas says the Moderne CLI is installed from DX", seen.includes(`Installing the Moderne CLI from ${host}`), seen);
    check("unbox, no mod: DX's installer runs once, with no token", existsSync(installed) &&
        readFileSync(installed, "utf8") === "" && dx.calls.filter((c) => c.url === "/cli").length === 1, dx.calls);
    check("unbox, no mod: the installer adds DX's store, then the mod it installed is pointed at DX and signs in, once each",
        sameJson(fakeConfigures(dir), [
            { args: ["config", "lsts", "artifacts", "maven", "add", `${dx.url}/lst/publish`] },
            { args: ["config", "moderne", "edit", dx.url, "--api", dx.url, "--auth-server-url", authServerOf(dx.url)] },
            { args: LOGIN_ARGS, tenant: dx.url },
        ]), fakeConfigures(dir));
    check("unbox, no mod: the mod it installed builds the organization", sameJson(fakePublishes(dir)[0]?.args?.slice(2),
        ["--sync-csv", "github://github.com/spring-petclinic", "--organization", "spring-petclinic", "--code-graph"]) &&
        fakePublishes(dir)[0].auth === `Bearer ${LOGIN_TOKEN}`, fakePublishes(dir));
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    check("unbox, no mod: the agent hears that the Moderne CLI was installed from DX", sends(dir).some((s) =>
        s.options.prompt.includes(`The Moderne CLI on this machine was installed from ${host} and is signed in to it.`)),
        sends(dir).map((s) => s.options.prompt));
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

// The device-code login fails, here because its code expired. The launch ends with what mod said, in the canvas and
// in a message. Nothing more is set up, and nothing builds.
scenarios.unboxSignInFails = async function () {
    const dir = prepare("unbox-sign-in-fails");
    const dx = await fakeDx(join(dir, "installed.txt"), { repos: STORED });
    const cgp = await fakeCgp(dx.url, { signIn: "github" });
    const host = new URL(dx.url).host;
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        FAKE_LOGIN_FAIL: "1",
        ELICIT: JSON.stringify([{ action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    const page = await unboxPage(dir);
    const status = await untilStatus(page, (s) => s?.phase === "failed");
    const logFile = join(logsDir(dir), `${nameOfHost(dx.url)}-install.log`);
    const said = `The Moderne CLI did not sign in to ${host}. It said: The code expired before the authorization was completed. ` +
        `Login failed. Its log is ${logFile}.`;
    check("unbox, sign-in fails: the canvas ends with what mod said", status?.headline === "The Moderne CLI did not sign in" &&
        status.message === said, status);
    check("unbox, sign-in fails: the agent hears it too", sends(dir).some((s) =>
        s.options.prompt === `[Moderne] The Moderne CLI did not sign in: ${said}`), sends(dir).map((s) => s.options.prompt));
    await sleep(500);
    check("unbox, sign-in fails: after the one login, nothing is set up, read or built", sameJson(fakeConfigures(dir).map((c) => c.args),
        [["config", "moderne", "edit", dx.url, "--api", dx.url, "--auth-server-url", authServerOf(dx.url)], LOGIN_ARGS]) && !dx.calls.some((c) => c.url === REPOS_CSV) &&
        fakePublishes(dir).length === 0, { log: fakeLog(dir), dx: dx.calls });
    check("unbox, sign-in fails: no message to the agent, tool result or log line holds a token", !leaks(dir, run));
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

// A Moderne this machine unboxed before, at `dx`: the stand-in mod's default profile is signed in to it with CLI_TOKEN,
// as FAKE_TENANT and FAKE_TENANT_TOKEN set it, and its working set has mod's record of a build of github that ended.
// Answers the working set.
function unboxedBefore(dir, dx) {
    const workingSet = workingSetFor(dir, dx.url);
    builtIn(workingSet, "github", { ended: true });
    return workingSet;
}

// mod's record of a build in a working set, as mod publish --organization --code-graph leaves it: the organization
// picked atop repos-lock.csv, and the run's code graph, which says whether it ended.
function builtIn(workingSet, organization, { ended }) {
    const run = join(workingSet, ".moderne", "build", "20261130100500-AbCdE");
    mkdirSync(run, { recursive: true });
    writeFileSync(join(workingSet, ".moderne", "repos-lock.csv"), `# @selected ${organization}\norigin,path,branch,cloneUrl\n`);
    const db = new DatabaseSync(join(run, "code-graph.db"));
    db.exec("CREATE TABLE run (version INTEGER, command TEXT, id TEXT, started INTEGER, ended INTEGER)");
    db.prepare("INSERT INTO run VALUES (1, 'publish', '20261130100500-AbCdE', ?, ?)").run(Date.now() - 60_000, ended ? Date.now() : null);
    db.close();
}

// Called again once the CLI is signed in to a Moderne this machine unboxed: the first dialog lists the CLI's profile, and
// picking it asks no token and no CGP. The store is read with the CLI's own token, and the added organization builds in
// the same folder. A call for that Moderne while it builds is turned away.
scenarios.unboxAgain = async function () {
    const dir = prepare("unbox-again");
    const dx = await fakeDx(join(dir, "installed.txt"), { repos: STORED });
    const cgp = await fakeCgp(dx.url);
    const workingSet = unboxedBefore(dir, dx);
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        FAKE_TENANT: dx.url,
        FAKE_TENANT_TOKEN: CLI_TOKEN,
        FAKE_PUBLISH_MS: "3000",
        ELICIT: JSON.stringify([pickModerne("default"), { action: "accept", content: { organization: "spring-petclinic" } },
            pickModerne("default")]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{ organization: "spring-petclinic" }, {}]),
    });
    await until(() => tools(dir).length === 2 && fakePublishes(dir).length === 1, 20_000);
    const [first, second] = tools(dir);
    const asked = elicitations(dir);
    const listed = asked[0]?.params?.requestedSchema?.properties?.moderne;
    check("unbox again: the first dialog lists the CLI's profile of the Moderne, picked, then another",
        sameJson(listed?.oneOf, [{ const: "default", title: new URL(dx.url).host + " (profile default)" },
            { const: "other", title: "Set up a new connection with either a Code Genome Project token or Moderne URL" }]) &&
        listed.default === "default", listed);
    check("unbox again: no token is asked, only which organization to add", asked.length === 3 &&
        sameJson(askedFor(asked[1]), ["organization"]) &&
        asked[1].params.requestedSchema.properties.organization.default === "spring-petclinic", asked);
    check("unbox again: the question says what the store has, read with the CLI's own token",
        asked[1]?.params?.message === `${new URL(dx.url).host} already has LSTs for ${STORED_SAYS}. Add another GitHub organization?` &&
        dx.calls.some((c) => c.url === REPOS_CSV && c.auth === `Bearer ${CLI_TOKEN}`), { asked, calls: dx.calls });
    check("unbox again: CGP is never asked, and nothing goes to /cli/token", cgp.calls.length === 0 &&
        !dx.calls.some((c) => c.url === "/cli/token"), { cgp: cgp.calls, dx: dx.calls });
    check("unbox again: the CLI's sign-in works, so it doesn't log in and no token is made", fakeConfigures(dir).length === 0 &&
        tokensMade(dir) === 0, fakeConfigures(dir));
    check("unbox again: the tool says what the store has and that the build started", typeof first.result === "string" &&
        first.result.includes(STORED_SAYS) && first.result.includes("build of spring-petclinic started"), first);
    const [publish] = fakePublishes(dir);
    check("unbox again: the added organization builds alone in the same folder, with the CLI's token",
        sameJson(publish?.args, ["publish", workingSet, "--sync-csv", "github://github.com/spring-petclinic", "--organization",
            "spring-petclinic", "--code-graph"]) &&
        publish.store === `${dx.url}/lst/publish` && publish.auth === `Bearer ${CLI_TOKEN}`, publish);
    check("unbox again: a call for that Moderne while the build runs is turned away", typeof second.result === "string" &&
        second.result.includes("A build of spring-petclinic") && second.result.includes("still running") &&
        fakePublishes(dir).length === 1, second);
    const graph = rpcOpens(dir, "moderne-code-graph")[0];
    check("unbox again: the code graph canvas opens on the Moderne's folder, naming its CLI profile",
        graph?.input?.workingSet === workingSet && graph?.input?.moderne === "default", graph);
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 15_000);
    check("unbox again: nothing is kept in the CLI home's dx folder", !existsSync(oldLaunches(dir)));
    check("unbox again: no message to the agent, tool result or log line holds a token", !leaks(dir, run));
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

// With no dialogs, the canvas asks which Moderne, as a list, then which organization to add. An answer that names none
// is asked again, with a note.
scenarios.unboxAgainInCanvas = async function () {
    const dir = prepare("unbox-again-in-canvas");
    const dx = await fakeDx(join(dir, "installed.txt"), { repos: STORED });
    unboxedBefore(dir, dx);
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: "http://127.0.0.1:9",
        MODERNE_UNBOX_READ_MS: "100",
        FAKE_TENANT: dx.url,
        FAKE_TENANT_TOKEN: CLI_TOKEN,
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    await until(() => tools(dir).length === 1, 15_000);
    check("unbox again in the canvas: the tool says the canvas asks which Moderne", typeof tools(dir)[0].result === "string" &&
        tools(dir)[0].result.includes("canvas asks the user which Moderne to set up"), tools(dir)[0]);
    await until(() => rpcOpens(dir, "moderne-unbox").length >= 1);
    const page = rpcOpens(dir, "moderne-unbox")[0].result.url;
    const origin = new URL(page).origin;
    const which = await untilAsked(page, "moderne");
    check("unbox again in the canvas: the page lists the CLI's profile, picked, and another, with Continue and Not now",
        sameJson(which?.question?.fields?.[0]?.options?.map((o) => o.id), ["default", "other"]) &&
        which.question.fields[0].value === "default" &&
        sameJson(which.question.choices?.map((c) => c.label), ["Continue", "Not now"]), which);
    check("unbox again in the canvas: the page draws the list as a pick-list", (await get(page)).body.includes(
        'document.createElement(field.options ? "select" : "input")'));
    await post(page + "answer", { id: "moderne", values: { moderne: "default" }, choice: "go" }, { origin });
    const asking = await untilAsked(page, "add");
    check("unbox again in the canvas: the page asks with Add it and Not now, under what the store has",
        sameJson(asking?.question?.choices?.map((c) => c.label), ["Add it", "Not now"]) &&
        asking.detail === new URL(dx.url).host && asking.question.text === `This Moderne already has LSTs for ${STORED_SAYS}.`, asking);
    await post(page + "answer", { id: "add", values: { organization: "spring petclinic" }, choice: "add" }, { origin });
    const again = await untilAsked(page, "add-2");
    check("unbox again in the canvas: a name that isn't an organization's is asked again, with a note",
        again?.message === "\"spring petclinic\" is not the name of a GitHub organization." &&
        again.question.fields[0].value === "spring petclinic", again);
    await post(page + "answer", { id: "add-2", values: { organization: "spring-petclinic" }, choice: "add" }, { origin });
    // The agent hears of the build once mod has started, which on Windows can be before mod logs it.
    await until(() => sends(dir).some((s) => s.options.prompt.includes("build of spring-petclinic started")) &&
        fakePublishes(dir).length === 1, 10_000);
    check("unbox again in the canvas: then the organization builds, and the agent hears of it",
        fakePublishes(dir)[0]?.args?.[3] === "github://github.com/spring-petclinic", fakePublishes(dir));
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
};

// Decline and Cancel in the dialog both mean no organization now, though the agent filled one in. For a Moderne with
// no LSTs yet and for one with some, nothing builds.
scenarios.unboxDeclined = async function () {
    for (const repos of [null, STORED]) {
        const kind = repos ? "a store with LSTs" : "an empty store";
        const dir = prepare(`unbox-declined-${repos ? "lsts" : "empty"}`);
        const dx = await fakeDx(join(dir, "installed.txt"), { repos });
        unboxedBefore(dir, dx);
        const run = startExt(dir, {
            MODERNE_DX_CGP_URL: "http://127.0.0.1:9",
            MODERNE_UNBOX_READ_MS: "100",
            FAKE_TENANT: dx.url,
            FAKE_TENANT_TOKEN: CLI_TOKEN,
            ELICIT: JSON.stringify([pickModerne("default"), { action: "decline" }, pickModerne("default"), { action: "cancel" }]),
            CALL_TOOL_NAME: "moderne_unbox",
            CALL_TOOL: JSON.stringify([{ organization: "spring-petclinic" }, { organization: "spring-petclinic" }]),
        });
        await until(() => tools(dir).length === 2, 15_000);
        await sleep(500); // time for a build to show, if one started
        const asked = elicitations(dir).filter((e) => askedFor(e).includes("organization"));
        const question = repos ? "Add another GitHub organization?" : "Which GitHub organization should Moderne build?";
        check(`unbox declined, ${kind}: each dialog asks for the organization alone, and the user declines one and cancels the other`,
            sameJson(asked.map((e) => e.answer.action), ["decline", "cancel"]) && asked.every((e) => e.params.message.endsWith(question) &&
                sameJson(askedFor(e), ["organization"]) && sameJson(e.params.requestedSchema.required, ["organization"])), asked);
        const nothing = `The user chose not to add a GitHub organization to Moderne at ${dx.url} now, so nothing was built.`;
        check(`unbox declined, ${kind}: Decline and Cancel each build nothing, and the agent hears so`,
            tools(dir).length === 2 && tools(dir).every((t) => t.result === nothing) && fakePublishes(dir).length === 0 &&
            rpcOpens(dir, "moderne-code-graph").length === 0, { tools: tools(dir), log: fakeLog(dir) });
        check(`unbox declined, ${kind}: nothing is kept in the CLI home's dx folder`, !existsSync(oldLaunches(dir)));
        run.child.kill("SIGTERM");
        await run.exited;
        dx.server.close();
    }
};

// The CLI already points at the DX, signed in with a token the store takes, and publishes to its store. The user picks
// a new connection all the same and gives the token, so CGP finds the DX. The CLI keeps its sign-in: no login, no new
// token, and the store isn't added again.
scenarios.unboxSignedInAlready = async function () {
    const dir = prepare("unbox-signed-in-already");
    const dx = await fakeDx(join(dir, "installed.txt"), { repos: STORED });
    const cgp = await fakeCgp(dx.url, { signIn: "github" });
    writeFileSync(join(dir, "fake-mod-state.json"), JSON.stringify({ tenant: dx.url, token: CLI_TOKEN, lsts: [`${dx.url}/lst/publish`] }));
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        ELICIT: JSON.stringify([NEW_CONNECTION, { action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    const page = await unboxPage(dir);
    const asked = await untilAsked(page, "add");
    check("unbox, signed in already: the store is read with the CLI's own token, and the canvas asks what to add",
        asked?.question?.text === `This Moderne already has LSTs for ${STORED_SAYS}.` &&
        dx.calls.some((c) => c.url === REPOS_CSV && c.auth === `Bearer ${CLI_TOKEN}`), { asked, dx: dx.calls });
    await post(page + "answer", { id: "add", values: { organization: "spring-petclinic" }, choice: "add" }, { origin: new URL(page).origin });
    await until(() => fakePublishes(dir).length === 1, 15_000);
    check("unbox, signed in already: no edit, no login and no new token, and the store isn't added again",
        fakeConfigures(dir).length === 0 && tokensMade(dir) === 0 && fakeLog(dir).includes("lsts show"), fakeLog(dir));
    check("unbox, signed in already: the agent is never asked to have the user sign in", !sends(dir).some((s) =>
        s.options.prompt.includes("needs the user to sign in")), sends(dir).map((s) => s.options.prompt));
    check("unbox, signed in already: the build publishes with the CLI's own token", fakePublishes(dir)[0]?.auth === `Bearer ${CLI_TOKEN}`,
        fakePublishes(dir));
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

// Called again for a Moderne this machine unboxed, whose CLI token expired: the store answers 401. The tool says the CLI
// signs in again, and it does, once, with the device code. Then the canvas asks, and the organization builds with
// the new token.
scenarios.unboxSignInExpired = async function () {
    const dir = prepare("unbox-sign-in-expired");
    const dx = await fakeDx(join(dir, "installed.txt"), { repos: STORED });
    const workingSet = unboxedBefore(dir, dx);
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: "http://127.0.0.1:9",
        MODERNE_UNBOX_READ_MS: "100",
        FAKE_TENANT: dx.url,
        FAKE_TENANT_TOKEN: EXPIRED_TOKEN,
        FAKE_LOGIN_MS: "1000",
        ELICIT: JSON.stringify([pickModerne("default")]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{ organization: "spring-petclinic" }]),
    });
    await until(() => tools(dir).length === 1, 15_000);
    check("unbox, sign-in expired: the tool says the CLI's sign-in no longer works, so it signs in again",
        typeof tools(dir)[0].result === "string" && tools(dir)[0].result.startsWith(
            `The Moderne CLI's sign-in to ${new URL(dx.url).host} no longer works, so it signs in again.`), tools(dir)[0]);
    const page = await unboxPage(dir);
    const signing = await untilStatus(page, (s) => s?.phase === "signing-in");
    check("unbox, sign-in expired: the canvas shows the code", signing?.code === USER_CODE, signing);
    const asked = await untilAsked(page, "add");
    check("unbox, sign-in expired: then the canvas asks, with the agent's organization filled in, and no other dialog",
        asked?.question?.fields?.[0]?.value === "spring-petclinic" && elicitations(dir).length === 1, asked);
    await post(page + "answer", { id: "add", values: { organization: "spring-petclinic" }, choice: "add" }, { origin: new URL(page).origin });
    await until(() => fakePublishes(dir).length === 1, 15_000);
    // The CLI was pointed here before the extension named the auth server, so its profile names none.
    check("unbox, sign-in expired: the profile is pointed again with the auth server DX names, then one device-code login",
        sameJson(fakeConfigures(dir).filter((c) => changed(c) !== "artifacts"), [
            { args: ["config", "moderne", "edit", dx.url, "--api", dx.url, "--auth-server-url", authServerOf(dx.url)] },
            { args: LOGIN_ARGS, tenant: dx.url }]) && tokensMade(dir) === 1, fakeConfigures(dir));
    check("unbox, sign-in expired: the organization builds in the same folder with the new token",
        fakePublishes(dir)[0]?.args?.[1] === workingSet && fakePublishes(dir)[0]?.auth === `Bearer ${LOGIN_TOKEN}`, fakePublishes(dir));
    const mcp = join(dir, "home", ".copilot", "mcp-config.json");
    check("unbox, sign-in expired: Copilot's Moderne MCP server is bound to the DX with the new token, after the profile is pointed again",
        existsSync(mcp) && sameJson(readJson(mcp).mcpServers["moderne-saas"],
            { type: "http", url: `${dx.url}/mcp`, headers: { Authorization: `Bearer ${LOGIN_TOKEN}` }, tools: ["*"] }), existsSync(mcp) && readJson(mcp));
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    check("unbox, sign-in expired: no message to the agent, tool result or log line holds a token", !leaks(dir, run));
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
};

// The store answers 403 to the CLI's token: its account lacks lst:publish. The tool stops with a message that names
// the scope. Signing in again wouldn't help, so the CLI doesn't log in.
scenarios.unboxNoScope = async function () {
    const dir = prepare("unbox-no-scope");
    const dx = await fakeDx(join(dir, "installed.txt"), { repos: STORED });
    unboxedBefore(dir, dx);
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: "http://127.0.0.1:9",
        FAKE_TENANT: dx.url,
        FAKE_TENANT_TOKEN: NO_SCOPE_TOKEN,
        ELICIT: JSON.stringify([pickModerne("default")]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
        // The user has the canvas open, as from Copilot's list of canvases.
        CANVAS_OPS: JSON.stringify([{ canvas: "moderne-unbox", open: { instanceId: "user", input: {} } }, { wait: 60000 }]),
    });
    await until(() => tools(dir).length === 1, 15_000);
    const host = new URL(dx.url).host;
    check("unbox, no lst:publish: the tool stops with a message that names the scope", failedWith(tools(dir)[0],
        "Couldn't add the organization", `${host} won't take LSTs from the account the Moderne CLI is signed in with. It needs ` +
        `the lst:publish scope. Signing in again won't change that. Ask an admin of ${host} for lst:publish, then call ` +
        "moderne_unbox again."), tools(dir)[0]);
    const shown = await untilStatus(opens(dir).find((r) => r.op.instanceId === "user").result.url, (s) => s?.phase === "failed");
    check("unbox, no lst:publish: the canvas heads the message with what went wrong, not that the build did not start",
        shown?.headline === "This account can't publish LSTs" && shown.message.includes("needs the lst:publish scope"), shown);
    await sleep(500);
    check("unbox, no lst:publish: no login, no question past which Moderne, and no build", fakeConfigures(dir).length === 0 &&
        elicitations(dir).length === 1 && fakePublishes(dir).length === 0, fakeLog(dir));
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();

    // The same token, found while the first unbox sets up the CLI. The launch ends with the same message.
    const first = prepare("unbox-no-scope-first");
    const dx2 = await fakeDx(join(first, "installed.txt"), { repos: STORED });
    const cgp = await fakeCgp(dx2.url, { signIn: "github" });
    writeFileSync(join(first, "fake-mod-state.json"), JSON.stringify({ tenant: dx2.url, token: NO_SCOPE_TOKEN }));
    const run2 = startExt(first, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        ELICIT: JSON.stringify([NEW_CONNECTION, { action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    const status = await untilStatus(await unboxPage(first), (s) => s?.phase === "failed");
    check("unbox, no lst:publish: a first unbox ends with the same message, and doesn't log in",
        status?.headline === "This account can't publish LSTs" && status.message.includes("needs the lst:publish scope") &&
        fakeConfigures(first).length === 0 && fakePublishes(first).length === 0, { status, log: fakeLog(first) });
    run2.child.kill("SIGTERM");
    await run2.exited;
    dx2.server.close();
    cgp.server.close();
};

// The CLI has a profile for the DX, signed in, beside the active profile on another tenant. The user picks a new
// connection and gives the token all the same. The DX's profile is used and made active, with no question, no new profile
// and no login. The commands the agent gets are plain.
scenarios.unboxProfileReused = async function () {
    const dir = prepare("unbox-profile-reused");
    const dx = await fakeDx(join(dir, "installed.txt"), { repos: STORED });
    const cgp = await fakeCgp(dx.url, { signIn: "github" });
    const other = { tenant: "https://app.moderne.io", token: "mat-other-tenant", lsts: [] };
    writeFileSync(join(dir, "fake-mod-state.json"), JSON.stringify({ active: "default", profiles: {
        default: other, acme: { tenant: dx.url, token: CLI_TOKEN, lsts: [`${dx.url}/lst/publish`] } } }));
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        MODERNE_PROFILE: "default", // Copilot's own environment names a profile, which the extension's calls don't use
        ELICIT: JSON.stringify([NEW_CONNECTION, { action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    const page = await unboxPage(dir);
    await untilAsked(page, "add");
    await post(page + "answer", { id: "add", values: { organization: "spring-petclinic" }, choice: "add" }, { origin: new URL(page).origin });
    await until(() => fakePublishes(dir).length === 1 && rpcOpens(dir, "moderne-code-graph").length === 1, 15_000);
    check("unbox, profile reused: the DX's profile is made active, with no new profile and no question",
        sameJson(profileChanges(dir), ["use acme"]) && modState(dir).active === "acme" && !sends(dir).some((s) =>
            s.options.prompt.includes("asks the user whether the Moderne CLI should use")), { changes: profileChanges(dir), log: fakeLog(dir) });
    check("unbox, profile reused: its sign-in works, so no edit, no login and no token, and the other profile is as it was",
        fakeConfigures(dir).length === 0 && tokensMade(dir) === 0 && sameJson(modState(dir).profiles.default, other), modState(dir));
    check("unbox, profile reused: the build runs in the DX's profile, with its token",
        fakePublishes(dir)[0]?.profile === "acme" && fakePublishes(dir)[0].auth === `Bearer ${CLI_TOKEN}`, fakePublishes(dir));
    const graph = rpcOpens(dir, "moderne-code-graph")[0].result.url;
    await post(graph + "agent?id=java", undefined, { origin: new URL(graph).origin });
    await until(() => sends(dir).some((s) => s.options.prompt.includes("mod copilot chat")), 10_000);
    const told = sends(dir).map((s) => s.options.prompt);
    check("unbox, profile reused: the agent hears the profile is now active, and its commands are plain",
        told.some((p) => p.includes("The Moderne CLI's active profile is now acme.")) &&
        told.some((p) => p.includes(": mod publish ")) && told.some((p) => p.includes(" mod copilot chat ")) &&
        !told.some((p) => p.includes("MODERNE_PROFILE")), told);
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

// The active profile has another tenant. The DX gets a new profile, named as DX's installer names it, which is set up,
// signed in and made active, with no question. The other profile stays as it was. Called again after the user made
// the other profile active, the first dialog lists both profiles. The user picks the DX's, so the tool needs no token and
// makes that profile active again.
scenarios.unboxProfileAdded = async function () {
    const dir = prepare("unbox-profile-added");
    const dx = await fakeDx(join(dir, "installed.txt"), { repos: STORED });
    const cgp = await fakeCgp(dx.url, { signIn: "github" });
    const named = new URL(dx.url).host.replace(":", "-");
    const env = { MODERNE_DX_CGP_URL: cgp.url, MODERNE_UNBOX_READ_MS: "100", FAKE_TENANT: "https://app.moderne.io",
        FAKE_TENANT_TOKEN: "mat-other-tenant", CALL_TOOL_NAME: "moderne_unbox", CALL_TOOL: JSON.stringify([{}]) };
    const run = startExt(dir, { ...env, ELICIT: JSON.stringify([NEW_CONNECTION, { action: "accept", content: { token: CGP_TOKEN } }]) });
    const page = await unboxPage(dir);
    await untilAsked(page, "add");
    await post(page + "answer", { id: "add", values: { organization: "spring-petclinic" }, choice: "add" }, { origin: new URL(page).origin });
    await until(() => fakePublishes(dir).length === 1, 15_000);
    await until(() => sends(dir).some((s) => s.options.prompt.includes(": mod publish ")), 10_000);
    check("unbox, profile added: a profile named after the DX's host is made and made active, with no question",
        sameJson(profileChanges(dir), [`create ${named}`, `use ${named}`]) && modState(dir).active === named &&
        !sends(dir).some((s) => s.options.prompt.includes("asks the user whether the Moderne CLI should use")), profileChanges(dir));
    check("unbox, profile added: it is pointed at DX, signed in and given DX's store, and the other profile is as it was",
        sameJson(fakeConfigures(dir).map(changed), ["edit", "login", "artifacts"]) &&
        configuredIn(dir).every((p) => p === named) && modState(dir).profiles.default.tenant === "https://app.moderne.io" &&
        modState(dir).profiles.default.token === "mat-other-tenant" && fakePublishes(dir)[0]?.profile === named,
        { configures: fakeConfigures(dir), configuredIn: configuredIn(dir), state: modState(dir) });
    check("unbox, profile added: the agent hears the new profile is active, and its build command is plain", sends(dir).some((s) =>
        s.options.prompt.includes(`The Moderne CLI's active profile is now ${named}.`)) && !sends(dir).some((s) =>
        s.options.prompt.includes("MODERNE_PROFILE")) && sends(dir).some((s) => s.options.prompt.includes(": mod publish ")),
        sends(dir).map((s) => s.options.prompt));
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    run.child.kill("SIGTERM");
    await run.exited;

    // The user makes the other profile active again. Then the tool is called again.
    writeFileSync(join(dir, "fake-mod-state.json"), JSON.stringify({ ...modState(dir), active: "default" }));
    rmSync(join(dir, "out.jsonl"), { force: true });
    const again = startExt(dir, { ...env, FAKE_PUBLISH_MS: "300", ELICIT: JSON.stringify([
        pickModerne(named), { action: "accept", content: { organization: "spring-petclinic" } }]) });
    await until(() => tools(dir).length === 1, 15_000);
    const listed = elicitations(dir)[0]?.params?.requestedSchema?.properties?.moderne;
    check("unbox, profile added: called again, the first dialog lists both profiles, the active one first and picked",
        sameJson(listed?.oneOf?.map((o) => o.title), ["app.moderne.io (profile default)", new URL(dx.url).host,
            "Set up a new connection with either a Code Genome Project token or Moderne URL"]) && listed.default === "default", listed);
    check("unbox, profile added: picking the DX's, no token is asked, and its profile is made active again",
        sameJson(elicitations(dir).map(askedFor), [["moderne"], ["organization"]]) && profileChanges(dir).at(-1) === `use ${named}` &&
        modState(dir).active === named && typeof tools(dir)[0].result === "string" &&
        tools(dir)[0].result.includes(`The Moderne CLI's active profile is now ${named}.`), { tool: tools(dir)[0], changes: profileChanges(dir) });
    await until(() => fakePublishes(dir).length === 2, 15_000);
    check("unbox, profile added: that build runs in the DX's profile too", fakePublishes(dir)[1]?.profile === named &&
        fakePublishes(dir)[1].auth === `Bearer ${LOGIN_TOKEN}`, fakePublishes(dir));
    again.child.kill("SIGTERM");
    await again.exited;
    dx.server.close();
    cgp.server.close();
};

// What the first question takes: a Code Genome Project token, or a Moderne's address, made https://host.
scenarios.unboxTokenOrAddress = async function () {
    prepare("unbox-token-or-address");
    const { tokenOrAddress } = await import(pathToFileURL(join(EXT_DIR, "unbox.mjs")).href);
    const cases = [
        [CGP_TOKEN, { token: CGP_TOKEN }],
        [` ${CGP_TOKEN} `, { token: CGP_TOKEN }],
        ["acme.moderne.io", { url: "https://acme.moderne.io" }],
        ["https://acme.moderne.io", { url: "https://acme.moderne.io" }],
        ["https://acme.moderne.io/", { url: "https://acme.moderne.io" }],
        ["acme.moderne.io/", { url: "https://acme.moderne.io" }],
        ["ACME.Moderne.io", { url: "https://acme.moderne.io" }],
        ["http://127.0.0.1:8080/", { url: "http://127.0.0.1:8080" }],
        ["cgp_", null], ["acme", null], ["https://acme.moderne.io/app", null], ["ftp://acme.moderne.io", null],
        ["acme moderne io", null], ["", null], ["https://acme.moderne.io/?x=1", null], ["https://me@acme.moderne.io", null],
    ];
    const wrong = cases.filter(([given, wanted]) => !sameJson(tokenOrAddress(given), wanted));
    check("unbox, token or address: a token is a token, and an address is made https://host", wrong.length === 0,
        wrong.map(([given, wanted]) => ({ given, wanted, got: tokenOrAddress(given) })));
};

// The address of a Moderne whose profile works already, given for a new connection. CGP isn't asked, and the
// CLI doesn't log in. Its installer
// names a store, so the canvas asks about the organization, and it builds. The first answer names neither, so the
// question comes again with a note.
scenarios.unboxAddressWorks = async function () {
    const dir = prepare("unbox-address-works");
    const dx = await fakeDx(join(dir, "installed.txt"), { repos: STORED });
    writeFileSync(join(dir, "fake-mod-state.json"), JSON.stringify({ tenant: dx.url, token: CLI_TOKEN, lsts: [`${dx.url}/lst/publish`] }));
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: "http://127.0.0.1:9",
        MODERNE_UNBOX_READ_MS: "100",
        ELICIT: JSON.stringify([NEW_CONNECTION, { action: "accept", content: { token: "acme" } },
            { action: "accept", content: { token: `${dx.url}/` } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    await until(() => tools(dir).length === 1, 15_000);
    const asked = elicitations(dir);
    check("unbox, address: an answer that names neither is asked again, with a note", asked.length === 3 &&
        asked[2].params.message.startsWith("That is not a Code Genome Project token or a Moderne URL.") &&
        asked[1].params.requestedSchema.properties.token.title === "Code Genome Project token or Moderne URL", asked);
    check("unbox, address: the tool says the CLI is set up for it next", typeof tools(dir)[0].result === "string" &&
        tools(dir)[0].result.startsWith(`Next the Moderne CLI on this machine is set up for Moderne at ${dx.url}.`), tools(dir)[0]);
    const page = await unboxPage(dir);
    const add = await untilAsked(page, "add");
    check("unbox, address: its store has LSTs, so the canvas asks whether to add another organization",
        add?.question?.text === `This Moderne already has LSTs for ${STORED_SAYS}.`, add);
    await post(page + "answer", { id: "add", values: { organization: "spring-petclinic" }, choice: "add" }, { origin: new URL(page).origin });
    await until(() => fakePublishes(dir).length === 1, 15_000);
    check("unbox, address: the profile's sign-in works, so no edit, no login and no new token", fakeConfigures(dir).length === 0 &&
        tokensMade(dir) === 0 && profileChanges(dir).length === 0 && refusedLogins(dir) === 0, fakeLog(dir));
    check("unbox, address: it builds with the CLI's own token", fakePublishes(dir)[0]?.auth === `Bearer ${CLI_TOKEN}` &&
        fakePublishes(dir)[0].store === `${dx.url}/lst/publish`, fakePublishes(dir));
    check("unbox, address: nothing is kept in the CLI home's dx folder", !existsSync(oldLaunches(dir)));
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
};

// The address of a DX the active profile isn't for. A new profile, named after its host, is made active and pointed at
// it, with the API its installer names. mod opens the sign-in page in the browser, and the canvas has a button for it.
// The store has no LSTs yet, so the canvas asks which organization to build.
scenarios.unboxAddressNewProfile = async function () {
    const dir = prepare("unbox-address-new-profile");
    const opened = join(dir, "opened.txt");
    const dx = await fakeDx(join(dir, "installed.txt"));
    const named = new URL(dx.url).host.replace(":", "-");
    const signInUrl = "https://login.acme.example/auth/realms/acme/protocol/openid-connect/auth?client_id=moderne-cli&state=x";
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: "http://127.0.0.1:9",
        MODERNE_UNBOX_READ_MS: "100",
        FAKE_TENANT: "https://app.moderne.io",
        FAKE_TENANT_TOKEN: "mat-other-tenant",
        FAKE_BROWSER_LOGIN: "1",
        FAKE_LOGIN_MS: "1500",
        BROWSER: fakeBrowser(dir, opened),
        ELICIT: JSON.stringify([NEW_CONNECTION, { action: "accept", content: { token: dx.url } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    const page = await unboxPage(dir);
    const signing = await untilStatus(page, (s) => s?.phase === "signing-in");
    check("unbox, address: the canvas says to sign in with the browser, with no code", signing?.headline === "Sign in with your browser" &&
        signing.code === null, signing);
    check("unbox, address: its button opens the page mod printed", (await post(page + "sign-in", undefined,
        { origin: new URL(page).origin })).status === 204 && await until(() => openedUrl(opened)) &&
        openedUrl(opened) === signInUrl, openedUrl(opened));
    check("unbox, address: the agent hears a browser window opens for the sign-in", sends(dir).some((s) =>
        s.options.prompt.includes("A browser window opens for it.")), sends(dir).map((s) => s.options.prompt));
    await untilAsked(page, "organization");
    await post(page + "answer", { id: "organization", values: { organization: "spring-petclinic" }, choice: "build" },
        { origin: new URL(page).origin });
    await until(() => fakePublishes(dir).length === 1, 15_000);
    check("unbox, address: a new profile is made and made active, then pointed at it with its API",
        sameJson(profileChanges(dir), [`create ${named}`, `use ${named}`]) && sameJson(fakeConfigures(dir)[0],
            { args: ["config", "moderne", "edit", dx.url, "--api", dx.url, "--auth-server-url", authServerOf(dx.url)] }) && configuredIn(dir).every((p) => p === named),
        { changes: profileChanges(dir), configures: fakeConfigures(dir) });
    check("unbox, address: mod logs in once in the browser, with no device code", sameJson(logins(dir), [{ args: ["login", "-y"],
        tenant: dx.url }]) && refusedLogins(dir) === 0 && tokensMade(dir) === 1, logins(dir));
    check("unbox, address: it builds in the new profile with the new token", fakePublishes(dir)[0]?.profile === named &&
        fakePublishes(dir)[0].auth === `Bearer ${LOGIN_TOKEN}`, fakePublishes(dir));
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
};

// The address of a Moderne that keeps no LSTs, as a SaaS tenant: its installer names no store, and it has no
// /cli/config, so edit names no auth server. A mod from before the browser login refuses it, so the device code follows.
// The sign-in is checked with the tenant's GraphQL API. The launch ends at ready, with no question and no build.
scenarios.unboxAddressNoStore = async function () {
    const dir = prepare("unbox-address-no-store");
    const dx = await fakeDx(join(dir, "installed.txt"), { store: false, cliConfig: false });
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: "http://127.0.0.1:9",
        MODERNE_UNBOX_READ_MS: "100",
        ELICIT: JSON.stringify([{ action: "accept", content: { token: dx.url } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    const page = await unboxPage(dir);
    const ready = await untilStatus(page, (s) => s?.phase === "ready");
    await sleep(300);
    check("unbox, no store: the canvas ends ready, with no question and no build", ready?.headline === "Moderne is ready" &&
        ready.via === "address" && fakePublishes(dir).length === 0 && !records(dir).some((r) => r.kind === "elicitation" &&
            r.params.message.includes("organization")), { ready, publishes: fakePublishes(dir) });
    check("unbox, no store: with no /cli/config, edit names no auth server", sameJson(fakeConfigures(dir)[0],
        { args: ["config", "moderne", "edit", dx.url] }), fakeConfigures(dir));
    check("unbox, no store: mod's browser login is refused, so it signs in once with the device code", refusedLogins(dir) === 1 &&
        sameJson(logins(dir), [{ args: LOGIN_ARGS, tenant: dx.url }]), fakeLog(dir));
    check("unbox, no store: the sign-in is checked with the tenant's GraphQL API, and no store is read or added",
        dx.calls.some((c) => c.url === "/graphql" && c.auth === `Bearer ${LOGIN_TOKEN}`) && !dx.calls.some((c) => c.url === REPOS_CSV) &&
        !fakeConfigures(dir).some((c) => changed(c) === "artifacts"), { dx: dx.calls, configures: fakeConfigures(dir) });
    check("unbox, no store: the agent hears it is ready, and that nothing is built", sends(dir).some((s) =>
        s.options.prompt.startsWith(`[Moderne] Moderne is ready at ${dx.url}.`) && s.options.prompt.includes("nothing is built here")),
        sends(dir).map((s) => s.options.prompt));
    check("unbox, no store: nothing is kept in the CLI home's dx folder", !existsSync(oldLaunches(dir)));
    const mcp = join(dir, "home", ".copilot", "mcp-config.json");
    const { protocol, host } = new URL(dx.url);
    check("unbox, no store: Copilot's Moderne MCP server is bound to the tenant's API, api.<host>/mcp",
        existsSync(mcp) && readJson(mcp).mcpServers["moderne-saas"]?.url === `${protocol}//api.${host}/mcp`, existsSync(mcp) && readJson(mcp));
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
};

// The CLI points at the DX but has no token. The user gives the token all the same. It signs in with the device code,
// with no edit, since it points there and already names the auth server DX names.
scenarios.unboxNoToken = async function () {
    const dir = prepare("unbox-no-token");
    const dx = await fakeDx(join(dir, "installed.txt"));
    const cgp = await fakeCgp(dx.url, { signIn: "github" });
    writeFileSync(join(dir, "fake-mod-state.json"), JSON.stringify({ tenant: dx.url, auth: authServerOf(dx.url), api: dx.url }));
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        MODERNE_UNBOX_READ_MS: "100",
        ELICIT: JSON.stringify([NEW_CONNECTION, { action: "accept", content: { token: CGP_TOKEN } }]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{ organization: "spring-petclinic" }]),
    });
    const page = await unboxPage(dir);
    await untilAsked(page, "organization");
    await post(page + "answer", { id: "organization", values: { organization: "spring-petclinic" }, choice: "build" },
        { origin: new URL(page).origin });
    await until(() => fakePublishes(dir).length === 1, 15_000);
    check("unbox, no token: one device-code login, no edit, then DX's store is added", sameJson(fakeConfigures(dir), [
        { args: LOGIN_ARGS, tenant: dx.url },
        { args: ["config", "lsts", "artifacts", "maven", "add", `${dx.url}/lst/publish`] },
    ]) && tokensMade(dir) === 1 && fakePublishes(dir)[0]?.auth === `Bearer ${LOGIN_TOKEN}`, fakeConfigures(dir));
    await until(() => sends(dir).some((s) => s.options.prompt.includes("finished")), 10_000);
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    cgp.server.close();
};

// Copilot's hosted Moderne MCP server is bound to the tenant the CLI works with. Called again for a Moderne this machine
// unboxed, with the CLI signed in, and the user declines to add an organization. First Copilot's configuration has an
// entry for another tenant, with the header the CLI no longer sends, beside servers that aren't Moderne's: the entry is
// rewritten in place, and the live session restarts it. Then, with that entry matching, nothing is written. Last, with
// no configuration and a session that can't restart servers, an entry named moderne-saas is added, and the agent hears
// that a new session uses it.
scenarios.unboxBindsMcp = async function () {
    const dx = await fakeDx(null, { repos: STORED });
    const env = { MODERNE_DX_CGP_URL: "http://127.0.0.1:9", FAKE_TENANT: dx.url, FAKE_TENANT_TOKEN: CLI_TOKEN,
        ELICIT: JSON.stringify([pickModerne("default"), { action: "decline" }]), CALL_TOOL_NAME: "moderne_unbox", CALL_TOOL: JSON.stringify([{}]) };
    const mcpUrl = `${dx.url}/mcp`;
    const others = {
        moderne: { type: "local", command: "mod", args: ["mcp"], tools: ["*"] },
        github: { type: "http", url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer gh-other-token" } },
    };
    const run = async (dir, extra = {}) => {
        rmSync(join(dir, "out.jsonl"), { force: true });
        const ext = startExt(dir, { ...env, ...extra });
        await until(() => tools(dir).length === 1, 15_000);
        ext.child.kill("SIGTERM");
        await ext.exited;
        return ext;
    };
    // What the agent read: the tool's result and the extension's messages.
    const read = (dir) => [...tools(dir).map((t) => JSON.stringify(t.result)), ...sends(dir).map((s) => s.options.prompt)].join("\n");

    const dir = prepare("unbox-binds-mcp");
    unboxedBefore(dir, dx);
    const config = join(dir, "home", ".copilot", "mcp-config.json");
    mkdirSync(dirname(config), { recursive: true });
    writeFileSync(config, JSON.stringify({ mcpServers: { modernesaasv2: { tools: ["*"], type: "http", url: "https://api.dev.moderne.io/mcp",
        headers: { Authorization: "Bearer mat-dev-stale", "X-Moderne-Platform-Version": "v2" } }, ...others }, theme: "dark" }, null, 2), { mode: 0o600 });
    const first = await run(dir);
    const bound = readJson(config);
    check("binds mcp: the entry for another tenant is rewritten in place, with this tenant's MCP and the CLI's token",
        sameJson(bound.mcpServers.modernesaasv2, { tools: ["*"], type: "http", url: mcpUrl, headers: { Authorization: `Bearer ${CLI_TOKEN}` } }) &&
        !bound.mcpServers["moderne-saas"], bound);
    check("binds mcp: the other servers and settings are untouched", sameJson(bound.mcpServers.moderne, others.moderne) &&
        sameJson(bound.mcpServers.github, others.github) && bound.theme === "dark" && (WINDOWS || (statSync(config).mode & 0o777) === 0o600), bound);
    check("binds mcp: the live session restarts the rewritten server", sameJson(records(dir).filter((r) => r.kind.startsWith("mcp."))
        .map((r) => [r.kind, r.serverName, r.url]), [["mcp.restartServer", "modernesaasv2", mcpUrl]]), records(dir).map((r) => r.kind));
    check("binds mcp: the agent reads no token, and needs no new session", !read(dir).includes(CLI_TOKEN) && !leaks(dir, first) &&
        !read(dir).includes("new Copilot session"), read(dir));

    const before = statSync(config);
    await run(dir);
    const after = statSync(config);
    check("binds mcp: an entry that matches already is left as it is", after.mtimeMs === before.mtimeMs && after.ino === before.ino &&
        !records(dir).some((r) => r.kind.startsWith("mcp.")), { before: before.mtimeMs, after: after.mtimeMs });

    const fresh = prepare("unbox-binds-mcp-new");
    unboxedBefore(fresh, dx);
    const added = await run(fresh, { STUB_MCP_FAIL: "1" });
    const created = join(fresh, "home", ".copilot", "mcp-config.json");
    check("binds mcp: with no Moderne entry, one named moderne-saas is added, only its owner can read",
        existsSync(created) && sameJson(readJson(created).mcpServers, { "moderne-saas": { type: "http", url: mcpUrl,
            headers: { Authorization: `Bearer ${CLI_TOKEN}` }, tools: ["*"] } }) && (WINDOWS || (statSync(created).mode & 0o777) === 0o600),
        existsSync(created) && readJson(created));
    check("binds mcp: a session that can't start it tells the agent a new session uses it, with no token",
        read(fresh).includes(`Start a new Copilot session to use the Moderne MCP server at ${new URL(dx.url).host}.`) &&
        !read(fresh).includes(CLI_TOKEN) && !leaks(fresh, added), read(fresh));
    dx.server.close();
};

// The CLI has profiles for two Modernes: the active one, a DX that keeps LSTs, and one that keeps none, as a SaaS
// tenant such as app.moderne.io. The user picks the second. Its profile is signed in, so there is no token, no CGP and
// no login. Its profile becomes the active one and Copilot's Moderne MCP server points at it. Nothing is built.
scenarios.unboxPicksProfile = async function () {
    const dir = prepare("unbox-picks-profile");
    const dx = await fakeDx(join(dir, "installed.txt"), { repos: STORED });
    const saas = await fakeDx(join(dir, "installed-saas.txt"), { store: false, cliConfig: false });
    const cgp = await fakeCgp(dx.url);
    writeFileSync(join(dir, "fake-mod-state.json"), JSON.stringify({ active: "default", profiles: {
        default: { tenant: dx.url, token: CLI_TOKEN, lsts: [`${dx.url}/lst/publish`] },
        saas: { tenant: saas.url, api: saas.url, token: CLI_TOKEN, lsts: [] } } }));
    const run = startExt(dir, {
        MODERNE_DX_CGP_URL: cgp.url,
        ELICIT: JSON.stringify([pickModerne("saas")]),
        CALL_TOOL_NAME: "moderne_unbox",
        CALL_TOOL: JSON.stringify([{}]),
    });
    await until(() => tools(dir).length === 1, 15_000);
    const [asked] = elicitations(dir);
    const listed = asked?.params?.requestedSchema?.properties?.moderne;
    check("unbox, picks a profile: the dialog lists each profile's Moderne, the active one first and picked, then another",
        sameJson(listed?.oneOf?.map((o) => o.const), ["default", "saas", "other"]) && listed.default === "default" &&
        asked.params.message === "Unbox Moderne\n\nUse a Moderne the Moderne CLI has a profile for, or set up a new connection.", asked);
    const result = tools(dir)[0].result;
    check("unbox, picks a profile: the tool says it keeps no LSTs, that its profile is active now, and that the agent's commands and MCP use it",
        typeof result === "string" && result === `Moderne at ${saas.url} keeps no LSTs from this machine, so nothing is built here. ` +
            "The Moderne CLI's active profile is now saas. The agent's mod commands and Copilot's Moderne MCP server use it.", result);
    check("unbox, picks a profile: its profile is made active, with no edit, no login, no CGP and no build",
        sameJson(profileChanges(dir), ["use saas"]) && modState(dir).active === "saas" && fakeConfigures(dir).length === 0 &&
        tokensMade(dir) === 0 && cgp.calls.length === 0 && fakePublishes(dir).length === 0 && elicitations(dir).length === 1,
        { changes: profileChanges(dir), log: fakeLog(dir), cgp: cgp.calls });
    check("unbox, picks a profile: its sign-in is checked with its GraphQL API, and no store is read",
        saas.calls.some((c) => c.url === "/graphql" && c.auth === `Bearer ${CLI_TOKEN}`) && !saas.calls.some((c) => c.url === REPOS_CSV) &&
        !dx.calls.some((c) => c.url === REPOS_CSV), { saas: saas.calls, dx: dx.calls });
    const mcp = join(dir, "home", ".copilot", "mcp-config.json");
    check("unbox, picks a profile: Copilot's Moderne MCP server points at the API the profile names",
        existsSync(mcp) && readJson(mcp).mcpServers["moderne-saas"]?.url === `${saas.url}/mcp`, existsSync(mcp) && readJson(mcp));
    check("unbox, picks a profile: nothing is kept in the CLI home's dx folder", !existsSync(oldLaunches(dir)));
    run.child.kill("SIGTERM");
    await run.exited;
    dx.server.close();
    saas.server.close();
    cgp.server.close();
};

// A build of github that another process started is still running in the Moderne's working set, as mod's record of it
// says: it hasn't ended and wrote lately. Picking that Moderne is turned away. A record that hasn't ended but wrote
// nothing for longer than a build can be quiet is a build that stopped, so the question comes.
scenarios.unboxBuildElsewhere = async function () {
    const dir = prepare("unbox-build-elsewhere");
    const dx = await fakeDx(join(dir, "installed.txt"), { repos: STORED });
    const workingSet = workingSetFor(dir, dx.url);
    builtIn(workingSet, "github", { ended: false });
    const env = { MODERNE_DX_CGP_URL: "http://127.0.0.1:9", FAKE_TENANT: dx.url, FAKE_TENANT_TOKEN: CLI_TOKEN,
        CALL_TOOL_NAME: "moderne_unbox", CALL_TOOL: JSON.stringify([{}]) };
    const run = startExt(dir, { ...env, ELICIT: JSON.stringify([pickModerne("default")]) });
    await until(() => tools(dir).length === 1, 15_000);
    check("unbox, a build runs elsewhere: picking its Moderne is turned away, naming the organization mod is building",
        tools(dir)[0].result === `A build of github for Moderne at ${dx.url} is still running on this machine. Wait until it ` +
            "finishes. Then call moderne_unbox again." && elicitations(dir).length === 1 && fakePublishes(dir).length === 0, tools(dir)[0]);
    run.child.kill("SIGTERM");
    await run.exited;

    const run2Dir = join(workingSet, ".moderne", "build", "20261130100500-AbCdE");
    const long = (Date.now() - 31 * 60_000) / 1000;
    for (const file of readdirSync(run2Dir)) {
        utimesSync(join(run2Dir, file), long, long);
    }
    rmSync(join(dir, "out.jsonl"), { force: true });
    const again = startExt(dir, { ...env, ELICIT: JSON.stringify([pickModerne("default"), { action: "decline" }]) });
    await until(() => tools(dir).length === 1, 15_000);
    check("unbox, a build runs elsewhere: once it has been quiet too long, it no longer counts, and the question comes",
        sameJson(elicitations(dir).map(askedFor), [["moderne"], ["organization"]]), elicitations(dir));
    again.child.kill("SIGTERM");
    await again.exited;
    dx.server.close();
};

// What earlier versions kept in the CLI home's dx folder, a file for each Moderne with its logs beside it, is removed
// when the extension starts. A folder with something else in it keeps that.
scenarios.unboxForgetsOldFiles = async function () {
    const dir = prepare("unbox-forgets-old-files");
    mkdirSync(oldLaunches(dir), { recursive: true });
    for (const name of ["acme.json", "acme-install.log", "acme-publish.log", "gh-moderne-io.json"]) {
        writeFileSync(join(oldLaunches(dir), name), "{}");
    }
    const run = startExt(dir, {});
    await until(() => !existsSync(oldLaunches(dir)), 10_000);
    check("unbox, old files: the dx folder and what earlier versions kept in it are gone", !existsSync(oldLaunches(dir)));
    run.child.kill("SIGTERM");
    await run.exited;

    const kept = prepare("unbox-forgets-old-files-kept");
    mkdirSync(oldLaunches(kept), { recursive: true });
    writeFileSync(join(oldLaunches(kept), "acme.json"), "{}");
    writeFileSync(join(oldLaunches(kept), "notes.txt"), "mine");
    const run2 = startExt(kept, {});
    await until(() => !existsSync(join(oldLaunches(kept), "acme.json")), 10_000);
    check("unbox, old files: something else in the folder stays, with the folder",
        sameJson(readdirSync(oldLaunches(kept)), ["notes.txt"]), existsSync(oldLaunches(kept)) && readdirSync(oldLaunches(kept)));
    run2.child.kill("SIGTERM");
    await run2.exited;
};

// The code graph canvas of a Moderne the CLI has a profile for, opened by the profile's name, whose build of
// spring-petclinic ended. It offers to open that Moderne and to start sessions on the organization mod built.
scenarios.codeGraphNext = async function () {
    const dir = prepare("code-graph-next");
    const workingSet = workingSetFor(dir, "https://acme.moderne.io");
    builtIn(workingSet, "spring-petclinic", { ended: true });
    writeFileSync(join(dir, "fake-mod-state.json"), JSON.stringify({ active: "acme.moderne.io", profiles: {
        "acme.moderne.io": { tenant: "https://acme.moderne.io", token: CLI_TOKEN, lsts: [] } } }));
    const opened = join(dir, "opened.txt");
    const browser = join(dir, WINDOWS ? "browser.cmd" : "browser");
    writeFileSync(browser, WINDOWS ? `@echo %1> "${opened}"\r\n` : `#!/bin/sh\nprintf '%s' "$1" > '${opened}'\n`, { mode: 0o755 });
    const terminal = fakeTerminal(dir);
    const run = startExt(dir, {
        BROWSER: browser,
        MODERNE_TERMINAL: terminal.file,
        CANVAS_OPS: JSON.stringify([
            { canvas: "moderne-code-graph", open: { instanceId: "a", input: { workingSet, moderne: "acme.moderne.io" } } },
            { wait: 60000 },
        ]),
    });
    await until(() => opens(dir).length === 1);
    const url = opens(dir)[0].result.url;
    const origin = new URL(url).origin;
    const moderne = JSON.parse((await get(url + "moderne")).body);
    check("code graph next: the page learns the Moderne, that its build ended, and the agents it offers",
        moderne?.url === "https://acme.moderne.io" && moderne.buildEnded === true &&
        sameJson(moderne.agents.map((a) => a.id), ["vulnerabilities", "spring-boot", "java"]), moderne);
    check("code graph next: a Moderne this process didn't set up has no admin password to copy", moderne?.admin === null &&
        (await get(url)).body.includes(">Copy the admin password</button>"), moderne);
    check("code graph next: a pick from another origin is refused", (await post(url + "agent?id=java", undefined, { origin: "http://evil.example" })).status === 404);
    check("code graph next: a pick from the page is taken", (await post(url + "agent?id=java", undefined, { origin })).status === 204);
    await until(() => sends(dir).length === 1, WAIT);
    const chat = chats(dir)[0];
    check("code graph next: the pick starts mod copilot chat in a folder of its own beside the working set, in the Moderne's profile, with the goal for the organization mod built, in a terminal of its own",
        chat?.cwd === join(`${workingSet}-agents`, chat.parent) && chat.args[2] === chat.cwd && chat.profile === "acme.moderne.io" &&
        chat.prompt === "Upgrade every spring-petclinic repository to Java 25, with a pull request for each repository." &&
        existsSync(terminal.log), { chat, log: fakeLog(dir) });
    const prompt = sends(dir)[0]?.options.prompt ?? "";
    check("code graph next: the model hears that the agent started and where, and never the password",
        prompt.startsWith("[Moderne] From the code graph canvas, the user asked for an agent: \"Upgrade every spring-petclinic " +
            "repository to Java 25, with a pull request for each repository.\"\nThe agent started in a new terminal from ") && prompt.includes(`changeset ${chat?.parent}`) &&
        !prompt.includes("pw-acme-123"), prompt);
    check("code graph next: Open Moderne opens the Moderne's own address", (await post(url + "open", undefined, { origin })).status === 204);
    await until(() => openedUrl(opened));
    check("code graph next: the browser gets the address", openedUrl(opened) === "https://acme.moderne.io", openedUrl(opened));
    run.child.kill("SIGTERM");
    await run.exited;
};

// --- starting a session -------------------------------------------------------------------------

// A terminal launcher that writes the arguments it gets to `log`, then runs the script it was given, as a terminal would.
function fakeTerminal(dir) {
    const log = join(dir, "terminal-args.txt");
    const file = join(dir, WINDOWS ? "terminal.cmd" : "terminal");
    writeFileSync(file, WINDOWS ? `@echo %*> "${log}"\r\n@call %1\r\n` : `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n/bin/sh "$1"\n`,
        { mode: 0o755 });
    return { file, log };
}

// Each mod copilot chat the stand-in mod ran, with the folder it ran in, its changeset, its profile and its prompt.
const chats = (dir) => [...fakeLog(dir).matchAll(/copilot chat (\[.*?\]) cwd=("[^\n]*?") parent=(\S+) profile=(\S+) inbox=(\S+) prompt=(".*")$/gm)]
    .map((m) => ({ args: JSON.parse(m[1]), cwd: JSON.parse(m[2]), parent: m[3], profile: m[4], inbox: m[5], prompt: JSON.parse(m[6]).trim() }));
const CHANGESET_ID = /^\d{14}-[0-9A-Za-z]{5}$/;

// The Copilot app's database, with a folder of its own listed under Sessions.
async function copilotApp(home, folders) {
    mkdirSync(home, { recursive: true });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(home, "data.db"));
    db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, main_repo_path TEXT NOT NULL UNIQUE)");
    folders.forEach((folder, i) => db.prepare("INSERT INTO projects VALUES (?, ?, ?)").run(`p${i}`, `project ${i}`, folder));
    db.close();
    writeFileSync(join(home, "config.json"), `// managed automatically\n${JSON.stringify({ trustedFolders: [join(home, "elsewhere")] })}\n`);
}

// moderne_start_agent: the goal and interval reach mod copilot chat in a terminal of its own, on the working set and in the
// profile of the Moderne the CLI's active profile uses, where moderne_unbox built. The answer says where, how to watch it,
// and which changeset it fills.
scenarios.startAgent = async function () {
    const dir = prepare("start-agent");
    const workingSet = workingSetFor(dir, "https://acme.moderne.io");
    const other = join(dir, "home", "moderne", "other");
    mkdirSync(workingSet, { recursive: true });
    mkdirSync(other, { recursive: true });
    // Another profile's Moderne has a working set too, changed since, but the active profile's comes first.
    mkdirSync(workingSetFor(dir, "https://beta.moderne.io"), { recursive: true });
    writeFileSync(join(dir, "fake-mod-state.json"), JSON.stringify({ active: "acme.moderne.io", profiles: {
        beta: { tenant: "https://beta.moderne.io", token: null, lsts: [] },
        "acme.moderne.io": { tenant: "https://acme.moderne.io", token: CLI_TOKEN, lsts: [] } } }));
    const copilotHome = join(dir, "copilot-home");
    await copilotApp(copilotHome, [other]);
    const inbox = join(dir, "inbox");
    mkdirSync(inbox);
    const terminal = fakeTerminal(dir);
    const goal = "Watch the spring-petclinic repositories for vulnerabilities and fix what you find.";
    const run = startExt(dir, {
        MODERNE_TERMINAL: terminal.file,
        COPILOT_HOME: copilotHome,
        MOD_AGENT_INBOX: inbox,
        CALL_TOOL_NAME: "moderne_start_agent",
        CALL_TOOL: JSON.stringify([
            { goal, every: "every 6 hours" },
            { goal, every: "now and then" },
            { goal: "Upgrade every repository to Java 25.", workingSet: other },
            { goal: "Something", moderne: "nobody" },
            { goal: "Something", workingSet: "relative/folder" },
        ]),
    });
    await until(() => tools(dir).length === 5, WAIT);
    const [first, badInterval, second, noModerne, relative] = tools(dir);
    const [chat, chat2] = chats(dir);
    // Each agent works in a folder of its own, named by its changeset, beside the working set.
    const own = join(`${workingSet}-agents`, chat?.parent ?? "");
    check("start agent: mod copilot chat runs in a folder of its own, named by its changeset, beside the working set, with the prompt from a file",
        existsSync(own) && chat?.cwd === own && sameJson(chat.args.slice(0, 4), ["copilot", "chat", own, "--prompt"]) &&
        chat.args[4].startsWith("@") && chat.args.length === 5, { chat, log: fakeLog(dir) });
    check("start agent: in the active profile, whose Moderne's working set it is, filing under a changeset of its own",
        chat?.profile === "acme.moderne.io" && CHANGESET_ID.test(chat.parent), chat);
    check("start agent: the chat's environment from this Copilot stays behind", chat?.inbox === "none", chat);
    check("start agent: the goal and the interval reach the agent, which schedules itself and does its first pass now",
        chat?.prompt === `${goal}\n\nRepeat this every 6h. First call manage_schedule with action "create", interval "6h" ` +
            `and this prompt:\n\n${goal}\n\nThen do the first pass now. Each pass picks up where the last one stopped.`, chat?.prompt);
    check("start agent: it first reads which agents work in Moderne, in the profile it starts in",
        /graphql begin agents \{\} profile=acme\.moderne\.io/.test(fakeLog(dir)), fakeLog(dir));
    const terminalArgs = existsSync(terminal.log) ? readFileSync(terminal.log, "utf8").trim() : "";
    check("start agent: the terminal launcher gets the agent's script", /start\.(sh|cmd)"?$/.test(terminalArgs), terminalArgs);
    const answer = first?.result ?? "";
    console.log(`      (answer: ${JSON.stringify(answer)})`);
    check("start agent: the answer says where it started, in which folder and profile, and when it runs",
        answer.startsWith(`The agent started in a new terminal from ${terminal.file} on this machine. It runs mod copilot chat ` +
            `in ${own}, a folder of its own beside the working set ${workingSet}, with the Moderne CLI profile acme.moderne.io.\n` +
            "Its first pass runs now. It then works on it again every 6h."), answer);
    check("start agent: the answer says Copilot asks to trust the folder first",
        answer.includes(`Copilot first asks in that window whether to trust ${own}.`), answer);
    check("start agent: the answer names the changeset its passes fill, and the canvas the extension opened on it",
        answer.includes(`files its work under changeset ${chat?.parent} in Moderne. Its passes show in the moderne-changeset canvas`) &&
        answer.includes("That canvas is open now."), answer);
    const opened = rpcOpens(dir, "moderne-changeset");
    check("start agent: the changeset canvas opens on the agent's changeset", opened.length >= 1 &&
        opened[0].input?.changeset === chat?.parent, opened);
    const shown = JSON.parse((await get(opened[0].result.url + "changeset")).body);
    check("start agent: the canvas learns the agent's objective and when it started, since Moderne has no changeset for it yet",
        shown.started?.objective === goal && Math.abs(Date.now() - Date.parse(shown.started.at)) < 120_000, shown);
    check("start agent: the answer gives the two steps to watch it in the Copilot app",
        answer.includes("- In Settings → Sessions, set Show Copilot CLI Session to a range, such as Last 7 days, rather than Off.") &&
        answer.includes(`- Choose File → Add Local Folder or Repository and pick ${own} itself.`), answer);
    check("start agent: the answer hands this conversation the agent to follow, and steers away from Copilot's own child sessions",
        answer.endsWith("From here on, this conversation follows the agent. Answer what it has done from its changeset, and don't " +
            "do its work here. Don't start a Copilot child session or a scheduled task for this objective as well."), answer);
    check("start agent: the answer never calls the agent a session", !/\bsession\b/i.test(answer.replace(/Copilot child session|Copilot CLI Session|under Sessions/g, "")), answer);
    check("start agent: an interval it can't read is a failure, and starts nothing",
        failedWith(badInterval, "Couldn't start the agent", "\"now and then\" is not an interval, such as 6h, 30m or 1d.") &&
        chats(dir).length === 2, badInterval);
    const answer2 = second?.result ?? "";
    const own2 = join(`${other}-agents`, chat2?.parent ?? "");
    check("start agent: an agent that runs once gets the goal alone, in a folder of its own beside the working set the model named",
        chat2?.cwd === own2 && chat2.prompt === "Upgrade every repository to Java 25." && chat2.profile === "none" &&
        chat2.parent !== chat?.parent && answer2.includes("It works on its objective now."), { chat2, answer2 });
    check("start agent: the setting is told once, and the next agent's own folder gets its step to add it",
        !answer2.includes("Show Copilot CLI Session") &&
        answer2.includes(`- Choose File → Add Local Folder or Repository and pick ${own2} itself.`), answer2);
    check("start agent: a Moderne the CLI has no profile for is a failure",
        failedWith(noModerne, "Couldn't start the agent", "The Moderne CLI has no profile for a Moderne named \"nobody\"."), noModerne);
    check("start agent: a relative working set is a failure",
        failedWith(relative, "Couldn't start the agent",
            "\"relative/folder\" is not an absolute path. Give the working set's folder, such as /home/me/repos."), relative);
    run.child.kill("SIGTERM");
    await run.exited;
};

// An agent in Moderne, as the running agents query answers it, with whether Moderne says it works.
const workingAgent = (changeset, organization, agents) => ({ organization: { name: organization }, node: { id: changeset, review: { agents } } });
const agentOf = (working, tool, prompt, state, host) => ({ working, tool, prompt, startedAt: "2026-12-05T14:00:00Z",
    user: { email: "someone@acme.example" }, heartbeat: state || host ? { state, host } : null });

// moderne_start_agent starts none while an agent works in Moderne that the model hasn't judged to be on another objective.
// Moderne says which agents work: a chat left open and idle, an agent that ended, and a conversation that follows a
// changeset don't.
scenarios.startAgentUnderway = async function () {
    const dir = prepare("start-agent-underway");
    const workingSet = workingSetFor(dir, "https://acme.moderne.io");
    mkdirSync(workingSet, { recursive: true });
    writeFileSync(join(dir, "fake-mod-state.json"), JSON.stringify({ active: "acme.moderne.io", profiles: {
        "acme.moderne.io": { tenant: "https://acme.moderne.io", token: CLI_TOKEN, lsts: [] } } }));
    const fixtures = join(dir, "fixtures");
    mkdirSync(fixtures);
    const upgrade = "20261205140000-AbCd1";
    const repeating = "20261204090000-AbCd2";
    const justIdle = "20261204100000-AbCd5";
    const vulnerabilities = "Fix the vulnerable dependencies in Spring without crossing a major version. ".repeat(6).trim();
    writeFileSync(join(fixtures, "agents.json"), JSON.stringify({ data: { organization: { changesets: { edges: [
        workingAgent(upgrade, "Spring", [agentOf(true, "copilot chat", "Upgrade every Spring repository\nto Java 25.", "WORKING", "devpod-7")]),
        workingAgent(upgrade, "Spring", [agentOf(true, "copilot chat", "Upgrade every Spring repository to Java 25.", "WORKING", "devpod-7")]),
        workingAgent(repeating, "ε", [agentOf(true, "copilot chat", `${vulnerabilities}\n\nRepeat this every 6h. First call manage_schedule.`,
            "IDLE", "laptop")]),
        workingAgent(justIdle, "Spring", [agentOf(true, "claude chat", "Find the repositories still on JUnit 4.", "IDLE")]),
        workingAgent("20261203120000-AbCd3", "Spring", [agentOf(false, "copilot attach", null, null, "laptop")]),
        workingAgent("20261202120000-AbCd4", "Spring", [agentOf(false, "codex chat", "Find JUnit 4")]),
        workingAgent("20261201120000-AbCd6", "Spring", [agentOf(false, "claude chat", "Migrate to Spring Boot 4.", "IDLE", "devpod-9")]),
    ] } } } }));
    const terminal = fakeTerminal(dir);
    const goal = "Upgrade every Spring repository to Java 25.";
    const run = startExt(dir, {
        MODERNE_TERMINAL: terminal.file,
        FAKE_GRAPHQL_DIR: fixtures,
        CALL_TOOL_NAME: "moderne_start_agent",
        CALL_TOOL: JSON.stringify([{ goal }, { goal, besides: [upgrade] }, { goal, besides: [upgrade, repeating, justIdle] }]),
    });
    await until(() => tools(dir).length === 3, WAIT);
    const [refused, stillRefused, started] = tools(dir).map((t) => t.result);
    console.log(`      (answer: ${JSON.stringify(refused)})`);
    check("underway: an agent working in Moderne starts nothing, and the answer lists each working changeset once, with its objective",
        typeof refused === "string" && refused.startsWith("Started nothing yet. These agents already work in Moderne, most recently active first:\n" +
            `- Changeset ${upgrade} on Spring, started by someone@acme.example on 2026-12-05, working on devpod-7: "Upgrade every Spring repository to Java 25."\n` +
            `- Changeset ${repeating}, started by someone@acme.example on 2026-12-05, between turns on laptop: "${vulnerabilities.slice(0, 300)}…"\n` +
            `- Changeset ${justIdle} on Spring, started by someone@acme.example on 2026-12-05, between turns: "Find the repositories still on JUnit 4."\n` +
            "If one of them"), refused);
    check("underway: the answer offers to follow the one on this objective, and says how to start one when none is",
        refused?.includes("If one of them works toward this objective, don't start another.") &&
        refused?.endsWith(`call moderne_start_agent again with besides ${JSON.stringify([upgrade, repeating, justIdle])}.`), refused);
    check("underway: an agent Moderne says doesn't work is not listed, such as a chat idle for days or a conversation following a changeset",
        !["AbCd3", "AbCd4", "AbCd6"].some((id) => refused?.includes(id)), refused);
    check("underway: an agent the model didn't name in besides still stops it",
        stillRefused?.includes(`- Changeset ${repeating}`) && !stillRefused?.includes(`- Changeset ${upgrade}`), stillRefused);
    const [chat] = chats(dir);
    check("underway: once the model names every working agent in besides, the agent starts, and only then",
        chats(dir).length === 1 && chat?.prompt === goal && started?.startsWith("The agent started in "), { chats: chats(dir), started });
    run.child.kill("SIGTERM");
    await run.exited;
};

// A Moderne that keeps no LSTs from this machine, such as app.moderne.io, has no working set until an agent needs one. A read
// that fails doesn't stop the agent, and the answer says the check couldn't be made.
scenarios.startAgentWithoutBuild = async function () {
    const dir = prepare("start-agent-without-build");
    writeFileSync(join(dir, "fake-mod-state.json"), JSON.stringify({ active: "app.moderne.io", profiles: {
        "app.moderne.io": { tenant: "https://app.moderne.io", token: CLI_TOKEN, lsts: [] } } }));
    const workingSet = workingSetFor(dir, "https://app.moderne.io");
    const run = startExt(dir, {
        FAKE_GRAPHQL_FAIL: "1",
        CALL_TOOL_NAME: "moderne_start_agent",
        CALL_TOOL: JSON.stringify([{ goal: "Upgrade all of the Financial Services repositories to Java 25." }]),
    });
    await until(() => tools(dir).length === 1, WAIT);
    const answer = tools(dir)[0]?.result ?? "";
    const [chat] = chats(dir);
    check("without a build: the active profile's working set is made, and the agent starts in a folder of its own beside it",
        existsSync(workingSet) && chat?.cwd === join(`${workingSet}-agents`, chat.parent) && chat.profile === "app.moderne.io", { chat, answer });
    check("without a build: a failed read starts the agent anyway, and the answer says the check couldn't be made",
        answer.includes("Moderne couldn't be read to check whether another agent already works toward this objective: "), answer);
    run.child.kill("SIGTERM");
    await run.exited;
};


// A skill's front matter is YAML. Copilot skips a skill whose description doesn't parse, such as one with ": " inside an
// unquoted value, and says so only in its log.
scenarios.skillFrontMatter = async function () {
    const skills = join(HERE, "..", "skills");
    for (const name of readdirSync(skills)) {
        // A Windows checkout ends lines with \r\n.
        const text = readFileSync(join(skills, name, "SKILL.md"), "utf8").replace(/\r\n/g, "\n");
        const front = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
        const fields = front.split("\n").map((line) => line.match(/^(\w+): (.*)$/));
        check(`skill ${name}: its front matter has a name and a description, each on one line, with no ": " in a value`,
            fields.length > 0 && fields.every((f) => f && !f[2].includes(": ")) &&
            fields.some((f) => f[1] === "name" && f[2] === name) && fields.some((f) => f[1] === "description"), front);
    }
};

// Inside a `mod <agent> chat`, its agent gets neither setup nor a way to start agents, and the chat's messages still arrive.
scenarios.insideChat = async function () {
    const dir = prepare("inside-chat");
    const inbox = join(dir, "inbox");
    mkdirSync(inbox);
    const run = startExt(dir, { MOD_AGENT_TOOL: "copilot chat", MOD_AGENT_INBOX: inbox });
    await until(() => records(dir).some((r) => r.kind === "join"));
    const join_ = records(dir).find((r) => r.kind === "join");
    check("inside a chat: moderne_attach and a moderne_start_agent are offered, and no setup",
        sameJson(join_?.tools.map((t) => t.name), ["moderne_attach", "moderne_start_agent"]), join_?.tools);
    check("inside a chat: only the changeset canvas is offered", sameJson(join_?.canvases.map((c) => c.id), ["moderne-changeset"]),
        join_?.canvases);
    put(inbox, "m1", { id: "m1", prompt: "Message from goal: keep going" });
    await until(() => sends(dir).length === 1, WAIT);
    check("inside a chat: the chat's messages still arrive", sends(dir)[0]?.options.prompt === "Message from goal: keep going", sends(dir));
    run.child.kill("SIGTERM");
    await run.exited;

    // The model reaches for moderne_start_agent when an objective comes in. Inside an agent it starts nothing, and says the
    // objective is this agent's own.
    const dir2 = prepare("inside-chat-start");
    const run2 = startExt(dir2, {
        MOD_AGENT_TOOL: "copilot chat", MOD_AGENT_INBOX: inbox, MOD_PARENT_CHANGESET: "20261208191132-ydA8K",
        CALL_TOOL_NAME: "moderne_start_agent",
        CALL_TOOL: JSON.stringify([{ goal: "Upgrade all of the Financial Services repositories to Java 25." }]),
    });
    await until(() => tools(dir2).length === 1, WAIT);
    const answer = tools(dir2)[0]?.result ?? "";
    check("inside a chat: moderne_start_agent starts no agent", chats(dir2).length === 0, chats(dir2));
    check("inside a chat: its answer says this conversation is the agent, and to do the work here in its changeset",
        answer.startsWith("Nothing started. This conversation is already a Moderne agent") &&
        answer.includes("do the work here yourself, as AGENTS.md in the working set says, and file it under changeset " +
            "20261208191132-ydA8K.") && answer.includes("Don't tell them to start an agent somewhere else"), answer);
    run2.child.kill("SIGTERM");
    await run2.exited;
};

// Inside an agent, mod copilot chat adds a Moderne MCP server of its own, which files the agent's runs under its
// changeset. The one setup put in Copilot's mcp-config.json is switched off for the agent, so the model uses mod's.
scenarios.agentKeepsModsServer = async function () {
    const saas = "https://api.app.moderne.io/mcp";
    const configured = {
        "moderne-saas": { type: "http", url: saas, headers: { Authorization: "Bearer t" }, tools: ["*"] },
        moderne: { type: "local", command: "mod", args: ["mcp"], tools: ["*"] },
        github: { type: "http", url: "https://api.githubcopilot.com/mcp/" },
    };
    const listed = [
        { name: "moderne-saas", status: "connected", source: "user", url: saas },
        { name: "modernesaasv2", status: "connected", url: `${saas}/` },
        { name: "moderne", status: "connected", source: "user" },
        { name: "github", status: "connected", source: "user", url: "https://api.githubcopilot.com/mcp/" },
    ];
    const run = async (name, env, servers = listed) => {
        const dir = prepare(name);
        mkdirSync(join(dir, "home", ".copilot"), { recursive: true });
        writeFileSync(join(dir, "home", ".copilot", "mcp-config.json"), JSON.stringify({ mcpServers: configured }));
        const ext = startExt(dir, { STUB_MCP_SERVERS: JSON.stringify(servers), ...env });
        await until(() => records(dir).some((r) => r.kind === "join"));
        await new Promise((r) => setTimeout(r, 300));
        ext.child.kill("SIGTERM");
        await ext.exited;
        return records(dir).filter((r) => r.kind === "mcp.disable").map((r) => r.serverName);
    };
    const agent = { MOD_AGENT_TOOL: "copilot chat", MOD_PARENT_CHANGESET: "20261208200314-mt20R" };
    const inAgent = await run("agent-mcp", agent);
    check("agent's MCP: setup's Moderne server is switched off, and only it", sameJson(inAgent, ["moderne-saas"]), inAgent);
    const alone = await run("agent-mcp-alone", agent, listed.filter((s) => s.name !== "modernesaasv2"));
    check("agent's MCP: with no other server at the same Moderne, as where mod added none, nothing is switched off",
        sameJson(alone, []), alone);
    const outside = await run("agent-mcp-outside", {});
    check("agent's MCP: outside an agent, nothing is switched off", sameJson(outside, []), outside);
};

// --- kinds of change --------------------------------------------------------------------------------

// A Gemfile.lock hunk as a recipe that moves Rack along its minor line writes it.
const rackLock = (file, from, to) => `diff --git a/${file} b/${file}\nindex fd725c4..9119a49 100644\n--- a/${file}\n+++ b/${file}\n` +
    `@@ -121,7 +121,7 @@ \n     puma (7.1.0)\n       nio4r (~> 2.0)\n     racc (1.8.1)\n-    rack (${from})\n+    rack (${to})\n` +
    "     rack-test (2.2.0)\n       rack (>= 1.3)\n";
// A loop that deletes a slice's keys from a map, made clear(slice), as a Go modernization recipe wrote it.
const clearLoop = (file, slice, map, key) => `diff --git a/${file} b/${file}\nindex a15e3fd..9c65cc7 100644\n--- a/${file}\n+++ b/${file}\n` +
    `@@ -46,9 +46,7 @@ \n \tts.mu.Lock()\n \tdefer ts.mu.Unlock()\n-\tfor _, ${key} := range ${slice} {\n-\t\tdelete(${map}, ${key})\n-\t}\n` +
    `+\tclear(${slice})\n }\n`;

scenarios.kindsOfChange = async function () {
    const { kindsOfChange, editsOf } = await import(pathToFileURL(join(SRC, "changes.mjs")).href);
    const repo = (path, ...files) => ({ path, files: files.map(([file, diff]) => ({ path: file, diff })) });
    const shown = (kinds) => kinds.map((k) => [k.label, k.repositories.map((r) => r.path)]);

    check("kinds: a hunk's edit is its removed and added lines, without the headers or the context",
        sameJson(editsOf(rackLock("Gemfile.lock", "3.2.4", "3.2.9")), [{ removed: ["rack (3.2.4)"], added: ["rack (3.2.9)"] }]));

    const rack = kindsOfChange([
        repo("acme/hooks", ["Gemfile.lock", rackLock("Gemfile.lock", "3.2.4", "3.2.9")]),
        repo("acme/lms", ...["Gemfile.lock", "gems/http/Gemfile.lock", "gems/events/Gemfile.lock"]
            .map((f) => [f, rackLock(f, "3.0.11", "3.0.18")])),
        repo("acme/linter", ["dependencies/Gemfile.lock", rackLock("dependencies/Gemfile.lock", "3.2.7", "3.2.9")]),
        repo("acme/samples", ...["api/auth/Gemfile.lock", "hooks/review/Gemfile.lock"].map((f) => [f, rackLock(f, "2.2.8.1", "2.2.26")])),
        repo("acme/rails", ["Gemfile.lock", rackLock("Gemfile.lock", "3.2.8", "3.2.9")]),
        repo("acme/lint", ["Gemfile.lock", rackLock("Gemfile.lock", "3.2.8", "3.2.9")]),
        repo("acme/entitlements", ["Gemfile.lock", rackLock("Gemfile.lock", "3.1.20", "3.1.24")]),
    ]);
    check("kinds: repositories that moved to the same version group together whatever they moved from, the largest group first, " +
        "then by files", sameJson(shown(rack), [
        ["rack 3.2.x → 3.2.9", ["acme/hooks", "acme/linter", "acme/rails", "acme/lint"]],
        ["rack 3.0.11 → 3.0.18", ["acme/lms"]],
        ["rack 2.2.8.1 → 2.2.26", ["acme/samples"]],
        ["rack 3.1.20 → 3.1.24", ["acme/entitlements"]],
    ]), shown(rack));
    check("kinds: a repository keeps all its files under its kind of change", rack[1].repositories[0].files.length === 3, rack[1]);

    const loops = kindsOfChange([
        repo("acme/mcpg", ["internal/tagset.go", clearLoop("internal/tagset.go", "tags", "ts.tags", "tag")],
            ["internal/rpc.go", clearLoop("internal/rpc.go", "fieldsToRemove", "data", "field")]),
        repo("acme/raft", ["internal/raft.go", clearLoop("internal/raft.go", "toDelete", "r.leaderState.replState", "name")]),
    ]);
    check("kinds: the same edit under other names is one kind of change", sameJson(shown(loops), [
        ["for _, field := range fieldsToRemove { delete(data, field) } → clear(fieldsToRemove)", ["acme/mcpg", "acme/raft"]],
    ]), shown(loops));

    const gemfile = (version) => `diff --git a/Gemfile b/Gemfile\n--- a/Gemfile\n+++ b/Gemfile\n@@ -3,1 +3,1 @@\n-gem "rack", "~> 3.1.0"\n` +
        `+gem "rack", "~> ${version}"\n`;
    const spans = kindsOfChange([
        repo("acme/one", ["Gemfile", gemfile("3.2")], ["Gemfile.lock", rackLock("Gemfile.lock", "3.1.20", "3.2.9")]),
        repo("acme/two", ["Gemfile.lock", rackLock("Gemfile.lock", "3.1.20", "3.2.9")], ["Gemfile", gemfile("3.2")]),
        repo("acme/three", ["Gemfile.lock", rackLock("Gemfile.lock", "3.1.20", "3.2.9")]),
        repo("acme/moved", ["src/a.rb", "diff --git a/src/a.rb b/lib/a.rb\nsimilarity index 100%\nrename from src/a.rb\nrename to lib/a.rb\n"]),
    ]);
    check("kinds: repositories that made the same change are one kind, whatever else they changed, each keeping all its files",
        sameJson(shown(spans), [["rack 3.1.20 → 3.2.9", ["acme/one", "acme/two", "acme/three"]], [null, ["acme/moved"]]]) &&
        spans[0].repositories[0].files.length === 2, shown(spans));
    check("kinds: a repository whose files have no line edits comes last, with no label", spans.at(-1).label === null, spans.at(-1));

    const checksum = (file, from, to) => rackLock(file, from, to) + `@@ -300,1 +300,1 @@\n-  rack (${from}) sha256=1fecc85e463ebc7a\n` +
        `+  rack (${to}) sha256=8235c1d08f0c461b\n`;
    const several = kindsOfChange([repo("acme/api", ["Gemfile.lock", checksum("Gemfile.lock", "3.2.8", "3.2.9")])]);
    check("kinds: a lockfile's checksum line doesn't change how its version line names the change",
        several[0]?.label === "rack 3.2.8 → 3.2.9", shown(several));
    const only = kindsOfChange([repo("acme/api", ["NOTES", "diff --git a/NOTES b/NOTES\n--- a/NOTES\n+++ b/NOTES\n@@ -0,0 +1,1 @@\n+Moved to Rack 3\n"])]);
    check("kinds: an edit that only adds lines is named by them", only[0]?.label === "+ Moved to Rack 3", shown(only));
    const lock = (file, from, to) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -51,4 +51,4 @@\n     activesupport (7.2.2)\n` +
        `-    addressable (${from})\n-      public_suffix (>= 2.0.2, < 7.0)\n+    addressable (${to})\n+      public_suffix (>= 2.0.2, < 8.0)\n     ast (2.4.3)\n`;
    const twoLines = kindsOfChange([repo("acme/lms", ["Gemfile.lock", lock("Gemfile.lock", "2.8.7", "2.10.0")]),
        repo("acme/samples", ["Gemfile.lock", lock("Gemfile.lock", "2.8.6", "2.10.0")])]);
    check("kinds: an edit of several lines is named by the first line it replaced, the version generalized across repositories",
        sameJson(shown(twoLines), [["addressable 2.8.x → 2.10.0", ["acme/lms", "acme/samples"]]]), shown(twoLines));
    const single = (file, from, to) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -51,1 +51,1 @@\n` +
        `-    addressable (${from})\n+    addressable (${to})\n`;
    const moves = kindsOfChange([repo("acme/lms", ["Gemfile.lock", lock("Gemfile.lock", "2.8.7", "2.10.0")]),
        repo("acme/hooks", ["Gemfile.lock", single("Gemfile.lock", "2.9.1", "2.10.0")])]);
    check("kinds: moves to one version from several others are one kind", sameJson(shown(moves), [["addressable 2.x → 2.10.0", ["acme/lms", "acme/hooks"]]]),
        shown(moves));
    const go = (line, fixed) => `diff --git a/tls.go b/tls.go\n--- a/tls.go\n+++ b/tls.go\n@@ -9,1 +9,1 @@\n-\t${line}\n+\t${fixed}\n`;
    const tls = kindsOfChange([
        repo("acme/proxy", ["tls.go", go("InsecureSkipVerify: true,", "InsecureSkipVerify: false,")]),
        repo("acme/hooks", ["tls.go", go("t.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}", "t.TLSClientConfig = &tls.Config{InsecureSkipVerify: false}")]),
    ]);
    check("kinds: a short change reads as what it sets, so the same setting reads the same everywhere",
        sameJson(shown(tls), [["InsecureSkipVerify true → false", ["acme/proxy", "acme/hooks"]]]), shown(tls));
    const seed = kindsOfChange([repo("acme/raft", ["seed.go", "diff --git a/seed.go b/seed.go\n--- a/seed.go\n+++ b/seed.go\n@@ -9,2 +9,0 @@\n" +
        "-\t// Seed the generator once.\n-\trand.Seed(newSeed())\n"])]);
    check("kinds: a removal reads as its code, not the comment above it", seed[0]?.label === "− rand.Seed(newSeed())", shown(seed));
    const code = kindsOfChange([repo("acme/api", ["lib/path.rb", "diff --git a/lib/path.rb b/lib/path.rb\n--- a/lib/path.rb\n" +
        "+++ b/lib/path.rb\n@@ -4,1 +4,1 @@\n-    dn = URI.unescape(raw)\n+    dn = URI.decode_www_form_component(raw)\n"])]);
    check("kinds: a change to code is named by the part of the line that changed",
        code[0]?.label === "URI.unescape → URI.decode_www_form_component", shown(code));
    const parser = kindsOfChange([repo("acme/ldap", ["lib/dn.rb", "diff --git a/lib/dn.rb b/lib/dn.rb\n--- a/lib/dn.rb\n+++ b/lib/dn.rb\n" +
        "@@ -9,1 +9,1 @@\n-    @dn = URI.unescape(@uri.path.sub(/^\\//, \"\"))\n" +
        "+    @dn = (defined?(URI::RFC2396_PARSER) ? URI::RFC2396_PARSER : URI::DEFAULT_PARSER).unescape(@uri.path.sub(/^\\//, \"\"))\n"])]);
    check("kinds: and leaves out what both sides of the line share, as written",
        parser[0]?.label === "URI.unescape → (defined?(URI::RFC2396_PARSER) ? URI::RFC2396_PARSER : URI::DEFAULT_PARSER).unescape", shown(parser));

};

// The terminal each platform opens for a session.
scenarios.terminalCommands = async function () {
    const { terminalFor } = await import(pathToFileURL(join(SRC, "terminal.mjs")).href);
    const session = { script: "/m/start.sh", folder: "/w", title: "Moderne: watch" };
    const on = (platform, env, files = []) => terminalFor(platform === "win32" ? { ...session, script: "C:\\m\\start.cmd", folder: "C:\\w" } : session,
        { platform, env, home: "/home/me", exists: (path) => files.includes(path) });
    const cmux = on("darwin", { CMUX_SOCKET_PATH: "/s", CMUX_WORKSPACE_ID: "ws-1", CMUX_BUNDLED_CLI_PATH: "/c/cmux" },
        ["/c/cmux", "/Applications/Ghostty.app/Contents/Info.plist"]);
    check("terminal: inside cmux, a new tab in its workspace runs the script", sameJson(cmux, { where: "a new cmux tab in this workspace",
        command: "/c/cmux", args: ["new-surface", "--type", "terminal", "--workspace", "ws-1", "--working-directory", "/w",
            "--command", "'/bin/sh' '/m/start.sh'", "--focus", "false"] }), cmux);
    const ghostty = on("darwin", {}, ["/Applications/Ghostty.app/Contents/Info.plist"]);
    check("terminal: on macOS with Ghostty, a new Ghostty window", sameJson(ghostty, { where: "a new Ghostty window", command: "open",
        args: ["-na", "/Applications/Ghostty.app", "--args", "--working-directory=/w", "-e", "/bin/sh", "/m/start.sh"] }), ghostty);
    const mine = on("darwin", {}, ["/home/me/Applications/Ghostty.app/Contents/Info.plist"]);
    check("terminal: Ghostty in the user's own Applications counts", mine?.args[1] === "/home/me/Applications/Ghostty.app", mine);
    const plain = on("darwin", { CMUX_SOCKET_PATH: "/s" }, []);
    check("terminal: on macOS without Ghostty, a new Terminal window", sameJson(plain, { where: "a new Terminal window", command: "open",
        args: ["-a", "Terminal", "/m/start.sh"] }), plain);
    const wt = on("win32", { PATH: "C:\\bin;C:\\tools", LOCALAPPDATA: "C:\\L" }, ["C:\\tools\\wt.exe"]);
    check("terminal: on Windows, a new Windows Terminal window", wt?.where === "a new Windows Terminal window" &&
        wt.command === "C:\\tools\\wt.exe" && sameJson(wt.args, ["-w", "new", "new-tab", "--title", "Moderne: watch", "-d", "C:\\w",
            "cmd.exe", "/k", "C:\\m\\start.cmd"]), wt);
    const console_ = on("win32", { PATH: "C:\\bin", ComSpec: "C:\\Windows\\cmd.exe" }, []);
    check("terminal: on Windows without Windows Terminal, a new console window", sameJson(console_, { where: "a new console window",
        command: "C:\\Windows\\cmd.exe", verbatim: true,
        args: ['/d /s /c "start "Moderne: watch" /d "C:\\w" cmd.exe /k "C:\\m\\start.cmd""'] }), console_);
    const first = on("linux", { PATH: "/usr/local/bin:/usr/bin" }, ["/usr/bin/konsole", "/usr/bin/xterm"]);
    check("terminal: on Linux, the first terminal found", sameJson(first, { where: "a new konsole window", command: "/usr/bin/konsole",
        args: ["-e", "/bin/sh", "/m/start.sh"] }), first);
    const gnome = on("linux", { PATH: "/usr/bin" }, ["/usr/bin/gnome-terminal"]);
    check("terminal: gnome-terminal takes the command after --", sameJson(gnome?.args, ["--", "/bin/sh", "/m/start.sh"]), gnome);
    const own = on("linux", { PATH: "/usr/bin", TERMINAL: "kitty" }, ["/usr/bin/kitty", "/usr/bin/xterm"]);
    check("terminal: on Linux, TERMINAL comes first", own?.command === "/usr/bin/kitty" && sameJson(own.args, ["-e", "/bin/sh", "/m/start.sh"]), own);
    check("terminal: on Linux with no terminal, none", on("linux", { PATH: "/usr/bin" }, []) === null);
    const set = on("darwin", { MODERNE_TERMINAL: "/x/term", CMUX_SOCKET_PATH: "/s", CMUX_WORKSPACE_ID: "w" }, ["/x/term"]);
    check("terminal: MODERNE_TERMINAL wins, with the script as its one argument", sameJson(set, { where: "a new terminal from /x/term",
        command: "/x/term", args: ["/m/start.sh"] }), set);
};

// test/stand-in.mjs, which DEVELOPMENT.md's try-out runs: its CGP in each mode, and its store joining what a CLI writes
// by org1, as DX does.
scenarios.standIn = async function () {
    const dir = prepare("stand-in");
    const children = [];
    // Starts the stand-in in a mode, and answers the token and the addresses it printed.
    async function standIn(mode, env = {}) {
        const child = spawn(process.execPath, [join(HERE, "stand-in.mjs"), join(dir, `store-${mode || "default"}`)], {
            env: { ...process.env, STAND_IN_DX: mode, ...env }, stdio: ["ignore", "pipe", "pipe"] });
        children.push(child);
        let printed = "";
        child.stdout.on("data", (d) => (printed += d));
        await until(() => printed.includes("LSTs are kept in"), 10_000);
        return { token: /CGP token:\s+(\S+)/.exec(printed)?.[1], cgp: /MODERNE_DX_CGP_URL=\s+(\S+)/.exec(printed)?.[1],
            dx: /DX:\s+(\S+)/.exec(printed)?.[1] };
    }
    const ask = async (url, auth, method = "GET", body = undefined) => {
        const response = await fetch(url, { method, headers: { Authorization: `Bearer ${auth}` }, body });
        const text = await response.text();
        return { status: response.status, text, json: () => JSON.parse(text) };
    };
    try {
        const fresh = await standIn("", { STAND_IN_STEP_MS: "300" });
        const before = await ask(`${fresh.cgp}/dx/instance`, fresh.token);
        const claimed = await ask(`${fresh.cgp}/dx/instance`, fresh.token, "POST");
        check("stand-in: GET finds no DX for a new customer, and POST starts one, with its machine first and an admin",
            before.status === 404 && claimed.status === 202 && claimed.json().state === "STARTING" &&
            sameJson(claimed.json().steps.map((s) => `${s.id} ${s.state}`), ["machine RUNNING", "name WAITING", "certificate WAITING"]) &&
            claimed.json().admin?.name === "admin" && !!claimed.json().admin.password, { before, claimed: claimed.text });
        let ready = null;
        for (const end = Date.now() + 10_000; Date.now() < end && ready?.state !== "READY"; await sleep(100)) {
            ready = (await ask(`${fresh.cgp}/dx/instance`, fresh.token)).json();
        }
        check("stand-in: the DX is READY once its three steps are done", ready?.state === "READY" &&
            ready.steps.every((s) => s.state === "DONE"), ready);
        const refuse = await standIn("refuse");
        const refused = await ask(`${refuse.cgp}/dx/instance`, refuse.token, "POST");
        check("stand-in, refuse: POST answers 503 with why", refused.status === 503 && refused.json().problem === CANT_START, refused.text);

        const existing = await standIn("existing");
        const up = await ask(`${existing.cgp}/dx/instance`, existing.token, "POST");
        check("stand-in, existing: POST answers the DX READY at once, with an admin", up.status === 200 &&
            up.json().state === "READY" && !!up.json().admin?.password, up.text);
        const dxToken = (await ask(`${existing.dx}/cli/token`, existing.token, "POST")).json().token;
        const write = (csv) => ask(`${existing.dx}${REPOS_CSV}`, dxToken, "PUT", csv);
        const kept = async () => (await ask(`${existing.dx}${REPOS_CSV}`, dxToken)).text;
        const seeded = await kept();
        await write("cloneUrl,branch,origin,path,org1\nhttps://github.com/Bloomberg-Beta/a.git,main,github.com,Bloomberg-Beta/a,Bloomberg-Beta\n");
        const added = await kept();
        check("stand-in: a repos.csv for another organization keeps the rows it had, and adds its own",
            added === seeded + "https://github.com/Bloomberg-Beta/a.git,main,github.com,Bloomberg-Beta/a,Bloomberg-Beta\n", added);
        await write("cloneUrl,branch,origin,path,org1,team\nhttps://github.com/github/new.git,main,github.com,github/new,github,core\n");
        check("stand-in: a repos.csv replaces the rows of the organizations it names in org1, with both files' columns",
            await kept() === "cloneUrl,branch,origin,path,org1,team\n" +
                "https://github.com/Bloomberg-Beta/a.git,main,github.com,Bloomberg-Beta/a,Bloomberg-Beta,\n" +
                "https://github.com/github/new.git,main,github.com,github/new,github,core\n", await kept());
        await write("cloneUrl,branch\nhttps://github.com/x/y.git,main\n");
        check("stand-in: a repos.csv with no org1 column replaces everything", await kept() === "cloneUrl,branch\nhttps://github.com/x/y.git,main\n",
            await kept());
    } finally {
        for (const child of children) {
            child.kill();
        }
    }
};

// Not a test: opens the canvas on the changesets in LIVE_CHANGESET (comma-separated) with your own environment,
// so with the mod on your PATH, and serves it until killed, writing the URLs to work/runs/serve-live-<changeset>.
// Run it by name only.
const serveLive = async function () {
    const changesets = (process.env.LIVE_CHANGESET || ROOT).split(",");
    const dir = prepare(`serve-live-${changesets[0]}`);
    const child = spawn(process.execPath, [EXT], {
        env: {
            ...process.env,
            HARNESS_OUT: join(dir, "out.jsonl"),
            CANVAS_OPS: JSON.stringify([
                ...changesets.map((changeset) => ({ open: { instanceId: `live-${changeset}`, input: { changeset } } })),
                { wait: 3_600_000 },
            ]),
        },
        stdio: ["pipe", "inherit", "inherit"],
    });
    await until(() => opens(dir).length === changesets.length);
    opens(dir).forEach((r, i) => writeFileSync(join(dir, `url-${changesets[i]}.txt`), r.result.url));
    writeFileSync(join(dir, "url.txt"), opens(dir)[0].result.url);
    console.log(`URLs written to ${dir}`);
    await new Promise((r) => child.on("exit", r));
};

// What the harness cannot do on Windows, where Node ends a process it signals at once, with no handler run.
const POSIX_ONLY = {
    acks: "it stops the extension with SIGTERM",
    nothingWithoutInbox: "it stops the extension with SIGTERM",
    attach: "it stops the extension with SIGTERM",
    attachGroupSigterm: "it signals a process group",
    attachIgnoresEof: "it stops the extension with SIGTERM",
    attachProcessExit: "it checks that mod gets SIGTERM, and on Windows the extension ends mod with taskkill",
    findMod: "it makes symlinks to a mod with no .cmd",
    canvasLifetime: "it stops the extension with SIGTERM",
    unboxInstalls: "DX's installer is a shell script there, and Windows runs DX's PowerShell one",
};

setUp();
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(scenarios);
if (names[0] === "serveLive") {
    await serveLive();
    process.exit(0);
}
for (const name of names) {
    console.log(`--- ${name}`);
    if (WINDOWS && POSIX_ONLY[name]) {
        console.log(`SKIP  on Windows: ${POSIX_ONLY[name]}`);
        continue;
    }
    try {
        await scenarios[name]();
    } catch (e) {
        failures++;
        console.log(`FAIL  ${name} threw: ${e.stack}`);
    }
}
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
