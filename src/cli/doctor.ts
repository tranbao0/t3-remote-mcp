import { stat } from "node:fs/promises";
import {
  configFilePath,
  loadConfig,
  parseOriginPort,
  resolveConfigDir,
} from "../config.js";
import type { AppConfig, CommandRunner } from "../contracts.js";
import { oauthStoreFilePath } from "../oauth/store.js";
import { credentialFilePath } from "../t3/credentials.js";
import { createDefaultCommandRunner, type PromptIO } from "./runner.js";
import {
  formatManualFunnelCommand,
  inspectTailscale,
  normalizeProxyTarget,
} from "./tailscale.js";

const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface DoctorDependencies {
  runner?: CommandRunner;
  fetchFn?: typeof fetch;
  io?: Pick<PromptIO, "write">;
  env?: NodeJS.ProcessEnv;
  configDir?: string;
}

function formatMode(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, "0")}`;
}

function writeDefault(line: string): void {
  process.stdout.write(`${line}\n`);
}

function checkPublicOriginPort(
  config: AppConfig,
  write: (line: string) => void,
): void {
  const port = parseOriginPort(config.publicOrigin);
  if (port !== null && port !== 443) {
    write(
      `[WARN] Public origin port: ${config.publicOrigin} uses port ${port}. Claude custom connectors require HTTPS port 443.`,
    );
  }
}

async function checkConfigAndPermissions(
  configDir: string,
  env: NodeJS.ProcessEnv,
  write: (line: string) => void,
): Promise<{ config: AppConfig | null; failed: boolean }> {
  const filePath = configFilePath(configDir);

  let dirMode: number;
  let configMode: number;
  try {
    const dirStat = await stat(configDir);
    const fileStat = await stat(filePath);
    dirMode = dirStat.mode & 0o777;
    configMode = fileStat.mode & 0o777;
  } catch {
    write(
      `[FAIL] Config: ${filePath} not found. Run "node dist/bin.js setup".`,
    );
    return { config: null, failed: true };
  }

  let config: AppConfig;
  try {
    config = await loadConfig({ configDir, env });
  } catch (error) {
    write(`[FAIL] Config: ${(error as Error).message}`);
    return { config: null, failed: true };
  }

  const badFiles: Array<{ path: string; mode: number }> = [];
  if (configMode !== 0o600) {
    badFiles.push({ path: filePath, mode: configMode });
  }

  const optionalSensitiveFiles = [
    oauthStoreFilePath(configDir),
    credentialFilePath(configDir),
  ];
  for (const sensitivePath of optionalSensitiveFiles) {
    try {
      const fileStat = await stat(sensitivePath);
      const mode = fileStat.mode & 0o777;
      if (mode !== 0o600) {
        badFiles.push({ path: sensitivePath, mode });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      write(
        `[FAIL] Config permissions: cannot stat ${sensitivePath}: ${(error as Error).message}`,
      );
      return { config, failed: true };
    }
  }

  if (dirMode !== 0o700 || badFiles.length > 0) {
    const problems: string[] = [];
    const fixCommands: string[] = [];

    if (dirMode !== 0o700) {
      problems.push(`dir ${configDir} is ${formatMode(dirMode)} (expected 0700)`);
      fixCommands.push(`chmod 700 ${configDir}`);
    }
    for (const bad of badFiles) {
      problems.push(`${bad.path} is ${formatMode(bad.mode)} (expected 0600)`);
    }
    if (badFiles.length > 0) {
      fixCommands.push(`chmod 600 ${badFiles.map((bad) => bad.path).join(" ")}`);
    }

    write(
      `[FAIL] Config permissions: ${problems.join("; ")}. Run "${fixCommands.join(" && ")}".`,
    );
    return { config, failed: true };
  }

  write(`[PASS] Config: ${filePath} loaded (dir 0700, sensitive files 0600).`);
  return { config, failed: false };
}

async function checkLocalT3(
  config: AppConfig,
  fetchFn: typeof fetch,
  write: (line: string) => void,
): Promise<boolean> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
  };
  if (config.t3McpToken) {
    headers.authorization = `Bearer ${config.t3McpToken}`;
  }

  try {
    const response = await fetchFn(config.t3McpUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: {
            name: "t3-remote-mcp",
            version: "0.1.0",
          },
        },
      }),
    });

    if (response.status === 200) {
      write(`[PASS] Local T3: reachable at ${config.t3McpUrl}.`);
      return false;
    }

    if (response.status === 401) {
      if (config.t3McpToken) {
        write(
          `[FAIL] Local T3: credential rejected at ${config.t3McpUrl}. Run "node dist/bin.js setup" to issue a new token.`,
        );
        return true;
      }

      const text = await response.text();
      if (text.trim().length > 0) {
        try {
          const parsed = JSON.parse(text) as { error?: unknown };
          if (
            typeof parsed.error === "string" &&
            parsed.error !== "invalid_mcp_credential"
          ) {
            write(
              `[FAIL] Local T3: unexpected 401 error "${parsed.error}" from ${config.t3McpUrl}.`,
            );
            return true;
          }
        } catch {
          // Non-JSON 401 still confirms the local server responded.
        }
      }
      write(`[PASS] Local T3: reachable at ${config.t3McpUrl}.`);
      return false;
    }

    write(
      `[FAIL] Local T3: unexpected HTTP ${response.status} from ${config.t3McpUrl}.`,
    );
    return true;
  } catch {
    write(
      `[FAIL] Local T3: cannot reach ${config.t3McpUrl}. Start T3 Code with "t3 up" or "t3 serve".`,
    );
    return true;
  }
}

async function checkTailscaleAndFunnel(
  config: AppConfig,
  runner: CommandRunner,
  write: (line: string) => void,
): Promise<boolean> {
  const inspection = await inspectTailscale(runner);
  const targetPort = parseOriginPort(config.publicOrigin) ?? 443;
  const expectedProxy = `http://${config.listenHost}:${config.listenPort}`;

  if (!inspection.available) {
    write(
      "[FAIL] Tailscale Funnel: tailscale command not found. Install Tailscale or check your PATH.",
    );
    return true;
  }

  if (!inspection.running) {
    const stateInfo = inspection.backendState
      ? ` (state: ${inspection.backendState})`
      : "";
    write(
      `[FAIL] Tailscale Funnel: Tailscale is not running${stateInfo}. Run "tailscale up".`,
    );
    return true;
  }

  const funnelActive = inspection.funnelActiveOnPort(targetPort);
  const actualProxy = inspection.proxyOnPort(targetPort);

  if (!funnelActive) {
    write(
      `[FAIL] Tailscale Funnel: not active on port ${targetPort}. Run "${formatManualFunnelCommand(config.listenPort, targetPort)}".`,
    );
    return true;
  }

  if (normalizeProxyTarget(actualProxy) !== normalizeProxyTarget(expectedProxy)) {
    write(
      `[FAIL] Tailscale Funnel: port ${targetPort} forwards to ${actualProxy ?? "none"}, expected ${expectedProxy}. Run "${formatManualFunnelCommand(config.listenPort, targetPort)}".`,
    );
    return true;
  }

  write(
    `[PASS] Tailscale Funnel: active on port ${targetPort} -> ${expectedProxy}.`,
  );
  return false;
}

