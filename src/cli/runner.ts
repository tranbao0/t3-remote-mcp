import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import type { CommandResult, CommandRunner } from "../contracts.js";

export const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

export interface PromptIO {
  ask(question: string): Promise<string>;
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
  write(line: string): void;
  close(): void;
}

export function createReadlinePromptIO(): PromptIO {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return {
    async ask(question: string): Promise<string> {
      return rl.question(question);
    },
    async confirm(question: string, defaultYes = true): Promise<boolean> {
      const hint = defaultYes ? "[Y/n]" : "[y/N]";
      const answer = (await rl.question(`${question} ${hint} `)).trim().toLowerCase();
      if (answer.length === 0) {
        return defaultYes;
      }
      return answer === "y" || answer === "yes";
    },
    write(line: string): void {
      process.stdout.write(`${line}\n`);
    },
    close(): void {
      rl.close();
    },
  };
}

interface ExecFileError extends Error {
  code?: number | string;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
}

export function createDefaultCommandRunner(): CommandRunner {
  return (command, args, options): Promise<CommandResult> => {
    const timeout = options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const env = options?.env ?? process.env;

    return new Promise((resolve) => {
      const child = execFile(
        command,
        args,
        {
          windowsHide: true,
          timeout,
          maxBuffer: DEFAULT_MAX_BUFFER_BYTES,
          env,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          const stdoutText = typeof stdout === "string" ? stdout : String(stdout ?? "");
          const stderrText = typeof stderr === "string" ? stderr : String(stderr ?? "");

          if (!error) {
            resolve({ exitCode: 0, stdout: stdoutText, stderr: stderrText });
            return;
          }

          const execError = error as ExecFileError;
          if (execError.killed || execError.signal) {
            resolve({
              exitCode: -1,
              stdout: stdoutText,
              stderr: stderrText || execError.message || "Command timed out.",
            });
            return;
          }

          if (typeof execError.code === "number") {
            resolve({
              exitCode: execError.code,
              stdout: stdoutText,
              stderr: stderrText,
            });
            return;
          }

          resolve({
            exitCode: -1,
            stdout: stdoutText,
            stderr: stderrText || execError.message,
          });
        },
      );

      // Close stdin right away so Windows shims on WSL do not block waiting for input.
      child.stdin?.end();
    });
  };
}
