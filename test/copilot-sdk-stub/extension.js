// Stub of @github/copilot-sdk/extension for testing the Moderne extension without Copilot.
// Records what the extension does to HARNESS_OUT (JSON lines). Reads stdin like the real SDK,
// so closing the extension's stdin ends the "connection".
//   TAKE=before|never   emit user.message before send returns, or never (default: TAKE_DELAY_MS later)
//   SEND_FAIL=<text>    send rejects for prompts containing <text>
//   CALL_TOOL=<json>    array of argument objects; the first tool is called with each, in order
//   CALL_TOOL_DELAY_MS  delay before the first tool call (default 50)
//   HARNESS_SESSION_ID  the Copilot session's id (default "harness")
//   HARNESS_WORKSPACE_PATH  the session's workspacePath (default none, as with infinite sessions off)
//   CALL_TOOL_NAME      the tool CALL_TOOL calls, by name (default the first)
//   ELICIT=<json>       the host shows dialogs, and answers each session.ui.elicitation with the next of these
//                       results in turn, such as {"action":"accept","content":{...}}; past the last, it cancels
//   STUB_MCP_FAIL=1     session.rpc.mcp's restartServer and startServer reject
//   STUB_MCP_SERVERS=<json>  what session.rpc.mcp.list answers, as its servers (default none)
//   STUB_ATTACH_FAIL=1  session.rpc.extensions.sendAttachmentsToMessage rejects, as a host without composer pills might
import { appendFileSync } from "node:fs";

const record = (o) => appendFileSync(process.env.HARNESS_OUT, JSON.stringify({ t: Date.now(), pid: process.pid, ...o }) + "\n");

export class CanvasError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

// As the SDK does: the actions' handlers stay here, and only their name, description and input schema are declared.
export function createCanvas({ open, onClose, actions, ...declaration }) {
    return {
        declaration: actions ? { ...declaration, actions: actions.map(({ handler, ...action }) => action) } : declaration,
        open, onClose, actions: actions ?? [],
    };
}

