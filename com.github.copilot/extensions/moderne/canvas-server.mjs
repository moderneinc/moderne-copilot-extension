// The servers that the canvases' pages come from, on loopback. Each path starts with a random token, and the Host header
// must name the server, so that neither another local process nor a web page (by DNS rebinding) can read Moderne or the
// machine through it. No CORS headers are sent, and a POST counts only when it comes from the page, with the server's
// own origin.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { log } from "./host.mjs";

/**
 * Starts a server for what one canvas shows, and answers { url, close }. `what` names it in the log. `handle` gets each
 * request whose path starts with the token, as { req, res, url, base, route, fromPage, send }: `base` is the page's
 * path, `route` the rest of the path after it, `fromPage` is true for a POST from the page, and `send(status, type,
 * body)` answers. `handle` answers true once it has taken the request, and any other request gets a 404.
 */
export async function serveCanvas(what, handle) {
    const token = randomBytes(32).toString("base64url");
    const server = createServer((req, res) => {
        respond(req, res, token, server.address().port, handle).catch((e) => {
            log(`could not answer a request for ${what}: ${e.message}`);
            res.destroy();
        });
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    log(`showing ${what} on port ${port}`);
    return {
        url: `http://127.0.0.1:${port}/${token}/`,
        close() {
            server.close();
            server.closeAllConnections();
        },
    };
}

async function respond(req, res, token, port, handle) {
    const send = (status, type, body) => {
        res.writeHead(status, {
            "Content-Type": type,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        });
        res.end(body);
        return true;
    };
    const origin = `http://127.0.0.1:${port}`;
    const url = new URL(req.url, origin);
    const [, given, ...rest] = url.pathname.split("/");
    const expected = Buffer.from(token);
    const actual = Buffer.from(given ?? "");
    // The page's own requests are relative to its address, so that address ends in a slash.
    const ours = req.headers.host === `127.0.0.1:${port}` && rest.length > 0 &&
        actual.length === expected.length && timingSafeEqual(actual, expected);
    const fromPage = req.method === "POST" && req.headers.origin === origin;
    if (!ours || !await handle({ req, res, url, base: `/${token}/`, route: rest.join("/"), fromPage, send })) {
        send(404, "text/plain", "Not found");
    }
}

/**
 * The servers of a canvas's panels: one for each thing shown, such as a changeset, shared by the panels that show it
 * and closed once none does. `start(key)` starts the server for a key, as serveCanvas does.
 */
export function canvasViews(start) {
    const panels = new Map(); // canvas instanceId -> the key it shows
    const views = new Map(); // key -> Promise<{ url, close }>

    function release(key) {
        if (key === undefined || [...panels.values()].includes(key)) {
            return;
        }
        const view = views.get(key);
        views.delete(key);
        view?.then((v) => v.close(), () => {});
    }

    return {
        // Shows the key in the panel, in place of what the panel showed, and answers the URL of the key's server.
        async show(instanceId, key) {
            const before = panels.get(instanceId);
            panels.set(instanceId, key);
            if (before !== key) {
                release(before);
            }
            if (!views.has(key)) {
                views.set(key, start(key));
            }
            const view = views.get(key);
            try {
                return (await view).url;
            } catch (e) {
                if (views.get(key) === view) {
                    views.delete(key);
                }
                throw e;
            }
        },
        close(instanceId) {
            const key = panels.get(instanceId);
            panels.delete(instanceId);
            release(key);
        },
        get open() {
            return panels.size > 0;
        },
    };
}
