import { createHash, randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  canonicalResourceUrl,
  matchesResourceAudience,
  writeSecureJsonFile,
} from "../config.js";

const MAX_PERSISTED_CLIENTS = 128;
const MAX_ACCESS_TOKENS = 256;
const MAX_REFRESH_TOKENS = 512;

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: ["authorization_code", "refresh_token"];
  responseTypes: ["code"];
  tokenEndpointAuthMethod: "none";
  issuedAt: number;
}

export interface AccessTokenRecord {
  tokenHash: string;
  clientId: string;
  resource: string;
  scopes: string[];
  familyId: string;
  issuedAtMs: number;
  expiresAtMs: number;
  revoked: boolean;
}

export interface RefreshTokenRecord {
  tokenHash: string;
  clientId: string;
  resource: string;
  scopes: string[];
  familyId: string;
  issuedAtMs: number;
  expiresAtMs: number;
  used: boolean;
  revoked: boolean;
}

export interface IssuedTokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  familyId: string;
}

export type RefreshRotationResult =
  | {
      ok: true;
      accessToken: string;
      refreshToken: string;
      expiresIn: number;
    }
  | {
      ok: false;
      error: "invalid_grant" | "invalid_target";
      description: string;
    };

export interface ClearedGrantsCount {
  clients: number;
  accessTokens: number;
  refreshTokens: number;
}

export interface OAuthStoreOptions {
  ownerSecretHash: string;
  matchesOwnerSecretHash?: (hash: string) => boolean;
  now?: () => number;
}

const clientRecordSchema = z.object({
  clientId: z.string().min(1),
  clientName: z.string().min(1),
  redirectUris: z.array(z.string().min(1)).min(1),
  grantTypes: z.tuple([z.literal("authorization_code"), z.literal("refresh_token")]),
  responseTypes: z.tuple([z.literal("code")]),
  tokenEndpointAuthMethod: z.literal("none"),
  issuedAt: z.number().int().nonnegative(),
});

const accessTokenRecordSchema = z.object({
  tokenHash: z.string().min(1),
  clientId: z.string().min(1),
  resource: z.string().min(1),
  scopes: z.array(z.string().min(1)),
  familyId: z.string().min(1),
  issuedAtMs: z.number().nonnegative(),
  expiresAtMs: z.number().nonnegative(),
  revoked: z.boolean(),
});

const refreshTokenRecordSchema = z.object({
  tokenHash: z.string().min(1),
  clientId: z.string().min(1),
  resource: z.string().min(1),
  scopes: z.array(z.string().min(1)),
  familyId: z.string().min(1),
  issuedAtMs: z.number().nonnegative(),
  expiresAtMs: z.number().nonnegative(),
  used: z.boolean(),
  revoked: z.boolean(),
});

const persistedStoreSchema = z.object({
  version: z.literal(1),
  ownerSecretHash: z.string().optional(),
  clients: z.record(z.string(), clientRecordSchema),
  accessTokens: z.record(z.string(), accessTokenRecordSchema),
  refreshTokens: z.record(z.string(), refreshTokenRecordSchema),
});

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

function sameClientRecord(a: OAuthClientRecord, b: OAuthClientRecord): boolean {
  return (
    a.clientId === b.clientId &&
    a.clientName === b.clientName &&
    a.issuedAt === b.issuedAt &&
    a.redirectUris.length === b.redirectUris.length &&
    a.redirectUris.every((uri, idx) => uri === b.redirectUris[idx])
  );
}

function trimTokenMap<T extends { issuedAtMs: number; revoked: boolean }>(
  map: Map<string, T>,
  maxSize: number,
): void {
  if (map.size <= maxSize) {
    return;
  }
  const ordered = Array.from(map.entries()).sort(([, a], [, b]) => {
    if (a.revoked !== b.revoked) {
      return a.revoked ? -1 : 1;
    }
    return a.issuedAtMs - b.issuedAtMs;
  });
  let toRemove = map.size - maxSize;
  for (const [key] of ordered) {
    if (toRemove <= 0) {
      break;
    }
    map.delete(key);
    toRemove -= 1;
  }
}

export function oauthStoreFilePath(configDir: string): string {
  return path.join(configDir, "oauth-store.json");
}

