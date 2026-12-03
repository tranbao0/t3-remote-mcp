import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { T3McpClient } from "../src/t3/client.js";
import {
  T3CredentialManager,
  credentialFilePath,
} from "../src/t3/credentials.js";
import {
  startMockT3Server,
  type MockT3ServerHandle,
} from "./fixtures/mockT3Server.js";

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

async function startTrackedMock(
  options?: Parameters<typeof startMockT3Server>[0],
): Promise<MockT3ServerHandle> {
  const mock = await startMockT3Server(options);
  trackClose(() => mock.close());
  return mock;
}

describe("T3CredentialManager", () => {
  it("uses direct t3McpToken without minting or renewing", async () => {
    const mock = await startTrackedMock();
    const configDir = await makeTempDir("t3-cred-direct-");
    const manager = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3McpToken: mock.directMcpToken,
    });
    trackClose(() => manager.close());

    await expect(manager.getToken()).resolves.toBe(mock.directMcpToken);
    await expect(manager.invalidateAndRefresh()).resolves.toBeNull();
    expect(mock.authMintCount).toBe(0);
  });

  it("mints a full-access token via /oauth/mcp/*, persists it with mode 0600, and reloads from disk", async () => {
    const mock = await startTrackedMock();
    const configDir = await makeTempDir("t3-cred-mint-");

    const managerA = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3AdminToken: mock.adminToken,
    });
    trackClose(() => managerA.close());

    const token1 = await managerA.getToken();
    expect(token1).toMatch(/^mock-minted-token-/);
    expect(mock.authMintCount).toBe(1);

    const credPath = credentialFilePath(configDir);
    const fileStat = await stat(credPath);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const saved = JSON.parse(await readFile(credPath, "utf8")) as {
      accessToken: string;
      t3Origin: string;
      expiresAt: number;
    };
    expect(saved.accessToken).toBe(token1);
    expect(saved.t3Origin).toBe(mock.url);
    expect(saved.expiresAt).toBeGreaterThan(Date.now());

    const managerB = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3AdminToken: mock.adminToken,
    });
    trackClose(() => managerB.close());

    const token2 = await managerB.getToken();
    expect(token2).toBe(token1);
    expect(mock.authMintCount).toBe(1);
  });

  it("proactively renews cached credentials within 1 hour of expiry", async () => {
    let currentTime = 1_700_000_000_000;
    const mock = await startTrackedMock({ tokenExpiresInSeconds: 7200 });
    const configDir = await makeTempDir("t3-cred-renew-");

    const manager = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3AdminToken: mock.adminToken,
      now: () => currentTime,
    });
    trackClose(() => manager.close());

    const token1 = await manager.getToken();
    expect(mock.authMintCount).toBe(1);

    // 30 minutes elapsed: 90 minutes left, still outside the 1-hour renewal window.
    currentTime += 30 * 60 * 1000;
    expect(await manager.getToken()).toBe(token1);
    expect(mock.authMintCount).toBe(1);

    // 61 minutes elapsed: 59 minutes left, inside the 1-hour renewal window.
    currentTime += 31 * 60 * 1000;
    const token2 = await manager.getToken();
    expect(token2).not.toBe(token1);
    expect(mock.authMintCount).toBe(2);
  });

  it("deduplicates concurrent token mints and refreshes (single-flight)", async () => {
    const mock = await startTrackedMock({ mintDelayMs: 40 });
    const configDir = await makeTempDir("t3-cred-singleflight-");

    const manager = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3AdminToken: mock.adminToken,
    });
    trackClose(() => manager.close());

    const initialTokens = await Promise.all([
      manager.getToken(),
      manager.getToken(),
      manager.getToken(),
      manager.getToken(),
    ]);
    expect(new Set(initialTokens).size).toBe(1);
    expect(mock.authMintCount).toBe(1);

    const refreshedTokens = await Promise.all([
      manager.invalidateAndRefresh(),
      manager.invalidateAndRefresh(),
      manager.invalidateAndRefresh(),
    ]);
    expect(new Set(refreshedTokens).size).toBe(1);
    expect(refreshedTokens[0]).not.toBe(initialTokens[0]);
    expect(mock.authMintCount).toBe(2);
  });

  it("fails immediately without looping when admin auth is rejected", async () => {
    const mock = await startTrackedMock();
    mock.setFailNextAuth();
    const configDir = await makeTempDir("t3-cred-fail-");

    const manager = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3AdminToken: mock.adminToken,
    });
    trackClose(() => manager.close());

    await expect(manager.getToken()).rejects.toThrow(/401|unauthorized|admin/i);
    expect(mock.authMintCount).toBe(0);
  });

  it("binds cached credentials to a SHA-256 fingerprint of adminToken and discards mismatched or legacy records", async () => {
    const mock = await startTrackedMock({ adminToken: "active-admin-token-001" });
    const configDir = await makeTempDir("t3-cred-fingerprint-");
    const credPath = credentialFilePath(configDir);
    const expectedFingerprint = createHash("sha256")
      .update(mock.adminToken, "utf8")
      .digest("hex");

    // Same token persists SHA-256 fingerprint (never raw adminToken) and reuses cache.
    const managerA = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3AdminToken: mock.adminToken,
    });
    trackClose(() => managerA.close());

    const token1 = await managerA.getToken();
    expect(mock.authMintCount).toBe(1);

    const rawSaved = await readFile(credPath, "utf8");
    expect(rawSaved).not.toContain(mock.adminToken);
    const saved = JSON.parse(rawSaved) as {
      adminTokenFingerprint?: string;
      accessToken: string;
    };
    expect(saved.adminTokenFingerprint).toBe(expectedFingerprint);

    const managerSame = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3AdminToken: mock.adminToken,
    });
    trackClose(() => managerSame.close());
    await expect(managerSame.getToken()).resolves.toBe(token1);
    expect(mock.authMintCount).toBe(1);

    // Changed adminToken (different fingerprint on the same origin) discards the cached token.
    const oldFingerprint = createHash("sha256")
      .update("previous-admin-token-000", "utf8")
      .digest("hex");
    await writeFile(
      credPath,
      JSON.stringify({
        t3Origin: mock.url,
        adminTokenFingerprint: oldFingerprint,
        accessToken: "stale-token-from-old-admin",
        issuedAt: Date.now(),
        expiresAt: Date.now() + 86_400_000,
      }),
      { encoding: "utf8", mode: 0o600 },
    );

    const managerRotated = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3AdminToken: mock.adminToken,
    });
    trackClose(() => managerRotated.close());
    const token2 = await managerRotated.getToken();
    expect(token2).not.toBe("stale-token-from-old-admin");
    expect(mock.authMintCount).toBe(2);

    // Legacy record without adminTokenFingerprint is discarded and replaced.
    await writeFile(
      credPath,
      JSON.stringify({
        t3Origin: mock.url,
        accessToken: "legacy-token-without-fingerprint",
        issuedAt: Date.now(),
        expiresAt: Date.now() + 86_400_000,
      }),
      { encoding: "utf8", mode: 0o600 },
    );

    const managerLegacy = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3AdminToken: mock.adminToken,
    });
    trackClose(() => managerLegacy.close());
    const token3 = await managerLegacy.getToken();
    expect(token3).not.toBe("legacy-token-without-fingerprint");
    expect(mock.authMintCount).toBe(3);

    const refreshedSaved = JSON.parse(await readFile(credPath, "utf8")) as {
      adminTokenFingerprint?: string;
    };
    expect(refreshedSaved.adminTokenFingerprint).toBe(expectedFingerprint);
  });
});

