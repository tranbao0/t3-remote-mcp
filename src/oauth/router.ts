import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import express from "express";
import type { NextFunction, Request, Response, Router } from "express";
import {
  canonicalResourceUrl,
  matchesResourceAudience,
  normalizePublicOrigin,
  verifyOwnerSecret,
} from "../config.js";
import type { AppConfig } from "../contracts.js";
import { AuthRateLimiter, BoundedSourceMap } from "./rateLimit.js";
import {
  generateOpaqueToken,
  type OAuthClientRecord,
  type OAuthStore,
} from "./store.js";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);
const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;
const PENDING_CLIENT_TTL_MS = 10 * 60 * 1000;
const PENDING_APPROVAL_TTL_MS = 5 * 60 * 1000;
const AUTH_CODE_TTL_MS = 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 1000;
const MAX_PENDING_CLIENTS_PER_SOURCE = 8;
const MAX_PENDING_CLIENTS_TOTAL = 256;
const MAX_PENDING_APPROVALS_PER_SOURCE = 8;
const MAX_PENDING_APPROVALS_TOTAL = 256;
const MAX_REGISTRATIONS_PER_WINDOW = 20;
const MAX_REVOCATIONS_PER_WINDOW = 30;
const MAX_AUTH_CODES = 256;
const MAX_REDIRECT_URIS = 20;
const MAX_CLIENT_NAME_LENGTH = 120;
const DEFAULT_SCOPES = ["t3"];
const SUPPORTED_GRANT_TYPES = new Set(["authorization_code", "refresh_token"]);
const HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";

interface PendingApproval {
  approvalId: string;
  clientRecord: OAuthClientRecord;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  resource: string;
  expiresAtMs: number;
}

interface AuthorizationCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  expiresAtMs: number;
}

export interface CreateOAuthRouterOptions {
  config: AppConfig;
  store: OAuthStore;
  rateLimiter: AuthRateLimiter;
  now?: () => number;
}

