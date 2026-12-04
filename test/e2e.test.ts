import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  DEFAULT_AUTH_RATE_LIMIT_MAX,
  DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
  DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
  canonicalResourceUrl,
  hashOwnerSecret,
  saveStoredConfig,
} from "../src/config.js";
import type { AppConfig, OAuthServerModule } from "../src/contracts.js";
import { createMcpBridge } from "../src/mcp/server.js";
import { createOAuthServer } from "../src/oauth/index.js";
import { startServer } from "../src/start.js";
import { T3McpClient } from "../src/t3/client.js";
import { T3CredentialManager } from "../src/t3/credentials.js";
import { startMockT3Server } from "./fixtures/mockT3Server.js";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const DIST_BIN = path.join(REPO_ROOT, "dist", "bin.js");
const PUBLIC_ORIGIN = "https://bridge.example.test";
const RESOURCE_URL = canonicalResourceUrl(PUBLIC_ORIGIN);
const RESOURCE_METADATA_URL = `${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp`;
const OWNER_PASSPHRASE = "maple-harbor-quartz-88";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

const tempDirs: string[] = [];
const activeClosers: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackClose(closeFn: () => Promise<void>): void {
  activeClosers.push(closeFn);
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

function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256")
    .update(verifier, "ascii")
    .digest("base64url");
  return { verifier, challenge };
}

function extractApprovalId(html: string): string {
  const match = html.match(/name="approval_id"\s+value="([^"]+)"/);
  if (!match?.[1]) {
    throw new Error(`Missing approval_id hidden field in authorization page.`);
  }
  return match[1];
}

async function completeOAuthHandshake(options: {
  baseUrl: string;
  passphrase: string;
  clientName?: string;
  redirectUri?: string;
  resource?: string;
}): Promise<{
  clientId: string;
  accessToken: string;
  refreshToken: string;
}> {
  const redirectUri = options.redirectUri ?? CLAUDE_CALLBACK;
  const resource = options.resource ?? RESOURCE_URL;
  const registerRes = await fetch(`${options.baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: options.clientName ?? "Example Connector",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(registerRes.status).toBe(201);
  const registered = (await registerRes.json()) as { client_id: string };
  expect(registered.client_id).toBeTruthy();

  const { verifier, challenge } = generatePkcePair();
  const state = "state-e2e-001";
  const authorizeParams = new URLSearchParams({
    response_type: "code",
    client_id: registered.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource,
  });

  const authPageRes = await fetch(
    `${options.baseUrl}/authorize?${authorizeParams.toString()}`,
  );
  expect(authPageRes.status).toBe(200);
  const approvalId = extractApprovalId(await authPageRes.text());

  const wrongRes = await fetch(`${options.baseUrl}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      approval_id: approvalId,
      owner_secret: "wrong-passphrase",
      action: "approve",
    }).toString(),
    redirect: "manual",
  });
  expect(wrongRes.status).toBe(401);

  const approveRes = await fetch(`${options.baseUrl}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      approval_id: approvalId,
      owner_secret: options.passphrase,
      action: "approve",
    }).toString(),
    redirect: "manual",
  });
  expect(approveRes.status).toBe(302);
  const locationHeader = approveRes.headers.get("location");
  expect(locationHeader).toBeTruthy();

  const callbackUrl = new URL(locationHeader as string);
  expect(`${callbackUrl.origin}${callbackUrl.pathname}`).toBe(redirectUri);
  expect(callbackUrl.searchParams.get("state")).toBe(state);
  expect(callbackUrl.searchParams.get("iss")).toBe(PUBLIC_ORIGIN);
  const code = callbackUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await fetch(`${options.baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code as string,
      redirect_uri: redirectUri,
      client_id: registered.client_id,
      code_verifier: verifier,
      resource,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenPayload = (await tokenRes.json()) as {
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
  };
  expect(tokenPayload.token_type).toBe("Bearer");
  expect(tokenPayload.access_token).toBeTruthy();
  expect(tokenPayload.refresh_token).toBeTruthy();

  return {
    clientId: registered.client_id,
    accessToken: tokenPayload.access_token,
    refreshToken: tokenPayload.refresh_token,
  };
}

let rpcSeq = 1;

async function postMcpRpc(
  baseUrl: string,
  method: string,
  options: {
    token?: string;
    params?: Record<string, unknown>;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-06-18",
  };
  if (options.token !== undefined) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcSeq++,
      method,
      ...(options.params ? { params: options.params } : {}),
    }),
  });
}

