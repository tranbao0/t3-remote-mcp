import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  DEFAULT_LISTEN_HOST,
  DEFAULT_LISTEN_PORT,
  canonicalResourceUrl,
  configFilePath,
  discoverT3McpUrl,
  hashOwnerSecret,
  normalizePublicOrigin,
  readStoredConfig,
  resolveConfigDir,
  saveStoredConfig,
  verifyOwnerSecret,
} from "../config.js";
import type { CommandRunner, StoredConfig } from "../contracts.js";
import { credentialFilePath } from "../t3/credentials.js";
import {
  createDefaultCommandRunner,
  createReadlinePromptIO,
  type PromptIO,
} from "./runner.js";
import {
  enableTailscaleFunnel,
  formatManualFunnelCommand,
  inspectTailscale,
} from "./tailscale.js";

const MIN_PASSPHRASE_LENGTH = 12;
const FUNNEL_DOCS_URL = "https://tailscale.com/kb/1223/funnel";
const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download";
const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface SetupDependencies {
  runner?: CommandRunner;
  io?: PromptIO;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  generateSecret?: () => string;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function normalizeProxyTarget(url: string | null): string | null {
  if (!url) {
    return null;
  }
  return url.trim().replace(/\/+$/, "");
}

function parseOriginPort(origin: string): number | null {
  try {
    const parsed = new URL(origin);
    if (parsed.port) {
      const port = Number.parseInt(parsed.port, 10);
      return Number.isInteger(port) ? port : null;
    }
    return parsed.protocol === "https:" ? 443 : 80;
  } catch {
    return null;
  }
}

function generatePassphrase(): string {
  return randomBytes(24).toString("base64url");
}

function parseIssuedSessionToken(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const token = (parsed as { token?: unknown }).token;
    if (typeof token !== "string") {
      return null;
    }
    const cleaned = token.trim();
    return cleaned.length > 0 ? cleaned : null;
  } catch {
    return null;
  }
}

function isValidHttpUrl(raw: string): boolean {
  if (raw.includes("#")) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function parsePort(raw: string, fallback: number): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return fallback;
  }
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number.parseInt(trimmed, 10);
  if (value < 1 || value > 65535) {
    return null;
  }
  return value;
}

