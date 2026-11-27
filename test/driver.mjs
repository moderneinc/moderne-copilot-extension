// Drives Moderne's Copilot extension against a stub of the Copilot SDK (copilot-sdk-stub) and a stand-in mod
// (fake-mod/mod.cjs), with no Copilot and no Moderne.
// Usage: node test/driver.mjs [scenario ...]
//
// Everything a run makes goes to test/work: the extension laid out as the plugin has it, the stub where node
// resolves @github/copilot-sdk from there, a launcher for the stand-in mod, and each scenario's files in runs/.
import { spawn } from "node:child_process";
import { request } from "node:http";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..", "extensions", "moderne");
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
    const source = readFileSync(join(SRC, "extension.mjs"), "utf8");
    writeFileSync(EXT, transform ? transform(source) : source);
    writeFileSync(join(EXT_DIR, "canvas.html"), readFileSync(join(SRC, "canvas.html")));
    for (const file of ["code-graph.mjs", "code-graph.html"]) {
        writeFileSync(join(EXT_DIR, file), readFileSync(join(SRC, file)));
    }
    cpSync(join(SRC, "vendor"), join(EXT_DIR, "vendor"), { recursive: true });
    return dir;
}

// Each run keeps its records in a CLI home of its own, and its home is a folder of its own, so neither the
// real ~/.moderne/cli nor a real mod is ever reached.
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
        ...(WINDOWS ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
            TEMP: join(dir, "tmp"), TMP: join(dir, "tmp") } : {}),
        ...env,
    };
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
    await sleep(500);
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
    check("idle: registers exactly one tool, moderne_attach", join_?.tools.length === 1 && join_.tools[0].name === "moderne_attach", join_);
    check("idle: no hooks or other session config", JSON.stringify(join_?.configKeys) === JSON.stringify(["tools", "canvases"]), join_?.configKeys);
    check("idle: the tool does not skip permission", join_?.tools[0].skipPermission === undefined, join_?.tools[0]);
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
    check("attach: returns the address", first?.result?.startsWith(`Attached to changeset ${CS} as ${address}.\n`), first);
    check("attach: says messages arrive as user messages and to name the address",
        /arrive here as user messages/.test(first?.result) && /`mod agent send`, name this address/.test(first?.result), first?.result);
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
        log?.message === `mod agent attach stopped. Messages to ${CS}/20261111150000-FaKe1 wait in Moderne. ` +
        `Attaching to changeset ${CS} again picks the session up.` && log.options.level === "warning", log);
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
    check("record: the tool returns the address", tools(dir)[0]?.result?.startsWith(`Attached to changeset ${CS} as ${address}.\n`), tools(dir)[0]);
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
        warnings.includes(`Moderne session ${CS}/${FAKE1} could not be picked up again. Messages now go to ${CS}/${FAKE2}.`) &&
        records(dir).filter((r) => r.kind === "log").every((r) => r.options.level === "warning"), warnings);
    console.log(`      (warning: ${JSON.stringify(warnings[0])})`);
    check("new session: mod's reason is logged", run.stderr.includes(`mod: Unable to pick up session ${FAKE1}: it ended CANCELED. Opening a new session.`), run.stderr);
    check("new session: moderne_attach answers the new address, with no other mod",
        tools(dir)[0]?.result?.startsWith(`Attached to changeset ${CS} as ${CS}/${FAKE2}.`) && fakeStarts(dir).length === 2, { tool: tools(dir)[0], starts: fakeStarts(dir) });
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
        log?.message === `Moderne session ${CS}/${FAKE1} was not picked up again: Unable to read the sessions on changeset ${CS}` &&
        log.options.level === "warning", log);
    check("pick up fails: moderne_attach later picks the recorded session up",
        fakeStarts(dir).length === 2 && fakeStarts(dir).every((a) => a[3] === "--session" && a[4] === FAKE1) &&
        tools(dir)[0]?.result?.startsWith(`Attached to changeset ${CS} as ${CS}/${FAKE1}.`), { starts: fakeStarts(dir), tool: tools(dir)[0] });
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
        `Moderne session ${b.changeset}/${b.session}, left by a deleted Copilot session, could not be closed: ` +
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
const COMMIT = "95586407-2c44-4b09-8f4e-ecd712343a86";

