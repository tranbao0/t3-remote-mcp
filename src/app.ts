import { STATUS_CODES } from "node:http";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import express from "express";
import type {
  AppConfig,
  McpBridgeModule,
  OAuthServerModule,
} from "./contracts.js";

export const SERVICE_NAME = "t3-remote-mcp";
export const SERVICE_VERSION = "0.1.0";

const ALLOWED_MCP_METHODS = new Set(["POST", "GET", "DELETE"]);

function resolveErrorStatus(err: unknown): number {
  if (typeof err === "object" && err !== null) {
    const { status, statusCode } = err as {
      status?: unknown;
      statusCode?: unknown;
    };
    if (
      typeof status === "number" &&
      Number.isInteger(status) &&
      status >= 400 &&
      status < 500
    ) {
      return status;
    }
    if (
      typeof statusCode === "number" &&
      Number.isInteger(statusCode) &&
      statusCode >= 400 &&
      statusCode < 500
    ) {
      return statusCode;
    }
  }
  return 500;
}

export interface CreateAppOptions {
  config: AppConfig;
  oauth?: OAuthServerModule;
  mcp?: McpBridgeModule;
}

export function createApp(options: CreateAppOptions): express.Express {
  const app = express();

  app.disable("x-powered-by");
  app.set("env", "production");
  // Trust forwarded headers only from loopback peers such as local Tailscale Funnel.
  app.set("trust proxy", "loopback");

  app.get("/health", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      status: "ok",
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
    });
  });

  if (options.oauth) {
    app.use(options.oauth.router);
  }

  if (options.mcp) {
    if (!options.oauth) {
      throw new Error("OAuth module is required to mount the /mcp endpoint.");
    }

    const bearerAuth = requireBearerAuth({
      verifier: options.oauth.verifier,
      resourceMetadataUrl: `${options.config.publicOrigin}/.well-known/oauth-protected-resource/mcp`,
      expectedResource: new URL(options.config.resourceUrl),
    });

    app.all(
      "/mcp",
      (req, res, next) => {
        res.setHeader("Cache-Control", "no-store");
        if (!ALLOWED_MCP_METHODS.has(req.method)) {
          res.setHeader("Allow", "POST, GET, DELETE");
          res.status(405).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Method not allowed.",
            },
            id: null,
          });
          return;
        }
        next();
      },
      bearerAuth,
      express.json({ limit: "1mb" }),
      options.mcp.handleRequest,
    );

    app.use(
      "/mcp",
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        next: express.NextFunction,
      ) => {
        if (
          err instanceof SyntaxError &&
          "status" in err &&
          (err as { status?: number }).status === 400
        ) {
          res.setHeader("Cache-Control", "no-store");
          res.status(400).json({
            jsonrpc: "2.0",
            error: { code: -32700, message: "Parse error" },
            id: null,
          });
          return;
        }
        next(err);
      },
    );
  }

  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      const status = resolveErrorStatus(err);
      res.setHeader("Cache-Control", "no-store");
      res.status(status).json({
        error: STATUS_CODES[status] ?? "Error",
      });
    },
  );

  return app;
}