export class OAuthStore {
  readonly filePath: string;
  private readonly now: () => number;
  private ownerSecretHash: string;
  private readonly matchesOwnerSecretHash?: (hash: string) => boolean;
  private readonly clients = new Map<string, OAuthClientRecord>();
  private readonly accessTokens = new Map<string, AccessTokenRecord>();
  private readonly refreshTokens = new Map<string, RefreshTokenRecord>();
  private loaded = false;
  private lastDiskSignature: string | null = null;
  private operationQueue: Promise<void> = Promise.resolve();

  constructor(configDir: string, options: OAuthStoreOptions) {
    this.filePath = oauthStoreFilePath(configDir);
    this.now = options.now ?? (() => Date.now());
    this.ownerSecretHash = options.ownerSecretHash.toLowerCase();
    this.matchesOwnerSecretHash = options.matchesOwnerSecretHash;
  }

  private clearInMemory(): void {
    this.clients.clear();
    this.accessTokens.clear();
    this.refreshTokens.clear();
  }

  private async readDiskSignature(): Promise<string | null> {
    try {
      const info = await stat(this.filePath);
      return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  private runSerialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.operationQueue.then(operation);
    // Keep the queue alive even if one operation fails so later operations can proceed.
    this.operationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async syncFromDiskUnlocked(): Promise<void> {
    const signature = await this.readDiskSignature();
    if (this.loaded && signature === this.lastDiskSignature) {
      return;
    }
    if (signature === null) {
      this.clearInMemory();
      this.loaded = true;
      this.lastDiskSignature = null;
      return;
    }
    await this.loadFromDisk();
    this.loaded = true;
    this.lastDiskSignature = await this.readDiskSignature();
  }

  async load(): Promise<void> {
    await this.operationQueue;
    await this.syncFromDiskUnlocked();
  }

  private async loadFromDisk(): Promise<void> {
    let rawText: string;
    try {
      rawText = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.clearInMemory();
        return;
      }
      throw error;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (error) {
      throw new Error(
        `Failed to parse OAuth store at ${this.filePath}: ${(error as Error).message}`,
      );
    }

    const result = persistedStoreSchema.safeParse(parsedJson);
    if (!result.success) {
      throw new Error(
        `Invalid OAuth store at ${this.filePath}: ${result.error.issues.map((issue) => `${issue.path.join(".") || "store"}: ${issue.message}`).join("; ")}`,
      );
    }

    const storedHash = result.data.ownerSecretHash?.toLowerCase();
    if (storedHash === undefined) {
      this.clearInMemory();
      return;
    }
    // A plaintext override can verify the snapshot with its original scrypt salt.
    if (
      storedHash !== this.ownerSecretHash &&
      !this.matchesOwnerSecretHash?.(storedHash)
    ) {
      this.clearInMemory();
      return;
    }
    this.ownerSecretHash = storedHash;

    this.clients.clear();
    for (const [id, record] of Object.entries(result.data.clients)) {
      this.clients.set(id, record);
    }

    this.accessTokens.clear();
    for (const [hash, record] of Object.entries(result.data.accessTokens)) {
      this.accessTokens.set(hash, record);
    }

    this.refreshTokens.clear();
    for (const [hash, record] of Object.entries(result.data.refreshTokens)) {
      this.refreshTokens.set(hash, record);
    }

    this.pruneExpired();
  }

  private pruneExpired(): void {
    const currentMs = this.now();
    for (const [hash, record] of this.accessTokens.entries()) {
      if (record.expiresAtMs <= currentMs) {
        this.accessTokens.delete(hash);
      }
    }
    // Keep used refresh tokens until expiry so reuse detection stays active.
    for (const [hash, record] of this.refreshTokens.entries()) {
      if (record.expiresAtMs <= currentMs) {
        this.refreshTokens.delete(hash);
      }
    }
  }

  private enforceClientBound(): void {
    if (this.clients.size <= MAX_PERSISTED_CLIENTS) {
      return;
    }
    const currentMs = this.now();
    const activeClientIds = new Set<string>();
    for (const token of this.accessTokens.values()) {
      if (!token.revoked && token.expiresAtMs > currentMs) {
        activeClientIds.add(token.clientId);
      }
    }
    for (const token of this.refreshTokens.values()) {
      if (!token.revoked && !token.used && token.expiresAtMs > currentMs) {
        activeClientIds.add(token.clientId);
      }
    }

    const candidates = Array.from(this.clients.values()).sort((a, b) => {
      const aActive = activeClientIds.has(a.clientId) ? 1 : 0;
      const bActive = activeClientIds.has(b.clientId) ? 1 : 0;
      if (aActive !== bActive) {
        return aActive - bActive;
      }
      return a.issuedAt - b.issuedAt;
    });

    let toRemove = this.clients.size - MAX_PERSISTED_CLIENTS;
    for (const candidate of candidates) {
      if (toRemove <= 0) {
        break;
      }
      this.clients.delete(candidate.clientId);
      this.revokeClientTokens(candidate.clientId);
      toRemove -= 1;
    }
  }

  private revokeClientTokens(clientId: string): void {
    for (const record of this.accessTokens.values()) {
      if (record.clientId === clientId) {
        record.revoked = true;
      }
    }
    for (const record of this.refreshTokens.values()) {
      if (record.clientId === clientId) {
        record.revoked = true;
      }
    }
  }

  private snapshot(): z.infer<typeof persistedStoreSchema> {
    this.pruneExpired();
    trimTokenMap(this.accessTokens, MAX_ACCESS_TOKENS);
    trimTokenMap(this.refreshTokens, MAX_REFRESH_TOKENS);
    this.enforceClientBound();
    return {
      version: 1,
      ownerSecretHash: this.ownerSecretHash,
      clients: Object.fromEntries(this.clients.entries()),
      accessTokens: Object.fromEntries(this.accessTokens.entries()),
      refreshTokens: Object.fromEntries(this.refreshTokens.entries()),
    };
  }

  private async persistUnlocked(): Promise<void> {
    await writeSecureJsonFile(this.filePath, this.snapshot());
    this.loaded = true;
    this.lastDiskSignature = await this.readDiskSignature();
  }

  async saveApprovedClient(
    record: OAuthClientRecord,
  ): Promise<OAuthClientRecord> {
    return this.runSerialized(async () => {
      await this.syncFromDiskUnlocked();
      const existing = this.clients.get(record.clientId);
      if (existing && sameClientRecord(existing, record)) {
        return existing;
      }
      const stored: OAuthClientRecord = {
        ...record,
        redirectUris: [...record.redirectUris],
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
      };
      this.clients.set(stored.clientId, stored);
      await this.persistUnlocked();
      return stored;
    });
  }

  async getClient(clientId: string): Promise<OAuthClientRecord | null> {
    await this.load();
    return this.clients.get(clientId) ?? null;
  }

  async issueTokenPair(input: {
    clientId: string;
    resource: string;
    scopes: string[];
    accessTokenTtlSeconds: number;
    refreshTokenTtlSeconds: number;
    familyId?: string;
  }): Promise<IssuedTokenPair> {
    return this.runSerialized(async () => {
      await this.syncFromDiskUnlocked();
      const currentMs = this.now();
      const familyId = input.familyId ?? randomBytes(16).toString("base64url");
      const accessToken = generateOpaqueToken(32);
      const refreshToken = generateOpaqueToken(32);
      const accessHash = hashToken(accessToken);
      const refreshHash = hashToken(refreshToken);

      this.accessTokens.set(accessHash, {
        tokenHash: accessHash,
        clientId: input.clientId,
        resource: input.resource,
        scopes: [...input.scopes],
        familyId,
        issuedAtMs: currentMs,
        expiresAtMs: currentMs + input.accessTokenTtlSeconds * 1000,
        revoked: false,
      });

      this.refreshTokens.set(refreshHash, {
        tokenHash: refreshHash,
        clientId: input.clientId,
        resource: input.resource,
        scopes: [...input.scopes],
        familyId,
        issuedAtMs: currentMs,
        expiresAtMs: currentMs + input.refreshTokenTtlSeconds * 1000,
        used: false,
        revoked: false,
      });

      await this.persistUnlocked();
      return {
        accessToken,
        refreshToken,
        expiresIn: input.accessTokenTtlSeconds,
        familyId,
      };
    });
  }

  async verifyAccessToken(token: string): Promise<AccessTokenRecord | null> {
    await this.load();
    if (token.length === 0) {
      return null;
    }
    const record = this.accessTokens.get(hashToken(token));
    if (!record || record.revoked || record.expiresAtMs <= this.now()) {
      return null;
    }
    return record;
  }

  private revokeFamily(familyId: string): boolean {
    let changed = false;
    for (const record of this.accessTokens.values()) {
      if (record.familyId === familyId && !record.revoked) {
        record.revoked = true;
        changed = true;
      }
    }
    for (const record of this.refreshTokens.values()) {
      if (record.familyId === familyId && !record.revoked) {
        record.revoked = true;
        changed = true;
      }
    }
    return changed;
  }

  async revokeToken(input: {
    token: string;
    clientId: string;
    tokenTypeHint?: string;
  }): Promise<{ revoked: boolean }> {
    return this.runSerialized(async () => {
      await this.syncFromDiskUnlocked();
      if (input.token.length === 0) {
        return { revoked: false };
      }
      const tokenHash = hashToken(input.token);
      const checkAccessFirst = input.tokenTypeHint !== "refresh_token";
      const record = checkAccessFirst
        ? (this.accessTokens.get(tokenHash) ?? this.refreshTokens.get(tokenHash))
        : (this.refreshTokens.get(tokenHash) ?? this.accessTokens.get(tokenHash));

      if (!record || record.clientId !== input.clientId) {
        return { revoked: false };
      }

      const changed = this.revokeFamily(record.familyId);
      if (changed) {
        await this.persistUnlocked();
      }
      return { revoked: changed };
    });
  }

  async clearAllGrants(): Promise<ClearedGrantsCount> {
    return this.runSerialized(async () => {
      await this.syncFromDiskUnlocked();
      const counts: ClearedGrantsCount = {
        clients: this.clients.size,
        accessTokens: this.accessTokens.size,
        refreshTokens: this.refreshTokens.size,
      };
      this.clearInMemory();
      await this.persistUnlocked();
      return counts;
    });
  }

  async rotateRefreshToken(input: {
    refreshToken: string;
    clientId: string;
    resource?: string;
    publicOrigin: string;
    accessTokenTtlSeconds: number;
    refreshTokenTtlSeconds: number;
  }): Promise<RefreshRotationResult> {
    return this.runSerialized(async () => {
      await this.syncFromDiskUnlocked();
      const currentMs = this.now();
      const record = this.refreshTokens.get(hashToken(input.refreshToken));
      if (!record) {
        return {
          ok: false,
          error: "invalid_grant",
          description: "Refresh token is invalid.",
        };
      }

      if (record.used) {
        if (this.revokeFamily(record.familyId)) {
          await this.persistUnlocked();
        }
        return {
          ok: false,
          error: "invalid_grant",
          description: "Refresh token has already been used.",
        };
      }

      if (record.revoked || record.expiresAtMs <= currentMs) {
        return {
          ok: false,
          error: "invalid_grant",
          description: "Refresh token is expired or revoked.",
        };
      }

      if (record.clientId !== input.clientId) {
        return {
          ok: false,
          error: "invalid_grant",
          description: "Refresh token was not issued to this client.",
        };
      }

      if (input.resource !== undefined && input.resource.length > 0) {
        if (
          !matchesResourceAudience(input.resource, input.publicOrigin) ||
          canonicalResourceUrl(input.publicOrigin) !== record.resource
        ) {
          return {
            ok: false,
            error: "invalid_target",
            description: "Requested resource does not match this server.",
          };
        }
      }

      if (!matchesResourceAudience(record.resource, input.publicOrigin)) {
        return {
          ok: false,
          error: "invalid_grant",
          description: "Refresh token audience does not match this server.",
        };
      }

      record.used = true;

      const accessToken = generateOpaqueToken(32);
      const refreshToken = generateOpaqueToken(32);
      const accessHash = hashToken(accessToken);
      const refreshHash = hashToken(refreshToken);

      this.accessTokens.set(accessHash, {
        tokenHash: accessHash,
        clientId: record.clientId,
        resource: record.resource,
        scopes: [...record.scopes],
        familyId: record.familyId,
        issuedAtMs: currentMs,
        expiresAtMs: currentMs + input.accessTokenTtlSeconds * 1000,
        revoked: false,
      });

      this.refreshTokens.set(refreshHash, {
        tokenHash: refreshHash,
        clientId: record.clientId,
        resource: record.resource,
        scopes: [...record.scopes],
        familyId: record.familyId,
        issuedAtMs: currentMs,
        expiresAtMs: currentMs + input.refreshTokenTtlSeconds * 1000,
        used: false,
        revoked: false,
      });

      await this.persistUnlocked();
      return {
        ok: true,
        accessToken,
        refreshToken,
        expiresIn: input.accessTokenTtlSeconds,
      };
    });
  }

  async close(): Promise<void> {
    await this.operationQueue;
  }
}
