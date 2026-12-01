// The moderne-code-graph canvas. It draws the code that `mod build --code-graph` parses in a working
// set, while it parses it, with @moderneinc/code-graph. The canvas shows the working set's latest
// build, and moves on to the next one when it starts, so a panel can open before the build does.
//
// Two files of @moderneinc/code-graph are copied into vendor/ by scripts/vendor-code-graph.mjs: the
// page's script, and the Node reader that streams the run from code-graph.db to the page.
//
// When moderne_unbox started the build, the canvas also names the Moderne it publishes to. Once the
// build ends, it offers to open that Moderne, and a few mod copilot chat sessions to start on it. A pick starts
// the session as moderne_start_session does, in a terminal of its own. For a
// Moderne with an admin user, it copies the password too. Each GitHub organization added to that Moderne
// builds in the same folder, so the canvas draws each in turn.
//
// It is served as the changeset canvas is: from a loopback server, with a random token at the start
// of each path and a Host header that must name the server. It answers GET, and POST only from its
// own page, for the user's picks. So neither another local process nor a web page can read the
// working set through it. Panels showing the same working set share its server.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { basename, isAbsolute, resolve } from "node:path";
import { CanvasError, createCanvas } from "@github/copilot-sdk/extension";
import { openInBrowser } from "./host.mjs";

const PAGE = new URL("./code-graph.html", import.meta.url);
const SCRIPT = new URL("./vendor/code-graph.iife.js", import.meta.url);
const READER = new URL("./vendor/code-graph-node.mjs", import.meta.url);

// The sessions the canvas offers once a build ends: what the user picks, and the goal handed to the agent.
const SESSIONS = [
    { id: "vulnerabilities", label: "Fix vulnerable dependencies",
        goal: (org) => `Find the dependencies with known vulnerabilities in every ${org} repository and upgrade them, with a pull request for each repository.` },
    { id: "spring-boot", label: "Migrate to Spring Boot 3",
        goal: (org) => `Migrate every ${org} repository still on Spring Boot 2 to Spring Boot 3, with a pull request for each repository.` },
    { id: "java", label: "Upgrade to Java 25",
        goal: (org) => `Upgrade every ${org} repository to Java 25, with a pull request for each repository.` },
];

/**
 * The canvas, for joinSession. `log` writes a line to the extension's log. `getSession` answers the
 * joined session, and `launchOf` the Moderne that moderne_unbox unboxed under a name. `startSession`
 * starts a session as moderne_start_session does.
 */
export function codeGraphCanvas(log, { getSession = () => null, launchOf = () => null, startSession = null } = {}) {
    const panels = new Map(); // canvas instanceId -> the working set it shows
    const views = new Map(); // working set -> its server, once it listens
    const moderneOf = new Map(); // working set -> the name of the Moderne its build publishes to

    // Stops a working set's server once no panel shows it.
    const release = (workingSet) => {
        if (!workingSet || [...panels.values()].includes(workingSet)) {
            return;
        }
        const view = views.get(workingSet);
        views.delete(workingSet);
        view?.then(({ server }) => {
            server.close();
            server.closeAllConnections();
        }, () => {});
    };

    // Starts the session the user picked on the Moderne's working set, and tells the agent how that went. Its goal
    // names the organization of the Moderne's latest build, the one the canvas drew.
    function pick(workingSet, id) {
        const name = moderneOf.get(workingSet);
        const moderne = launchOf(name);
        const choice = SESSIONS.find((s) => s.id === id);
        if (!moderne?.organization || !choice || !startSession) {
            return false;
        }
        const goal = choice.goal(moderne.organization);
        const tell = (prompt) => getSession()?.send({ prompt: `[Moderne] ${prompt}`, source: "system" })
            .catch((e) => log(`could not tell the agent: ${e.message}`));
        startSession({ goal, workingSet, moderne: name }).then((answer) => {
            const said = typeof answer === "string" ? answer : answer?.textResultForLlm;
            tell(`From the code graph canvas, the user started a Moderne session: "${goal}"\n${said}`);
        }, (e) => log(`could not start the session: ${e.stack || e}`));
        return true;
    }

    return createCanvas({
        id: "moderne-code-graph",
        displayName: "Moderne code graph",
        description: "The code that `mod build --code-graph` parses in a working set, drawn in 3D while it parses it: " +
            "repositories, their code, the types the code uses, and what each build is doing. It shows the working " +
            "set's latest build, and the next one once it starts.",
        inputSchema: {
            type: "object",
            properties: {
                workingSet: {
                    type: "string",
                    description: "The working set's folder, as an absolute path: the folder mod build was given.",
                },
                moderne: {
                    type: "string",
                    description: "The name of the Moderne that moderne_unbox unboxed and this build publishes to, if any.",
                },
            },
            required: ["workingSet"],
        },
        open: async ({ instanceId, input }) => {
            const workingSet = workingSetOf(input?.workingSet);
            if (input?.moderne && launchOf(input.moderne)) {
                moderneOf.set(workingSet, String(input.moderne));
            }
            const before = panels.get(instanceId);
            panels.set(instanceId, workingSet);
            if (before !== workingSet) {
                release(before);
            }
            if (!views.has(workingSet)) {
                views.set(workingSet, serve(workingSet, log, {
                    moderne: () => launchOf(moderneOf.get(workingSet)),
                    pick: (id) => pick(workingSet, id),
                }));
            }
            try {
                const { url } = await views.get(workingSet);
                return { url, title: `Code graph of ${basename(workingSet)}` };
            } catch (e) {
                views.delete(workingSet);
                throw e;
            }
        },
        onClose: ({ instanceId }) => {
            const workingSet = panels.get(instanceId);
            panels.delete(instanceId);
            release(workingSet);
        },
    });
}

