import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { writeSecureJsonFile } from "../config.js";
import type { T3CredentialProvider } from "../contracts.js";

const DEFAULT_RENEW_WINDOW_SECONDS = 3600;
const OAUTH_CLIENT_NAME = "t3-remote-mcp";
const OAUTH_REDIRECT_URI = "http://127.0.0.1/callback";
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

const cachedCredentialSchema = z.object({
  t3Origin: z.string().min(1),
  adminTokenFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  accessToken: z.string().min(1),
  expiresAt: z.number().finite(),
  issuedAt: z.number().finite(),
  scope: z.string().optional(),
});

const registerResponseSchema = z.object({
  client_id: z.string().min(1),
});

const approvalResponseSchema = z.object({
  csrfToken: z.string().min(1),
});

const decisionResponseSchema = z.object({
  redirectTo: z.string().min(1),
});

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().min(1),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
});

type CachedCredential = z.infer<typeof cachedCredentialSchema>;

export interface T3CredentialManagerOptions {
  t3McpUrl: string;
  configDir: string;
  t3AdminToken?: string;
  t3McpToken?: string;
  renewWindowSeconds?: number;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class T3CredentialError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "T3CredentialError";
    this.status = status;
  }
}

export function credentialFilePath(configDir: string): string {
  return path.join(configDir, "t3-credential.json");
}

function fingerprintAdminToken(adminToken: string): string {
  return createHash("sha256").update(adminToken, "utf8").digest("hex");
}

function normalizeResourceUrl(rawUrl: string): { origin: string; resourceUrl: string } {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  return {
    origin: parsed.origin,
    resourceUrl: trimmed,
  };
}

function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  return { codeVerifier, codeChallenge };
}

async function readErrorSummary(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) {
      return res.statusText || "empty response";
    }
    try {
      const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
      if (typeof parsed.message === "string" && parsed.message.length > 0) {
        return parsed.message;
      }
      if (typeof parsed.error === "string" && parsed.error.length > 0) {
        return parsed.error;
      }
    } catch {
      // Fall through to plain text preview.
    }
    return text.slice(0, 200);
  } catch {
    return res.statusText || "unreadable response";
  }
}

export class T3CredentialManager implements T3CredentialProvider {
  private readonly t3Origin: string;
  private readonly resourceUrl: string;
  private readonly configDir: string;
  private readonly t3AdminToken?: string;
  private readonly adminTokenFingerprint?: string;
  private readonly t3McpToken?: string;
  private readonly renewWindowMs: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  private cached: CachedCredential | null = null;
  private diskChecked = false;
  private inFlightRenewal: Promise<string> | null = null;
  private readonly activeControllers = new Set<AbortController>();
  private closed = false;

  constructor(options: T3CredentialManagerOptions) {
    if (!options.t3AdminToken && !options.t3McpToken) {
      throw new T3CredentialError(
        "Missing T3 backend credentials. Configure t3AdminToken or t3McpToken.",
      );
    }

    const { origin, resourceUrl } = normalizeResourceUrl(options.t3McpUrl);
    this.t3Origin = origin;
    this.resourceUrl = resourceUrl;
    this.configDir = options.configDir;
    this.t3AdminToken = options.t3AdminToken;
    this.adminTokenFingerprint = options.t3AdminToken
      ? fingerprintAdminToken(options.t3AdminToken)
      : undefined;
    this.t3McpToken = options.t3McpToken;
    this.renewWindowMs =
      (options.renewWindowSeconds ?? DEFAULT_RENEW_WINDOW_SECONDS) * 1000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  async getToken(): Promise<string> {
    if (this.closed) {
      throw new T3CredentialError("T3 credential manager is closed.");
    }

    if (!this.t3AdminToken) {
      return this.t3McpToken as string;
    }

    if (this.cached && this.isFresh(this.cached)) {
      return this.cached.accessToken;
    }

    if (!this.diskChecked) {
      this.diskChecked = true;
      const fromDisk = await this.readCachedFromDisk();
      if (fromDisk && this.isFresh(fromDisk)) {
        this.cached = fromDisk;
        return fromDisk.accessToken;
      }
    }

    return this.runSingleFlightRenewal();
  }

  async invalidateAndRefresh(): Promise<string | null> {
    if (this.closed) {
      throw new T3CredentialError("T3 credential manager is closed.");
    }

    if (!this.t3AdminToken) {
      return null;
    }

    this.cached = null;
    this.diskChecked = true;
    return this.runSingleFlightRenewal();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cached = null;
    this.inFlightRenewal = null;
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
  }

  private isFresh(credential: CachedCredential): boolean {
    return (
      credential.t3Origin === this.t3Origin &&
      credential.adminTokenFingerprint === this.adminTokenFingerprint &&
      credential.expiresAt - this.now() > this.renewWindowMs
    );
  }

  private async readCachedFromDisk(): Promise<CachedCredential | null> {
    if (!this.adminTokenFingerprint) {
      return null;
    }

    const filePath = credentialFilePath(this.configDir);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      return null;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return null;
    }

    const parsed = cachedCredentialSchema.safeParse(parsedJson);
    if (
      !parsed.success ||
      parsed.data.t3Origin !== this.t3Origin ||
      parsed.data.adminTokenFingerprint !== this.adminTokenFingerprint
    ) {
      return null;
    }
    return parsed.data;
  }

