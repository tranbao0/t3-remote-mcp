import { createHash, randomBytes } from "node:crypto";
import { access, chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalResourceUrl,
  configFilePath,
  hashOwnerSecret,
  readStoredConfig,
  saveStoredConfig,
  verifyOwnerSecret,
} from "../src/config.js";
import type {
  CommandResult,
  CommandRunner,
  RunningBridgeServer,
  StartServerFn,
} from "../src/contracts.js";
import {
  createDefaultCommandRunner,
  runCli,
  type PromptIO,
} from "../src/cli/index.js";
import { runDoctor } from "../src/cli/doctor.js";
import { runSetup } from "../src/cli/setup.js";
import {
  buildFunnelCommand,
  enableTailscaleFunnel,
  inspectTailscale,
} from "../src/cli/tailscale.js";
import { startServer } from "../src/start.js";
import { credentialFilePath } from "../src/t3/credentials.js";
import { startMockT3Server } from "./fixtures/mockT3Server.js";

const tempDirs: string[] = [];
const activeClosers: Array<() => Promise<void>> = [];

function trackClose(closeFn: () => Promise<void>): void {
  activeClosers.push(closeFn);
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeT3Runtime(t3Home: string, origin: string): Promise<void> {
  const userdataDir = path.join(t3Home, "userdata");
  await mkdir(userdataDir, { recursive: true });
  await writeFile(
    path.join(userdataDir, "server-runtime.json"),
    JSON.stringify({
      version: 1,
      pid: 4242,
      host: "127.0.0.1",
      port: Number(new URL(origin).port || 3774),
      origin,
      startedAt: "2026-01-01T00:00:00.000Z",
      serverVersion: "0.1.13",
      managedPolicy: null,
      ownerId: "local-user",
    }),
    { encoding: "utf8", mode: 0o600 },
  );
}

interface MockPromptRecorder {
  io: PromptIO;
  lines: string[];
  prompts: string[];
}

function createMockPromptIO(
  answers: Array<string | boolean>,
): MockPromptRecorder {
  const queue = [...answers];
  const lines: string[] = [];
  const prompts: string[] = [];

  const io: PromptIO = {
    async ask(question: string): Promise<string> {
      prompts.push(question);
      const next = queue.shift();
      if (next === undefined) {
        throw new Error(`Unexpected prompt: ${question}`);
      }
      return String(next);
    },
    async confirm(question: string, defaultYes = true): Promise<boolean> {
      prompts.push(question);
      const next = queue.shift();
      if (next === undefined) {
        return defaultYes;
      }
      if (typeof next === "boolean") {
        return next;
      }
      const trimmed = next.trim().toLowerCase();
      if (trimmed.length === 0) {
        return defaultYes;
      }
      return trimmed === "y" || trimmed === "yes";
    },
    write(line: string): void {
      lines.push(line);
    },
    close(): void {},
  };

  return { io, lines, prompts };
}

function makeTailscaleStatusJson(options?: {
  backendState?: string;
  dnsName?: string;
  certDomains?: string[];
  funnelCapable?: boolean;
  funnelPorts?: number[];
}): string {
  const dnsName = options?.dnsName ?? "demo-box.tail-example.ts.net.";
  const capMap: Record<string, unknown[]> = {};
  if (options?.funnelCapable !== false) {
    capMap.funnel = [];
    const ports = options?.funnelPorts ?? [443, 8443, 10000];
    capMap[`https://tailscale.com/cap/funnel-ports?ports=${ports.join(",")}`] = [];
  }
  const payload: Record<string, unknown> = {
    BackendState: options?.backendState ?? "Running",
    MagicDNSSuffix: "tail-example.ts.net",
    Self: {
      HostName: "demo-box",
      DNSName: dnsName,
      Online: true,
      CapMap: capMap,
    },
  };
  if (options?.certDomains !== undefined) {
    payload.CertDomains = options.certDomains;
  }
  return JSON.stringify(payload);
}

function makeTailscaleFunnelStatusJson(options?: {
  host?: string;
  port?: number;
  proxy?: string;
  allowFunnel?: boolean;
}): string {
  if (!options?.proxy) {
    return JSON.stringify({});
  }
  const host = options.host ?? "demo-box.tail-example.ts.net";
  const port = options.port ?? 443;
  const key = `${host}:${port}`;
  const payload: Record<string, unknown> = {
    TCP: {
      [String(port)]: { HTTPS: true },
    },
    Web: {
      [key]: {
        Handlers: {
          "/": { Proxy: options.proxy },
        },
      },
    },
  };
  if (options.allowFunnel) {
    payload.AllowFunnel = {
      [key]: true,
    };
  }
  return JSON.stringify(payload);
}

function createHealthyT3Fetch(): typeof fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    if (headers.has("origin")) {
      return new Response(JSON.stringify({ error: "origin_not_allowed" }), {
        status: 403,
      });
    }
    if (url.endsWith("/mcp")) {
      if (headers.get("authorization") === "Bearer mock-t3-mcp-token") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              protocolVersion: "2025-06-18",
              serverInfo: { name: "T3 Code", version: "0.1.13" },
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(
        JSON.stringify({
          error: "invalid_mcp_credential",
          message: "A valid T3 Code MCP credential is required.",
        }),
        {
          status: 401,
          headers: { "content-type": "application/json" },
        },
      );
    }
    return new Response(JSON.stringify({ status: "ok" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

afterEach(async () => {
  while (activeClosers.length > 0) {
    const closeFn = activeClosers.pop();
    if (closeFn) {
      await closeFn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function completeOAuthGrant(options: {
  baseUrl: string;
  publicOrigin: string;
  passphrase: string;
}): Promise<{ clientId: string; accessToken: string; refreshToken: string }> {
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  const resource = canonicalResourceUrl(options.publicOrigin);

  const registerRes = await fetch(`${options.baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Example Connector",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(registerRes.status).toBe(201);
  const { client_id: clientId } = (await registerRes.json()) as {
    client_id: string;
  };

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256")
    .update(verifier, "ascii")
    .digest("base64url");

  const authorizeParams = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "cli-test-state",
    resource,
  });
  const authPageRes = await fetch(
    `${options.baseUrl}/authorize?${authorizeParams.toString()}`,
  );
  expect(authPageRes.status).toBe(200);
  const html = await authPageRes.text();
  const match = html.match(/name="approval_id"\s+value="([^"]+)"/);
  expect(match?.[1]).toBeTruthy();

  const approveRes = await fetch(`${options.baseUrl}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      approval_id: match![1],
      owner_secret: options.passphrase,
      action: "approve",
    }).toString(),
    redirect: "manual",
  });
  expect(approveRes.status).toBe(302);
  const code = new URL(approveRes.headers.get("location")!).searchParams.get(
    "code",
  );
  expect(code).toBeTruthy();

  const tokenRes = await fetch(`${options.baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const payload = (await tokenRes.json()) as {
    access_token: string;
    refresh_token: string;
  };

  return {
    clientId,
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
  };
}

function postMcpToolsList(baseUrl: string, accessToken: string): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    }),
  });
}

describe("default command runner", () => {
  it("runs commands, closes stdin immediately, and returns non-zero or -1 without throwing", async () => {
    const runner = createDefaultCommandRunner();

    const ok = await runner(process.execPath, [
      "-e",
      "let data = ''; process.stdin.on('data', (c) => data += c); process.stdin.on('end', () => process.stdout.write('eof:' + data.length));",
    ]);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toBe("eof:0");

    const nonZero = await runner(process.execPath, [
      "-e",
      "process.stderr.write('bad'); process.exit(2);",
    ]);
    expect(nonZero.exitCode).toBe(2);
    expect(nonZero.stderr).toBe("bad");

    const missing = await runner("definitely-missing-command-xyz-12345", []);
    expect(missing.exitCode).toBe(-1);
    expect(missing.stderr.length).toBeGreaterThan(0);

    const timedOut = await runner(
      process.execPath,
      ["-e", "setTimeout(() => {}, 5000);"],
      { timeoutMs: 100 },
    );
    expect(timedOut.exitCode).toBe(-1);
  });
});

describe("tailscale inspection and funnel helpers", () => {
  it("parses tailscale status and funnel status shapes accurately", async () => {
    const runner: CommandRunner = async (command, args) => {
      expect(command).toBe("tailscale");
      if (args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            certDomains: ["demo-box.tail-example.ts.net"],
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: makeTailscaleFunnelStatusJson({
          port: 443,
          proxy: "http://127.0.0.1:3774",
          allowFunnel: false,
        }),
        stderr: "",
      };
    };

    const inspection = await inspectTailscale(runner);
    expect(inspection.available).toBe(true);
    expect(inspection.running).toBe(true);
    expect(inspection.dnsName).toBe("demo-box.tail-example.ts.net");
    expect(inspection.funnelCapable).toBe(true);
    expect(inspection.funnelPorts).toEqual([443, 8443, 10000]);
    expect(inspection.existingPort443Proxy).toBe("http://127.0.0.1:3774");
    expect(inspection.funnelActiveOnPort(443)).toBe(false);

    expect(buildFunnelCommand(4123)).toEqual([
      "funnel",
      "--bg",
      "--https=443",
      "--yes",
      "http://127.0.0.1:4123",
    ]);
    expect(buildFunnelCommand(4123, 8443)).toEqual([
      "funnel",
      "--bg",
      "--https=8443",
      "--yes",
      "http://127.0.0.1:4123",
    ]);

    const enableRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: "Available on the internet.",
      stderr: "",
    });
    await expect(enableTailscaleFunnel(enableRunner, 4123)).resolves.toEqual({
      ok: true,
      message: "Available on the internet.",
    });
  });
});

describe("setup command", () => {
  it("completes fresh setup, writes secure config, enables funnel, and never prints the T3 token", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-setup-");
    const t3Home = await makeTempDir("t3-remote-mcp-t3home-");
    await writeT3Runtime(t3Home, "http://127.0.0.1:3774");

    const issuedToken = "mock-t3-admin-token-secret-value";
    const calls: Array<{ command: string; args: string[] }> = [];
    const runner: CommandRunner = async (command, args): Promise<CommandResult> => {
      calls.push({ command, args });
      if (command === "t3") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            sessionId: "sess-123",
            token: issuedToken,
            expiresAt: "2027-01-01T00:00:00.000Z",
          }),
          stderr: "",
        };
      }
      if (command === "tailscale" && args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            dnsName: "demo-box.tail-example.ts.net.",
          }),
          stderr: "",
        };
      }
      if (command === "tailscale" && args[0] === "funnel" && args[1] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleFunnelStatusJson(),
          stderr: "",
        };
      }
      if (command === "tailscale" && args[0] === "funnel" && args[1] === "--bg") {
        return {
          exitCode: 0,
          stdout: "Funnel active.",
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const prompt = createMockPromptIO([
      "", // default port 4123
      true, // enable Tailscale Funnel on port 443
      true, // auto-generate approval passphrase
    ]);
    const fetchFn = createHealthyT3Fetch();

    const exitCode = await runSetup({
      configDir,
      env: { T3CODE_HOME: t3Home },
      runner,
      io: prompt.io,
      fetchFn,
      generateSecret: () => "generated-passphrase-123456",
    });

    expect(exitCode).toBe(0);

    expect(calls).toContainEqual({
      command: "t3",
      args: [
        "auth",
        "session",
        "issue",
        "--ttl",
        "365d",
        "--label",
        "t3-remote-mcp",
        "--json",
      ],
    });
    expect(calls).toContainEqual({
      command: "tailscale",
      args: ["funnel", "--bg", "--https=443", "--yes", "http://127.0.0.1:4123"],
    });

    const dirStat = await stat(configDir);
    const fileStat = await stat(configFilePath(configDir));
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const saved = await readStoredConfig(configDir);
    expect(saved).not.toBeNull();
    expect(saved?.publicOrigin).toBe("https://demo-box.tail-example.ts.net");
    expect(saved?.listenHost).toBe("127.0.0.1");
    expect(saved?.listenPort).toBe(4123);
    expect(saved?.t3McpUrl).toBe("http://127.0.0.1:3774/mcp");
    expect(saved?.t3AdminToken).toBe(issuedToken);
    expect(
      verifyOwnerSecret("generated-passphrase-123456", saved!.ownerSecretHash),
    ).toBe(true);

    const output = prompt.lines.join("\n");
    expect(output).not.toContain(issuedToken);
    expect(output).toContain("generated-passphrase-123456");
    expect(output).toContain("https://demo-box.tail-example.ts.net/mcp");
    expect(output).toContain("node dist/bin.js start");
    expect(output).toContain(
      "2. In Claude, open Customize -> Connectors, select + Add -> Add custom connector, and enter https://demo-box.tail-example.ts.net/mcp.",
    );
  });

  it("does not treat non-JSON warning text from t3 auth session issue as a token", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-bad-t3-json-");
    const t3Home = await makeTempDir("t3-remote-mcp-t3home-");
    await writeT3Runtime(t3Home, "http://127.0.0.1:3774");

    const runner: CommandRunner = async (command) => {
      if (command === "t3") {
        return {
          exitCode: 0,
          stdout: "WARN schema migration mismatch\nnot-json-output",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "{}", stderr: "" };
    };

    const prompt = createMockPromptIO([
      "", // leave manual token blank to cancel
    ]);

    const exitCode = await runSetup({
      configDir,
      env: { T3CODE_HOME: t3Home },
      runner,
      io: prompt.io,
      fetchFn: createHealthyT3Fetch(),
    });

    expect(exitCode).toBe(1);
    await expect(readStoredConfig(configDir)).resolves.toBeNull();
  });

  it("is idempotent on rerun and rotates approval passphrase when user opts in", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-rerun-");
    const t3Home = await makeTempDir("t3-remote-mcp-t3home-");
    await writeT3Runtime(t3Home, "http://127.0.0.1:3774");

    const originalHash = hashOwnerSecret("original-secret-passphrase");
    await saveStoredConfig(configDir, {
      publicOrigin: "https://demo-box.tail-example.ts.net",
      listenHost: "127.0.0.1",
      listenPort: 4123,
      t3McpUrl: "http://127.0.0.1:3774/mcp",
      t3AdminToken: "existing-admin-token-do-not-print",
      ownerSecretHash: originalHash,
    });

    const t3Calls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      if (command === "t3") {
        t3Calls.push(args);
        return { exitCode: 0, stdout: JSON.stringify({ token: "rotated" }), stderr: "" };
      }
      if (command === "tailscale" && args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            certDomains: ["demo-box.tail-example.ts.net"],
          }),
          stderr: "",
        };
      }
      if (command === "tailscale" && args[0] === "funnel" && args[1] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleFunnelStatusJson({
            port: 443,
            proxy: "http://127.0.0.1:4123",
            allowFunnel: true,
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    // Rerun 1: keep everything by default
    const keepPrompt = createMockPromptIO([
      true, // keep existing T3 token
      "", // keep port 4123
      true, // keep existing approval passphrase
    ]);
    const keepExit = await runSetup({
      configDir,
      env: { T3CODE_HOME: t3Home },
      runner,
      io: keepPrompt.io,
      fetchFn: createHealthyT3Fetch(),
    });
    expect(keepExit).toBe(0);
    expect(t3Calls).toHaveLength(0);

    const kept = await readStoredConfig(configDir);
    expect(kept?.t3AdminToken).toBe("existing-admin-token-do-not-print");
    expect(kept?.ownerSecretHash).toBe(originalHash);
    expect(keepPrompt.lines.join("\n")).not.toContain(
      "existing-admin-token-do-not-print",
    );

    // Rerun 2: keep token, rotate approval passphrase
    const rotatePrompt = createMockPromptIO([
      true, // keep existing T3 token
      "", // keep port 4123
      false, // do not keep existing approval passphrase
      true, // auto-generate new passphrase
    ]);
    const rotateExit = await runSetup({
      configDir,
      env: { T3CODE_HOME: t3Home },
      runner,
      io: rotatePrompt.io,
      fetchFn: createHealthyT3Fetch(),
      generateSecret: () => "rotated-passphrase-987654",
    });
    expect(rotateExit).toBe(0);

    const rotated = await readStoredConfig(configDir);
    expect(rotated?.ownerSecretHash).not.toBe(originalHash);
    expect(
      verifyOwnerSecret("rotated-passphrase-987654", rotated!.ownerSecretHash),
    ).toBe(true);
    expect(rotatePrompt.lines.join("\n")).toContain("rotated-passphrase-987654");
  });

  it("fails cleanly when local T3 server-runtime.json is absent without writing config", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-missing-t3-");
    const t3Home = await makeTempDir("t3-remote-mcp-empty-t3home-");

    const prompt = createMockPromptIO([]);
    const runner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
    });

    const exitCode = await runSetup({
      configDir,
      env: { T3CODE_HOME: t3Home },
      runner,
      io: prompt.io,
      fetchFn: createHealthyT3Fetch(),
    });

    expect(exitCode).toBe(1);
    await expect(readStoredConfig(configDir)).resolves.toBeNull();
    const output = prompt.lines.join("\n");
    expect(output).toMatch(/t3 up|t3 serve/);
  });

  it("handles missing Tailscale (ENOENT) and disabled Funnel cleanly", async () => {
    const configDirMissing = await makeTempDir("t3-remote-mcp-no-ts-");
    const t3Home = await makeTempDir("t3-remote-mcp-t3home-");
    await writeT3Runtime(t3Home, "http://127.0.0.1:3774");

    const missingTsRunner: CommandRunner = async (command) => {
      if (command === "t3") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ token: "mock-admin-token-1" }),
          stderr: "",
        };
      }
      return { exitCode: -1, stdout: "", stderr: "spawn tailscale ENOENT" };
    };

    const missingTsPrompt = createMockPromptIO([
      "", // default port 4123
      "https://manual-bridge.example.test", // manual HTTPS origin
      false, // manual passphrase
      "manual-strong-passphrase-123",
    ]);

    const exitMissing = await runSetup({
      configDir: configDirMissing,
      env: { T3CODE_HOME: t3Home },
      runner: missingTsRunner,
      io: missingTsPrompt.io,
      fetchFn: createHealthyT3Fetch(),
    });
    expect(exitMissing).toBe(0);
    const manualSaved = await readStoredConfig(configDirMissing);
    expect(manualSaved?.publicOrigin).toBe("https://manual-bridge.example.test");
    expect(missingTsPrompt.lines.join("\n")).not.toContain("mock-admin-token-1");

    const configDirNoFunnel = await makeTempDir("t3-remote-mcp-no-funnel-");
    const noFunnelRunner: CommandRunner = async (command, args) => {
      if (command === "t3") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ token: "mock-admin-token-2" }),
          stderr: "",
        };
      }
      if (command === "tailscale" && args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            certDomains: ["demo-box.tail-example.ts.net"],
            funnelCapable: false,
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "{}", stderr: "" };
    };

    const noFunnelPrompt = createMockPromptIO([
      "", // default port 4123
      true, // auto-generate passphrase
    ]);

    const exitNoFunnel = await runSetup({
      configDir: configDirNoFunnel,
      env: { T3CODE_HOME: t3Home },
      runner: noFunnelRunner,
      io: noFunnelPrompt.io,
      fetchFn: createHealthyT3Fetch(),
      generateSecret: () => "generated-no-funnel-secret",
    });

    expect(exitNoFunnel).toBe(0);
    const output = noFunnelPrompt.lines.join("\n");
    expect(output).toContain("https://tailscale.com/kb/1223/funnel");
    expect(output).toContain(
      "tailscale funnel --bg --https=443 http://127.0.0.1:4123",
    );
    expect(output).not.toContain("mock-admin-token-2");
  });

  it("warns on existing port 443 handler and allows choosing port 8443 without clobbering port 443", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-port443-");
    const t3Home = await makeTempDir("t3-remote-mcp-t3home-");
    await writeT3Runtime(t3Home, "http://127.0.0.1:3774");

    const funnelCalls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      if (command === "t3") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ token: "mock-admin-token-443" }),
          stderr: "",
        };
      }
      if (command === "tailscale" && args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            certDomains: ["demo-box.tail-example.ts.net"],
          }),
          stderr: "",
        };
      }
      if (command === "tailscale" && args[0] === "funnel" && args[1] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleFunnelStatusJson({
            port: 443,
            proxy: "http://127.0.0.1:3774",
            allowFunnel: false,
          }),
          stderr: "",
        };
      }
      if (command === "tailscale" && args[0] === "funnel" && args[1] === "--bg") {
        funnelCalls.push(args);
        return { exitCode: 0, stdout: "Funnel active on 8443.", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const prompt = createMockPromptIO([
      "", // default port 4123
      "2", // choose port 8443 instead of replacing port 443
      true, // auto-generate passphrase
    ]);

    const exitCode = await runSetup({
      configDir,
      env: { T3CODE_HOME: t3Home },
      runner,
      io: prompt.io,
      fetchFn: createHealthyT3Fetch(),
      generateSecret: () => "generated-port8443-secret",
    });

    expect(exitCode).toBe(0);
    expect(funnelCalls).toEqual([
      ["funnel", "--bg", "--https=8443", "--yes", "http://127.0.0.1:4123"],
    ]);

    const saved = await readStoredConfig(configDir);
    expect(saved?.publicOrigin).toBe("https://demo-box.tail-example.ts.net:8443");

    const output = prompt.lines.join("\n");
    expect(output).toContain("http://127.0.0.1:3774");
    expect(output).toContain("https://demo-box.tail-example.ts.net:8443/mcp");
    expect(output).toMatch(/443/);
    expect(output).toMatch(/recommended for Claude/i);
    expect(output).toContain(
      "2. Use port 8443 (Claude cannot connect to a URL with another port)",
    );
    expect(output).toContain(
      "Warning: Claude cannot connect to a URL with port 8443. Use port 443 for Claude.",
    );
    expect(output).not.toContain("mock-admin-token-443");
  });

  it.each([
    { method: "generated", generate: true, passphrase: "generated-passphrase-1234" },
    { method: "typed", generate: false, passphrase: "typed-passphrase-1234" },
  ])("ends connector access after restart with a $method passphrase", async ({
    generate,
    passphrase,
  }) => {
    const mockT3 = await startMockT3Server();
    trackClose(() => mockT3.close());

    const configDir = await makeTempDir("t3-remote-mcp-rotate-secret-");
    const t3Home = await makeTempDir("t3-remote-mcp-t3home-");
    await writeT3Runtime(t3Home, mockT3.url);

    const publicOrigin = "https://demo-box.tail-example.ts.net";
    const resource = canonicalResourceUrl(publicOrigin);
    const initialPassphrase = "initial-passphrase-1234";
    await saveStoredConfig(configDir, {
      publicOrigin,
      listenHost: "127.0.0.1",
      listenPort: 4123,
      t3McpUrl: mockT3.mcpUrl,
      t3McpToken: mockT3.directMcpToken,
      ownerSecretHash: hashOwnerSecret(initialPassphrase),
    });

    const bridgeOptions = { configDir, env: { T3_REMOTE_LISTEN_PORT: "0" } };
    const bridgeBefore = await startServer(bridgeOptions);
    trackClose(() => bridgeBefore.close());

    const firstGrant = await completeOAuthGrant({
      baseUrl: bridgeBefore.url,
      publicOrigin,
      passphrase: initialPassphrase,
    });
    expect((await postMcpToolsList(bridgeBefore.url, firstGrant.accessToken)).status)
      .toBe(200);

    const runner: CommandRunner = async (command, args) => {
      if (command === "tailscale" && args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            certDomains: ["demo-box.tail-example.ts.net"],
          }),
          stderr: "",
        };
      }
      if (command === "tailscale" && args[0] === "funnel" && args[1] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleFunnelStatusJson({
            port: 443,
            proxy: "http://127.0.0.1:4123",
            allowFunnel: true,
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    };

    const prompt = createMockPromptIO([
      true, // keep existing T3 token
      "", // keep port 4123
      false, // replace approval passphrase
      generate,
      ...(generate ? [] : [passphrase]),
    ]);
    expect(await runSetup({
      configDir,
      env: { T3CODE_HOME: t3Home },
      runner,
      io: prompt.io,
      fetchFn: createHealthyT3Fetch(),
      generateSecret: () => passphrase,
    })).toBe(0);

    function refresh(baseUrl: string, refreshToken: string): Promise<Response> {
      return fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: firstGrant.clientId,
          resource,
        }),
      });
    }

    const refreshBefore = await refresh(bridgeBefore.url, firstGrant.refreshToken);
    expect(refreshBefore.status).toBe(200);
    const rotated = (await refreshBefore.json()) as {
      access_token: string;
      refresh_token: string;
    };
    await bridgeBefore.close();

    const bridgeAfter = await startServer(bridgeOptions);
    trackClose(() => bridgeAfter.close());

    for (const token of [firstGrant.accessToken, rotated.access_token]) {
      expect.soft((await postMcpToolsList(bridgeAfter.url, token)).status).toBe(401);
    }
    for (const token of [rotated.refresh_token, firstGrant.refreshToken]) {
      const response = await refresh(bridgeAfter.url, token);
      expect.soft(response.status).toBe(400);
      expect.soft(await response.json()).toMatchObject({ error: "invalid_grant" });
    }

    const params = new URLSearchParams({
      response_type: "code",
      client_id: firstGrant.clientId,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      code_challenge: randomBytes(32).toString("base64url"),
      code_challenge_method: "S256",
      resource,
    });
    const oldClient = await fetch(`${bridgeAfter.url}/authorize?${params}`, {
      redirect: "manual",
    });
    expect.soft(oldClient.status).toBe(400);

    const newGrant = await completeOAuthGrant({
      baseUrl: bridgeAfter.url,
      publicOrigin,
      passphrase,
    });
    expect(newGrant.clientId).not.toBe(firstGrant.clientId);
    expect((await postMcpToolsList(bridgeAfter.url, newGrant.accessToken)).status)
      .toBe(200);

    expect(prompt.lines.join("\n")).toContain(
      "Connector access ends when the bridge restarts with the new passphrase.",
    );
  });

  it("removes cached T3 credential and prints the revoke command when setup replaces the T3 token", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-rotate-t3-token-");
    const t3Home = await makeTempDir("t3-remote-mcp-t3home-");
    await writeT3Runtime(t3Home, "http://127.0.0.1:3774");

    await saveStoredConfig(configDir, {
      publicOrigin: "https://demo-box.tail-example.ts.net",
      listenHost: "127.0.0.1",
      listenPort: 4123,
      t3McpUrl: "http://127.0.0.1:3774/mcp",
      t3AdminToken: "old-t3-admin-token-secret",
      ownerSecretHash: hashOwnerSecret("kept-passphrase-1234"),
    });

    const cachedPath = credentialFilePath(configDir);
    const calls: Array<{ command: string; args: string[] }> = [];
    const runner: CommandRunner = async (command, args) => {
      calls.push({ command, args });
      if (command === "t3") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            sessionId: "sess-new-456",
            token: "new-t3-admin-token-secret",
          }),
          stderr: "",
        };
      }
      if (command === "tailscale" && args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            certDomains: ["demo-box.tail-example.ts.net"],
          }),
          stderr: "",
        };
      }
      if (command === "tailscale" && args[0] === "funnel" && args[1] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleFunnelStatusJson({
            port: 443,
            proxy: "http://127.0.0.1:4123",
            allowFunnel: true,
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const configBefore = await readStoredConfig(configDir);
    await mkdir(cachedPath);
    const failedPrompt = createMockPromptIO([
      false, // replace existing T3 token
      "", // keep port 4123
      false, // replace approval passphrase
      true, // generate an approval passphrase
    ]);
    await expect(runSetup({
      configDir,
      env: { T3CODE_HOME: t3Home },
      runner,
      io: failedPrompt.io,
      fetchFn: createHealthyT3Fetch(),
      generateSecret: () => "new-passphrase-1234",
    })).rejects.toThrow();
    await expect(readStoredConfig(configDir)).resolves.toEqual(configBefore);
    await rm(cachedPath, { recursive: true });
    await writeFile(
      cachedPath,
      JSON.stringify({
        t3Origin: "http://127.0.0.1:3774",
        accessToken: "cached-old-minted-token",
        issuedAt: 1_750_000_000_000,
        expiresAt: 1_752_592_000_000,
      }),
      { encoding: "utf8", mode: 0o600 },
    );

    const prompt = createMockPromptIO([
      false, // replace existing T3 token
      "", // keep port 4123
      true, // keep existing approval passphrase
    ]);
    const exitCode = await runSetup({
      configDir,
      env: { T3CODE_HOME: t3Home },
      runner,
      io: prompt.io,
      fetchFn: createHealthyT3Fetch(),
    });

    expect(exitCode).toBe(0);
    await expect(access(cachedPath)).rejects.toThrow();

    const output = prompt.lines.join("\n");
    expect(output).toContain("t3 auth session list --json");
    expect(output).toContain("t3 auth session revoke");
    expect(output).not.toContain("old-t3-admin-token-secret");
    expect(output).not.toContain("new-t3-admin-token-secret");
    expect(
      calls.some((call) => call.command === "t3" && call.args.includes("revoke")),
    ).toBe(false);
  });

  it.each([true, false])("keeps grants with the same passphrase (keep existing: %s)", async (keep) => {
    const mockT3 = await startMockT3Server();
    trackClose(() => mockT3.close());

    const configDir = await makeTempDir("t3-remote-mcp-keep-grants-");
    const t3Home = await makeTempDir("t3-remote-mcp-t3home-");
    await writeT3Runtime(t3Home, mockT3.url);

    const publicOrigin = "https://demo-box.tail-example.ts.net";
    const resource = canonicalResourceUrl(publicOrigin);
    await saveStoredConfig(configDir, {
      publicOrigin,
      listenHost: "127.0.0.1",
      listenPort: 4123,
      t3McpUrl: mockT3.mcpUrl,
      t3McpToken: mockT3.directMcpToken,
      ownerSecretHash: hashOwnerSecret("steady-passphrase-1234"),
    });

    const cachedPath = credentialFilePath(configDir);
    const cachedBody = JSON.stringify({
      t3Origin: mockT3.url,
      accessToken: "cached-steady-token",
      issuedAt: 1_750_000_000_000,
      expiresAt: 1_752_592_000_000,
    });
    await writeFile(cachedPath, cachedBody, { encoding: "utf8", mode: 0o600 });

    const bridgeBefore = await startServer({
      configDir,
      env: { T3_REMOTE_LISTEN_PORT: "0" },
    });
    trackClose(() => bridgeBefore.close());

    const grant = await completeOAuthGrant({
      baseUrl: bridgeBefore.url,
      publicOrigin,
      passphrase: "steady-passphrase-1234",
    });
    await bridgeBefore.close();

    const runner: CommandRunner = async (command, args) => {
      if (command === "tailscale" && args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            certDomains: ["demo-box.tail-example.ts.net"],
          }),
          stderr: "",
        };
      }
      if (command === "tailscale" && args[0] === "funnel" && args[1] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleFunnelStatusJson({
            port: 443,
            proxy: "http://127.0.0.1:4123",
            allowFunnel: true,
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const prompt = createMockPromptIO([
      true, // keep existing T3 token
      "", // keep port 4123
      keep,
      ...(keep ? [] : [false, "steady-passphrase-1234"]),
    ]);
    const exitCode = await runSetup({
      configDir,
      env: { T3CODE_HOME: t3Home },
      runner,
      io: prompt.io,
      fetchFn: createHealthyT3Fetch(),
    });
    expect(exitCode).toBe(0);

    await expect(readFile(cachedPath, "utf8")).resolves.toBe(cachedBody);

    const bridgeAfter = await startServer({
      configDir,
      env: { T3_REMOTE_LISTEN_PORT: "0" },
    });
    trackClose(() => bridgeAfter.close());

    expect(
      (await postMcpToolsList(bridgeAfter.url, grant.accessToken)).status,
    ).toBe(200);
    const refreshRes = await fetch(`${bridgeAfter.url}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: grant.refreshToken,
        client_id: grant.clientId,
        resource,
      }).toString(),
    });
    expect(refreshRes.status).toBe(200);
    await bridgeAfter.close();
  });
});

