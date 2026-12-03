import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { T3OrganizeAction, T3SendMode } from "../src/contracts.js";
import { formatErrorForVoice, sanitizeSpokenText } from "../src/mcp/format.js";
import { createMcpBridge } from "../src/mcp/server.js";
import { T3McpClient } from "../src/t3/client.js";
import { T3CredentialManager } from "../src/t3/credentials.js";
import {
  startMockT3Server,
  type MockT3ServerHandle,
} from "./fixtures/mockT3Server.js";

const tempDirs: string[] = [];
const activeClosers: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackClose(closeFn: () => Promise<void>): void {
  activeClosers.push(closeFn);
}

afterEach(async () => {
  while (activeClosers.length > 0) {
    const closeFn = activeClosers.pop();
    if (closeFn) {
      await closeFn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

interface BridgeTestHarness {
  mock: MockT3ServerHandle;
  bridgeUrl: string;
  rpcRaw(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<{
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  }>;
  rpc<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  callTool(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean }>;
}

async function startBridgeHarness(): Promise<BridgeTestHarness> {
  const mock = await startMockT3Server();
  trackClose(() => mock.close());

  const configDir = await makeTempDir("t3-bridge-tools-");
  const credentials = new T3CredentialManager({
    t3McpUrl: mock.mcpUrl,
    configDir,
    t3AdminToken: mock.adminToken,
  });
  trackClose(() => credentials.close());

  const client = new T3McpClient({
    t3McpUrl: mock.mcpUrl,
    credentials,
  });
  trackClose(() => client.close());

  const bridge = createMcpBridge({ backend: client });
  trackClose(() => bridge.close());

  const app = express();
  app.all("/mcp", bridge.handleRequest);

  const httpServer = await new Promise<Server>((resolve, reject) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    srv.once("error", reject);
  });
  trackClose(
    () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      }),
  );

  const address = httpServer.address() as AddressInfo;
  const bridgeUrl = `http://127.0.0.1:${address.port}/mcp`;

  let nextId = 1;
  async function rpcRaw(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<{
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  }> {
    const id = nextId++;
    const res = await fetch(bridgeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        ...(params ? { params } : {}),
      }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
  }

  async function rpc<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    const payload = await rpcRaw(method, params);
    if (payload.error) {
      throw new Error(`RPC error ${payload.error.code}: ${payload.error.message}`);
    }
    return payload.result as T;
  }

  async function callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ text: string; isError: boolean }> {
    const result = await rpc<{
      content: Array<{ type: string; text?: string }>;
      isError?: boolean;
    }>("tools/call", { name, arguments: args });
    const text = result.content
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
    return { text, isError: Boolean(result.isError) };
  }

  return { mock, bridgeUrl, rpcRaw, rpc, callTool };
}

describe("voice output formatter", () => {
  it("strips fenced code blocks, stack traces, URLs, and internal IDs by default", () => {
    const raw = [
      "Updated handler for thread:abc-123 and run:xyz-999.",
      "Reference 550e8400-e29b-41d4-a716-446655440000 and mcp:launch:deadbeef1234.",
      "See https://example.test/builds/42 for details.",
      "```ts",
      "export function secret() { return 42; }",
      "```",
      "TypeError: Cannot read properties of undefined",
      "    at validateRedirect (/workspace/alpha-app/src/auth.ts:14:9)",
      "    at processRequest (/workspace/alpha-app/src/server.ts:88:5)",
    ].join("\n");

    const concise = sanitizeSpokenText(raw);
    expect(concise).toContain("[code omitted]");
    expect(concise).not.toContain("export function secret()");
    expect(concise).toContain("TypeError: Cannot read properties of undefined");
    expect(concise).not.toContain("at validateRedirect");
    expect(concise).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(concise).not.toContain("mcp:launch:deadbeef1234");
    expect(concise).not.toContain("thread:abc-123");
    expect(concise).not.toContain("https://example.test/builds/42");
  });

  it("preserves code blocks when verbose is true and IDs when includeIds is true", () => {
    const raw = [
      "Checked 550e8400-e29b-41d4-a716-446655440000.",
      "```ts",
      "const ok = true;",
      "```",
    ].join("\n");

    const verboseWithIds = sanitizeSpokenText(raw, {
      verbose: true,
      includeIds: true,
      maxLength: 4000,
    });
    expect(verboseWithIds).toContain("const ok = true;");
    expect(verboseWithIds).toContain("550e8400-e29b-41d4-a716-446655440000");
  });

  it("formats errors as a single concise line without stack frames", () => {
    const err = new Error(
      "Backend rejected request\n    at sendRpc (/workspace/src/client.ts:10:5)",
    );
    const spoken = formatErrorForVoice(err);
    expect(spoken).toContain("Backend rejected request");
    expect(spoken).not.toContain("at sendRpc");
  });
});

describe("MCP tools and stateless bridge", () => {
  it("registers all 12 tools with exact MCP annotations", async () => {
    const harness = await startBridgeHarness();
    const list = await harness.rpc<{
      tools: Array<{
        name: string;
        inputSchema?: {
          properties?: Record<string, { enum?: string[]; type?: string }>;
          required?: string[];
        };
        annotations?: {
          readOnlyHint?: boolean;
          destructiveHint?: boolean;
          idempotentHint?: boolean;
          openWorldHint?: boolean;
        };
      }>;
    }>("tools/list");

    const byName = new Map(list.tools.map((tool) => [tool.name, tool]));
    expect(byName.size).toBe(12);

    const readOnlyTools = [
      "t3_brief",
      "t3_list_projects",
      "t3_list_threads",
      "t3_read_thread",
      "t3_pull_requests",
    ];
    for (const name of readOnlyTools) {
      expect(byName.get(name)?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    const writeTools = [
      "t3_send_message",
      "t3_answer_question",
      "t3_launch_thread",
      "t3_organize_thread",
      "t3_pr_action",
    ];
    for (const name of writeTools) {
      expect(byName.get(name)?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
    }

    for (const name of ["t3_interrupt_thread", "t3_merge_pull_request"]) {
      expect(byName.get(name)?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      });
    }

    expect(byName.get("t3_send_message")?.inputSchema?.properties?.mode?.enum).toEqual([
      "auto",
      "queue",
      "steer",
    ]);
    expect(
      byName.get("t3_interrupt_thread")?.inputSchema?.properties?.message,
    ).toBeDefined();

    const mergeSchema = byName.get("t3_merge_pull_request")?.inputSchema;
    expect(mergeSchema?.required).toEqual(["number"]);
    expect(mergeSchema?.properties?.method?.enum).toEqual([
      "squash",
      "merge",
      "rebase",
    ]);
    expect(mergeSchema?.properties?.auto).toBeUndefined();
    expect(mergeSchema?.properties?.stack).toBeUndefined();
    expect(mergeSchema?.properties?.expectedHeadSha).toBeUndefined();
  });

  it("handles t3_brief, t3_list_projects, t3_list_threads, and t3_read_thread", async () => {
    const harness = await startBridgeHarness();

    const brief = await harness.callTool("t3_brief");
    expect(brief.isError).toBe(false);
    expect(brief.text).toContain("2 threads need attention");
    expect(brief.text).toContain("1 running");
    expect(brief.text).toContain("1 failed");
    expect(brief.text).toContain("1 recently finished");
    expect(brief.text).toContain("Fix login redirect");
    expect(brief.text).toContain("Keep cookie fallback?");
    expect(brief.text).toContain("Yes, No");
    expect(brief.text).toContain("Schema migration");
    expect(brief.text).toContain("Add dark mode");
    expect(brief.text).toContain("Publish build");
    expect(brief.text).toContain("Add health check");
    expect(brief.text).not.toContain("Old cleanup");

    const projects = await harness.callTool("t3_list_projects");
    expect(projects.isError).toBe(false);
    expect(projects.text).toBe("3 projects: Alpha App, Beta API, Gamma CLI.");

    const projectsWithIds = await harness.callTool("t3_list_projects", {
      includeIds: true,
    });
    expect(projectsWithIds.text).toContain("proj-alpha");

    const threads = await harness.callTool("t3_list_threads");
    expect(threads.isError).toBe(false);
    expect(threads.text).toContain("Fix login redirect");
    const lastListCall = harness.mock.calls
      .filter((c) => c.name === "t3_thread_list")
      .at(-1);
    expect(lastListCall?.arguments.allProjects).toBe(true);

    const projectThreads = await harness.callTool("t3_list_threads", {
      projectId: "proj-alpha",
    });
    expect(projectThreads.isError).toBe(false);
    const projectListCall = harness.mock.calls
      .filter((c) => c.name === "t3_thread_list")
      .at(-1);
    expect(projectListCall?.arguments.projectId).toBe("proj-alpha");
    expect(projectListCall?.arguments.allProjects).toBeUndefined();

    const readConcise = await harness.callTool("t3_read_thread", {
      threadId: "thread-1",
    });
    expect(readConcise.isError).toBe(false);
    expect(readConcise.text).toContain("Fix login redirect");
    expect(readConcise.text).toContain("req-1");
    expect(readConcise.text).toContain("Keep cookie fallback?");
    expect(readConcise.text).toContain("Yes, No");
    expect(readConcise.text).toContain("[code omitted]");
    expect(readConcise.text).not.toContain("550e8400-e29b-41d4-a716-446655440000");

    const readVerbose = await harness.callTool("t3_read_thread", {
      threadId: "thread-1",
      verbose: true,
      includeIds: true,
    });
    expect(readVerbose.isError).toBe(false);
    expect(readVerbose.text).toContain("cookie.get('next')");
    expect(readVerbose.text).toContain("550e8400-e29b-41d4-a716-446655440000");
  });

  it("handles t3_pull_requests for thread listing and PR details with CI logs", async () => {
    const harness = await startBridgeHarness();

    const listPrs = await harness.callTool("t3_pull_requests", {
      threadId: "thread-1",
    });
    expect(listPrs.isError).toBe(false);
    expect(listPrs.text).toContain("#42");
    expect(listPrs.text).toContain("Fix login redirect validation");

    const detailWithCi = await harness.callTool("t3_pull_requests", {
      number: 42,
      repository: "example/alpha-app",
      includeCiLogs: true,
    });
    expect(detailWithCi.isError).toBe(false);
    expect(detailWithCi.text).toContain("PR #42");
    expect(detailWithCi.text).toContain("lint");
    expect(detailWithCi.text).toContain("Unused variable in redirect.ts");
    expect(detailWithCi.text).not.toContain("at lintFile");
  });

  it("handles t3_send_message for auto, queue, and steer and rejects restart", async () => {
    const harness = await startBridgeHarness();
    const modes: Array<Exclude<T3SendMode, "restart">> = ["auto", "queue", "steer"];

    for (const mode of modes) {
      const res = await harness.callTool("t3_send_message", {
        threadId: "thread-3",
        message: `Run check with mode ${mode}`,
        mode,
      });
      expect(res.isError).toBe(false);
      const sent = harness.mock.calls.at(-1);
      expect(sent?.name).toBe("t3_thread_send");
      expect(sent?.arguments).toMatchObject({
        threadId: "thread-3",
        message: `Run check with mode ${mode}`,
        mode,
      });
    }

    const callsBeforeRestart = harness.mock.calls.length;
    const restartAttempt = await harness.rpcRaw("tools/call", {
      name: "t3_send_message",
      arguments: {
        threadId: "thread-3",
        message: "Stop and restart with new instructions",
        mode: "restart",
      },
    });
    const rejected =
      restartAttempt.error !== undefined ||
      Boolean(restartAttempt.result?.isError);
    expect(rejected).toBe(true);
    expect(harness.mock.calls).toHaveLength(callsBeforeRestart);
  });

  it("handles t3_answer_question, t3_launch_thread, and t3_interrupt_thread", async () => {
    const harness = await startBridgeHarness();

    const answer = await harness.callTool("t3_answer_question", {
      threadId: "thread-1",
      requestId: "req-1",
      answers: { "q-cookie": "Yes" },
    });
    expect(answer.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        threadId: "thread-1",
        requestId: "req-1",
        answers: { "q-cookie": "Yes" },
      },
    });

    const launch = await harness.callTool("t3_launch_thread", {
      projectId: "proj-alpha",
      message: "Investigate flaky webhook retry timeout\nMore details on line two.",
      useWorktree: true,
      branch: "fix/webhook-retry",
      baseRef: "origin/main",
      startFromOrigin: true,
      model: "model-fast",
      provider: "provider-a",
      runtimeMode: "auto",
    });
    expect(launch.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_launch",
      arguments: {
        projectId: "proj-alpha",
        title: "Investigate flaky webhook retry timeout",
        generateTitle: true,
        message: "Investigate flaky webhook retry timeout\nMore details on line two.",
        workspaceStrategy: {
          type: "worktree",
          branch: "fix/webhook-retry",
          baseRef: "origin/main",
          startFromOrigin: true,
        },
        modelSelection: {
          provider: "provider-a",
          model: "model-fast",
        },
        runtimeMode: "auto",
      },
    });

    const interrupt = await harness.callTool("t3_interrupt_thread", {
      threadId: "thread-3",
      reason: "Switching priority",
      stop: true,
    });
    expect(interrupt.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_interrupt",
      arguments: {
        threadId: "thread-3",
        reason: "Switching priority",
        stop: true,
      },
    });

    const restart = await harness.callTool("t3_interrupt_thread", {
      threadId: "thread-3",
      message: "Stop current work and run the unit tests instead.",
    });
    expect(restart.isError).toBe(false);
    expect(restart.text.toLowerCase()).toContain("restart");
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_send",
      arguments: {
        threadId: "thread-3",
        message: "Stop current work and run the unit tests instead.",
        mode: "restart",
      },
    });
  });

  it("handles t3_organize_thread for all actions and validates snoozedUntil", async () => {
    const harness = await startBridgeHarness();

    const badSnooze = await harness.callTool("t3_organize_thread", {
      threadId: "thread-1",
      action: "snooze",
    });
    expect(badSnooze.isError).toBe(true);
    expect(badSnooze.text).toMatch(/snoozedUntil/i);
    expect(
      harness.mock.calls.filter((c) => c.name === "t3_thread_organize"),
    ).toHaveLength(0);

    const actions: T3OrganizeAction[] = [
      "pin",
      "unpin",
      "snooze",
      "unsnooze",
      "settle",
      "unsettle",
      "archive",
      "unarchive",
      "mark_unread",
      "flag_needs_reply",
      "dismiss_needs_reply",
    ];

    for (const action of actions) {
      const res = await harness.callTool("t3_organize_thread", {
        threadId: "thread-1",
        action,
        ...(action === "snooze" ? { snoozedUntil: "2026-01-16T09:00:00.000Z" } : {}),
        ...(action === "flag_needs_reply" ? { note: "Follow up tomorrow" } : {}),
      });
      expect(res.isError).toBe(false);
      expect(harness.mock.calls.at(-1)).toMatchObject({
        name: "t3_thread_organize",
        arguments: {
          threadId: "thread-1",
          action,
        },
      });
    }
  });

  it("handles t3_pr_action for rerun_ci, watch, unwatch, and comment", async () => {
    const harness = await startBridgeHarness();

    const rerun = await harness.callTool("t3_pr_action", {
      action: "rerun_ci",
      number: 42,
      repository: "example/alpha-app",
      check: "lint",
    });
    expect(rerun.isError).toBe(false);
    expect(harness.mock.calls.at(-1)?.name).toBe("ci_rerun");

    const watch = await harness.callTool("t3_pr_action", {
      action: "watch",
      threadId: "thread-1",
      number: 42,
      repository: "example/alpha-app",
    });
    expect(watch.isError).toBe(false);
    expect(harness.mock.calls.at(-1)?.name).toBe("watch_pull_request");

    const unwatch = await harness.callTool("t3_pr_action", {
      action: "unwatch",
      threadId: "thread-1",
      number: 42,
      repository: "example/alpha-app",
    });
    expect(unwatch.isError).toBe(false);
    expect(harness.mock.calls.at(-1)?.name).toBe("unwatch_pull_request");

    const comment = await harness.callTool("t3_pr_action", {
      action: "comment",
      number: 42,
      repository: "example/alpha-app",
      body: "Looks good after the lint fix.",
    });
    expect(comment.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "pull_request_respond",
      arguments: {
        number: 42,
        repository: "example/alpha-app",
        body: "Looks good after the lint fix.",
      },
    });
  });

  it("handles t3_merge_pull_request by reading headSha and merging with squash by default", async () => {
    const harness = await startBridgeHarness();
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    harness.mock.setPullRequestOverride({ headSha });

    const merged = await harness.callTool("t3_merge_pull_request", {
      number: 42,
      repository: "example/alpha-app",
    });
    expect(merged.isError).toBe(false);
    expect(merged.text).toContain("#42");
    expect(merged.text).toContain("Fix login redirect validation");
    expect(merged.text.toLowerCase()).toContain("squash");
    expect(merged.text).not.toContain(headSha);
    expect(merged.text).not.toContain("https://");

    const readCall = harness.mock.calls.at(-2);
    const mergeCall = harness.mock.calls.at(-1);
    expect(readCall).toMatchObject({
      name: "pull_request_read",
      arguments: {
        number: 42,
        repository: "example/alpha-app",
      },
    });
    expect(mergeCall).toMatchObject({
      name: "pull_request_merge",
      arguments: {
        number: 42,
        repository: "example/alpha-app",
        expectedHeadSha: headSha,
        method: "squash",
      },
    });

    const rebased = await harness.callTool("t3_merge_pull_request", {
      number: 42,
      method: "rebase",
    });
    expect(rebased.isError).toBe(false);
    expect(rebased.text.toLowerCase()).toContain("rebase");
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "pull_request_merge",
      arguments: {
        number: 42,
        repository: "example/alpha-app",
        expectedHeadSha: headSha,
        method: "rebase",
      },
    });

    const callsBeforeInvalid = harness.mock.calls.length;
    const badMethod = await harness.rpcRaw("tools/call", {
      name: "t3_merge_pull_request",
      arguments: {
        number: 42,
        method: "fast-forward",
      },
    });
    expect(
      badMethod.error !== undefined || Boolean(badMethod.result?.isError),
    ).toBe(true);
    expect(harness.mock.calls).toHaveLength(callsBeforeInvalid);
  });

  it("refuses t3_merge_pull_request when the pull request is not open, is a draft, or lacks headSha", async () => {
    const harness = await startBridgeHarness();

    harness.mock.setPullRequestOverride({ state: "closed", isDraft: false });
    const closed = await harness.callTool("t3_merge_pull_request", {
      number: 42,
      repository: "example/alpha-app",
    });
    expect(closed.isError).toBe(true);
    expect(closed.text.toLowerCase()).toContain("closed");

    harness.mock.setPullRequestOverride({ state: "merged", isDraft: false });
    const alreadyMerged = await harness.callTool("t3_merge_pull_request", {
      number: 42,
      repository: "example/alpha-app",
    });
    expect(alreadyMerged.isError).toBe(true);
    expect(alreadyMerged.text.toLowerCase()).toContain("already merged");

    harness.mock.setPullRequestOverride({ state: "open", isDraft: true });
    const draft = await harness.callTool("t3_merge_pull_request", {
      number: 42,
      repository: "example/alpha-app",
    });
    expect(draft.isError).toBe(true);
    expect(draft.text.toLowerCase()).toContain("draft");

    harness.mock.setPullRequestOverride({
      state: "open",
      isDraft: false,
      headSha: null,
    });
    const noSha = await harness.callTool("t3_merge_pull_request", {
      number: 42,
      repository: "example/alpha-app",
    });
    expect(noSha.isError).toBe(true);
    expect(noSha.text.toLowerCase()).toContain("head commit");

    expect(
      harness.mock.calls.filter((c) => c.name === "pull_request_merge"),
    ).toHaveLength(0);
  });

  it("sanitizes t3_merge_pull_request titles and returns concise spoken errors without retrying on refusal", async () => {
    const harness = await startBridgeHarness();
    const shaA = "0123456789abcdef0123456789abcdef01234567";
    const shaB = "fedcba9876543210fedcba9876543210fedcba98";

    harness.mock.setPullRequestOverride({
      headSha: shaA,
      title: "Fix auth https://example.test/pr/42\n```sh\necho secret\n```",
    });
    const sanitized = await harness.callTool("t3_merge_pull_request", {
      number: 42,
      repository: "example/alpha-app",
    });
    expect(sanitized.isError).toBe(false);
    expect(sanitized.text).toContain("Fix auth");
    expect(sanitized.text).not.toContain("https://example.test/pr/42");
    expect(sanitized.text).not.toContain("echo secret");

    harness.mock.setPullRequestOverride({ headSha: shaA });
    harness.mock.setToolFailure(
      "pull_request_merge",
      "Required check lint failed at https://github.example.test/runs/1\n    at mergePr (/workspace/server/pr.ts:20:5)",
    );
    const mergeCallsBefore = harness.mock.calls.filter(
      (c) => c.name === "pull_request_merge",
    ).length;
    const failedChecks = await harness.callTool("t3_merge_pull_request", {
      number: 42,
      repository: "example/alpha-app",
    });
    expect(failedChecks.isError).toBe(true);
    expect(failedChecks.text).toContain("#42");
    expect(failedChecks.text).toContain("Required check lint failed");
    expect(failedChecks.text).not.toContain("https://");
    expect(failedChecks.text).not.toContain("at mergePr");
    expect(
      harness.mock.calls.filter((c) => c.name === "pull_request_merge"),
    ).toHaveLength(mergeCallsBefore + 1);

    harness.mock.setToolFailure(
      "pull_request_merge",
      `Head moved from ${shaA} to ${shaB}.`,
    );
    const movedHead = await harness.callTool("t3_merge_pull_request", {
      number: 42,
      repository: "example/alpha-app",
    });
    expect(movedHead.isError).toBe(true);
    expect(movedHead.text).toContain("#42");
    expect(movedHead.text).not.toContain(shaA);
    expect(movedHead.text).not.toContain(shaB);
    expect(
      harness.mock.calls.filter((c) => c.name === "pull_request_merge"),
    ).toHaveLength(mergeCallsBefore + 2);
  });

  it("returns concise spoken errors without stack traces when T3 backend fails", async () => {
    const harness = await startBridgeHarness();
    harness.mock.setToolFailure(
      "t3_project_list",
      "Database locked\n    at query (/workspace/server/db.ts:50:11)",
    );

    const res = await harness.callTool("t3_list_projects");
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Database locked");
    expect(res.text).not.toContain("at query");
  });

  it("supports stateless requests when Express pre-parses JSON bodies", async () => {
    const mock = await startMockT3Server();
    trackClose(() => mock.close());

    const configDir = await makeTempDir("t3-bridge-json-");
    const credentials = new T3CredentialManager({
      t3McpUrl: mock.mcpUrl,
      configDir,
      t3McpToken: mock.directMcpToken,
    });
    trackClose(() => credentials.close());

    const client = new T3McpClient({
      t3McpUrl: mock.mcpUrl,
      credentials,
    });
    trackClose(() => client.close());

    const bridge = createMcpBridge({ backend: client });
    trackClose(() => bridge.close());

    const app = express();
    app.use(express.json());
    app.all("/mcp", bridge.handleRequest);

    const httpServer = await new Promise<Server>((resolve, reject) => {
      const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
      srv.once("error", reject);
    });
    trackClose(
      () =>
        new Promise<void>((resolve, reject) => {
          httpServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    const address = httpServer.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "t3_list_projects", arguments: {} },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    expect(body.result?.content?.[0]?.text).toBe(
      "3 projects: Alpha App, Beta API, Gamma CLI.",
    );
  });
});
