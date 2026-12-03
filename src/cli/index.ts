import {
  canonicalResourceUrl,
  readStoredConfig,
  resolveConfigDir,
} from "../config.js";
import type { CommandRunner, StartServerFn } from "../contracts.js";
import { runDoctor } from "./doctor.js";
import { runRevoke } from "./revoke.js";
import {
  createDefaultCommandRunner,
  type PromptIO,
} from "./runner.js";
import { runService } from "./service.js";
import { runSetup } from "./setup.js";

export { createDefaultCommandRunner, createReadlinePromptIO, type PromptIO } from "./runner.js";
export { runDoctor, type DoctorDependencies } from "./doctor.js";
export { runRevoke, type RevokeDependencies } from "./revoke.js";
export {
  SERVICE_UNIT_NAME,
  renderSystemdUnit,
  resolveSystemdUserDir,
  runService,
  type ServiceAction,
  type ServiceDependencies,
} from "./service.js";
export { runSetup, type SetupDependencies } from "./setup.js";
export {
  buildFunnelCommand,
  enableTailscaleFunnel,
  formatManualFunnelCommand,
  inspectTailscale,
  type EnableFunnelResult,
  type TailscaleInspection,
} from "./tailscale.js";

export interface CliDependencies {
  startServer: StartServerFn;
  runner?: CommandRunner;
  io?: PromptIO;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  platform?: NodeJS.Platform;
  systemdUserDir?: string;
  nodePath?: string;
  entryPath?: string;
}

const HELP_LINES = [
  "t3-remote-mcp - Remote MCP bridge for T3 Code",
  "",
  "Usage:",
  "  node dist/bin.js setup    Configure T3 Code, Tailscale Funnel, and approval passphrase",
  "  node dist/bin.js start    Start the local MCP bridge server",
  "  node dist/bin.js doctor   Check configuration, T3 Code, Tailscale Funnel, and discovery endpoints",
  "  node dist/bin.js revoke   Remove all stored sign-in grants without changing your passphrase",
  "  node dist/bin.js service  Manage the background service (install | uninstall | status)",
  "  node dist/bin.js --help   Show this help message",
];

function writeLine(io: Pick<PromptIO, "write"> | undefined, line: string): void {
  if (io) {
    io.write(line);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

function printHelp(io: Pick<PromptIO, "write"> | undefined): void {
  for (const line of HELP_LINES) {
    writeLine(io, line);
  }
}

async function resolveConnectorUrl(
  fallbackUrl: string,
  configDir: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const envOrigin = env.T3_REMOTE_PUBLIC_ORIGIN?.trim();
  if (envOrigin) {
    try {
      return canonicalResourceUrl(envOrigin);
    } catch {
      // Fall back to stored config or local server URL.
    }
  }

  try {
    const stored = await readStoredConfig(configDir);
    if (stored?.publicOrigin) {
      return canonicalResourceUrl(stored.publicOrigin);
    }
  } catch {
    // Ignore missing or unreadable config when printing the connector URL.
  }

  return `${fallbackUrl.replace(/\/+$/, "")}/mcp`;
}

export async function runCli(
  argv: string[],
  deps: CliDependencies,
): Promise<number> {
  const command = argv[0];
  const env = deps.env ?? process.env;
  const configDir = deps.configDir ?? resolveConfigDir(env);

  if (!command || command === "--help" || command === "-h" || command === "help") {
    printHelp(deps.io);
    return 0;
  }

  if (command === "setup") {
    return runSetup({
      runner: deps.runner ?? createDefaultCommandRunner(),
      io: deps.io,
      fetchFn: deps.fetchFn,
      env,
      configDir,
    });
  }

  if (command === "doctor") {
    return runDoctor({
      runner: deps.runner ?? createDefaultCommandRunner(),
      fetchFn: deps.fetchFn,
      io: deps.io,
      env,
      configDir,
    });
  }

  if (command === "revoke") {
    return runRevoke({
      io: deps.io,
      env,
      configDir,
    });
  }

  if (command === "service") {
    return runService(argv[1], {
      runner: deps.runner ?? createDefaultCommandRunner(),
      io: deps.io,
      env,
      platform: deps.platform,
      systemdUserDir: deps.systemdUserDir,
      nodePath: deps.nodePath,
      entryPath: deps.entryPath,
    });
  }

  if (command === "start") {
    const server = await deps.startServer({ env, configDir });
    const connectorUrl = await resolveConnectorUrl(server.url, configDir, env);
    writeLine(deps.io, `Bridge listening on ${server.url}`);
    writeLine(deps.io, `Connector URL: ${connectorUrl}`);
    return 0;
  }

  writeLine(deps.io, `Unknown command: ${command}`);
  printHelp(deps.io);
  return 1;
}
