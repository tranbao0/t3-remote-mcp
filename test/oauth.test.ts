import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  DEFAULT_AUTH_RATE_LIMIT_MAX,
  DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
  DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
  canonicalResourceUrl,
  hashOwnerSecret,
} from "../src/config.js";
import type { AppConfig, OAuthServerModule } from "../src/contracts.js";
import {
  AuthRateLimiter,
  OAuthStore,
  createOAuthServer,
} from "../src/oauth/index.js";

const TEST_ORIGIN = "https://bridge.example.test";
const TEST_RESOURCE = canonicalResourceUrl(TEST_ORIGIN);
const TEST_OWNER_SECRET = "correct-horse-battery-staple";
const TEST_OWNER_SECRET_HASH = hashOwnerSecret(TEST_OWNER_SECRET);
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

interface TestHarness {
  baseUrl: string;
  configDir: string;
  config: AppConfig;
  oauth: OAuthServerModule;
  advanceTime(ms: number): void;
  close(): Promise<void>;
}

const activeHarnesses: TestHarness[] = [];
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

function extractApprovalId(html: string): string {
  const match = html.match(/name="approval_id"\s+value="([^"]+)"/);
  if (!match?.[1]) {
    throw new Error(`Could not find approval_id in HTML:\n${html}`);
  }
  return match[1];
}

async function createTestHarness(options?: {
  configDir?: string;
  publicOrigin?: string;
  accessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  authRateLimitMaxAttempts?: number;
  authRateLimitWindowMs?: number;
  startTimeMs?: number;
  mountProtectedProbe?: boolean;
}): Promise<TestHarness> {
  const configDir = options?.configDir ?? (await makeTempDir("t3-remote-mcp-oauth-"));
  const publicOrigin = options?.publicOrigin ?? TEST_ORIGIN;
  let currentTimeMs = options?.startTimeMs ?? 1_750_000_000_000;

  const config: AppConfig = {
    configDir,
    publicOrigin,
    resourceUrl: canonicalResourceUrl(publicOrigin),
    listenHost: "127.0.0.1",
    listenPort: 0,
    t3McpUrl: "http://127.0.0.1:3774/mcp",
    t3McpToken: "sample-t3-token",
    ownerSecretHash: TEST_OWNER_SECRET_HASH,
    accessTokenTtlSeconds:
      options?.accessTokenTtlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlSeconds:
      options?.refreshTokenTtlSeconds ?? DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
    authRateLimitMaxAttempts:
      options?.authRateLimitMaxAttempts ?? DEFAULT_AUTH_RATE_LIMIT_MAX,
    authRateLimitWindowMs:
      options?.authRateLimitWindowMs ?? DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
  };

  const oauth = createOAuthServer(config, { now: () => currentTimeMs });
  const app = createApp({ config, oauth });

  if (options?.mountProtectedProbe) {
    app.get(
      "/protected-probe",
      requireBearerAuth({
        verifier: oauth.verifier,
        expectedResource: config.resourceUrl,
        resourceMetadataUrl: `${config.publicOrigin}/.well-known/oauth-protected-resource/mcp`,
      }),
      (req, res) => {
        res.status(200).json({ ok: true, clientId: req.auth?.clientId });
      },
    );
  }

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let closed = false;
  const harness: TestHarness = {
    baseUrl,
    configDir,
    config,
    oauth,
    advanceTime(ms: number) {
      currentTimeMs += ms;
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      await oauth.close();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };

  activeHarnesses.push(harness);
  return harness;
}

async function registerPublicClient(
  baseUrl: string,
  redirectUris: string[] = [CLAUDE_CALLBACK],
  clientName = "Test Connector",
): Promise<{
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  client_secret?: unknown;
}> {
  const response = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
    }),
  });
  expect(response.status).toBe(201);
  return (await response.json()) as {
    client_id: string;
    client_id_issued_at: number;
    client_name: string;
    redirect_uris: string[];
    grant_types: string[];
    response_types: string[];
    token_endpoint_auth_method: string;
    client_secret?: unknown;
  };
}

