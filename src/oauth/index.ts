import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { matchesResourceAudience, normalizePublicOrigin } from "../config.js";
import type { AppConfig, OAuthServerModule } from "../contracts.js";
import { AuthRateLimiter } from "./rateLimit.js";
import { createOAuthRouter } from "./router.js";
import { OAuthStore } from "./store.js";

export { AuthRateLimiter, BoundedSourceMap } from "./rateLimit.js";
export type {
  BoundedSourceMapOptions,
  RateLimitCheckResult,
  RateLimitFailureResult,
  RateLimiterOptions,
} from "./rateLimit.js";
export { createOAuthRouter } from "./router.js";
export type {
  CreateOAuthRouterOptions,
  OAuthRouterHandle,
} from "./router.js";
export {
  OAuthStore,
  generateOpaqueToken,
  hashToken,
  oauthStoreFilePath,
} from "./store.js";
export type {
  AccessTokenRecord,
  ClearedGrantsCount,
  IssuedTokenPair,
  OAuthClientRecord,
  OAuthStoreOptions,
  RefreshRotationResult,
  RefreshTokenRecord,
} from "./store.js";

export interface CreateOAuthServerOptions {
  now?: () => number;
}

export function createOAuthServer(
  config: AppConfig,
  options?: CreateOAuthServerOptions,
): OAuthServerModule {
  const now = options?.now ?? (() => Date.now());
  const publicOrigin = normalizePublicOrigin(config.publicOrigin);
  const store = new OAuthStore(config.configDir, {
    now,
    ownerSecretHash: config.ownerSecretHash,
    matchesOwnerSecretHash: config.matchesOwnerSecretHash,
  });
  const rateLimiter = new AuthRateLimiter({
    maxAttempts: config.authRateLimitMaxAttempts,
    windowMs: config.authRateLimitWindowMs,
    now,
  });

  const routerHandle = createOAuthRouter({
    config,
    store,
    rateLimiter,
    now,
  });

  const verifier: OAuthTokenVerifier = {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      if (typeof token !== "string" || token.length === 0) {
        throw new InvalidTokenError("Missing access token.");
      }

      const record = await store.verifyAccessToken(token);
      if (!record) {
        throw new InvalidTokenError(
          "Access token is invalid, expired, or revoked.",
        );
      }

      if (!matchesResourceAudience(record.resource, publicOrigin)) {
        throw new InvalidTokenError(
          "Access token audience does not match this server.",
        );
      }

      return {
        token,
        clientId: record.clientId,
        scopes: [...record.scopes],
        expiresAt: Math.floor(record.expiresAtMs / 1000),
        resource: new URL(record.resource),
      };
    },
  };

  return {
    router: routerHandle.router,
    verifier,
    async close(): Promise<void> {
      routerHandle.stop();
      await store.close();
    },
  };
}
