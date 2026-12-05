// What the extension's parts share: the log, where mod keeps its files, finding and running the programs
// the extension starts, and the failure a tool answers. stdout is Copilot's JSON-RPC channel, so nothing
// prints there. Logs go to stderr, which Copilot keeps in its logs directory.
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export function log(message) {
    process.stderr.write(`[moderne] ${new Date().toISOString()} ${message}\n`);
}
// A write to a closed stderr must not end the extension.
process.stderr.on("error", () => {});

// Where mod keeps its own files, which outlive Copilot's processes.
export function cliHome() {
    return process.env.MODERNE_CLI_HOME || join(homedir(), ".moderne", "cli");
}

// GUI apps on macOS start with a short PATH, so after the PATH this looks where the installers put mod.
export function findMod() {
    const windows = process.platform === "win32";
    const home = homedir();
    const dirs = [
        ...(process.env.PATH ?? "").split(delimiter),
        join(cliHome(), "bin"),
        ...(windows
            ? [join(process.env.ChocolateyInstall || "C:\\ProgramData\\chocolatey", "lib", "mod", "tools")]
            : [join(home, ".local", "bin"), join(home, "bin"), "/opt/homebrew/bin", "/usr/local/bin"]),
    ];
    for (const dir of dirs.filter(isAbsolute)) {
        const file = join(dir, windows ? "mod.cmd" : "mod");
        try {
            if (statSync(file).isFile()) {
                accessSync(file, constants.X_OK);
                return file;
            }
        } catch {
            // not here
        }
    }
    return null;
}

// mod, with no console window of its own on Windows.
export function spawnMod(mod, args, options = {}) {
    return spawnProgram(mod, args, { ...options, windowsHide: true });
}

// Node runs a .cmd or .bat on Windows only through cmd.exe, so there such a program runs as one line, its
// arguments quoted when they need it. Callers pass only checked values and the paths this extension made.
export function spawnProgram(command, args, options) {
    return process.platform === "win32" && /\.(cmd|bat)$/i.test(command)
        ? spawn(commandLine([command, ...args]), { ...options, shell: true })
        : spawn(command, args, options);
}

function commandLine(parts) {
    return parts.map((part) => (/^[\w@+=:,./\\-]+$/.test(part) ? part : `"${part}"`)).join(" ");
}

export function kill(child) {
    if (child.exitCode !== null || child.signalCode !== null) {
        return;
    }
    if (process.platform === "win32") {
        // cmd.exe runs mod.cmd, which runs Java, so end the whole tree.
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
        child.kill("SIGTERM");
    }
}

// A web page in the user's browser: the program in BROWSER when it is set, as other tools do, else the system's own.
// Windows' own opener is rundll32, since cmd.exe would read the & of a sign-in page's query as a command.
export function openInBrowser(url) {
    const [command, args] = process.env.BROWSER ? [process.env.BROWSER, [url]]
        : process.platform === "darwin" ? ["open", [url]]
            : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
                : ["xdg-open", [url]];
    const failed = (e) => log(`could not open ${url}: ${e.message}`);
    try {
        spawnProgram(command, args, { stdio: "ignore", detached: true, windowsHide: true }).on("error", failed).unref();
    } catch (e) {
        failed(e);
    }
}

// What mod said went wrong, without the wrapper's own lines and download progress.
export function wentWrong(stderr) {
    const lines = stderr.split(/\r?\n|\r/)
        .filter((line) => line.trim() && !line.startsWith("[modw]") && !/^[\s#=O-]+(\d+(\.\d+)?%)?\s*$/.test(line));
    const at = lines.findIndex((line) => line.includes("What went wrong"));
    return (at >= 0 ? lines.slice(at + 1) : lines).filter((line) => !/^MOD FAILED/.test(line)).join("\n").slice(0, 1000);
}

export function isFolder(path) {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

// A tool result that the agent reads as a failure, with the reason.
export function failure(what, reason) {
    return { textResultForLlm: `${what}: ${reason}`, resultType: "failure", error: reason };
}
