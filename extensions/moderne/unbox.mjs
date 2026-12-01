// Unboxes a Moderne: the moderne_unbox tool and the moderne-unbox canvas.
//
// The tool asks the user for their Code Genome Project token, in the host's own dialog or, where the host has
// none, in the canvas. The same field takes the address of a Moderne the user has. That skips CGP: the CLI is set up
// for it as below, and a Moderne whose installer names no LST store ends ready, with nothing to build. For a token,
// the tool asks CGP for the Moderne DX of that token. CGP starts one the first time a customer's
// token asks, or answers with the one they have. Then this follows the DX until it is ready and sets up the Moderne
// CLI for it. A mod already on this machine is used. Where there is none, DX's installer runs: `curl <url>/cli |
// bash`. A CLI with profiles keeps the DX in a profile of its own, which becomes the active one, so no other tenant
// is repointed. The CLI signs in with its own login, `mod config moderne login --device-code`, which makes a personal
// access token in the user's name. The canvas shows its code and opens its sign-in page. Each login makes a new
// token, so a CLI whose sign-in still works keeps it. Then the canvas asks which GitHub organization to build,
// saying what the DX's store has. Then it starts `mod publish --sync-csv github://github.com/<org> --organization
// <org> --code-graph` and opens the code graph canvas on it. The agent hears about each of those steps in a message,
// so it can talk to the user while they happen.
//
// Once the CLI is signed in to a Moderne this machine unboxed, calling the tool again needs no token and no CGP.
// It asks which organization to add, and builds it with the CLI's own token. Every organization builds in the
// same folder, since --sync-csv clones and deletes one repository at a time. DX keeps the other organizations'
// rows in its store's repos.csv, so --organization builds only the one added.
//
// The CGP token is only for CGP, and never reaches the agent. It is kept in the launch's file, which only its owner
// can read, until the DX is ready. People sign in to a DX that CGP starts now with their GitHub account. One it
// started before has an admin user. Its password stays in that file and the canvases.
//
// The canvas is served like the others: loopback, a random token at the start of each path, and a Host header
// that must name the server. It answers GET, and POST only for the user's answers, from its own page.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createCanvas } from "@github/copilot-sdk/extension";
import { cliHome, findMod, kill, log, openInBrowser, spawnMod } from "./host.mjs";

const PAGE = new URL("./unbox.html", import.meta.url);
const DRAWING = new URL("./assembling-m.js", import.meta.url);
const CANVAS_ID = "moderne-unbox";
const CODE_GRAPH_CANVAS_ID = "moderne-code-graph";
const READ_MS = Number(process.env.MODERNE_UNBOX_READ_MS) || 3_000; // the harness reads faster
const PEEK_MS = Number(process.env.MODERNE_UNBOX_PEEK_MS) || 5_000; // how long the tool waits on a running Moderne
const REQUEST_TIMEOUT_MS = 30_000;
const LAUNCH_TIMEOUT_MS = 30 * 60_000;
// The first run of mod downloads its distribution, some 400 MB, and its first sign-in syncs the recipe marketplace.
const INSTALL_TIMEOUT_MS = 20 * 60_000;
// Keycloak's device codes last 10 minutes, and mod ends its login once the code expires. This waits a minute more.
const SIGN_IN_TIMEOUT_MS = 11 * 60_000;
// How long DX's store may take to answer once DX is up, while its services start.
const STORE_TIMEOUT_MS = 10 * 60_000;
const ORGANIZATION = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const TOKEN = /^\S{8,512}$/;
// The list of repositories DX's store has LSTs for, where mod publish keeps it.
const REPOS_CSV = "lst/publish/io/moderne/organization/sources/repos/1.0.0/repos-1.0.0.csv";

// What the user sees while the DX comes up, in order. CGP reports the first three. The weights say how much of
// the M each step assembles, and `expected` how long it usually takes, in seconds, so the M keeps moving. A
// headline gets the DX's host and the step's own record.
const STEPS = [
    { id: "machine", headline: () => "Starting its machine", weight: 0.15, expected: 90 },
    { id: "name", headline: (host) => `Naming it ${host}`, weight: 0.07, expected: 10 },
    { id: "certificate", headline: () => "Getting its certificate", weight: 0.2, expected: 60 },
    { id: "start", headline: () => "Starting Moderne", weight: 0.3, expected: 120 },
    { id: "cli", headline: (host, step) => (step?.how === "point" ? `Pointing the Moderne CLI at ${host}`
        : `Installing the Moderne CLI from ${host}`), weight: 0.28, expected: 90 },
];
const CGP_STEPS = ["machine", "name", "certificate"];
// What the tool's answer says comes next, once it has a Moderne.
const NEXT = "The moderne-unbox canvas shows each step. You get a message as each finishes. You also get one when the user " +
    "needs to do something in the canvas. Tell the user what is happening. Don't wait in a loop.";

