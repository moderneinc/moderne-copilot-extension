// Fake `mod` for testing the Moderne Copilot extension: `mod agent attach <changeset> [--session <id>] --inbox <dir> --json`,
// `mod agent close` and `mod graphql`. The driver puts a launcher for it on the extension's PATH.
//   FAKE_MOD_LOG        where it logs (default: fake-mod.log next to this script)
//   FAKE_FAIL=1         print an error to stderr and exit 1 before opening
//   FAKE_FAIL_WHY=<t>   fail before opening as mod does: wrapper noise, then mod's failure report with <t> as
//                       what went wrong, on stderr, and exit 1
//   FAKE_FAIL_ONCE=<f>  as FAKE_FAIL, but only while file <f> does not exist yet (it creates it)
//   FAKE_HANG=1         never open
//   FAKE_OPEN_DELAY_MS  delay before the JSON line (default 500)
//   FAKE_MSG_PROMPT     after opening, write one message with this prompt into the inbox
//   FAKE_MSG_DELAY_MS   delay before that message (default 800)
//   FAKE_IGNORE_EOF=1   keep running after stdin EOF (until SIGTERM)
//   FAKE_EXIT_AFTER_MS  exit 0 on its own this long after opening
//   FAKE_PICKUP_FAILS=1 with --session: say on stderr it cannot be picked up, and open a new one
// With --session <id> it picks that session up ("resumed": true); without, it opens 20261111150000-FaKe1.
const fs = require("fs");
const path = require("path");

const LOG = process.env.FAKE_MOD_LOG || path.join(__dirname, "fake-mod.log");
const log = (m) => fs.appendFileSync(LOG, `${new Date().toISOString()} pid=${process.pid} ${m}\n`);
const args = process.argv.slice(2);

// `mod graphql -f name=value ... -`: answers from FAKE_GRAPHQL_DIR/<id>.json (the changeset query),
// FAKE_GRAPHQL_DIR/pulls-<commit>.json, or FAKE_GRAPHQL_DIR/board-<id>-<after, or first>.json (a board's
// page), after FAKE_GRAPHQL_DELAY_MS. FAKE_GRAPHQL_FAIL=1 answers with an error.
if (args[0] === "graphql") {
    const vars = {};
    for (let i = 1; i < args.length; i++) {
        if (args[i] === "-f") {
            const [name, ...value] = args[++i].split("=");
            vars[name] = value.join("=");
        }
    }
    let query = "";
    process.stdin.on("data", (d) => (query += d));
    process.stdin.on("end", () => {
        const kind = query.includes("ModernePullRequests") ? "pulls" : query.includes("ModerneChangeset") ? "changeset"
            : query.includes("ModerneBoard") ? "board" : "other";
        log(`graphql begin ${kind} ${JSON.stringify(vars)}`);
        setTimeout(() => {
            if (process.env.FAKE_GRAPHQL_FAIL) {
                process.stdout.write(JSON.stringify({ errors: [{ message: "Fake failure from the API" }], data: null }) + "\n");
                process.stderr.write("\nFAILURE: mod failed with an exception\n\n● What went wrong:\nThe response holds an error:\n - Fake failure from the API\n\nMOD FAILED in (1s)\n");
                log(`graphql end ${kind} failed`);
                process.exit(1);
            }
            const name = kind === "pulls" ? `pulls-${vars.commit}.json` : kind === "board" ? `board-${vars.id}-${vars.after || "first"}.json` : `${vars.id}.json`;
            const file = path.join(process.env.FAKE_GRAPHQL_DIR || __dirname, name);
            let body;
            try {
                body = fs.readFileSync(file, "utf8");
            } catch {
                body = JSON.stringify({ data: { organization: { changeset: { edges: [] }, children: { count: 0, edges: [] } } } });
            }
            process.stdout.write(body.trim() + "\n");
            log(`graphql end ${kind} ${vars.id}`);
            process.exit(0);
        }, Number(process.env.FAKE_GRAPHQL_DELAY_MS || 300));
    });
    return;
}

