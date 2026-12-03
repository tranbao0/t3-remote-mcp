import { readFile } from "node:fs/promises";
import { readStoredConfig, resolveConfigDir } from "../config.js";
import { OAuthStore, oauthStoreFilePath } from "../oauth/index.js";
import type { PromptIO } from "./runner.js";

export interface RevokeDependencies {
  io?: Pick<PromptIO, "write">;
  env?: NodeJS.ProcessEnv;
  configDir?: string;
}

function writeLine(io: Pick<PromptIO, "write"> | undefined, line: string): void {
  if (io) {
    io.write(line);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

function pluralize(count: number, singular: string): string {
  return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

async function readStoreOwnerHash(
  storePath: string,
): Promise<{ exists: boolean; ownerSecretHash?: string }> {
  let rawText: string;
  try {
    rawText = await readFile(storePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false };
    }
    throw error;
  }

  try {
    const parsed = JSON.parse(rawText) as { ownerSecretHash?: unknown };
    if (typeof parsed.ownerSecretHash === "string" && parsed.ownerSecretHash.length > 0) {
      return { exists: true, ownerSecretHash: parsed.ownerSecretHash };
    }
  } catch {
    // Let OAuthStore report parse errors when clearing the file.
  }

  return { exists: true };
}

export async function runRevoke(deps: RevokeDependencies = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const configDir = deps.configDir ?? resolveConfigDir(env);
  const storePath = oauthStoreFilePath(configDir);

  const storeProbe = await readStoreOwnerHash(storePath);
  if (!storeProbe.exists) {
    writeLine(deps.io, "No stored sign-in grants found.");
    return 0;
  }

  const storedConfig = await readStoredConfig(configDir).catch(() => null);
  const ownerSecretHash =
    storeProbe.ownerSecretHash ?? storedConfig?.ownerSecretHash ?? "";

  const store = new OAuthStore(configDir, { ownerSecretHash });
  try {
    const removed = await store.clearAllGrants();
    if (
      removed.clients === 0 &&
      removed.accessTokens === 0 &&
      removed.refreshTokens === 0
    ) {
      writeLine(deps.io, "No stored sign-in grants found.");
      return 0;
    }

    writeLine(
      deps.io,
      `Removed ${pluralize(removed.clients, "client")}, ${pluralize(removed.accessTokens, "access token")}, and ${pluralize(removed.refreshTokens, "refresh token")}.`,
    );
    writeLine(
      deps.io,
      "Return to Claude and sign in again with your passphrase.",
    );
    return 0;
  } finally {
    await store.close();
  }
}
