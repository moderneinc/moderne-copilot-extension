// The moderne_unbox tool and the moderne-unbox canvas. DEVELOPMENT.md's "How setup works" walks through the steps.
//
// It first asks which Moderne to use: one the Moderne CLI has a profile for, or another, by a Code Genome Project
// token or an address. A Moderne the CLI is signed in to needs no token and no CGP. The tool asks which organization
// to add and builds it with the CLI's own token, in that Moderne's working set, since --sync-csv clones and deletes one
// repository at a time.
//
// The extension keeps no files of its own about a Moderne. The CLI's profiles say which Modernes there are, and the
// working set's .moderne folder, which mod writes, says what was built there and whether a build is still running. The
// logs of the CLI's setup and of a build go to the system's temporary folder.
//
// The CGP token is only for CGP and never reaches the agent. It stays in this process until the DX is ready. People
// sign in to a DX that CGP starts now with their GitHub account. One it started before has an admin user, whose
// password stays in this process and the canvases.
//
// The canvas is served like the others, by canvas-server.mjs. It answers GET, and POST only for the user's answers,
// from its own page.
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync,
    writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createCanvas } from "@github/copilot-sdk/extension";
import { canvasViews, serveCanvas } from "./canvas-server.mjs";
import { cliHome, failure, findMod, kill, log, openInBrowser, spawnMod } from "./host.mjs";

const PAGE = new URL("./unbox.html", import.meta.url);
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
// the progress bar each step fills, and `expected` how long it usually takes, in seconds, so the bar keeps moving. A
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
// A Moderne's working set, where its organizations are built: ~/moderne/<its host, with a dash for each dot and colon>.
const workingSetOf = (host) => join(homedir(), "moderne", nameOf(host));
// The log of one of a Moderne's steps, "install" or "publish", in a folder of the temporary folder only its owner reads.
function logOf(record, what) {
    const dir = join(tmpdir(), "moderne-unbox");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return join(dir, `${nameOf(record.host)}-${what}.log`);
}
// How long a build that hasn't ended may write nothing before it counts as stopped. A Gradle project's prebuild can
// run that long between the lines it writes.
const BUILD_QUIET_MS = 30 * 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// " It said: <text>", or nothing where there is no text.
const itSaid = (text) => (text ? ` It said: ${text}` : "");

// Something the user can act on, worded for them. Anything else that goes wrong is a bug, logged with its stack.
// `headline` replaces the canvas's headline, for an end that isn't Moderne failing.
class UnboxError extends Error {
    constructor(message, headline = null) {
        super(message);
        this.headline = headline;
    }
}

/**
 * The moderne_unbox tool and the moderne-unbox canvas, for joinSession. `session()` is called only once the
 * session has joined, since the tool and canvas are declared before it exists.
 */
