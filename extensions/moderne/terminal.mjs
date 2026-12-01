// Opens a terminal of its own that runs a script, for a session that keeps running after the tool returns. It is
// a new cmux tab when the extension runs inside cmux. Else it is a new Ghostty window, or a Terminal window on
// macOS. On Windows it is a new Windows Terminal window, or a console window. On Linux it is the first terminal
// found. MODERNE_TERMINAL names another program, which gets the script's path as its one argument.
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { commandLine } from "./host.mjs";

// The terminals tried on Linux, in order, and how each takes the command to run.
const LINUX_TERMINALS = [
    ["x-terminal-emulator", (cmd) => ["-e", ...cmd]],
    ["gnome-terminal", (cmd) => ["--", ...cmd]],
    ["konsole", (cmd) => ["-e", ...cmd]],
    ["xfce4-terminal", (cmd) => ["-x", ...cmd]],
    ["kitty", (cmd) => cmd],
    ["alacritty", (cmd) => ["-e", ...cmd]],
    ["wezterm", (cmd) => ["start", "--", ...cmd]],
    ["foot", (cmd) => cmd],
    ["xterm", (cmd) => ["-e", ...cmd]],
];
// A launcher that is still running this long after it started has opened its terminal.
const SETTLE_MS = 3_000;

/**
 * How to open a terminal that runs `script` in `folder`: { where, command, args, verbatim }. `where` says it for the
 * agent. Answers null when there is no terminal to open. `platform`, `env`, `exists` and `home` are this machine's
 * unless a test gives others.
 */
export function terminalFor({ script, folder, title }, {
    platform = process.platform, env = process.env, exists = isFile, home = homedir(),
} = {}) {
    const windows = platform === "win32";
    const onPath = (name) => (env.PATH ?? env.Path ?? "").split(windows ? ";" : ":").filter(Boolean)
        .map((dir) => join(dir, name)).find(exists) ?? null;
    if (env.MODERNE_TERMINAL) {
        return { where: `a new terminal from ${env.MODERNE_TERMINAL}`, command: env.MODERNE_TERMINAL, args: [script] };
    }
    const shell = ["/bin/sh", script];
    if (!windows && env.CMUX_SOCKET_PATH && env.CMUX_WORKSPACE_ID) {
        const cmux = [env.CMUX_BUNDLED_CLI_PATH, "/Applications/cmux.app/Contents/Resources/bin/cmux"]
            .find((path) => path && exists(path)) ?? onPath("cmux");
        if (cmux) {
            return { where: "a new cmux tab in this workspace", command: cmux, args: ["new-surface", "--type", "terminal",
                "--workspace", env.CMUX_WORKSPACE_ID, "--working-directory", folder, "--command", shell.map(quoteSh).join(" "),
                "--focus", "false"] };
        }
    }
    if (platform === "darwin") {
        const ghostty = ["/Applications/Ghostty.app", join(home, "Applications", "Ghostty.app")]
            .find((app) => exists(join(app, "Contents", "Info.plist")));
        return ghostty
            ? { where: "a new Ghostty window", command: "open", args: ["-na", ghostty, "--args", `--working-directory=${folder}`, "-e", ...shell] }
            : { where: "a new Terminal window", command: "open", args: ["-a", "Terminal", script] };
    }
    if (windows) {
        const wt = onPath("wt.exe") ?? [join(env.LOCALAPPDATA ?? "", "Microsoft", "WindowsApps", "wt.exe")].find(exists);
        if (wt) {
            // Windows Terminal reads a semicolon as the end of a command.
            const escape = (s) => s.replaceAll(";", "\\;");
            return { where: "a new Windows Terminal window", command: wt,
                args: ["-w", "new", "new-tab", "--title", title, "-d", escape(folder), "cmd.exe", "/k", escape(script)] };
        }
        // cmd's start takes the window's title first, and /s keeps the quotes inside the command.
        return { where: "a new console window", command: env.ComSpec || "cmd.exe", verbatim: true,
            args: [`/d /s /c "start "${title.replaceAll('"', "")}" /d "${folder}" cmd.exe /k "${script}""`] };
    }
    const own = env.TERMINAL ? [[env.TERMINAL, (cmd) => ["-e", ...cmd]]] : [];
    for (const [name, argsOf] of [...own, ...LINUX_TERMINALS]) {
        const found = name.includes("/") ? (exists(name) ? name : null) : onPath(name);
        if (found) {
            return { where: `a new ${name.split("/").at(-1)} window`, command: found, args: argsOf(shell) };
        }
    }
    return null;
}

/**
 * Opens the terminal, and answers where once it has. A launcher that exits with an error within a few seconds
 * throws with what it printed, which goes to `log` meanwhile.
 */
export async function openTerminal(how, logFile) {
    const out = openSync(logFile, "a");
    let child;
    try {
        const options = { detached: true, stdio: ["ignore", out, out], windowsHide: false };
        child = process.platform === "win32" && /\.(cmd|bat)$/i.test(how.command)
            ? spawn(commandLine([how.command, ...how.args]), { ...options, shell: true })
            : spawn(how.command, how.args, { ...options, windowsVerbatimArguments: !!how.verbatim });
    } finally {
        closeSync(out);
    }
    const ended = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), SETTLE_MS);
        child.on("error", (e) => {
            clearTimeout(timer);
            resolve({ error: e.message });
        });
        child.on("exit", (code) => {
            clearTimeout(timer);
            resolve({ code });
        });
    });
    child.unref();
    if (ended?.error || (ended && ended.code !== 0)) {
        let said = "";
        try {
            said = readFileSync(logFile, "utf8").trim().split(/\r?\n/).slice(-4).join(" ");
        } catch {
            // nothing printed
        }
        throw new Error(`${how.command} ${ended.error ? `did not start: ${ended.error}` : `exited with ${ended.code}`}.` +
            (said ? ` It said: ${said}` : ""));
    }
    return how.where;
}

// A word for sh, in single quotes.
export function quoteSh(word) {
    return `'${String(word).replaceAll("'", "'\\''")}'`;
}

function isFile(path) {
    try {
        return statSync(path).isFile() || statSync(path).isDirectory();
    } catch {
        return false;
    }
}
