import { access, mkdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandResult, CommandRunner } from "../contracts.js";
import type { PromptIO } from "./runner.js";

export const SERVICE_UNIT_NAME = "t3-remote-mcp.service";

export type ServiceAction = "install" | "uninstall" | "status";

export interface ServiceDependencies {
  runner: CommandRunner;
  io?: Pick<PromptIO, "write">;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  systemdUserDir?: string;
  nodePath?: string;
  entryPath?: string;
}

function writeLine(io: Pick<PromptIO, "write"> | undefined, line: string): void {
  if (io) {
    io.write(line);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function resolveSystemdUserDir(
  env?: NodeJS.ProcessEnv,
  override?: string,
): string {
  if (override) {
    return override;
  }
  const source = env ?? process.env;
  const xdgConfigHome = nonEmpty(source.XDG_CONFIG_HOME);
  if (xdgConfigHome) {
    return path.join(xdgConfigHome, "systemd", "user");
  }
  const home = nonEmpty(source.HOME) ?? os.homedir();
  return path.join(home, ".config", "systemd", "user");
}

function resolveDefaultEntryPath(): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../bin.js",
  );
}

function quoteSystemdArg(arg: string): string {
  if (/[\s"'\\]/.test(arg)) {
    return `"${arg.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  }
  return arg;
}

export function renderSystemdUnit(options: {
  nodePath: string;
  entryPath: string;
}): string {
  const execStart = [
    quoteSystemdArg(options.nodePath),
    quoteSystemdArg(options.entryPath),
    "start",
  ].join(" ");

  return [
    "[Unit]",
    "Description=T3 Remote MCP Bridge",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function isSystemdUnavailable(result: CommandResult): boolean {
  if (result.exitCode === -1) {
    return true;
  }
  const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
  return (
    combined.includes("not been booted with systemd") ||
    combined.includes("failed to connect to bus") ||
    combined.includes("no medium found") ||
    combined.includes("enoent") ||
    combined.includes("not found")
  );
}

function printSystemctlFailure(
  io: Pick<PromptIO, "write"> | undefined,
  action: string,
  result: CommandResult,
): void {
  if (isSystemdUnavailable(result)) {
    writeLine(
      io,
      `Failed to ${action} ${SERVICE_UNIT_NAME}: systemd user services are unavailable.`,
    );
    writeLine(
      io,
      'On WSL, enable systemd in /etc/wsl.conf ([boot] systemd=true) and restart WSL, or run "t3-remote-mcp start" directly.',
    );
    return;
  }
  const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
  writeLine(io, `Failed to ${action} ${SERVICE_UNIT_NAME}: ${detail}`);
  writeLine(io, `Run "systemctl --user status ${SERVICE_UNIT_NAME}" for details.`);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function printMacOsInstructions(
  action: ServiceAction,
  options: {
    io?: Pick<PromptIO, "write">;
    nodePath: string;
    entryPath: string;
  },
): number {
  const plistPath = "~/Library/LaunchAgents/com.t3-remote-mcp.plist";
  if (action === "install") {
    writeLine(
      options.io,
      `macOS uses launchd. Create ${plistPath} with ProgramArguments ["${options.nodePath}", "${options.entryPath}", "start"], RunAtLoad true, and KeepAlive true.`,
    );
    writeLine(options.io, `Then run: launchctl load -w ${plistPath}`);
    return 0;
  }
  if (action === "uninstall") {
    writeLine(
      options.io,
      `macOS uses launchd. Run: launchctl unload -w ${plistPath} && rm ${plistPath}`,
    );
    return 0;
  }
  writeLine(
    options.io,
    "macOS uses launchd. Run: launchctl list | grep com.t3-remote-mcp",
  );
  return 0;
}

export async function runService(
  actionArg: string | undefined,
  deps: ServiceDependencies,
): Promise<number> {
  if (
    actionArg !== "install" &&
    actionArg !== "uninstall" &&
    actionArg !== "status"
  ) {
    writeLine(deps.io, "Usage: t3-remote-mcp service <install|uninstall|status>");
    return 1;
  }

  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const nodePath = deps.nodePath ?? process.execPath;
  const entryPath = deps.entryPath ?? resolveDefaultEntryPath();

  if (platform === "darwin") {
    return printMacOsInstructions(actionArg, {
      io: deps.io,
      nodePath,
      entryPath,
    });
  }

  if (platform !== "linux") {
    writeLine(
      deps.io,
      'Background services are supported on Linux/WSL (systemd) and macOS (launchd). Run "t3-remote-mcp start" directly on this platform.',
    );
    return 1;
  }

  const unitDir = resolveSystemdUserDir(env, deps.systemdUserDir);
  const unitPath = path.join(unitDir, SERVICE_UNIT_NAME);

  if (actionArg === "install") {
    await mkdir(unitDir, { recursive: true });
    await writeFile(
      unitPath,
      renderSystemdUnit({ nodePath, entryPath }),
      "utf8",
    );

    const reload = await deps.runner("systemctl", ["--user", "daemon-reload"], {
      env,
    });
    if (reload.exitCode !== 0) {
      printSystemctlFailure(deps.io, "reload", reload);
      return 1;
    }

    const enable = await deps.runner(
      "systemctl",
      ["--user", "enable", "--now", SERVICE_UNIT_NAME],
      { env },
    );
    if (enable.exitCode !== 0) {
      printSystemctlFailure(deps.io, "start", enable);
      return 1;
    }

    writeLine(deps.io, `Installed ${unitPath}`);
    writeLine(deps.io, `Started ${SERVICE_UNIT_NAME}.`);
    return 0;
  }

  if (actionArg === "uninstall") {
    await deps.runner(
      "systemctl",
      ["--user", "disable", "--now", SERVICE_UNIT_NAME],
      { env },
    );

    try {
      await unlink(unitPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    const reload = await deps.runner("systemctl", ["--user", "daemon-reload"], {
      env,
    });
    if (reload.exitCode !== 0) {
      printSystemctlFailure(deps.io, "reload", reload);
      return 1;
    }

    writeLine(deps.io, `Removed ${SERVICE_UNIT_NAME}.`);
    return 0;
  }

  const exists = await fileExists(unitPath);
  const active = await deps.runner(
    "systemctl",
    ["--user", "is-active", SERVICE_UNIT_NAME],
    { env },
  );

  writeLine(
    deps.io,
    `Unit file: ${exists ? `installed (${unitPath})` : `not installed (${unitPath})`}`,
  );
  if (active.exitCode === 0) {
    writeLine(deps.io, `Service status: ${active.stdout.trim() || "active"}`);
    return 0;
  }
  if (isSystemdUnavailable(active)) {
    printSystemctlFailure(deps.io, "check", active);
    return 1;
  }
  writeLine(deps.io, `Service status: ${active.stdout.trim() || "inactive"}`);
  return 0;
}
