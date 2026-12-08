// The moderne-changeset canvas: a changeset and the changesets under it, as Moderne's Activity view lists them, with a
// peek under any of them at what it changed or found, grouped by kind of change. canvas.html is the page. It reads
// Moderne only through `mod graphql` with the fixed queries below. The canvas's selection action lets Copilot read what
// the user has open in it, and the page's Ask Copilot button puts that in the chat box for the user's next message.
//
// Moderne serves the files of only the first repository a GraphQL operation reaches (every other one answers none,
// with a count of 0), so a peek reads the repositories a run changed in one operation, then each one's files in an
// operation of its own, a few at a time.
import { readdirSync, readFileSync } from "node:fs";
import { CanvasError, createCanvas } from "@github/copilot-sdk/extension";
import { canvasViews, serveCanvas } from "./canvas-server.mjs";
import { startedOn } from "./agents.mjs";
import { log } from "./host.mjs";
import { kindsOfChange } from "./changes.mjs";

const CANVAS_ID = "moderne-changeset";
const PAGE = new URL("./canvas.html", import.meta.url);
// Moderne's empty state drawings, one of which the page shows while nothing has run under the changeset.
const DRAWINGS = new URL("./drawings/", import.meta.url);
const GROUPED = 40; // the repositories a peek reads the files of, to group their changes
const READS_AT_ONCE = 4;
const DIFF_CHARS = 64_000; // a longer diff is cut at a line, for the page's sake
const PEEKS_KEPT = 30;
const SELECTION_CHARS = 8_000;
const DIFFS_FOR_COPILOT = 32_000;
const PILL = 80; // the most of a label the chat box's pill shows

// The changeset and the changesets under it, newest first, with what each found.
const CHANGESET = `
query ModerneChangeset($id: ID!) {
  organization(id: "ε") {
    changeset: changesets(first: 1, where: { id: { _eq: $id } }) {
      edges {
        organization { id name }
        node { ...Changeset review { agents { tool status startedAt heartbeat { state } } } }
      }
    }
    children: changesets(first: 100, where: { parent: { id: { _eq: $id } } },
                         orderBy: [{ field: CREATED_AT, direction: DESC }]) {
      count
      edges { organization { id name } node { ...Changeset } }
    }
  }
}

fragment Changeset on OrganizationChangeset {
  __typename id name createdAt lastUpdatedAt
  ... on OrganizationRecipeRunRunning { runningTotals: totals { repositoriesWithResults } }
  ... on OrganizationRecipeRunFinished { totals { repositoriesWithResults } }
  ... on OrganizationRecipeRunError { errorMessage }
  ... on OrganizationSearch {
    query searchFinishedAt: finishedAt error
    found: repositories(first: 0, where: { onlyWithResults: true }) { count }
  }
}`;

// The repositories a run changed, or a search found something in, and how many files in each. The count alone gets
// past the one-repository limit.
const REPOSITORIES = `
query ModerneRepositories($id: ID!) {
  organization(id: "ε") {
    changesets(first: 1, where: { id: { _eq: $id } }) {
      edges {
        node {
          __typename
          repositories(first: 100, where: { onlyWithResults: true }) {
            count
            edges { node { repository { origin path branch } results(first: 0) { count } } }
          }
        }
      }
    }
  }
}`;

// One repository's files with their diffs. A search's diff changes nothing, and its marked form wraps each match in
// {{marker id}}.
const filesQuery = (name, diff) => `
query ${name}($id: ID!, $origin: String!, $path: String!, $branch: String!) {
  organization(id: "ε") {
    changesets(first: 1, where: { id: { _eq: $id } }) {
      edges {
        node {
          repositories(first: 1, where: { origin: { _eq: $origin }, path: { _eq: $path }, branch: { _eq: $branch } }) {
            edges { node { results(first: 100) { count edges { node { path diff { ${diff} } } } } } }
          }
        }
      }
    }
  }
}`;
const FILES = filesQuery("ModerneFiles", "diff");
const MATCHES = filesQuery("ModerneMatches", "diff: fencedMarkerDiff");

const ID = /^\d{14}-[A-Za-z0-9]{5}$/;

/**
 * The canvas. `read(key, query, variables)` runs a query with `mod graphql`, one process for every asker of the same
 * key, and answers { readAt, data, error }. `webAddress()` answers the address of the Moderne the CLI uses, or null.
 * `changesetIdOf(text)` answers the changeset id in text, or null. `getSession()` answers the Copilot session once it
 * has joined.
 */