async function completeAuthorizationCodeFlow(
  harness: TestHarness,
  options?: {
    clientId?: string;
    redirectUri?: string;
    state?: string;
    resource?: string;
  },
): Promise<{
  clientId: string;
  redirectUri: string;
  verifier: string;
  code: string;
  tokens: {
    access_token: string;
    token_type: string;
    expires_in: number;
    refresh_token: string;
  };
}> {
  const redirectUri = options?.redirectUri ?? CLAUDE_CALLBACK;
  const clientId =
    options?.clientId ?? (await registerPublicClient(harness.baseUrl, [redirectUri])).client_id;
  const { verifier, challenge } = generatePkcePair();
  const state = options?.state ?? "sample-state-123";

  const authParams = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  if (options?.resource !== undefined) {
    authParams.set("resource", options.resource);
  }

  const getRes = await fetch(`${harness.baseUrl}/authorize?${authParams.toString()}`, {
    redirect: "manual",
  });
  expect(getRes.status).toBe(200);
  const approvalId = extractApprovalId(await getRes.text());

  const postRes = await fetch(`${harness.baseUrl}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      approval_id: approvalId,
      action: "approve",
      owner_secret: TEST_OWNER_SECRET,
    }).toString(),
    redirect: "manual",
  });
  expect(postRes.status).toBe(302);
  const location = postRes.headers.get("location");
  expect(location).toBeTruthy();
  const redirectTarget = new URL(location!);
  const code = redirectTarget.searchParams.get("code");
  expect(code).toBeTruthy();
  expect(redirectTarget.searchParams.get("state")).toBe(state);
  expect(redirectTarget.searchParams.get("iss")).toBe(harness.config.publicOrigin);

  const tokenParams = new URLSearchParams({
    grant_type: "authorization_code",
    code: code!,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  if (options?.resource !== undefined) {
    tokenParams.set("resource", options.resource);
  }

  const tokenRes = await fetch(`${harness.baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenParams.toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as {
    access_token: string;
    token_type: string;
    expires_in: number;
    refresh_token: string;
  };

  return { clientId, redirectUri, verifier, code: code!, tokens };
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const harness = activeHarnesses.pop();
    if (harness) {
      await harness.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("OAuth discovery metadata endpoints", () => {
  it("serves RFC 9728 protected resource metadata and RFC 8414 authorization server metadata", async () => {
    const harness = await createTestHarness();

    const expectedPrm = {
      resource: TEST_RESOURCE,
      authorization_servers: [TEST_ORIGIN],
      bearer_methods_supported: ["header"],
      resource_name: "T3 Remote MCP",
    };

    const prmRoot = await fetch(
      `${harness.baseUrl}/.well-known/oauth-protected-resource`,
    );
    expect(prmRoot.status).toBe(200);
    expect(prmRoot.headers.get("cache-control")).toBe("no-store");
    await expect(prmRoot.json()).resolves.toEqual(expectedPrm);

    const prmMcp = await fetch(
      `${harness.baseUrl}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(prmMcp.status).toBe(200);
    expect(prmMcp.headers.get("cache-control")).toBe("no-store");
    await expect(prmMcp.json()).resolves.toEqual(expectedPrm);

    const asMeta = await fetch(
      `${harness.baseUrl}/.well-known/oauth-authorization-server`,
    );
    expect(asMeta.status).toBe(200);
    expect(asMeta.headers.get("cache-control")).toBe("no-store");
    await expect(asMeta.json()).resolves.toEqual({
      issuer: TEST_ORIGIN,
      authorization_endpoint: `${TEST_ORIGIN}/authorize`,
      token_endpoint: `${TEST_ORIGIN}/oauth/token`,
      revocation_endpoint: `${TEST_ORIGIN}/oauth/revoke`,
      registration_endpoint: `${TEST_ORIGIN}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
    });
  });
});

describe("Dynamic client registration (POST /oauth/register)", () => {
  it("accepts Claude HTTPS callback and loopback URIs and returns a public client without client_secret", async () => {
    const harness = await createTestHarness();

    const res = await fetch(`${harness.baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude Remote Connector",
        redirect_uris: [
          CLAUDE_CALLBACK,
          "http://localhost:8765/callback",
          "http://127.0.0.1/callback",
        ],
      }),
    });

    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body.client_id).toBe("string");
    expect((body.client_id as string).length).toBeGreaterThanOrEqual(16);
    expect(typeof body.client_id_issued_at).toBe("number");
    expect(body.client_name).toBe("Claude Remote Connector");
    expect(body.redirect_uris).toEqual([
      CLAUDE_CALLBACK,
      "http://localhost:8765/callback",
      "http://127.0.0.1/callback",
    ]);
    expect(body.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(body.response_types).toEqual(["code"]);
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(body).not.toHaveProperty("client_secret");
  });

  it("rejects confidential auth methods and invalid redirect URIs", async () => {
    const harness = await createTestHarness();

    const confidential = await fetch(`${harness.baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: [CLAUDE_CALLBACK],
        token_endpoint_auth_method: "client_secret_basic",
      }),
    });
    expect(confidential.status).toBe(400);
    await expect(confidential.json()).resolves.toMatchObject({
      error: "invalid_client_metadata",
    });

    const invalidUris = [
      "http://example.test/callback",
      "https://claude.ai/api/mcp/auth_callback#fragment",
      "https://user:pass@claude.ai/api/mcp/auth_callback",
      "https://user@claude.ai/api/mcp/auth_callback",
      "javascript:alert(1)",
      "not-a-uri",
    ];

    for (const uri of invalidUris) {
      const res = await fetch(`${harness.baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: [uri] }),
      });
      expect(res.status).toBe(400);
      const errBody = (await res.json()) as { error: string };
      expect(["invalid_redirect_uri", "invalid_client_metadata"]).toContain(
        errBody.error,
      );
    }

    const emptyUris = await fetch(`${harness.baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [] }),
    });
    expect(emptyUris.status).toBe(400);
  });
});