async function verifyLocalT3Reachable(
  fetchFn: typeof fetch,
  t3McpUrl: string,
  t3McpToken?: string,
): Promise<boolean> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
  };
  if (t3McpToken) {
    headers.authorization = `Bearer ${t3McpToken}`;
  }

  try {
    const response = await fetchFn(t3McpUrl, {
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
    return response.status === 200 || response.status === 401;
  } catch {
    return false;
  }
}

export async function runSetup(deps?: SetupDependencies): Promise<number> {
  const env = deps?.env ?? process.env;
  const configDir = deps?.configDir ?? resolveConfigDir(env);
  const runner = deps?.runner ?? createDefaultCommandRunner();
  const fetchFn = deps?.fetchFn ?? fetch;
  const generateSecret = deps?.generateSecret ?? generatePassphrase;
  const ownsIo = !deps?.io;
  const io = deps?.io ?? createReadlinePromptIO();

  try {
    let existing: StoredConfig | null = null;
    try {
      existing = await readStoredConfig(configDir);
    } catch (error) {
      io.write(`Cannot read existing configuration: ${(error as Error).message}`);
      return 1;
    }

    if (existing) {
      io.write(`Found existing configuration at ${configFilePath(configDir)}.`);
    }

    const t3McpUrl =
      nonEmpty(env.T3_MCP_URL) ??
      (await discoverT3McpUrl(env)) ??
      existing?.t3McpUrl;

    if (!t3McpUrl) {
      io.write("Local T3 Code server not found.");
      io.write('Start T3 Code with "t3 up" or "t3 serve", then run "node dist/bin.js setup" again.');
      return 1;
    }

    if (!isValidHttpUrl(t3McpUrl)) {
      io.write(`Invalid T3 MCP URL: ${t3McpUrl}. Use an http or https URL.`);
      return 1;
    }

    const hadExistingT3Token = Boolean(
      existing?.t3AdminToken || existing?.t3McpToken,
    );
    let t3AdminToken = existing?.t3AdminToken;
    let t3McpToken = existing?.t3McpToken;

    let shouldIssueToken = !hadExistingT3Token;
    if (!shouldIssueToken) {
      const keepExisting = await io.confirm("Keep the existing T3 token?", true);
      shouldIssueToken = !keepExisting;
    }

    if (shouldIssueToken) {
      // Pass --json with default scopes so version skew cannot mix warnings into stdout.
      const issueResult = await runner(
        "t3",
        [
          "auth",
          "session",
          "issue",
          "--ttl",
          "365d",
          "--label",
          "t3-remote-mcp",
          "--json",
        ],
        { env },
      );

      const issuedToken =
        issueResult.exitCode === 0
          ? parseIssuedSessionToken(issueResult.stdout)
          : null;

      if (issuedToken) {
        t3AdminToken = issuedToken;
        t3McpToken = undefined;
        io.write("Issued a T3 session token.");
      } else {
        if (issueResult.exitCode === -1) {
          io.write('Could not run "t3 auth session issue". Make sure "t3" is on your PATH.');
        } else if (issueResult.exitCode !== 0) {
          io.write(
            `Could not issue a T3 session token (exit code ${issueResult.exitCode}).`,
          );
        } else {
          io.write('Could not parse JSON output from "t3 auth session issue --json".');
        }
        const manualToken = nonEmpty(
          await io.ask("Paste a T3 admin token, or leave blank to cancel: "),
        );
        if (!manualToken) {
          io.write("Setup cancelled.");
          return 1;
        }
        t3AdminToken = manualToken;
        t3McpToken = undefined;
      }
    }

    const listenHost = existing?.listenHost ?? DEFAULT_LISTEN_HOST;
    const defaultPort = existing?.listenPort ?? DEFAULT_LISTEN_PORT;
    const portAnswer = await io.ask(`Local bridge port [${defaultPort}]: `);
    const listenPort = parsePort(portAnswer, defaultPort);
    if (listenPort === null) {
      io.write("Invalid port number. Enter an integer from 1 to 65535.");
      return 1;
    }

    const expectedLocalTarget = `http://${listenHost}:${listenPort}`;
    const tailscale = await inspectTailscale(runner);
    let publicOrigin: string;

    if (tailscale.available && tailscale.running && tailscale.dnsName) {
      let httpsPort = 443;

      if (!tailscale.funnelCapable) {
        io.write("Tailscale Funnel is not enabled on this tailnet.");
        io.write(`Enable Funnel in the Tailscale admin console: ${FUNNEL_DOCS_URL}`);
        io.write(
          `After you enable Funnel, run: ${formatManualFunnelCommand(listenPort, 443)}`,
        );
      } else {
        const existingOriginPort = existing?.publicOrigin
          ? parseOriginPort(existing.publicOrigin)
          : null;
        const alreadyOnExistingPort =
          existingOriginPort !== null &&
          tailscale.funnelActiveOnPort(existingOriginPort) &&
          normalizeProxyTarget(tailscale.proxyOnPort(existingOriginPort)) ===
            expectedLocalTarget;
        const alreadyOn443 =
          tailscale.funnelActiveOnPort(443) &&
          normalizeProxyTarget(tailscale.existingPort443Proxy) ===
            expectedLocalTarget;

        if (alreadyOnExistingPort && existingOriginPort !== null) {
          httpsPort = existingOriginPort;
          io.write(
            `Tailscale Funnel on port ${httpsPort} already forwards to ${expectedLocalTarget}.`,
          );
        } else if (alreadyOn443) {
          httpsPort = 443;
          io.write(
            `Tailscale Funnel on port 443 already forwards to ${expectedLocalTarget}.`,
          );
        } else if (
          tailscale.existingPort443Proxy &&
          normalizeProxyTarget(tailscale.existingPort443Proxy) !== expectedLocalTarget
        ) {
          io.write(
            `Port 443 already forwards to ${tailscale.existingPort443Proxy}.`,
          );
          io.write("1. Replace port 443");
          io.write("2. Use port 8443");
          io.write("3. Skip Funnel and print the manual command");
          const choice = (await io.ask("Select 1, 2, or 3 [3]: ")).trim() || "3";

          if (choice === "1") {
            httpsPort = 443;
            const enabled = await enableTailscaleFunnel(runner, listenPort, 443);
            io.write(enabled.message);
            if (!enabled.ok) {
              io.write(`Run manually: ${formatManualFunnelCommand(listenPort, 443)}`);
            }
          } else if (choice === "2") {
            httpsPort = 8443;
            const enabled = await enableTailscaleFunnel(runner, listenPort, 8443);
            io.write(enabled.message);
            if (!enabled.ok) {
              io.write(`Run manually: ${formatManualFunnelCommand(listenPort, 8443)}`);
            }
          } else {
            io.write(
              `Run this command to enable Funnel later: ${formatManualFunnelCommand(listenPort, 443)}`,
            );
            io.write(
              `Or use port 8443: ${formatManualFunnelCommand(listenPort, 8443)}`,
            );
          }
        } else {
          const shouldEnable = await io.confirm(
            `Enable Tailscale Funnel on port 443 for ${expectedLocalTarget}?`,
            true,
          );
          if (shouldEnable) {
            const enabled = await enableTailscaleFunnel(runner, listenPort, 443);
            io.write(enabled.message);
            if (!enabled.ok) {
              io.write(`Run manually: ${formatManualFunnelCommand(listenPort, 443)}`);
            }
          } else {
            io.write(
              `Run this command to enable Funnel later: ${formatManualFunnelCommand(listenPort, 443)}`,
            );
          }
        }
      }

      publicOrigin =
        httpsPort === 443
          ? `https://${tailscale.dnsName}`
          : `https://${tailscale.dnsName}:${httpsPort}`;
    } else {
      if (!tailscale.available) {
        io.write("Tailscale is not installed or not on your PATH.");
        io.write(
          `Install Tailscale from ${TAILSCALE_DOWNLOAD_URL} and sign in with "tailscale up".`,
        );
      } else {
        const stateText = tailscale.backendState
          ? ` (state: ${tailscale.backendState})`
          : "";
        io.write(`Tailscale is not running${stateText}.`);
        io.write('Start Tailscale and sign in with "tailscale up".');
      }

      const defaultOrigin = existing?.publicOrigin;
      const originQuestion = defaultOrigin
        ? `Public HTTPS origin [${defaultOrigin}]: `
        : "Public HTTPS origin (for example https://example.ts.net), or leave blank to cancel: ";
      const rawOrigin = (await io.ask(originQuestion)).trim() || defaultOrigin || "";

      if (rawOrigin.length === 0) {
        io.write("Setup cancelled.");
        return 1;
      }

      try {
        publicOrigin = normalizePublicOrigin(rawOrigin);
      } catch (error) {
        io.write((error as Error).message);
        return 1;
      }
    }

    const hadExistingSecret = Boolean(existing?.ownerSecretHash);
    let ownerSecretHash = existing?.ownerSecretHash;
    let generatedSecret: string | null = null;

    let shouldRotateSecret = !hadExistingSecret;
    if (hadExistingSecret) {
      const keepSecret = await io.confirm(
        "Keep the existing approval passphrase?",
        true,
      );
      shouldRotateSecret = !keepSecret;
    }

    if (shouldRotateSecret) {
      const autoGenerate = await io.confirm(
        "Generate a random approval passphrase?",
        true,
      );
      if (autoGenerate) {
        const secret = generateSecret();
        ownerSecretHash = hashOwnerSecret(secret);
        generatedSecret = secret;
      } else {
        const manualSecret = await io.ask(
          `Enter an approval passphrase (at least ${MIN_PASSPHRASE_LENGTH} characters): `,
        );
        if (manualSecret.length < MIN_PASSPHRASE_LENGTH) {
          io.write(
            `Approval passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`,
          );
          return 1;
        }
        if (!ownerSecretHash || !verifyOwnerSecret(manualSecret, ownerSecretHash)) {
          ownerSecretHash = hashOwnerSecret(manualSecret);
        }
      }
    }

    const nextConfig: StoredConfig = {
      publicOrigin: normalizePublicOrigin(publicOrigin),
      listenHost,
      listenPort,
      t3McpUrl,
      ...(t3AdminToken ? { t3AdminToken } : {}),
      ...(t3McpToken ? { t3McpToken } : {}),
      ownerSecretHash: ownerSecretHash!,
      ...(existing?.accessTokenTtlSeconds !== undefined
        ? { accessTokenTtlSeconds: existing.accessTokenTtlSeconds }
        : {}),
      ...(existing?.refreshTokenTtlSeconds !== undefined
        ? { refreshTokenTtlSeconds: existing.refreshTokenTtlSeconds }
        : {}),
    };

    const replacedT3Token = hadExistingT3Token && shouldIssueToken;
    const replacedPassphrase =
      hadExistingSecret && ownerSecretHash !== existing?.ownerSecretHash;

    if (shouldIssueToken) {
      await rm(credentialFilePath(configDir), { force: true });
    }
    const savedPath = await saveStoredConfig(configDir, nextConfig);

    const t3Reachable = await verifyLocalT3Reachable(
      fetchFn,
      t3McpUrl,
      nextConfig.t3McpToken,
    );
    if (t3Reachable) {
      io.write(`Verified local T3 Code server at ${t3McpUrl}.`);
    } else {
      io.write(
        `Warning: could not reach local T3 Code server at ${t3McpUrl}. Start T3 Code before you start the bridge.`,
      );
    }

    if (generatedSecret !== null) {
      io.write(`Approval passphrase (shown once, save it now): ${generatedSecret}`);
    }

    if (replacedPassphrase) {
      io.write(
        "Connector access ends when the bridge restarts with the new passphrase.",
      );
      io.write(
        "Restart the bridge if it is running.",
      );
      io.write(
        "Connect Claude again with the new passphrase.",
      );
    }

    if (replacedT3Token) {
      io.write("Removed the cached T3 credential.");
      io.write(
        'Revoke old T3 sessions (the previous admin session and any minted mcp-client session): run "t3 auth session list --json" and then "t3 auth session revoke <session-id>".',
      );
      if (!replacedPassphrase) {
        io.write(
          "If the bridge is running, restart it so it uses the new T3 token.",
        );
      }
    }

    const connectorUrl = canonicalResourceUrl(nextConfig.publicOrigin);
    io.write(`Saved configuration to ${savedPath}.`);
    io.write(`Connector URL: ${connectorUrl}`);
    io.write("Next steps:");
    io.write("1. Start the bridge: node dist/bin.js start");
    io.write(
      `2. In Claude, open Settings -> Connectors -> Add custom connector and enter ${connectorUrl}.`,
    );
    io.write("3. Enter your approval passphrase on the approval page.");

    return 0;
  } finally {
    if (ownsIo) {
      io.close();
    }
  }
}