async function callMcpTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean }> {
  const res = await postMcpRpc(baseUrl, "tools/call", {
    token,
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const payload = (await res.json()) as {
    result?: {
      content: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    error?: { code: number; message: string };
  };
  expect(payload.error).toBeUndefined();
  const content = payload.result?.content ?? [];
  const text = content
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
  return { text, isError: Boolean(payload.result?.isError) };
}

function makeBaseConfig(configDir: string, t3McpUrl: string): AppConfig {
  return {
    configDir,
    publicOrigin: PUBLIC_ORIGIN,
    resourceUrl: RESOURCE_URL,
    listenHost: "127.0.0.1",
    listenPort: 0,
    t3McpUrl,
    t3McpToken: "sample-direct-token",
    ownerSecretHash: hashOwnerSecret(OWNER_PASSPHRASE),
    accessTokenTtlSeconds: DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlSeconds: DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
    authRateLimitMaxAttempts: DEFAULT_AUTH_RATE_LIMIT_MAX,
    authRateLimitWindowMs: DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
  };
}

describe("trust proxy loopback isolation", () => {
  it("ignores X-Forwarded-For from non-loopback peers and honors it from loopback peers", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-trust-proxy-");
    const app = createApp({
      config: makeBaseConfig(configDir, "http://127.0.0.1:3774/mcp"),
    });

    let observedNonLoopbackIp: string | undefined;
    app.get("/__test-ip", (req, res) => {
      observedNonLoopbackIp = req.ip;
      res.status(200).json({ ip: req.ip });
    });

    await new Promise<void>((resolve, reject) => {
      const fakeSocket = new PassThrough() as unknown as Socket;
      Object.defineProperty(fakeSocket, "remoteAddress", {
        value: "198.51.100.20",
        configurable: true,
      });

      const req = new IncomingMessage(fakeSocket);
      req.method = "GET";
      req.url = "/__test-ip";
      req.headers = {
        host: "bridge.example.test",
        "x-forwarded-for": "203.0.113.99",
      };

      const res = new ServerResponse(req);
      res.assignSocket(fakeSocket);
      res.once("finish", () => resolve());
      res.once("error", reject);

      app(req, res);
    });

    expect(observedNonLoopbackIp).toBe("198.51.100.20");

    const httpServer = await new Promise<ReturnType<typeof app.listen>>(
      (resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
      },
    );
    trackClose(
      () =>
        new Promise<void>((resolve, reject) => {
          httpServer.closeIdleConnections();
          httpServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    const address = httpServer.address() as AddressInfo;
    const loopbackRes = await fetch(
      `http://127.0.0.1:${address.port}/__test-ip`,
      {
        headers: { "X-Forwarded-For": "203.0.113.99" },
      },
    );
    expect(loopbackRes.status).toBe(200);
    await expect(loopbackRes.json()).resolves.toEqual({ ip: "203.0.113.99" });
  });
});

describe("connector access across restarts", () => {
  it.each(["config file", "environment hash", "environment passphrase"])(
    "keeps grants with the same %s and rejects them after it changes",
    async (source) => {
      const mockT3 = await startMockT3Server();
      trackClose(() => mockT3.close());

      const configDir = await makeTempDir("t3-remote-mcp-grant-restart-");
      const config = {
        publicOrigin: PUBLIC_ORIGIN,
        listenPort: 0,
        t3McpUrl: mockT3.mcpUrl,
        t3McpToken: mockT3.directMcpToken,
        ownerSecretHash: hashOwnerSecret(OWNER_PASSPHRASE),
      };
      await saveStoredConfig(configDir, config);
      const env: NodeJS.ProcessEnv = {};
      if (source === "environment hash") {
        env.T3_REMOTE_OWNER_SECRET_HASH = hashOwnerSecret(OWNER_PASSPHRASE);
      } else if (source === "environment passphrase") {
        env.T3_REMOTE_OWNER_SECRET = OWNER_PASSPHRASE;
      }

      async function startBridge() {
        const bridge = await startServer({ configDir, env });
        trackClose(() => bridge.close());
        return bridge;
      }

      const initialBridge = await startBridge();
      const grant = await completeOAuthHandshake({
        baseUrl: initialBridge.url,
        passphrase: OWNER_PASSPHRASE,
      });
      await initialBridge.close();

      const samePassphrase = await startBridge();
      expect((await postMcpRpc(samePassphrase.url, "tools/list", {
        token: grant.accessToken,
      })).status).toBe(200);

      function refresh(baseUrl: string, refreshToken: string): Promise<Response> {
        return fetch(`${baseUrl}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: grant.clientId,
            resource: RESOURCE_URL,
          }),
        });
      }

      const response = await refresh(samePassphrase.url, grant.refreshToken);
      expect(response.status).toBe(200);
      const rotated = (await response.json()) as {
        refresh_token: string;
      };
      await samePassphrase.close();

      const newPassphrase = "cedar-valley-flint-24";
      if (source === "environment hash") {
        env.T3_REMOTE_OWNER_SECRET_HASH = hashOwnerSecret(newPassphrase);
      } else if (source === "environment passphrase") {
        env.T3_REMOTE_OWNER_SECRET = newPassphrase;
      } else {
        await saveStoredConfig(configDir, {
          ...config,
          ownerSecretHash: hashOwnerSecret(newPassphrase),
        });
      }

      const newBridge = await startBridge();
      expect.soft((await postMcpRpc(newBridge.url, "tools/list", {
        token: grant.accessToken,
      })).status).toBe(401);
      const rejected = await refresh(newBridge.url, rotated.refresh_token);
      expect.soft(rejected.status).toBe(400);
      expect.soft(await rejected.json()).toMatchObject({ error: "invalid_grant" });
    },
  );
});

describe("end-to-end bridge server", () => {
  it("completes discovery, OAuth 2.1, all 12 MCP tools, refresh rotation, and replay revocation", async () => {
    const mockT3 = await startMockT3Server();
    trackClose(() => mockT3.close());

    const configDir = await makeTempDir("t3-remote-mcp-e2e-");
    await saveStoredConfig(configDir, {
      publicOrigin: PUBLIC_ORIGIN,
      listenHost: "127.0.0.1",
      listenPort: 0,
      t3McpUrl: mockT3.mcpUrl,
      t3AdminToken: mockT3.adminToken,
      ownerSecretHash: hashOwnerSecret(OWNER_PASSPHRASE),
    });

    const server = await startServer({ configDir, env: {} });
    trackClose(() => server.close());
    expect(server.port).toBeGreaterThan(0);

    // 1. Health endpoint
    const healthRes = await fetch(`${server.url}/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("cache-control")).toBe("no-store");
    await expect(healthRes.json()).resolves.toEqual({
      status: "ok",
      service: "t3-remote-mcp",
      version: "0.1.0",
    });

    // 2. Unauthenticated /mcp challenge
    const unauthRes = await postMcpRpc(server.url, "initialize", {
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("cache-control")).toBe("no-store");
    const wwwAuth = unauthRes.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain(`resource_metadata="${RESOURCE_METADATA_URL}"`);

    // Invalid bearer token rejected
    const badTokenRes = await postMcpRpc(server.url, "tools/list", {
      token: "not-a-valid-token",
    });
    expect(badTokenRes.status).toBe(401);
    expect(badTokenRes.headers.get("www-authenticate")).toContain(
      `resource_metadata="${RESOURCE_METADATA_URL}"`,
    );

    // Unsupported HTTP method on /mcp returns 405
    const badMethodRes = await fetch(`${server.url}/mcp`, { method: "PUT" });
    expect(badMethodRes.status).toBe(405);
    expect(badMethodRes.headers.get("cache-control")).toBe("no-store");
    expect(badMethodRes.headers.get("allow")).toBe("POST, GET, DELETE");

    // 3. OAuth discovery metadata
    const prmRootRes = await fetch(
      `${server.url}/.well-known/oauth-protected-resource`,
    );
    expect(prmRootRes.status).toBe(200);
    const prmRoot = (await prmRootRes.json()) as {
      resource: string;
      authorization_servers: string[];
      bearer_methods_supported: string[];
    };
    expect(prmRoot.resource).toBe(RESOURCE_URL);
    expect(prmRoot.authorization_servers).toEqual([PUBLIC_ORIGIN]);
    expect(prmRoot.bearer_methods_supported).toContain("header");

    const prmMcpRes = await fetch(
      `${server.url}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(prmMcpRes.status).toBe(200);
    await expect(prmMcpRes.json()).resolves.toEqual(prmRoot);

    const asMetaRes = await fetch(
      `${server.url}/.well-known/oauth-authorization-server`,
    );
    expect(asMetaRes.status).toBe(200);
    const asMeta = (await asMetaRes.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    expect(asMeta.issuer).toBe(PUBLIC_ORIGIN);
    expect(asMeta.authorization_endpoint).toBe(`${PUBLIC_ORIGIN}/authorize`);
    expect(asMeta.token_endpoint).toBe(`${PUBLIC_ORIGIN}/oauth/token`);
    expect(asMeta.registration_endpoint).toBe(`${PUBLIC_ORIGIN}/oauth/register`);
    expect(asMeta.code_challenge_methods_supported).toContain("S256");

    // 4. Full OAuth 2.1 handshake
    const tokens = await completeOAuthHandshake({
      baseUrl: server.url,
      passphrase: OWNER_PASSPHRASE,
    });

    // 5. Authenticated Streamable HTTP MCP: initialize
    const initRes = await postMcpRpc(server.url, "initialize", {
      token: tokens.accessToken,
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "voice-client", version: "1.0.0" },
      },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("cache-control")).toBe("no-store");
    const initPayload = (await initRes.json()) as {
      result: {
        serverInfo: { name: string; version: string };
        instructions?: string;
      };
    };
    expect(initPayload.result.serverInfo.name).toBe("t3-remote-mcp");
    expect(typeof initPayload.result.instructions).toBe("string");
    expect(initPayload.result.instructions?.trim().length ?? 0).toBeGreaterThan(0);

    // 6. Authenticated MCP: tools/list and annotations for all 12 tools
    const listRes = await postMcpRpc(server.url, "tools/list", {
      token: tokens.accessToken,
    });
    expect(listRes.status).toBe(200);
    const listPayload = (await listRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          annotations?: {
            readOnlyHint?: boolean;
            destructiveHint?: boolean;
          };
        }>;
      };
    };

    const toolsByName = new Map(
      listPayload.result.tools.map((tool) => [tool.name, tool]),
    );
    const expectedAnnotations: Record<
      string,
      { readOnlyHint: boolean; destructiveHint: boolean }
    > = {
      t3_brief: { readOnlyHint: true, destructiveHint: false },
      t3_list_projects: { readOnlyHint: true, destructiveHint: false },
      t3_list_threads: { readOnlyHint: true, destructiveHint: false },
      t3_read_thread: { readOnlyHint: true, destructiveHint: false },
      t3_pull_requests: { readOnlyHint: true, destructiveHint: false },
      t3_send_message: { readOnlyHint: false, destructiveHint: false },
      t3_answer_question: { readOnlyHint: false, destructiveHint: false },
      t3_launch_thread: { readOnlyHint: false, destructiveHint: false },
      t3_organize_thread: { readOnlyHint: false, destructiveHint: false },
      t3_pr_action: { readOnlyHint: false, destructiveHint: false },
      t3_interrupt_thread: { readOnlyHint: false, destructiveHint: true },
      t3_merge_pull_request: { readOnlyHint: false, destructiveHint: true },
    };

    expect(toolsByName.size).toBe(Object.keys(expectedAnnotations).length);
    for (const [toolName, expected] of Object.entries(expectedAnnotations)) {
      const tool = toolsByName.get(toolName);
      expect(tool, `missing tool ${toolName}`).toBeDefined();
      expect(tool?.annotations?.readOnlyHint).toBe(expected.readOnlyHint);
      expect(tool?.annotations?.destructiveHint).toBe(expected.destructiveHint);
    }

    // 7. Authenticated MCP: call all 12 tools against mock T3
    const brief = await callMcpTool(server.url, tokens.accessToken, "t3_brief");
    expect(brief.isError).toBe(false);
    expect(brief.text).toContain("Fix login redirect");
    expect(brief.text).toContain("Add dark mode");
    expect(brief.text).toContain("Publish build");
    expect(brief.text).not.toMatch(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
    );
    expect(brief.text).not.toContain("at runLint");

    const projects = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_list_projects",
    );
    expect(projects.isError).toBe(false);
    const [projectsSpoken, projectsRefs = ""] = projects.text.split(
      "\n\n[Refs - do not read aloud]\n",
    );
    expect(projectsSpoken).toContain("Alpha App");
    expect(projectsSpoken).toContain("Beta API");
    expect(projectsSpoken).toContain("Gamma CLI");
    expect(projectsSpoken).not.toContain("proj-alpha");
    expect(projectsRefs).toContain("proj-alpha");

    const threads = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_list_threads",
    );
    expect(threads.isError).toBe(false);
    const [threadsSpoken, threadsRefs = ""] = threads.text.split(
      "\n\n[Refs - do not read aloud]\n",
    );
    expect(threadsSpoken).toContain("Fix login redirect");
    expect(threadsSpoken).not.toContain("thread-1");
    expect(threadsRefs).toContain("thread-1");

    const readWaiting = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_read_thread",
      { threadId: "thread-1" },
    );
    expect(readWaiting.isError).toBe(false);
    expect(readWaiting.text).toContain("Keep cookie fallback?");
    expect(readWaiting.text).not.toContain(
      "550e8400-e29b-41d4-a716-446655440000",
    );
    expect(readWaiting.text).not.toContain("https://example.test/logs/123");

    const readFailed = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_read_thread",
      { threadId: "thread-4" },
    );
    expect(readFailed.isError).toBe(false);
    expect(readFailed.text).not.toContain("at runLint");
    expect(readFailed.text).not.toContain("/workspace/gamma-cli/src/cli.ts");

    const prs = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_pull_requests",
      { threadId: "thread-1" },
    );
    expect(prs.isError).toBe(false);
    expect(prs.text).toContain("42");
    expect(prs.text).toContain("Fix login redirect validation");

    const prDetail = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_pull_requests",
      { number: 42, includeCiLogs: true },
    );
    expect(prDetail.isError).toBe(false);
    expect(prDetail.text).toContain("lint");
    expect(prDetail.text).not.toContain("at lintFile");

    const sent = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_send_message",
      {
        threadId: "thread-3",
        message: "Run the login checks next.",
        mode: "steer",
      },
    );
    expect(sent.isError).toBe(false);
    expect(sent.text.toLowerCase()).toContain("steer");

    const rejectedRestartRes = await postMcpRpc(server.url, "tools/call", {
      token: tokens.accessToken,
      params: {
        name: "t3_send_message",
        arguments: {
          threadId: "thread-3",
          message: "Restart this thread.",
          mode: "restart",
        },
      },
    });
    expect(rejectedRestartRes.status).toBe(200);
    const rejectedRestartPayload = (await rejectedRestartRes.json()) as {
      error?: { code: number; message: string };
      result?: { isError?: boolean };
    };
    expect(
      rejectedRestartPayload.error !== undefined ||
        Boolean(rejectedRestartPayload.result?.isError),
    ).toBe(true);

    const answered = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_answer_question",
      {
        threadId: "thread-1",
        requestId: "req-1",
        answers: { "q-cookie": "Yes" },
      },
    );
    expect(answered.isError).toBe(false);
    expect(answered.text.toLowerCase()).toContain("answer");

    const launched = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_launch_thread",
      {
        projectId: "proj-alpha",
        message: "Audit cache headers",
      },
    );
    expect(launched.isError).toBe(false);
    expect(launched.text).toContain("Audit cache headers");

    const organized = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_organize_thread",
      {
        threadId: "thread-5",
        action: "settle",
      },
    );
    expect(organized.isError).toBe(false);
    expect(organized.text.toLowerCase()).toContain("settl");

    const prAction = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_pr_action",
      {
        action: "rerun_ci",
        number: 42,
        check: "lint",
      },
    );
    expect(prAction.isError).toBe(false);
    expect(prAction.text.toLowerCase()).toContain("rerun");

    const mergedPr = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_merge_pull_request",
      {
        number: 42,
        repository: "example/alpha-app",
      },
    );
    expect(mergedPr.isError).toBe(false);
    expect(mergedPr.text).toContain("#42");
    expect(mergedPr.text.toLowerCase()).toContain("squash");
    expect(mockT3.calls.at(-1)).toMatchObject({
      name: "pull_request_merge",
      arguments: {
        number: 42,
        repository: "example/alpha-app",
        expectedHeadSha: "abc1234",
        method: "squash",
      },
    });

    const interrupted = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_interrupt_thread",
      {
        threadId: "thread-3",
        reason: "Wait for review first",
      },
    );
    expect(interrupted.isError).toBe(false);
    expect(interrupted.text.toLowerCase()).toContain("interrupt");
    expect(mockT3.calls.at(-1)?.name).toBe("t3_thread_interrupt");

    const restarted = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_interrupt_thread",
      {
        threadId: "thread-3",
        message: "Restart and check login redirects first.",
      },
    );
    expect(restarted.isError).toBe(false);
    expect(restarted.text.toLowerCase()).toContain("restart");
    expect(mockT3.calls.at(-1)).toMatchObject({
      name: "t3_thread_send",
      arguments: {
        threadId: "thread-3",
        message: "Restart and check login redirects first.",
        mode: "restart",
      },
    });

    // Verify local T3 admin token mint path ran once across all tool calls
    expect(mockT3.authMintCount).toBe(1);

    // 8. Refresh token rotation and replay revocation
    const refreshRes = await fetch(`${server.url}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
        client_id: tokens.clientId,
        resource: RESOURCE_URL,
      }).toString(),
    });
    expect(refreshRes.status).toBe(200);
    const rotated = (await refreshRes.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(rotated.access_token).toBeTruthy();
    expect(rotated.refresh_token).toBeTruthy();
    expect(rotated.refresh_token).not.toBe(tokens.refreshToken);

    const rotatedWorksRes = await postMcpRpc(server.url, "tools/list", {
      token: rotated.access_token,
    });
    expect(rotatedWorksRes.status).toBe(200);

    // Replay the already-rotated refresh token
    const replayRes = await fetch(`${server.url}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
        client_id: tokens.clientId,
        resource: RESOURCE_URL,
      }).toString(),
    });
    expect(replayRes.status).toBe(400);
    await expect(replayRes.json()).resolves.toMatchObject({
      error: "invalid_grant",
    });

    // Newly issued access token in the same family must now fail on /mcp
    const revokedRes = await postMcpRpc(server.url, "tools/list", {
      token: rotated.access_token,
    });
    expect(revokedRes.status).toBe(401);
  });

  it("rejects expired tokens and wrong-audience tokens on /mcp with 401", async () => {
    const mockT3 = await startMockT3Server();
    trackClose(() => mockT3.close());

    const configDir = await makeTempDir("t3-remote-mcp-auth-checks-");
    let nowMs = 1_750_000_000_000;
    const config: AppConfig = {
      ...makeBaseConfig(configDir, mockT3.mcpUrl),
      t3McpToken: mockT3.directMcpToken,
      accessTokenTtlSeconds: 60,
    };

    const oauth = createOAuthServer(config, { now: () => nowMs });
    trackClose(() => oauth.close());

    const credentials = new T3CredentialManager({
      t3McpUrl: config.t3McpUrl,
      configDir: config.configDir,
      t3McpToken: config.t3McpToken,
    });
    trackClose(() => credentials.close());

    const t3Client = new T3McpClient({
      t3McpUrl: config.t3McpUrl,
      credentials,
    });
    trackClose(() => t3Client.close());

    const mcp = createMcpBridge({ backend: t3Client });
    trackClose(() => mcp.close());

    const app = createApp({ config, oauth, mcp });
    const httpServer = await new Promise<ReturnType<typeof app.listen>>(
      (resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
      },
    );
    trackClose(
      () =>
        new Promise<void>((resolve, reject) => {
          httpServer.closeIdleConnections();
          httpServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
    const tokens = await completeOAuthHandshake({
      baseUrl,
      passphrase: OWNER_PASSPHRASE,
    });

    // Advance past token expiry
    nowMs += 61_000;
    const expiredRes = await postMcpRpc(baseUrl, "tools/list", {
      token: tokens.accessToken,
    });
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.headers.get("www-authenticate")).toContain(
      `resource_metadata="${RESOURCE_METADATA_URL}"`,
    );

    // Wrong-audience token rejected by requireBearerAuth expectedResource check
    const foreignAudienceOAuth: OAuthServerModule = {
      router: oauth.router,
      verifier: {
        async verifyAccessToken(token: string) {
          return {
            token,
            clientId: "foreign-client",
            scopes: ["t3"],
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
            resource: new URL("https://other.example.test/mcp"),
          };
        },
      },
      async close() {},
    };

    const wrongAudienceApp = createApp({
      config,
      oauth: foreignAudienceOAuth,
      mcp,
    });
    const wrongAudServer = await new Promise<
      ReturnType<typeof wrongAudienceApp.listen>
    >((resolve) => {
      const s = wrongAudienceApp.listen(0, "127.0.0.1", () => resolve(s));
    });
    trackClose(
      () =>
        new Promise<void>((resolve, reject) => {
          wrongAudServer.closeIdleConnections();
          wrongAudServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    const wrongAudUrl = `http://127.0.0.1:${(wrongAudServer.address() as AddressInfo).port}`;
    const wrongAudRes = await postMcpRpc(wrongAudUrl, "tools/list", {
      token: "token-for-other-server",
    });
    expect(wrongAudRes.status).toBe(401);
    expect(wrongAudRes.headers.get("www-authenticate")).toContain(
      `resource_metadata="${RESOURCE_METADATA_URL}"`,
    );
  });

  it("closes idempotently with no leaked handles", async () => {
    const mockT3 = await startMockT3Server();
    trackClose(() => mockT3.close());

    const configDir = await makeTempDir("t3-remote-mcp-close-");
    await saveStoredConfig(configDir, {
      publicOrigin: PUBLIC_ORIGIN,
      listenHost: "127.0.0.1",
      listenPort: 0,
      t3McpUrl: mockT3.mcpUrl,
      t3McpToken: mockT3.directMcpToken,
      ownerSecretHash: hashOwnerSecret(OWNER_PASSPHRASE),
    });

    const baselineServers = process
      .getActiveResourcesInfo()
      .filter((name) => name === "TCPServerWrap").length;

    const server = await startServer({ configDir, env: {} });
    const res = await fetch(`${server.url}/health`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ status: "ok" });

    await server.close();
    await server.close();

    // Allow libuv to finish closing the detached TCPServerWrap handle.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const afterServers = process
      .getActiveResourcesInfo()
      .filter((name) => name === "TCPServerWrap").length;
    expect(afterServers).toBe(baselineServers);

    await expect(fetch(`${server.url}/health`)).rejects.toThrow();
  });

  it("runs the built CLI --help and shuts down start cleanly on SIGTERM", async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      DIST_BIN,
      "--help",
    ]);
    expect(stderr).toBe("");
    expect(stdout).toContain("node dist/bin.js");
    expect(stdout).toContain("setup");
    expect(stdout).toContain("start");
    expect(stdout).toContain("doctor");

    const mockT3 = await startMockT3Server();
    trackClose(() => mockT3.close());

    const configDir = await makeTempDir("t3-remote-mcp-cli-start-");
    await saveStoredConfig(configDir, {
      publicOrigin: PUBLIC_ORIGIN,
      listenHost: "127.0.0.1",
      listenPort: 0,
      t3McpUrl: mockT3.mcpUrl,
      t3McpToken: mockT3.directMcpToken,
      ownerSecretHash: hashOwnerSecret(OWNER_PASSPHRASE),
    });

    const child = spawn(process.execPath, [DIST_BIN, "start"], {
      env: {
        ...process.env,
        T3_REMOTE_MCP_CONFIG_DIR: configDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let out = "";
    let errOut = "";
    const listeningUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Timed out waiting for CLI start output:\n${out}\n${errOut}`));
      }, 10_000);

      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        const match = out.match(/Bridge listening on (http:\/\/[^\s]+)/);
        if (match?.[1] && out.includes(`Connector URL: ${RESOURCE_URL}`)) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        errOut += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(
          new Error(
            `CLI start exited early with code ${String(code)}:\n${out}\n${errOut}`,
          ),
        );
      });
    });

    const healthRes = await fetch(`${listeningUrl}/health`);
    expect(healthRes.status).toBe(200);
    await expect(healthRes.json()).resolves.toMatchObject({ status: "ok" });

    const exitResult = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("CLI start did not exit cleanly after SIGTERM."));
      }, 5_000);

      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });

      child.kill("SIGTERM");
    });

    expect(exitResult.code).toBe(0);
    expect(exitResult.signal).toBeNull();
  }, 15_000);

  it("answers unhandled parser and route errors with generic JSON and no internals", async () => {
    const mockT3 = await startMockT3Server();
    trackClose(() => mockT3.close());

    const configDir = await makeTempDir("t3-remote-mcp-errors-");
    await saveStoredConfig(configDir, {
      publicOrigin: PUBLIC_ORIGIN,
      listenHost: "127.0.0.1",
      listenPort: 0,
      t3McpUrl: mockT3.mcpUrl,
      t3McpToken: mockT3.directMcpToken,
      ownerSecretHash: hashOwnerSecret(OWNER_PASSPHRASE),
    });

    const server = await startServer({ configDir, env: {} });
    trackClose(() => server.close());

    const tokens = await completeOAuthHandshake({
      baseUrl: server.url,
      passphrase: OWNER_PASSPHRASE,
    });

    const assertNoInternals = (bodyText: string, extraForbidden: string[] = []) => {
      expect(bodyText).not.toContain("node_modules");
      expect(bodyText).not.toContain(REPO_ROOT);
      expect(bodyText).not.toContain(os.homedir());
      expect(bodyText).not.toMatch(/\bat\s+\S+\s+\(/);
      expect(bodyText).not.toContain("PayloadTooLargeError");
      expect(bodyText).not.toContain("UnsupportedMediaTypeError");
      expect(bodyText).not.toContain("incorrect header check");
      for (const fragment of extraForbidden) {
        expect(bodyText).not.toContain(fragment);
      }
    };

    const expectGenericJsonError = async (
      res: Response,
      expectedStatus: number,
      expectedError: string,
      extraForbidden: string[] = [],
    ) => {
      expect(res.status).toBe(expectedStatus);
      const text = await res.text();
      assertNoInternals(text, extraForbidden);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(JSON.parse(text)).toEqual({ error: expectedError });
    };

    const oversizedJson = JSON.stringify({ pad: "a".repeat(20 * 1024) });
    const oversizedForm = `a=${"x".repeat(20 * 1024)}`;
    const tooManyParamsForm = Array.from(
      { length: 1001 },
      (_, idx) => `p${idx}=1`,
    ).join("&");
    const oversizedMcpJson = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { pad: "b".repeat(2 * 1024 * 1024) },
    });

    // Unauthenticated OAuth body parser errors
    await expectGenericJsonError(
      await fetch(`${server.url}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: oversizedJson,
      }),
      413,
      "Payload Too Large",
    );

    await expectGenericJsonError(
      await fetch(`${server.url}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=foo" },
        body: "{}",
      }),
      415,
      "Unsupported Media Type",
    );

    await expectGenericJsonError(
      await fetch(`${server.url}/oauth/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Encoding": "bogus",
        },
        body: "{}",
      }),
      415,
      "Unsupported Media Type",
    );

    await expectGenericJsonError(
      await fetch(`${server.url}/oauth/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
        },
        body: "not-a-gzip-payload",
      }),
      400,
      "Bad Request",
    );

    await expectGenericJsonError(
      await fetch(`${server.url}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: oversizedForm,
      }),
      413,
      "Payload Too Large",
    );

    await expectGenericJsonError(
      await fetch(`${server.url}/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=foo",
        },
        body: "grant_type=refresh_token",
      }),
      415,
      "Unsupported Media Type",
    );

    await expectGenericJsonError(
      await fetch(`${server.url}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: tooManyParamsForm,
      }),
      413,
      "Payload Too Large",
    );

    await expectGenericJsonError(
      await fetch(`${server.url}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: oversizedForm,
      }),
      413,
      "Payload Too Large",
    );

    await expectGenericJsonError(
      await fetch(`${server.url}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=foo",
        },
        body: "approval_id=sample",
      }),
      415,
      "Unsupported Media Type",
    );

    // Authenticated /mcp body parser errors
    await expectGenericJsonError(
      await fetch(`${server.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokens.accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: oversizedMcpJson,
      }),
      413,
      "Payload Too Large",
    );

    await expectGenericJsonError(
      await fetch(`${server.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokens.accessToken}`,
          "Content-Type": "application/json; charset=foo",
          Accept: "application/json, text/event-stream",
        },
        body: "{}",
      }),
      415,
      "Unsupported Media Type",
    );

    // Malformed JSON handlers return protocol-specific 400 responses
    const badOAuthJsonRes = await fetch(`${server.url}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad-json",
    });
    expect(badOAuthJsonRes.status).toBe(400);
    await expect(badOAuthJsonRes.json()).resolves.toEqual({
      error: "invalid_client_metadata",
      error_description: "Malformed JSON request body.",
    });

    const badMcpJsonRes = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: "{bad-json",
    });
    expect(badMcpJsonRes.status).toBe(400);
    await expect(badMcpJsonRes.json()).resolves.toEqual({
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error" },
      id: null,
    });

    // Unknown path returns 404 without internals
    const notFoundRes = await fetch(`${server.url}/unknown-endpoint`);
    expect(notFoundRes.status).toBe(404);
    assertNoInternals(await notFoundRes.text());

    // Corrupted OAuth store causes an async rejection inside GET /authorize
    const corruptConfigDir = await makeTempDir("t3-remote-mcp-corrupt-store-");
    await saveStoredConfig(corruptConfigDir, {
      publicOrigin: PUBLIC_ORIGIN,
      listenHost: "127.0.0.1",
      listenPort: 0,
      t3McpUrl: mockT3.mcpUrl,
      t3McpToken: mockT3.directMcpToken,
      ownerSecretHash: hashOwnerSecret(OWNER_PASSPHRASE),
    });
    await writeFile(
      path.join(corruptConfigDir, "oauth-store.json"),
      "{corrupt-json",
      "utf8",
    );
    const corruptServer = await startServer({
      configDir: corruptConfigDir,
      env: {},
    });
    trackClose(() => corruptServer.close());

    await expectGenericJsonError(
      await fetch(
        `${corruptServer.url}/authorize?client_id=sample&redirect_uri=${encodeURIComponent(CLAUDE_CALLBACK)}`,
      ),
      500,
      "Internal Server Error",
      [corruptConfigDir, "oauth-store.json", "Failed to parse OAuth store"],
    );

    // Synchronous throw and rejected async handler on a mounted router
    const faultRouter = express.Router();
    faultRouter.get("/sync-fault", () => {
      throw new Error("secret internal path /srv/private/state.db");
    });
    faultRouter.get("/async-fault", async () => {
      const err = Object.assign(
        new Error("upstream failure at /var/internal/socket"),
        { status: 502 },
      );
      throw err;
    });
    const faultApp = createApp({
      config: makeBaseConfig(configDir, mockT3.mcpUrl),
      oauth: {
        router: faultRouter,
        verifier: {
          async verifyAccessToken() {
            throw new Error("not used");
          },
        },
        async close() {},
      },
    });
    const faultServer = await new Promise<ReturnType<typeof faultApp.listen>>(
      (resolve) => {
        const s = faultApp.listen(0, "127.0.0.1", () => resolve(s));
      },
    );
    trackClose(
      () =>
        new Promise<void>((resolve, reject) => {
          faultServer.closeIdleConnections();
          faultServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );
    const faultUrl = `http://127.0.0.1:${(faultServer.address() as AddressInfo).port}`;

    await expectGenericJsonError(
      await fetch(`${faultUrl}/sync-fault`),
      500,
      "Internal Server Error",
      ["/srv/private/state.db", "secret internal path"],
    );

    await expectGenericJsonError(
      await fetch(`${faultUrl}/async-fault`),
      500,
      "Internal Server Error",
      ["/var/internal/socket", "upstream failure"],
    );
  });

  it("executes all action tools in one call from spoken names through the authenticated MCP server", async () => {
    const mockT3 = await startMockT3Server();
    trackClose(() => mockT3.close());

    const configDir = await makeTempDir("t3-remote-mcp-e2e-names-");
    await saveStoredConfig(configDir, {
      publicOrigin: PUBLIC_ORIGIN,
      listenHost: "127.0.0.1",
      listenPort: 0,
      t3McpUrl: mockT3.mcpUrl,
      t3McpToken: mockT3.directMcpToken,
      ownerSecretHash: hashOwnerSecret(OWNER_PASSPHRASE),
    });

    const server = await startServer({ configDir, env: {} });
    trackClose(() => server.close());

    const tokens = await completeOAuthHandshake({
      baseUrl: server.url,
      passphrase: OWNER_PASSPHRASE,
    });

    const sent = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_send_message",
      {
        thread: "Add dark mode",
        message: "Run the visual checks next.",
      },
    );
    expect(sent.isError).toBe(false);
    expect(sent.text).toContain('"Add dark mode"');
    expect(mockT3.calls.at(-1)).toMatchObject({
      name: "t3_thread_send",
      arguments: { threadId: "thread-3", message: "Run the visual checks next." },
    });

    const launched = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_launch_thread",
      {
        project: "Alpha App",
        message: "Add billing webhook test",
      },
    );
    expect(launched.isError).toBe(false);
    expect(launched.text).toContain("Alpha App");
    expect(launched.text).toContain("Add billing webhook test");
    expect(mockT3.calls.at(-1)).toMatchObject({
      name: "t3_thread_launch",
      arguments: { projectId: "proj-alpha" },
    });

    const organized = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_organize_thread",
      {
        thread: "Add health check",
        action: "settle",
      },
    );
    expect(organized.isError).toBe(false);
    expect(organized.text).toContain('"Add health check"');
    expect(mockT3.calls.at(-1)).toMatchObject({
      name: "t3_thread_organize",
      arguments: { threadId: "thread-5", action: "settle" },
    });

    const interrupted = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_interrupt_thread",
      {
        thread: "Add dark mode",
        reason: "Hold for review",
      },
    );
    expect(interrupted.isError).toBe(false);
    expect(interrupted.text).toContain('"Add dark mode"');
    expect(mockT3.calls.at(-1)).toMatchObject({
      name: "t3_thread_interrupt",
      arguments: { threadId: "thread-3", reason: "Hold for review" },
    });

    const prAction = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_pr_action",
      {
        action: "rerun_ci",
        thread: "Fix login redirect",
        check: "lint",
      },
    );
    expect(prAction.isError).toBe(false);
    expect(prAction.text).toContain("PR #42");
    expect(prAction.text).toContain('for "Fix login redirect"');
    expect(mockT3.calls.at(-1)).toMatchObject({
      name: "ci_rerun",
      arguments: { number: 42, repository: "example/alpha-app", check: "lint" },
    });

    const merged = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_merge_pull_request",
      {
        thread: "Fix login redirect",
      },
    );
    expect(merged.isError).toBe(false);
    expect(merged.text).toContain('PR #42 "Fix login redirect validation"');
    expect(merged.text).toContain('on "Fix login redirect"');
    expect(merged.text).not.toContain("https://");
    expect(mockT3.calls.at(-1)).toMatchObject({
      name: "pull_request_merge",
      arguments: {
        number: 42,
        repository: "example/alpha-app",
        expectedHeadSha: "abc1234",
        method: "squash",
      },
    });
  });

  it("answers a pending question in one follow-up call from default t3_brief output", async () => {
    const mockT3 = await startMockT3Server();
    trackClose(() => mockT3.close());

    const configDir = await makeTempDir("t3-remote-mcp-e2e-brief-answer-");
    await saveStoredConfig(configDir, {
      publicOrigin: PUBLIC_ORIGIN,
      listenHost: "127.0.0.1",
      listenPort: 0,
      t3McpUrl: mockT3.mcpUrl,
      t3McpToken: mockT3.directMcpToken,
      ownerSecretHash: hashOwnerSecret(OWNER_PASSPHRASE),
    });

    const server = await startServer({ configDir, env: {} });
    trackClose(() => server.close());

    const tokens = await completeOAuthHandshake({
      baseUrl: server.url,
      passphrase: OWNER_PASSPHRASE,
    });

    const brief = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_brief",
      {},
    );
    expect(brief.isError).toBe(false);
    const [briefSpoken, briefRefs = ""] = brief.text.split(
      "\n\n[Refs - do not read aloud]\n",
    );
    expect(briefSpoken).toContain("1 thread needs attention");
    expect(briefSpoken).toContain("Fix login redirect");
    expect(briefSpoken).toContain("Keep cookie fallback?");
    const needsSection = briefSpoken.split("Running:")[0] ?? "";
    expect(needsSection).not.toContain("Schema migration");

    // Sub-case 1: answer in one spoken auto-target call with option number.
    const spokenAnswer = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_answer_question",
      { answer: "1" },
    );
    expect(spokenAnswer.isError).toBe(false);
    const [spokenConfirm, spokenRefs = ""] = spokenAnswer.text.split(
      "\n\n[Refs - do not read aloud]\n",
    );
    expect(spokenConfirm).toBe(
      'Answered "Keep cookie fallback?" with "Yes" on "Fix login redirect".',
    );
    expect(spokenRefs).toContain("- threadId=thread-1 requestId=req-1");
    expect(mockT3.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        threadId: "thread-1",
        requestId: "req-1",
        answers: { "q-cookie": "Yes" },
      },
    });

    // Sub-case 2: parse threadId, requestId, and questionId directly from t3_brief refs and answer in one call.
    const questionRefMatch = briefRefs.match(
      /^- question:\s+threadId=(\S+)\s+requestId=(\S+)\s+questionId=(\S+)/m,
    );
    expect(questionRefMatch).not.toBeNull();
    const parsedThreadId = questionRefMatch?.[1] ?? "";
    const parsedRequestId = questionRefMatch?.[2] ?? "";
    const parsedQuestionId = questionRefMatch?.[3] ?? "";

    const callsBeforeExplicit = mockT3.calls.length;
    const explicitAnswer = await callMcpTool(
      server.url,
      tokens.accessToken,
      "t3_answer_question",
      {
        threadId: parsedThreadId,
        requestId: parsedRequestId,
        answers: { [parsedQuestionId]: "No" },
      },
    );
    expect(explicitAnswer.isError).toBe(false);
    const explicitCalls = mockT3.calls.slice(callsBeforeExplicit);
    expect(explicitCalls).toHaveLength(1);
    expect(explicitCalls[0]).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        threadId: "thread-1",
        requestId: "req-1",
        answers: { "q-cookie": "No" },
      },
    });
  });
});
