import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  DEFAULT_AUTH_RATE_LIMIT_MAX,
  DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
  DEFAULT_LISTEN_HOST,
  DEFAULT_LISTEN_PORT,
  DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
  canonicalResourceUrl,
  configFilePath,
  discoverT3McpUrl,
  hashOwnerSecret,
  loadConfig,
  matchesResourceAudience,
  normalizePublicOrigin,
  readStoredConfig,
  resolveConfigDir,
  saveStoredConfig,
  verifyOwnerSecret,
} from "../src/config.js";
import type { OAuthServerModule, StoredConfig } from "../src/contracts.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("secure config storage", () => {
  it("creates config directory with mode 0700 and config.json with mode 0600", async () => {
    const baseDir = await makeTempDir("t3-remote-mcp-config-");
    const configDir = path.join(baseDir, "nested", "config");
    const secretHash = hashOwnerSecret("correct-horse-battery-staple");
    const stored: StoredConfig = {
      publicOrigin: "https://bridge.example.test",
      listenHost: "127.0.0.1",
      listenPort: 4123,
      t3AdminToken: "sample-admin-token",
      ownerSecretHash: secretHash,
    };

    const writtenPath = await saveStoredConfig(configDir, stored);
    expect(writtenPath).toBe(configFilePath(configDir));

    const dirStat = await stat(configDir);
    const fileStat = await stat(writtenPath);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const loaded = await readStoredConfig(configDir);
    expect(loaded).toEqual(stored);
  });

  it("returns null when config.json does not exist", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-empty-");
    await expect(readStoredConfig(configDir)).resolves.toBeNull();
  });

  it("resolves config dir from env override or HOME", () => {
    expect(resolveConfigDir({ T3_REMOTE_MCP_CONFIG_DIR: "/tmp/custom-dir" })).toBe(
      "/tmp/custom-dir",
    );
    expect(resolveConfigDir({ HOME: "/tmp/sample-home" })).toBe(
      path.join("/tmp/sample-home", ".config", "t3-remote-mcp"),
    );
  });
});

describe("owner secret hashing", () => {
  it("hashes with random salt, verifies matching secret, and rejects wrong secret", () => {
    const secret = "autumn-river-lantern-42";
    const hashA = hashOwnerSecret(secret);
    const hashB = hashOwnerSecret(secret);

    expect(hashA).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(hashA).not.toBe(hashB);
    expect(hashA).not.toContain(secret);

    expect(verifyOwnerSecret(secret, hashA)).toBe(true);
    expect(verifyOwnerSecret(secret, hashB)).toBe(true);
    expect(verifyOwnerSecret("wrong-secret", hashA)).toBe(false);
    expect(verifyOwnerSecret(secret, "invalid-format")).toBe(false);
    expect(verifyOwnerSecret(secret, "scrypt$zz$yy")).toBe(false);
  });
});

describe("origin normalization and resource audience matching", () => {
  it("normalizes valid origins and rejects invalid origins", () => {
    expect(normalizePublicOrigin("https://bridge.example.test///")).toBe(
      "https://bridge.example.test",
    );
    expect(normalizePublicOrigin("http://127.0.0.1:4123/")).toBe(
      "http://127.0.0.1:4123",
    );
    expect(normalizePublicOrigin("http://localhost:8443")).toBe(
      "http://localhost:8443",
    );

    expect(() => normalizePublicOrigin("http://bridge.example.test")).toThrow(
      /https/i,
    );
    expect(() =>
      normalizePublicOrigin("https://bridge.example.test?foo=1"),
    ).toThrow(/query|fragment/i);
    expect(() =>
      normalizePublicOrigin("https://bridge.example.test#frag"),
    ).toThrow(/query|fragment/i);
    expect(() =>
      normalizePublicOrigin("https://bridge.example.test/subpath"),
    ).toThrow(/path/i);
    expect(() => normalizePublicOrigin("not-a-url")).toThrow();
  });

  it("matches canonical resource and origin with optional single trailing slash", () => {
    const origin = "https://bridge.example.test";
    expect(canonicalResourceUrl(origin)).toBe("https://bridge.example.test/mcp");

    expect(matchesResourceAudience("https://bridge.example.test", origin)).toBe(
      true,
    );
    expect(matchesResourceAudience("https://bridge.example.test/", origin)).toBe(
      true,
    );
    expect(
      matchesResourceAudience("https://bridge.example.test/mcp", origin),
    ).toBe(true);
    expect(
      matchesResourceAudience("https://bridge.example.test/mcp/", origin),
    ).toBe(true);

    expect(
      matchesResourceAudience("https://bridge.example.test/mcp#part", origin),
    ).toBe(false);
    expect(
      matchesResourceAudience("https://bridge.example.test/mcp?x=1", origin),
    ).toBe(false);
    expect(
      matchesResourceAudience("https://bridge.example.test/mcp//", origin),
    ).toBe(false);
    expect(
      matchesResourceAudience("https://other.example.test/mcp", origin),
    ).toBe(false);
    expect(
      matchesResourceAudience("https://bridge.example.test:8443/mcp", origin),
    ).toBe(false);
    expect(
      matchesResourceAudience("https://bridge.example.test/other", origin),
    ).toBe(false);
    expect(
      matchesResourceAudience("https://bridge.example.test/mcp/extra", origin),
    ).toBe(false);
    expect(matchesResourceAudience("not-a-url", origin)).toBe(false);
  });
});

