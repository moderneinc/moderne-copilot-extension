// Not a test: a stand-in Code Genome Project and Moderne DX on loopback, so the unbox flow can be tried in
// Copilot against a real mod before CGP and DX serve it.
//
//   node test/stand-in.mjs [folder]
//   STAND_IN_DX=existing node test/stand-in.mjs [folder]
//
// It prints a CGP token, and the MODERNE_DX_CGP_URL to start Copilot with. Its CGP answers /dx/instance for that
// token with the DX "github", as CGP does: POST starts the customer's DX the first time, and GET only asks. The
// answer names the DX's admin user and a password made up at start. Its DX answers /cli/config and trades the
// token at /cli/token. It has no sign-in page, so it prints the token its store takes, to sign the CLI in with.
// The extension keeps a sign-in that works. Its /cli, which the extension runs only where there is no mod, is a
// script that only prints. It keeps the LSTs mod publishes to /lst/publish in the
// folder, as a Maven layout. Like DX, its store joins each repos.csv a CLI writes into the one it has. The rows of
// the organizations the file names in org1 replace theirs, and the other organizations' rows stay. A file with no
// org1 column replaces everything.
//
// By default the customer has no DX yet. POST starts one. It is STARTING, and one more of its steps, its machine,
// its name and its certificate, is done every STAND_IN_STEP_MS (default 8000). Then it is READY. Its store is
// empty. STAND_IN_DX plays another customer:
//
//   existing  The DX is READY already. Its store holds a repos.csv and a lock that list five repositories of
//             GitHub's github organization, as if mod had published them. They are written only into a folder
//             that has no repos.csv yet, so the organizations added later stay.
//   empty     The DX is READY already. Its store has no LSTs yet. Give it a folder with no repos.csv.
//   refuse    CGP can't start a DX here, so POST answers 503.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, normalize, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const mode = process.env.STAND_IN_DX ?? "";
if (!["", "existing", "empty", "refuse"].includes(mode)) {
    console.error("STAND_IN_DX is existing, empty or refuse. Leave it out for a customer with no DX yet.");
    process.exit(2);
}
const store = process.argv[2] ?? join(tmpdir(), `moderne-stand-in-${process.pid}`);
const sources = join(store, "io", "moderne", "organization", "sources");
const reposFile = join(sources, "repos", "1.0.0", "repos-1.0.0.csv");
const stepMs = Number(process.env.STAND_IN_STEP_MS || 8000);
const name = "github";
const cgpToken = `cgp_${randomBytes(16).toString("hex")}`;
const dxToken = `mat-${randomBytes(16).toString("hex")}`;
const admin = { name: "admin", password: randomBytes(12).toString("base64url") };
const steps = ["machine", "name", "certificate"];
// When POST started the customer's DX. One that was running already counts as started long ago.
let startedAt = mode === "existing" || mode === "empty" ? 0 : null;

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const json = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
};
const hash = (algorithm, bytes) => createHash(algorithm).update(bytes).digest("hex");

const dx = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/cli/config") {
        return json(res, 200, { authServerUrl: `http://127.0.0.1:${dxPort}/auth/` });
    }
    if (req.method === "POST" && url.pathname === "/cli/token") {
        return req.headers.authorization === `Bearer ${cgpToken}`
            ? json(res, 200, { token: dxToken })
            : json(res, 401, { problem: "That is not this DX's token." });
    }
    if (req.method === "GET" && url.pathname === "/cli") {
        res.writeHead(200, { "Content-Type": "text/x-shellscript" });
        return res.end(`#!/bin/sh\necho "The stand-in DX installs nothing. Put mod on the PATH, then unbox again."\n`);
    }
    if (url.pathname.startsWith("/lst/publish/")) {
        if (req.headers.authorization !== `Bearer ${dxToken}`) {
            return json(res, 401, { problem: "Sign in first." });
        }
        return publish(req, res, url.pathname.slice("/lst/publish/".length));
    }
    res.writeHead(404).end();
});