export interface OAuthRouterHandle {
  router: Router;
  stop(): void;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function setHtmlSecurityHeaders(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", HTML_CSP);
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
}

function renderPage(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
  body { margin: 0; padding: 24px 16px; display: flex; justify-content: center; }
  main { width: 100%; max-width: 420px; border: 1px solid currentColor; border-radius: 10px; padding: 24px; box-sizing: border-box; }
  h1 { margin: 0 0 16px; font-size: 1.25rem; }
  dl { margin: 0 0 16px; }
  dt { font-size: 0.85rem; opacity: 0.75; }
  dd { margin: 2px 0 12px; font-weight: 600; word-break: break-word; }
  label { display: block; margin-bottom: 6px; font-size: 0.9rem; }
  input[type="password"] { width: 100%; padding: 10px; font-size: 1rem; box-sizing: border-box; margin-bottom: 16px; }
  .actions { display: flex; gap: 10px; }
  button { flex: 1; padding: 10px 14px; font-size: 1rem; cursor: pointer; }
  .error { margin: 0 0 16px; padding: 10px; border: 1px solid #c62828; color: #c62828; border-radius: 6px; }
</style>
</head>
<body>
<main>
${bodyHtml}
</main>
</body>
</html>`;
}

function renderErrorPage(title: string, message: string): string {
  return renderPage(
    title,
    `<h1>${escapeHtml(title)}</h1>\n<p class="error">${escapeHtml(message)}</p>`,
  );
}

function renderApprovalForm(
  pending: PendingApproval,
  errorMessage?: string,
): string {
  const redirectHost = new URL(pending.redirectUri).host;
  const errorBlock = errorMessage
    ? `<p class="error" role="alert">${escapeHtml(errorMessage)}</p>\n`
    : "";

  return renderPage(
    "Authorize T3 Remote MCP",
    `<h1>Authorize T3 Remote MCP</h1>
${errorBlock}<dl>
  <dt>Client</dt>
  <dd>${escapeHtml(pending.clientRecord.clientName)}</dd>
  <dt>Redirect host</dt>
  <dd>${escapeHtml(redirectHost)}</dd>
</dl>
<form method="post" action="/authorize">
  <input type="hidden" name="approval_id" value="${escapeHtml(pending.approvalId)}">
  <label for="owner_secret">Passphrase</label>
  <input type="password" id="owner_secret" name="owner_secret" autocomplete="current-password" required autofocus>
  <div class="actions">
    <button type="submit" name="action" value="approve">Approve</button>
    <button type="submit" name="action" value="deny" formnovalidate>Deny</button>
  </div>
</form>`,
  );
}

function isValidRedirectUri(raw: string): boolean {
  if (raw.length === 0 || raw.trim() !== raw || raw.includes("#")) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }

  if (parsed.username || parsed.password) {
    return false;
  }
  if (!raw.startsWith(`${parsed.protocol}//`)) {
    return false;
  }
  const authority = raw.slice(parsed.protocol.length + 2).split(/[/?]/, 1)[0] ?? "";
  if (authority.includes("@")) {
    return false;
  }

  if (parsed.protocol === "https:") {
    return parsed.hostname.length > 0;
  }
  if (parsed.protocol === "http:") {
    return LOOPBACK_HOSTS.has(parsed.hostname);
  }
  return false;
}

function matchesRegisteredRedirectUri(
  presented: string,
  registeredUris: string[],
): boolean {
  if (!isValidRedirectUri(presented)) {
    return false;
  }
  const presentedUrl = new URL(presented);
  const presentedIsLoopback =
    presentedUrl.protocol === "http:" &&
    LOOPBACK_HOSTS.has(presentedUrl.hostname);

  for (const registered of registeredUris) {
    if (presented === registered) {
      return true;
    }
    if (presentedIsLoopback) {
      try {
        const registeredUrl = new URL(registered);
        // RFC 8252 section 7.3 allows dynamic ports for loopback HTTP callbacks.
        if (
          registeredUrl.protocol === "http:" &&
          registeredUrl.hostname === presentedUrl.hostname &&
          registeredUrl.pathname === presentedUrl.pathname &&
          registeredUrl.search === presentedUrl.search
        ) {
          return true;
        }
      } catch {
        continue;
      }
    }
  }
  return false;
}

function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!PKCE_VERIFIER_PATTERN.test(codeVerifier)) {
    return false;
  }
  const computed = createHash("sha256")
    .update(codeVerifier, "ascii")
    .digest("base64url");
  const expectedBuf = Buffer.from(codeChallenge, "utf8");
  const actualBuf = Buffer.from(computed, "utf8");
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

function readSingleParam(
  source: Record<string, unknown>,
  name: string,
): { ok: true; value: string | undefined } | { ok: false } {
  const raw = source[name];
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof raw === "string") {
    return { ok: true, value: raw };
  }
  return { ok: false };
}

function buildRedirectUrl(
  redirectUri: string,
  params: Record<string, string | undefined>,
): string {
  const target = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      target.searchParams.set(key, value);
    }
  }
  return target.toString();
}