async function checkBridgeAndDiscovery(
  config: AppConfig,
  fetchFn: typeof fetch,
  write: (line: string) => void,
): Promise<boolean> {
  const baseUrl = `http://${config.listenHost}:${config.listenPort}`;
  const healthUrl = `${baseUrl}/health`;

  let healthResponse: Response;
  try {
    healthResponse = await fetchFn(healthUrl);
  } catch {
    write(
      `[WARN] Bridge & OAuth discovery: bridge is not running at ${baseUrl}. Run "node dist/bin.js start".`,
    );
    return false;
  }

  const failedEndpoints: string[] = [];
  if (healthResponse.status !== 200) {
    failedEndpoints.push(`/health (${healthResponse.status})`);
  } else {
    try {
      await healthResponse.json();
    } catch {
      failedEndpoints.push("/health (invalid JSON)");
    }
  }

  const discoveryPaths = [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server",
  ];

  for (const endpoint of discoveryPaths) {
    try {
      const response = await fetchFn(`${baseUrl}${endpoint}`);
      if (response.status !== 200) {
        failedEndpoints.push(`${endpoint} (${response.status})`);
      } else {
        try {
          await response.json();
        } catch {
          failedEndpoints.push(`${endpoint} (invalid JSON)`);
        }
      }
    } catch {
      failedEndpoints.push(`${endpoint} (unreachable)`);
    }
  }

  if (failedEndpoints.length > 0) {
    write(
      `[FAIL] Bridge & OAuth discovery: failed endpoints at ${baseUrl}: ${failedEndpoints.join(", ")}.`,
    );
    return true;
  }

  write(`[PASS] Bridge & OAuth discovery: healthy at ${baseUrl}.`);
  return false;
}

export async function runDoctor(deps?: DoctorDependencies): Promise<number> {
  const env = deps?.env ?? process.env;
  const configDir = deps?.configDir ?? resolveConfigDir(env);
  const runner = deps?.runner ?? createDefaultCommandRunner();
  const fetchFn = deps?.fetchFn ?? fetch;
  const write = deps?.io ? (line: string) => deps.io!.write(line) : writeDefault;

  const configCheck = await checkConfigAndPermissions(configDir, env, write);
  if (!configCheck.config) {
    return 1;
  }

  checkPublicOriginPort(configCheck.config, write);

  let hasFail = configCheck.failed;
  const t3Failed = await checkLocalT3(configCheck.config, fetchFn, write);
  const tailscaleFailed = await checkTailscaleAndFunnel(
    configCheck.config,
    runner,
    write,
  );
  const bridgeFailed = await checkBridgeAndDiscovery(
    configCheck.config,
    fetchFn,
    write,
  );

  hasFail = hasFail || t3Failed || tailscaleFailed || bridgeFailed;
  return hasFail ? 1 : 0;
}