// `mod agent close <changeset>/<session> --json`: answers FAKE_CLOSE_RESULTS[address] (a JSON object), else
// CLOSED, after FAKE_CLOSE_DELAY_MS (default 200). With FAKE_MODERNE_STATE=<dir> the first close of an address
// answers CLOSED and every later one ALREADY_ENDED, as Moderne does. FAKE_CLOSE_FAIL=<text> fails each close
// of an address that contains it, as when Moderne cannot be reached. The log names the extension that asked by
// its HARNESS_EXT, since on Windows the parent process is cmd.exe.
if (args[0] === "agent" && args[1] === "close") {
    const address = args[2];
    log(`close ${JSON.stringify(args)} by=${process.env.HARNESS_EXT ?? process.ppid}`);
    setTimeout(() => {
        if (process.env.FAKE_CLOSE_FAIL && address.includes(process.env.FAKE_CLOSE_FAIL)) {
            process.stderr.write("\nFAILURE: mod failed with an exception\n\n● What went wrong:\nUnable to read the sessions on changeset " +
                address.split("/")[0] + "\n\nMOD FAILED in (1s)\n");
            log(`close failed ${address}`);
            process.exit(1);
        }
        let result = JSON.parse(process.env.FAKE_CLOSE_RESULTS || "{}")[address] || "CLOSED";
        if (process.env.FAKE_MODERNE_STATE) {
            try {
                fs.writeFileSync(path.join(process.env.FAKE_MODERNE_STATE, address.replace("/", "_")), "", { flag: "wx" });
            } catch {
                result = "ALREADY_ENDED";
            }
        }
        const [changeset, session] = address.split("/");
        process.stdout.write("noise on stdout before the result\n");
        process.stdout.write(JSON.stringify({ changeset, session, address, result }) + "\n");
        log(`closed ${address}: ${result}`);
        process.exit(0);
    }, Number(process.env.FAKE_CLOSE_DELAY_MS || 200));
    return;
}

// `mod publish <dir> --sync-csv <listing> --code-graph`: logs its arguments and the LST store it was given in
// MOD_LSTS_ARTIFACTS_MAVEN_0_*, then prints the summary mod prints, after FAKE_PUBLISH_MS (default 300).
// FAKE_PUBLISH_FAIL=1 exits 1 with no summary.
if (args[0] === "publish") {
    log(`publish ${JSON.stringify(args)} store=${JSON.stringify(process.env.MOD_LSTS_ARTIFACTS_MAVEN_0_URL ?? null)} ` +
        `auth=${JSON.stringify(process.env.MOD_LSTS_ARTIFACTS_MAVEN_0_AUTHORIZATION ?? null)}`);
    setTimeout(() => {
        if (process.env.FAKE_PUBLISH_FAIL) {
            process.stderr.write("fake publish failed\n");
            process.exit(1);
        }
        process.stdout.write("Listing the repositories of github.com/fake\nPublished 3 LSTs; skipped 0 unchanged; 0 failed; 3 repositories.\n");
        log("publish end");
        process.exit(0);
    }, Number(process.env.FAKE_PUBLISH_MS || 300));
    return;
}

// `mod config moderne show` names FAKE_TENANT, if set. `mod config get tenant.authorization --reveal` prints
// FAKE_TENANT_TOKEN, if set.
if (args[0] === "config" && args[1] === "moderne" && args[2] === "show") {
    log("config moderne show");
    process.stdout.write(process.env.FAKE_TENANT ? `Moderne CLI is directed to ${process.env.FAKE_TENANT}\n` : "No tenant is configured.\n");
    process.exit(0);
}
if (args[0] === "config" && args[1] === "get" && args[2] === "tenant.authorization") {
    log("config get tenant.authorization");
    if (!process.env.FAKE_TENANT_TOKEN) {
        process.exit(1);
    }
    process.stdout.write(`Bearer ${process.env.FAKE_TENANT_TOKEN}\n`);
    process.exit(0);
}

// `mod config moderne edit <url>`, `mod config moderne login -y --with-token` and
// `mod config lsts artifacts maven add <url>`, as DX's installer runs them. Each logs its arguments. login also logs
// what it read on stdin, and the names of the variables in its environment that hold that token. It answers after
// FAKE_LOGIN_MS (default 0). FAKE_CONFIGURE_FAIL=1 fails each of them with exit 1, as mod does.
const configures = args[0] === "config" && ((args[1] === "moderne" && ["edit", "login"].includes(args[2])) ||
    (args[1] === "lsts" && args[2] === "artifacts" && args[3] === "maven" && args[4] === "add"));
if (configures) {
    let input = "";
    process.stdin.on("data", (d) => (input += d));
    process.stdin.on("end", () => setTimeout(() => {
        const token = input.trim();
        const inEnv = Object.keys(process.env).filter((name) => token && process.env[name].includes(token));
        log(`configure ${JSON.stringify(args)}` + (args[2] === "login" ? ` stdin=${JSON.stringify(input)} inEnv=${JSON.stringify(inEnv)}` : ""));
        if (process.env.FAKE_CONFIGURE_FAIL) {
            process.stderr.write(args[2] === "login" ? "The token was not accepted.\n" : `fake mod: ${args[2]} ${args.at(-1)} failed\n`);
            process.exit(1);
        }
        process.stdout.write(args[2] === "edit" ? `Configuring tenant ${args[3]}\n`
            : args[2] === "login" ? "Logging in to tenant\n" : `LSTs go to ${args.at(-1)}\n`);
        process.exit(0);
    }, args[2] === "login" ? Number(process.env.FAKE_LOGIN_MS || 0) : 0));
    process.stdin.resume();
    return;
}

