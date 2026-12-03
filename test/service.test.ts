import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli, type PromptIO } from "../src/cli/index.js";
import type {
  CommandResult,
  CommandRunner,
  StartServerFn,
} from "../src/contracts.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMockPromptIO(): { io: PromptIO; lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    io: {
      async ask() {
        return "";
      },
      async confirm() {
        return false;
      },
      write(line: string) {
        lines.push(line);
      },
      close() {},
    },
  };
}

function createMockRunner(
  responses: Array<Partial<CommandResult>>,
): {
  runner: CommandRunner;
  calls: Array<{ command: string; args: string[] }>;
} {
  const calls: Array<{ command: string; args: string[] }> = [];
  let index = 0;

  const runner: CommandRunner = async (command, args) => {
    calls.push({ command, args: [...args] });
    const next = responses[index] ?? { exitCode: 0, stdout: "", stderr: "" };
    index += 1;
    return {
      exitCode: next.exitCode ?? 0,
      stdout: next.stdout ?? "",
      stderr: next.stderr ?? "",
    };
  };

  return { runner, calls };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("service CLI command", () => {
  it("installs a systemd user unit under XDG_CONFIG_HOME and runs daemon-reload and enable --now", async () => {
    const tempRoot = await makeTempDir("t3-remote-mcp-service-install-");
    const xdgConfigHome = path.join(tempRoot, "xdg-config");
    const { runner, calls } = createMockRunner([
      { exitCode: 0 },
      { exitCode: 0 },
    ]);
    const prompt = createMockPromptIO();
    const startServer: StartServerFn = vi.fn();

    const exitCode = await runCli(["service", "install"], {
      startServer,
      runner,
      io: prompt.io,
      env: { HOME: tempRoot, XDG_CONFIG_HOME: xdgConfigHome },
      platform: "linux",
      nodePath: "/usr/bin/node",
      entryPath: "/opt/t3-remote-mcp/dist/bin.js",
    });

    expect(exitCode).toBe(0);

    const unitPath = path.join(
      xdgConfigHome,
      "systemd",
      "user",
      "t3-remote-mcp.service",
    );
    const unitContent = await readFile(unitPath, "utf8");
    expect(unitContent).toContain("[Unit]");
    expect(unitContent).toContain("[Service]");
    expect(unitContent).toContain(
      "ExecStart=/usr/bin/node /opt/t3-remote-mcp/dist/bin.js start",
    );
    expect(unitContent).toContain("Restart=on-failure");
    expect(unitContent).toContain("[Install]");
    expect(unitContent).toContain("WantedBy=default.target");

    expect(calls).toEqual([
      { command: "systemctl", args: ["--user", "daemon-reload"] },
      {
        command: "systemctl",
        args: ["--user", "enable", "--now", "t3-remote-mcp.service"],
      },
    ]);
    expect(prompt.lines.join("\n")).toContain("t3-remote-mcp.service");
  });

  it("uninstalls the service by disabling, stopping, removing the unit file, and reloading", async () => {
    const tempRoot = await makeTempDir("t3-remote-mcp-service-uninstall-");
    const installRunner = createMockRunner([{ exitCode: 0 }, { exitCode: 0 }]);
    const startServer: StartServerFn = vi.fn();

    const installExit = await runCli(["service", "install"], {
      startServer,
      runner: installRunner.runner,
      io: createMockPromptIO().io,
      env: { HOME: tempRoot },
      platform: "linux",
      nodePath: "/usr/bin/node",
      entryPath: "/opt/t3-remote-mcp/dist/bin.js",
    });
    expect(installExit).toBe(0);

    const unitPath = path.join(
      tempRoot,
      ".config",
      "systemd",
      "user",
      "t3-remote-mcp.service",
    );
    await expect(access(unitPath)).resolves.toBeUndefined();

    const uninstallRunner = createMockRunner([{ exitCode: 0 }, { exitCode: 0 }]);
    const prompt = createMockPromptIO();
    const uninstallExit = await runCli(["service", "uninstall"], {
      startServer,
      runner: uninstallRunner.runner,
      io: prompt.io,
      env: { HOME: tempRoot },
      platform: "linux",
    });

    expect(uninstallExit).toBe(0);
    await expect(access(unitPath)).rejects.toThrow();
    expect(uninstallRunner.calls).toEqual([
      {
        command: "systemctl",
        args: ["--user", "disable", "--now", "t3-remote-mcp.service"],
      },
      { command: "systemctl", args: ["--user", "daemon-reload"] },
    ]);
    expect(prompt.lines.join("\n")).toContain("Removed");
  });

  it("reports unit presence and service active state for status", async () => {
    const tempRoot = await makeTempDir("t3-remote-mcp-service-status-");
    const startServer: StartServerFn = vi.fn();

    // Before install: unit not installed, inactive.
    const beforeRunner = createMockRunner([
      { exitCode: 3, stdout: "inactive\n", stderr: "" },
    ]);
    const beforePrompt = createMockPromptIO();
    const beforeExit = await runCli(["service", "status"], {
      startServer,
      runner: beforeRunner.runner,
      io: beforePrompt.io,
      env: { HOME: tempRoot },
      platform: "linux",
    });
    expect(beforeExit).toBe(0);
    expect(beforeRunner.calls).toEqual([
      {
        command: "systemctl",
        args: ["--user", "is-active", "t3-remote-mcp.service"],
      },
    ]);
    expect(beforePrompt.lines.join("\n")).toContain("not installed");
    expect(beforePrompt.lines.join("\n")).toContain("inactive");

    // Install then check active status.
    const installRunner = createMockRunner([{ exitCode: 0 }, { exitCode: 0 }]);
    await runCli(["service", "install"], {
      startServer,
      runner: installRunner.runner,
      io: createMockPromptIO().io,
      env: { HOME: tempRoot },
      platform: "linux",
      nodePath: "/usr/bin/node",
      entryPath: "/opt/t3-remote-mcp/dist/bin.js",
    });

    const afterRunner = createMockRunner([
      { exitCode: 0, stdout: "active\n", stderr: "" },
    ]);
    const afterPrompt = createMockPromptIO();
    const afterExit = await runCli(["service", "status"], {
      startServer,
      runner: afterRunner.runner,
      io: afterPrompt.io,
      env: { HOME: tempRoot },
      platform: "linux",
    });
    expect(afterExit).toBe(0);
    expect(afterPrompt.lines.join("\n")).toContain("installed");
    expect(afterPrompt.lines.join("\n")).toContain("active");
  });

  it("gives a clear next step when systemd is unavailable on WSL", async () => {
    const tempRoot = await makeTempDir("t3-remote-mcp-service-wsl-");
    const { runner } = createMockRunner([
      {
        exitCode: 1,
        stdout: "",
        stderr:
          "System has not been booted with systemd as init system (PID 1). Can't operate.",
      },
    ]);
    const prompt = createMockPromptIO();
    const startServer: StartServerFn = vi.fn();

    const exitCode = await runCli(["service", "install"], {
      startServer,
      runner,
      io: prompt.io,
      env: { HOME: tempRoot },
      platform: "linux",
      nodePath: "/usr/bin/node",
      entryPath: "/opt/t3-remote-mcp/dist/bin.js",
    });

    expect(exitCode).toBe(1);
    const output = prompt.lines.join("\n");
    expect(output).toContain("systemd");
    expect(output).toContain("/etc/wsl.conf");
  });

  it("prints short launchd instructions on macOS without writing files or running systemctl", async () => {
    const tempRoot = await makeTempDir("t3-remote-mcp-service-macos-");
    const { runner, calls } = createMockRunner([]);
    const prompt = createMockPromptIO();
    const startServer: StartServerFn = vi.fn();

    const exitCode = await runCli(["service", "install"], {
      startServer,
      runner,
      io: prompt.io,
      env: { HOME: tempRoot },
      platform: "darwin",
      nodePath: "/usr/local/bin/node",
      entryPath: "/opt/t3-remote-mcp/dist/bin.js",
    });

    expect(exitCode).toBe(0);
    expect(calls).toEqual([]);
    const output = prompt.lines.join("\n");
    expect(output).toContain("launchd");
    expect(output).toContain("LaunchAgents");
    await expect(
      access(path.join(tempRoot, ".config", "systemd", "user", "t3-remote-mcp.service")),
    ).rejects.toThrow();
  });
});
