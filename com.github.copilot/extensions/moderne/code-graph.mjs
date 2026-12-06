// The moderne-code-graph canvas. It draws the code that `mod build --code-graph` parses in a working
// set, while it parses it, with @moderneinc/code-graph. The canvas shows the working set's latest
// build, and moves on to the next one when it starts, so a panel can open before the build does.
//
// Two files of @moderneinc/code-graph are copied into vendor/ by scripts/vendor-code-graph.mjs: the
// page's script, and the Node reader that streams the run from code-graph.db to the page.
//
// When moderne_unbox started the build, the canvas also names the Moderne it publishes to. Once the
// build ends, it offers to open that Moderne, and a few mod copilot chat sessions to start on it. A
// pick starts the session as moderne_start_session does, in a terminal of its own. For a Moderne with
// an admin user, it copies the password too. Each GitHub organization added to that Moderne builds in
// the same folder, so the canvas draws each in turn.
//
// It is served as the other canvases are, by canvas-server.mjs. It answers GET, and POST only from
// its own page, for the user's picks.
import { readFileSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { CanvasError, createCanvas } from "@github/copilot-sdk/extension";
import { canvasViews, serveCanvas } from "./canvas-server.mjs";
import { isFolder, openInBrowser } from "./host.mjs";
import { latestBuild } from "./unbox.mjs";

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
 * joined session, `cliModernes` the Modernes the CLI has a profile for, and `adminFor` the admin user
 * of a Moderne this process set up, by its host. `startSession` starts a session as
 * moderne_start_session does.
 */
export function codeGraphCanvas(log, { getSession, cliModernes, adminFor, startSession }) {
    const moderneOf = new Map(); // working set -> the Moderne its build publishes to, as { id, url, host }
    // Panels showing the same working set share its server.
    const views = canvasViews((workingSet) => serve(workingSet, {
        currentLaunch: () => launchIn(workingSet),
        pick: (id) => pick(workingSet, id),
    }));

    // The Moderne the working set's build publishes to, with the organization of its latest build and whether that
    // ended, as mod recorded them there. Null where the canvas wasn't told of one.
    function launchIn(workingSet) {
        const moderne = moderneOf.get(workingSet);
        if (!moderne) {
            return null;
        }
        const build = latestBuild(workingSet);
        return { ...moderne, organization: build?.organization ?? null, buildEnded: !!build?.ended, admin: adminFor(moderne.host) };
    }

    // Starts the session the user picked on the Moderne's working set, and tells the agent how that went. Its goal
    // names the organization of the Moderne's latest build, the one the canvas drew.
    function pick(workingSet, id) {
        const launch = launchIn(workingSet);
        const choice = SESSIONS.find((s) => s.id === id);
        if (!launch?.organization || !choice) {
            return false;
        }
        const goal = choice.goal(launch.organization);
        startSession({ goal, workingSet, moderne: launch.id }).then((answer) => {
            const said = typeof answer === "string" ? answer : answer?.textResultForLlm;
            getSession()?.send({ prompt: `[Moderne] From the code graph canvas, the user started a Moderne session: "${goal}"\n${said}`,
                source: "system" }).catch((e) => log(`could not tell the agent: ${e.message}`));
        }, (e) => log(`could not start the session: ${e.stack || e}`));
        return true;
    }

    return createCanvas({
        id: "moderne-code-graph",
        displayName: "Moderne code graph",
        description: "A Moderne build of a working set, drawn in 3D while it parses the code: the repositories, their " +
            "code, the types the code uses, and what the build is doing. It shows the working set's latest build, and " +
            "the next one once it starts.",
        inputSchema: {
            type: "object",
            properties: {
                workingSet: {
                    type: "string",
                    description: "The working set's folder, as an absolute path: the folder mod build was given.",
                },
                moderne: {
                    type: "string",
                    description: "The Moderne this build publishes to, if any: the name of its Moderne CLI profile.",
                },
            },
            required: ["workingSet"],
        },
        open: async ({ instanceId, input }) => {
            const workingSet = workingSetOf(input?.workingSet);
            const named = String(input?.moderne ?? "").trim();
            const moderne = named ? (await cliModernes()).find((m) => m.id === named || m.host === named) : null;
            if (moderne) {
                moderneOf.set(workingSet, { id: moderne.id, url: moderne.url, host: moderne.host });
            }
            return { url: await views.show(instanceId, workingSet), title: `Code graph of ${basename(workingSet)}` };
        },
        onClose: ({ instanceId }) => views.close(instanceId),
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
    if (!isFolder(folder)) {
        throw new CanvasError("invalid_working_set", `There is no folder at ${folder}.`);
    }
    return folder;
}

// `currentLaunch` answers the Moderne the build publishes to as it is now, and `pick` starts the session the user picked.
async function serve(workingSet, { currentLaunch, pick }) {
    let reader;
    try {
        // Loaded on the first panel, so an extension that never shows a code graph never opens node:sqlite.
        reader = await import(READER.href);
    } catch (e) {
        throw new CanvasError("unsupported_runtime",
            `This canvas needs Node 22.13 or later, for node:sqlite. It could not load its reader: ${e.message}`);
    }
    let graph = null;
    return serveCanvas(`the code graph of ${workingSet}`, (request) => {
        // The reader's routes sit under the page's own path.
        graph ??= reader.createCodeGraphHandler({ workingSet, base: `${request.base}code-graph` });
        return respond(request, { graph, currentLaunch, pick });
    });
}

async function respond({ req, res, url, route, fromPage, send }, { graph, currentLaunch, pick }) {
    // The user's picks come only from this page.
    if (fromPage) {
        const launch = currentLaunch();
        if (route === "open" && launch?.url) {
            openInBrowser(launch.url);
            return send(204, "text/plain", "");
        }
        if (route === "session" && pick(url.searchParams.get("id"))) {
            return send(204, "text/plain", "");
        }
        return false;
    }
    if (req.method !== "GET") {
        return false;
    }
    if (route === "moderne") {
        const launch = currentLaunch();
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
    return route.split("/")[0] === "code-graph" && graph(req, res);
}