function get(url, { host, method = "GET" } = {}) {
    return new Promise((resolve) => {
        const u = new URL(url);
        const req = request({ host: "127.0.0.1", port: u.port, path: u.pathname + u.search, method,
            headers: host ? { Host: host } : {} }, (res) => {
            let body = "";
            res.on("data", (d) => (body += d));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on("error", (e) => resolve({ status: 0, error: e.code }));
        req.end();
    });
}

const opens = (dir) => records(dir).filter((r) => r.kind === "canvas.open");
const graphqlBegins = (dir, kind) => (fakeLog(dir).match(new RegExp(`graphql begin ${kind}`, "g")) || []).length;

scenarios.canvasServe = async function () {
    const dir = prepare("canvas-serve");
    const run = startExt(dir, {
        FAKE_GRAPHQL_DIR: FIXTURES,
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
        JSON.stringify(declared.inputSchema.required) === '["changeset"]' && !declared.actions, declared);
    console.log(`      (description: ${JSON.stringify(declared.description)})`);
    check("canvas: still exactly one tool", records(dir).find((r) => r.kind === "join").tools.length === 1);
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
    check("canvas: no-store, nosniff, no-referrer, and no CORS headers", page.headers["cache-control"] === "no-store" &&
        page.headers["x-content-type-options"] === "nosniff" && page.headers["referrer-policy"] === "no-referrer" &&
        !Object.keys(page.headers).some((h) => h.startsWith("access-control")), page.headers);
    const answer = await get(url + "changeset");
    const body = JSON.parse(answer.body || "{}");
    check("canvas: changeset route answers the read", answer.status === 200 && body.changeset === ROOT &&
        body.data?.organization?.changeset?.edges?.[0]?.node?.id === ROOT && body.error === null && !!body.readAt, answer.body.slice(0, 200));
    check("canvas: mod graphql got -f id=<changeset> and the query on stdin", /graphql begin changeset \{"id":"20261108042531-nYfvW"\}/.test(fakeLog(dir)), fakeLog(dir));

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

    const badPulls = [await get(url + "pulls?changeset=20261111161851-wZo95&commit=x%3By"), await get(url + `pulls?changeset=bad%20id&commit=${COMMIT}`), await get(url + "pulls")];
    check("canvas: pulls refuses bad ids with 400", badPulls.every((r) => r.status === 400), badPulls.map((r) => r.status));
    const pulls = await get(url + `pulls?changeset=20261111161851-wZo95&commit=${COMMIT}`);
    check("canvas: pulls answers the pull request state", pulls.status === 200 && /"state":"OPEN"/.test(pulls.body), pulls.body.slice(0, 300));
    check("canvas: nothing on stdout", run.stdout === "", run.stdout);
    run.child.stdin.end();
    await run.exited;
};

// The page tells this Copilot session's own watcher from other people's by the address it attached as.
scenarios.canvasSelf = async function () {
    const dir = prepare("canvas-self");
    const other = "20261108022410-spdOz";
    const run = startExt(dir, {
        HARNESS_SESSION_ID: COPILOT_SESSION,
        FAKE_GRAPHQL_DIR: FIXTURES,
        CALL_TOOL: JSON.stringify([{ changeset: ROOT }]),
        CANVAS_OPS: JSON.stringify([
            { open: { instanceId: "a", input: { changeset: ROOT } } },
            { open: { instanceId: "b", input: { changeset: other } } },
        ]),
    });
    await until(() => tools(dir).length === 1 && opens(dir).length === 2 && existsSync(recordOf(dir)), WAIT);
    const [own, elsewhere] = opens(dir).map((r) => r.result.url);
    const ownRead = JSON.parse((await get(own + "changeset")).body || "{}");
    const otherRead = JSON.parse((await get(elsewhere + "changeset")).body || "{}");
    check("canvas self: the read names the session this Copilot session attached as", ownRead.self === `${ROOT}/${FAKE1}`, ownRead.self);
    check("canvas self: and still carries the read", ownRead.data?.organization?.changeset?.edges?.[0]?.node?.id === ROOT, ownRead.error);
    check("canvas self: none on a changeset it did not attach to", otherRead.self === null, otherRead.self);
    run.child.stdin.end();
    await run.exited;
};

// A board is read when the page opens it, every page of it into one answer.
scenarios.canvasBoard = async function () {
    const dir = prepare("canvas-board");
    const run = startExt(dir, { FAKE_GRAPHQL_DIR: FIXTURES, CANVAS_OPS: JSON.stringify([{ open: { instanceId: "a", input: { changeset: ROOT } } }]) });
    await until(() => opens(dir).length === 1);
    const url = opens(dir)[0].result.url;
    const bad = [await get(url + "board"), await get(url + "board?changeset=bad%20id")];
    check("board: refuses a missing or bad changeset with 400", bad.every((r) => r.status === 400), bad.map((r) => r.status));
    const res = await get(url + `board?changeset=${ROOT}`);
    const body = JSON.parse(res.body || "{}");
    const messages = body.data?.organization?.changesets?.edges?.[0]?.node?.review?.messageBoard?.messages;
    check("board: reads every page into one answer, in the order posted", res.status === 200 && body.error === null &&
        messages?.edges?.map((e) => e.node.id).join(",") === "m1,m2,m3", res.body.slice(0, 300));
    check("board: the next page starts after the last one's cursor",
        new RegExp(`graphql begin board \\{"id":"${ROOT}","after":"cursor-2"\\}`).test(fakeLog(dir)), fakeLog(dir));
    const again = JSON.parse((await get(url + `board?changeset=${ROOT}`)).body || "{}");
    check("board: a second read is not doubled by the first",
        again.data?.organization?.changesets?.edges?.[0]?.node?.review?.messageBoard?.messages?.edges?.length === 3, again);
    run.child.stdin.end();
    await run.exited;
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