const cgpUrl = () => (process.env.MODERNE_DX_CGP_URL || "https://api.codegenomeproject.org").replace(/\/+$/, "");
const launchesDir = () => join(cliHome(), "dx");
const fileOf = (name) => join(launchesDir(), `${name}.json`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Something the user can act on, worded for them. Anything else that goes wrong is a bug, logged with its stack.
// `headline` replaces the canvas's headline, for an end that isn't Moderne failing.
export class UnboxError extends Error {
    constructor(message, headline = null) {
        super(message);
        this.headline = headline;
    }
}

/**
 * The moderne_unbox tool and the moderne-unbox canvas, for joinSession. `session` is read only once the
 * session has joined, since the tool and canvas are declared before it exists.
 */
export function unbox(getSession) {
    let launch = null; // this session's launch: its record, and what the page shows
    const panels = new Map(); // canvas instanceId -> true while open
    let view = null; // Promise<{ server, url }> of the canvas's server, while any panel shows it

    const session = () => getSession();
    const elicits = () => !!session()?.capabilities?.ui?.elicitation;
    // `signingIn` is the code and the page of a login waiting for the user.
    const newLaunch = (record = null) => ({ record, question: null, failure: null, signingIn: null, done: false });

    // --- what the page shows ---------------------------------------------------------------------

    function statusOf() {
        if (!launch) {
            return { phase: "waiting", headline: "Moderne", detail: "", progress: 0 };
        }
        const { record, question, failure } = launch;
        const host = record?.host ?? "";
        if (question) {
            return { phase: "asking", headline: question.headline, detail: host, progress: progressOf(record),
                question: publicQuestion(question), message: question.note };
        }
        if (failure) {
            return { phase: "failed", headline: failure.headline, detail: host, progress: progressOf(record), message: failure.message };
        }
        if (!record) {
            return { phase: "finding", headline: "Finding your Moderne", detail: "", progress: 0.02 };
        }
        if (launch.signingIn) {
            // The sign-in page's address stays in the extension, which opens it when the canvas asks.
            const { code } = launch.signingIn;
            return { phase: "signing-in", headline: code ? signInHeadline(record) : "Sign in with your browser", detail: host,
                progress: progressOf(record), code, admin: adminShown(record) };
        }
        const current = STEPS.find((step) => record.steps?.[step.id]?.state !== "DONE");
        if (!current) {
            // The admin's password goes only to this canvas's own page, which copies it for the user.
            return { phase: "ready", headline: "Moderne is ready", detail: host, progress: 1, url: record.url,
                signIn: record.signIn ?? null, admin: adminShown(record), via: record.via ?? "cgp" };
        }
        return { phase: "starting", headline: current.headline(host, record.steps?.[current.id]), detail: host,
            progress: progressOf(record) };
    }

    // How much of the M is assembled: each step done, in whatever order CGP finished them. The step the headline
    // shows, the first one not done, adds some more, which eases toward its end.
    function progressOf(record) {
        if (!record) {
            return 0;
        }
        const done = (step) => record.steps?.[step.id]?.state === "DONE";
        let progress = STEPS.filter(done).reduce((sum, step) => sum + step.weight, 0);
        const current = STEPS.find((step) => !done(step));
        if (current) {
            const since = Date.parse(record.steps?.[current.id]?.since ?? record.startedAt);
            const elapsed = Number.isFinite(since) ? (Date.now() - since) / 1000 : 0;
            progress += current.weight * 0.9 * (1 - Math.exp(-elapsed / current.expected));
        }
        return Math.min(0.99, progress);
    }

    // A question as the page may see it: no answer, no secret.
    const publicQuestion = ({ id, headline, text, fields, choices }) => ({ id, headline, text, fields, choices });

    // --- asking the user --------------------------------------------------------------------------

    // Asks in the canvas, which this opens. With `dialog`, it asks in the host's dialog instead where there is one;
    // only the tool's own questions use it, since the Copilot app can leave a dialog asked after the tool returned
    // unseen. `fields` are text inputs the user fills, with `value` filled in already, and `choices` the buttons
    // they pick from. In a dialog every field is required, since Accept picks the first choice and Decline or Cancel
    // dismisses it. `message` replaces the dialog's headline and text, and `note` says what was wrong with the last
    // answer. Answers with { field: value } and the choice's id, or null when they dismiss it.
    async function ask(question, { dialog = false } = {}) {
        if (dialog && elicits()) {
            const properties = {};
            for (const field of question.fields ?? []) {
                properties[field.id] = {
                    type: "string",
                    title: field.label,
                    description: field.description,
                    ...(field.value ? { default: field.value } : {}),
                    minLength: 1,
                };
            }
            const message = question.message ?? `${question.headline}\n\n${question.text}`;
            const answer = await session().ui.elicitation({
                message: question.note ? `${question.note}\n\n${message}` : message,
                requestedSchema: { type: "object", properties, required: Object.keys(properties) },
            });
            if (answer.action !== "accept") {
                return null;
            }
            return question.choices ? { ...answer.content, choice: question.choices[0].id } : { ...answer.content };
        }
        return new Promise((resolve) => {
            launch.question = { ...question, resolve };
            openCanvas();
        });
    }

    // The page's answer to the question it shows.
    function answer(body) {
        const question = launch?.question;
        if (!question || body?.id !== question.id) {
            return false;
        }
        launch.question = null;
        if (body.dismissed) {
            question.resolve(null);
            return true;
        }
        const values = {};
        for (const field of question.fields ?? []) {
            values[field.id] = String(body.values?.[field.id] ?? "");
        }
        if (question.choices) {
            values.choice = question.choices.some((c) => c.id === body.choice) ? body.choice : null;
        }
        question.resolve(values);
        return true;
    }

    // Asks a question with a GitHub organization in it, and again while the answer doesn't name one. `dialog` is as
    // for ask(). Answers the organization, or null for none: Decline or Cancel in a dialog, Not now in the canvas.
    async function askOrganization(question, { dialog = false } = {}) {
        for (let attempt = 1; ; attempt++) {
            const asked = await ask({ ...question, id: attempt === 1 ? question.id : `${question.id}-${attempt}` }, { dialog });
            if (!asked || (question.choices && asked.choice !== question.choices[0].id)) {
                return null;
            }
            const org = String(asked.organization ?? "").trim();
            if (ORGANIZATION.test(org)) {
                return org;
            }
            question = {
                ...question,
                note: org ? `"${org}" is not the name of a GitHub organization.` : "Type the name of a GitHub organization.",
                fields: question.fields.map((field) => (field.id === "organization" ? { ...field, value: org } : field)),
            };
        }
    }

    // --- the tool ---------------------------------------------------------------------------------

    const tool = {
        name: "moderne_unbox",
        description: "Unbox a Moderne for a GitHub organization. It finds the user's Moderne DX by their Code Genome Project " +
            "token, sets up the Moderne CLI for it, and builds the organization's LSTs on this machine. Call it again " +
            "to add another GitHub organization to that Moderne. It asks the user for the token and the organization itself, " +
            "so never ask for the token in the conversation. The moderne-unbox canvas shows Moderne coming up. You get a " +
            "message as each step finishes.",
        parameters: {
            type: "object",
            properties: {
                organization: {
                    type: "string",
                    description: "The GitHub organization on github.com whose repositories to build, such as spring-petclinic. " +
                        "Leave it out to ask the user.",
                },
            },
        },
        handler: (args) => start(args ?? {}),
    };

    async function start({ organization }) {
        if (launch?.question) {
            openCanvas();
            return "The moderne-unbox canvas is waiting for the user's answer.";
        }
        if (launch && !launch.failure && !launch.done) {
            const host = launch.record?.host;
            return host
                ? `Moderne ${host} is already coming up. The moderne-unbox canvas shows it.`
                : "A Moderne is already being unboxed. The moderne-unbox canvas shows it.";
        }
        const given = String(organization ?? "").trim();
        if (given && !ORGANIZATION.test(given)) {
            return failure("Couldn't unbox Moderne", `"${given}" is not the name of a GitHub organization, such as spring-petclinic.`);
        }
        launch = newLaunch();
        const known = await signedIn().catch((e) => {
            log(`could not tell which Moderne the CLI is signed in to: ${e.stack || e}`);
            return null;
        });
        if (known && building(known.record)) {
            launch.record = known.record;
            launch.done = true;
            return stillBuilding(known.record);
        }
        const work = known ? () => addAgain(known, given) : () => unboxNow(given);
        if (elicits()) {
            return await work();
        }
        // With no dialogs, the canvas asks. The tool can't wait that long, so the rest happens as the user answers.
        work().then((said) => tell(typeof said === "string" ? said : said.textResultForLlm),
            (e) => log(`could not unbox: ${e.stack || e}`));
        return known
            ? `The moderne-unbox canvas asks the user which GitHub organization to add to Moderne at ${known.record.url}. ` +
              "Tell them to answer it there. You get a message once the build starts."
            : "The moderne-unbox canvas is open and asks the user for their Code Genome Project token. Tell them to answer " +
              "it there. You get a message once they answer.";
    }

    // Asks for a Code Genome Project token or the address of a Moderne the user has. A token finds its DX at CGP. The
    // rest follows in the background. Answers in words for the agent.
    async function unboxNow(given) {
        try {
            const asked = await askStart();
            if (!asked) {
                launch = null;
                return "The user closed the dialog, so nothing was started.";
            }
            openCanvas();
            if (asked.url) {
                return connectNow(asked.url, given);
            }
            const token = asked.token;
            const instance = await find(token);
            // One file for each Moderne. A Moderne this machine built before keeps what it built.
            const before = readLaunch(fileOf(instance.name));
            if (before && building(before)) {
                launch.record = before;
                launch.done = true;
                return stillBuilding(before);
            }
            const record = {
                ...before,
                name: instance.name,
                host: hostOf(instance.url),
                url: instance.url,
                api: instance.api,
                state: instance.state,
                copilotSession: session()?.sessionId ?? null,
                startedAt: new Date().toISOString(),
                cgpToken: token,
                via: "cgp",
                workingSet: before?.workingSet ?? join(homedir(), "moderne", instance.name),
                organizations: before?.organizations ?? [],
                signIn: signInFrom(instance.signIn) ?? before?.signIn,
                admin: adminOf(instance.admin) ?? before?.admin,
                steps: stepsOf(instance, {}),
            };
            launch.record = record;
            save(record);
            follow(record, given).catch((e) => fail("Moderne did not start", e));
            const now = record.state === "READY" ? "is already running." : "is starting. It can take a few minutes.";
            return `Moderne at ${record.url} ${now} Next the Moderne CLI on this machine is set up for it. ${NEXT}`;
        } catch (e) {
            return failedNow("Couldn't unbox Moderne", e);
        }
    }

    // The first question, asked again with a note until the answer is a token or an address. Answers { token } or { url },
    // or null when the user closes it.
    async function askStart() {
        let note;
        for (let attempt = 1; ; attempt++) {
            const asked = await ask({
                id: attempt === 1 ? "start" : `start-${attempt}`,
                headline: "Unbox Moderne",
                text: "Use the Code Genome Project token Moderne gave you, or the address of your Moderne.",
                note,
                fields: [{ id: "token", label: "Code Genome Project token or Moderne address", example: "cgp_… or acme.moderne.io",
                    description: "A token starts with cgp_. An address looks like acme.moderne.io." }],
            }, { dialog: true });
            if (!asked) {
                return null;
            }
            const answer = tokenOrAddress(asked.token);
            if (answer) {
                return answer;
            }
            note = "That is not a Code Genome Project token or a Moderne address.";
        }
    }

    // A Moderne the user has, at the address they gave. CGP isn't asked. A launch this machine made for that address
    // before keeps its name and what it built.
    function connectNow(url, given) {
        const host = hostOf(url);
        const before = launches().find((r) => r.host === host);
        if (before && building(before)) {
            launch.record = before;
            launch.done = true;
            return stillBuilding(before);
        }
        const name = before?.name ?? nameOf(host);
        const now = new Date().toISOString();
        const record = {
            ...before,
            name,
            host,
            url,
            state: "READY",
            via: "address",
            copilotSession: session()?.sessionId ?? null,
            startedAt: now,
            workingSet: before?.workingSet ?? join(homedir(), "moderne", name),
            organizations: before?.organizations ?? [],
            store: undefined, // read again from its installer
            // It is up already, so only the CLI's step is left.
            steps: Object.fromEntries(["machine", "name", "certificate", "start"].map((id) => [id, { state: "DONE", since: now }])),
        };
        launch.record = record;
        save(record);
        follow(record, given).catch((e) => fail("The Moderne CLI is not set up", e));
        return `Next the Moderne CLI on this machine is set up for Moderne at ${url}. ${NEXT}`;
    }

    // Called again for a Moderne this machine unboxed, with the CLI signed in to it. No token, and no CGP. A sign-in that
    // no longer works signs in again in the background, and the canvas asks the question after it. A build makes the
    // DX's profile the active one again, where the user has made another active since.
    async function addAgain({ record, token, profiles }, given) {
        launch.record = record;
        if (record.store === false) {
            launch.done = true;
            return `Moderne at ${record.url} keeps no LSTs from this machine, so there is no organization to add.`;
        }
        try {
            const listing = await readStore(record.api, token, AbortSignal.timeout(PEEK_MS));
            if (listing?.status === 403) {
                throw noPublish(record);
            }
            if (listing?.status === 401) {
                setUpAndBuild(record, given).catch((e) => fail("The build did not start", e));
                return `The Moderne CLI's sign-in to ${record.host} no longer works, so it signs in again. The moderne-unbox ` +
                    "canvas shows it. You get a message when the user needs to do something there.";
            }
            const stored = listing?.organizations ?? null;
            const mcp = await bindMcp(record, token);
            const org = await askOrganization(organizationQuestion(record, stored, given), { dialog: true });
            if (!org) {
                launch.done = true;
                return `The user chose not to add a GitHub organization to Moderne at ${record.url} now, so nothing was built.${mcp}`;
            }
            const holds = stored === null ? "" : stored.length ? `Moderne at ${record.url} already has LSTs for ${listed(stored)}. `
                : `Moderne at ${record.url} has no LSTs yet. `;
            const active = await makeActive(record, profiles) ? `The Moderne CLI's active profile is now ${record.profile}. ` : "";
            return holds + active + await startBuild(record, org, token) + mcp;
        } catch (e) {
            return failedNow("Couldn't add the organization", e, "The build did not start");
        }
    }

    // Points Copilot's hosted Moderne MCP server at this tenant, with the CLI's token, so the agent's MCP calls reach the
    // Moderne the CLI works with. The live session restarts what changed. Answers a sentence for the agent where it
    // couldn't, else "". The token never goes into it.
    async function bindMcp(record, token) {
        const url = `${record.api ?? defaultApi(record.url)}/mcp`;
        let changed;
        try {
            changed = bindMcpConfig(url, token);
        } catch (e) {
            log(`could not bind Copilot's Moderne MCP server: ${e.message}`);
            return ` Copilot's MCP configuration could not be read, so its Moderne MCP server was left as it was.`;
        }
        try {
            for (const { name, config, added } of changed) {
                await session().rpc.mcp[added ? "startServer" : "restartServer"]({ serverName: name, config });
            }
            return "";
        } catch (e) {
            log(`could not restart the Moderne MCP server in this session: ${e.message}`);
            return ` Start a new Copilot session to use the Moderne MCP server at ${hostOf(url)}.`;
        }
    }

    // Makes the launch's profile the active one where it isn't, so the commands the agent gets reach this DX. Answers
    // whether it did.
    async function makeActive(record, profiles) {
        if (!profiles || !record.profile || profiles.some((p) => p.active && p.name === record.profile)) {
            return false;
        }
        await runOrStop(findMod(), ["config", "profiles", "use", record.profile], join(launchesDir(), `${record.name}-install.log`),
            `The Moderne CLI could not make ${record.profile} its active profile.`);
        return true;
    }

    // --- CGP --------------------------------------------------------------------------------------

    // What CGP answers about the token's DX at /dx/instance. POST starts one for a customer who has none, and GET
    // only asks.
    async function askCgp(token, method = "GET") {
        let response;
        try {
            response = await fetch(`${cgpUrl()}/dx/instance`, {
                method,
                headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        } catch (e) {
            throw new UnboxError(`The Code Genome Project did not answer: ${e.cause?.message ?? e.message}`);
        }
        let body = null;
        try {
            body = await response.json();
        } catch {
            // not JSON
        }
        return { status: response.status, body };
    }

    // The token's DX: the one the customer has, or one CGP starts for them now, which it answers with 202. CGP answers
    // 503 when it can't start one.
    async function find(token) {
        const { status, body } = await askCgp(token, "POST");
        if (status !== 200 && status !== 202) {
            throw refused(status, body);
        }
        return instanceOf(body);
    }

    // CGP won't go on. Its `problem` is worded for the user, such as why it can't start a DX, so it is passed on as is.
    function refused(status, body) {
        if (status === 401) {
            return new UnboxError("The Code Genome Project did not accept that token. Check it with Moderne.");
        }
        if (status === 403) {
            return new UnboxError(body?.problem ?? "That is not a customer's token. Ask Moderne for a customer token.");
        }
        return new UnboxError(body?.problem ?? `The Code Genome Project answered ${status}.`);
    }

    // The DX in CGP's answer, which must be named. A DX that FAILED, or a step CGP could not finish, ends the launch,
    // with CGP's problem.
    function instanceOf(body) {
        const name = String(body?.name ?? "");
        const url = String(body?.url ?? "");
        const api = String(body?.api ?? "");
        if (!NAME.test(name) || !/^https?:\/\/[^/\s]+$/.test(url) || !/^https?:\/\/[^/\s]+$/.test(api)) {
            throw new UnboxError("The Code Genome Project answered with a Moderne it did not name.");
        }
        if (body.state === "FAILED" || (Array.isArray(body.steps) && body.steps.some((step) => step?.state === "FAILED"))) {
            throw new UnboxError(body.problem ?? `${hostOf(url)} did not come up. Ask Moderne to look at ${name}.`);
        }
        return body;
    }

    // CGP's steps merged into what the record had, each keeping when it started. A DX that is READY has done all of
    // CGP's. So has one whose answer leaves a step out, such as the machine of a DX that CGP didn't start.
    function stepsOf(instance, before) {
        const steps = { ...before };
        const now = new Date().toISOString();
        const reported = new Map((instance.steps ?? []).map((step) => [step?.id, step?.state]));
        for (const id of CGP_STEPS) {
            const state = instance.state === "READY" || !reported.has(id) ? "DONE" : String(reported.get(id));
            const was = steps[id];
            if (was?.state !== state) {
                steps[id] = { state, since: state === "RUNNING" || !was ? now : was.since };
            }
        }
        const running = STEPS.find((step) => steps[step.id]?.state !== "DONE");
        if (running && !steps[running.id]) {
            steps[running.id] = { state: "RUNNING", since: now };
        }
        return steps;
    }

    // --- DX ---------------------------------------------------------------------------------------

    // What DX's store lists for the CLI's token, once it answers in a way that says whether the token works: 200 or 404,
    // 401 or 403. Its services may still be starting, so anything else is asked again.
    async function untilListed(record, token) {
        const until = Date.now() + STORE_TIMEOUT_MS;
        for (;;) {
            const listing = await readStore(record.api, token, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
            if (listing && [200, 401, 403, 404].includes(listing.status)) {
                return listing;
            }
            if (Date.now() > until) {
                throw new UnboxError(`${record.host} did not answer for its LSTs within ${STORE_TIMEOUT_MS / 60_000} minutes. ` +
                    `Ask Moderne to look at ${record.name}.`);
            }
            await sleep(READ_MS);
        }
    }

    // DX is up once its gateway answers /cli/config, which needs no sign-in.
    async function untilUp(record, until) {
        for (;;) {
            try {
                const response = await fetch(`${record.api}/cli/config`, { signal: AbortSignal.timeout(10_000), redirect: "manual" });
                if (response.ok) {
                    return;
                }
            } catch {
                // not answering yet, or its certificate is not served yet
            }
            if (Date.now() > until) {
                throw new UnboxError(`${record.host} did not answer within ${LAUNCH_TIMEOUT_MS / 60_000} minutes. Ask Moderne to look at ${record.name}.`);
            }
            await sleep(READ_MS);
        }
    }

    // --- following the launch ---------------------------------------------------------------------

    // Follows the DX until it is ready, then sets up the Moderne CLI for it and builds what the user picks. `given` is
    // the organization the agent named, which the question fills in.
    async function follow(record, given = "") {
        if (record.via === "address") {
            // A Moderne the user has is up already. Its installer says whether it keeps LSTs this machine builds.
            if (record.store === undefined) {
                await findStore(record);
            }
            return setUpAndBuild(record, given);
        }
        const until = Date.parse(record.startedAt) + LAUNCH_TIMEOUT_MS;
        // CGP's part: the DX's machine, its name and its certificate, then DX calling CGP. Only READY says all of it,
        // since a DX that hasn't called lately stays STARTING with its steps done. GET asks without starting anything.
        while (record.state !== "READY" && record.steps.start?.state !== "DONE") {
            if (Date.now() > until) {
                throw new UnboxError(`${record.host} did not come up within ${LAUNCH_TIMEOUT_MS / 60_000} minutes. Ask Moderne to look at ${record.name}.`);
            }
            await sleep(READ_MS);
            let answered;
            try {
                answered = await askCgp(record.cgpToken);
            } catch (e) {
                log(`CGP did not answer for ${record.name}: ${e.message}`);
                continue;
            }
            const { status, body } = answered;
            if (status === 401 || status === 403 || status === 404 || status === 409) {
                throw refused(status, body);
            }
            if (status !== 200 && status !== 202) {
                log(`CGP answered ${status} for ${record.name}`);
                continue;
            }
            const instance = instanceOf(body);
            record.steps = stepsOf(instance, record.steps);
            record.state = instance.state;
            record.signIn = signInFrom(instance.signIn) ?? record.signIn;
            record.admin = adminOf(instance.admin) ?? record.admin;
            save(record);
        }
        // The CGP token was only for CGP.
        delete record.cgpToken;
        save(record);
        // CGP has set up its name and certificate by now. Asking for it sooner would leave a resolver holding the
        // answer that it has none.
        await mark(record, "start", () => untilUp(record, until));
        await setUpAndBuild(record, given);
    }

    // Sets up the Moderne CLI for the DX. Then the canvas asks which organization to build, and it builds. A CLI set up
    // before is set up again, since its sign-in no longer works. A Moderne that keeps no LSTs from this machine ends
    // here, ready.
    async function setUpAndBuild(record, given) {
        const { token, stored } = record.steps.cli?.state === "DONE" ? await setUpCli(record)
            : await mark(record, "cli", () => setUpCli(record));
        // The web page's sign-in is only told for a DX that CGP answered for.
        const webSignIn = record.via === "address" ? "" : ` ${signInOf(record)}`;
        const mcp = await bindMcp(record, token);
        if (record.store === false) {
            launch.done = true;
            tell(`Moderne is ready at ${record.url}. ${cliNow(record)} It keeps no LSTs from this machine, so nothing is built ` +
                `here. The moderne-unbox canvas offers to open it.${mcp}`);
            return;
        }
        const holds = stored.length ? `It has LSTs for ${listed(stored)}.` : "It has no LSTs yet.";
        tell(`Moderne is up at ${record.url}. ${holds} ${cliNow(record)}${webSignIn}${mcp} The moderne-unbox canvas asks ` +
            `which GitHub organization ${stored.length ? "to add" : "to build"}. Tell the user to answer it there.`);
        const org = await askOrganization(organizationQuestion(record, stored, given));
        if (!org) {
            launch.done = true;
            tell("The user chose not to build a GitHub organization, so no build started. To add one, call moderne_unbox again.");
            return;
        }
        tell(await startBuild(record, org, token));
    }

    // Runs one of this extension's own steps, marking it running and then done. The work may note more on the step.
    async function mark(record, id, work) {
        if (record.steps[id]?.state === "DONE") {
            return undefined;
        }
        record.steps[id] = { state: "RUNNING", since: new Date().toISOString() };
        save(record);
        const result = await work();
        record.steps[id] = { ...record.steps[id], state: "DONE" };
        save(record);
        return result;
    }

    // Sets up the Moderne CLI for the DX: installed, pointed at it and signed in, with the DX's store as where its LSTs
    // go. Each login makes a new personal access token, so a CLI already pointed at the DX keeps its sign-in while the
    // store takes it. The step notes whether mod was installed. Answers the CLI's token and what the store lists.
    async function setUpCli(record) {
        const logFile = join(launchesDir(), `${record.name}-install.log`);
        writeFileSync(logFile, "", { mode: 0o600 });
        let mod = findMod();
        record.steps.cli = { ...record.steps.cli, how: mod ? "point" : "install" };
        save(record);
        if (!mod) {
            await runInstaller(record, logFile);
            mod = findMod();
            if (!mod) {
                throw new UnboxError(`curl -fsSL ${record.url}/cli | bash installed no mod. Its log is ${logFile}.`);
            }
        }
        // A CLI with profiles keeps this DX in a profile of its own, so no other tenant is repointed. An older CLI is
        // asked whether to switch.
        const profiles = await listProfiles(mod);
        let tenant;
        if (profiles) {
            tenant = (await useProfile(mod, record, profiles, logFile)).tenant;
        } else {
            delete record.profile;
            tenant = await tenantOf(mod);
            if (tenant && !isTenant(record, tenant)) {
                await askToSwitch(record, tenant);
            }
        }
        const here = !!tenant && isTenant(record, tenant);
        // 401 is a token that expired or was revoked. A CLI with no token, or pointed elsewhere, signs in too. A store
        // says whether the token works. With none, the tenant's GraphQL API does.
        const check = record.store === false ? () => checkSignIn(mod, record) : (t) => untilListed(record, t);
        let token = here ? await tenantToken(record.profile).catch(() => null) : null;
        let listing = token ? await check(token) : null;
        if (!listing || listing.status === 401) {
            // The CLI guesses the auth server of a host under moderne.io, and its realm is wrong for a DX that CGP
            // starts. So edit names the one DX names. A profile pointed here before, with another, is pointed again.
            // That drops its token, which is why it waits until the CLI signs in anyway.
            const auth = await authServerOf(record);
            const saved = here && auth ? await savedAuthServer(mod, record.profile) : null;
            if (!here || (auth && trimmed(saved) !== trimmed(auth))) {
                // The CLI finds the API at api.<host>. The installer of a DX at an address may name another.
                const api = record.via === "address" && record.api && record.api !== defaultApi(record.url) ? ["--api", record.api] : [];
                await runOrStop(mod, ["config", "moderne", "edit", record.url, ...api, ...(auth ? ["--auth-server-url", auth] : [])],
                    logFile, `The Moderne CLI could not point at ${record.host}.`, record.profile);
            }
            await login(mod, record, logFile);
            token = await tenantToken(record.profile);
            listing = await check(token);
            if (listing.status === 401) {
                throw new UnboxError(`${record.host} did not take the token the Moderne CLI made when the user signed in. ` +
                    `Ask Moderne to look at ${record.name}.`, "The Moderne CLI did not sign in");
            }
        }
        if (listing.status === 403) {
            throw noPublish(record);
        }
        if (record.store !== false) {
            await addStore(mod, record, logFile);
        }
        return { token, stored: listing.organizations };
    }

    // The profile this DX's settings go in, made the active profile unless it is already. It is a profile whose tenant is
    // the DX, else the active profile while it has no tenant, else one named after the DX's host as DX's installer names
    // it. A profile of a Moderne App isn't used. The launch's file and its cli step keep the name.
    async function useProfile(mod, record, profiles, logFile) {
        const ours = (p) => !p.app && !!p.tenant && isTenant(record, p.tenant);
        const active = profiles.find((p) => p.active);
        const named = profileNameOf(record);
        let chosen = (active && ours(active) ? active : profiles.find(ours)) ?? (active && !active.tenant ? active : null) ??
            profiles.find((p) => p.name === named);
        if (!chosen) {
            await runOrStop(mod, ["config", "profiles", "create", named], logFile, `The Moderne CLI could not make the profile ${named}.`);
            chosen = { name: named, active: false, tenant: null };
        }
        if (!chosen.active) {
            await runOrStop(mod, ["config", "profiles", "use", chosen.name], logFile,
                `The Moderne CLI could not make ${chosen.name} its active profile.`);
        }
        record.profile = chosen.name;
        record.steps.cli = { ...record.steps.cli, profile: chosen.name, madeActive: !chosen.active };
        save(record);
        return chosen;
    }

    // The CLI is signed in to another Moderne, so the canvas asks whether to point it at this one. Only a CLI with no
    // profiles asks this.
    async function askToSwitch(record, tenant) {
        tell(`The moderne-unbox canvas asks the user whether the Moderne CLI should use ${record.host} instead of ` +
            `${hostOf(tenant)}. Tell them to answer it there. Moderne waits for the answer.`);
        const asked = await ask({
            id: "tenant",
            headline: `Point the Moderne CLI at ${record.host}?`,
            text: `It is signed in to ${tenant} now.`,
            choices: [{ id: "yes", label: `Use ${record.host}` }, { id: "no", label: `Keep ${hostOf(tenant)}` }],
        });
        if (asked?.choice !== "yes") {
            throw new UnboxError(`The Moderne CLI stays signed in to ${tenant}. ${record.host} is up, so the user can run ` +
                `curl -fsSL ${record.url}/cli | bash later to use it.`, "The Moderne CLI stays as it was");
        }
    }

    // `mod login`, run with no terminal. mod opens the sign-in page in the browser itself, and prints it in case none
    // opened. A mod from before that refuses at once for want of a terminal, so `mod login --device-code` runs instead.
    // It prints a page to open and a code to enter there. The canvas shows the page and any code, and the agent asks
    // the user to sign in. Once they have, mod makes a personal access token in their name and syncs the recipe
    // marketplace. Anything but exit 0 ends the launch with what mod said.
    async function login(mod, record, logFile) {
        let { ended, output } = await runLogin(mod, record, logFile, false);
        if (ended.code !== 0 && /There is no terminal on which to complete the browser-based login flow/.test(output)) {
            ({ ended, output } = await runLogin(mod, record, logFile, true));
        }
        if (ended.code !== 0) {
            const said = ended.error ?? failureOf(output);
            throw new UnboxError(`The Moderne CLI did not sign in to ${record.host}` + (ended.timedOut
                ? ` within ${ended.timedOut} minutes.` : `.${said ? ` It said: ${said}` : ""}`) + ` Its log is ${logFile}.`,
            "The Moderne CLI did not sign in");
        }
    }

    // One `mod login`: in the browser, or with `deviceCode`. Answers how it ended and what it printed.
    async function runLogin(mod, record, logFile, deviceCode) {
        const args = ["login", "-y", ...(deviceCode ? ["--device-code"] : [])];
        appendFileSync(logFile, `$ ${record.profile ? `MODERNE_PROFILE=${record.profile} ` : ""}mod ${args.join(" ")}\n`);
        log(`signing the Moderne CLI in to ${record.url}${deviceCode ? " with a device code" : ""}`);
        let output = "";
        const ended = await new Promise((resolve) => {
            let child;
            try {
                child = spawnMod(mod, args, { env: envFor(record.profile), stdio: ["ignore", "pipe", "pipe"] });
            } catch (e) {
                return resolve({ code: null, error: e.message });
            }
            const started = Date.now();
            const stop = (ms) => setTimeout(() => {
                kill(child);
                resolve({ code: null, timedOut: Math.round((Date.now() - started) / 60_000) });
            }, ms);
            let timer = stop(SIGN_IN_TIMEOUT_MS);
            let signedIn = false;
            const read = (data) => {
                output += data;
                appendFileSync(logFile, data);
                if (!signedIn && /^Login successful/m.test(output)) {
                    // What is left is the token and the recipe marketplace's sync.
                    signedIn = true;
                    launch.signingIn = null;
                    clearTimeout(timer);
                    timer = stop(INSTALL_TIMEOUT_MS);
                } else if (!signedIn && !launch.signingIn) {
                    launch.signingIn = deviceCode ? deviceCodeIn(output) : browserPageIn(output);
                    if (launch.signingIn) {
                        openCanvas();
                        tell(`The Moderne CLI on this machine needs the user to sign in to ${record.host}. ` + (deviceCode
                            ? `Ask them to open the sign-in page from the moderne-unbox canvas, enter the code it shows and ${signInWay(record)}.`
                            : "A browser window opens for it. If none opens, the moderne-unbox canvas has a button that opens the sign-in page."));
                    }
                }
            };
            child.stdout.on("data", read);
            child.stderr.on("data", read);
            child.on("error", (e) => {
                clearTimeout(timer);
                resolve({ code: null, error: e.message });
            });
            child.on("close", (code) => {
                clearTimeout(timer);
                resolve({ code });
            });
        });
        launch.signingIn = null;
        return { ended, output };
    }

    // The DX's store as where the CLI publishes LSTs, unless mod lists it already. Adding it again would drop a
    // credential set on it. Each build names the store itself, so this failing doesn't stop the launch.
    async function addStore(mod, record, logFile) {
        const store = `${record.api}/lst/publish`;
        const shown = await runLogged(mod, ["config", "lsts", "artifacts", "maven", "show"], logFile, record.profile);
        if (shown.code === 0 && shown.output.split(/\r?\n/).some((line) => line.trim() === store)) {
            return;
        }
        await runLogged(mod, ["config", "lsts", "artifacts", "maven", "add", store], logFile, record.profile);
    }

    // Runs mod, and ends the launch with what it said unless it exits 0.
    async function runOrStop(mod, args, logFile, what, profile = null) {
        const { code, output } = await runLogged(mod, args, logFile, profile);
        if (code !== 0) {
            const said = failureOf(output);
            throw new UnboxError(`${what}${said ? ` It said: ${said}` : ""} Its log is ${logFile}.`, "The Moderne CLI is not set up");
        }
    }

    // Runs mod in `profile`, as envFor() does, with its output added to the log under a line that names the command.
    // Answers its exit code, or null when it didn't start or didn't finish in time, and what it printed.
    function runLogged(mod, args, logFile, profile = null) {
        appendFileSync(logFile, `$ ${profile ? `MODERNE_PROFILE=${profile} ` : ""}mod ${args.join(" ")}\n`);
        return new Promise((resolve) => {
            let output = "";
            let child;
            try {
                child = spawnMod(mod, args, { env: envFor(profile), stdio: ["ignore", "pipe", "pipe"] });
            } catch (e) {
                appendFileSync(logFile, `${e.message}\n`);
                return resolve({ code: null, output: e.message });
            }
            const keep = (data) => {
                output += data;
                appendFileSync(logFile, data);
            };
            child.stdout.on("data", keep);
            child.stderr.on("data", keep);
            const timer = setTimeout(() => kill(child), INSTALL_TIMEOUT_MS);
            child.on("error", (e) => {
                clearTimeout(timer);
                keep(`${e.message}\n`);
                resolve({ code: null, output });
            });
            child.on("close", (code) => {
                clearTimeout(timer);
                resolve({ code, output });
            });
        });
    }

    // DX's installer, as the user would run it, with no token: the CLI signs in with its own login afterwards. Its
    // output goes to the install log.
    async function runInstaller(record, logFile) {
        const windows = process.platform === "win32";
        const out = openSync(logFile, "a", 0o600);
        const { MOD_TENANT_AUTHORIZATION: _, ...inherited } = process.env;
        const env = { ...inherited, MODERNE_CLI_URL: `${record.url}/cli` };
        const child = windows
            ? spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm \"$env:MODERNE_CLI_URL/windows\" | iex"],
                { env, stdio: ["ignore", out, out], windowsHide: true })
            : spawn("/bin/bash", ["-c", "set -o pipefail; curl -fsSL \"$MODERNE_CLI_URL\" | bash"], { env, stdio: ["ignore", out, out] });
        closeSync(out);
        log(`installing the Moderne CLI from ${record.url}/cli`);
        const ended = await new Promise((resolve) => {
            const timer = setTimeout(() => {
                kill(child);
                resolve({ code: null, timedOut: true });
            }, INSTALL_TIMEOUT_MS);
            child.on("error", (e) => {
                clearTimeout(timer);
                resolve({ code: null, error: e.message });
            });
            child.on("close", (code) => {
                clearTimeout(timer);
                resolve({ code });
            });
        });
        if (ended.code !== 0) {
            const tail = lastLines(logFile, 6);
            throw new UnboxError(`curl -fsSL ${record.url}/cli | bash ${ended.timedOut ? "did not finish within 20 minutes" : "failed"}.` +
                `${tail ? ` It said: ${tail}` : ""} Its log is ${logFile}.`);
        }
    }

    // The tenant the CLI's active profile calls, as `mod config moderne show` says it, or null.
    async function tenantOf(mod) {
        const { code, out } = await query(mod, ["config", "moderne", "show"]);
        return code === 0 ? /directed to (https?:\/\/\S+)/.exec(out)?.[1]?.replace(/[.,]$/, "") ?? null : null;
    }

    // The token the CLI signed in with, in `profile` or else in the active profile.
    async function tenantToken(profile = null) {
        const mod = findMod();
        if (!mod) {
            throw new UnboxError("There is no mod on this machine to start the build with.");
        }
        const { code, out } = await query(mod, ["config", "get", "tenant.authorization", "--reveal"], profile);
        const token = out.trim().replace(/^Bearer\s+/i, "");
        if (code !== 0 || !token) {
            throw new UnboxError("The Moderne CLI is not signed in. Run moderne_unbox again.");
        }
        return token;
    }

    // The Moderne this machine unboxed that the CLI is signed in to, with the CLI's token, or null. A launch is looked
    // for in the profile it set up. One from before profiles, or whose profile is gone, is the active profile's tenant.
    // Answers the profiles too, where the CLI has them.
    async function signedIn() {
        const known = launches();
        const mod = known.length > 0 ? findMod() : null;
        if (!mod) {
            return null;
        }
        const profiles = await listProfiles(mod);
        for (const record of known.filter((r) => profiles?.some((p) => p.name === r.profile && p.tenant && isTenant(r, p.tenant)))) {
            const token = await tenantToken(record.profile).catch(() => null);
            if (token) {
                return { record, token, profiles };
            }
        }
        const tenant = await tenantOf(mod);
        const record = tenant ? known.find((r) => isTenant(r, tenant)) : null;
        const token = record ? await tenantToken().catch(() => null) : null;
        if (!token) {
            return null;
        }
        record.profile = profiles?.find((p) => p.active)?.name;
        return { record, token, profiles };
    }

    // Starts a build in the background and opens the code graph canvas on it. The build outlives this process,
    // so a Copilot session that ends doesn't stop it. Answers what the agent hears about it.
    async function startBuild(record, organization, token) {
        const mod = findMod();
        if (!mod) {
            throw new UnboxError("There is no mod on this machine. The log of the Moderne CLI's install is beside the launch's file.");
        }
        mkdirSync(record.workingSet, { recursive: true });
        const logFile = join(launchesDir(), `${record.name}-publish.log`);
        const out = openSync(logFile, "w", 0o600);
        // DX joins the listing into its store's repos.csv, and mod reads that back. --organization builds only this one.
        // mod matches it to the listing's org1, GitHub's own spelling, with case aside.
        const args = ["publish", record.workingSet, "--sync-csv", `github://github.com/${organization}`,
            "--organization", organization, "--code-graph"];
        // DX's store is named for this run, whatever else the CLI's settings name. It runs in the DX's profile.
        const env = {
            ...envFor(record.profile),
            MOD_LSTS_ARTIFACTS_MAVEN_0_URL: `${record.api}/lst/publish`,
            MOD_LSTS_ARTIFACTS_MAVEN_0_AUTHORIZATION: `Bearer ${token}`,
        };
        const child = spawnMod(mod, args, { env, stdio: ["ignore", out, out], detached: process.platform !== "win32" });
        closeSync(out);
        child.unref();
        const build = { organization, pid: child.pid, startedAt: new Date().toISOString(), log: logFile, command: `mod ${args.join(" ")}` };
        child.on("close", (code) => ended(record, build, code));
        const first = record.organizations.length === 0;
        record.build = build;
        record.organizations = [...record.organizations.filter((o) => o !== organization), organization];
        delete record.organization;
        launch.done = true;
        save(record);
        log(`started the build of ${organization} for ${record.name} as ${child.pid}`);
        await openCodeGraph(record);
        return `The build of ${organization} started on this machine: ${build.command}. ` +
            "The moderne-code-graph canvas draws it as it parses. It takes about a minute for each repository." + (first
            ? " While it runs, ask the user whether they want their team to run long-lived mod copilot chat sessions on machines " +
              "of their own, and whether to keep the LSTs fresh as commits land. The moderne-sessions and moderne-fresh-lsts skills say how."
            : "");
    }

    // A build's end, in the launch's file and in a message.
    function ended(record, build, code) {
        const summary = lastLines(build.log, 40).match(/Published \d+ LSTs?;[^\n]*/)?.[0];
        // The file, not the record in hand, which may be older than what another call saved since.
        const now = readLaunch(fileOf(record.name));
        if (now?.build?.startedAt === build.startedAt) {
            now.build.endedAt = new Date().toISOString();
            now.build.exitCode = code;
            save(now);
        }
        tell(code === 0 || summary
            ? [`The build of ${build.organization} finished.`, summary, `Moderne at ${record.url} now has the organization's LSTs.`,
                "The code graph canvas offers to open Moderne or start a mod copilot chat session."].filter(Boolean).join(" ")
            : `The build of ${build.organization} stopped with exit code ${code}. Its log is ${build.log}.`);
    }

    // The code graph canvas of the Moderne's folder. It shows the folder's newest build, so each build opens the same one.
    async function openCodeGraph(record) {
        try {
            await session().rpc.canvas.open({
                canvasId: CODE_GRAPH_CANVAS_ID,
                instanceId: `${CODE_GRAPH_CANVAS_ID}-${record.name}`,
                input: { workingSet: record.workingSet, moderne: record.name },
            });
        } catch (e) {
            log(`could not open the code graph canvas: ${e.message}`);
            tell(`Open the moderne-code-graph canvas with workingSet ${record.workingSet} and moderne ${record.name}, ` +
                "so the user sees the build.");
        }
    }

    function fail(headline, e) {
        const message = e instanceof UnboxError ? e.message : `${e.message || e}`;
        if (!(e instanceof UnboxError)) {
            log(`unbox failed: ${e.stack || e}`);
        }
        const shown = e?.headline ?? headline;
        if (launch) {
            launch.failure = { headline: shown, message };
        }
        tell(`${shown}: ${message}`);
    }

    // A failure inside the tool call: the canvas shows it under `headline`, and the agent reads it as the tool's result.
    function failedNow(what, e, headline = what) {
        const message = e instanceof UnboxError ? e.message : `${e.message || e}`;
        if (!(e instanceof UnboxError)) {
            log(`could not unbox: ${e.stack || e}`);
        }
        if (launch) {
            launch.failure = { headline, message };
        }
        return failure(what, message);
    }

    // A message to the agent, queued behind what it is doing.
    function tell(prompt) {
        session()?.send({ prompt: `[Moderne] ${prompt}`, source: "system" })
            .catch((e) => log(`could not tell the agent: ${e.message}`));
    }

    // --- the canvas -------------------------------------------------------------------------------

    // Opened by the extension itself, so it doesn't wait on the agent. A host that can't asks the agent to.
    async function openCanvas() {
        if (panels.size > 0) {
            return;
        }
        try {
            await session().rpc.canvas.open({ canvasId: CANVAS_ID, instanceId: CANVAS_ID, input: {} });
        } catch (e) {
            log(`could not open the unbox canvas: ${e.message}`);
            tell("Open the moderne-unbox canvas, so the user sees Moderne come up.");
        }
    }

    const canvas = createCanvas({
        id: CANVAS_ID,
        displayName: "Moderne",
        description: "A Moderne coming up for this session: the Moderne M assembling as the DX starts, what is happening now, " +
            "and how to sign in to it once it is ready. moderne_unbox opens it.",
        inputSchema: { type: "object", properties: {} },
        open: async ({ instanceId }) => {
            panels.set(instanceId, true);
            view ??= serve().catch((e) => {
                view = null;
                throw e;
            });
            const { url } = await view;
            return { url, title: launch?.record?.host ? `Moderne ${launch.record.host}` : "Moderne" };
        },
        onClose: ({ instanceId }) => {
            panels.delete(instanceId);
            if (panels.size === 0 && view) {
                const closing = view;
                view = null;
                closing.then(({ server }) => {
                    server.close();
                    server.closeAllConnections();
                }, () => {});
            }
        },
    });

    async function serve() {
        const token = randomBytes(32).toString("base64url");
        const server = createServer((req, res) => {
            respond(req, res, token, server.address().port).catch((e) => {
                log(`unbox canvas request failed: ${e.message}`);
                res.destroy();
            });
        });
        await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
        const { port } = server.address();
        log(`showing the unbox canvas on port ${port}`);
        return { server, url: `http://127.0.0.1:${port}/${token}/` };
    }

    async function respond(req, res, token, port) {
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
        if (req.headers.host !== `127.0.0.1:${port}` || rest.length === 0 ||
            actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
            return send(404, "text/plain", "Not found");
        }
        const route = rest.join("/");
        if (req.method === "GET" && route === "") {
            return send(200, "text/html; charset=utf-8", readFileSync(PAGE));
        }
        if (req.method === "GET" && route === "assembling-m.js") {
            return send(200, "text/javascript; charset=utf-8", readFileSync(DRAWING));
        }
        if (req.method === "GET" && route === "status") {
            return send(200, "application/json", JSON.stringify(statusOf()));
        }
        // Answers come only from this page: a JSON body and this server's own origin.
        if (req.method === "POST" && route === "answer" && req.headers.origin === origin &&
            /^application\/json\b/.test(req.headers["content-type"] ?? "")) {
            const body = await readBody(req);
            return answer(body) ? send(204, "text/plain", "") : send(409, "text/plain", "No such question");
        }
        if (req.method === "POST" && route === "open" && req.headers.origin === origin && launch?.record?.url) {
            openInBrowser(launch.record.url);
            return send(204, "text/plain", "");
        }
        if (req.method === "POST" && route === "sign-in" && req.headers.origin === origin && launch?.signingIn) {
            openInBrowser(launch.signingIn.url);
            return send(204, "text/plain", "");
        }
        send(404, "text/plain", "Not found");
    }

    // --- picking up a launch again ----------------------------------------------------------------

    // A launch this Copilot session started, and an earlier process of it didn't finish, goes on until the CLI is set up
    // for it: with CGP while it has the CGP token, or with DX once DX is ready. Once the CLI is set up, calling the tool
    // again asks about the organization.
    function resume() {
        const own = session()?.sessionId;
        for (const record of launches()) {
            if (record.copilotSession !== own || record.steps.cli?.state === "DONE" || !(record.cgpToken || record.state === "READY")) {
                continue;
            }
            launch = newLaunch(record);
            log(`picking up the launch of ${record.name} again`);
            follow(record).catch((e) => fail("Moderne did not start", e));
            return;
        }
    }

    return { tool, canvas, resume };
}

// --- helpers --------------------------------------------------------------------------------------

/** The Moderne a launch on this machine unboxed, as the code graph canvas shows it, or null. */
export function launchOf(name) {
    if (!NAME.test(String(name ?? ""))) {
        return null;
    }
    const record = readLaunch(fileOf(name));
    return record ? {
        name: record.name,
        url: record.url,
        // The sessions the canvas offers work on the organization of the build it drew.
        organization: record.build?.organization ?? record.organizations.at(-1) ?? null,
        buildEnded: !!record.build?.endedAt,
        admin: adminShown(record),
    } : null;
}

// The admin user CGP answers for a DX it started, as { name, password }, or null for one that has none.
function adminOf(admin) {
    const name = admin?.name;
    const password = admin?.password;
    return typeof name === "string" && name && typeof password === "string" && password ? { name, password } : null;
}

// "github" where CGP says people sign in to the DX with their GitHub account, as it says of each DX it starts now.
// Null otherwise.
function signInFrom(signIn) {
    return signIn === "github" ? signIn : null;
}

// The admin user whose password the canvases copy, or null. A DX that people sign in to with GitHub has none, even
// where the launch's file kept one from an earlier DX of the same name.
function adminShown(record) {
    return record.signIn === "github" ? null : record.admin ?? null;
}

// How the user signs in to the DX's web page, for the agent. The password stays in the canvas.
function signInOf(record) {
    if (record.signIn === "github") {
        return "The user signs in to its web page with their GitHub account.";
    }
    return record.admin
        ? `The user signs in to its web page as ${record.admin.name}. The moderne-unbox canvas has the password, so don't ask for it.`
        : "The user signs in to its web page with the account Moderne gave them.";
}

// The question about which organization to build. `stored` is what DX's store lists, or null when DX didn't say.
// A store with LSTs gets asked whether to add another. The canvas names the Moderne above the question, and the
// dialog in its sentence.
function organizationQuestion(record, stored, given) {
    const fields = [organizationField(given)];
    if (stored?.length) {
        const has = `already has LSTs for ${listed(stored)}.`;
        return {
            id: "add",
            headline: "Add another GitHub organization?",
            text: `This Moderne ${has}`,
            message: `${record.host} ${has} Add another GitHub organization?`,
            fields,
            choices: [{ id: "add", label: "Add it" }, { id: "later", label: "Not now" }],
        };
    }
    const headline = "Which GitHub organization should Moderne build?";
    return {
        id: "organization",
        headline,
        text: stored ? "This Moderne has no LSTs yet." : "Its repositories are built on this machine. Their LSTs go to this Moderne.",
        message: stored ? `${record.host} has no LSTs yet. ${headline}` : `${headline} Its LSTs go to ${record.host}.`,
        fields,
        choices: [{ id: "build", label: "Build it" }, { id: "later", label: "Not now" }],
    };
}

const organizationField = (value = "") => ({ id: "organization", label: "GitHub organization", example: "spring-petclinic",
    value, description: "Its repositories are built on this machine." });

// "github.com/github (3 repositories) and github.com/openrewrite (1 repository)", the largest first, and a count
// past the third.
function listed(organizations) {
    const repositories = (n) => `${n} ${n === 1 ? "repository" : "repositories"}`;
    const names = organizations.slice(0, 3).map(({ name, count }) => `${name} (${repositories(count)})`);
    const more = organizations.length - names.length;
    if (more > 0) {
        names.push(`${more} more ${more === 1 ? "organization" : "organizations"}`);
    }
    return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
}

// What DX's store answers for the CLI's token, as { status, organizations }. 200 lists the organizations it has LSTs
// for. 404 is a store before its first publish, with none. 401 is a token that no longer works, and 403 one without
// lst:publish. Null when DX doesn't answer.
async function readStore(api, token, signal) {
    try {
        const response = await fetch(`${api}/${REPOS_CSV}`, { headers: { Authorization: `Bearer ${token}` }, signal });
        const organizations = response.status === 404 ? [] : response.ok ? organizationsIn(await response.text()) : null;
        return { status: response.status, organizations };
    } catch {
        return null;
    }
}

// The page and the code that mod's device-code login prints: "Open the following URL in a browser on any device:",
// the URL on a line of its own, then "and enter the code: <code>". A URL with the code in it wins where mod prints one.
// Only a plain http or https address is opened.
function deviceCodeIn(output) {
    const code = /enter the code:\s*([A-Za-z0-9-]{4,32})\s*$/m.exec(output)?.[1];
    const urls = [...output.matchAll(/^\s*(https?:\/\/\S+)\s*$/gm)].map((m) => m[1])
        .filter((url) => /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~\/-]*)?(\?user_code=[A-Za-z0-9-]+)?$/.test(url));
    const url = urls.find((u) => u.includes("user_code=")) ?? urls[0];
    return code && url ? { code, url } : null;
}

