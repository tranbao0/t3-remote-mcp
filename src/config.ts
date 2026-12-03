import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { AppConfig, StoredConfig } from "./contracts.js";

export const DEFAULT_LISTEN_HOST = "127.0.0.1";
export const DEFAULT_LISTEN_PORT = 4123;
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 3600;
export const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600;
export const DEFAULT_AUTH_RATE_LIMIT_MAX = 5;
export const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

const SCRYPT_PREFIX = "scrypt";
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_LENGTH = 64;
const HEX_PATTERN = /^[0-9a-f]+$/i;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

const ownerSecretHashSchema = z
  .string()
  .refine(isValidOwnerSecretHash, "Invalid ownerSecretHash format");

const storedConfigSchema = z.object({
  publicOrigin: z.string().min(1),
  listenHost: z.string().min(1).optional(),
  listenPort: z.number().int().min(0).max(65535).optional(),
  t3McpUrl: z.string().min(1).optional(),
  t3AdminToken: z.string().min(1).optional(),
  t3McpToken: z.string().min(1).optional(),
  ownerSecretHash: ownerSecretHashSchema,
  accessTokenTtlSeconds: z.number().int().positive().optional(),
  refreshTokenTtlSeconds: z.number().int().positive().optional(),
});

const appConfigSchema = z.object({
  configDir: z.string().min(1),
  publicOrigin: z.string().min(1),
  resourceUrl: z.string().min(1),
  listenHost: z.string().min(1),
  listenPort: z.number().int().min(0).max(65535),
  t3McpUrl: z.string().min(1),
  t3AdminToken: z.string().min(1).optional(),
  t3McpToken: z.string().min(1).optional(),
  ownerSecretHash: ownerSecretHashSchema,
  accessTokenTtlSeconds: z.number().int().positive(),
  refreshTokenTtlSeconds: z.number().int().positive(),
  authRateLimitMaxAttempts: z.number().int().positive(),
  authRateLimitWindowMs: z.number().int().positive(),
});

const t3RuntimeSchema = z.object({
  origin: z.string().min(1),
});

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function isValidOwnerSecretHash(value: string): boolean {
  const parts = value.split("$");
  if (parts.length !== 3 || parts[0] !== SCRYPT_PREFIX) {
    return false;
  }
  const [, saltHex, derivedHex] = parts;
  if (
    !saltHex ||
    !derivedHex ||
    saltHex.length % 2 !== 0 ||
    derivedHex.length % 2 !== 0
  ) {
    return false;
  }
  return HEX_PATTERN.test(saltHex) && HEX_PATTERN.test(derivedHex);
}

function parseOptionalIntEnv(
  raw: string | undefined,
  envName: string,
): number | undefined {
  const value = nonEmpty(raw);
  if (value === undefined) {
    return undefined;
  }
  if (!/^-?\d+$/.test(value)) {
    throw new Error(`${envName} must be an integer.`);
  }
  return Number.parseInt(value, 10);
}

function validateT3McpUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid T3_MCP_URL: "${raw}". Expected an http or https URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid T3_MCP_URL: "${raw}". Expected an http or https URL.`);
  }
  if (trimmed.includes("#")) {
    throw new Error(`Invalid T3_MCP_URL: "${raw}". Fragments are not allowed.`);
  }
  return trimmed;
}

export function resolveConfigDir(env?: NodeJS.ProcessEnv): string {
  const source = env ?? process.env;
  const override = nonEmpty(source.T3_REMOTE_MCP_CONFIG_DIR);
  if (override) {
    return override;
  }
  const home = nonEmpty(source.HOME) ?? os.homedir();
  return path.join(home, ".config", "t3-remote-mcp");
}

export function configFilePath(configDir: string): string {
  return path.join(configDir, "config.json");
}

async function ensureSecureDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  await chmod(dirPath, 0o700);
}

export async function writeSecureJsonFile(
  filePath: string,
  value: unknown,
): Promise<void> {
  const parentDir = path.dirname(filePath);
  await ensureSecureDir(parentDir);

  const tempPath = path.join(
    parentDir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const payload = `${JSON.stringify(value, null, 2)}\n`;

  try {
    await writeFile(tempPath, payload, { encoding: "utf8", mode: 0o600 });
    await chmod(tempPath, 0o600);
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export function hashOwnerSecret(secret: string): string {
  if (secret.length === 0) {
    throw new Error("Owner secret must not be empty.");
  }
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = scryptSync(secret, salt, SCRYPT_KEY_LENGTH);
  return `${SCRYPT_PREFIX}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function verifyOwnerSecret(secret: string, storedHash: string): boolean {
  if (!isValidOwnerSecretHash(storedHash)) {
    return false;
  }
  const [, saltHex, derivedHex] = storedHash.split("$");
  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(derivedHex, "hex");
  if (salt.length === 0 || expected.length === 0) {
    return false;
  }
  const actual = scryptSync(secret, salt, expected.length);
  if (actual.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

export function normalizePublicOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("publicOrigin must not be empty.");
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error(
      `Invalid publicOrigin "${raw}": query strings and fragments are not allowed.`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid publicOrigin "${raw}": expected a valid URL.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      `Invalid publicOrigin "${raw}": userinfo credentials are not allowed.`,
    );
  }

  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp =
    parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(
      `Invalid publicOrigin "${raw}": must use https (http is allowed only for 127.0.0.1 or localhost).`,
    );
  }

  if (!/^\/+$/.test(parsed.pathname)) {
    throw new Error(
      `Invalid publicOrigin "${raw}": must not include a path component.`,
    );
  }

  return parsed.origin;
}