describe("doctor command", () => {
  it("passes when config modes, T3 reachability, Funnel, and bridge discovery endpoints are healthy", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-doctor-ok-");
    await saveStoredConfig(configDir, {
      publicOrigin: "https://demo-box.tail-example.ts.net",
      listenHost: "127.0.0.1",
      listenPort: 4123,
      t3McpUrl: "http://127.0.0.1:3774/mcp",
      t3AdminToken: "mock-admin-token",
      ownerSecretHash: hashOwnerSecret("doctor-passphrase-123"),
    });

    const runner: CommandRunner = async (command, args) => {
      if (command === "tailscale" && args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            certDomains: ["demo-box.tail-example.ts.net"],
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: makeTailscaleFunnelStatusJson({
          port: 443,
          proxy: "http://127.0.0.1:4123",
          allowFunnel: true,
        }),
        stderr: "",
      };
    };

    const requestedUrls: string[] = [];
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url === "http://127.0.0.1:3774/mcp") {
        return new Response(
          JSON.stringify({
            error: "invalid_mcp_credential",
            message: "A valid T3 Code MCP credential is required.",
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const prompt = createMockPromptIO([]);
    const exitCode = await runDoctor({
      configDir,
      env: {},
      runner,
      fetchFn,
      io: prompt.io,
    });

    expect(exitCode).toBe(0);
    const output = prompt.lines.join("\n");
    expect(output).not.toContain("[FAIL]");
    expect(output).toContain("[PASS]");
    expect(requestedUrls).toContain("http://127.0.0.1:4123/health");
    expect(requestedUrls).toContain(
      "http://127.0.0.1:4123/.well-known/oauth-protected-resource",
    );
    expect(requestedUrls).toContain(
      "http://127.0.0.1:4123/.well-known/oauth-protected-resource/mcp",
    );
    expect(requestedUrls).toContain(
      "http://127.0.0.1:4123/.well-known/oauth-authorization-server",
    );
  });

  it("warns without failing when local bridge is stopped", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-doctor-warn-");
    await saveStoredConfig(configDir, {
      publicOrigin: "https://demo-box.tail-example.ts.net",
      listenHost: "127.0.0.1",
      listenPort: 4123,
      t3McpUrl: "http://127.0.0.1:3774/mcp",
      t3McpToken: "mock-t3-mcp-token",
      ownerSecretHash: hashOwnerSecret("doctor-passphrase-123"),
    });

    const runner: CommandRunner = async (_command, args) => {
      if (args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            certDomains: ["demo-box.tail-example.ts.net"],
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: makeTailscaleFunnelStatusJson({
          port: 443,
          proxy: "http://127.0.0.1:4123",
          allowFunnel: true,
        }),
        stderr: "",
      };
    };

    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "http://127.0.0.1:3774/mcp") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new TypeError("fetch failed: ECONNREFUSED");
    }) as unknown as typeof fetch;

    const prompt = createMockPromptIO([]);
    const exitCode = await runDoctor({
      configDir,
      env: {},
      runner,
      fetchFn,
      io: prompt.io,
    });

    expect(exitCode).toBe(0);
    const output = prompt.lines.join("\n");
    expect(output).toContain("[WARN]");
    expect(output).toContain("node dist/bin.js start");
  });

  it("reports [FAIL] on loose file permissions (0644), missing Funnel, or unreachable T3", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-doctor-fail-");
    await saveStoredConfig(configDir, {
      publicOrigin: "https://demo-box.tail-example.ts.net",
      listenHost: "127.0.0.1",
      listenPort: 4123,
      t3McpUrl: "http://127.0.0.1:3774/mcp",
      t3AdminToken: "mock-admin-token",
      ownerSecretHash: hashOwnerSecret("doctor-passphrase-123"),
    });
    await chmod(configFilePath(configDir), 0o644);

    const runner: CommandRunner = async (_command, args) => {
      if (args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            certDomains: ["demo-box.tail-example.ts.net"],
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: makeTailscaleFunnelStatusJson({
          port: 443,
          proxy: "http://127.0.0.1:3774",
          allowFunnel: false,
        }),
        stderr: "",
      };
    };

    const fetchFn = vi.fn(async () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    }) as unknown as typeof fetch;

    const prompt = createMockPromptIO([]);
    const exitCode = await runDoctor({
      configDir,
      env: {},
      runner,
      fetchFn,
      io: prompt.io,
    });

    expect(exitCode).toBe(1);
    const output = prompt.lines.join("\n");
    const failLines = prompt.lines.filter((line) => line.startsWith("[FAIL]"));
    expect(failLines.length).toBeGreaterThanOrEqual(3);
    expect(output).toContain("0644");
    expect(output).toMatch(/Local T3/i);
    expect(output).toMatch(/Tailscale Funnel/i);
  });

  it("warns when publicOrigin uses a port other than 443", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-doctor-port8443-");
    await saveStoredConfig(configDir, {
      publicOrigin: "https://demo-box.tail-example.ts.net:8443",
      listenHost: "127.0.0.1",
      listenPort: 4123,
      t3McpUrl: "http://127.0.0.1:3774/mcp",
      t3AdminToken: "mock-admin-token",
      ownerSecretHash: hashOwnerSecret("doctor-passphrase-123"),
    });

    const runner: CommandRunner = async (_command, args) => {
      if (args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            certDomains: ["demo-box.tail-example.ts.net"],
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: makeTailscaleFunnelStatusJson({
          port: 8443,
          proxy: "http://127.0.0.1:4123",
          allowFunnel: true,
        }),
        stderr: "",
      };
    };

    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "http://127.0.0.1:3774/mcp") {
        return new Response(
          JSON.stringify({
            error: "invalid_mcp_credential",
            message: "A valid T3 Code MCP credential is required.",
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const prompt = createMockPromptIO([]);
    const exitCode = await runDoctor({
      configDir,
      env: {},
      runner,
      fetchFn,
      io: prompt.io,
    });

    expect(exitCode).toBe(0);
    const output = prompt.lines.join("\n");
    expect(output).toMatch(/\[WARN\].*8443.*443/i);
  });

  it("reports [FAIL] when oauth-store.json or t3-credential.json has loose permissions", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-doctor-secrets-");
    await saveStoredConfig(configDir, {
      publicOrigin: "https://demo-box.tail-example.ts.net",
      listenHost: "127.0.0.1",
      listenPort: 4123,
      t3McpUrl: "http://127.0.0.1:3774/mcp",
      t3AdminToken: "mock-admin-token",
      ownerSecretHash: hashOwnerSecret("doctor-passphrase-123"),
    });

    const oauthStorePath = path.join(configDir, "oauth-store.json");
    const credPath = credentialFilePath(configDir);
    await writeFile(oauthStorePath, "{}\n", { encoding: "utf8", mode: 0o600 });
    await writeFile(credPath, "{}\n", { encoding: "utf8", mode: 0o600 });
    await chmod(oauthStorePath, 0o644);

    const runner: CommandRunner = async (_command, args) => {
      if (args[0] === "status") {
        return {
          exitCode: 0,
          stdout: makeTailscaleStatusJson({
            certDomains: ["demo-box.tail-example.ts.net"],
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: makeTailscaleFunnelStatusJson({
          port: 443,
          proxy: "http://127.0.0.1:4123",
          allowFunnel: true,
        }),
        stderr: "",
      };
    };

    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "http://127.0.0.1:3774/mcp") {
        return new Response(
          JSON.stringify({
            error: "invalid_mcp_credential",
            message: "A valid T3 Code MCP credential is required.",
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const promptOauth = createMockPromptIO([]);
    const exitOauth = await runDoctor({
      configDir,
      env: {},
      runner,
      fetchFn,
      io: promptOauth.io,
    });
    expect(exitOauth).toBe(1);
    expect(promptOauth.lines.join("\n")).toContain("oauth-store.json");
    expect(promptOauth.lines.join("\n")).toContain("0644");

    await chmod(oauthStorePath, 0o600);
    await chmod(credPath, 0o644);

    const promptCred = createMockPromptIO([]);
    const exitCred = await runDoctor({
      configDir,
      env: {},
      runner,
      fetchFn,
      io: promptCred.io,
    });
    expect(exitCred).toBe(1);
    expect(promptCred.lines.join("\n")).toContain("t3-credential.json");
    expect(promptCred.lines.join("\n")).toContain("0644");

    await chmod(credPath, 0o600);

    const promptOk = createMockPromptIO([]);
    const exitOk = await runDoctor({
      configDir,
      env: {},
      runner,
      fetchFn,
      io: promptOk.io,
    });
    expect(exitOk).toBe(0);
    expect(promptOk.lines.join("\n")).not.toContain("[FAIL]");
  });
});

describe("CLI dispatcher", () => {
  it("invokes startServer for start and prints help for --help", async () => {
    const startedServer: RunningBridgeServer = {
      url: "http://127.0.0.1:4123",
      port: 4123,
      close: vi.fn(async () => undefined),
    };
    const startServer: StartServerFn = vi.fn(async () => startedServer);

    const startPrompt = createMockPromptIO([]);
    const startExit = await runCli(["start"], {
      startServer,
      io: startPrompt.io,
      env: { T3_REMOTE_PUBLIC_ORIGIN: "https://demo-box.tail-example.ts.net" },
    });
    expect(startExit).toBe(0);
    expect(startServer).toHaveBeenCalledTimes(1);
    expect(startPrompt.lines.join("\n")).toContain("http://127.0.0.1:4123");
    expect(startPrompt.lines.join("\n")).toContain(
      "https://demo-box.tail-example.ts.net/mcp",
    );

    const helpPrompt = createMockPromptIO([]);
    const helpExit = await runCli(["--help"], {
      startServer,
      io: helpPrompt.io,
    });
    expect(helpExit).toBe(0);
    const helpText = helpPrompt.lines.join("\n");
    expect(helpText).toContain("t3-remote-mcp");
    expect(helpText).toContain("node dist/bin.js setup");
    expect(helpText).toContain("node dist/bin.js start");
    expect(helpText).toContain("node dist/bin.js doctor");

    const unknownPrompt = createMockPromptIO([]);
    const unknownExit = await runCli(["invalid-subcommand"], {
      startServer,
      io: unknownPrompt.io,
    });
    expect(unknownExit).toBe(1);
  });
});
