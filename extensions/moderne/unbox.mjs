// Unboxes a Moderne: the moderne_unbox tool and the moderne-unbox canvas.
//
// The tool asks the user for their Code Genome Project token, in the host's own dialog or, where the host has
// none, in the canvas. It asks CGP for the Moderne DX of that token. CGP starts one the first time a customer's
// token asks, or answers with the one they have. It reads which GitHub organizations the LSTs in the DX's store
// come from. Then it asks whether to add another organization, or which one to build when the store has none.
// Then this follows the DX until it is ready and sets up the Moderne CLI for it, signed in with a token the DX
// trades for its CGP token. A mod already on this machine is pointed at the DX, as DX's installer does once it has
// installed one. Where there is none, DX's installer runs: `curl <url>/cli | bash`. Then it starts
// `mod publish --sync-csv github://github.com/<org> --organization <org> --code-graph` and opens the code graph
// canvas on it. The agent hears about each of those steps in a message, so it can talk to the user while they
// happen.
//
// Once the CLI is signed in to a Moderne this machine unboxed, calling the tool again needs no token and no CGP.
// It asks which organization to add, and builds it with the CLI's own token. Every organization builds in the
// same folder, since --sync-csv clones and deletes one repository at a time. DX keeps the other organizations'
// rows in its store's repos.csv, so --organization builds only the one added.
//
// The CGP token never reaches the agent. It is kept in the launch's file, which only its owner can read, until
// the CLI is set up. People sign in to a DX that CGP starts now with their GitHub account. One it started before
// has an admin user. Its password stays in that file and the canvases.
//
// The canvas is served like the others: loopback, a random token at the start of each path, and a Host header
// that must name the server. It answers GET, and POST only for the user's answers, from its own page.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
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
    const newLaunch = (record = null) => ({ record, question: null, failure: null, done: false });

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
        const current = STEPS.find((step) => record.steps?.[step.id]?.state !== "DONE");
        if (!current) {
            // The admin's password goes only to this canvas's own page, which copies it for the user.
            return { phase: "ready", headline: "Moderne is ready", detail: host, progress: 1, url: record.url,
                signIn: record.signIn ?? null, admin: adminShown(record) };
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
    // they pick from. A dialog may leave an `optional` field empty, for a choice that doesn't need it. `message`
    // replaces the dialog's headline and text, and `note` says what was wrong with the last answer. Answers with
    // { field: value } and the choice's id, or null when they dismiss it.
    async function ask(question, { dialog = false } = {}) {
        if (dialog && elicits()) {
            const properties = {};
            const required = [];
            for (const field of question.fields ?? []) {
                properties[field.id] = {
                    type: "string",
                    title: field.label,
                    description: field.description,
                    ...(field.value ? { default: field.value } : {}),
                    ...(field.optional ? {} : { minLength: 1 }),
                };
                if (!field.optional) {
                    required.push(field.id);
                }
            }
            if (question.choices) {
                properties.choice = {
                    type: "string",
                    title: question.headline,
                    oneOf: question.choices.map((choice) => ({ const: choice.id, title: choice.label })),
                    default: question.choices[0].id,
                };
                required.push("choice");
            }
            const message = question.message ?? `${question.headline}\n\n${question.text}`;
            const answer = await session().ui.elicitation({
                message: question.note ? `${question.note}\n\n${message}` : message,
                requestedSchema: { type: "object", properties, required },
            });
            return answer.action === "accept" ? { ...answer.content } : null;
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

    // Asks a question with a GitHub organization in it, and again while the answer doesn't name one. Answers the
    // organization, or null when the user closes the question or picks a choice other than the first.
    async function askOrganization(question) {
        for (let attempt = 1; ; attempt++) {
            const asked = await ask({ ...question, id: attempt === 1 ? question.id : `${question.id}-${attempt}` }, { dialog: true });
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
            : "The moderne-unbox canvas is open and asks the user for their Code Genome Project token. Then it asks about the " +
              "GitHub organization. Tell them to answer it there. You get a message once they answer.";
    }

    // Asks for the token, finds its DX, and asks what to build on it. Answers in words for the agent.
    async function unboxNow(given) {
        try {
            const asked = await ask({
                id: "start",
                headline: "Unbox Moderne",
                text: "Use the Code Genome Project token that Moderne gave you.",
                fields: [{ id: "token", label: "Code Genome Project token", secret: true, example: "cgp_…",
                    description: "Moderne gave it to you. It starts with cgp_." }],
            }, { dialog: true });
            if (!asked) {
                launch = null;
                return "The user closed the dialog, so nothing was started.";
            }
            const token = String(asked.token ?? "").trim();
            if (!TOKEN.test(token)) {
                throw new UnboxError("That is not a Code Genome Project token. It is one word, and Moderne gave it to you.");
            }
            openCanvas();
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
                workingSet: before?.workingSet ?? join(homedir(), "moderne", instance.name),
                organizations: before?.organizations ?? [],
                organization: undefined, // the organization this launch builds, once the user names it
                signIn: signInFrom(instance.signIn) ?? before?.signIn,
                admin: adminOf(instance.admin) ?? before?.admin,
                steps: stepsOf(instance, {}),
            };
            launch.record = record;
            return await askAndFollow(record, given);
        } catch (e) {
            return failedNow("Couldn't unbox Moderne", e);
        }
    }

    // Reads what DX's store has, so the question can say. Then asks which organization to build, and follows the DX
    // in the background. DX's name resolves only once CGP has set it up. Asking sooner would leave a resolver holding
    // the answer that it has none.
    async function askAndFollow(record, given) {
        const peeked = record.steps.name?.state === "DONE" ? await peek(record) : null;
        const stored = peeked?.organizations ?? null;
        const org = await askOrganization(organizationQuestion(record, stored, given));
        record.organization = org || undefined;
        save(record);
        follow(record, peeked?.token).catch((e) => fail("Moderne did not start", e));
        const now = record.state === "READY" ? "is already running." : "is starting. It can take a few minutes.";
        const holds = stored === null ? "" : stored.length ? ` It has LSTs for ${listed(stored)}.` : " It has no LSTs yet.";
        return `Moderne at ${record.url} ${now}${holds} ` + (org
            ? `Next the Moderne CLI on this machine is set up for it. Then the build of ${org} starts. The moderne-unbox ` +
              "canvas shows it. You get a message as each finishes. Tell the user what is happening, and don't wait in a loop."
            : "The user chose not to build a GitHub organization now, so no build starts. Next the Moderne CLI on this " +
              "machine is set up for it. The moderne-unbox canvas shows it. You get a message once it is. To add an " +
              "organization later, call moderne_unbox again.");
    }

    // Called again for a Moderne this machine unboxed, with the CLI signed in to it. No token, and no CGP.
    async function addAgain({ record, token }, given) {
        launch.record = record;
        try {
            const stored = await storedOrganizations(record.api, token, AbortSignal.timeout(PEEK_MS));
            const org = await askOrganization(organizationQuestion(record, stored, given));
            if (!org) {
                launch.done = true;
                return `The user chose not to add a GitHub organization to Moderne at ${record.url} now, so nothing was built.`;
            }
            const holds = stored === null ? "" : stored.length ? `Moderne at ${record.url} already has LSTs for ${listed(stored)}. `
                : `Moderne at ${record.url} has no LSTs yet. `;
            return holds + await startBuild(record, org, token);
        } catch (e) {
            return failedNow("Couldn't add the organization", e, "The build did not start");
        }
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

    // A token of DX's own for the CGP token, and the organizations DX's store has LSTs for, if DX answers within
    // a few seconds. Null when it doesn't. DX refusing the token ends the launch here, as it would later.
    async function peek(record) {
        const signal = AbortSignal.timeout(PEEK_MS);
        let response;
        try {
            response = await fetch(`${record.api}/cli/token`, {
                method: "POST",
                headers: { Authorization: `Bearer ${record.cgpToken}`, Accept: "application/json" },
                signal,
            });
        } catch {
            return null; // not answering, or not in time
        }
        if (response.status === 401 || response.status === 403) {
            throw await refusal(record, response);
        }
        const token = response.ok ? (await response.json().catch(() => null))?.token : null;
        if (typeof token !== "string" || !token) {
            return null;
        }
        return { token, organizations: await storedOrganizations(record.api, token, signal) };
    }

    // DX's token for the CLI, traded for the CGP token. DX says 401 for a token that isn't its customer's. CGP not
    // answering it is a 503, which is tried again.
    async function tradeToken(record) {
        const until = Date.now() + 10 * 60_000;
        for (;;) {
            let response = null;
            try {
                response = await fetch(`${record.api}/cli/token`, {
                    method: "POST",
                    headers: { Authorization: `Bearer ${record.cgpToken}`, Accept: "application/json" },
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                });
            } catch {
                // its services are still starting
            }
            if (response?.ok) {
                const body = await response.json().catch(() => null);
                if (typeof body?.token === "string" && body.token) {
                    return body.token;
                }
            }
            if (response && (response.status === 401 || response.status === 403)) {
                throw await refusal(record, response);
            }
            if (Date.now() > until) {
                throw new UnboxError(`${record.host} did not give the Moderne CLI a token within 10 minutes. Ask Moderne to look at ${record.name}.`);
            }
            await sleep(READ_MS);
        }
    }

    async function refusal(record, response) {
        const why = (await response.json().catch(() => null))?.problem;
        return new UnboxError(`${record.host} did not take the Code Genome Project token.${why ? ` It said: ${why}` : ""} ` +
            `Ask Moderne to look at ${record.name}.`);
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

    // `token` is DX's own, when the tool already traded for it.
    async function follow(record, token = null) {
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
        // CGP has set up its name and certificate by now. Asking for it sooner would leave a resolver holding the
        // answer that it has none.
        await mark(record, "start", () => untilUp(record, until));
        const installed = record.steps.cli?.state === "DONE" ? null : await mark(record, "cli", () => installCli(record, token));
        tell(`Moderne is up at ${record.url}. ${cliNow(record)} ${signInOf(record)}` + (record.organization ? ""
            : " The user chose not to build a GitHub organization, so no build started. To add one, call moderne_unbox again."));
        if (!record.organization) {
            launch.done = true;
            return;
        }
        tell(await startBuild(record, record.organization, installed ?? await tenantToken()));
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

    // Sets up the Moderne CLI for the DX, signed in with a token of DX's own. A mod already on this machine is pointed
    // at the DX, as DX's installer does once it has installed one. Where there is none, DX's installer runs. The step
    // notes which, and whether the mod took the token. Answers the token.
    async function installCli(record, traded) {
        const mod = findMod();
        record.steps.cli.how = mod ? "point" : "install";
        save(record);
        const token = traded ?? await tradeToken(record);
        if (mod) {
            const tenant = await tenantOf(mod);
            if (tenant && !isTenant(record, tenant)) {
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
            record.steps.cli.signedIn = await pointMod(mod, record, token);
        } else {
            await runInstaller(record, token);
        }
        // The CGP token was only needed until now.
        delete record.cgpToken;
        save(record);
        return token;
    }

    // What DX's installer does once it has installed mod: the DX as its tenant, the token to sign in with on stdin,
    // and the DX's store for the LSTs this machine publishes. As in the installer, none of these stops the launch.
    // Each build names DX's store and token itself. Their output goes to the install log. Answers whether mod took
    // the token. It keeps one the DX can't confirm, so only a failed login means it didn't.
    async function pointMod(mod, record, token) {
        const logFile = join(launchesDir(), `${record.name}-install.log`);
        writeFileSync(logFile, "", { mode: 0o600 });
        log(`pointing ${mod} at ${record.url}`);
        await runLogged(mod, ["config", "moderne", "edit", record.url], logFile);
        const login = await runLogged(mod, ["config", "moderne", "login", "-y", "--with-token"], logFile, `${token}\n`);
        await runLogged(mod, ["config", "lsts", "artifacts", "maven", "add", `${record.api}/lst/publish`], logFile);
        return login === 0;
    }

    // Runs mod with its output added to the log, under a line that names the command. `input`, if given, is all it
    // reads on stdin, so a token never goes on its command line or in its environment. Answers its exit code, or null
    // when it didn't start or didn't finish in time.
    function runLogged(mod, args, logFile, input = null) {
        appendFileSync(logFile, `$ mod ${args.join(" ")}\n`);
        const out = openSync(logFile, "a");
        let child;
        try {
            child = spawnMod(mod, args, { stdio: [input === null ? "ignore" : "pipe", out, out] });
        } catch (e) {
            appendFileSync(logFile, `${e.message}\n`);
            return Promise.resolve(null);
        } finally {
            closeSync(out);
        }
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                kill(child);
                resolve(null);
            }, INSTALL_TIMEOUT_MS);
            child.on("error", (e) => {
                clearTimeout(timer);
                appendFileSync(logFile, `${e.message}\n`);
                resolve(null);
            });
            child.on("close", (code) => {
                clearTimeout(timer);
                resolve(code);
            });
            if (input !== null) {
                child.stdin.on("error", () => {}); // mod may end before it reads
                child.stdin.end(input);
            }
        });
    }

    // DX's installer, as the user would run it. Its log is beside the launch's file.
    async function runInstaller(record, token) {
        const windows = process.platform === "win32";
        const logFile = join(launchesDir(), `${record.name}-install.log`);
        const out = openSync(logFile, "w", 0o600);
        const env = { ...process.env, MOD_TENANT_AUTHORIZATION: token, MODERNE_CLI_URL: `${record.url}/cli` };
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

    // The tenant the CLI calls now, as `mod config moderne show` says it, or null.
    async function tenantOf(mod) {
        return new Promise((resolve) => {
            const child = spawnMod(mod, ["config", "moderne", "show"]);
            let out = "";
            child.stdout.on("data", (data) => (out += data));
            child.on("error", () => resolve(null));
            const timer = setTimeout(() => kill(child), 60_000);
            child.on("close", (code) => {
                clearTimeout(timer);
                resolve(code === 0 ? /directed to (https?:\/\/\S+)/.exec(out)?.[1]?.replace(/[.,]$/, "") ?? null : null);
            });
        });
    }

    // The token the CLI signed in with.
    async function tenantToken() {
        const mod = findMod();
        if (!mod) {
            throw new UnboxError("There is no mod on this machine to start the build with.");
        }
        return new Promise((resolve, reject) => {
            const child = spawnMod(mod, ["config", "get", "tenant.authorization", "--reveal"]);
            let out = "";
            child.stdout.on("data", (data) => (out += data));
            child.on("error", (e) => reject(new UnboxError(`mod could not say what it is signed in with: ${e.message}`)));
            const timer = setTimeout(() => kill(child), 60_000);
            child.on("close", (code) => {
                clearTimeout(timer);
                const token = out.trim().replace(/^Bearer\s+/i, "");
                code === 0 && token ? resolve(token) : reject(new UnboxError("The Moderne CLI is not signed in. Run moderne_unbox again."));
            });
        });
    }

    // The Moderne this machine unboxed that the CLI is signed in to now, with the CLI's token, or null.
    async function signedIn() {
        const known = launches();
        const mod = known.length > 0 ? findMod() : null;
        if (!mod) {
            return null;
        }
        const tenant = await tenantOf(mod);
        const record = tenant ? known.find((r) => isTenant(r, tenant)) : null;
        const token = record ? await tenantToken().catch(() => null) : null;
        return token ? { record, token } : null;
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
        // DX's store is named for this run, whatever else the CLI's settings name.
        const env = {
            ...process.env,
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
        send(404, "text/plain", "Not found");
    }

    // --- picking up a launch again ----------------------------------------------------------------

    // A launch this Copilot session started, and an earlier process of it didn't finish, goes on: while it has the
    // CLI to install, or an organization to build once it is.
    function resume() {
        const own = session()?.sessionId;
        for (const record of launches()) {
            const installed = record.steps.cli?.state === "DONE";
            if (record.copilotSession !== own || (installed ? !record.organization : !record.cgpToken)) {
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
    const fields = [{ ...organizationField(given), optional: true }];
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

// The organizations DX's store has LSTs for, read with a token of DX's own. An empty list before the first
// publish, and null when DX doesn't answer or won't say.
async function storedOrganizations(api, token, signal) {
    try {
        const response = await fetch(`${api}/${REPOS_CSV}`, { headers: { Authorization: `Bearer ${token}` }, signal });
        if (response.status === 404) {
            return [];
        }
        return response.ok ? organizationsIn(await response.text()) : null;
    } catch {
        return null;
    }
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
// as every one was before the extension used a mod already on the machine.
function cliNow(record) {
    const { how, signedIn } = record.steps.cli ?? {};
    if (how !== "point") {
        return `The Moderne CLI on this machine was installed from ${record.host} and is signed in to it.`;
    }
    return signedIn === false
        ? `The Moderne CLI on this machine now uses ${record.host}. It did not take the token Moderne gave it, so the ` +
          `user signs it in with mod login. Its log is ${join(launchesDir(), `${record.name}-install.log`)}.`
        : `The Moderne CLI on this machine now uses ${record.host} and is signed in to it.`;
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