export function canonicalResourceUrl(publicOrigin: string): string {
  return `${normalizePublicOrigin(publicOrigin)}/mcp`;
}

export function parseOriginPort(origin: string): number | null {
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

export function matchesResourceAudience(
  presented: string,
  publicOrigin: string,
): boolean {
  if (presented.length === 0 || presented.trim() !== presented) {
    return false;
  }
  if (presented.includes("#") || presented.includes("?")) {
    return false;
  }

  let normalizedOrigin: string;
  try {
    normalizedOrigin = normalizePublicOrigin(publicOrigin);
  } catch {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(presented);
  } catch {
    return false;
  }

  if (parsed.username || parsed.password) {
    return false;
  }
  if (parsed.origin !== normalizedOrigin) {
    return false;
  }

  // Accept <origin>, <origin>/, <origin>/mcp, and <origin>/mcp/.
  return (
    parsed.pathname === "/" ||
    parsed.pathname === "/mcp" ||
    parsed.pathname === "/mcp/"
  );
}

export async function discoverT3McpUrl(
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  const source = env ?? process.env;
  const home = nonEmpty(source.HOME) ?? os.homedir();
  const t3Home = nonEmpty(source.T3CODE_HOME) ?? path.join(home, ".t3");
  const runtimePath = path.join(t3Home, "userdata", "server-runtime.json");

  let rawText: string;
  try {
    rawText = await readFile(runtimePath, "utf8");
  } catch {
    return null;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return null;
  }

  const parsed = t3RuntimeSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return null;
  }

  const rawOrigin = parsed.data.origin.trim();
  if (rawOrigin.includes("?") || rawOrigin.includes("#")) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(rawOrigin);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }

  return `${rawOrigin.replace(/\/+$/, "")}/mcp`;
}

export async function readStoredConfig(
  configDir: string,
): Promise<StoredConfig | null> {
  const filePath = configFilePath(configDir);
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `Failed to parse config file at ${filePath}: ${(error as Error).message}`,
    );
  }

  const result = storedConfigSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new Error(
      `Invalid config file at ${filePath}: ${result.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; ")}`,
    );
  }

  return result.data;
}

export async function saveStoredConfig(
  configDir: string,
  config: StoredConfig,
): Promise<string> {
  const parsed = storedConfigSchema.parse({
    ...config,
    publicOrigin: normalizePublicOrigin(config.publicOrigin),
  });
  const filePath = configFilePath(configDir);
  await writeSecureJsonFile(filePath, parsed);
  return filePath;
}