describe("T3McpClient", () => {
  it("initializes without an Origin header, calls tools, and defaults listThreads to allProjects: true", async () => {
    const mock = await startTrackedMock();
    const configDir = await makeTempDir("t3-client-basic-");
    const credentials = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3AdminToken: mock.adminToken,
    });
    const client = new T3McpClient({
      t3McpUrl: mock.mcpUrl,
      credentials,
    });
    trackClose(() => client.close());
    trackClose(() => credentials.close());

    const ping = await client.ping();
    expect(ping).toEqual({
      ok: true,
      serverName: "T3 Code",
      serverVersion: "0.1.13",
    });

    const projects = await client.listProjects();
    expect(projects.projects.map((p) => p.title)).toEqual([
      "Alpha App",
      "Beta API",
      "Gamma CLI",
    ]);

    const threads = await client.listThreads();
    expect(threads.threads.length).toBeGreaterThan(0);

    const listCall = mock.calls.find((c) => c.name === "t3_thread_list");
    expect(listCall?.arguments.allProjects).toBe(true);

    // Confirm the mock rejects requests carrying a browser Origin header like live T3.
    const originRes = await fetch(mock.mcpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${mock.directMcpToken}`,
        Origin: "https://browser.example.test",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "initialize" }),
    });
    expect(originRes.status).toBe(403);
  });

  it("retries once on HTTP 401 after refreshing credentials and succeeds", async () => {
    const mock = await startTrackedMock();
    const configDir = await makeTempDir("t3-client-401-once-");
    const credentials = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3AdminToken: mock.adminToken,
    });
    const client = new T3McpClient({
      t3McpUrl: mock.mcpUrl,
      credentials,
    });
    trackClose(() => client.close());
    trackClose(() => credentials.close());

    await client.listProjects();
    expect(mock.authMintCount).toBe(1);

    mock.setTokenExpiredOnce();
    const projects = await client.listProjects();
    expect(projects.projects).toHaveLength(3);
    expect(mock.authMintCount).toBe(2);
  });

  it("caps 401 retries at 1 attempt with t3AdminToken and 0 retries with direct t3McpToken", async () => {
    const mock = await startTrackedMock();
    const configDirA = await makeTempDir("t3-client-401-cap-admin-");
    const adminCredentials = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir: configDirA,
      t3AdminToken: mock.adminToken,
    });
    const adminClient = new T3McpClient({
      t3McpUrl: mock.mcpUrl,
      credentials: adminCredentials,
    });
    trackClose(() => adminClient.close());
    trackClose(() => adminCredentials.close());

    // First establish session and initial minted token.
    await adminClient.listProjects();
    expect(mock.authMintCount).toBe(1);

    const requestsBefore = mock.mcpRequestCount;
    const mintsBefore = mock.authMintCount;
    mock.setAlwaysFailMcpAuth(true);

    await expect(adminClient.listProjects()).rejects.toThrow(/401|credential|auth/i);
    // Initial attempt + at most 1 retry after 1 refresh.
    expect(mock.authMintCount - mintsBefore).toBe(1);
    expect(mock.mcpRequestCount - requestsBefore).toBe(2);

    // Direct token mode cannot refresh, so it makes only 1 attempt and 0 mints.
    const configDirB = await makeTempDir("t3-client-401-cap-direct-");
    const directCredentials = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir: configDirB,
      t3McpToken: mock.directMcpToken,
    });
    const directClient = new T3McpClient({
      t3McpUrl: mock.mcpUrl,
      credentials: directCredentials,
    });
    trackClose(() => directClient.close());
    trackClose(() => directCredentials.close());

    const directRequestsBefore = mock.mcpRequestCount;
    const directMintsBefore = mock.authMintCount;
    await expect(directClient.listProjects()).rejects.toThrow(/401|credential|auth/i);
    expect(mock.authMintCount - directMintsBefore).toBe(0);
    expect(mock.mcpRequestCount - directRequestsBefore).toBe(1);
  });

  it("retries once on stale Mcp-Session-Id and caps retries when session keeps failing", async () => {
    const mock = await startTrackedMock();
    const configDir = await makeTempDir("t3-client-session-");
    const credentials = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3AdminToken: mock.adminToken,
    });
    const client = new T3McpClient({
      t3McpUrl: mock.mcpUrl,
      credentials,
    });
    trackClose(() => client.close());
    trackClose(() => credentials.close());

    await client.listProjects();
    expect(mock.mcpInitializeCount).toBe(1);

    // Single stale session recovers cleanly after one re-initialize.
    mock.setSessionExpiredOnce();
    const projects = await client.listProjects();
    expect(projects.projects).toHaveLength(3);
    expect(mock.mcpInitializeCount).toBe(2);

    // Persistent 404 session failure stops after 1 re-initialize + 1 retry.
    const initBefore = mock.mcpInitializeCount;
    const reqBefore = mock.mcpRequestCount;
    mock.setAlwaysFailSession(true);

    await expect(client.listProjects()).rejects.toThrow(/session|404/i);
    expect(mock.mcpInitializeCount - initBefore).toBe(1);
    // 1 failed call + 1 initialize + 1 notifications/initialized + 1 retried call = 4 requests.
    expect(mock.mcpRequestCount - reqBefore).toBe(4);
  });
});