  private runSingleFlightRenewal(): Promise<string> {
    if (this.inFlightRenewal) {
      return this.inFlightRenewal;
    }

    const renewal = this.mintFullAccessToken().finally(() => {
      if (this.inFlightRenewal === renewal) {
        this.inFlightRenewal = null;
      }
    });
    this.inFlightRenewal = renewal;
    return renewal;
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timer.unref?.();

    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(controller);
    }
  }

  private async mintFullAccessToken(): Promise<string> {
    const adminToken = this.t3AdminToken;
    if (!adminToken) {
      throw new T3CredentialError("Admin token is not configured.");
    }

    // Step 1: Register an ephemeral public MCP OAuth client (HTTP 201 on live T3).
    const registerRes = await this.fetchWithTimeout(
      `${this.t3Origin}/oauth/mcp/register`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          client_name: OAUTH_CLIENT_NAME,
          redirect_uris: [OAUTH_REDIRECT_URI],
          token_endpoint_auth_method: "none",
        }),
      },
    );
    if (!registerRes.ok) {
      const detail = await readErrorSummary(registerRes);
      throw new T3CredentialError(
        `T3 OAuth client registration failed with HTTP ${registerRes.status}: ${detail}`,
        registerRes.status,
      );
    }
    const registered = registerResponseSchema.parse(await registerRes.json());

    // Step 2: Request approval metadata and CSRF token using the admin session.
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const authorization = {
      response_type: "code",
      client_id: registered.client_id,
      redirect_uri: OAUTH_REDIRECT_URI,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      resource: this.resourceUrl,
    };

    const approvalRes = await this.fetchWithTimeout(
      `${this.t3Origin}/oauth/mcp/approval`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify(authorization),
      },
    );
    if (!approvalRes.ok) {
      const detail = await readErrorSummary(approvalRes);
      throw new T3CredentialError(
        `T3 OAuth approval failed with HTTP ${approvalRes.status}: ${detail}`,
        approvalRes.status,
      );
    }
    const approval = approvalResponseSchema.parse(await approvalRes.json());

    // Step 3: Approve full-access scope via browser-session decision.
    const decisionRes = await this.fetchWithTimeout(
      `${this.t3Origin}/oauth/mcp/decision`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          authorization,
          decision: {
            _tag: "browser-session",
            access: "full-access",
            csrfToken: approval.csrfToken,
          },
        }),
      },
    );
    if (!decisionRes.ok) {
      const detail = await readErrorSummary(decisionRes);
      throw new T3CredentialError(
        `T3 OAuth decision failed with HTTP ${decisionRes.status}: ${detail}`,
        decisionRes.status,
      );
    }
    const decision = decisionResponseSchema.parse(await decisionRes.json());

    let code: string | null = null;
    try {
      code = new URL(decision.redirectTo).searchParams.get("code");
    } catch {
      code = null;
    }
    if (!code) {
      throw new T3CredentialError(
        "T3 OAuth decision redirect did not include an authorization code.",
      );
    }

    // Step 4: Exchange authorization code + PKCE verifier for the 30-day MCP token.
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: OAUTH_REDIRECT_URI,
      client_id: registered.client_id,
      code_verifier: codeVerifier,
      resource: this.resourceUrl,
    });

    const tokenRes = await this.fetchWithTimeout(
      `${this.t3Origin}/oauth/mcp/token`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: tokenBody.toString(),
      },
    );
    if (!tokenRes.ok) {
      const detail = await readErrorSummary(tokenRes);
      throw new T3CredentialError(
        `T3 OAuth token exchange failed with HTTP ${tokenRes.status}: ${detail}`,
        tokenRes.status,
      );
    }
    const tokenPayload = tokenResponseSchema.parse(await tokenRes.json());

    const issuedAt = this.now();
    const record: CachedCredential = {
      t3Origin: this.t3Origin,
      adminTokenFingerprint: fingerprintAdminToken(adminToken),
      accessToken: tokenPayload.access_token,
      issuedAt,
      expiresAt: issuedAt + tokenPayload.expires_in * 1000,
      ...(tokenPayload.scope ? { scope: tokenPayload.scope } : {}),
    };

    if (!this.closed) {
      await writeSecureJsonFile(credentialFilePath(this.configDir), record);
      this.cached = record;
    }

    return record.accessToken;
  }
}