log(`start ${JSON.stringify(args)} ppid=${process.ppid}`);
if (args[0] !== "agent" || args[1] !== "attach" || !args.includes("--json") || !args.includes("--inbox")) {
    process.stderr.write("fake mod: only `agent attach <changeset> --inbox <dir> --json`\n");
    process.exit(2);
}
const changeset = args[2];
const inbox = args[args.indexOf("--inbox") + 1];
const previous = args.includes("--session") ? args[args.indexOf("--session") + 1] : null;

process.stdin.on("data", () => {});
process.stdin.on("end", () => {
    log("stdin EOF");
    if (!process.env.FAKE_IGNORE_EOF) {
        log("exit 0 after EOF (session closed)");
        process.exit(0);
    }
});
process.on("SIGTERM", () => {
    log("SIGTERM, exit 0 (session closed)");
    process.exit(0);
});
process.on("SIGINT", () => {
    log("SIGINT, exit 0 (session closed)");
    process.exit(0);
});

if (process.env.FAKE_FAIL_ONCE && !fs.existsSync(process.env.FAKE_FAIL_ONCE)) {
    fs.writeFileSync(process.env.FAKE_FAIL_ONCE, "");
    process.stderr.write("\nFAILURE: mod failed with an exception\n\n● What went wrong:\nUnable to read the sessions on changeset " +
        changeset + "\n\nMOD FAILED in (1s)\n");
    log("failed once, exit 1");
    process.exit(1);
}
if (process.env.FAKE_FAIL) {
    process.stderr.write("Not logged in to Moderne. Run mod config moderne login.\n");
    process.exit(1);
}
if (process.env.FAKE_FAIL_WHY) {
    process.stderr.write("[modw] Downloading the Moderne CLI\n######################################################################## 100.0%\n" +
        "\nFAILURE: mod failed with an exception\n\n● What went wrong:\n" + process.env.FAKE_FAIL_WHY + "\n\n\nMOD FAILED in (1s)\n");
    log("failed before opening, exit 1");
    process.exit(1);
}
if (process.env.FAKE_HANG) {
    setInterval(() => {}, 1 << 30);
    return;
}

setTimeout(() => {
    process.stderr.write("[modw] wrapper noise on stderr\n");
    process.stdout.write("noise on stdout before the session line\n");
    const resumed = !!previous && !process.env.FAKE_PICKUP_FAILS;
    if (previous && !resumed) {
        process.stderr.write(`Unable to pick up session ${previous}: it ended CANCELED. Opening a new session.\n`);
    }
    const session = resumed ? previous : previous ? "20261111160000-FaKe2" : "20261111150000-FaKe1";
    process.stdout.write(JSON.stringify({ changeset, session, address: `${changeset}/${session}`, resumed }) + "\n");
    log(`${resumed ? "picked up" : "opened"} ${changeset}/${session}, inbox ${inbox}`);
    if (process.env.FAKE_EXIT_AFTER_MS) {
        setTimeout(() => {
            log("exit 0 on its own");
            process.exit(0);
        }, Number(process.env.FAKE_EXIT_AFTER_MS));
    }
    if (process.env.FAKE_MSG_PROMPT) {
        setTimeout(() => {
            const id = "20261111150100-MsG01";
            const tmp = path.join(inbox, `${id}.json.tmp`);
            fs.writeFileSync(tmp, JSON.stringify({ id, prompt: process.env.FAKE_MSG_PROMPT, source: "agent-moderne" }));
            fs.renameSync(tmp, path.join(inbox, `${id}.json`));
            log(`wrote ${id}.json`);
        }, Number(process.env.FAKE_MSG_DELAY_MS || 800));
    }
    const seen = new Set();
    setInterval(() => {
        try {
            for (const f of fs.readdirSync(inbox)) {
                if (!seen.has(f) && !f.endsWith(".tmp")) {
                    seen.add(f);
                    log(`inbox has ${f} ${fs.readFileSync(path.join(inbox, f), "utf8").trim()}`);
                }
            }
        } catch {
            // inbox gone
        }
    }, 100);
}, Number(process.env.FAKE_OPEN_DELAY_MS || 500));
