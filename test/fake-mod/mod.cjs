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

// The CLI's settings, which the config commands below read and write. Each profile has a tenant, a token and where it
// publishes LSTs, and one profile is active. They are kept in FAKE_MOD_STATE, a JSON file, when it is set. A file with
// only { tenant, token, lsts } is the default profile alone. FAKE_TENANT and FAKE_TENANT_TOKEN are the default
// profile's tenant and token before any command changes them. MODERNE_PROFILE picks the profile in effect, as mod
// does. With FAKE_NO_PROFILES it plays a mod from before profiles: it has only the default profile, ignores
// MODERNE_PROFILE and doesn't know `mod config profiles`.
const stateFile = process.env.FAKE_MOD_STATE;
const saved = stateFile && fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
const state = saved.profiles ? saved : { active: "default", profiles: { default: {
    tenant: process.env.FAKE_TENANT || null, token: process.env.FAKE_TENANT_TOKEN || null, lsts: [], ...saved } } };
// Written whole and then renamed into place, so a mod running alongside never reads half of it.
const saveState = () => {
    if (stateFile) {
        fs.writeFileSync(`${stateFile}.${process.pid}`, JSON.stringify(state));
        fs.renameSync(`${stateFile}.${process.pid}`, stateFile);
    }
};
const noProfiles = !!process.env.FAKE_NO_PROFILES;
const inEffect = (!noProfiles && process.env.MODERNE_PROFILE) || state.active;
if (["config", "publish", "login", "graphql"].includes(args[0]) && !state.profiles[inEffect]) {
    process.stderr.write(`MODERNE_PROFILE names the profile ${inEffect}. No profile has that name.\n`);
    process.exit(1);
}
const profile = state.profiles[inEffect];

// `mod copilot chat <path> --prompt @<file>`: logs its arguments, the folder it runs in, the changeset and profile in its
// environment, and the prompt the file holds, then exits.
if (args[0] === "copilot" && args[1] === "chat") {
    const at = args.indexOf("--prompt");
    const given = at >= 0 ? args[at + 1] : null;
    const prompt = given?.startsWith("@") ? fs.readFileSync(given.slice(1), "utf8") : given;
    log(`copilot chat ${JSON.stringify(args)} cwd=${JSON.stringify(process.cwd())} ` +
        `parent=${process.env.MOD_PARENT_CHANGESET ?? "none"} profile=${process.env.MODERNE_PROFILE || "none"} ` +
        `inbox=${process.env.MOD_AGENT_INBOX ?? "none"} prompt=${JSON.stringify(prompt)}`);
    process.exit(0);
}