export function unbox(session) {
    let launch = null; // this session's launch: its record, and what the page shows
    const builds = new Map(); // working set -> the build this process started there and is still running
    // Every panel shows the one launch, so they share one server.
    const views = canvasViews(() => serveCanvas("the unbox canvas", respond));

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

    // How much of the bar is filled: each step done, in whatever order CGP finished them. The step the headline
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

    // Asks in the canvas, which this opens. With `dialog`, it asks in the host's dialog instead where there is one.
    // Only the tool's own questions use it, since the Copilot app can leave a dialog asked after the tool returned
    // unseen. `fields` are what the user fills in, with `value` filled in already: a text input, or a list to pick one
    // from where the field has `options`, each { id, title }. `choices` are the buttons they pick from. In a dialog every
    // field is required, since Accept picks the first choice and Decline or Cancel dismisses it. `message` replaces the
    // dialog's headline and text, and `note` says what was wrong with the last answer. Answers with { field: value }
    // and the choice's id, or null when they dismiss it.
    async function ask(question, { dialog = false } = {}) {
        if (dialog && elicits()) {
            const properties = {};
            for (const field of question.fields ?? []) {
                properties[field.id] = {
                    type: "string",
                    title: field.label,
                    description: field.description,
                    ...(field.options ? { oneOf: field.options.map(({ id, title }) => ({ const: id, title })) } : { minLength: 1 }),
                    ...(field.value ? { default: field.value } : {}),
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
            const value = String(body.values?.[field.id] ?? "");
            values[field.id] = !field.options || field.options.some((o) => o.id === value) ? value : "";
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
        description: "Set up Moderne for a GitHub organization. The user picks a Moderne the Moderne CLI has a profile " +
            "for, or sets up a new connection with their Code Genome Project token or a Moderne URL. It sets up the " +
            "Moderne CLI for it, and builds the organization's LSTs on this machine. Call it again to add another GitHub organization, or to " +
            "use another Moderne. It asks the user which Moderne, for any token or address, and for the organization " +
            "itself, so never ask for the token in the conversation. The moderne-unbox canvas shows Moderne being set " +
            "up. You get a message as each step finishes.",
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
        const known = await knownModernes().catch((e) => {
            log(`could not list the Moderne CLI's profiles: ${e.stack || e}`);
            return { modernes: [], profiles: null };
        });
        const work = () => choose(known, given);
        if (elicits()) {
            return await work();
        }
        // With no dialogs, the canvas asks. The tool can't wait that long, so the rest happens as the user answers.
        work().then((said) => tell(typeof said === "string" ? said : said.textResultForLlm),
            (e) => log(`could not unbox: ${e.stack || e}`));
        return known.modernes.length
            ? "The moderne-unbox canvas asks the user which Moderne to set up: one the Moderne CLI has a profile for, or " +
              "a new connection. Tell them to answer it there. You get a message once they answer."
            : "The moderne-unbox canvas is open and asks the user for their Code Genome Project token. Tell them to answer " +
              "it there. You get a message once they answer.";
    }

    // Asks which Moderne, where the CLI has a profile for any, and goes on with the one the user picks. A new connection
    // asks for a token or an address.
    async function choose({ modernes, profiles }, given) {
        if (!modernes.length) {
            return unboxNow(given);
        }
        const picked = await askModerne(modernes);
        if (picked === null) {
            launch = null;
            return "The user closed the dialog, so nothing was started.";
        }
        const chosen = modernes.find((m) => m.id === picked);
        return chosen ? addTo(chosen, profiles, given) : unboxNow(given);
    }

    // The first question where the CLI knows a Moderne: each one it has a profile for, the active one first and picked,
    // and a new connection. Answers the picked one's id, "other", or null when the user closes it.
    async function askModerne(modernes) {
        const ordered = [...modernes].sort((a, b) => Number(b.active) - Number(a.active));
        const asked = await ask({
            id: "moderne",
            headline: "Unbox Moderne",
            text: "Use a Moderne the Moderne CLI has a profile for, or set up a new connection.",
            fields: [{ id: "moderne", label: "Moderne", value: ordered[0].id,
                options: [...ordered.map((m) => ({ id: m.id, title: titleOf(m) })),
                    { id: OTHER, title: "Set up a new connection with either a Code Genome Project token or Moderne URL" }] }],
            choices: [{ id: "go", label: "Continue" }, { id: "later", label: "Not now" }],
        }, { dialog: true });
        if (!asked || asked.choice !== "go") {
            return null;
        }
        return asked.moderne || OTHER;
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
            const host = hostOf(instance.url);
            const record = {
                name: instance.name,
                host,
                url: instance.url,
                api: instance.api,
                state: instance.state,
                startedAt: new Date().toISOString(),
                cgpToken: token,
                via: "cgp",
                workingSet: workingSetOf(host),
                signIn: signInFrom(instance.signIn) ?? undefined,
                admin: adminOf(instance.admin) ?? undefined,
                steps: stepsOf(instance, {}),
            };
            if (building(record)) {
                return endWhileBuilding(record);
            }
            launch.record = record;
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
                text: "Use the Code Genome Project token Moderne gave you, or your Moderne's URL.",
                note,
                fields: [{ id: "token", label: "Code Genome Project token or Moderne URL", example: "cgp_… or acme.moderne.io",
                    description: "A token starts with cgp_. A URL looks like acme.moderne.io." }],
            }, { dialog: true });
            if (!asked) {
                return null;
            }
            const answer = tokenOrAddress(asked.token);
            if (answer) {
                return answer;
            }
            note = "That is not a Code Genome Project token or a Moderne URL.";
        }
    }

    // A Moderne the user has, at the address they gave. CGP isn't asked.
    function connectNow(url, given) {
        const record = upAlready(url);
        if (building(record)) {
            return endWhileBuilding(record);
        }
        launch.record = record;
        follow(record, given).catch((e) => fail("The Moderne CLI is not set up", e));
        return `Next the Moderne CLI on this machine is set up for Moderne at ${url}. ${NEXT}`;
    }

    // A Moderne that is up already, at an address, as the record the steps follow. Only the CLI's step is left.
    function upAlready(url, profile = undefined) {
        const host = hostOf(url);
        const now = new Date().toISOString();
        return {
            name: nameOf(host),
            host,
            url,
            state: "READY",
            via: "address",
            startedAt: now,
            workingSet: workingSetOf(host),
            profile,
            steps: Object.fromEntries([...CGP_STEPS, "start"].map((id) => [id, { state: "DONE", since: now }])),
        };
    }

    // A Moderne the CLI has a profile for. No token, and no CGP. One the profile is signed in to is asked about at once:
    // which organization to add, in a dialog where there is one. One it isn't signed in to signs in first, in the
    // background, and the canvas asks the question after it. A Moderne that keeps no LSTs from this machine only has
    // Copilot's MCP server pointed at it. Either way its profile becomes the active one, so the agent's commands reach it.
    async function addTo(chosen, profiles, given) {
        const record = upAlready(chosen.url, chosen.profile ?? undefined);
        launch.record = record;
        if (building(record)) {
            return endWhileBuilding(record);
        }
        try {
            const api = chosen.profile ? await apiOf(chosen.profile) : null;
            if (api) {
                record.api = api;
            }
            await findStore(record);
            const token = chosen.loggedIn === false ? null : await tenantToken(record.profile).catch(() => null);
            const listing = !token ? null : record.store === false ? await checkSignIn(findMod(), record)
                : await readStore(record.api, token, AbortSignal.timeout(PEEK_MS));
            if (listing?.status === 403) {
                throw noPublish(record);
            }
            if (!token || listing?.status === 401) {
                openCanvas();
                follow(record, given).catch((e) => fail("The Moderne CLI is not set up", e));
                return (token ? `The Moderne CLI's sign-in to ${record.host} no longer works, so it signs in again. `
                    : `The Moderne CLI isn't signed in to ${record.host}, so it signs in. `) +
                    "The moderne-unbox canvas shows it. You get a message when the user needs to do something there.";
            }
            const mcp = await bindMcp(record, token);
            const active = await makeActive(record, profiles) ? `The Moderne CLI's active profile is now ${record.profile}. ` : "";
            if (record.store === false) {
                launch.done = true;
                return `Moderne at ${record.url} keeps no LSTs from this machine, so nothing is built here. ${active}` +
                    `The agent's mod commands and Copilot's Moderne MCP server use it.${mcp}`;
            }
            const stored = listing?.organizations ?? null;
            const org = await askOrganization(organizationQuestion(record, stored, given), { dialog: true });
            if (!org) {
                launch.done = true;
                return `The user chose not to add a GitHub organization to Moderne at ${record.url} now, so nothing was ` +
                    `built. ${active}${mcp}`.trimEnd();
            }
            const holds = stored === null ? "" : stored.length ? `Moderne at ${record.url} already has LSTs for ${listed(stored)}. `
                : `Moderne at ${record.url} has no LSTs yet. `;
            return holds + active + await startBuild(record, org, token, !stored?.length) + mcp;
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
        await runOrStop(findMod(), ["config", "profiles", "use", record.profile], logOf(record, "install"),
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
        const body = await response.json().catch(() => null);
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
        if (!NAME.test(name) || ![url, api].every((origin) => /^https?:\/\/[^/\s]+$/.test(origin))) {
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
    async function follow(record, given) {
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
        }
        delete record.cgpToken;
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
        tell(await startBuild(record, org, token, !stored.length));
    }

    // Runs one of this extension's own steps, marking it running and then done. The work may note more on the step.
    async function mark(record, id, work) {
        if (record.steps[id]?.state === "DONE") {
            return undefined;
        }
        record.steps[id] = { state: "RUNNING", since: new Date().toISOString() };
        const result = await work();
        record.steps[id] = { ...record.steps[id], state: "DONE" };
        return result;
    }

    // Sets up the Moderne CLI for the DX: installed, pointed at it and signed in, with the DX's store as where its LSTs
    // go. Each login makes a new personal access token, so a CLI already pointed at the DX keeps its sign-in while the
    // store takes it. The step notes whether mod was installed. Answers the CLI's token and what the store lists.
    async function setUpCli(record) {
        const logFile = logOf(record, "install");
        writeFileSync(logFile, "", { mode: 0o600 });
        let mod = findMod();
        record.steps.cli = { ...record.steps.cli, how: mod ? "point" : "install" };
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
                // The CLI finds the API at api.<host>. A Moderne may name another.
                const api = record.api && record.api !== defaultApi(record.url) ? ["--api", record.api] : [];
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

    // The profile this Moderne's settings go in, made the active profile unless it is already. It is the profile the
    // user picked, else a profile whose tenant is the Moderne, else the active profile while it has no tenant, else one
    // named after the Moderne's host as DX's installer names it. A profile of a Moderne App isn't used. The record and
    // its cli step keep the name.
    async function useProfile(mod, record, profiles, logFile) {
        const ours = (p) => !p.app && !!p.tenant && isTenant(record, p.tenant);
        const active = profiles.find((p) => p.active);
        const named = profileNameOf(record);
        let chosen = profiles.find((p) => p.name === record.profile && ours(p)) ??
            (active && ours(active) ? active : profiles.find(ours)) ?? (active && !active.tenant ? active : null) ??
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
            const why = ended.timedOut ? ` within ${ended.timedOut} minutes.` : `.${itSaid(ended.error ?? failureOf(output))}`;
            throw new UnboxError(`The Moderne CLI did not sign in to ${record.host}${why} Its log is ${logFile}.`,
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
                if (signedIn) {
                    return;
                }
                if (/^Login successful/m.test(output)) {
                    // What is left is the token and the recipe marketplace's sync.
                    signedIn = true;
                    launch.signingIn = null;
                    clearTimeout(timer);
                    timer = stop(INSTALL_TIMEOUT_MS);
                } else if (!launch.signingIn) {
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
            throw new UnboxError(`${what}${itSaid(failureOf(output))} Its log is ${logFile}.`, "The Moderne CLI is not set up");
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
            const how = ended.timedOut ? `did not finish within ${INSTALL_TIMEOUT_MS / 60_000} minutes` : "failed";
            throw new UnboxError(`curl -fsSL ${record.url}/cli | bash ${how}.${itSaid(lastLines(logFile, 6))} Its log is ${logFile}.`);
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

    // The Modernes the Moderne CLI has a profile for, as the first question lists them, and its profiles. A profile of a
    // Moderne App isn't listed. A CLI from before profiles lists the tenant it calls, if any.
    async function knownModernes() {
        const mod = findMod();
        if (!mod) {
            return { modernes: [], profiles: null };
        }
        const profiles = await listProfiles(mod);
        if (profiles) {
            return { profiles, modernes: modernesIn(profiles) };
        }
        const tenant = await tenantOf(mod);
        return { profiles: null, modernes: tenant && hostOf(tenant)
            ? [{ id: hostOf(tenant), profile: null, url: tenant, host: hostOf(tenant), active: true, loggedIn: null }] : [] };
    }

    // Starts a build in the background and opens the code graph canvas on it. The build outlives this process,
    // so a Copilot session that ends doesn't stop it. Answers what the agent hears about it.
    async function startBuild(record, organization, token, first) {
        const mod = findMod();
        if (!mod) {
            throw new UnboxError(`There is no mod on this machine. The log of the Moderne CLI's install is ${logOf(record, "install")}.`);
        }
        mkdirSync(record.workingSet, { recursive: true });
        const logFile = logOf(record, "publish");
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
        const build = { organization, log: logFile, command: `mod ${args.join(" ")}` };
        builds.set(record.workingSet, build);
        child.on("close", (code) => buildEnded(record, build, code));
        launch.done = true;
        log(`started the build of ${organization} for ${record.host} as ${child.pid}`);
        await openCodeGraph(record);
        return `The build of ${organization} started on this machine: ${build.command}. ` +
            "The moderne-code-graph canvas draws it as it parses. It takes about a minute for each repository." + (first
            ? " While it runs, ask the user whether they want their team to run mod copilot chat agents on machines of their " +
              "own, and whether to keep the LSTs fresh as commits land. The moderne-team-agents and moderne-fresh-lsts skills say how."
            : "");
    }

    // A build's end, in a message.
    function buildEnded(record, build, code) {
        const summary = lastLines(build.log, 40).match(/Published \d+ LSTs?;[^\n]*/)?.[0];
        if (builds.get(record.workingSet) === build) {
            builds.delete(record.workingSet);
        }
        tell(code === 0 || summary
            ? [`The build of ${build.organization} finished.`, summary, `Moderne at ${record.url} now has the organization's LSTs.`,
                "The code graph canvas offers to open Moderne or start an agent."].filter(Boolean).join(" ")
            : `The build of ${build.organization} stopped with exit code ${code}. Its log is ${build.log}.`);
    }

    // The code graph canvas of the Moderne's folder. It shows the folder's newest build, so each build opens the same one.
    async function openCodeGraph(record) {
        try {
            await session().rpc.canvas.open({
                canvasId: CODE_GRAPH_CANVAS_ID,
                instanceId: `${CODE_GRAPH_CANVAS_ID}-${nameOf(record.host)}`,
                input: { workingSet: record.workingSet, moderne: moderneId(record) },
            });
        } catch (e) {
            log(`could not open the code graph canvas: ${e.message}`);
            tell(`Open the moderne-code-graph canvas with workingSet ${record.workingSet} and moderne ${moderneId(record)}, ` +
                "so the user sees the build.");
        }
    }

    // A launch that failed in the background, in the canvas and in a message.
    function fail(headline, e) {
        const shown = showFailure(headline, e, "unbox failed");
        tell(`${shown.headline}: ${shown.message}`);
    }

    // A failure inside the tool call: the canvas shows it, and the agent reads it as the tool's result.
    function failedNow(what, e, headline = what) {
        return failure(what, showFailure(headline, e, "could not unbox").message);
    }

    // Shows the failure in the canvas under the error's own headline, or `headline` when it has none, and answers both.
    // Anything but an UnboxError is a bug, logged with its stack after `logged`.
    function showFailure(headline, e, logged) {
        const shown = { headline: e?.headline ?? headline, message: e instanceof UnboxError ? e.message : `${e.message || e}` };
        if (!(e instanceof UnboxError)) {
            log(`${logged}: ${e.stack || e}`);
        }
        if (launch) {
            launch.failure = shown;
        }
        return shown;
    }

    // Whether a build is still running in the Moderne's working set: one this process started, or one another left
    // running, as mod's own record of it says.
    function building(record) {
        return builds.has(record.workingSet) || !!latestBuild(record.workingSet)?.running;
    }

    // Ends this launch at a build this machine is still running for the Moderne. Answers what the agent hears.
    function endWhileBuilding(record) {
        launch.record = record;
        launch.done = true;
        const organization = builds.get(record.workingSet)?.organization ?? latestBuild(record.workingSet)?.organization;
        return `A build${organization ? ` of ${organization}` : ""} for Moderne at ${record.url} is still running on this ` +
            "machine. Wait until it finishes. Then call moderne_unbox again.";
    }

    // A message to the agent, queued behind what it is doing.
    function tell(prompt) {
        session()?.send({ prompt: `[Moderne] ${prompt}`, source: "system" })
            .catch((e) => log(`could not tell the agent: ${e.message}`));
    }

    // --- the canvas -------------------------------------------------------------------------------

    // Opened by the extension itself, so it doesn't wait on the agent. A host that can't asks the agent to.
    async function openCanvas() {
        if (views.open) {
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
        description: "Moderne being set up for this session: each step as it happens, and how to sign in " +
            "once it is ready. moderne_unbox opens it.",
        inputSchema: { type: "object", properties: {} },
        open: async ({ instanceId }) => {
            const url = await views.show(instanceId, CANVAS_ID);
            return { url, title: launch?.record?.host ? `Moderne ${launch.record.host}` : "Moderne" };
        },
        onClose: ({ instanceId }) => views.close(instanceId),
    });

    async function respond({ req, route, fromPage, send }) {
        if (req.method === "GET" && route === "") {
            return send(200, "text/html; charset=utf-8", readFileSync(PAGE));
        }
        if (req.method === "GET" && route === "status") {
            return send(200, "application/json", JSON.stringify(statusOf()));
        }
        // POSTs come only from this page, and an answer has a JSON body.
        if (fromPage) {
            if (route === "answer" && /^application\/json\b/.test(req.headers["content-type"] ?? "")) {
                const body = await readBody(req);
                return answer(body) ? send(204, "text/plain", "") : send(409, "text/plain", "No such question");
            }
            if (route === "open" && launch?.record?.url) {
                openInBrowser(launch.record.url);
                return send(204, "text/plain", "");
            }
            if (route === "sign-in" && launch?.signingIn) {
                openInBrowser(launch.signingIn.url);
                return send(204, "text/plain", "");
            }
        }
        return false;
    }

    // The admin user whose password the canvases copy, for the Moderne at `host` that this process set up, or null.
    const adminFor = (host) => (launch?.record?.host === host ? adminShown(launch.record) : null);

    return { tool, canvas, adminFor };
}

// --- helpers --------------------------------------------------------------------------------------

/**
 * Removes what earlier versions kept in the CLI home's dx folder: a file for each Moderne they unboxed, which could
 * hold a CGP token or an admin's password, and the logs beside it. The folder goes too once nothing else is in it.
 */
export function forgetOldLaunches() {
    const dir = join(cliHome(), "dx");
    let names;
    try {
        names = readdirSync(dir);
    } catch {
        return;
    }
    for (const name of names.filter((n) => /^[a-z0-9-]+(\.json|-install\.log|-publish\.log)$/.test(n))) {
        rmSync(join(dir, name), { force: true });
    }
    try {
        rmdirSync(dir);
    } catch {
        // something else is in it
    }
}

/**
 * The Modernes the Moderne CLI has a profile for, as { id, profile, url, host, active, loggedIn, workingSet }. `id`
 * names one to the tools and canvases: its profile's name. A profile of a Moderne App, or with no tenant, isn't one.
 */
export async function cliModernes() {
    const mod = findMod();
    const profiles = mod ? await listProfiles(mod) : null;
    return profiles ? modernesIn(profiles) : [];
}

/**
 * The working set's latest build, as mod records it under .moderne: the organization it built, which mod writes as
 * `# @selected <organization>` atop repos-lock.csv, whether it ended, and whether it is still running. Null where
 * mod has built nothing there. A build that hasn't ended and has written nothing for BUILD_QUIET_MS stopped without
 * saying so, so it isn't running.
 */
export function latestBuild(workingSet) {
    const builds = join(workingSet, ".moderne", "build");
    let names;
    try {
        names = readdirSync(builds).filter((name) => /^\d{14}-/.test(name)).sort();
    } catch {
        return null;
    }
    if (!names.length) {
        return null;
    }
    const run = join(builds, names.at(-1));
    const ended = runEnded(join(run, "code-graph.db"));
    const written = Math.max(0, ...["code-graph.db", "code-graph.db-wal", "trace.csv"].map((file) => modifiedAt(join(run, file))));
    return { organization: selectedIn(workingSet), ended: ended === true,
        running: ended !== true && Date.now() - written < BUILD_QUIET_MS };
}

// Whether the build whose code graph is at `file` ended, as its run row says. Null where it can't be read.
function runEnded(file) {
    const sqlite = process.getBuiltinModule?.("node:sqlite");
    if (!sqlite || !existsSync(file)) {
        return null;
    }
    let db;
    try {
        db = new sqlite.DatabaseSync(file, { readOnly: true });
        const row = db.prepare("SELECT ended FROM run LIMIT 1").get();
        return row ? row.ended !== null : null;
    } catch {
        return null;
    } finally {
        db?.close();
    }
}

function modifiedAt(file) {
    try {
        return statSync(file).mtimeMs;
    } catch {
        return 0;
    }
}

// The organization mod's last --organization picked in the working set, from the line it writes atop repos-lock.csv.
function selectedIn(workingSet) {
    try {
        return /^# @selected (\S+)/m.exec(readFileSync(join(workingSet, ".moderne", "repos-lock.csv"), "utf8"))?.[1] ?? null;
    } catch {
        return null;
    }
}

// The Modernes among the CLI's profiles, as cliModernes() answers them.
function modernesIn(profiles) {
    return profiles.filter((p) => !p.app && p.tenant && hostOf(p.tenant)).map((p) => ({
        id: p.name,
        profile: p.name,
        url: p.tenant.replace(/\/+$/, ""),
        host: hostOf(p.tenant),
        active: !!p.active,
        loggedIn: typeof p.loggedIn === "boolean" ? p.loggedIn : null,
        workingSet: workingSetOf(hostOf(p.tenant)),
    }));
}

// What names a Moderne to the tools and canvases: its profile, else its host.
const moderneId = (record) => record.profile ?? record.host;

// A new connection, in the first question's list.
const OTHER = "other";

// A Moderne as the first question lists it: its host, and its profile where that is named otherwise than as DX's
// installer names it.
function titleOf(moderne) {
    const named = moderne.profile && ![moderne.host, moderne.host.replaceAll(":", "-")].includes(moderne.profile);
    return named ? `${moderne.host} (profile ${moderne.profile})` : moderne.host;
}

// The API address the CLI keeps in a profile for its tenant, or null.
async function apiOf(profile) {
    const mod = findMod();
    const { code, out } = mod ? await query(mod, ["config", "get", "tenant.apiHost"], profile) : { code: 1, out: "" };
    const api = out.trim().replace(/\/+$/, "");
    return code === 0 && /^https?:\/\/\S+$/.test(api) ? api : null;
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

// The admin user whose password the canvases copy, or null. A DX that people sign in to with GitHub has none.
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
    const fields = [{ id: "organization", label: "GitHub organization", example: "spring-petclinic", value: given ?? "",
        description: "Its repositories are built on this machine." }];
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
function addressOf(text) {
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
    throw new UnboxError(`${record.host} did not answer the Moderne CLI.${itSaid(failureOf(err || out))}`, "The Moderne CLI is not set up");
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

// The address of a hosted Moderne's MCP server: its API's /mcp.
const HOSTED_MCP = /^https:\/\/api\.([a-z0-9-]+\.)+moderne\.io\/mcp\/?$/i;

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
        (trimmed(server.url) === trimmed(url) || HOSTED_MCP.test(server.url)));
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

// Inside an agent, mod copilot chat gives Copilot a Moderne MCP server of its own, which files the agent's recipe runs
// under the agent's changeset. The hosted Moderne servers in Copilot's mcp-config.json, such as the one setup adds,
// don't, and the model can't tell the two apart. So this switches off, for this session only, each of those that another
// server, under another name, reaches at the same address. Where there is none, such as on a machine setup never ran
// on, it changes nothing. Answers the names it switched off.
export async function leaveAgentItsServer(session) {
    let configured;
    try {
        configured = JSON.parse(readFileSync(join(copilotHome(), "mcp-config.json"), "utf8"))?.mcpServers;
    } catch {
        return [];
    }
    const { servers = [] } = await session.rpc.mcp.list();
    const off = Object.entries(configured ?? {}).filter(([name, server]) => server?.type === "http" &&
        typeof server.url === "string" && HOSTED_MCP.test(server.url) &&
        servers.some((other) => other.name !== name && trimmed(other.url) === trimmed(server.url)))
        .map(([name]) => name);
    for (const serverName of off) {
        await session.rpc.mcp.disable({ serverName });
    }
    return off;
}

// The API the CLI finds for a tenant on its own: api.<host>.
function defaultApi(url) {
    const { protocol, host } = new URL(url);
    return `${protocol}//api.${host}`;
}

// Whether the CLI's tenant is this Moderne, by its own address or its API's.
function isTenant(record, tenant) {
    const host = hostOf(tenant);
    return !!host && (host === record.host || host === hostOf(record.api));
}

// A name for a Moderne at an address, for its working set and logs: its host, with a dash for each dot and colon.
function nameOf(host) {
    return host.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 63).replace(/-+$/, "");
}

// Whether the Moderne at an address keeps the LSTs this machine builds. Its installer at <url>/cli names that store as
// MODERNE_LST_PUBLISH_URL exactly where it keeps one, as Moderne DX does. The store's address gives the API's too,
// else the API stays the one the CLI named, else api.<host>.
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
    record.api = api ?? record.api ?? defaultApi(record.url);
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