// A Maven-layout store, answering what mod's maven destination asks: HEAD and PUT of LST jars, ranged GET and
// PUT of the two csv files, with the content's MD5 as the ETag. A repos.csv written is joined into the one kept.
async function publish(req, res, path) {
    const file = normalize(join(store, decodeURIComponent(path)));
    if (!file.startsWith(store + sep) || !/(-ast\.jar|\.csv)$/.test(file)) {
        return json(res, 400, { problem: "Not a path this store keeps." });
    }
    if (req.method === "PUT") {
        mkdirSync(dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await pipeline(req, createWriteStream(tmp));
        if (file === reposFile && existsSync(reposFile)) {
            writeFileSync(tmp, joined(readFileSync(reposFile, "utf8"), readFileSync(tmp, "utf8")));
        }
        renameSync(tmp, file);
        console.log(`stored ${path} (${statSync(file).size} bytes)`);
        res.writeHead(201).end();
        return;
    }
    let size;
    try {
        size = statSync(file).size;
    } catch {
        res.writeHead(404).end();
        return;
    }
    const bytes = readFileSync(file);
    const md5 = hash("md5", bytes);
    const headers = { ETag: `"${md5}"`, "X-Checksum-Md5": md5, "X-Checksum-Sha1": hash("sha1", bytes), "Accept-Ranges": "bytes" };
    if (req.method === "HEAD") {
        res.writeHead(200, { ...headers, "Content-Length": size }).end();
        return;
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (range && size > 0) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
        createReadStream(file, { start, end }).pipe(res);
        return;
    }
    res.writeHead(200, { ...headers, "Content-Length": size });
    createReadStream(file).pipe(res);
}

// What the store keeps when a CLI writes `written` over `had`, as DX joins them. The written rows replace the rows of
// the organizations they name in org1, and the other organizations' rows stay. The columns are both files'.
// Written with no org1 column, the file replaces everything.
function joined(had, written) {
    const [writtenHeader = [], ...writtenRows] = parseCsv(written);
    const [hadHeader = [], ...hadRows] = parseCsv(had);
    const org1 = writtenHeader.indexOf("org1");
    if (org1 < 0) {
        return written;
    }
    const replaced = new Set(writtenRows.map((row) => row[org1] ?? ""));
    const kept = hadRows.filter((row) => !replaced.has(row[hadHeader.indexOf("org1")] ?? ""));
    const header = [...hadHeader, ...writtenHeader.filter((column) => !hadHeader.includes(column))];
    const rowOf = (row, columns) => header.map((column) => row[columns.indexOf(column)] ?? "");
    return [header, ...kept.map((row) => rowOf(row, hadHeader)), ...writtenRows.map((row) => rowOf(row, writtenHeader))]
        .map((row) => row.map((field) => (/[",\r\n]/.test(field) ? `"${field.replace(/"/g, '""')}"` : field)).join(","))
        .join("\n") + "\n";
}

// RFC 4180: commas, quotes doubled inside quoted fields, and CRLF or LF line ends. Blank lines are dropped.
function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c !== '"') {
                field += c;
            } else if (text[i + 1] === '"') {
                field += '"';
                i++;
            } else {
                quoted = false;
            }
        } else if (c === '"') {
            quoted = true;
        } else if (c === ",") {
            row.push(field);
            field = "";
        } else if (c === "\n" || c === "\r") {
            if (c === "\r" && text[i + 1] === "\n") {
                i++;
            }
            row.push(field);
            rows.push(row);
            row = [];
            field = "";
        } else {
            field += c;
        }
    }
    if (field || row.length) {
        row.push(field);
        rows.push(row);
    }
    return rows.filter((r) => r.length > 1 || r[0] !== "");
}

const dxPort = await listen(dx);
const dxUrl = `http://127.0.0.1:${dxPort}`;

// CGP, as it answers about the customer's DX. POST starts one for a customer who has none, unless it can't.
const cgp = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${cgpToken}`) {
        return json(res, 401, { problem: "The stand-in knows only the token it printed." });
    }
    if (!["GET", "POST"].includes(req.method) || req.url !== "/dx/instance") {
        return json(res, 404, { problem: "No such route." });
    }
    if (startedAt === null) {
        if (req.method === "GET") {
            return json(res, 404, { problem: `There is no Moderne DX for ${name} yet.` });
        }
        if (mode === "refuse") {
            return json(res, 503, { problem: "CGP can't start a Moderne DX on this server yet. Ask Moderne to start one." });
        }
        startedAt = Date.now();
        console.log(`CGP started the DX "${name}". It is ready ${steps.length * stepMs / 1000} seconds from now.`);
        return json(res, 202, instance());
    }
    json(res, 200, instance());
});
const cgpPort = await listen(cgp);

// The DX as CGP answers it, with one more step done every stepMs after POST started it.
function instance() {
    const done = Math.min(steps.length, Math.floor((Date.now() - startedAt) / stepMs));
    return {
        name,
        url: dxUrl,
        api: dxUrl,
        state: done === steps.length ? "READY" : "STARTING",
        steps: steps.map((id, i) => ({ id, state: i < done ? "DONE" : i === done ? "RUNNING" : "WAITING" })),
        admin,
    };
}

// What mod publish leaves in a store: repos.csv, and a lock whose first line names the ETag of the repos.csv it
// was published from. The LST jars the lock names are left out, since nothing reads them here.
const SEEDED = [["gitignore", "main"], ["linguist", "main"], ["markup", "master"], ["docs", "main"], ["codeql", "main"]];
function seed() {
    if (existsSync(reposFile)) {
        return false;
    }
    const rows = SEEDED.map(([repo, branch]) => [`https://github.com/github/${repo}.git`, branch, "github.com", `github/${repo}`, "github"]);
    const repos = ["cloneUrl,branch,origin,path,org1", ...rows.map((row) => row.join(","))].join("\n") + "\n";
    const version = "20261130120000000";
    const lock = [
        `# @reposCsvEtag "${hash("md5", repos)}"`,
        "cloneUrl,branch,origin,path,org1,changeset,publishUri,published,buildDurationSeconds,cliVersion,reproducible",
        ...rows.map((row) => {
            const [, , , path] = row;
            const repo = path.split("/")[1];
            return [...row, hash("sha1", path), `${dxUrl}/lst/publish/${path}/${version}/${repo}-${version}-ast.jar`,
                "2026-11-30T12:00:00Z", "30", "4.15.0", "true"].join(",");
        }),
    ].join("\n") + "\n";
    const lockFile = join(sources, "repos-lock", "1.0.0", "repos-lock-1.0.0.csv");
    mkdirSync(dirname(reposFile), { recursive: true });
    mkdirSync(dirname(lockFile), { recursive: true });
    writeFileSync(reposFile, repos);
    writeFileSync(lockFile, lock);
    return true;
}

mkdirSync(store, { recursive: true });
const seeded = mode === "existing" && seed();
const holds = seeded ? `Its store lists ${SEEDED.length} repositories of the github organization.`
    : existsSync(reposFile) ? "Its store keeps the repos.csv it had." : "Its store has no LSTs yet.";
console.log(`CGP token:            ${cgpToken}`);
console.log(`MODERNE_DX_CGP_URL=   http://127.0.0.1:${cgpPort}`);
console.log(`DX:                   ${dxUrl}`);
console.log(`CLI token:            ${dxToken}`);
console.log(`LSTs are kept in      ${store}`);
console.log(mode === "refuse" ? "CGP can't start a DX here, so POST /dx/instance answers 503."
    : mode === "" ? `The customer has no DX yet. POST /dx/instance starts "${name}", which is ready ` +
        `${steps.length * stepMs / 1000} seconds later. ${holds}`
    : `The DX "${name}" is already running. ${holds}`);