describe("loadConfig and T3 runtime discovery", () => {
  it("loads from config.json, applies env overrides, and auto-discovers t3McpUrl", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-load-");
    const t3Home = await makeTempDir("t3-remote-mcp-t3home-");
    const userdataDir = path.join(t3Home, "userdata");
    await mkdir(userdataDir, { recursive: true });
    await writeFile(
      path.join(userdataDir, "server-runtime.json"),
      JSON.stringify({ origin: "http://127.0.0.1:3999/" }),
      "utf8",
    );

    const storedHash = hashOwnerSecret("stored-secret");
    await saveStoredConfig(configDir, {
      publicOrigin: "https://stored.example.test/",
      listenPort: 4200,
      t3AdminToken: "stored-admin-token",
      ownerSecretHash: storedHash,
    });

    const discovered = await discoverT3McpUrl({ T3CODE_HOME: t3Home });
    expect(discovered).toBe("http://127.0.0.1:3999/mcp");

    const fromDisk = await loadConfig({
      configDir,
      env: { T3CODE_HOME: t3Home },
    });
    expect(fromDisk).toEqual({
      configDir,
      publicOrigin: "https://stored.example.test",
      resourceUrl: "https://stored.example.test/mcp",
      listenHost: DEFAULT_LISTEN_HOST,
      listenPort: 4200,
      t3McpUrl: "http://127.0.0.1:3999/mcp",
      t3AdminToken: "stored-admin-token",
      t3McpToken: undefined,
      ownerSecretHash: storedHash,
      accessTokenTtlSeconds: DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenTtlSeconds: DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
      authRateLimitMaxAttempts: DEFAULT_AUTH_RATE_LIMIT_MAX,
      authRateLimitWindowMs: DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
    });

    const withOverrides = await loadConfig({
      configDir,
      env: {
        T3CODE_HOME: t3Home,
        T3_REMOTE_PUBLIC_ORIGIN: "https://override.example.test/",
        T3_REMOTE_LISTEN_HOST: "0.0.0.0",
        T3_REMOTE_LISTEN_PORT: "4500",
        T3_MCP_URL: "http://127.0.0.1:4774/mcp",
        T3_MCP_TOKEN: "override-mcp-token",
        T3_REMOTE_OWNER_SECRET: "override-secret",
        T3_REMOTE_ACCESS_TOKEN_TTL_SECONDS: "1800",
        T3_REMOTE_REFRESH_TOKEN_TTL_SECONDS: "86400",
        T3_REMOTE_RATE_LIMIT_MAX: "8",
        T3_REMOTE_RATE_LIMIT_WINDOW_MS: "60000",
      },
    });
    expect(withOverrides.publicOrigin).toBe("https://override.example.test");
    expect(withOverrides.resourceUrl).toBe("https://override.example.test/mcp");
    expect(withOverrides.listenHost).toBe("0.0.0.0");
    expect(withOverrides.listenPort).toBe(4500);
    expect(withOverrides.t3McpUrl).toBe("http://127.0.0.1:4774/mcp");
    expect(withOverrides.t3McpToken).toBe("override-mcp-token");
    expect(withOverrides.t3AdminToken).toBe("stored-admin-token");
    expect(
      verifyOwnerSecret("override-secret", withOverrides.ownerSecretHash),
    ).toBe(true);
    expect(withOverrides.accessTokenTtlSeconds).toBe(1800);
    expect(withOverrides.refreshTokenTtlSeconds).toBe(86400);
    expect(withOverrides.authRateLimitMaxAttempts).toBe(8);
    expect(withOverrides.authRateLimitWindowMs).toBe(60000);
  });

  it("supports env-only startup without a saved config.json", async () => {
    const emptyConfigDir = await makeTempDir("t3-remote-mcp-envonly-");
    const emptyT3Home = await makeTempDir("t3-remote-mcp-not3-");

    const config = await loadConfig({
      configDir: emptyConfigDir,
      env: {
        T3CODE_HOME: emptyT3Home,
        T3_REMOTE_PUBLIC_ORIGIN: "http://127.0.0.1:4123",
        T3_MCP_URL: "http://127.0.0.1:3774/mcp",
        T3_MCP_TOKEN: "direct-mcp-token",
        T3_REMOTE_OWNER_SECRET: "ephemeral-secret",
      },
    });

    expect(config.listenHost).toBe(DEFAULT_LISTEN_HOST);
    expect(config.listenPort).toBe(DEFAULT_LISTEN_PORT);
    expect(config.t3McpUrl).toBe("http://127.0.0.1:3774/mcp");
    expect(verifyOwnerSecret("ephemeral-secret", config.ownerSecretHash)).toBe(
      true,
    );
  });

  it("throws clear errors when required fields are missing or publicOrigin is invalid", async () => {
    const emptyConfigDir = await makeTempDir("t3-remote-mcp-invalid-");
    const emptyT3Home = await makeTempDir("t3-remote-mcp-empty-t3-");

    await expect(
      loadConfig({
        configDir: emptyConfigDir,
        env: {
          T3CODE_HOME: emptyT3Home,
          T3_MCP_URL: "http://127.0.0.1:3774/mcp",
          T3_MCP_TOKEN: "tok",
          T3_REMOTE_OWNER_SECRET: "sec",
        },
      }),
    ).rejects.toThrow(/publicOrigin|T3_REMOTE_PUBLIC_ORIGIN/i);

    await expect(
      loadConfig({
        configDir: emptyConfigDir,
        env: {
          T3CODE_HOME: emptyT3Home,
          T3_REMOTE_PUBLIC_ORIGIN: "http://public.example.test",
          T3_MCP_URL: "http://127.0.0.1:3774/mcp",
          T3_MCP_TOKEN: "tok",
          T3_REMOTE_OWNER_SECRET: "sec",
        },
      }),
    ).rejects.toThrow(/https/i);

    await expect(
      loadConfig({
        configDir: emptyConfigDir,
        env: {
          T3CODE_HOME: emptyT3Home,
          T3_REMOTE_PUBLIC_ORIGIN: "https://bridge.example.test",
          T3_MCP_URL: "http://127.0.0.1:3774/mcp",
          T3_MCP_TOKEN: "tok",
        },
      }),
    ).rejects.toThrow(/ownerSecret|T3_REMOTE_OWNER_SECRET/i);

    await expect(
      loadConfig({
        configDir: emptyConfigDir,
        env: {
          T3CODE_HOME: emptyT3Home,
          T3_REMOTE_PUBLIC_ORIGIN: "https://bridge.example.test",
          T3_MCP_TOKEN: "tok",
          T3_REMOTE_OWNER_SECRET: "sec",
        },
      }),
    ).rejects.toThrow(/T3_MCP_URL|server-runtime\.json/i);

    await expect(
      loadConfig({
        configDir: emptyConfigDir,
        env: {
          T3CODE_HOME: emptyT3Home,
          T3_REMOTE_PUBLIC_ORIGIN: "https://bridge.example.test",
          T3_MCP_URL: "http://127.0.0.1:3774/mcp",
          T3_REMOTE_OWNER_SECRET: "sec",
        },
      }),
    ).rejects.toThrow(/T3_MCP_TOKEN|T3_ADMIN_TOKEN/i);
  });
});