describe("Authorization endpoint (GET /authorize and POST /authorize)", () => {
  it("returns 400 HTML without redirecting for unknown client_id or mismatched redirect_uri", async () => {
    const harness = await createTestHarness();
    const client = await registerPublicClient(harness.baseUrl, [CLAUDE_CALLBACK]);
    const { challenge } = generatePkcePair();

    const unknownClientRes = await fetch(
      `${harness.baseUrl}/authorize?${new URLSearchParams({
        client_id: "unknown-client",
        redirect_uri: CLAUDE_CALLBACK,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString()}`,
      { redirect: "manual" },
    );
    expect(unknownClientRes.status).toBe(400);
    expect(unknownClientRes.headers.get("location")).toBeNull();
    expect(unknownClientRes.headers.get("content-type")).toContain("text/html");

    const wrongRedirectRes = await fetch(
      `${harness.baseUrl}/authorize?${new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: "https://attacker.example.test/steal",
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString()}`,
      { redirect: "manual" },
    );
    expect(wrongRedirectRes.status).toBe(400);
    expect(wrongRedirectRes.headers.get("location")).toBeNull();
    expect(wrongRedirectRes.headers.get("content-type")).toContain("text/html");
  });

  it("redirects with invalid_target for foreign resource and invalid_request for non-S256 PKCE", async () => {
    const harness = await createTestHarness();
    const client = await registerPublicClient(harness.baseUrl, [CLAUDE_CALLBACK]);
    const { challenge } = generatePkcePair();

    const badResourceRes = await fetch(
      `${harness.baseUrl}/authorize?${new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: "https://other.example.test/mcp",
        state: "st-1",
      }).toString()}`,
      { redirect: "manual" },
    );
    expect(badResourceRes.status).toBe(302);
    const badResourceLoc = new URL(badResourceRes.headers.get("location")!);
    expect(badResourceLoc.origin + badResourceLoc.pathname).toBe(CLAUDE_CALLBACK);
    expect(badResourceLoc.searchParams.get("error")).toBe("invalid_target");
    expect(badResourceLoc.searchParams.get("state")).toBe("st-1");
    expect(badResourceLoc.searchParams.get("iss")).toBe(TEST_ORIGIN);

    const plainPkceRes = await fetch(
      `${harness.baseUrl}/authorize?${new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "plain",
        state: "st-2",
      }).toString()}`,
      { redirect: "manual" },
    );
    expect(plainPkceRes.status).toBe(302);
    const plainLoc = new URL(plainPkceRes.headers.get("location")!);
    expect(plainLoc.searchParams.get("error")).toBe("invalid_request");
    expect(plainLoc.searchParams.get("state")).toBe("st-2");
  });

  it("renders approval form with strict security headers, escapes client name, and matches loopback port dynamically", async () => {
    const harness = await createTestHarness();
    const client = await registerPublicClient(
      harness.baseUrl,
      ["http://127.0.0.1/callback"],
      "<script>alert('xss')</script>",
    );
    const { challenge } = generatePkcePair();

    const res = await fetch(
      `${harness.baseUrl}/authorize?${new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:54321/callback",
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: TEST_ORIGIN,
      }).toString()}`,
      { redirect: "manual" },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");

    const html = await res.text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("127.0.0.1");
    expect(extractApprovalId(html)).toBeTruthy();
  });

  it("rejects wrong owner secret with 401 without echoing it, enforces rate limit 429, and recovers after window", async () => {
    const harness = await createTestHarness({
      authRateLimitMaxAttempts: 3,
      authRateLimitWindowMs: 60_000,
    });
    const client = await registerPublicClient(harness.baseUrl, [CLAUDE_CALLBACK]);
    const { challenge } = generatePkcePair();

    const formRes = await fetch(
      `${harness.baseUrl}/authorize?${new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "rl-state",
      }).toString()}`,
    );
    const approvalId = extractApprovalId(await formRes.text());

    for (let i = 0; i < 3; i += 1) {
      const wrongSecret = `wrong-guess-${i}`;
      const attempt = await fetch(`${harness.baseUrl}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          approval_id: approvalId,
          action: "approve",
          owner_secret: wrongSecret,
        }).toString(),
        redirect: "manual",
      });
      expect(attempt.status).toBe(401);
      const html = await attempt.text();
      expect(html).not.toContain(wrongSecret);
      expect(attempt.headers.get("x-frame-options")).toBe("DENY");
    }

    // Fourth attempt is locked out even with the real secret.
    const lockedOut = await fetch(`${harness.baseUrl}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        approval_id: approvalId,
        action: "approve",
        owner_secret: TEST_OWNER_SECRET,
      }).toString(),
      redirect: "manual",
    });
    expect(lockedOut.status).toBe(429);
    expect(lockedOut.headers.get("retry-after")).toBeTruthy();

    // After the rate-limit window expires (still within 5-minute approval TTL), approval succeeds.
    harness.advanceTime(61_000);
    const approved = await fetch(`${harness.baseUrl}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        approval_id: approvalId,
        action: "approve",
        owner_secret: TEST_OWNER_SECRET,
      }).toString(),
      redirect: "manual",
    });
    expect(approved.status).toBe(302);
    const loc = new URL(approved.headers.get("location")!);
    expect(loc.searchParams.get("code")).toBeTruthy();
    expect(loc.searchParams.get("state")).toBe("rl-state");
    expect(loc.searchParams.get("iss")).toBe(TEST_ORIGIN);

    // Reusing the same approval_id is rejected as a CSRF/replay attempt.
    const replay = await fetch(`${harness.baseUrl}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        approval_id: approvalId,
        action: "approve",
        owner_secret: TEST_OWNER_SECRET,
      }).toString(),
      redirect: "manual",
    });
    expect(replay.status).toBe(400);
  });

  it("supports deny action with access_denied redirect and rejects missing or expired approval_id", async () => {
    const harness = await createTestHarness();
    const client = await registerPublicClient(harness.baseUrl, [CLAUDE_CALLBACK]);
    const { challenge } = generatePkcePair();

    const getRes = await fetch(
      `${harness.baseUrl}/authorize?${new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "deny-state",
      }).toString()}`,
    );
    const approvalId = extractApprovalId(await getRes.text());

    const denyRes = await fetch(`${harness.baseUrl}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        approval_id: approvalId,
        action: "deny",
      }).toString(),
      redirect: "manual",
    });
    expect(denyRes.status).toBe(302);
    const denyLoc = new URL(denyRes.headers.get("location")!);
    expect(denyLoc.origin + denyLoc.pathname).toBe(CLAUDE_CALLBACK);
    expect(denyLoc.searchParams.get("error")).toBe("access_denied");
    expect(denyLoc.searchParams.get("state")).toBe("deny-state");
    expect(denyLoc.searchParams.get("iss")).toBe(TEST_ORIGIN);

    // Missing approval_id returns 400 HTML.
    const missingCsrf = await fetch(`${harness.baseUrl}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        action: "approve",
        owner_secret: TEST_OWNER_SECRET,
      }).toString(),
      redirect: "manual",
    });
    expect(missingCsrf.status).toBe(400);

    // Expired approval_id returns 400 HTML.
    const getRes2 = await fetch(
      `${harness.baseUrl}/authorize?${new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString()}`,
    );
    const expiringId = extractApprovalId(await getRes2.text());
    harness.advanceTime(6 * 60 * 1000);

    const expiredPost = await fetch(`${harness.baseUrl}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        approval_id: expiringId,
        action: "approve",
        owner_secret: TEST_OWNER_SECRET,
      }).toString(),
      redirect: "manual",
    });
    expect(expiredPost.status).toBe(400);
    await expect(expiredPost.text()).resolves.toContain(
      "This approval expired. Return to Claude and reconnect.",
    );
  });
});

describe("Token endpoint (POST /oauth/token)", () => {
  async function mintAuthCode(
    harness: TestHarness,
    clientId: string,
    redirectUri: string,
    challenge: string,
  ): Promise<string> {
    const getRes = await fetch(
      `${harness.baseUrl}/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: TEST_RESOURCE,
      }).toString()}`,
    );
    const approvalId = extractApprovalId(await getRes.text());
    const postRes = await fetch(`${harness.baseUrl}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        approval_id: approvalId,
        action: "approve",
        owner_secret: TEST_OWNER_SECRET,
      }).toString(),
      redirect: "manual",
    });
    const loc = new URL(postRes.headers.get("location")!);
    return loc.searchParams.get("code")!;
  }

  it("consumes authorization code on failed PKCE attempt and rejects subsequent replay with valid verifier", async () => {
    const harness = await createTestHarness();
    const client = await registerPublicClient(harness.baseUrl, [CLAUDE_CALLBACK]);
    const { verifier, challenge } = generatePkcePair();
    const code = await mintAuthCode(harness, client.client_id, CLAUDE_CALLBACK, challenge);

    const wrongVerifier = randomBytes(32).toString("base64url");
    const badPkce = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: client.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        code_verifier: wrongVerifier,
      }).toString(),
    });
    expect(badPkce.status).toBe(400);
    expect(badPkce.headers.get("cache-control")).toBe("no-store");
    expect(badPkce.headers.get("pragma")).toBe("no-cache");
    await expect(badPkce.json()).resolves.toMatchObject({ error: "invalid_grant" });

    // Even with the real verifier, the code was already consumed on the first presentation.
    const replay = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: client.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        code_verifier: verifier,
      }).toString(),
    });
    expect(replay.status).toBe(400);
    await expect(replay.json()).resolves.toMatchObject({ error: "invalid_grant" });
  });

  it("rejects expired code, mismatched resource, mismatched redirect_uri, and unsupported grant_type", async () => {
    const harness = await createTestHarness();
    const client = await registerPublicClient(harness.baseUrl, [
      CLAUDE_CALLBACK,
      "http://127.0.0.1/callback",
    ]);

    // Expired authorization code (TTL is 60s).
    const pkce1 = generatePkcePair();
    const expiredCode = await mintAuthCode(
      harness,
      client.client_id,
      CLAUDE_CALLBACK,
      pkce1.challenge,
    );
    harness.advanceTime(61_000);
    const expiredRes = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: expiredCode,
        client_id: client.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        code_verifier: pkce1.verifier,
      }).toString(),
    });
    expect(expiredRes.status).toBe(400);
    await expect(expiredRes.json()).resolves.toMatchObject({ error: "invalid_grant" });

    // Foreign resource parameter returns invalid_target and consumes the code.
    const pkce2 = generatePkcePair();
    const badResourceCode = await mintAuthCode(
      harness,
      client.client_id,
      CLAUDE_CALLBACK,
      pkce2.challenge,
    );
    const badResourceRes = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: badResourceCode,
        client_id: client.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        code_verifier: pkce2.verifier,
        resource: "https://foreign.example.test/mcp",
      }),
    });
    expect(badResourceRes.status).toBe(400);
    await expect(badResourceRes.json()).resolves.toMatchObject({
      error: "invalid_target",
    });

    // Redirect URI mismatch on token exchange (even if registered) is rejected.
    const pkce3 = generatePkcePair();
    const code3 = await mintAuthCode(
      harness,
      client.client_id,
      "http://127.0.0.1:44444/callback",
      pkce3.challenge,
    );
    const wrongPortRes = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code3,
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:55555/callback",
        code_verifier: pkce3.verifier,
      }).toString(),
    });
    expect(wrongPortRes.status).toBe(400);
    await expect(wrongPortRes.json()).resolves.toMatchObject({
      error: "invalid_grant",
    });

    // Unsupported grant_type.
    const unsupported = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials" }).toString(),
    });
    expect(unsupported.status).toBe(400);
    await expect(unsupported.json()).resolves.toMatchObject({
      error: "unsupported_grant_type",
    });
  });

  it("rotates refresh tokens and revokes the entire token family on reuse of an already-rotated token", async () => {
    const harness = await createTestHarness();
    const { clientId, tokens: first } = await completeAuthorizationCodeFlow(harness, {
      resource: TEST_RESOURCE,
    });

    expect(first.token_type).toBe("Bearer");
    expect(first.expires_in).toBe(DEFAULT_ACCESS_TOKEN_TTL_SECONDS);
    expect(first.access_token).toBeTruthy();
    expect(first.refresh_token).toBeTruthy();

    // Rotate once with valid refresh token.
    const wrongClientRefresh = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: "different-client",
      }).toString(),
    });
    expect(wrongClientRefresh.status).toBe(400);
    await expect(wrongClientRefresh.json()).resolves.toMatchObject({
      error: "invalid_grant",
    });

    const wrongResourceRefresh = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: clientId,
        resource: "https://foreign.example.test/mcp",
      }).toString(),
    });
    expect(wrongResourceRefresh.status).toBe(400);
    await expect(wrongResourceRefresh.json()).resolves.toMatchObject({
      error: "invalid_target",
    });

    const refreshRes = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: clientId,
        resource: TEST_RESOURCE,
      }).toString(),
    });
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.headers.get("cache-control")).toBe("no-store");
    expect(refreshRes.headers.get("pragma")).toBe("no-cache");
    const second = (await refreshRes.json()) as {
      access_token: string;
      token_type: string;
      expires_in: number;
      refresh_token: string;
    };
    expect(second.access_token).not.toBe(first.access_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);

    // New access token verifies before reuse attack.
    const authInfo = await harness.oauth.verifier.verifyAccessToken(
      second.access_token,
    );
    expect(authInfo.clientId).toBe(clientId);
    expect(authInfo.resource?.href).toBe(TEST_RESOURCE);

    // Presenting the old rotated refresh token triggers family revocation.
    const reuseRes = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: clientId,
      }).toString(),
    });
    expect(reuseRes.status).toBe(400);
    await expect(reuseRes.json()).resolves.toMatchObject({
      error: "invalid_grant",
    });

    // Both the rotated access token and rotated refresh token in that family are now revoked.
    await expect(
      harness.oauth.verifier.verifyAccessToken(second.access_token),
    ).rejects.toBeInstanceOf(InvalidTokenError);
    await expect(
      harness.oauth.verifier.verifyAccessToken(first.access_token),
    ).rejects.toBeInstanceOf(InvalidTokenError);

    const revokedRefreshRes = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: second.refresh_token,
        client_id: clientId,
      }).toString(),
    });
    expect(revokedRefreshRes.status).toBe(400);
    await expect(revokedRefreshRes.json()).resolves.toMatchObject({
      error: "invalid_grant",
    });
  });
});

