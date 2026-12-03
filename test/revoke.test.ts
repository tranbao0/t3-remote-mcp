import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { runCli, type PromptIO } from "../src/cli/index.js";
import {
  DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  DEFAULT_AUTH_RATE_LIMIT_MAX,
  DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
  DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
  canonicalResourceUrl,
  configFilePath,
  hashOwnerSecret,
  saveStoredConfig,
} from "../src/config.js";
import type {
  AppConfig,
  McpBridgeModule,
  OAuthServerModule,
  StartServerFn,
} from "../src/contracts.js";
import { OAuthStore, createOAuthServer } from "../src/oauth/index.js";

const TEST_ORIGIN = "https://bridge.example.test";
const TEST_RESOURCE = canonicalResourceUrl(TEST_ORIGIN);
const TEST_OWNER_SECRET = "correct-horse-battery-staple";
const TEST_OWNER_SECRET_HASH = hashOwnerSecret(TEST_OWNER_SECRET);
const CALLBACK_URI = "https://client.example.test/callback";

interface RevokeHarness {
  baseUrl: string;
  configDir: string;
  config: AppConfig;
  oauth: OAuthServerModule;
  advanceTime(ms: number): void;
  close(): Promise<void>;
}

const activeHarnesses: RevokeHarness[] = [];
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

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
    throw new Error(`Could not find approval_id in HTML:\n${html}`);
  }
  return match[1];
}

function createMockPromptIO(): { io: PromptIO; lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    io: {
      async ask() {
        return "";
      },
      async confirm() {
        return false;
      },
      write(line: string) {
        lines.push(line);
      },
      close() {},
    },
  };
}

async function createRevokeHarness(options?: {
  configDir?: string;
}): Promise<RevokeHarness> {
  const configDir =
    options?.configDir ?? (await makeTempDir("t3-remote-mcp-revoke-"));
  let currentTimeMs = Date.now();

  const config: AppConfig = {
    configDir,
    publicOrigin: TEST_ORIGIN,
    resourceUrl: TEST_RESOURCE,
    listenHost: "127.0.0.1",
    listenPort: 0,
    t3McpUrl: "http://127.0.0.1:4124/mcp",
    t3McpToken: "t3-test-token",
    ownerSecretHash: TEST_OWNER_SECRET_HASH,
    accessTokenTtlSeconds: DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlSeconds: DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
    authRateLimitMaxAttempts: DEFAULT_AUTH_RATE_LIMIT_MAX,
    authRateLimitWindowMs: DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
  };

  const oauth = createOAuthServer(config, { now: () => currentTimeMs });
  const mcp: McpBridgeModule = {
    handleRequest: (_req, res) => {
      res.status(200).json({ jsonrpc: "2.0", result: { ok: true }, id: 1 });
    },
    close: async () => undefined,
  };
  const app = createApp({ config, oauth, mcp });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  const address = server.address() as AddressInfo;

  const harness: RevokeHarness = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    configDir,
    config,
    oauth,
    advanceTime(ms: number) {
      currentTimeMs += ms;
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await oauth.close();
    },
  };

  activeHarnesses.push(harness);
  return harness;
}