// `mod graphql -f name=value ... -`: answers from FAKE_GRAPHQL_DIR/<id>.json (the changeset query),
// FAKE_GRAPHQL_DIR/repositories-<id>.json (the repositories a peek lists) or FAKE_GRAPHQL_DIR/files-<id>-<path, its
// slashes made underscores>.json (one repository's files, for a run's diffs or a search's matches) or
// FAKE_GRAPHQL_DIR/agents.json (the agents working in Moderne, none without it), after FAKE_GRAPHQL_DELAY_MS.
// FAKE_GRAPHQL_FAIL=1 answers with an error.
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
        if (query.includes("currentUser")) {
            return currentUser();
        }
        const kind = query.includes("ModerneChangeset") ? "changeset" : query.includes("ModerneRepositories") ? "repositories"
            : query.includes("ModerneFiles") ? "files" : query.includes("ModerneMatches") ? "matches"
            : query.includes("ModerneRunningAgents") ? "agents" : "other";
        log(`graphql begin ${kind} ${JSON.stringify(vars)} profile=${inEffect}`);
        setTimeout(() => {
            if (process.env.FAKE_GRAPHQL_FAIL) {
                process.stdout.write(JSON.stringify({ errors: [{ message: "Fake failure from the API" }], data: null }) + "\n");
                process.stderr.write("\nFAILURE: mod failed with an exception\n\n● What went wrong:\nThe response holds an error:\n - Fake failure from the API\n\nMOD FAILED in (1s)\n");
                log(`graphql end ${kind} failed`);
                process.exit(1);
            }
            const name = kind === "repositories" ? `repositories-${vars.id}.json` : kind === "agents" ? "agents.json"
                : kind === "files" || kind === "matches" ? `files-${vars.id}-${String(vars.path).replaceAll("/", "_")}.json` : `${vars.id}.json`;
            const file = path.join(process.env.FAKE_GRAPHQL_DIR || __dirname, name);
            let body;
            try {
                body = fs.readFileSync(file, "utf8");
            } catch {
                body = JSON.stringify({ data: { organization: kind === "agents" ? { changesets: { edges: [] } }
                    : { changeset: { edges: [] }, children: { count: 0, edges: [] } } } });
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

// `mod publish <dir> --sync-csv <listing> --code-graph`: logs its arguments, the LST store it was given in
// MOD_LSTS_ARTIFACTS_MAVEN_0_* and the profile in effect, then prints the summary mod prints, after FAKE_PUBLISH_MS
// (default 300). FAKE_PUBLISH_FAIL=1 exits 1 with no summary.
if (args[0] === "publish") {
    log(`publish ${JSON.stringify(args)} store=${JSON.stringify(process.env.MOD_LSTS_ARTIFACTS_MAVEN_0_URL ?? null)} ` +
        `auth=${JSON.stringify(process.env.MOD_LSTS_ARTIFACTS_MAVEN_0_AUTHORIZATION ?? null)} profile=${inEffect}`);
    const ended = recordBuild(args);
    setTimeout(() => {
        ended();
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

// What mod publish <working set> --organization <org> --code-graph records in the working set, as mod does: the
// organization picked, atop .moderne/repos-lock.csv, and the run's code graph under .moderne/build/<id>, whose run row
// says when it ended. Answers what marks it ended.
function recordBuild(args) {
    const at = args.indexOf("--organization");
    if (!args.includes("--code-graph") || !args[1] || at < 0) {
        return () => {};
    }
    const id = `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${String(process.pid).padStart(5, "0").slice(-5)}`;
    const run = path.join(args[1], ".moderne", "build", id);
    fs.mkdirSync(run, { recursive: true });
    fs.writeFileSync(path.join(args[1], ".moderne", "repos-lock.csv"), `# @selected ${args[at + 1]}\norigin,path,branch,cloneUrl\n`);
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(path.join(run, "code-graph.db"));
    db.exec("CREATE TABLE run (version INTEGER, command TEXT, id TEXT, started INTEGER, ended INTEGER)");
    db.prepare("INSERT INTO run VALUES (1, 'publish', ?, ?, NULL)").run(id, Date.now());
    return () => {
        db.prepare("UPDATE run SET ended = ?").run(Date.now());
        db.close();
    };
}

// `mod config profiles list --json`, `create <name>` and `use <name>`, as mod has them. create and use log a line.
if (args[0] === "config" && args[1] === "profiles") {
    if (noProfiles) {
        process.stderr.write("Unmatched argument at index 1: 'profiles'\n");
        process.exit(2);
    }
    const [command, name] = args.slice(2);
    if (command === "list") {
        process.stdout.write(JSON.stringify(Object.entries(state.profiles).map(([n, p]) => ({ name: n, active: n === state.active,
            inEffect: n === inEffect, tenant: p.tenant, app: null, loggedIn: !!p.token })), null, 2) + "\n");
        process.exit(0);
    }
    if (command === "create" && !state.profiles[name]) {
        log(`profiles create ${name}`);
        state.profiles[name] = { tenant: null, token: null, lsts: [] };
    } else if (command === "use" && state.profiles[name]) {
        log(`profiles use ${name}`);
        state.active = name;
    } else {
        process.stderr.write(`fake mod: config profiles ${args.slice(2).join(" ")} failed\n`);
        process.exit(1);
    }
    saveState();
    process.exit(0);
}

// `mod config moderne show` names the tenant. `mod config get tenant.authorization --reveal` prints the token, and
// `mod config get tenant.authBaseUrl` the auth server an edit named.
if (args[0] === "config" && args[1] === "moderne" && args[2] === "show") {
    log("config moderne show");
    process.stdout.write(profile.tenant ? `Moderne CLI is directed to ${profile.tenant}\n` : "No tenant is configured.\n");
    process.exit(0);
}
if (args[0] === "config" && args[1] === "get" && args[2] === "tenant.authorization") {
    log("config get tenant.authorization");
    if (!profile.token) {
        process.exit(1);
    }
    process.stdout.write(`Bearer ${profile.token}\n`);
    process.exit(0);
}
// `mod config get tenant.apiHost` prints the API an edit named with --api, else api.<the tenant's host>, as mod does.
if (args[0] === "config" && args[1] === "get" && args[2] === "tenant.apiHost") {
    log("config get tenant.apiHost");
    if (!profile.tenant) {
        process.exit(1);
    }
    const tenant = new URL(profile.tenant);
    process.stdout.write(`${profile.api ?? `${tenant.protocol}//api.${tenant.host}`}\n`);
    process.exit(0);
}
if (args[0] === "config" && args[1] === "get" && args[2] === "tenant.authBaseUrl") {
    log("config get tenant.authBaseUrl");
    if (!profile.auth) {
        process.exit(1);
    }
    process.stdout.write(`${profile.auth}\n`);
    process.exit(0);
}

// `mod config moderne edit <url> [--auth-server-url <url>]` makes the URL the tenant, with no token, and keeps the auth
// server it names, as mod does. `mod config lsts artifacts
// maven add <url>` adds where LSTs go, and `show` lists them as mod does. Each change logs a configure line that names
// the profile.
if (args[0] === "config" && args[1] === "moderne" && args[2] === "edit") {
    log(`configure ${JSON.stringify(args)} profile=${inEffect}`);
    const auth = args.indexOf("--auth-server-url");
    const api = args.indexOf("--api");
    Object.assign(profile, { tenant: args[3], token: null, auth: auth > 0 ? args[auth + 1] : null, api: api > 0 ? args[api + 1] : null });
    saveState();
    process.stdout.write(`Configuring tenant ${args[3]}\n`);
    process.exit(0);
}
if (args[0] === "config" && args[1] === "lsts" && args[2] === "artifacts" && args[3] === "maven") {
    if (args[4] === "add") {
        log(`configure ${JSON.stringify(args)} profile=${inEffect}`);
        profile.lsts = [...profile.lsts.filter((url) => url !== args[5]), args[5]];
        saveState();
        process.stdout.write(`Configuring Maven artifact repository LST source ${args[5]}\n`);
        process.exit(0);
    }
    log("lsts show");
    process.stdout.write("Retrieving the configured Maven artifact repository LST source\n" + (profile.lsts.length
        ? `Artifacts are published to:\n${profile.lsts.map((url) => `  ${url}\n`).join("")}`
        : "There is no currently configured Maven artifact repository LST source.\n"));
    process.exit(0);
}

// `mod login -y`, as mod runs it with no terminal, alone or with --device-code. With FAKE_BROWSER_LOGIN it plays a mod
// that opens the sign-in page in the browser itself and prints "Sign in at: <url>", FAKE_SIGN_IN_URL. Without it, it
// plays a mod from before that, which refuses at once for want of a terminal and logs no configure line. With
// --device-code it prints the page to open and the code to enter there: FAKE_DEVICE_URL (default
// https://login.acme.example/auth/realms/acme/device) and FAKE_USER_CODE (default WDJB-MJHT). After FAKE_LOGIN_MS
// (default 0) the user has signed in, so it keeps the token FAKE_LOGIN_TOKEN (default mat-fake-login) and exits 0. With
// FAKE_LOGIN_FAIL it prints mod's failure report for a code that expired, and exits 255. The configure line it logs
// names the profile and its tenant. `mod config moderne login` is the same command.
const logsIn = args[0] === "login" || (args[0] === "config" && args[1] === "moderne" && args[2] === "login");
if (logsIn) {
    const deviceCode = args.includes("--device-code");
    if (!deviceCode && !process.env.FAKE_BROWSER_LOGIN) {
        log("login refused, no terminal");
        process.stderr.write("\nFAILURE: mod failed with an exception\n\n* What went wrong:\nThere is no terminal on which to " +
            "complete the browser-based login flow.\n\nMOD FAILED in (1s)\n");
        process.exit(255);
    }
    log(`configure ${JSON.stringify(args)} profile=${inEffect} tenant=${profile.tenant}`);
    if (!profile.tenant) {
        process.stderr.write("Moderne API configuration not found. The API must be configured before logging-in.\n");
        process.exit(255);
    }
    process.stdout.write(deviceCode
        ? "Open the following URL in a browser on any device:\n" +
          `  ${process.env.FAKE_DEVICE_URL || "https://login.acme.example/auth/realms/acme/device"}\n` +
          `and enter the code: ${process.env.FAKE_USER_CODE || "WDJB-MJHT"}\n\nWaiting for authorization. The code expires in 10m.\n`
        : `Sign in at: ${process.env.FAKE_SIGN_IN_URL || "https://login.acme.example/auth/realms/acme/protocol/openid-connect/auth?client_id=moderne-cli&state=x"}\n`);
    setTimeout(() => {
        if (process.env.FAKE_LOGIN_FAIL) {
            process.stderr.write("\nFAILURE: mod failed with an exception\n\n* Cause:\nThe code expired before the authorization " +
                "was completed\n\n* What went wrong:\nLogin failed\n\nMOD FAILED in (10m 1s)\n");
            process.exit(255);
        }
        profile.token = process.env.FAKE_LOGIN_TOKEN || "mat-fake-login";
        saveState();
        log("login made a token");
        process.stdout.write("\nLogin successful, the token is valid for 30d, until 2026-12-31T00:00:00Z\n\nLogging in to tenant\n");
        process.exit(0);
    }, Number(process.env.FAKE_LOGIN_MS || 0));
    return;
}

// `mod graphql` with `currentUser`, as the extension checks a sign-in where there is no store: it asks the tenant's
// /graphql with the profile's token, and fails as mod does when the tenant refuses it.
async function currentUser() {
    log(`graphql currentUser profile=${inEffect}`);
    if (!profile.tenant) {
        process.stderr.write("Moderne API configuration not found.\n");
        process.exit(255);
    }
    let response;
    try {
        response = await fetch(`${profile.tenant}/graphql`, { method: "POST", body: JSON.stringify({ query: "{ currentUser { email } }" }),
            headers: { "Content-Type": "application/json", ...(profile.token ? { Authorization: `Bearer ${profile.token}` } : {}) } });
    } catch (e) {
        process.stderr.write(`Unable to reach ${profile.tenant}: ${e.message}\n`);
        process.exit(255);
    }
    if (response.status === 401) {
        process.stderr.write(profile.token ? `${profile.tenant} did not accept the token this CLI holds\n`
            : `Not logged in to ${profile.tenant}, which answered that it needs a token\n`);
        process.exit(255);
    }
    process.stdout.write(`${await response.text()}\n`);
    process.exit(response.ok ? 0 : 255);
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