describe("Access token verification and SDK requireBearerAuth compatibility", () => {
  it("verifies valid tokens, rejects unknown or expired tokens, and integrates with SDK requireBearerAuth", async () => {
    const startTimeMs = Date.now();
    const harness = await createTestHarness({
      accessTokenTtlSeconds: 120,
      startTimeMs,
      mountProtectedProbe: true,
    });
    const { clientId, tokens } = await completeAuthorizationCodeFlow(harness, {
      resource: TEST_ORIGIN,
    });

    const info = await harness.oauth.verifier.verifyAccessToken(tokens.access_token);
    expect(info).toEqual({
      token: tokens.access_token,
      clientId,
      scopes: ["t3"],
      expiresAt: Math.floor((startTimeMs + 120_000) / 1000),
      resource: new URL(TEST_RESOURCE),
    });

    // Works with SDK requireBearerAuth middleware.
    const authedProbe = await fetch(`${harness.baseUrl}/protected-probe`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    expect(authedProbe.status).toBe(200);
    await expect(authedProbe.json()).resolves.toEqual({ ok: true, clientId });

    const unauthedProbe = await fetch(`${harness.baseUrl}/protected-probe`);
    expect(unauthedProbe.status).toBe(401);
    expect(unauthedProbe.headers.get("www-authenticate")).toContain(
      `resource_metadata="${TEST_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );

    await expect(
      harness.oauth.verifier.verifyAccessToken("not-a-real-token"),
    ).rejects.toBeInstanceOf(InvalidTokenError);
    await expect(
      harness.oauth.verifier.verifyAccessToken(""),
    ).rejects.toBeInstanceOf(InvalidTokenError);

    // Advance past access token TTL.
    harness.advanceTime(121_000);
    await expect(
      harness.oauth.verifier.verifyAccessToken(tokens.access_token),
    ).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it("rejects persisted tokens whose audience does not match a changed publicOrigin", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-aud-");
    const harness1 = await createTestHarness({
      configDir,
      publicOrigin: "https://first.example.test",
    });
    const { tokens } = await completeAuthorizationCodeFlow(harness1);
    await harness1.close();

    const harness2 = await createTestHarness({
      configDir,
      publicOrigin: "https://second.example.test",
    });
    await expect(
      harness2.oauth.verifier.verifyAccessToken(tokens.access_token),
    ).rejects.toBeInstanceOf(InvalidTokenError);
  });
});

describe("Persistence, file modes, rate limiter bounds, and clean teardown", () => {
  it("rejects grants saved without a passphrase binding", async () => {
    const first = await createTestHarness();
    const { tokens } = await completeAuthorizationCodeFlow(first);
    await first.close();

    const storePath = path.join(first.configDir, "oauth-store.json");
    const snapshot = JSON.parse(await readFile(storePath, "utf8")) as Record<string, unknown>;
    delete snapshot.ownerSecretHash;
    await writeFile(storePath, JSON.stringify(snapshot));

    const restarted = await createTestHarness({ configDir: first.configDir });
    await expect(
      restarted.oauth.verifier.verifyAccessToken(tokens.access_token),
    ).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it("persists hashed tokens atomically with 0700 dir and 0600 file and reloads cleanly across restarts", async () => {
    const baseDir = await makeTempDir("t3-remote-mcp-persist-");
    const configDir = path.join(baseDir, "store-dir");
    const harness1 = await createTestHarness({ configDir });

    const { clientId, tokens } = await completeAuthorizationCodeFlow(harness1, {
      resource: TEST_RESOURCE,
    });
    await harness1.close();

    const storePath = path.join(configDir, "oauth-store.json");
    const dirStat = await stat(configDir);
    const fileStat = await stat(storePath);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);

    // No plaintext access or refresh tokens appear on disk.
    const rawStore = await readFile(storePath, "utf8");
    expect(rawStore).not.toContain(tokens.access_token);
    expect(rawStore).not.toContain(tokens.refresh_token);

    // A fresh OAuthStore instance recognizes registered clients and active tokens.
    const reloadedStore = new OAuthStore(configDir, {
      ownerSecretHash: TEST_OWNER_SECRET_HASH,
      now: () => 1_750_000_000_000,
    });
    const loadedClient = await reloadedStore.getClient(clientId);
    expect(loadedClient?.clientId).toBe(clientId);
    const loadedAccess = await reloadedStore.verifyAccessToken(tokens.access_token);
    expect(loadedAccess?.clientId).toBe(clientId);
    expect(loadedAccess?.resource).toBe(TEST_RESOURCE);
    await reloadedStore.close();

    // A fresh OAuth server instance accepts the persisted token and enforces refresh rotation across restarts.
    const harness2 = await createTestHarness({ configDir });
    const info = await harness2.oauth.verifier.verifyAccessToken(
      tokens.access_token,
    );
    expect(info.clientId).toBe(clientId);

    const rotatedRes = await fetch(`${harness2.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }).toString(),
    });
    expect(rotatedRes.status).toBe(200);
    const rotated = (await rotatedRes.json()) as {
      access_token: string;
      refresh_token: string;
    };
    await harness2.close();

    // Reuse of the pre-restart refresh token after another restart still revokes the new token family.
    const harness3 = await createTestHarness({ configDir });
    const reuseAfterRestart = await fetch(`${harness3.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }).toString(),
    });
    expect(reuseAfterRestart.status).toBe(400);
    await expect(
      harness3.oauth.verifier.verifyAccessToken(rotated.access_token),
    ).rejects.toBeInstanceOf(InvalidTokenError);
    await harness3.close();
  });

  it("clears internal cleanup timers on close", async () => {
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    try {
      const harness = await createTestHarness();
      const before = clearSpy.mock.calls.length;
      await harness.close();
      expect(clearSpy.mock.calls.length).toBeGreaterThan(before);
    } finally {
      clearSpy.mockRestore();
    }
  });

  it("bounds rate limiter memory across distinct keys", () => {
    let nowMs = 1_000;
    const limiter = new AuthRateLimiter({
      maxAttempts: 2,
      windowMs: 10_000,
      maxEntries: 3,
      now: () => nowMs,
    });

    limiter.recordFailure("ip-1");
    limiter.recordFailure("ip-2");
    limiter.recordFailure("ip-3");
    limiter.recordFailure("ip-4");

    expect(limiter.size).toBeLessThanOrEqual(3);
    nowMs += 11_000;
    expect(limiter.check("ip-4").allowed).toBe(true);
  });
});

describe("Unauthenticated state bounds and source isolation", () => {
  it("keeps oauth-store.json unchanged during registration floods and protects another source's pending client", async () => {
    const harness = await createTestHarness();
    const { clientId: approvedClientId } =
      await completeAuthorizationCodeFlow(harness);

    const storePath = path.join(harness.configDir, "oauth-store.json");
    const storeBefore = await readFile(storePath, "utf8");
    const statBefore = await stat(storePath);

    // Legitimate pending client registered from one source before the flood.
    const claudeReg = await fetch(`${harness.baseUrl}/oauth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "198.51.100.10",
      },
      body: JSON.stringify({
        client_name: "Pending Connector",
        redirect_uris: [CLAUDE_CALLBACK],
      }),
    });
    expect(claudeReg.status).toBe(201);
    const pendingClient = (await claudeReg.json()) as { client_id: string };

    // Single-source registration flood hits 429 without touching disk.
    let sawSingleSource429 = false;
    for (let i = 0; i < 40; i += 1) {
      const res = await fetch(`${harness.baseUrl}/oauth/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.50",
        },
        body: JSON.stringify({
          client_name: `Flood Client ${i}`,
          redirect_uris: [CLAUDE_CALLBACK],
        }),
      });
      if (res.status === 429) {
        sawSingleSource429 = true;
      }
    }
    expect(sawSingleSource429).toBe(true);

    // Multi-source registration flood hits the global cap (429) while preserving earlier sources.
    let sawGlobalCap429 = false;
    for (let i = 0; i < 270; i += 1) {
      const octet3 = Math.floor(i / 250);
      const octet4 = (i % 250) + 1;
      const res = await fetch(`${harness.baseUrl}/oauth/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": `203.0.${114 + octet3}.${octet4}`,
        },
        body: JSON.stringify({
          client_name: `Distributed Flood ${i}`,
          redirect_uris: [CLAUDE_CALLBACK],
        }),
      });
      if (res.status === 429) {
        sawGlobalCap429 = true;
      }
    }
    expect(sawGlobalCap429).toBe(true);

    // Persisted store was never rewritten during any unauthenticated registrations.
    const storeAfter = await readFile(storePath, "utf8");
    const statAfter = await stat(storePath);
    expect(storeAfter).toBe(storeBefore);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
    expect(storeAfter).toContain(approvedClientId);
    expect(storeAfter).not.toContain(pendingClient.client_id);

    // Legitimate pending client from 198.51.100.10 still completes /authorize cleanly.
    const { challenge } = generatePkcePair();
    const authRes = await fetch(
      `${harness.baseUrl}/authorize?${new URLSearchParams({
        client_id: pendingClient.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString()}`,
      {
        headers: { "X-Forwarded-For": "198.51.100.20" },
        redirect: "manual",
      },
    );
    expect(authRes.status).toBe(200);
  });

  it("prevents a GET /authorize flood from expiring another source's pending approval", async () => {
    const harness = await createTestHarness();
    const ownerClient = await registerPublicClient(harness.baseUrl, [CLAUDE_CALLBACK]);
    const attackerClient = await registerPublicClient(harness.baseUrl, [CLAUDE_CALLBACK]);
    const ownerPkce = generatePkcePair();
    const attackerPkce = generatePkcePair();

    // Legitimate user loads the approval form.
    const ownerFormRes = await fetch(
      `${harness.baseUrl}/authorize?${new URLSearchParams({
        client_id: ownerClient.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        response_type: "code",
        code_challenge: ownerPkce.challenge,
        code_challenge_method: "S256",
        state: "owner-state",
      }).toString()}`,
      {
        headers: { "X-Forwarded-For": "198.51.100.20" },
        redirect: "manual",
      },
    );
    expect(ownerFormRes.status).toBe(200);
    const ownerApprovalId = extractApprovalId(await ownerFormRes.text());

    // Single-source flood of 300 GET /authorize requests.
    for (let i = 0; i < 300; i += 1) {
      const floodRes = await fetch(
        `${harness.baseUrl}/authorize?${new URLSearchParams({
          client_id: attackerClient.client_id,
          redirect_uri: CLAUDE_CALLBACK,
          response_type: "code",
          code_challenge: attackerPkce.challenge,
          code_challenge_method: "S256",
        }).toString()}`,
        {
          headers: { "X-Forwarded-For": "203.0.113.99" },
          redirect: "manual",
        },
      );
      expect([200, 429]).toContain(floodRes.status);
    }

    // Even a distributed flood across 270 distinct sources cannot evict the existing pending approval.
    let sawAuthCap429 = false;
    for (let i = 0; i < 270; i += 1) {
      const octet3 = Math.floor(i / 250);
      const octet4 = (i % 250) + 1;
      const floodRes = await fetch(
        `${harness.baseUrl}/authorize?${new URLSearchParams({
          client_id: attackerClient.client_id,
          redirect_uri: CLAUDE_CALLBACK,
          response_type: "code",
          code_challenge: attackerPkce.challenge,
          code_challenge_method: "S256",
        }).toString()}`,
        {
          headers: { "X-Forwarded-For": `203.0.${120 + octet3}.${octet4}` },
          redirect: "manual",
        },
      );
      if (floodRes.status === 429) {
        sawAuthCap429 = true;
      }
    }
    expect(sawAuthCap429).toBe(true);

    // The legitimate pending approval still succeeds.
    const approveRes = await fetch(`${harness.baseUrl}/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Forwarded-For": "198.51.100.20",
      },
      body: new URLSearchParams({
        approval_id: ownerApprovalId,
        action: "approve",
        owner_secret: TEST_OWNER_SECRET,
      }).toString(),
      redirect: "manual",
    });
    expect(approveRes.status).toBe(302);
    const loc = new URL(approveRes.headers.get("location")!);
    expect(loc.searchParams.get("code")).toBeTruthy();
    expect(loc.searchParams.get("state")).toBe("owner-state");
  });

  it("persists approved clients across restarts while unapproved clients remain ephemeral", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-ephemeral-");
    const harness1 = await createTestHarness({ configDir });

    const unapproved = await registerPublicClient(
      harness1.baseUrl,
      [CLAUDE_CALLBACK],
      "Unapproved Client",
    );
    const { clientId: approvedClientId, tokens } =
      await completeAuthorizationCodeFlow(harness1);
    await harness1.close();

    const storeRaw = await readFile(path.join(configDir, "oauth-store.json"), "utf8");
    expect(storeRaw).toContain(approvedClientId);
    expect(storeRaw).not.toContain(unapproved.client_id);

    const harness2 = await createTestHarness({ configDir });
    const verified = await harness2.oauth.verifier.verifyAccessToken(
      tokens.access_token,
    );
    expect(verified.clientId).toBe(approvedClientId);

    const { challenge } = generatePkcePair();
    const approvedAuth = await fetch(
      `${harness2.baseUrl}/authorize?${new URLSearchParams({
        client_id: approvedClientId,
        redirect_uri: CLAUDE_CALLBACK,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString()}`,
      { redirect: "manual" },
    );
    expect(approvedAuth.status).toBe(200);

    const unapprovedAuth = await fetch(
      `${harness2.baseUrl}/authorize?${new URLSearchParams({
        client_id: unapproved.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString()}`,
      { redirect: "manual" },
    );
    expect(unapprovedAuth.status).toBe(400);
    await harness2.close();
  });

  it("does not rewrite oauth-store.json on repeated replays of an already-revoked refresh token", async () => {
    const harness = await createTestHarness();
    const { clientId, tokens: first } = await completeAuthorizationCodeFlow(harness);

    const rotateRes = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: clientId,
      }).toString(),
    });
    expect(rotateRes.status).toBe(200);

    // First replay revokes the family and persists once.
    const firstReplay = await fetch(`${harness.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: clientId,
      }).toString(),
    });
    expect(firstReplay.status).toBe(400);

    const storePath = path.join(harness.configDir, "oauth-store.json");
    const statAfterFirstReplay = await stat(storePath);

    // Subsequent replays of the same already-revoked token do not rewrite disk.
    for (let i = 0; i < 5; i += 1) {
      const replay = await fetch(`${harness.baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: first.refresh_token,
          client_id: clientId,
        }).toString(),
      });
      expect(replay.status).toBe(400);
    }

    const statAfterExtraReplays = await stat(storePath);
    expect(statAfterExtraReplays.mtimeMs).toBe(statAfterFirstReplay.mtimeMs);
  });
});