async function issueGrant(
  harness: RevokeHarness,
  clientName = "Test Client",
): Promise<{
  clientId: string;
  accessToken: string;
  refreshToken: string;
}> {
  const regRes = await fetch(`${harness.baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [CALLBACK_URI],
    }),
  });
  expect(regRes.status).toBe(201);
  const regBody = (await regRes.json()) as { client_id: string };

  const { verifier, challenge } = generatePkcePair();
  const getAuth = await fetch(
    `${harness.baseUrl}/authorize?${new URLSearchParams({
      client_id: regBody.client_id,
      redirect_uri: CALLBACK_URI,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "state-1",
      resource: TEST_RESOURCE,
    }).toString()}`,
  );
  expect(getAuth.status).toBe(200);
  const approvalId = extractApprovalId(await getAuth.text());

  const postAuth = await fetch(`${harness.baseUrl}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      approval_id: approvalId,
      action: "approve",
      owner_secret: TEST_OWNER_SECRET,
    }).toString(),
    redirect: "manual",
  });
  expect(postAuth.status).toBe(302);
  const code = new URL(postAuth.headers.get("location")!).searchParams.get(
    "code",
  );
  expect(code).toBeTruthy();

  const tokenRes = await fetch(`${harness.baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      client_id: regBody.client_id,
      redirect_uri: CALLBACK_URI,
      code_verifier: verifier,
      resource: TEST_RESOURCE,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as {
    access_token: string;
    refresh_token: string;
  };
  return {
    clientId: regBody.client_id,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
  };
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("OAuth token revocation (POST /oauth/revoke)", () => {
  it("advertises revocation_endpoint and ends access and refresh tokens when revoking over HTTP", async () => {
    const harness = await createRevokeHarness();

    const metaRes = await fetch(
      `${harness.baseUrl}/.well-known/oauth-authorization-server`,
    );
    expect(metaRes.status).toBe(200);
    await expect(metaRes.json()).resolves.toMatchObject({
      revocation_endpoint: `${TEST_ORIGIN}/oauth/revoke`,
      revocation_endpoint_auth_methods_supported: ["none"],
    });

    const grant = await issueGrant(harness);

    // Token works on /mcp before revocation.
    const beforeMcp = await fetch(`${harness.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${grant.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
    });
    expect(beforeMcp.status).toBe(200);

    // Revoke refresh token; RFC 7009 returns 200 and ends the whole grant.
    const revokeRes = await fetch(`${harness.baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: grant.refreshToken,
        token_type_hint: "refresh_token",
        client_id: grant.clientId,
      }).toString(),
    });
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.headers.get("cache-control")).toBe("no-store");

    // Access token immediately gets 401 on /mcp.
    const afterMcp = await fetch(`${harness.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${grant.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 2 }),
    });
    expect(afterMcp.status).toBe(401);

    // Refresh token also fails.
    const refreshRes = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: grant.refreshToken,
        client_id: grant.clientId,
      }).toString(),
    });
    expect(refreshRes.status).toBe(400);
    await expect(refreshRes.json()).resolves.toMatchObject({
      error: "invalid_grant",
    });

    // Re-revoking an already revoked token or unknown token returns 200.
    const repeatRes = await fetch(`${harness.baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: grant.refreshToken,
        client_id: grant.clientId,
      }).toString(),
    });
    expect(repeatRes.status).toBe(200);

    const unknownRes = await fetch(`${harness.baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "does-not-exist",
        token_type_hint: "unknown_hint_value",
        client_id: grant.clientId,
      }).toString(),
    });
    expect(unknownRes.status).toBe(200);
  });

  it("revokes the whole grant when revoking an access token and prevents cross-client revocation", async () => {
    const harness = await createRevokeHarness();
    const grantA = await issueGrant(harness, "Client A");
    const grantB = await issueGrant(harness, "Client B");

    // Client B cannot revoke Client A's token.
    const crossRes = await fetch(`${harness.baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: grantA.accessToken,
        token_type_hint: "access_token",
        client_id: grantB.clientId,
      }).toString(),
    });
    expect(crossRes.status).toBe(200);

    const stillValidMcp = await fetch(`${harness.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${grantA.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
    });
    expect(stillValidMcp.status).toBe(200);

    // Client A revokes its access token with a mismatched hint; RFC 7009 extends search across types.
    const ownRes = await fetch(`${harness.baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: grantA.accessToken,
        token_type_hint: "refresh_token",
        client_id: grantA.clientId,
      }).toString(),
    });
    expect(ownRes.status).toBe(200);

    const rejectedMcp = await fetch(`${harness.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${grantA.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 2 }),
    });
    expect(rejectedMcp.status).toBe(401);

    const rejectedRefresh = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: grantA.refreshToken,
        client_id: grantA.clientId,
      }).toString(),
    });
    expect(rejectedRefresh.status).toBe(400);
  });

  it("returns RFC 7009 error responses for missing parameters or unknown clients", async () => {
    const harness = await createRevokeHarness();
    const grant = await issueGrant(harness);

    const missingToken = await fetch(`${harness.baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: grant.clientId }).toString(),
    });
    expect(missingToken.status).toBe(400);
    await expect(missingToken.json()).resolves.toMatchObject({
      error: "invalid_request",
    });

    const missingClient = await fetch(`${harness.baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: grant.accessToken }).toString(),
    });
    expect(missingClient.status).toBe(400);
    await expect(missingClient.json()).resolves.toMatchObject({
      error: "invalid_request",
    });

    const unknownClient = await fetch(`${harness.baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: grant.accessToken,
        client_id: "unknown-client-id",
      }).toString(),
    });
    expect(unknownClient.status).toBe(400);
    await expect(unknownClient.json()).resolves.toMatchObject({
      error: "invalid_client",
    });
  });

  it("shows plain expired approval text with no internal details", async () => {
    const harness = await createRevokeHarness();
    const regRes = await fetch(`${harness.baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Test Client",
        redirect_uris: [CALLBACK_URI],
      }),
    });
    const regBody = (await regRes.json()) as { client_id: string };
    const { challenge } = generatePkcePair();

    const getAuth = await fetch(
      `${harness.baseUrl}/authorize?${new URLSearchParams({
        client_id: regBody.client_id,
        redirect_uri: CALLBACK_URI,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString()}`,
    );
    const approvalId = extractApprovalId(await getAuth.text());
    harness.advanceTime(6 * 60 * 1000);

    const expiredPost = await fetch(`${harness.baseUrl}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        approval_id: approvalId,
        action: "approve",
        owner_secret: TEST_OWNER_SECRET,
      }).toString(),
      redirect: "manual",
    });
    expect(expiredPost.status).toBe(400);
    const html = await expiredPost.text();
    expect(html).toContain(
      "This approval expired. Return to Claude and reconnect.",
    );
    expect(html).not.toContain(approvalId);
    expect(html).not.toContain(regBody.client_id);
  });
});

describe("Cross-process OAuthStore revocation and revoke CLI", () => {
  it("immediately rejects tokens on a live store after another store instance clears grants and does not write removed grants back", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-live-revoke-");
    const bridgeStore = new OAuthStore(configDir, {
      ownerSecretHash: TEST_OWNER_SECRET_HASH,
    });
    const cliStore = new OAuthStore(configDir, {
      ownerSecretHash: TEST_OWNER_SECRET_HASH,
    });

    await bridgeStore.saveApprovedClient({
      clientId: "client-old",
      clientName: "Old Client",
      redirectUris: [CALLBACK_URI],
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
      issuedAt: 1_750_000_000,
    });
    const oldTokens = await bridgeStore.issueTokenPair({
      clientId: "client-old",
      resource: TEST_RESOURCE,
      scopes: ["t3"],
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 86400,
    });
    expect(await bridgeStore.verifyAccessToken(oldTokens.accessToken)).not.toBeNull();

    // Second store instance (CLI) clears all stored grants while bridgeStore is live.
    const removed = await cliStore.clearAllGrants();
    expect(removed).toEqual({ clients: 1, accessTokens: 1, refreshTokens: 1 });

    // Live bridgeStore immediately rejects old access token and old refresh token.
    expect(await bridgeStore.verifyAccessToken(oldTokens.accessToken)).toBeNull();
    const refreshResult = await bridgeStore.rotateRefreshToken({
      refreshToken: oldTokens.refreshToken,
      clientId: "client-old",
      publicOrigin: TEST_ORIGIN,
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 86400,
    });
    expect(refreshResult.ok).toBe(false);
    expect(await bridgeStore.getClient("client-old")).toBeNull();

    // A later save from the live bridgeStore must not restore the removed grants.
    await bridgeStore.saveApprovedClient({
      clientId: "client-new",
      clientName: "New Client",
      redirectUris: [CALLBACK_URI],
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
      issuedAt: 1_750_000_010,
    });

    const freshStore = new OAuthStore(configDir, {
      ownerSecretHash: TEST_OWNER_SECRET_HASH,
    });
    expect(await freshStore.getClient("client-old")).toBeNull();
    expect(await freshStore.verifyAccessToken(oldTokens.accessToken)).toBeNull();
    expect(await freshStore.getClient("client-new")).not.toBeNull();

    await bridgeStore.close();
    await cliStore.close();
    await freshStore.close();
  });

  it("runs t3-remote-mcp revoke to clear stored grants on a live bridge while keeping config and passphrase unchanged", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-cli-revoke-");
    await saveStoredConfig(configDir, {
      publicOrigin: TEST_ORIGIN,
      t3McpUrl: "http://127.0.0.1:4124/mcp",
      t3McpToken: "t3-test-token",
      ownerSecretHash: TEST_OWNER_SECRET_HASH,
    });
    const configBefore = await readFile(configFilePath(configDir), "utf8");

    const harness = await createRevokeHarness({ configDir });
    const grant = await issueGrant(harness);

    const beforeMcp = await fetch(`${harness.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${grant.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
    });
    expect(beforeMcp.status).toBe(200);

    const prompt = createMockPromptIO();
    const startServer: StartServerFn = vi.fn();
    const exitCode = await runCli(["revoke"], {
      startServer,
      io: prompt.io,
      configDir,
      env: {},
    });
    expect(exitCode).toBe(0);
    expect(prompt.lines.length).toBeGreaterThanOrEqual(2);
    expect(prompt.lines.join("\n")).toContain("1 client");
    expect(prompt.lines.join("\n")).toContain("Claude");

    // Config file and passphrase are untouched.
    const configAfter = await readFile(configFilePath(configDir), "utf8");
    expect(configAfter).toBe(configBefore);

    // Live bridge immediately rejects the revoked token without restart.
    const afterMcp = await fetch(`${harness.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${grant.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 2 }),
    });
    expect(afterMcp.status).toBe(401);
  });
});
