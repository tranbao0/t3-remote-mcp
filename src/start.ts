import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Express } from "express";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import type {
  AppConfig,
  RunningBridgeServer,
  StartServerOptions,
} from "./contracts.js";
import { createMcpBridge } from "./mcp/server.js";
import { createOAuthServer } from "./oauth/index.js";
import { T3McpClient } from "./t3/client.js";
import { T3CredentialManager } from "./t3/credentials.js";

export interface BridgeRuntime {
  app: Express;
  close(): Promise<void>;
}

function formatHostForUrl(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

export function createBridgeRuntime(config: AppConfig): BridgeRuntime {
  const oauth = createOAuthServer(config);
  const credentials = new T3CredentialManager({
    t3McpUrl: config.t3McpUrl,
    configDir: config.configDir,
    t3AdminToken: config.t3AdminToken,
    t3McpToken: config.t3McpToken,
  });
  const t3Client = new T3McpClient({
    t3McpUrl: config.t3McpUrl,
    credentials,
  });
  const mcp = createMcpBridge({ backend: t3Client });
  const app = createApp({ config, oauth, mcp });

  let closePromise: Promise<void> | null = null;

  return {
    app,
    close(): Promise<void> {
      if (!closePromise) {
        closePromise = (async () => {
          const results = await Promise.allSettled([
            mcp.close(),
            t3Client.close(),
            credentials.close(),
            oauth.close(),
          ]);
          const rejected = results.find(
            (result): result is PromiseRejectedResult =>
              result.status === "rejected",
          );
          if (rejected) {
            throw rejected.reason;
          }
        })();
      }
      return closePromise;
    },
  };
}

export async function startServer(
  options?: StartServerOptions,
): Promise<RunningBridgeServer> {
  const config = await loadConfig(options);
  const runtime = createBridgeRuntime(config);
  const httpServer = createServer(runtime.app);

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        httpServer.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.off("error", onError);
        resolve();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(config.listenPort, config.listenHost);
    });
  } catch (error) {
    await runtime.close().catch(() => undefined);
    throw error;
  }

  const address = httpServer.address() as AddressInfo;
  const host = formatHostForUrl(config.listenHost);
  const port = address.port;
  const url = `http://${host}:${port}`;

  let closePromise: Promise<void> | null = null;

  return {
    url,
    port,
    close(): Promise<void> {
      if (!closePromise) {
        closePromise = (async () => {
          const serverClosed = new Promise<void>((resolve, reject) => {
            httpServer.close((err) => (err ? reject(err) : resolve()));
          });
          httpServer.closeIdleConnections();

          const runtimeResult = await runtime
            .close()
            .then(() => ({ ok: true as const }))
            .catch((error: unknown) => ({ ok: false as const, error }));

          httpServer.closeAllConnections();
          await serverClosed;

          if (!runtimeResult.ok) {
            throw runtimeResult.error;
          }
        })();
      }
      return closePromise;
    },
  };
}

export function waitForShutdownSignal(
  server: RunningBridgeServer,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let shuttingDown = false;

    const cleanup = () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    };

    const onSignal = () => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      cleanup();
      server.close().then(resolve, reject);
    };

    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });
}

export async function runServerUntilSignal(
  options?: StartServerOptions,
): Promise<void> {
  const server = await startServer(options);
  await waitForShutdownSignal(server);
}