describe("createApp", () => {
  it("serves GET /health with status ok and Cache-Control: no-store", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-app-");
    const app = createApp({
      config: {
        configDir,
        publicOrigin: "https://bridge.example.test",
        resourceUrl: "https://bridge.example.test/mcp",
        listenHost: "127.0.0.1",
        listenPort: 0,
        t3McpUrl: "http://127.0.0.1:3774/mcp",
        t3McpToken: "sample-token",
        ownerSecretHash: hashOwnerSecret("sample-secret"),
        accessTokenTtlSeconds: DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
        refreshTokenTtlSeconds: DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
        authRateLimitMaxAttempts: DEFAULT_AUTH_RATE_LIMIT_MAX,
        authRateLimitWindowMs: DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
      },
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });

    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/health`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-powered-by")).toBeNull();
      await expect(response.json()).resolves.toEqual({
        status: "ok",
        service: "t3-remote-mcp",
        version: "0.1.0",
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("mounts optional oauth router at root when provided", async () => {
    const configDir = await makeTempDir("t3-remote-mcp-app-oauth-");
    const oauthRouter = express.Router();
    oauthRouter.get("/.well-known/oauth-authorization-server", (_req, res) => {
      res.status(200).json({ issuer: "https://bridge.example.test" });
    });
    const oauth: OAuthServerModule = {
      router: oauthRouter,
      verifier: {
        async verifyAccessToken() {
          throw new Error("not used");
        },
      },
      async close() {},
    };

    const app = createApp({
      config: {
        configDir,
        publicOrigin: "https://bridge.example.test",
        resourceUrl: "https://bridge.example.test/mcp",
        listenHost: "127.0.0.1",
        listenPort: 0,
        t3McpUrl: "http://127.0.0.1:3774/mcp",
        t3McpToken: "sample-token",
        ownerSecretHash: hashOwnerSecret("sample-secret"),
        accessTokenTtlSeconds: DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
        refreshTokenTtlSeconds: DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
        authRateLimitMaxAttempts: DEFAULT_AUTH_RATE_LIMIT_MAX,
        authRateLimitWindowMs: DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
      },
      oauth,
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });

    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(
        `http://127.0.0.1:${address.port}/.well-known/oauth-authorization-server`,
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        issuer: "https://bridge.example.test",
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