export async function loadConfig(options?: {
  configDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<AppConfig> {
  const env = options?.env ?? process.env;
  const configDir = options?.configDir ?? resolveConfigDir(env);
  const stored = await readStoredConfig(configDir);

  const rawPublicOrigin =
    nonEmpty(env.T3_REMOTE_PUBLIC_ORIGIN) ?? stored?.publicOrigin;
  if (!rawPublicOrigin) {
    throw new Error(
      "Missing publicOrigin. Set T3_REMOTE_PUBLIC_ORIGIN or configure publicOrigin in config.json.",
    );
  }
  const publicOrigin = normalizePublicOrigin(rawPublicOrigin);
  const resourceUrl = canonicalResourceUrl(publicOrigin);

  const rawOwnerSecret = nonEmpty(env.T3_REMOTE_OWNER_SECRET);
  const rawOwnerSecretHash =
    nonEmpty(env.T3_REMOTE_OWNER_SECRET_HASH) ?? stored?.ownerSecretHash;

  let ownerSecretHash: string;
  if (rawOwnerSecret !== undefined) {
    ownerSecretHash = hashOwnerSecret(rawOwnerSecret);
  } else if (rawOwnerSecretHash !== undefined) {
    if (!isValidOwnerSecretHash(rawOwnerSecretHash)) {
      throw new Error(
        "Invalid ownerSecretHash. Expected scrypt$<saltHex>$<derivedHex>.",
      );
    }
    ownerSecretHash = rawOwnerSecretHash;
  } else {
    throw new Error(
      "Missing owner secret. Set T3_REMOTE_OWNER_SECRET, T3_REMOTE_OWNER_SECRET_HASH, or ownerSecretHash in config.json.",
    );
  }

  const rawT3McpUrl =
    nonEmpty(env.T3_MCP_URL) ??
    stored?.t3McpUrl ??
    (await discoverT3McpUrl(env));
  if (!rawT3McpUrl) {
    throw new Error(
      "Unable to determine T3 MCP URL. Set T3_MCP_URL or start T3 Code so $T3CODE_HOME/userdata/server-runtime.json is available.",
    );
  }
  const t3McpUrl = validateT3McpUrl(rawT3McpUrl);

  const t3AdminToken = nonEmpty(env.T3_ADMIN_TOKEN) ?? stored?.t3AdminToken;
  const t3McpToken = nonEmpty(env.T3_MCP_TOKEN) ?? stored?.t3McpToken;
  if (!t3McpToken && !t3AdminToken) {
    throw new Error(
      "Missing T3 backend credentials. Provide T3_MCP_TOKEN or T3_ADMIN_TOKEN (via environment or config.json).",
    );
  }

  const listenHost =
    nonEmpty(env.T3_REMOTE_LISTEN_HOST) ??
    stored?.listenHost ??
    DEFAULT_LISTEN_HOST;
  const listenPort =
    parseOptionalIntEnv(env.T3_REMOTE_LISTEN_PORT, "T3_REMOTE_LISTEN_PORT") ??
    stored?.listenPort ??
    DEFAULT_LISTEN_PORT;

  const accessTokenTtlSeconds =
    parseOptionalIntEnv(
      env.T3_REMOTE_ACCESS_TOKEN_TTL_SECONDS,
      "T3_REMOTE_ACCESS_TOKEN_TTL_SECONDS",
    ) ??
    stored?.accessTokenTtlSeconds ??
    DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  const refreshTokenTtlSeconds =
    parseOptionalIntEnv(
      env.T3_REMOTE_REFRESH_TOKEN_TTL_SECONDS,
      "T3_REMOTE_REFRESH_TOKEN_TTL_SECONDS",
    ) ??
    stored?.refreshTokenTtlSeconds ??
    DEFAULT_REFRESH_TOKEN_TTL_SECONDS;
  const authRateLimitMaxAttempts =
    parseOptionalIntEnv(
      env.T3_REMOTE_RATE_LIMIT_MAX,
      "T3_REMOTE_RATE_LIMIT_MAX",
    ) ?? DEFAULT_AUTH_RATE_LIMIT_MAX;
  const authRateLimitWindowMs =
    parseOptionalIntEnv(
      env.T3_REMOTE_RATE_LIMIT_WINDOW_MS,
      "T3_REMOTE_RATE_LIMIT_WINDOW_MS",
    ) ?? DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS;

  const validated = appConfigSchema.safeParse({
    configDir,
    publicOrigin,
    resourceUrl,
    listenHost,
    listenPort,
    t3McpUrl,
    t3AdminToken,
    t3McpToken,
    ownerSecretHash,
    accessTokenTtlSeconds,
    refreshTokenTtlSeconds,
    authRateLimitMaxAttempts,
    authRateLimitWindowMs,
  });

  if (!validated.success) {
    throw new Error(
      `Invalid configuration: ${validated.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; ")}`,
    );
  }

  if (rawOwnerSecret === undefined) {
    return validated.data;
  }
  return {
    ...validated.data,
    matchesOwnerSecretHash: (hash) => verifyOwnerSecret(rawOwnerSecret, hash),
  };
}