// The folder an input names. It must be an absolute path, since this process's folder need not be
// the session's.
function workingSetOf(value) {
    const given = String(value ?? "").trim();
    if (!given || !isAbsolute(given)) {
        throw new CanvasError("invalid_working_set",
            `"${given}" is not an absolute path. Give the working set's folder, such as /home/me/repos.`);
    }
    const folder = resolve(given);
    let stats = null;
    try {
        stats = statSync(folder);
    } catch {
        // stats stays null
    }
    if (!stats?.isDirectory()) {
        throw new CanvasError("invalid_working_set", `There is no folder at ${folder}.`);
    }
    return folder;
}

async function serve(workingSet, log, moderne) {
    let reader;
    try {
        // Loaded on the first panel, so an extension that never shows a code graph never opens node:sqlite.
        reader = await import(READER.href);
    } catch (e) {
        throw new CanvasError("unsupported_runtime",
            `This canvas needs Node 22.13 or later, for node:sqlite. It could not load its reader: ${e.message}`);
    }
    const token = randomBytes(32).toString("base64url");
    const graph = reader.createCodeGraphHandler({ workingSet, base: `/${token}/code-graph` });
    const server = createServer((req, res) => {
        respond(req, res, token, server.address().port, graph, moderne, log).catch((e) => {
            log(`code graph request failed: ${e.message}`);
            res.destroy();
        });
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    log(`showing the code graph of ${workingSet} on port ${port}`);
    return { server, url: `http://127.0.0.1:${port}/${token}/` };
}

async function respond(req, res, token, port, graph, moderne, log) {
    const send = (status, type, body) => {
        res.writeHead(status, {
            "Content-Type": type,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        });
        res.end(body);
    };
    const origin = `http://127.0.0.1:${port}`;
    const url = new URL(req.url, origin);
    const [, given, ...rest] = url.pathname.split("/");
    const expected = Buffer.from(token);
    const actual = Buffer.from(given ?? "");
    // The page's own requests are relative to its address, so that address ends in a slash.
    if (req.headers.host !== `127.0.0.1:${port}` || rest.length === 0 ||
        actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        return send(404, "text/plain", "Not found");
    }
    const route = rest.join("/");
    // The user's picks come only from this page, with this server's own origin.
    if (req.method === "POST" && req.headers.origin === origin) {
        const launch = moderne.moderne();
        if (route === "open" && launch?.url) {
            openInBrowser(launch.url);
            return send(204, "text/plain", "");
        }
        if (route === "session" && moderne.pick(url.searchParams.get("id"))) {
            return send(204, "text/plain", "");
        }
        return send(404, "text/plain", "Not found");
    }
    if (req.method !== "GET") {
        return send(404, "text/plain", "Not found");
    }
    if (route === "moderne") {
        const launch = moderne.moderne();
        return send(200, "application/json", JSON.stringify(launch ? {
            url: launch.url,
            admin: launch.admin,
            buildEnded: launch.buildEnded,
            sessions: SESSIONS.map(({ id, label }) => ({ id, label })),
        } : null));
    }
    if (route === "") {
        return send(200, "text/html; charset=utf-8", readFileSync(PAGE));
    }
    if (route === "code-graph.iife.js") {
        return send(200, "text/javascript; charset=utf-8", readFileSync(SCRIPT));
    }
    // The stream of the run and the requests beside it: events, detail, packages, nodes and recording.
    if (rest[0] === "code-graph" && graph(req, res)) {
        return;
    }
    send(404, "text/plain", "Not found");
}