export function changesetCanvas({ read, webAddress, changesetIdOf, notAChangesetId, getSession }) {
    const peeks = new Map(); // changeset id -> what its peek has read, the most recently asked last
    const selections = new Map(); // changeset id -> what the user has open on its canvas
    const panels = new Map(); // canvas instanceId -> the changeset it shows
    // Panels showing the same changeset share its server, so opening it again, from any panel, answers with the same URL.
    const views = canvasViews((id) => serveCanvas(`changeset ${id}`, (request) => respond(request, id)));

    async function respond({ req, url, route, fromPage, send }, id) {
        const sendJson = (value) => send(200, "application/json", JSON.stringify(value));
        if (req.method === "POST" && (route === "selection" || route === "ask")) {
            if (!fromPage) {
                return false;
            }
            const chosen = selectionOf(await body(req));
            if (!chosen || (route === "ask" && !chosen.run)) {
                return send(400, "text/plain", "Bad request");
            }
            selections.set(id, chosen);
            if (route === "ask") {
                const error = await askAbout(id, chosen).then(() => null, (e) => {
                    log(`could not put changeset ${id} in the chat: ${e.message}`);
                    return "Copilot didn't take it. Ask in the chat, and Copilot can read what is open here.";
                });
                return error ? send(502, "application/json", JSON.stringify({ error })) : send(204, "text/plain", "");
            }
            return send(204, "text/plain", "");
        }
        if (req.method !== "GET") {
            return false;
        }
        if (route === "") {
            return send(200, "text/html; charset=utf-8",
                readFileSync(PAGE, "utf8").replace("<!-- drawings -->", drawings));
        }
        if (route === "changeset") {
            const [answer, web] = await Promise.all([read(`changeset ${id}`, CHANGESET, { id }), webAddress()]);
            // Moderne has the changeset of an agent started here only once the agent's chat opens on it.
            return sendJson({ changeset: id, web, started: startedOn(id), ...answer });
        }
        const under = url.searchParams.get("changeset") ?? "";
        if (route === "peek") {
            const updated = url.searchParams.get("updated") ?? "";
            if (!ID.test(under) || updated.length > 40) {
                return send(400, "text/plain", "Bad request");
            }
            return sendJson(shown(peekOf(under, updated)));
        }
        if (route === "files") {
            const peek = peeks.get(under);
            const repository = peek?.repositories?.find((r) => r.key === url.searchParams.get("repository"));
            if (!repository) {
                return send(400, "text/plain", "Bad request");
            }
            return sendJson(await filesOf(under, peek, repository));
        }
        return false;
    }

    // What a changeset changed or found, listed again each time Moderne updated it. A repository's files are read again
    // only when their count changed, since a running run updates often as it reaches other repositories.
    function peekOf(id, updated) {
        let peek = peeks.get(id);
        if (!peek || peek.updated !== updated) {
            const before = peek;
            peek = { updated, kind: null, count: 0, repositories: null, loads: new Map(), files: new Map(), reading: true, error: null };
            peek.listed = list(id, peek, before);
        }
        peeks.delete(id);
        peeks.set(id, peek);
        for (const old of [...peeks.keys()].slice(0, Math.max(0, peeks.size - PEEKS_KEPT))) {
            peeks.delete(old);
        }
        return peek;
    }

    async function list(id, peek, before) {
        const answer = await read(`repositories ${id}`, REPOSITORIES, { id });
        const node = answer.data?.organization?.changesets?.edges?.[0]?.node;
        peek.kind = node?.__typename === "OrganizationSearch" ? "search" : "run";
        peek.count = node?.repositories?.count ?? 0;
        peek.repositories = (node?.repositories?.edges ?? []).map(({ node: r }) => ({
            key: `${r.repository.origin}/${r.repository.path}#${r.repository.branch}`, ...r.repository, files: r.results?.count ?? 0,
        }));
        peek.error = answer.error ?? (node ? null : "Moderne has no such changeset that you can see.");
        for (const repository of peek.repositories) {
            const had = before?.files.get(repository.key);
            if (had && before.repositories?.find((r) => r.key === repository.key)?.files === repository.files) {
                peek.files.set(repository.key, had);
                peek.loads.set(repository.key, Promise.resolve(had));
            }
        }
        await inTurn(peek.repositories.slice(0, GROUPED), (repository) => filesOf(id, peek, repository));
        peek.reading = false;
    }

    // One repository's files, read once unless the read failed.
    function filesOf(id, peek, repository) {
        if (!peek.loads.has(repository.key)) {
            const { origin, path, branch } = repository;
            const query = peek.kind === "search" ? MATCHES : FILES;
            peek.loads.set(repository.key, read(`files ${id} ${repository.key}`, query, { id, origin, path, branch }).then((answer) => {
                const results = answer.data?.organization?.changesets?.edges?.[0]?.node?.repositories?.edges?.[0]?.node?.results;
                const files = (results?.edges ?? []).map(({ node: f }) => ({ path: f.path, ...clipped(f.diff?.diff ?? "") }));
                const loaded = { files, count: results?.count ?? files.length, error: answer.error };
                if (answer.error) {
                    peek.loads.delete(repository.key);
                } else {
                    peek.files.set(repository.key, loaded);
                }
                return loaded;
            }));
        }
        return peek.loads.get(repository.key);
    }

    // What the page draws: the repositories, and the ones read grouped by kind of change.
    function shown(peek) {
        const read = (peek.repositories ?? []).filter((r) => peek.files.has(r.key))
            .map((r) => ({ key: r.key, path: r.path, files: peek.files.get(r.key).files }));
        if (peek.grouped?.from !== read.length) {
            const kinds = peek.kind === "run" ? kindsOfChange(read) : [];
            peek.grouped = { from: read.length, kinds: kinds.map((k) => ({ label: k.label, repositories: k.repositories.map((r) => r.key) })) };
        }
        return {
            kind: peek.kind, count: peek.count, reading: peek.reading, error: peek.error,
            repositories: (peek.repositories ?? []).map(({ key, origin, path, branch, files }) => ({ key, origin, path, branch, files })),
            read: read.map((r) => r.key), kinds: peek.grouped.kinds,
        };
    }

    // What Copilot reads when it asks the canvas what the user has open.
    async function selectionFor({ instanceId }) {
        const id = panels.get(instanceId);
        if (!id) {
            throw new CanvasError("not_open", `No ${CANVAS_ID} canvas is open as ${instanceId}. ` +
                `The canvas the moderne_start_agent tool opens is ${CANVAS_ID}-<changeset id>.`);
        }
        return answerFor(id);
    }

    // Puts what the user has open in the chat box, as a pill the user's next message carries to the model.
    async function askAbout(id, chosen) {
        const session = getSession?.();
        if (!session?.rpc?.extensions?.sendAttachmentsToMessage) {
            throw new Error("the Copilot SDK has no session.extensions.sendAttachmentsToMessage");
        }
        // The pill shortens what changed, never the repository it names.
        const where = chosen.repository?.path ? ` in ${chosen.repository.path.slice(chosen.repository.path.indexOf("/") + 1)}` : "";
        const what = chosen.group ?? chosen.run.name;
        const room = Math.max(20, PILL - where.length);
        const title = `${what.length <= room ? what : `${what.slice(0, room - 2)} …`}${where}`;
        const instanceId = [...panels].find(([, shown]) => shown === id)?.[0];
        await session.rpc.extensions.sendAttachmentsToMessage({
            ...(instanceId ? { instanceId } : {}),
            attachments: [{ type: "extension_context", title, payload: await answerFor(id) }],
        });
    }

    // What the user has open on a changeset's canvas: the run, the kind of change and the repository, with its diffs.
    async function answerFor(id) {
        const chosen = selections.get(id);
        if (!chosen?.run) {
            return { changeset: id, open: null, note: "The user has no changeset under this one open in the canvas." };
        }
        const web = await webAddress();
        const link = (changeset, repository) => web && chosen.organization
            ? `${web}/results/${encodeURIComponent(chosen.organization)}/${changeset}${repository ? `?repo=${encodeURIComponent(repository)}` : ""}`
            : null;
        const answer = {
            changeset: id,
            open: { ...chosen.run, link: link(chosen.run.id) },
            change: chosen.group,
            repository: chosen.repository ? { path: chosen.repository.path, link: link(chosen.run.id, chosen.repository.path) } : null,
        };
        const peek = peeks.get(chosen.run.id);
        const repository = peek?.repositories?.find((r) => r.key === chosen.repository?.key);
        if (repository) {
            const { files, count } = await filesOf(chosen.run.id, peek, repository);
            let room = DIFFS_FOR_COPILOT;
            answer.diffs = files.flatMap((f) => {
                if (room <= 0) {
                    return [];
                }
                const diff = f.diff.slice(0, room);
                room -= diff.length;
                return [{ path: f.path, diff, cut: diff.length < f.diff.length || f.cut || undefined }];
            });
            answer.filesInRepository = count;
        }
        if (chosen.run.kind !== "search") {
            answer.readMore = readMore(chosen.run.id);
        }
        return answer;
    }

    return createCanvas({
        id: CANVAS_ID,
        displayName: "Moderne changeset",
        description: "A Moderne changeset and the changesets under it: what each recipe run changed and each search found, " +
            "grouped by kind of change, with links to Moderne. Open it with the instanceId " +
            `${CANVAS_ID}-<changeset id>, as moderne_start_agent does.`,
        inputSchema: {
            type: "object",
            properties: { changeset: { type: "string", description: "The changeset id, such as 20261027120000-AbCdE." } },
            required: ["changeset"],
        },
        actions: [{
            name: "selection",
            description: "What the user has open in this canvas: the changeset under this one, the kind of change " +
                "picked, and the repository picked, with the diffs of its files. Call it " +
                "when the user asks about \"this\" change or what they are looking at.",
            inputSchema: { type: "object", properties: {} },
            handler: selectionFor,
        }],
        open: async ({ instanceId, input }) => {
            const id = changesetIdOf(input?.changeset);
            if (!id) {
                throw new CanvasError("invalid_changeset", notAChangesetId(input?.changeset));
            }
            const url = await views.show(instanceId, id);
            panels.set(instanceId, id);
            return { url, title: `Changeset ${id}` };
        },
        onClose: ({ instanceId }) => {
            panels.delete(instanceId);
            views.close(instanceId);
        },
    });
}