// The page mod's browser login prints, on a line such as "Sign in at: <url>", for when no browser opened. A URL on a line
// of its own also counts. Only an http or https address with no spaces, quotes or shell characters is opened.
function browserPageIn(output) {
    const url = /sign in\b[^\n]*?(https?:\/\/\S+)/i.exec(output)?.[1] ?? /^\s*(https?:\/\/\S+)\s*$/m.exec(output)?.[1];
    return url && /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?([/?#][A-Za-z0-9._~!$&'()*+,;=:@%/?#-]*)?$/.test(url) ? { url, code: null } : null;
}

// What mod's failure report says went wrong: its cause and what went wrong, as sentences on one line. Else its last
// few lines.
function failureOf(output) {
    const said = [];
    let section = null;
    const lines = output.split(/\r?\n/).map((line) => line.trim());
    for (const line of lines) {
        const heading = /^[*●] (.+):$/.exec(line);
        if (heading) {
            section = heading[1];
        } else if (line && ["Cause", "What went wrong"].includes(section) && !/^MOD /.test(line)) {
            said.push(line);
        }
    }
    return (said.length ? said : lines.filter(Boolean).slice(-4))
        .map((line) => (/[.!?]$/.test(line) ? line : `${line}.`)).join(" ").slice(0, 600);
}

// The DX's store refused the CLI's token with 403. Signing in again makes another token of the same account.
function noPublish(record) {
    return new UnboxError(`${record.host} won't take LSTs from the account the Moderne CLI is signed in with. It needs the ` +
        `lst:publish scope. Signing in again won't change that. Ask an admin of ${record.host} for lst:publish, then call ` +
        "moderne_unbox again.", "This account can't publish LSTs");
}

// The canvas's headline while the CLI waits for the user to sign in.
function signInHeadline(record) {
    const admin = adminShown(record);
    return record.signIn === "github" ? "Sign in with GitHub" : admin ? `Sign in as ${admin.name}` : "Sign in to Moderne";
}

// How the user signs in on the sign-in page, for the agent. The password stays in the canvas.
function signInWay(record) {
    const admin = adminShown(record);
    return record.signIn === "github" ? "sign in with their GitHub account"
        : admin ? `sign in as ${admin.name}, with the password the canvas copies` : "sign in with the account Moderne gave them";
}

// What a repos.csv lists, as organizations with how many repositories each has, the largest first. A row's
// organization is its org1, else the owner in its clone URL. It is named with its host, from the origin column
// or else the clone URL, such as github.com/openrewrite.
function organizationsIn(csv) {
    const [header = [], ...rows] = parseCsv(csv).filter((row) => !row[0]?.startsWith("#"));
    const cloneUrl = header.indexOf("cloneUrl");
    const origin = header.indexOf("origin");
    const org1 = header.indexOf("org1");
    const repositories = new Map();
    rows.forEach((row, i) => {
        const url = (row[cloneUrl] ?? "").trim();
        const { host, owner } = partsOf(url);
        const org = (org1 >= 0 && row[org1]?.trim()) || owner;
        if (org) {
            const at = ((origin >= 0 && row[origin]?.trim()) || host || "").replace(/\/+$/, "");
            const name = at ? `${at}/${org}` : org;
            repositories.set(name, (repositories.get(name) ?? new Set()).add(url || i));
        }
    });
    return [...repositories].map(([name, seen]) => ({ name, count: seen.size }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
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

// The host and owner in a clone URL: https://github.com/<owner>/<name>.git, or git@github.com:<owner>/<name>.git.
function partsOf(cloneUrl) {
    const [, host, path] = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)[^/]*\/(.+)$/i.exec(cloneUrl) ??
        /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(cloneUrl) ?? [];
    const parts = path?.split("/").filter(Boolean) ?? [];
    return { host: host ?? null, owner: parts.length > 1 ? parts[0] : null };
}

// The launches recorded on this machine, one file for each Moderne.
function launches() {
    let files = [];
    try {
        files = readdirSync(launchesDir()).filter((file) => /^[a-z0-9-]+\.json$/.test(file));
    } catch {
        return [];
    }
    return files.map((file) => readLaunch(join(launchesDir(), file))).filter(Boolean);
}

// A launch's file. One written before a Moderne could hold several organizations names the one it built in
// `organization`, which now names the one a launch is still to build.
function readLaunch(file) {
    const record = readRecord(file);
    if (!record || typeof record !== "object") {
        return null;
    }
    if (record.build && !record.build.organization && record.organization) {
        record.build.organization = record.organization;
        delete record.organization;
    }
    record.signIn = signInFrom(record.signIn) ?? undefined;
    record.admin = adminOf(record.admin) ?? undefined;
    record.organizations ??= record.build?.organization ? [record.build.organization] : [];
    record.steps ??= {};
    return record;
}

// Whether the CLI's tenant is this Moderne, by its own address or its API's.
function isTenant(record, tenant) {
    const host = hostOf(tenant);
    return !!host && (host === record.host || host === hostOf(record.api));
}

// Whether a build this machine started for the Moderne is still running. Its process outlives the extension's,
// so it is asked after itself.
function building(record) {
    if (!record.build?.pid || record.build.endedAt) {
        return false;
    }
    try {
        process.kill(record.build.pid, 0);
        return true;
    } catch (e) {
        return e.code === "EPERM";
    }
}

function stillBuilding(record) {
    return `A build of ${record.build.organization} for Moderne at ${record.url} is still running on this machine. ` +
        "Wait until it finishes. Then call moderne_unbox again.";
}

// What became of the Moderne CLI on this machine, for the agent. A step that doesn't say which way was an install,
// as every one was before the extension used a mod already on the machine. It names the profile, where there is one.
function cliNow(record) {
    const { how, profile, madeActive } = record.steps.cli ?? {};
    const now = how === "point"
        ? `The Moderne CLI on this machine now uses ${record.host} and is signed in to it.`
        : `The Moderne CLI on this machine was installed from ${record.host} and is signed in to it.`;
    return profile ? `${now} The Moderne CLI's active profile is ${madeActive ? "now " : ""}${profile}.` : now;
}

// The environment of a mod command for this DX: in `profile` where one is given, else in the active profile, whatever
// MODERNE_PROFILE Copilot's own environment holds.
function envFor(profile) {
    const { MODERNE_PROFILE: _, ...env } = process.env;
    return profile ? { ...env, MODERNE_PROFILE: profile } : env;
}

// Runs mod for what it prints, as envFor() does, with `input` all it reads on stdin. Answers its exit code, or null when
// it didn't start or finish within a minute, its stdout and its stderr.
function query(mod, args, profile = null, input = null) {
    return new Promise((resolve) => {
        let child;
        try {
            child = spawnMod(mod, args, { env: envFor(profile), stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"] });
        } catch {
            return resolve({ code: null, out: "", err: "" });
        }
        let out = "";
        let err = "";
        child.stdout.on("data", (data) => (out += data));
        child.stderr.on("data", (data) => (err += data));
        child.on("error", () => resolve({ code: null, out, err }));
        const timer = setTimeout(() => kill(child), 60_000);
        child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ code, out, err });
        });
        if (input !== null) {
            child.stdin.on("error", () => {}); // mod may end before it reads
            child.stdin.end(input);
        }
    });
}

// What the user typed first, as { token } for a Code Genome Project token or { url } for the address of a Moderne. Null
// for anything else.
export function tokenOrAddress(value) {
    const text = String(value ?? "").trim();
    if (text.startsWith("cgp_")) {
        return TOKEN.test(text) ? { token: text } : null;
    }
    const url = addressOf(text);
    return url ? { url } : null;
}

// A Moderne's address as https://host, from acme.moderne.io, https://acme.moderne.io or either with a trailing slash. An
// address given with http:// keeps it, as a DX on loopback needs. Null for anything that isn't a host.
export function addressOf(text) {
    let url;
    try {
        url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
        return null;
    }
    const host = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(url.hostname) || url.hostname === "localhost";
    return ["https:", "http:"].includes(url.protocol) && host && !url.username && !url.password && url.pathname === "/" &&
        !url.search && !url.hash ? `${url.protocol}//${url.host}` : null;
}

// Whether the CLI's token works where there is no store to read: mod asks the tenant's GraphQL API for currentUser, as
// the CLI's own check does. Answers { status: 200 } or { status: 401 }. Anything else ends the launch with what mod said.
async function checkSignIn(mod, record) {
    const { code, out, err } = await query(mod, ["graphql", "-"], record.profile, "query { currentUser { email } }");
    if (code === 0) {
        return { status: 200, organizations: null };
    }
    if (/did not accept the token|Not logged in to|Invalid token/.test(err + out)) {
        return { status: 401, organizations: null };
    }
    const said = failureOf(err || out);
    throw new UnboxError(`${record.host} did not answer the Moderne CLI.${said ? ` It said: ${said}` : ""}`, "The Moderne CLI is not set up");
}

// The auth server a DX names at its API's /cli/config, which needs no sign-in. Null where it names none, or doesn't
// answer, as on SaaS.
async function authServerOf(record) {
    try {
        const response = await fetch(`${record.api ?? defaultApi(record.url)}/cli/config`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        const named = response.ok ? (await response.json())?.authServerUrl : null;
        return typeof named === "string" && /^https?:\/\/\S+$/.test(named) ? named : null;
    } catch {
        return null;
    }
}

// The auth server a profile names, as `mod config get tenant.authBaseUrl` prints it. Null where it names none and the
// CLI guesses one. Neither `mod config moderne show` nor the profiles' list prints it.
async function savedAuthServer(mod, profile) {
    const { code, out } = await query(mod, ["config", "get", "tenant.authBaseUrl"], profile);
    return code === 0 && out.trim() ? out.trim() : null;
}

// A URL without its trailing slashes, to compare two that name one place.
const trimmed = (url) => url?.replace(/\/+$/, "") ?? null;

// Copilot's own folder, as the Moderne CLI's installer finds it: COPILOT_HOME, then copilot or .copilot under
// XDG_CONFIG_HOME, then ~/.copilot. The first that exists, else COPILOT_HOME or ~/.copilot.
function copilotHome() {
    const { COPILOT_HOME: home, XDG_CONFIG_HOME: xdg } = process.env;
    const candidates = [...(home ? [home] : []), ...(xdg ? [join(xdg, "copilot"), join(xdg, ".copilot")] : []), join(homedir(), ".copilot")];
    return candidates.find((dir) => {
        try {
            return statSync(dir).isDirectory();
        } catch {
            return false;
        }
    }) ?? home ?? join(homedir(), ".copilot");
}

// Points the hosted Moderne MCP servers in Copilot's mcp-config.json at `url`, with the token. They are the remote
// servers whose URL is a Moderne tenant's /mcp. Each keeps its name and other settings, and loses the
// X-Moderne-Platform-Version header the CLI no longer sends. With none, one named moderne-saas is added. Every other
// server, the stdio `moderne` one of `mod mcp` among them, is left alone. A file that has them already is left as it
// is. Otherwise it is replaced whole, in its own mode, so Copilot never reads half of it. Copilot's own writer lock has
// no interface outside Copilot. Answers what changed, as { name, config, added }.
function bindMcpConfig(url, token) {
    const file = join(copilotHome(), "mcp-config.json");
    let text = null;
    let mode = 0o600;
    try {
        text = readFileSync(file, "utf8");
        mode = statSync(file).mode & 0o777;
    } catch (e) {
        if (e.code !== "ENOENT") {
            throw e;
        }
    }
    const root = text?.trim() ? JSON.parse(text) : {};
    if (!root || typeof root !== "object" || Array.isArray(root)) {
        throw new Error(`${file} is not a JSON object`);
    }
    const servers = root.mcpServers && typeof root.mcpServers === "object" ? root.mcpServers : (root.mcpServers = {});
    const authorization = `Bearer ${token}`;
    const header = (headers, name) => Object.keys(headers ?? {}).find((key) => key.toLowerCase() === name);
    const ours = Object.entries(servers).filter(([, server]) => server?.type === "http" && typeof server.url === "string" &&
        (trimmed(server.url) === trimmed(url) || /^https:\/\/api\.([a-z0-9-]+\.)+moderne\.io\/mcp\/?$/i.test(server.url)));
    const changed = [];
    for (const [name, server] of ours) {
        const headers = { ...server.headers };
        if (trimmed(server.url) === trimmed(url) && headers[header(headers, "authorization")] === authorization) {
            continue;
        }
        for (const old of ["authorization", "x-moderne-platform-version"]) {
            delete headers[header(headers, old)];
        }
        servers[name] = { ...server, url, headers: { ...headers, Authorization: authorization } };
        changed.push({ name, config: servers[name], added: false });
    }
    if (ours.length === 0) {
        let name = "moderne-saas";
        for (let n = 2; servers[name]; n++) {
            name = `moderne-saas-${n}`;
        }
        servers[name] = { type: "http", url, headers: { Authorization: authorization }, tools: ["*"] };
        changed.push({ name, config: servers[name], added: true });
    }
    if (changed.length > 0) {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(root, null, 2)}\n`, { mode });
        chmodSync(tmp, mode);
        renameSync(tmp, file);
    }
    return changed;
}

// The API the CLI finds for a tenant on its own: api.<host>.
function defaultApi(url) {
    const { protocol, host } = new URL(url);
    return `${protocol}//api.${host}`;
}

// A name for the launch's file of a Moderne at an address: its host, with a dash for each dot and colon.
function nameOf(host) {
    return host.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 63).replace(/-+$/, "");
}

// Whether the Moderne at an address keeps the LSTs this machine builds. Its installer at <url>/cli names that store as
// MODERNE_LST_PUBLISH_URL exactly where it keeps one, as Moderne DX does. The store's address gives the API's too.
async function findStore(record) {
    let script = "";
    try {
        const response = await fetch(`${record.url}/cli`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        script = response.ok ? await response.text() : "";
    } catch {
        // no installer to read, so no store this machine knows of
    }
    const api = /^MODERNE_LST_PUBLISH_URL='(https?:\/\/[^'\s]+)\/lst\/publish'$/m.exec(script)?.[1];
    record.store = !!api;
    record.api = api ?? defaultApi(record.url);
    save(record);
}

// The CLI's profiles, as `mod config profiles list --json` lists them: each one's name, whether it is active, its
// tenant, and the Moderne App it acts as. Null for a CLI from before profiles, which doesn't know the command.
async function listProfiles(mod) {
    const { code, out } = await query(mod, ["config", "profiles", "list", "--json"]);
    try {
        const profiles = code === 0 ? JSON.parse(out.slice(out.indexOf("["))) : null;
        return Array.isArray(profiles) && profiles.every((p) => typeof p?.name === "string") ? profiles : null;
    } catch {
        return null;
    }
}

// The profile DX's installer gives a DX: its host and port, in lowercase, with a dash for the colon.
function profileNameOf(record) {
    return record.host.toLowerCase().replaceAll(":", "-");
}

function hostOf(url) {
    try {
        return new URL(url).host;
    } catch {
        return null;
    }
}

// The tool result the agent reads when unboxing could not go on.
function failure(what, reason) {
    return { textResultForLlm: `${what}: ${reason}`, resultType: "failure", error: reason };
}

function save(record) {
    mkdirSync(launchesDir(), { recursive: true, mode: 0o700 });
    const file = fileOf(record.name);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, file);
}

function readRecord(file) {
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    } catch {
        return null;
    }
}

function lastLines(file, count) {
    try {
        return readFileSync(file, "utf8").split(/\r?\n/).filter((line) => line.trim()).slice(-count).join("\n").slice(-2000);
    } catch {
        return "";
    }
}

async function readBody(req) {
    let text = "";
    for await (const chunk of req) {
        text += chunk;
        if (text.length > 16_384) {
            throw new Error("answer too long");
        }
    }
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}
