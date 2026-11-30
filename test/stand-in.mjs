// Not a test: a stand-in Code Genome Project and Moderne DX on loopback, so the unbox flow can be tried in
// Copilot against a real mod before CGP and DX serve it.
//
//   node test/stand-in.mjs [folder]
//   STAND_IN_DX=empty node test/stand-in.mjs [folder]
//
// It prints a CGP token, and the MODERNE_DX_CGP_URL to start Copilot with. Its CGP answers GET /dx/instance for
// that token with the DX "github", which staff started ahead of time. Its DX answers /cli/config and trades the
// token at /cli/token. The extension points the mod on the machine at it. Its /cli, which the extension runs only
// where there is no mod, is a script that only prints. It keeps the LSTs mod publishes to /lst/publish in the
// folder, as a Maven layout.
//
// By default the DX is READY. Its store already holds a repos.csv and a lock that list five repositories of
// GitHub's github organization, as if mod had published them. They are written only into a folder that has no
// repos.csv yet, so the organizations added later stay. STAND_IN_DX plays another customer:
//
//   empty     The DX is READY. Its store has no LSTs yet. Give it a folder with no repos.csv.
//   starting  Staff started the DX only just now, so its store is empty too. CGP says STARTING. It reports one
//             more step done every STAND_IN_STEP_MS (default 8000), counted from the first time it is asked.
//             Then it says READY.
//   none      The customer has no DX yet, so CGP answers 404.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, normalize, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const mode = process.env.STAND_IN_DX ?? "";
if (!["", "empty", "starting", "none"].includes(mode)) {
    console.error("STAND_IN_DX is empty, starting or none. Leave it out for a DX with LSTs in its store.");
    process.exit(2);
}
const store = process.argv[2] ?? join(tmpdir(), `moderne-stand-in-${process.pid}`);
const sources = join(store, "io", "moderne", "organization", "sources");
const reposFile = join(sources, "repos", "1.0.0", "repos-1.0.0.csv");
const stepMs = Number(process.env.STAND_IN_STEP_MS || 8000);
const name = "github";
const cgpToken = `cgp_${randomBytes(16).toString("hex")}`;
const dxToken = `mat-${randomBytes(16).toString("hex")}`;
const steps = ["name", "certificate"];
let askedAt = null;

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
// PUT of the two csv files, with the content's MD5 as the ETag.
async function publish(req, res, path) {
    const file = normalize(join(store, decodeURIComponent(path)));
    if (!file.startsWith(store + sep) || !/(-ast\.jar|\.csv)$/.test(file)) {
        return json(res, 400, { problem: "Not a path this store keeps." });
    }
    if (req.method === "PUT") {
        mkdirSync(dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await pipeline(req, createWriteStream(tmp));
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

const dxPort = await listen(dx);
const dxUrl = `http://127.0.0.1:${dxPort}`;

// CGP, as it answers about a DX that staff started. It never hands one out.
const cgp = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${cgpToken}`) {
        return json(res, 401, { problem: "The stand-in knows only the token it printed." });
    }
    if (req.method !== "GET" || req.url !== "/dx/instance") {
        return json(res, 404, { problem: "No such route." });
    }
    if (mode === "none") {
        return json(res, 404, { problem: `There is no Moderne DX for ${name} yet. Ask Moderne to start one.` });
    }
    askedAt ??= Date.now();
    const done = mode === "starting" ? Math.min(steps.length, Math.floor((Date.now() - askedAt) / stepMs)) : steps.length;
    json(res, 200, {
        name,
        url: dxUrl,
        api: dxUrl,
        state: done === steps.length ? "READY" : "STARTING",
        steps: steps.map((id, i) => ({ id, state: i < done ? "DONE" : i === done ? "RUNNING" : "WAITING" })),
    });
});
const cgpPort = await listen(cgp);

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
const seeded = mode === "" && seed();
const holds = seeded ? `Its store lists ${SEEDED.length} repositories of the github organization.`
    : existsSync(reposFile) ? "Its store keeps the repos.csv it had." : "Its store has no LSTs yet.";
console.log(`CGP token:            ${cgpToken}`);
console.log(`MODERNE_DX_CGP_URL=   http://127.0.0.1:${cgpPort}`);
console.log(`DX:                   ${dxUrl}`);
console.log(`LSTs are kept in      ${store}`);
console.log(mode === "none" ? `The customer has no DX, so CGP answers 404.`
    : mode === "starting" ? `Staff started the DX "${name}" just now. It is ready ${steps.length * stepMs / 1000} seconds ` +
        `after Copilot first asks for it. ${holds}`
    : `The DX "${name}" is already running. ${holds}`);