function drawings() {
    return readdirSync(DRAWINGS).filter((file) => file.endsWith(".svg"))
        .map((file) => readFileSync(new URL(file, DRAWINGS), "utf8").trim()).join("\n");
}

// How Copilot reads the rest of a run: its data tables, rather than GraphQL a repository at a time.
function readMore(id) {
    const study = `mod study moderne://changeset/${id}`;
    return [
        `Every repository the run changed, the files and the recipe that changed each: ${study} --data-table SourcesFileResults ` +
        `--sql "SELECT repositoryPath, count(*) AS files FROM data_table GROUP BY ALL". The SQL is DuckDB's, over data_table.`,
        `The run's other tables, such as what a Find recipe found, are named by its dataTables in GraphQL. ` +
        `${study} --data-table <name> --sql "DESCRIBE data_table" gives a table's columns.`,
        `${study} --patches writes every repository's whole patch under .moderne/run/${id}.`,
        "The moderne-changesets skill says more.",
    ];
}

// What the page says is open, kept to the shape and sizes it may have.
function selectionOf(text) {
    let value;
    try {
        value = JSON.parse(text);
    } catch {
        return null;
    }
    if (value === null || typeof value !== "object") {
        return null;
    }
    const str = (v, max = 300) => (typeof v === "string" && v.length <= max ? v : null);
    const run = value.run;
    if (!run) {
        return { run: null };
    }
    if (!ID.test(str(run.id) ?? "")) {
        return null;
    }
    return {
        organization: str(value.organization),
        run: { id: run.id, name: str(run.name, 1000), kind: str(run.kind), query: str(run.query, 1000), runs: Number.isInteger(run.runs) ? run.runs : 1 },
        group: str(value.group, 1000),
        repository: value.repository && str(value.repository.key) && str(value.repository.path)
            ? { key: value.repository.key, path: value.repository.path } : null,
    };
}

function body(req) {
    return new Promise((resolve, reject) => {
        let text = "";
        req.setEncoding("utf8");
        req.on("data", (chunk) => {
            text += chunk;
            if (text.length > SELECTION_CHARS) {
                req.destroy();
                reject(new Error("the selection is too long"));
            }
        });
        req.on("end", () => resolve(text));
        req.on("error", reject);
    });
}

function clipped(diff) {
    if (diff.length <= DIFF_CHARS) {
        return { diff };
    }
    const end = diff.lastIndexOf("\n", DIFF_CHARS);
    return { diff: diff.slice(0, end > 0 ? end + 1 : DIFF_CHARS), cut: true };
}

// Calls `each` on every item, at most READS_AT_ONCE at a time, and answers once all have.
async function inTurn(items, each) {
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            await each(items[next++]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, items.length) }, worker));
}