export async function joinSession(config = {}) {
    process.stdin.on("data", () => {});
    const handlers = [];
    let n = 0;
    const emit = (type, data) => {
        for (const h of handlers) {
            if (h.type === type || h.type === null) {
                h.fn({ type, data, id: `ev-${++n}`, timestamp: new Date().toISOString() });
            }
        }
    };
    const elicitAnswers = process.env.ELICIT ? JSON.parse(process.env.ELICIT) : null;
    const session = {
        sessionId: process.env.HARNESS_SESSION_ID ?? "harness",
        capabilities: { ui: { elicitation: !!elicitAnswers, canvases: true } },
        ui: {
            async elicitation(params) {
                const answer = elicitAnswers?.shift() ?? { action: "cancel" };
                record({ kind: "elicitation", params, answer: { action: answer.action } });
                return answer;
            },
        },
        rpc: {
            // As the host does for a live session: it restarts or starts one MCP server with the config given. The
            // record keeps the server's name and URL, never its headers. STUB_MCP_FAIL plays a host that can't.
            mcp: {
                ...Object.fromEntries(["restartServer", "startServer"].map((method) => [method, async ({ serverName, config }) => {
                    if (process.env.STUB_MCP_FAIL) {
                        throw new Error("fake: no MCP server changes in this session");
                    }
                    record({ kind: `mcp.${method}`, serverName, url: config?.url ?? null });
                }])),
                // As the host does: the servers this session has, from every config, and switching one off for it.
                async list() {
                    return { servers: JSON.parse(process.env.STUB_MCP_SERVERS || "[]") };
                },
                async disable({ serverName }) {
                    record({ kind: "mcp.disable", serverName });
                },
            },
            // As the host does: what an extension pushes waits in the chat box as a pill for the user's next message.
            extensions: {
                async sendAttachmentsToMessage(params) {
                    if (process.env.STUB_ATTACH_FAIL) {
                        throw new Error("fake: no composer here");
                    }
                    record({ kind: "attachments", params });
                },
            },
            canvas: {
                // As the host does: it asks the canvas that declared the id to open, and shows what it answers.
                async open({ canvasId, instanceId, input }) {
                    const canvas = config.canvases.find((c) => c.declaration.id === canvasId);
                    if (!canvas) {
                        throw new Error(`no canvas ${canvasId}`);
                    }
                    const result = await canvas.open({ sessionId: "harness", extensionId: "user:moderne", canvasId, instanceId, input });
                    record({ kind: "canvas.rpc-open", canvasId, instanceId, input, result });
                    return { instanceId, canvasId, url: result.url };
                },
            },
        },
        workspacePath: process.env.HARNESS_WORKSPACE_PATH || undefined,
        async send(options) {
            const messageId = `msg-${process.pid}-${++n}`;
            record({ kind: "send", messageId, options });
            if (process.env.SEND_FAIL && options.prompt.includes(process.env.SEND_FAIL)) {
                throw new Error("fake send failure");
            }
            const take = () => emit("user.message", { messageId, content: options.prompt, source: options.source });
            if (process.env.TAKE === "before") {
                take();
            } else if (process.env.TAKE !== "never") {
                setTimeout(take, Number(process.env.TAKE_DELAY_MS || 300));
            }
            return messageId;
        },
        on(typeOrFn, fn) {
            handlers.push(typeof typeOrFn === "function" ? { type: null, fn: typeOrFn } : { type: typeOrFn, fn });
            return () => {};
        },
        async log(message, options) {
            record({ kind: "log", message, options });
        },
    };
    record({
        kind: "join",
        tools: (config.tools || []).map(({ handler, ...t }) => t),
        canvases: (config.canvases || []).map((c) => c.declaration),
        configKeys: Object.keys(config),
    });
    // CANVAS_OPS: array of { open: { instanceId, input } }, { close: { instanceId } } or { action: { instanceId,
    // actionName, input } }, as invoke_canvas_action calls one, in order. An op's canvas names the canvas by id; the
    // first canvas is the default.
    if (process.env.CANVAS_OPS) {
        setTimeout(async () => {
            for (const op of JSON.parse(process.env.CANVAS_OPS)) {
                const canvas = config.canvases.find((c) => c.declaration.id === op.canvas) ?? config.canvases[0];
                if (op.wait) {
                    await new Promise((r) => setTimeout(r, op.wait));
                    continue;
                }
                try {
                    if (op.open) {
                        const result = await canvas.open({ sessionId: "harness", extensionId: "user:moderne", canvasId: canvas.declaration.id, ...op.open });
                        record({ kind: "canvas.open", op: op.open, result });
                    } else if (op.action) {
                        const action = canvas.actions.find((a) => a.name === op.action.actionName);
                        const result = await action.handler({ sessionId: "harness", extensionId: "user:moderne", canvasId: canvas.declaration.id,
                            input: {}, session: { workingDirectory: process.cwd() }, ...op.action });
                        record({ kind: "canvas.action", op: op.action, result });
                    } else {
                        await canvas.onClose?.({ sessionId: "harness", extensionId: "user:moderne", canvasId: canvas.declaration.id, ...op.close });
                        record({ kind: "canvas.close", op: op.close });
                    }
                } catch (e) {
                    record({ kind: "canvas.error", op, code: e.code, error: e.message });
                }
            }
        }, 50);
    }
    if (process.env.CALL_TOOL) {
        setTimeout(async () => {
            for (const args of JSON.parse(process.env.CALL_TOOL)) {
                const tool = process.env.CALL_TOOL_NAME
                    ? config.tools.find((t) => t.name === process.env.CALL_TOOL_NAME)
                    : config.tools[0];
                const controller = new AbortController();
                const t0 = Date.now();
                try {
                    const result = await tool.handler(args, { toolName: tool.name, signal: controller.signal });
                    record({ kind: "tool", args, result, ms: Date.now() - t0 });
                } catch (e) {
                    record({ kind: "tool", args, error: e.message, ms: Date.now() - t0 });
                } finally {
                    controller.abort(); // the real SDK aborts the signal once the handler returns
                }
            }
        }, Number(process.env.CALL_TOOL_DELAY_MS || 50));
    }
    return session;
}
