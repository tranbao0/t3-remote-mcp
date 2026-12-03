import express from "express";
import type {
  AppConfig,
  McpBridgeModule,
  OAuthServerModule,
} from "./contracts.js";

export const SERVICE_NAME = "t3-remote-mcp";
export const SERVICE_VERSION = "0.1.0";

export interface CreateAppOptions {
  config: AppConfig;
  oauth?: OAuthServerModule;
  mcp?: McpBridgeModule;
}

export function createApp(options: CreateAppOptions): express.Express {
  const app = express();

  app.disable("x-powered-by");
  // Trust one reverse-proxy hop for client IP attribution behind local Tailscale Funnel.
  app.set("trust proxy", 1);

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
    app.all("/mcp", (_req, res) => {
      res.status(501).json({
        error: "not_implemented",
        message: "MCP endpoint wiring is not configured.",
      });
    });
  }

  return app;
}
