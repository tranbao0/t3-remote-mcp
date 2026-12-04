import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Request, Response } from "express";
import { SERVICE_NAME, SERVICE_VERSION } from "../app.js";
import type { McpBridgeModule, T3BackendClient } from "../contracts.js";
import { registerT3Tools } from "./tools.js";

export interface CreateMcpBridgeOptions {
  backend: T3BackendClient;
  serverName?: string;
  serverVersion?: string;
}

interface ActiveExchange {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  cleaned: boolean;
}

export const VOICE_SERVER_INSTRUCTIONS = [
  "Keep spoken replies short and natural in plain English.",
  "Never read aloud [Refs - do not read aloud] lines, internal IDs, UUIDs, request IDs, commit hashes, or raw URLs.",
  "Act directly on the user's request in as few tool calls as possible without redundant lookups.",
  "Reuse exact IDs from [Refs - do not read aloud] lines or pass project and thread names directly when supported.",
  "Summarize code, logs, and errors in plain English.",
].join(" ");

function createMcpServer(
  backend: T3BackendClient,
  info: { name?: string; version?: string } = {},
): McpServer {
  const server = new McpServer(
    {
      name: info.name ?? SERVICE_NAME,
      version: info.version ?? SERVICE_VERSION,
    },
    {
      instructions: VOICE_SERVER_INSTRUCTIONS,
    },
  );
  registerT3Tools(server, backend);
  return server;
}

export function createMcpBridge(
  options: CreateMcpBridgeOptions,
): McpBridgeModule {
  const activeExchanges = new Set<ActiveExchange>();
  let closed = false;

  async function cleanupExchange(exchange: ActiveExchange): Promise<void> {
    if (exchange.cleaned) {
      return;
    }
    exchange.cleaned = true;
    activeExchanges.delete(exchange);
    await Promise.allSettled([
      exchange.transport.close(),
      exchange.server.close(),
    ]);
  }

  async function handleRequest(req: Request, res: Response): Promise<void> {
    if (closed) {
      res.status(503).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "MCP bridge is shutting down." },
        id: null,
      });
      return;
    }

    const server = createMcpServer(options.backend, {
      name: options.serverName,
      version: options.serverVersion,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const exchange: ActiveExchange = {
      server,
      transport,
      cleaned: false,
    };
    activeExchanges.add(exchange);

    const onDone = () => {
      void cleanupExchange(exchange);
    };
    res.once("close", onDone);
    res.once("finish", onDone);

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal MCP bridge error." },
          id: null,
        });
      }
      await cleanupExchange(exchange);
    }
  }

  return {
    handleRequest: (req, res) => {
      void handleRequest(req, res);
    },
    async close(): Promise<void> {
      closed = true;
      const pending = Array.from(activeExchanges).map((exchange) =>
        cleanupExchange(exchange),
      );
      await Promise.allSettled(pending);
    },
  };
}
