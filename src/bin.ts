#!/usr/bin/env node
import { runCli } from "./cli/index.js";
import { startServer, waitForShutdownSignal } from "./start.js";

async function main(): Promise<void> {
  let shutdownPromise: Promise<void> | null = null;

  const exitCode = await runCli(process.argv.slice(2), {
    startServer: async (options) => {
      const server = await startServer(options);
      shutdownPromise = waitForShutdownSignal(server);
      return server;
    },
  });

  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }

  if (shutdownPromise) {
    await shutdownPromise;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
