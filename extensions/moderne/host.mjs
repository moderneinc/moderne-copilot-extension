// What the extension's parts share: the log, where mod keeps its files, and finding and running the
// programs the extension starts. stdout is Copilot's JSON-RPC channel, so nothing prints there. Logs go
// to stderr, which Copilot keeps in its logs directory.
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export function log(message) {
    process.stderr.write(`[moderne] ${new Date().toISOString()} ${message}\n`);
}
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
    for (const dir of dirs.filter((d) => isAbsolute(d))) {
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

// mod.cmd needs cmd.exe on Windows, so there the command is one line, its arguments quoted when they
// need it. Callers pass only checked values and the paths this extension made.
export function spawnMod(mod, args, options = {}) {
    if (process.platform === "win32") {
        return spawn(commandLine([mod, ...args]), { ...options, shell: true, windowsHide: true });
    }
    return spawn(mod, args, options);
}

// A command for cmd.exe as one line, each part quoted when it needs it.
export function commandLine(parts) {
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
// Node runs a .cmd or .bat on Windows only through cmd.exe, so such a BROWSER runs as one line there, as spawnMod
// runs mod.cmd. Windows' own opener is rundll32, since cmd.exe would read the & of a sign-in page's query as a command.
export function openInBrowser(url) {
    const [command, args] = process.env.BROWSER ? [process.env.BROWSER, [url]]
        : process.platform === "darwin" ? ["open", [url]]
            : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
                : ["xdg-open", [url]];
    const options = { stdio: "ignore", detached: true, windowsHide: true };
    try {
        const child = process.platform === "win32" && /\.(cmd|bat)$/i.test(command)
            ? spawn(commandLine([command, ...args]), { ...options, shell: true })
            : spawn(command, args, options);
        child.on("error", (e) => log(`could not open ${url}: ${e.message}`));
        child.unref();
    } catch (e) {
        log(`could not open ${url}: ${e.message}`);
    }
}

// What mod said went wrong, without the wrapper's own lines and download progress.
export function wentWrong(stderr) {
    const lines = stderr.split(/\r?\n|\r/)
        .filter((line) => line.trim() && !line.startsWith("[modw]") && !/^[\s#=O-]+(\d+(\.\d+)?%)?\s*$/.test(line));
    const at = lines.findIndex((line) => line.includes("What went wrong"));
    return (at >= 0 ? lines.slice(at + 1) : lines).filter((line) => !/^MOD FAILED/.test(line)).join("\n").slice(0, 1000);
}