function clientIpKey(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

function setBoundedAuthCode(
  map: Map<string, AuthorizationCodeRecord>,
  key: string,
  value: AuthorizationCodeRecord,
  maxSize: number,
  currentMs: number,
): void {
  if (map.size >= maxSize) {
    for (const [entryKey, entry] of map.entries()) {
      if (entry.expiresAtMs <= currentMs) {
        map.delete(entryKey);
      }
    }
    while (map.size >= maxSize) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

export function createOAuthRouter(
  options: CreateOAuthRouterOptions,
): OAuthRouterHandle {
  const { config, store, rateLimiter } = options;
  const now = options.now ?? (() => Date.now());
  const publicOrigin = normalizePublicOrigin(config.publicOrigin);
  const resourceUrl = canonicalResourceUrl(publicOrigin);

  const pendingClients = new BoundedSourceMap<OAuthClientRecord>({
    maxPerSource: MAX_PENDING_CLIENTS_PER_SOURCE,
    maxTotal: MAX_PENDING_CLIENTS_TOTAL,
    now,
  });
  const pendingApprovals = new BoundedSourceMap<PendingApproval>({
    maxPerSource: MAX_PENDING_APPROVALS_PER_SOURCE,
    maxTotal: MAX_PENDING_APPROVALS_TOTAL,
    now,
  });
  const registerRateLimiter = new AuthRateLimiter({
    maxAttempts: MAX_REGISTRATIONS_PER_WINDOW,
    windowMs: config.authRateLimitWindowMs,
    now,
  });
  const revokeRateLimiter = new AuthRateLimiter({
    maxAttempts: MAX_REVOCATIONS_PER_WINDOW,
    windowMs: config.authRateLimitWindowMs,
    now,
  });
  const authCodes = new Map<string, AuthorizationCodeRecord>();

  const sweepEphemeralState = () => {
    const currentMs = now();
    pendingClients.sweep();
    pendingApprovals.sweep();
    for (const [code, entry] of authCodes.entries()) {
      if (entry.expiresAtMs <= currentMs) {
        authCodes.delete(code);
      }
    }
    rateLimiter.sweep();
    registerRateLimiter.sweep();
    revokeRateLimiter.sweep();
  };

  const cleanupTimer = setInterval(sweepEphemeralState, CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();

  const router = express.Router();
  const parseJson = express.json({ limit: "16kb" });
  const parseUrlEncoded = express.urlencoded({ extended: false, limit: "16kb" });

  const protectedResourceMetadata = {
    resource: resourceUrl,
    authorization_servers: [publicOrigin],
    bearer_methods_supported: ["header"],
    resource_name: "T3 Remote MCP",
  };

  const authorizationServerMetadata = {
    issuer: publicOrigin,
    authorization_endpoint: `${publicOrigin}/authorize`,
    token_endpoint: `${publicOrigin}/oauth/token`,
    revocation_endpoint: `${publicOrigin}/oauth/revoke`,
    registration_endpoint: `${publicOrigin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
  };

  router.get("/.well-known/oauth-protected-resource", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(protectedResourceMetadata);
  });

  router.get("/.well-known/oauth-protected-resource/mcp", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(protectedResourceMetadata);
  });

  router.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(authorizationServerMetadata);
  });

  router.post("/oauth/register", parseJson, (req, res) => {
    res.setHeader("Cache-Control", "no-store");

    const sourceKey = clientIpKey(req);
    const rateStatus = registerRateLimiter.check(sourceKey);
    if (!rateStatus.allowed) {
      res.setHeader("Retry-After", String(rateStatus.retryAfterSeconds));
      res.status(429).json({
        error: "too_many_requests",
        error_description: "Too many client registrations. Wait before trying again.",
      });
      return;
    }
    registerRateLimiter.recordFailure(sourceKey);

    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({
        error: "invalid_client_metadata",
        error_description: "Request body must be a JSON object.",
      });
      return;
    }

    if (
      body.token_endpoint_auth_method !== undefined &&
      body.token_endpoint_auth_method !== "none"
    ) {
      res.status(400).json({
        error: "invalid_client_metadata",
        error_description:
          "Only public clients with token_endpoint_auth_method 'none' are supported.",
      });
      return;
    }

    if (
      !Array.isArray(body.redirect_uris) ||
      body.redirect_uris.length === 0 ||
      body.redirect_uris.length > MAX_REDIRECT_URIS
    ) {
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description:
          "redirect_uris must be a non-empty array of valid URIs.",
      });
      return;
    }

    const redirectUris: string[] = [];
    for (const entry of body.redirect_uris) {
      if (typeof entry !== "string" || !isValidRedirectUri(entry)) {
        res.status(400).json({
          error: "invalid_redirect_uri",
          error_description:
            "Every redirect URI must be HTTPS or loopback HTTP without fragments or credentials.",
        });
        return;
      }
      redirectUris.push(entry);
    }

    let clientName: string | undefined;
    if (body.client_name !== undefined) {
      if (typeof body.client_name !== "string") {
        res.status(400).json({
          error: "invalid_client_metadata",
          error_description: "client_name must be a string.",
        });
        return;
      }
      const trimmed = body.client_name.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_CLIENT_NAME_LENGTH) {
        res.status(400).json({
          error: "invalid_client_metadata",
          error_description: "client_name must be 1 to 120 characters.",
        });
        return;
      }
      clientName = trimmed;
    }

    if (body.grant_types !== undefined) {
      if (
        !Array.isArray(body.grant_types) ||
        body.grant_types.length === 0 ||
        !body.grant_types.every(
          (g) => typeof g === "string" && SUPPORTED_GRANT_TYPES.has(g),
        )
      ) {
        res.status(400).json({
          error: "invalid_client_metadata",
          error_description: "Unsupported grant_types.",
        });
        return;
      }
    }

    if (body.response_types !== undefined) {
      if (
        !Array.isArray(body.response_types) ||
        body.response_types.length === 0 ||
        !body.response_types.every((r) => r === "code")
      ) {
        res.status(400).json({
          error: "invalid_client_metadata",
          error_description: "Unsupported response_types.",
        });
        return;
      }
    }

    const currentMs = now();
    const client: OAuthClientRecord = {
      clientId: randomBytes(16).toString("base64url"),
      clientName: clientName ?? "MCP Client",
      redirectUris,
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
      issuedAt: Math.floor(currentMs / 1000),
    };

    const stored = pendingClients.set(
      client.clientId,
      sourceKey,
      client,
      currentMs + PENDING_CLIENT_TTL_MS,
    );
    if (!stored) {
      res.setHeader("Retry-After", "60");
      res.status(429).json({
        error: "too_many_requests",
        error_description:
          "Too many pending client registrations. Try again later.",
      });
      return;
    }

    res.status(201).json({
      client_id: client.clientId,
      client_id_issued_at: client.issuedAt,
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      grant_types: client.grantTypes,
      response_types: client.responseTypes,
      token_endpoint_auth_method: client.tokenEndpointAuthMethod,
    });
  });

  router.get("/authorize", async (req, res) => {
    const query = req.query as Record<string, unknown>;
    const clientIdParam = readSingleParam(query, "client_id");
    const redirectUriParam = readSingleParam(query, "redirect_uri");

    if (!clientIdParam.ok || !clientIdParam.value) {
      setHtmlSecurityHeaders(res);
      res
        .status(400)
        .send(renderErrorPage("Invalid Request", "Missing or invalid client_id."));
      return;
    }
    if (!redirectUriParam.ok || !redirectUriParam.value) {
      setHtmlSecurityHeaders(res);
      res
        .status(400)
        .send(
          renderErrorPage("Invalid Request", "Missing or invalid redirect_uri."),
        );
      return;
    }

    const client =
      (await store.getClient(clientIdParam.value)) ??
      pendingClients.get(clientIdParam.value) ??
      null;
    if (
      !client ||
      !matchesRegisteredRedirectUri(redirectUriParam.value, client.redirectUris)
    ) {
      setHtmlSecurityHeaders(res);
      res
        .status(400)
        .send(
          renderErrorPage(
            "Invalid Client",
            "Unknown client or unregistered redirect URI.",
          ),
        );
      return;
    }

    const redirectUri = redirectUriParam.value;
    const stateParam = readSingleParam(query, "state");
    const state = stateParam.ok ? stateParam.value : undefined;

    const redirectWithError = (error: string, errorDescription: string) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.redirect(
        302,
        buildRedirectUrl(redirectUri, {
          error,
          error_description: errorDescription,
          iss: publicOrigin,
          state,
        }),
      );
    };

    if (!stateParam.ok) {
      redirectWithError("invalid_request", "Duplicate state parameter.");
      return;
    }

    const responseTypeParam = readSingleParam(query, "response_type");
    if (!responseTypeParam.ok || responseTypeParam.value !== "code") {
      redirectWithError(
        "unsupported_response_type",
        "Only response_type 'code' is supported.",
      );
      return;
    }

    const codeChallengeParam = readSingleParam(query, "code_challenge");
    const codeChallengeMethodParam = readSingleParam(
      query,
      "code_challenge_method",
    );
    if (
      !codeChallengeParam.ok ||
      !codeChallengeParam.value ||
      !PKCE_CHALLENGE_PATTERN.test(codeChallengeParam.value)
    ) {
      redirectWithError(
        "invalid_request",
        "Missing or invalid PKCE code_challenge.",
      );
      return;
    }
    if (
      !codeChallengeMethodParam.ok ||
      codeChallengeMethodParam.value !== "S256"
    ) {
      redirectWithError(
        "invalid_request",
        "PKCE code_challenge_method must be S256.",
      );
      return;
    }

    const resourceParam = readSingleParam(query, "resource");
    if (!resourceParam.ok) {
      redirectWithError("invalid_target", "Duplicate resource parameter.");
      return;
    }
    if (
      resourceParam.value !== undefined &&
      resourceParam.value.length > 0 &&
      !matchesResourceAudience(resourceParam.value, publicOrigin)
    ) {
      redirectWithError(
        "invalid_target",
        "Requested resource does not match this server.",
      );
      return;
    }

    const currentMs = now();
    const sourceKey = clientIpKey(req);
    const approvalId = generateOpaqueToken(32);
    const pending: PendingApproval = {
      approvalId,
      clientRecord: client,
      redirectUri,
      codeChallenge: codeChallengeParam.value,
      state,
      resource: resourceUrl,
      expiresAtMs: currentMs + PENDING_APPROVAL_TTL_MS,
    };

    const stored = pendingApprovals.set(
      approvalId,
      sourceKey,
      pending,
      pending.expiresAtMs,
    );
    if (!stored) {
      setHtmlSecurityHeaders(res);
      res.setHeader("Retry-After", "60");
      res
        .status(429)
        .send(
          renderErrorPage(
            "Too Many Requests",
            "Too many pending authorization requests. Wait before trying again.",
          ),
        );
      return;
    }

    setHtmlSecurityHeaders(res);
    res.status(200).send(renderApprovalForm(pending));
  });

  router.post("/authorize", parseUrlEncoded, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const approvalIdParam = readSingleParam(body, "approval_id");
    const currentMs = now();

    if (!approvalIdParam.ok || !approvalIdParam.value) {
      setHtmlSecurityHeaders(res);
      res
        .status(400)
        .send(
          renderErrorPage(
            "Invalid Request",
            "Missing or expired authorization request.",
          ),
        );
      return;
    }

    const pending = pendingApprovals.get(approvalIdParam.value);
    if (!pending || pending.expiresAtMs <= currentMs) {
      if (pending) {
        pendingApprovals.delete(approvalIdParam.value);
      }
      setHtmlSecurityHeaders(res);
      res
        .status(400)
        .send(
          renderErrorPage(
            "Approval Expired",
            "This approval expired. Return to Claude and reconnect.",
          ),
        );
      return;
    }

    const actionParam = readSingleParam(body, "action");
    if (actionParam.ok && actionParam.value === "deny") {
      pendingApprovals.delete(pending.approvalId);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.redirect(
        302,
        buildRedirectUrl(pending.redirectUri, {
          error: "access_denied",
          error_description: "Authorization request was denied.",
          iss: publicOrigin,
          state: pending.state,
        }),
      );
      return;
    }

    const rateKey = clientIpKey(req);
    const rateStatus = rateLimiter.check(rateKey);
    if (!rateStatus.allowed) {
      setHtmlSecurityHeaders(res);
      res.setHeader("Retry-After", String(rateStatus.retryAfterSeconds));
      res
        .status(429)
        .send(
          renderErrorPage(
            "Too Many Attempts",
            "Too many failed passphrase attempts. Wait before trying again.",
          ),
        );
      return;
    }

    const secretParam = readSingleParam(body, "owner_secret");
    const secret = secretParam.ok ? secretParam.value ?? "" : "";
    if (
      secret.length === 0 ||
      !verifyOwnerSecret(secret, config.ownerSecretHash)
    ) {
      rateLimiter.recordFailure(rateKey);
      setHtmlSecurityHeaders(res);
      res
        .status(401)
        .send(renderApprovalForm(pending, "Incorrect passphrase."));
      return;
    }

    // Consume pending approval synchronously before awaiting durable client persistence.
    rateLimiter.reset(rateKey);
    pendingApprovals.delete(pending.approvalId);
    pendingClients.delete(pending.clientRecord.clientId);
    await store.saveApprovedClient(pending.clientRecord);

    const code = generateOpaqueToken(32);
    setBoundedAuthCode(
      authCodes,
      code,
      {
        code,
        clientId: pending.clientRecord.clientId,
        redirectUri: pending.redirectUri,
        codeChallenge: pending.codeChallenge,
        resource: pending.resource,
        expiresAtMs: currentMs + AUTH_CODE_TTL_MS,
      },
      MAX_AUTH_CODES,
      currentMs,
    );

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.redirect(
      302,
      buildRedirectUrl(pending.redirectUri, {
        code,
        iss: publicOrigin,
        state: pending.state,
      }),
    );
  });

  router.post(
    "/oauth/token",
    parseUrlEncoded,
    parseJson,
    async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Pragma", "no-cache");

      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.status(400).json({
          error: "invalid_request",
          error_description: "Malformed token request body.",
        });
        return;
      }

      const grantTypeParam = readSingleParam(body, "grant_type");
      if (!grantTypeParam.ok || !grantTypeParam.value) {
        res.status(400).json({
          error: "invalid_request",
          error_description: "Missing grant_type.",
        });
        return;
      }

      if (grantTypeParam.value === "authorization_code") {
        const codeParam = readSingleParam(body, "code");
        const clientIdParam = readSingleParam(body, "client_id");
        const redirectUriParam = readSingleParam(body, "redirect_uri");
        const verifierParam = readSingleParam(body, "code_verifier");
        const resourceParam = readSingleParam(body, "resource");

        // Consume authorization code immediately on lookup (single-use per RFC 6749 section 4.1.2).
        const authCode =
          codeParam.ok && codeParam.value
            ? authCodes.get(codeParam.value)
            : undefined;
        if (authCode) {
          authCodes.delete(authCode.code);
        }

        if (
          !codeParam.ok ||
          !codeParam.value ||
          !clientIdParam.ok ||
          !clientIdParam.value ||
          !redirectUriParam.ok ||
          !redirectUriParam.value ||
          !verifierParam.ok ||
          !verifierParam.value
        ) {
          res.status(400).json({
            error: "invalid_request",
            error_description:
              "code, client_id, redirect_uri, and code_verifier are required.",
          });
          return;
        }

        if (!resourceParam.ok) {
          res.status(400).json({
            error: "invalid_target",
            error_description: "Invalid resource parameter.",
          });
          return;
        }

        if (
          resourceParam.value !== undefined &&
          resourceParam.value.length > 0 &&
          !matchesResourceAudience(resourceParam.value, publicOrigin)
        ) {
          res.status(400).json({
            error: "invalid_target",
            error_description: "Requested resource does not match this server.",
          });
          return;
        }

        const currentMs = now();
        if (!authCode || authCode.expiresAtMs <= currentMs) {
          res.status(400).json({
            error: "invalid_grant",
            error_description: "Authorization code is invalid or expired.",
          });
          return;
        }

        if (authCode.clientId !== clientIdParam.value) {
          res.status(400).json({
            error: "invalid_grant",
            error_description: "Authorization code client mismatch.",
          });
          return;
        }

        if (authCode.redirectUri !== redirectUriParam.value) {
          res.status(400).json({
            error: "invalid_grant",
            error_description: "Redirect URI mismatch.",
          });
          return;
        }

        if (
          resourceParam.value !== undefined &&
          resourceParam.value.length > 0 &&
          resourceUrl !== authCode.resource
        ) {
          res.status(400).json({
            error: "invalid_target",
            error_description: "Requested resource does not match authorization.",
          });
          return;
        }

        if (!verifyPkceS256(verifierParam.value, authCode.codeChallenge)) {
          res.status(400).json({
            error: "invalid_grant",
            error_description: "PKCE verification failed.",
          });
          return;
        }

        const client = await store.getClient(clientIdParam.value);
        if (!client) {
          res.status(400).json({
            error: "invalid_client",
            error_description: "Unknown client.",
          });
          return;
        }

        const issued = await store.issueTokenPair({
          clientId: client.clientId,
          resource: authCode.resource,
          scopes: DEFAULT_SCOPES,
          accessTokenTtlSeconds: config.accessTokenTtlSeconds,
          refreshTokenTtlSeconds: config.refreshTokenTtlSeconds,
        });

        res.status(200).json({
          access_token: issued.accessToken,
          token_type: "Bearer",
          expires_in: issued.expiresIn,
          refresh_token: issued.refreshToken,
        });
        return;
      }

      if (grantTypeParam.value === "refresh_token") {
        const refreshTokenParam = readSingleParam(body, "refresh_token");
        const clientIdParam = readSingleParam(body, "client_id");
        const resourceParam = readSingleParam(body, "resource");

        if (
          !refreshTokenParam.ok ||
          !refreshTokenParam.value ||
          !clientIdParam.ok ||
          !clientIdParam.value
        ) {
          res.status(400).json({
            error: "invalid_request",
            error_description: "refresh_token and client_id are required.",
          });
          return;
        }

        if (!resourceParam.ok) {
          res.status(400).json({
            error: "invalid_target",
            error_description: "Invalid resource parameter.",
          });
          return;
        }

        const rotated = await store.rotateRefreshToken({
          refreshToken: refreshTokenParam.value,
          clientId: clientIdParam.value,
          resource: resourceParam.value,
          publicOrigin,
          accessTokenTtlSeconds: config.accessTokenTtlSeconds,
          refreshTokenTtlSeconds: config.refreshTokenTtlSeconds,
        });

        if (!rotated.ok) {
          res.status(400).json({
            error: rotated.error,
            error_description: rotated.description,
          });
          return;
        }

        res.status(200).json({
          access_token: rotated.accessToken,
          token_type: "Bearer",
          expires_in: rotated.expiresIn,
          refresh_token: rotated.refreshToken,
        });
        return;
      }

      res.status(400).json({
        error: "unsupported_grant_type",
        error_description: `Grant type '${grantTypeParam.value}' is not supported.`,
      });
    },
  );

  router.post(
    "/oauth/revoke",
    parseUrlEncoded,
    parseJson,
    async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Pragma", "no-cache");

      const sourceKey = clientIpKey(req);
      const rateStatus = revokeRateLimiter.check(sourceKey);
      if (!rateStatus.allowed) {
        res.setHeader("Retry-After", String(rateStatus.retryAfterSeconds));
        res.status(429).json({
          error: "too_many_requests",
          error_description: "Too many revocation requests. Wait before trying again.",
        });
        return;
      }
      revokeRateLimiter.recordFailure(sourceKey);

      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.status(400).json({
          error: "invalid_request",
          error_description: "Malformed revocation request body.",
        });
        return;
      }

      const tokenParam = readSingleParam(body, "token");
      const clientIdParam = readSingleParam(body, "client_id");
      const hintParam = readSingleParam(body, "token_type_hint");

      if (
        !tokenParam.ok ||
        !tokenParam.value ||
        !clientIdParam.ok ||
        !clientIdParam.value ||
        !hintParam.ok
      ) {
        res.status(400).json({
          error: "invalid_request",
          error_description: "token and client_id are required.",
        });
        return;
      }

      const client = await store.getClient(clientIdParam.value);
      if (!client) {
        res.status(400).json({
          error: "invalid_client",
          error_description: "Unknown client.",
        });
        return;
      }

      await store.revokeToken({
        token: tokenParam.value,
        clientId: client.clientId,
        tokenTypeHint: hintParam.value,
      });

      res.status(200).end();
    },
  );

  router.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (
      err instanceof SyntaxError &&
      "status" in err &&
      (err as { status?: number }).status === 400
    ) {
      res.setHeader("Cache-Control", "no-store");
      if (req.path === "/oauth/token" || req.path === "/oauth/revoke") {
        res.setHeader("Pragma", "no-cache");
      }
      res.status(400).json({
        error:
          req.path === "/oauth/register"
            ? "invalid_client_metadata"
            : "invalid_request",
        error_description: "Malformed JSON request body.",
      });
      return;
    }
    next(err);
  });

  return {
    router,
    stop() {
      clearInterval(cleanupTimer);
    },
  };
}
