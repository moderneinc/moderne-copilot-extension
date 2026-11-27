// The moderne-code-graph canvas. It draws the code that `mod build --code-graph` parses in a working
// set, while it parses it, with @moderneinc/code-graph. The canvas shows the working set's latest
// build, and moves on to the next one when it starts, so a panel can open before the build does.
//
// Two files of @moderneinc/code-graph are copied into vendor/ by scripts/vendor-code-graph.mjs: the
// page's script, and the Node reader that streams the run from code-graph.db to the page.
//
// It is served as the changeset canvas is: from a loopback server, with a random token at the start
// of each path, a Host header that must name the server, and GET alone. So neither another local
// process nor a web page can read the working set through it. Panels showing the same working set
// share its server.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { basename, isAbsolute, resolve } from "node:path";
import { CanvasError, createCanvas } from "@github/copilot-sdk/extension";

const PAGE = new URL("./code-graph.html", import.meta.url);
const SCRIPT = new URL("./vendor/code-graph.iife.js", import.meta.url);
const READER = new URL("./vendor/code-graph-node.mjs", import.meta.url);

/** The canvas, for joinSession. `log` writes a line to the extension's log. */
export function codeGraphCanvas(log) {
    const panels = new Map(); // canvas instanceId -> the working set it shows
    const views = new Map(); // working set -> its server, once it listens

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
            },
            required: ["workingSet"],
        },
        open: async ({ instanceId, input }) => {
            const workingSet = workingSetOf(input?.workingSet);
            const before = panels.get(instanceId);
            panels.set(instanceId, workingSet);
            if (before !== workingSet) {
                release(before);
            }
            if (!views.has(workingSet)) {
                views.set(workingSet, serve(workingSet, log));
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

async function serve(workingSet, log) {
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
        try {
            respond(req, res, token, server.address().port, graph);
        } catch (e) {
            log(`code graph request failed: ${e.message}`);
            res.destroy();
        }
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    log(`showing the code graph of ${workingSet} on port ${port}`);
    return { server, url: `http://127.0.0.1:${port}/${token}/` };
}

function respond(req, res, token, port, graph) {
    const send = (status, type, body) => {
        res.writeHead(status, {
            "Content-Type": type,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        });
        res.end(body);
    };
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const [, given, ...rest] = url.pathname.split("/");
    const expected = Buffer.from(token);
    const actual = Buffer.from(given ?? "");
    // The page's own requests are relative to its address, so that address ends in a slash.
    if (req.headers.host !== `127.0.0.1:${port}` || req.method !== "GET" || rest.length === 0 ||
        actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        return send(404, "text/plain", "Not found");
    }
    const route = rest.join("/");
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
