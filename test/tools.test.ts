import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type {
  T3BackendClient,
  T3OrganizeAction,
  T3PendingRequestReadResult,
  T3SendMode,
  T3ThreadDetail,
  T3ThreadSummary,
} from "../src/contracts.js";
import {
  formatBrief,
  formatErrorForVoice,
  formatThreadDetail,
  sanitizeSpokenText,
} from "../src/mcp/format.js";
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

const REF_MARKER = "\n\n[Refs - do not read aloud]\n";

function splitSpokenAndRefs(text: string): { spoken: string; refs: string } {
  const markerIndex = text.indexOf(REF_MARKER);
  if (markerIndex === -1) {
    return { spoken: text, refs: "" };
  }
  return {
    spoken: text.slice(0, markerIndex),
    refs: text.slice(markerIndex + REF_MARKER.length),
  };
}

function makeSampleThread(overrides: Partial<T3ThreadSummary>): T3ThreadSummary {
  return {
    threadId: "thread-sample",
    projectId: "proj-alpha",
    title: "Sample thread",
    link: null,
    status: "waiting",
    latestRunId: "run-1",
    model: "model-standard",
    runtimeMode: "auto",
    interactionMode: "default",
    pullRequestCount: 0,
    openPullRequestCount: 0,
    settled: false,
    settledAt: null,
    snoozed: false,
    snoozedUntil: null,
    pinned: false,
    blockedOnThreadWait: false,
    parentThreadId: null,
    itemCount: 1,
    createdAt: "2026-01-15T09:00:00.000Z",
    updatedAt: "2026-01-15T11:30:00.000Z",
    ...overrides,
  };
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

  it("keeps trailing ref blocks intact with UUID and launch IDs when brief prose exceeds the concise cap", () => {
    const uuidId = "550e8400-e29b-41d4-a716-446655440000";
    const launchId = "mcp:launch:deadbeef1234";
    const longTopic =
      "Investigate multi-region session failover under heavy traffic spikes across worker nodes";

    const needsAttention: T3ThreadSummary[] = [
      makeSampleThread({
        threadId: uuidId,
        projectId: "proj-alpha",
        title: `Deploy ${uuidId} ${longTopic}`,
        status: "waiting",
      }),
      makeSampleThread({
        threadId: launchId,
        projectId: "proj-beta",
        title: `Audit ${launchId} ${longTopic}`,
        status: "waiting",
      }),
      makeSampleThread({
        threadId: "thread-long-3",
        projectId: "proj-alpha",
        title: `Step three ${longTopic}`,
        status: "waiting",
      }),
      makeSampleThread({
        threadId: "thread-long-4",
        projectId: "proj-beta",
        title: `Step four ${longTopic}`,
        status: "waiting",
      }),
      makeSampleThread({
        threadId: "thread-long-5",
        projectId: "proj-gamma",
        title: `Step five ${longTopic}`,
        status: "waiting",
      }),
    ];
    const running: T3ThreadSummary[] = [
      makeSampleThread({
        threadId: "thread-run-1",
        projectId: "proj-alpha",
        title: `Running one ${longTopic}`,
        status: "running",
      }),
      makeSampleThread({
        threadId: "thread-run-2",
        projectId: "proj-beta",
        title: `Running two ${longTopic}`,
        status: "running",
      }),
      makeSampleThread({
        threadId: "thread-run-3",
        projectId: "proj-gamma",
        title: `Running three ${longTopic}`,
        status: "running",
      }),
      makeSampleThread({
        threadId: "thread-run-4",
        projectId: "proj-alpha",
        title: `Running four ${longTopic}`,
        status: "running",
      }),
      makeSampleThread({
        threadId: "thread-run-5",
        projectId: "proj-beta",
        title: `Running five ${longTopic}`,
        status: "running",
      }),
    ];

    const pendingByThread = new Map<string, T3PendingRequestReadResult[]>([
      [
        uuidId,
        [
          {
            requestId: `req-${uuidId}`,
            questions: [
              {
                id: "q-rollout",
                question:
                  "Which rollout strategy should we apply after the failover verification finishes?",
                options: [
                  { label: "Canary rollout", value: "canary_10" },
                  { label: "Full rollout", value: "Full rollout" },
                ],
                allowCustomAnswer: false,
                multiSelect: true,
              },
            ],
          },
        ],
      ],
      [
        launchId,
        [
          {
            requestId: "req-launch-2",
            questions: [
              {
                id: "q-audit-scope",
                question:
                  "Should the audit include all staging clusters and historical metrics tables?",
                options: [{ label: "Yes" }, { label: "No" }],
              },
            ],
          },
        ],
      ],
    ]);

    const output = formatBrief({
      projectNames: new Map([
        ["proj-alpha", "Alpha App"],
        ["proj-beta", "Beta API"],
        ["proj-gamma", "Gamma CLI"],
      ]),
      needsAttention,
      running,
      failed: [],
      recentlyFinished: [],
      pendingByThread,
      maxPerSection: 5,
    });

    expect(output).toContain(REF_MARKER);
    const { spoken, refs } = splitSpokenAndRefs(output);
    expect(spoken.length).toBeLessThanOrEqual(1200);
    expect(spoken.endsWith("...")).toBe(true);
    expect(spoken).not.toContain(uuidId);
    expect(spoken).not.toContain(launchId);
    expect(spoken).not.toContain(`req-${uuidId}`);
    expect(spoken).not.toContain("q-rollout");

    expect(refs).toContain(`threadId=${uuidId} projectId=proj-alpha`);
    expect(refs).toContain(`threadId=${launchId} projectId=proj-beta`);
    expect(refs).toContain(
      `- question: threadId=${uuidId} requestId=req-${uuidId} questionId=q-rollout options=[1:Canary rollout(value=canary_10), 2:Full rollout] allowCustom=false multiSelect=true`,
    );
    expect(refs).toContain(
      `- question: threadId=${launchId} requestId=req-launch-2 questionId=q-audit-scope options=[1:Yes, 2:No]`,
    );
  });

  it("keeps trailing ref blocks intact with UUID and launch IDs when thread detail exceeds the concise cap", () => {
    const uuidProjectId = "550e8400-e29b-41d4-a716-446655440000";
    const launchThreadId = "mcp:launch:deadbeef1234";
    const repeatedQuestion =
      "Confirm the deployment plan for the failover service and whether regional caches should warm before routing traffic.";

    const detail: T3ThreadDetail = {
      thread: {
        ...makeSampleThread({
          threadId: launchThreadId,
          projectId: uuidProjectId,
          title: `Release ${launchThreadId} failover plan`,
          status: "waiting",
        }),
        activeRunId: null,
        branch: "fix/failover",
        worktreePath: null,
        runCount: 2,
        pendingRequestCount: 1,
        archived: false,
      },
      recentRuns: [],
      items: [
        {
          position: 1,
          itemId: "item-1",
          runId: "run-1",
          createdBy: "assistant",
          type: "assistant_message",
          status: "completed",
          title: null,
          text: `Checked ${uuidProjectId} and ${launchThreadId} at https://example.test/runs/9 before pausing.`,
          textTruncated: false,
          updatedAt: "2026-01-15T11:30:00.000Z",
        },
      ],
      nextPosition: null,
      hasMore: false,
      earlierPosition: null,
    };

    const pendingRequests: T3PendingRequestReadResult[] = [
      {
        requestId: "req-failover-1",
        questions: Array.from({ length: 8 }, (_, index) => ({
          id: `q-step-${index + 1}`,
          question: `Step ${index + 1}: ${repeatedQuestion}`,
          options:
            index === 0
              ? [
                  { label: "Warm caches first", value: "warm_first" },
                  { label: "Route directly" },
                ]
              : [{ label: "Yes" }, { label: "No" }],
          ...(index === 0
            ? { allowCustomAnswer: false, multiSelect: true }
            : {}),
        })),
      },
    ];

    const output = formatThreadDetail(detail, pendingRequests);
    expect(output).toContain(REF_MARKER);
    const { spoken, refs } = splitSpokenAndRefs(output);
    expect(spoken.length).toBeLessThanOrEqual(1200);
    expect(spoken.endsWith("...")).toBe(true);
    expect(spoken).not.toContain(uuidProjectId);
    expect(spoken).not.toContain(launchThreadId);
    expect(spoken).not.toContain("req-failover-1");
    expect(spoken).not.toContain("q-step-1");
    expect(spoken).not.toContain("https://example.test/runs/9");

    expect(refs).toContain(
      `threadId=${launchThreadId} projectId=${uuidProjectId}`,
    );
    expect(refs).toContain(
      `- question: threadId=${launchThreadId} requestId=req-failover-1 questionId=q-step-1 options=[1:Warm caches first(value=warm_first), 2:Route directly] allowCustom=false multiSelect=true`,
    );
    expect(refs).toContain(
      `- question: threadId=${launchThreadId} requestId=req-failover-1 questionId=q-step-8 options=[1:Yes, 2:No]`,
    );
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
    expect(mergeSchema?.required ?? []).not.toContain("number");
    expect(mergeSchema?.properties?.number).toBeDefined();
    expect(mergeSchema?.properties?.thread).toBeDefined();
    expect(mergeSchema?.properties?.threadId).toBeDefined();
    expect(mergeSchema?.properties?.project).toBeDefined();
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
    expect(brief.text).toContain("1 thread needs attention");
    expect(brief.text).toContain("2 running");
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
    const projectParts = splitSpokenAndRefs(projects.text);
    expect(projectParts.spoken).toBe("3 projects: Alpha App, Beta API, Gamma CLI.");
    expect(projectParts.refs).toContain("proj-alpha");
    expect(projectParts.refs).toContain("proj-beta");
    expect(projectParts.refs).toContain("proj-gamma");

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
    const bodyParts = splitSpokenAndRefs(body.result?.content?.[0]?.text ?? "");
    expect(bodyParts.spoken).toBe("3 projects: Alpha App, Beta API, Gamma CLI.");
    expect(bodyParts.refs).toContain("proj-alpha");
    expect(bodyParts.refs).toContain("proj-beta");
    expect(bodyParts.refs).toContain("proj-gamma");
  });

  it("returns voice guidance in initialize instructions and all 12 tool descriptions", async () => {
    const harness = await startBridgeHarness();

    const init = await harness.rpc<{
      instructions?: string;
    }>("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "voice-test-client", version: "1.0.0" },
    });

    expect(typeof init.instructions).toBe("string");
    expect(init.instructions?.length ?? 0).toBeGreaterThan(20);
    expect(init.instructions).toMatch(/short/i);
    expect(init.instructions).toContain("[Refs - do not read aloud]");
    expect(init.instructions).toMatch(/never read aloud|do not read aloud/i);
    expect(init.instructions).toMatch(/few tool calls|directly/i);

    const list = await harness.rpc<{
      tools: Array<{
        name: string;
        description?: string;
        inputSchema?: {
          properties?: Record<string, { description?: string }>;
        };
      }>;
    }>("tools/list");

    expect(list.tools).toHaveLength(12);
    const readToolNames = new Set([
      "t3_brief",
      "t3_list_projects",
      "t3_list_threads",
      "t3_read_thread",
      "t3_pull_requests",
    ]);

    for (const tool of list.tools) {
      expect(tool.description, `${tool.name} description`).toBeTruthy();
      expect(tool.description).toMatch(/read.*aloud|aloud/i);
      if (readToolNames.has(tool.name)) {
        expect(tool.description).toContain("[Refs - do not read aloud]");
      } else {
        expect(tool.description).toMatch(/one call|directly/i);
      }
    }

    const byName = new Map(list.tools.map((tool) => [tool.name, tool]));
    expect(byName.get("t3_brief")?.inputSchema?.properties?.includeIds?.description).toBeTruthy();
    expect(byName.get("t3_brief")?.inputSchema?.properties?.maxPerSection?.description).toBeTruthy();
    expect(byName.get("t3_read_thread")?.inputSchema?.properties?.threadId?.description).toBeTruthy();
    expect(byName.get("t3_answer_question")?.inputSchema?.properties?.requestId?.description).toBeTruthy();
    expect(byName.get("t3_answer_question")?.inputSchema?.properties?.answers?.description).toBeTruthy();
    expect(byName.get("t3_send_message")?.inputSchema?.properties?.mode?.description).toBeTruthy();
    expect(byName.get("t3_organize_thread")?.inputSchema?.properties?.action?.description).toBeTruthy();
    expect(byName.get("t3_merge_pull_request")?.inputSchema?.properties?.method?.description).toBeTruthy();
  });

  it("includes non-spoken ref blocks by default across read and write tools while keeping spoken prose clean", async () => {
    const harness = await startBridgeHarness();

    const brief = await harness.callTool("t3_brief");
    expect(brief.isError).toBe(false);
    expect(brief.text).toContain(REF_MARKER);
    const briefParts = splitSpokenAndRefs(brief.text);
    expect(briefParts.spoken).not.toContain("thread-1");
    expect(briefParts.spoken).not.toContain("proj-alpha");
    expect(briefParts.spoken).not.toContain("req-1");
    expect(briefParts.spoken).not.toContain("q-cookie");
    expect(briefParts.refs).toContain(
      "- Alpha App / Fix login redirect: threadId=thread-1 projectId=proj-alpha",
    );
    expect(briefParts.refs).toContain(
      "- question: threadId=thread-1 requestId=req-1 questionId=q-cookie options=[1:Yes, 2:No]",
    );

    const projects = await harness.callTool("t3_list_projects");
    expect(projects.isError).toBe(false);
    expect(projects.text).toContain(REF_MARKER);
    const projectParts = splitSpokenAndRefs(projects.text);
    expect(projectParts.spoken).toBe("3 projects: Alpha App, Beta API, Gamma CLI.");
    expect(projectParts.refs).toContain("- Alpha App: projectId=proj-alpha");
    expect(projectParts.refs).toContain("- Beta API: projectId=proj-beta");
    expect(projectParts.refs).toContain("- Gamma CLI: projectId=proj-gamma");

    const threads = await harness.callTool("t3_list_threads");
    expect(threads.isError).toBe(false);
    expect(threads.text).toContain(REF_MARKER);
    const threadParts = splitSpokenAndRefs(threads.text);
    expect(threadParts.spoken).not.toContain("thread-1");
    expect(threadParts.spoken).not.toContain("proj-alpha");
    expect(threadParts.refs).toContain(
      "- Fix login redirect: threadId=thread-1 projectId=proj-alpha",
    );

    const read = await harness.callTool("t3_read_thread", { threadId: "thread-1" });
    expect(read.isError).toBe(false);
    expect(read.text).toContain(REF_MARKER);
    const readParts = splitSpokenAndRefs(read.text);
    expect(readParts.spoken).toContain("Pending question: Keep cookie fallback?");
    expect(readParts.spoken).not.toContain("thread-1");
    expect(readParts.spoken).not.toContain("proj-alpha");
    expect(readParts.spoken).not.toContain("req-1");
    expect(readParts.spoken).not.toContain("q-cookie");
    expect(readParts.spoken).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(readParts.spoken).not.toContain("https://example.test/logs/123");
    expect(readParts.refs).toContain(
      "- Fix login redirect: threadId=thread-1 projectId=proj-alpha",
    );
    expect(readParts.refs).toContain(
      "- question: threadId=thread-1 requestId=req-1 questionId=q-cookie options=[1:Yes, 2:No]",
    );

    const prsByThread = await harness.callTool("t3_pull_requests", {
      threadId: "thread-1",
    });
    expect(prsByThread.isError).toBe(false);
    expect(prsByThread.text).toContain(REF_MARKER);
    expect(splitSpokenAndRefs(prsByThread.text).refs).toContain(
      "- pr: number=42 repository=example/alpha-app threadId=thread-1",
    );

    const prByNumber = await harness.callTool("t3_pull_requests", { number: 42 });
    expect(prByNumber.isError).toBe(false);
    expect(prByNumber.text).toContain(REF_MARKER);
    expect(splitSpokenAndRefs(prByNumber.text).refs).toContain(
      "- pr: number=42 repository=example/alpha-app",
    );

    const launched = await harness.callTool("t3_launch_thread", {
      projectId: "proj-alpha",
      title: "Check webhooks",
    });
    expect(launched.isError).toBe(false);
    expect(launched.text).toContain(REF_MARKER);
    const launchedParts = splitSpokenAndRefs(launched.text);
    expect(launchedParts.spoken).toBe('Launched thread "Check webhooks" (idle).');
    expect(launchedParts.refs).toMatch(/- threadId=thread-\d+ projectId=proj-alpha/);

    const sent = await harness.callTool("t3_send_message", {
      threadId: "thread-3",
      message: "Run tests.",
    });
    expect(sent.isError).toBe(false);
    expect(splitSpokenAndRefs(sent.text).refs).toContain("- threadId=thread-3");

    const interrupted = await harness.callTool("t3_interrupt_thread", {
      threadId: "thread-3",
    });
    expect(interrupted.isError).toBe(false);
    expect(splitSpokenAndRefs(interrupted.text).refs).toContain("- threadId=thread-3");

    const organized = await harness.callTool("t3_organize_thread", {
      threadId: "thread-1",
      action: "pin",
    });
    expect(organized.isError).toBe(false);
    expect(splitSpokenAndRefs(organized.text).refs).toContain("- threadId=thread-1");

    const answered = await harness.callTool("t3_answer_question", {
      threadId: "thread-1",
      requestId: "req-1",
      answers: { "q-cookie": "Yes" },
    });
    expect(answered.isError).toBe(false);
    const answeredParts = splitSpokenAndRefs(answered.text);
    expect(answeredParts.spoken.toLowerCase()).toContain("answer");
    expect(answeredParts.spoken).not.toContain("req-1");
    expect(answeredParts.refs).toContain("- threadId=thread-1 requestId=req-1");

    const prAction = await harness.callTool("t3_pr_action", {
      action: "rerun_ci",
      number: 42,
      repository: "example/alpha-app",
    });
    expect(prAction.isError).toBe(false);
    expect(splitSpokenAndRefs(prAction.text).refs).toContain(
      "- pr: number=42 repository=example/alpha-app",
    );
    expect(prAction.text).not.toContain("https://");

    const merged = await harness.callTool("t3_merge_pull_request", {
      number: 42,
      repository: "example/alpha-app",
    });
    expect(merged.isError).toBe(false);
    expect(splitSpokenAndRefs(merged.text).refs).toContain(
      "- pr: number=42 repository=example/alpha-app",
    );
    expect(merged.text).not.toContain("https://");
  });

  it("keeps includeIds backwards-compatible on t3_list_projects and t3_read_thread", async () => {
    const harness = await startBridgeHarness();

    const projects = await harness.callTool("t3_list_projects", {
      includeIds: true,
    });
    expect(projects.isError).toBe(false);
    const projectParts = splitSpokenAndRefs(projects.text);
    expect(projectParts.spoken).toContain("Alpha App (proj-alpha)");
    expect(projectParts.refs).toContain("- Alpha App: projectId=proj-alpha");

    const read = await harness.callTool("t3_read_thread", {
      threadId: "thread-1",
      includeIds: true,
    });
    expect(read.isError).toBe(false);
    const readParts = splitSpokenAndRefs(read.text);
    expect(readParts.spoken).toContain("[thread-1]");
    expect(readParts.spoken).toContain("(request req-1)");
    expect(readParts.spoken).toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(readParts.refs).toContain("questionId=q-cookie");
  });

  it("fetches pending requests for up to 5 displayed question threads in t3_brief", async () => {
    const questionThreads: T3ThreadSummary[] = Array.from({ length: 5 }, (_, idx) =>
      makeSampleThread({
        threadId: `thread-w${idx + 1}`,
        projectId: "proj-alpha",
        title: `Active task ${idx + 1}`,
        status: idx % 2 === 0 ? "running" : "completed",
      }),
    );

    const stubBackend = {
      async listProjects() {
        return {
          projects: [
            {
              id: "proj-alpha",
              title: "Alpha App",
              workspaceRoot: "/workspace/alpha-app",
              createdAt: "2026-01-10T10:00:00.000Z",
              updatedAt: "2026-01-15T12:00:00.000Z",
              deletedAt: null,
            },
          ],
          nextCursor: null,
        };
      },
      async listThreads() {
        return {
          projectId: null,
          currentThreadId: null,
          threads: questionThreads,
          nextCursor: null,
          total: questionThreads.length,
        };
      },
      async listPendingRequests({ threadId }: { threadId: string }) {
        const suffix = threadId.replace("thread-w", "");
        return { requestIds: [`req-w${suffix}`] };
      },
      async readPendingRequest({ requestId }: { threadId: string; requestId: string }) {
        const suffix = requestId.replace("req-w", "");
        return {
          requestId,
          questions: [
            {
              id: `q-w${suffix}`,
              question: `Approve step ${suffix}?`,
              options: [{ label: "Yes" }, { label: "No" }],
            },
          ],
        };
      },
      async close() {},
    } as unknown as T3BackendClient;

    const bridge = createMcpBridge({ backend: stubBackend });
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
        params: { name: "t3_brief", arguments: {} },
      }),
    });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    const text = payload.result?.content?.[0]?.text ?? "";
    for (let i = 1; i <= 5; i += 1) {
      expect(text).toContain(`Approve step ${i}?`);
      expect(text).toContain(`questionId=q-w${i}`);
    }
  });

  it("resolves project names for t3_list_threads and t3_launch_thread and refuses ambiguous project queries", async () => {
    const harness = await startBridgeHarness();

    const byExactProject = await harness.callTool("t3_list_threads", {
      project: "Alpha App",
    });
    expect(byExactProject.isError).toBe(false);
    expect(byExactProject.text).toContain("Fix login redirect");
    expect(
      harness.mock.calls.filter((c) => c.name === "t3_project_list"),
    ).toHaveLength(1);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_list",
      arguments: {
        projectId: "proj-alpha",
      },
    });
    expect(harness.mock.calls.at(-1)?.arguments.allProjects).toBeUndefined();

    const callsBeforeBeta = harness.mock.calls.length;
    const bySubstringProject = await harness.callTool("t3_list_threads", {
      project: "beta",
    });
    expect(bySubstringProject.isError).toBe(false);
    expect(bySubstringProject.text).toContain("Schema migration");
    const betaCalls = harness.mock.calls.slice(callsBeforeBeta);
    expect(betaCalls.filter((c) => c.name === "t3_project_list")).toHaveLength(1);
    expect(betaCalls.at(-1)).toMatchObject({
      name: "t3_thread_list",
      arguments: { projectId: "proj-beta" },
    });

    const callsBeforeId = harness.mock.calls.length;
    const byIdInProject = await harness.callTool("t3_list_threads", {
      project: "proj-gamma",
    });
    expect(byIdInProject.isError).toBe(false);
    expect(byIdInProject.text).toContain("Publish build");
    expect(
      harness.mock.calls
        .slice(callsBeforeId)
        .filter((c) => c.name === "t3_project_list"),
    ).toHaveLength(1);

    harness.mock.addProject({
      id: "proj-delta",
      title: "Delta App",
      workspaceRoot: "/workspace/delta-app",
      pinnedAt: null,
      archivedAt: null,
      createdAt: "2026-01-13T10:00:00.000Z",
      updatedAt: "2026-01-15T12:00:00.000Z",
      deletedAt: null,
    });
    const callsBeforeAmbiguous = harness.mock.calls.length;
    const ambiguous = await harness.callTool("t3_list_threads", {
      project: "app",
    });
    expect(ambiguous.isError).toBe(true);
    const ambiguousParts = splitSpokenAndRefs(ambiguous.text);
    expect(ambiguousParts.spoken).toContain("Alpha App");
    expect(ambiguousParts.spoken).toContain("Delta App");
    expect(ambiguousParts.refs).toContain("projectId=proj-alpha");
    expect(ambiguousParts.refs).toContain("projectId=proj-delta");
    const ambiguousCalls = harness.mock.calls.slice(callsBeforeAmbiguous);
    expect(
      ambiguousCalls.filter((c) => c.name === "t3_project_list"),
    ).toHaveLength(1);
    expect(
      ambiguousCalls.filter((c) => c.name === "t3_thread_list"),
    ).toHaveLength(0);

    const callsBeforeLaunch = harness.mock.calls.length;
    const launched = await harness.callTool("t3_launch_thread", {
      project: "alpha",
      message: "Check session timeout handling",
    });
    expect(launched.isError).toBe(false);
    const launchParts = splitSpokenAndRefs(launched.text);
    expect(launchParts.spoken).toContain("Alpha App");
    expect(launchParts.spoken).toContain("Check session timeout handling");
    expect(launchParts.refs).toContain("projectId=proj-alpha");
    const launchCalls = harness.mock.calls.slice(callsBeforeLaunch);
    expect(launchCalls.filter((c) => c.name === "t3_project_list")).toHaveLength(1);
    expect(launchCalls.at(-1)).toMatchObject({
      name: "t3_thread_launch",
      arguments: { projectId: "proj-alpha" },
    });

    const callsBeforeBadLaunch = harness.mock.calls.length;
    const launchBoth = await harness.callTool("t3_launch_thread", {
      project: "alpha",
      scratch: true,
      message: "Should fail",
    });
    expect(launchBoth.isError).toBe(true);
    const launchNeither = await harness.callTool("t3_launch_thread", {
      message: "Should also fail",
    });
    expect(launchNeither.isError).toBe(true);
    expect(harness.mock.calls).toHaveLength(callsBeforeBadLaunch);
  });

  it("resolves thread names in t3_read_thread and t3_pull_requests across exact, project/title, quoted, and substring forms", async () => {
    const harness = await startBridgeHarness();

    const callsBeforeExact = harness.mock.calls.length;
    const readExact = await harness.callTool("t3_read_thread", {
      thread: "Fix login redirect",
    });
    expect(readExact.isError).toBe(false);
    expect(readExact.text).toContain("Keep cookie fallback?");
    const exactCalls = harness.mock.calls.slice(callsBeforeExact);
    expect(exactCalls.filter((c) => c.name === "t3_thread_list")).toHaveLength(1);
    expect(exactCalls.filter((c) => c.name === "t3_project_list")).toHaveLength(0);

    const callsBeforePair = harness.mock.calls.length;
    const readPair = await harness.callTool("t3_read_thread", {
      thread: "Alpha App / Fix login redirect",
    });
    expect(readPair.isError).toBe(false);
    expect(splitSpokenAndRefs(readPair.text).spoken).toContain("in Alpha App");
    const pairCalls = harness.mock.calls.slice(callsBeforePair);
    expect(pairCalls.filter((c) => c.name === "t3_project_list")).toHaveLength(1);
    expect(pairCalls.filter((c) => c.name === "t3_thread_list")).toHaveLength(1);

    const readQuotedPair = await harness.callTool("t3_read_thread", {
      thread: 'Alpha App / "Fix login redirect"',
    });
    expect(readQuotedPair.isError).toBe(false);
    expect(splitSpokenAndRefs(readQuotedPair.text).spoken).toContain("in Alpha App");

    const callsBeforeSub = harness.mock.calls.length;
    const readSubstring = await harness.callTool("t3_read_thread", {
      thread: "login redirect",
    });
    expect(readSubstring.isError).toBe(false);
    expect(readSubstring.text).toContain("Fix login redirect");
    expect(
      harness.mock.calls
        .slice(callsBeforeSub)
        .filter((c) => c.name === "t3_thread_list"),
    ).toHaveLength(1);

    const readByIdInThread = await harness.callTool("t3_read_thread", {
      thread: "thread-1",
    });
    expect(readByIdInThread.isError).toBe(false);
    expect(readByIdInThread.text).toContain("Fix login redirect");

    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-slash",
        projectId: "proj-gamma",
        title: "Investigate CPU / memory spikes",
        status: "running",
      }),
    );
    const readLiteralSlash = await harness.callTool("t3_read_thread", {
      thread: "Investigate CPU / memory spikes",
    });
    expect(readLiteralSlash.isError).toBe(false);
    expect(readLiteralSlash.text).toContain("Investigate CPU / memory spikes");

    const callsBeforePrExact = harness.mock.calls.length;
    const prsExact = await harness.callTool("t3_pull_requests", {
      thread: "Fix login redirect",
    });
    expect(prsExact.isError).toBe(false);
    expect(prsExact.text).toContain("#42");
    expect(
      harness.mock.calls
        .slice(callsBeforePrExact)
        .filter((c) => c.name === "t3_thread_list"),
    ).toHaveLength(1);

    const prsPair = await harness.callTool("t3_pull_requests", {
      thread: "Alpha App / Fix login redirect",
    });
    expect(prsPair.isError).toBe(false);
    expect(prsPair.text).toContain("#42");

    const callsBeforePrSub = harness.mock.calls.length;
    const prsSub = await harness.callTool("t3_pull_requests", {
      thread: "login redirect",
    });
    expect(prsSub.isError).toBe(false);
    expect(prsSub.text).toContain("#42");
    expect(
      harness.mock.calls
        .slice(callsBeforePrSub)
        .filter((c) => c.name === "t3_thread_list"),
    ).toHaveLength(1);
  });

  it("resolves thread names for t3_send_message, t3_interrupt_thread, and t3_organize_thread and names the target in spoken output", async () => {
    const harness = await startBridgeHarness();

    const callsBeforeSend = harness.mock.calls.length;
    const sent = await harness.callTool("t3_send_message", {
      thread: "dark mode",
      message: "Check contrast ratios.",
    });
    expect(sent.isError).toBe(false);
    const sentParts = splitSpokenAndRefs(sent.text);
    expect(sentParts.spoken).toContain('"Add dark mode"');
    expect(sentParts.refs).toContain("threadId=thread-3");
    const sendCalls = harness.mock.calls.slice(callsBeforeSend);
    expect(sendCalls.filter((c) => c.name === "t3_thread_list")).toHaveLength(1);
    expect(sendCalls.at(-1)).toMatchObject({
      name: "t3_thread_send",
      arguments: { threadId: "thread-3", message: "Check contrast ratios." },
    });

    const callsBeforeInterrupt = harness.mock.calls.length;
    const interrupted = await harness.callTool("t3_interrupt_thread", {
      thread: "Add dark mode",
      reason: "Pause for review",
    });
    expect(interrupted.isError).toBe(false);
    const interruptParts = splitSpokenAndRefs(interrupted.text);
    expect(interruptParts.spoken).toContain('"Add dark mode"');
    expect(interruptParts.refs).toContain("threadId=thread-3");
    const interruptCalls = harness.mock.calls.slice(callsBeforeInterrupt);
    expect(interruptCalls.filter((c) => c.name === "t3_thread_list")).toHaveLength(1);
    expect(interruptCalls.at(-1)).toMatchObject({
      name: "t3_thread_interrupt",
      arguments: { threadId: "thread-3", reason: "Pause for review" },
    });

    const callsBeforeRestart = harness.mock.calls.length;
    const restarted = await harness.callTool("t3_interrupt_thread", {
      thread: "dark mode",
      message: "Run tests before building.",
    });
    expect(restarted.isError).toBe(false);
    expect(splitSpokenAndRefs(restarted.text).spoken).toContain('"Add dark mode"');
    expect(splitSpokenAndRefs(restarted.text).spoken.toLowerCase()).toContain(
      "restarted",
    );
    const restartCalls = harness.mock.calls.slice(callsBeforeRestart);
    expect(restartCalls.filter((c) => c.name === "t3_thread_list")).toHaveLength(1);
    expect(restartCalls.at(-1)).toMatchObject({
      name: "t3_thread_send",
      arguments: { threadId: "thread-3", mode: "restart" },
    });

    const callsBeforeBadSnooze = harness.mock.calls.length;
    const badSnooze = await harness.callTool("t3_organize_thread", {
      thread: "health check",
      action: "snooze",
    });
    expect(badSnooze.isError).toBe(true);
    expect(harness.mock.calls).toHaveLength(callsBeforeBadSnooze);

    const callsBeforeOrganize = harness.mock.calls.length;
    const organized = await harness.callTool("t3_organize_thread", {
      thread: "health check",
      action: "settle",
    });
    expect(organized.isError).toBe(false);
    const orgParts = splitSpokenAndRefs(organized.text);
    expect(orgParts.spoken).toBe('Settled "Add health check".');
    expect(orgParts.refs).toContain("threadId=thread-5");
    const orgCalls = harness.mock.calls.slice(callsBeforeOrganize);
    expect(orgCalls.filter((c) => c.name === "t3_thread_list")).toHaveLength(1);
    expect(orgCalls.at(-1)).toMatchObject({
      name: "t3_thread_organize",
      arguments: { threadId: "thread-5", action: "settle" },
    });
  });

  it("resolves linked open PRs from a thread name for t3_pr_action and t3_merge_pull_request", async () => {
    const harness = await startBridgeHarness();

    const rerun = await harness.callTool("t3_pr_action", {
      action: "rerun_ci",
      thread: "Fix login redirect",
      check: "lint",
    });
    expect(rerun.isError).toBe(false);
    const rerunParts = splitSpokenAndRefs(rerun.text);
    expect(rerunParts.spoken).toContain("PR #42");
    expect(rerunParts.spoken).toContain('for "Fix login redirect"');
    expect(rerunParts.refs).toContain("number=42");
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "ci_rerun",
      arguments: { number: 42, repository: "example/alpha-app", check: "lint" },
    });

    const watch = await harness.callTool("t3_pr_action", {
      action: "watch",
      thread: "Fix login redirect",
    });
    expect(watch.isError).toBe(false);
    expect(splitSpokenAndRefs(watch.text).spoken).toContain("PR #42");
    expect(splitSpokenAndRefs(watch.text).spoken).toContain(
      'for "Fix login redirect"',
    );
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "watch_pull_request",
      arguments: {
        threadId: "thread-1",
        number: 42,
        repository: "example/alpha-app",
      },
    });

    const unwatch = await harness.callTool("t3_pr_action", {
      action: "unwatch",
      thread: "Fix login redirect",
    });
    expect(unwatch.isError).toBe(false);
    expect(splitSpokenAndRefs(unwatch.text).spoken).toContain("PR #42");
    expect(splitSpokenAndRefs(unwatch.text).spoken).toContain(
      'for "Fix login redirect"',
    );
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "unwatch_pull_request",
      arguments: {
        threadId: "thread-1",
        number: 42,
        repository: "example/alpha-app",
      },
    });

    const callsBeforeBadComment = harness.mock.calls.length;
    const badComment = await harness.callTool("t3_pr_action", {
      action: "comment",
      thread: "Fix login redirect",
    });
    expect(badComment.isError).toBe(true);
    expect(harness.mock.calls).toHaveLength(callsBeforeBadComment);

    const comment = await harness.callTool("t3_pr_action", {
      action: "comment",
      thread: "Fix login redirect",
      body: "Ready after checks pass.",
    });
    expect(comment.isError).toBe(false);
    expect(splitSpokenAndRefs(comment.text).spoken).toContain("PR #42");
    expect(splitSpokenAndRefs(comment.text).spoken).toContain(
      'for "Fix login redirect"',
    );
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "pull_request_respond",
      arguments: {
        number: 42,
        repository: "example/alpha-app",
        body: "Ready after checks pass.",
      },
    });

    const headSha = "0123456789abcdef0123456789abcdef01234567";
    harness.mock.setPullRequestOverride({ headSha });
    const merged = await harness.callTool("t3_merge_pull_request", {
      thread: "Fix login redirect",
    });
    expect(merged.isError).toBe(false);
    const mergedParts = splitSpokenAndRefs(merged.text);
    expect(mergedParts.spoken).toContain('PR #42 "Fix login redirect validation"');
    expect(mergedParts.spoken).toContain('on "Fix login redirect"');
    expect(mergedParts.spoken).toContain("squash");
    expect(merged.text).not.toContain(headSha);
    expect(merged.text).not.toContain("https://");
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "pull_request_merge",
      arguments: {
        number: 42,
        repository: "example/alpha-app",
        expectedHeadSha: headSha,
        method: "squash",
      },
    });

    const callsBeforeMissingTarget = harness.mock.calls.length;
    const missingMergeTarget = await harness.callTool("t3_merge_pull_request", {});
    expect(missingMergeTarget.isError).toBe(true);
    expect(missingMergeTarget.text).toMatch(/pull request number|thread name/i);
    const missingPrActionTarget = await harness.callTool("t3_pr_action", {
      action: "rerun_ci",
    });
    expect(missingPrActionTarget.isError).toBe(true);
    expect(harness.mock.calls).toHaveLength(callsBeforeMissingTarget);
  });

  it("refuses ambiguous threads, duplicate exact titles, and multi-PR threads without mutating, and enforces active-over-settled and zero extra ID lookups", async () => {
    const harness = await startBridgeHarness();

    const ambigSend = await harness.callTool("t3_send_message", {
      thread: "add",
      message: "Should not send",
    });
    expect(ambigSend.isError).toBe(true);
    const ambigSendParts = splitSpokenAndRefs(ambigSend.text);
    expect(ambigSendParts.spoken).toContain("Add dark mode");
    expect(ambigSendParts.spoken).toContain("Add health check");
    expect(ambigSendParts.refs).toContain("threadId=thread-3");
    expect(ambigSendParts.refs).toContain("threadId=thread-5");

    const ambigInterrupt = await harness.callTool("t3_interrupt_thread", {
      thread: "add",
    });
    expect(ambigInterrupt.isError).toBe(true);

    const ambigOrganize = await harness.callTool("t3_organize_thread", {
      thread: "add",
      action: "settle",
    });
    expect(ambigOrganize.isError).toBe(true);

    const ambigMerge = await harness.callTool("t3_merge_pull_request", {
      thread: "add",
    });
    expect(ambigMerge.isError).toBe(true);

    expect(
      harness.mock.calls.filter((c) =>
        [
          "t3_thread_send",
          "t3_thread_interrupt",
          "t3_thread_organize",
          "pull_request_merge",
        ].includes(c.name),
      ),
    ).toHaveLength(0);

    // Duplicate exact title across two projects
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-dup-beta",
        projectId: "proj-beta",
        title: "Add dark mode",
        status: "idle",
      }),
    );
    const dupAmbig = await harness.callTool("t3_organize_thread", {
      thread: "Add dark mode",
      action: "pin",
    });
    expect(dupAmbig.isError).toBe(true);
    expect(splitSpokenAndRefs(dupAmbig.text).refs).toContain("threadId=thread-3");
    expect(splitSpokenAndRefs(dupAmbig.text).refs).toContain(
      "threadId=thread-dup-beta",
    );
    expect(
      harness.mock.calls.filter((c) => c.name === "t3_thread_organize"),
    ).toHaveLength(0);

    const dupScoped = await harness.callTool("t3_organize_thread", {
      thread: "Add dark mode",
      project: "Beta API",
      action: "pin",
    });
    expect(dupScoped.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_organize",
      arguments: { threadId: "thread-dup-beta", action: "pin" },
    });

    // Active-over-settled precedence: settled resolves when no active matches, active wins when present
    const settledMatch = await harness.callTool("t3_organize_thread", {
      thread: "Old cleanup",
      action: "unsettle",
    });
    expect(settledMatch.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_organize",
      arguments: { threadId: "thread-6", action: "unsettle" },
    });

    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-active-cleanup",
        projectId: "proj-alpha",
        title: "Old cleanup",
        status: "running",
        settled: false,
      }),
    );
    const activeWins = await harness.callTool("t3_organize_thread", {
      thread: "Old cleanup",
      action: "pin",
    });
    expect(activeWins.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_organize",
      arguments: { threadId: "thread-active-cleanup", action: "pin" },
    });

    // Thread with 2 open linked PRs refuses merge and rerun_ci with zero write calls
    harness.mock.setThreadPullRequests("thread-1", [
      {
        host: "github.example.test",
        repository: "example/alpha-app",
        number: 42,
        url: "https://github.example.test/example/alpha-app/pull/42",
        source: "linked",
        watching: true,
        state: "open",
        title: "Fix login redirect validation",
        headBranch: "fix/login",
        baseBranch: "main",
        isDraft: false,
        stack: null,
      },
      {
        host: "github.example.test",
        repository: "example/alpha-app",
        number: 43,
        url: "https://github.example.test/example/alpha-app/pull/43",
        source: "linked",
        watching: false,
        state: "open",
        title: "Follow-up cookie cleanup",
        headBranch: "fix/cookie",
        baseBranch: "main",
        isDraft: false,
        stack: null,
      },
    ]);

    const multiPrMerge = await harness.callTool("t3_merge_pull_request", {
      thread: "Fix login redirect",
    });
    expect(multiPrMerge.isError).toBe(true);
    const multiPrMergeParts = splitSpokenAndRefs(multiPrMerge.text);
    expect(multiPrMergeParts.spoken).toContain("PR #42");
    expect(multiPrMergeParts.spoken).toContain("PR #43");
    expect(multiPrMergeParts.refs).toContain("number=42");
    expect(multiPrMergeParts.refs).toContain("number=43");

    const multiPrRerun = await harness.callTool("t3_pr_action", {
      action: "rerun_ci",
      thread: "Fix login redirect",
    });
    expect(multiPrRerun.isError).toBe(true);
    expect(splitSpokenAndRefs(multiPrRerun.text).spoken).toContain("PR #42");
    expect(splitSpokenAndRefs(multiPrRerun.text).spoken).toContain("PR #43");
    expect(
      harness.mock.calls.filter(
        (c) => c.name === "pull_request_merge" || c.name === "ci_rerun",
      ),
    ).toHaveLength(0);

    // Explicit threadId / projectId makes zero extra lookup calls
    const callsBeforeExplicit = harness.mock.calls.length;
    await harness.callTool("t3_list_threads", { projectId: "proj-alpha" });
    await harness.callTool("t3_launch_thread", {
      projectId: "proj-alpha",
      title: "Direct ID launch",
    });
    await harness.callTool("t3_send_message", {
      threadId: "thread-3",
      message: "Direct ID message",
    });
    await harness.callTool("t3_interrupt_thread", { threadId: "thread-3" });
    await harness.callTool("t3_organize_thread", {
      threadId: "thread-5",
      action: "pin",
    });
    const explicitCalls = harness.mock.calls.slice(callsBeforeExplicit);
    expect(
      explicitCalls.filter((c) => c.name === "t3_project_list"),
    ).toHaveLength(0);
    // Only the explicit t3_list_threads call itself should invoke t3_thread_list
    expect(
      explicitCalls.filter((c) => c.name === "t3_thread_list"),
    ).toHaveLength(1);
    expect(
      explicitCalls.filter((c) => c.name === "t3_thread_read"),
    ).toHaveLength(0);
  });

  it("ranks exact thread title matches ahead of active substring matches and breaks ties by activity", async () => {
    const harness = await startBridgeHarness();

    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-settled-theme",
        projectId: "proj-alpha",
        title: "Enable dark theme",
        status: "completed",
        settled: true,
        settledAt: "2026-01-14T19:00:00.000Z",
      }),
    );
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-active-theme-toggle",
        projectId: "proj-alpha",
        title: "Enable dark theme toggle",
        status: "running",
        settled: false,
      }),
    );

    const readSettled = await harness.callTool("t3_read_thread", {
      thread: "Enable dark theme",
    });
    expect(readSettled.isError).toBe(false);
    const readSettledParts = splitSpokenAndRefs(readSettled.text);
    expect(readSettledParts.spoken).toContain("Enable dark theme");
    expect(readSettledParts.spoken).not.toContain("Enable dark theme toggle");
    expect(readSettledParts.refs).toContain("threadId=thread-settled-theme");
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_read",
      arguments: { threadId: "thread-settled-theme" },
    });

    const unsettled = await harness.callTool("t3_organize_thread", {
      thread: "Enable dark theme",
      action: "unsettle",
    });
    expect(unsettled.isError).toBe(false);
    const unsettledParts = splitSpokenAndRefs(unsettled.text);
    expect(unsettledParts.spoken).toBe('Unsettled "Enable dark theme".');
    expect(unsettledParts.refs).toContain("threadId=thread-settled-theme");
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_organize",
      arguments: { threadId: "thread-settled-theme", action: "unsettle" },
    });

    const sentSettled = await harness.callTool("t3_send_message", {
      thread: "Enable dark theme",
      message: "Resume this task.",
    });
    expect(sentSettled.isError).toBe(false);
    expect(splitSpokenAndRefs(sentSettled.text).spoken).toContain(
      '"Enable dark theme"',
    );
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_send",
      arguments: {
        threadId: "thread-settled-theme",
        message: "Resume this task.",
      },
    });

    // Scoped project and "Project / Title" form rank exact settled over active substring.
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-beta-dark-settled",
        projectId: "proj-beta",
        title: "Add dark mode",
        status: "completed",
        settled: true,
        settledAt: "2026-01-14T19:00:00.000Z",
      }),
    );
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-beta-dark-toggle",
        projectId: "proj-beta",
        title: "Add dark mode toggle",
        status: "running",
        settled: false,
      }),
    );

    const readPairSettled = await harness.callTool("t3_read_thread", {
      thread: "Beta API / Add dark mode",
    });
    expect(readPairSettled.isError).toBe(false);
    expect(splitSpokenAndRefs(readPairSettled.text).refs).toContain(
      "threadId=thread-beta-dark-settled",
    );

    const organizeScopedSettled = await harness.callTool("t3_organize_thread", {
      thread: "Add dark mode",
      project: "Beta API",
      action: "unsettle",
    });
    expect(organizeScopedSettled.isError).toBe(false);
    expect(splitSpokenAndRefs(organizeScopedSettled.text).spoken).toBe(
      'Unsettled "Add dark mode".',
    );
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_organize",
      arguments: { threadId: "thread-beta-dark-settled", action: "unsettle" },
    });

    // Activity breaks ties when both active and settled have the same exact title.
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-active-old-cleanup",
        projectId: "proj-alpha",
        title: "Old cleanup",
        status: "running",
        settled: false,
      }),
    );
    const activeExactTie = await harness.callTool("t3_read_thread", {
      thread: "Old cleanup",
    });
    expect(activeExactTie.isError).toBe(false);
    expect(splitSpokenAndRefs(activeExactTie.text).refs).toContain(
      "threadId=thread-active-old-cleanup",
    );

    // Ambiguous settled exact matches return a disambiguation error without falling through to an active substring.
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-rel-settled-1",
        projectId: "proj-alpha",
        title: "Release checklist",
        status: "completed",
        settled: true,
        settledAt: "2026-01-14T18:00:00.000Z",
      }),
    );
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-rel-settled-2",
        projectId: "proj-beta",
        title: "Release checklist",
        status: "completed",
        settled: true,
        settledAt: "2026-01-14T18:30:00.000Z",
      }),
    );
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-rel-active-sub",
        projectId: "proj-alpha",
        title: "Release checklist automation",
        status: "running",
        settled: false,
      }),
    );
    const sendsBeforeAmbigSettled = harness.mock.calls.filter(
      (c) => c.name === "t3_thread_send",
    ).length;
    const ambigSettled = await harness.callTool("t3_send_message", {
      thread: "Release checklist",
      message: "Check items.",
    });
    expect(ambigSettled.isError).toBe(true);
    const ambigSettledParts = splitSpokenAndRefs(ambigSettled.text);
    expect(ambigSettledParts.spoken).toContain("Release checklist");
    expect(ambigSettledParts.refs).toContain("threadId=thread-rel-settled-1");
    expect(ambigSettledParts.refs).toContain("threadId=thread-rel-settled-2");
    expect(ambigSettledParts.refs).not.toContain("threadId=thread-rel-active-sub");
    expect(
      harness.mock.calls.filter((c) => c.name === "t3_thread_send"),
    ).toHaveLength(sendsBeforeAmbigSettled);

    // Within the substring tier, an active substring beats a settled substring.
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-bill-active",
        projectId: "proj-alpha",
        title: "Billing webhook retry",
        status: "running",
        settled: false,
      }),
    );
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-bill-settled",
        projectId: "proj-beta",
        title: "Billing webhook cleanup",
        status: "completed",
        settled: true,
        settledAt: "2026-01-14T17:00:00.000Z",
      }),
    );
    const activeSubstringTie = await harness.callTool("t3_read_thread", {
      thread: "billing webhook",
    });
    expect(activeSubstringTie.isError).toBe(false);
    expect(splitSpokenAndRefs(activeSubstringTie.text).refs).toContain(
      "threadId=thread-bill-active",
    );
  });

  it("matches an exact literal slash thread title ahead of a project-substring split", async () => {
    const harness = await startBridgeHarness();

    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-literal-api",
        projectId: "proj-alpha",
        title: "API / migration",
        status: "completed",
        settled: true,
        settledAt: "2026-01-14T19:00:00.000Z",
      }),
    );

    const readLiteral = await harness.callTool("t3_read_thread", {
      thread: "API / migration",
    });
    expect(readLiteral.isError).toBe(false);
    const readLiteralParts = splitSpokenAndRefs(readLiteral.text);
    expect(readLiteralParts.spoken).toContain("API / migration");
    expect(readLiteralParts.refs).toContain("threadId=thread-literal-api");
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_read",
      arguments: { threadId: "thread-literal-api" },
    });

    const organizeLiteral = await harness.callTool("t3_organize_thread", {
      thread: "API / migration",
      action: "unsettle",
    });
    expect(organizeLiteral.isError).toBe(false);
    expect(splitSpokenAndRefs(organizeLiteral.text).spoken).toBe(
      'Unsettled "API / migration".',
    );
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_organize",
      arguments: { threadId: "thread-literal-api", action: "unsettle" },
    });
  });

  it("auto-targets a single waiting question in one call and validates answer vs answers", async () => {
    const harness = await startBridgeHarness();

    const callsBeforeInvalid = harness.mock.calls.length;
    const neither = await harness.callTool("t3_answer_question", {});
    expect(neither.isError).toBe(true);
    expect(neither.text).toMatch(/answer or answers/i);

    const both = await harness.callTool("t3_answer_question", {
      answer: "yes",
      answers: { "q-cookie": "Yes" },
    });
    expect(both.isError).toBe(true);
    expect(both.text).toMatch(/not both/i);
    expect(harness.mock.calls).toHaveLength(callsBeforeInvalid);

    const answered = await harness.callTool("t3_answer_question", {
      answer: "yes",
    });
    expect(answered.isError).toBe(false);
    const parts = splitSpokenAndRefs(answered.text);
    expect(parts.spoken).toBe(
      'Answered "Keep cookie fallback?" with "Yes" on "Fix login redirect".',
    );
    expect(parts.refs).toContain("- threadId=thread-1 requestId=req-1");
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        threadId: "thread-1",
        requestId: "req-1",
        answers: { "q-cookie": "Yes" },
      },
    });
  });

  it("matches options by number, prefix, ordinal, unique substring, exact numeric label, option value, and multiSelect", async () => {
    const harness = await startBridgeHarness();

    const cases: Array<{ input: string; expected: string }> = [
      { input: "1", expected: "Yes" },
      { input: "option 2", expected: "No" },
      { input: "second", expected: "No" },
      { input: "the first option", expected: "Yes" },
    ];
    for (const item of cases) {
      const res = await harness.callTool("t3_answer_question", {
        answer: item.input,
      });
      expect(res.isError, `input ${item.input}`).toBe(false);
      expect(harness.mock.calls.at(-1)).toMatchObject({
        name: "t3_pending_request",
        arguments: {
          action: "respond",
          threadId: "thread-1",
          requestId: "req-1",
          answers: { "q-cookie": item.expected },
        },
      });
    }

    harness.mock.setPendingRequests("thread-1", [
      {
        requestId: "req-sub",
        questions: [
          {
            id: "q-sub",
            question: "Which fallback behavior?",
            options: [{ label: "Keep cookie" }, { label: "Drop token" }],
          },
        ],
      },
    ]);
    const subMatch = await harness.callTool("t3_answer_question", {
      answer: "keep",
    });
    expect(subMatch.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        requestId: "req-sub",
        answers: { "q-sub": "Keep cookie" },
      },
    });

    // Exact numeric option label "2" wins over 1-based index 2 ("4").
    harness.mock.setPendingRequests("thread-1", [
      {
        requestId: "req-num",
        questions: [
          {
            id: "q-workers",
            question: "How many workers?",
            options: [{ label: "2" }, { label: "4" }],
          },
        ],
      },
    ]);
    const numericLabel = await harness.callTool("t3_answer_question", {
      answer: "2",
    });
    expect(numericLabel.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        requestId: "req-num",
        answers: { "q-workers": "2" },
      },
    });

    // Option value differing from label and multiSelect: true submits [value].
    harness.mock.setPendingRequests("thread-1", [
      {
        requestId: "req-multi-val",
        questions: [
          {
            id: "q-validation",
            question: "Which checks to enable?",
            options: [
              { label: "Strict schemas", value: "schemas" },
              { label: "Lint rules", value: "lint" },
            ],
            multiSelect: true,
          },
        ],
      },
    ]);
    const multiVal = await harness.callTool("t3_answer_question", {
      answer: "Strict schemas",
    });
    expect(multiVal.isError).toBe(false);
    expect(splitSpokenAndRefs(multiVal.text).spoken).toContain('"Strict schemas"');
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        requestId: "req-multi-val",
        answers: { "q-validation": ["schemas"] },
      },
    });

    const respondsBeforeRange = harness.mock.calls.filter(
      (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
    ).length;
    const outOfRangePrefix = await harness.callTool("t3_answer_question", {
      answer: "option 5",
    });
    expect(outOfRangePrefix.isError).toBe(true);
    expect(outOfRangePrefix.text).toContain("1. Strict schemas");
    expect(outOfRangePrefix.text).toContain("2. Lint rules");

    const outOfRangeOrdinal = await harness.callTool("t3_answer_question", {
      answer: "third",
    });
    expect(outOfRangeOrdinal.isError).toBe(true);
    expect(
      harness.mock.calls.filter(
        (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
      ),
    ).toHaveLength(respondsBeforeRange);
  });

  it("handles free text, allowCustomAnswer false, and ambiguous option substrings safely", async () => {
    const harness = await startBridgeHarness();

    // Free text allowed when allowCustomAnswer is omitted.
    const freeDefault = await harness.callTool("t3_answer_question", {
      answer: "Keep it for mobile clients only",
    });
    expect(freeDefault.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        answers: { "q-cookie": "Keep it for mobile clients only" },
      },
    });

    // Free text allowed when allowCustomAnswer is explicitly true.
    harness.mock.setPendingRequests("thread-1", [
      {
        requestId: "req-custom-true",
        questions: [
          {
            id: "q-custom",
            question: "Choose a branch prefix?",
            options: [{ label: "feat" }, { label: "fix" }],
            allowCustomAnswer: true,
          },
        ],
      },
    ]);
    const freeExplicit = await harness.callTool("t3_answer_question", {
      answer: "chore",
    });
    expect(freeExplicit.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        requestId: "req-custom-true",
        answers: { "q-custom": "chore" },
      },
    });

    // Free text rejected when allowCustomAnswer is false.
    harness.mock.setPendingRequests("thread-1", [
      {
        requestId: "req-locked",
        questions: [
          {
            id: "q-locked",
            question: "Pick deployment target?",
            options: [{ label: "Staging" }, { label: "Production" }],
            allowCustomAnswer: false,
          },
        ],
      },
    ]);
    const respondsBeforeLocked = harness.mock.calls.filter(
      (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
    ).length;
    const rejectedCustom = await harness.callTool("t3_answer_question", {
      answer: "Canary",
    });
    expect(rejectedCustom.isError).toBe(true);
    expect(rejectedCustom.text).toContain("1. Staging");
    expect(rejectedCustom.text).toContain("2. Production");
    expect(
      harness.mock.calls.filter(
        (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
      ),
    ).toHaveLength(respondsBeforeLocked);

    // Ambiguous substring refuses without falling back to free text.
    harness.mock.setPendingRequests("thread-1", [
      {
        requestId: "req-ambig-opt",
        questions: [
          {
            id: "q-ambig",
            question: "What should stay?",
            options: [{ label: "Keep cookie" }, { label: "Keep session" }],
          },
        ],
      },
    ]);
    const ambigOption = await harness.callTool("t3_answer_question", {
      answer: "keep",
    });
    expect(ambigOption.isError).toBe(true);
    expect(ambigOption.text).toContain("1. Keep cookie");
    expect(ambigOption.text).toContain("2. Keep session");
    expect(
      harness.mock.calls.filter(
        (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
      ),
    ).toHaveLength(respondsBeforeLocked);
  });

  it("skips threads without pending questions and refuses with an app notice when none exist", async () => {
    const harness = await startBridgeHarness();

    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-approval",
        projectId: "proj-beta",
        title: "Run database cleanup",
        status: "running",
      }),
    );
    harness.mock.setPendingRequests("thread-approval", []);

    const answered = await harness.callTool("t3_answer_question", {
      answer: "yes",
    });
    expect(answered.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        threadId: "thread-1",
        requestId: "req-1",
        answers: { "q-cookie": "Yes" },
      },
    });

    // Now clear thread-1's pending user_input requests so only approval-waiting threads remain.
    harness.mock.setPendingRequests("thread-1", []);
    const respondsBeforeApprovalOnly = harness.mock.calls.filter(
      (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
    ).length;
    const approvalOnly = await harness.callTool("t3_answer_question", {
      answer: "yes",
    });
    expect(approvalOnly.isError).toBe(true);
    expect(approvalOnly.text).toMatch(/permission approvals/i);
    expect(approvalOnly.text).toMatch(/T3 Code app/i);
    expect(
      harness.mock.calls.filter(
        (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
      ),
    ).toHaveLength(respondsBeforeApprovalOnly);
  });

  it("refuses multiple waiting threads, multiple pending requests, and multi-question prompts without submitting", async () => {
    const harness = await startBridgeHarness();

    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-deploy",
        projectId: "proj-beta",
        title: "Deploy billing service",
        status: "waiting",
      }),
    );
    harness.mock.setPendingRequests("thread-deploy", [
      {
        requestId: "req-deploy-1",
        questions: [
          {
            id: "q-deploy",
            question: "Start canary deploy?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      },
    ]);

    const multiThreads = await harness.callTool("t3_answer_question", {
      answer: "yes",
    });
    expect(multiThreads.isError).toBe(true);
    const multiThreadParts = splitSpokenAndRefs(multiThreads.text);
    expect(multiThreadParts.spoken).toContain("Fix login redirect");
    expect(multiThreadParts.spoken).toContain("Deploy billing service");
    expect(multiThreadParts.refs).toContain("threadId=thread-1");
    expect(multiThreadParts.refs).toContain("threadId=thread-deploy");
    expect(
      harness.mock.calls.filter(
        (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
      ),
    ).toHaveLength(0);

    // Narrowing with thread name succeeds in one call.
    const narrowed = await harness.callTool("t3_answer_question", {
      thread: "Deploy billing service",
      answer: "yes",
    });
    expect(narrowed.isError).toBe(false);
    expect(splitSpokenAndRefs(narrowed.text).spoken).toBe(
      'Answered "Start canary deploy?" with "Yes" on "Deploy billing service".',
    );
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        threadId: "thread-deploy",
        requestId: "req-deploy-1",
        answers: { "q-deploy": "Yes" },
      },
    });

    // Multiple pending requests on one thread.
    harness.mock.setPendingRequests("thread-1", [
      {
        requestId: "req-a",
        questions: [{ id: "q-a", question: "Keep cookie fallback?", options: [{ label: "Yes" }, { label: "No" }] }],
      },
      {
        requestId: "req-b",
        questions: [{ id: "q-b", question: "Reset sessions?", options: [{ label: "Yes" }, { label: "No" }] }],
      },
    ]);
    const respondsBeforeMultiReq = harness.mock.calls.filter(
      (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
    ).length;
    const multiReq = await harness.callTool("t3_answer_question", {
      thread: "Fix login redirect",
      answer: "yes",
    });
    expect(multiReq.isError).toBe(true);
    const multiReqParts = splitSpokenAndRefs(multiReq.text);
    expect(multiReqParts.spoken).toContain("Keep cookie fallback?");
    expect(multiReqParts.spoken).toContain("Reset sessions?");
    expect(multiReqParts.refs).toContain("threadId=thread-1");
    expect(multiReqParts.refs).toContain("requestId=req-a");
    expect(multiReqParts.refs).toContain("requestId=req-b");
    expect(
      harness.mock.calls.filter(
        (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
      ),
    ).toHaveLength(respondsBeforeMultiReq);

    // Multi-question single request rejects single answer string and succeeds with answers map.
    harness.mock.setPendingRequests("thread-1", [
      {
        requestId: "req-multi-q",
        questions: [
          {
            id: "q-env",
            question: "Which environment?",
            options: [{ label: "Staging" }, { label: "Production" }],
          },
          {
            id: "q-notify",
            question: "Notify the team?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      },
    ]);
    const multiQ = await harness.callTool("t3_answer_question", {
      thread: "Fix login redirect",
      answer: "Staging",
    });
    expect(multiQ.isError).toBe(true);
    const multiQParts = splitSpokenAndRefs(multiQ.text);
    expect(multiQParts.spoken).toContain("2 questions are waiting");
    expect(multiQParts.spoken).toContain("Which environment?");
    expect(multiQParts.spoken).toContain("Notify the team?");
    expect(multiQParts.refs).toContain("threadId=thread-1");
    expect(multiQParts.refs).toContain("requestId=req-multi-q");
    expect(multiQParts.refs).toContain("questionId=q-env");
    expect(multiQParts.refs).toContain("questionId=q-notify");
    expect(
      harness.mock.calls.filter(
        (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
      ),
    ).toHaveLength(respondsBeforeMultiReq);

    const multiQAnswered = await harness.callTool("t3_answer_question", {
      thread: "Fix login redirect",
      answers: { "q-env": "Staging", "q-notify": "Yes" },
    });
    expect(multiQAnswered.isError).toBe(false);
    expect(splitSpokenAndRefs(multiQAnswered.text).spoken).toBe(
      'Submitted answer on "Fix login redirect".',
    );
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        threadId: "thread-1",
        requestId: "req-multi-q",
        answers: { "q-env": "Staging", "q-notify": "Yes" },
      },
    });
  });

  it("preserves explicit threadId, requestId, and answers fast path with a single backend call", async () => {
    const harness = await startBridgeHarness();
    const callsBefore = harness.mock.calls.length;

    const res = await harness.callTool("t3_answer_question", {
      threadId: "thread-1",
      requestId: "req-1",
      answers: { "q-cookie": "Yes" },
    });
    expect(res.isError).toBe(false);
    const parts = splitSpokenAndRefs(res.text);
    expect(parts.spoken).toBe("Submitted answer.");
    expect(parts.refs).toContain("- threadId=thread-1 requestId=req-1");

    const newCalls = harness.mock.calls.slice(callsBefore);
    expect(newCalls).toHaveLength(1);
    expect(newCalls[0]).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        threadId: "thread-1",
        requestId: "req-1",
        answers: { "q-cookie": "Yes" },
      },
    });
  });

  it("requires whole-word partial matches for option labels, thread titles, and project names", async () => {
    const harness = await startBridgeHarness();

    // Option partial matching ignores letters inside longer words ("no" inside "now").
    harness.mock.setPendingRequests("thread-1", [
      {
        requestId: "req-merge-locked",
        questions: [
          {
            id: "q-merge",
            question: "Merge the release PR now?",
            options: [{ label: "Merge now" }, { label: "Wait for review" }],
            allowCustomAnswer: false,
          },
        ],
      },
    ]);
    const respondsBefore = harness.mock.calls.filter(
      (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
    ).length;
    const lockedNo = await harness.callTool("t3_answer_question", {
      answer: "no",
    });
    expect(lockedNo.isError).toBe(true);
    expect(lockedNo.text).toContain("1. Merge now");
    expect(lockedNo.text).toContain("2. Wait for review");
    expect(
      harness.mock.calls.filter(
        (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
      ),
    ).toHaveLength(respondsBefore);

    // When custom answers are allowed, unmatched "no" submits literal free text.
    harness.mock.setPendingRequests("thread-1", [
      {
        requestId: "req-merge-open",
        questions: [
          {
            id: "q-merge",
            question: "Merge the release PR now?",
            options: [{ label: "Merge now" }, { label: "Wait for review" }],
          },
        ],
      },
    ]);
    const freeNo = await harness.callTool("t3_answer_question", {
      answer: "no",
    });
    expect(freeNo.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        requestId: "req-merge-open",
        answers: { "q-merge": "no" },
      },
    });

    // Thread whole-word matching rejects "API" inside "Capitalize headers" with zero writes.
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-capitalize",
        projectId: "proj-alpha",
        title: "Capitalize headers",
        status: "running",
      }),
    );
    const sendsBefore = harness.mock.calls.filter(
      (c) => c.name === "t3_thread_send",
    ).length;
    const apiThreadMiss = await harness.callTool("t3_send_message", {
      thread: "API",
      message: "Check header casing.",
    });
    expect(apiThreadMiss.isError).toBe(true);
    expect(
      harness.mock.calls.filter((c) => c.name === "t3_thread_send"),
    ).toHaveLength(sendsBefore);

    // Project whole-word matching rejects "pi" inside "Beta API" with zero writes.
    const launchesBefore = harness.mock.calls.filter(
      (c) => c.name === "t3_thread_launch",
    ).length;
    const partialProjectMiss = await harness.callTool("t3_launch_thread", {
      project: "pi",
      message: "Check service endpoints.",
    });
    expect(partialProjectMiss.isError).toBe(true);
    expect(
      harness.mock.calls.filter((c) => c.name === "t3_thread_launch"),
    ).toHaveLength(launchesBefore);
  });

  it("narrows cut-off thread lists with titleContains so an exact older title beyond 100 threads wins", async () => {
    const harness = await startBridgeHarness();
    const baseMs = Date.parse("2026-02-01T00:00:00.000Z");

    // Older exact match at position 121+ (oldest updatedAt).
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-auth-exact",
        projectId: "proj-alpha",
        title: "Auth fix",
        status: "completed",
        settled: false,
        updatedAt: new Date(baseMs - 10_000).toISOString(),
      }),
    );

    // Newer partial-match thread in position 1.
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-auth-followup",
        projectId: "proj-alpha",
        title: "Auth fix follow-up",
        status: "running",
        settled: false,
        updatedAt: new Date(baseMs + 200_000).toISOString(),
      }),
    );

    // 119 newer filler threads (including settled and subagent threads) push "Auth fix" past page 1.
    for (let i = 1; i <= 119; i += 1) {
      harness.mock.addThread(
        makeSampleThread({
          threadId: `thread-filler-${String(i).padStart(3, "0")}`,
          projectId: i % 2 === 0 ? "proj-alpha" : "proj-beta",
          title: `Routine task ${i}`,
          status: "completed",
          settled: i % 3 === 0,
          parentThreadId: i % 5 === 0 ? "thread-1" : null,
          updatedAt: new Date(baseMs + i * 1_000).toISOString(),
        }),
      );
    }

    const sent = await harness.callTool("t3_send_message", {
      thread: "Auth fix",
      message: "Run the login checks.",
    });
    expect(sent.isError).toBe(false);
    expect(splitSpokenAndRefs(sent.text).spoken).toContain('"Auth fix"');
    expect(splitSpokenAndRefs(sent.text).refs).toContain(
      "threadId=thread-auth-exact",
    );
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_send",
      arguments: {
        threadId: "thread-auth-exact",
        message: "Run the login checks.",
      },
    });

    // Read tool shares the same resolver and resolves the older exact title too.
    const read = await harness.callTool("t3_read_thread", {
      thread: "Auth fix",
    });
    expect(read.isError).toBe(false);
    expect(splitSpokenAndRefs(read.text).refs).toContain(
      "threadId=thread-auth-exact",
    );

    // Multi-space title past page 1 still matches when narrowed with a whitespace-free token.
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-multispace-old",
        projectId: "proj-alpha",
        title: "Queue  drain",
        status: "idle",
        updatedAt: new Date(baseMs - 20_000).toISOString(),
      }),
    );
    const readMultispace = await harness.callTool("t3_read_thread", {
      thread: "Queue drain",
    });
    expect(readMultispace.isError).toBe(false);
    expect(splitSpokenAndRefs(readMultispace.text).refs).toContain(
      "threadId=thread-multispace-old",
    );
  });

  it("refuses cut-off lists when narrowed lookup is still cut off, no safe filter exists, or projects are cut off", async () => {
    const harness = await startBridgeHarness();
    const baseMs = Date.parse("2026-02-01T00:00:00.000Z");

    /*
    105 threads containing "Auth" keep the narrowed titleContains lookup cut off (> 100),
    even with a partial match on page 1.
    */
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-auth-old",
        projectId: "proj-alpha",
        title: "Auth fix",
        status: "idle",
        updatedAt: new Date(baseMs - 10_000).toISOString(),
      }),
    );
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-auth-page1-partial",
        projectId: "proj-alpha",
        title: "Auth fix follow-up",
        status: "running",
        updatedAt: new Date(baseMs + 200_000).toISOString(),
      }),
    );
    for (let i = 1; i <= 105; i += 1) {
      harness.mock.addThread(
        makeSampleThread({
          threadId: `thread-auth-many-${String(i).padStart(3, "0")}`,
          projectId: "proj-alpha",
          title: `Auth task ${i}`,
          status: "completed",
          updatedAt: new Date(baseMs + i * 1_000).toISOString(),
        }),
      );
    }

    const sendsBefore = harness.mock.calls.filter(
      (c) => c.name === "t3_thread_send",
    ).length;
    const stillCutOff = await harness.callTool("t3_send_message", {
      thread: "Auth fix",
      message: "Should not send.",
    });
    expect(stillCutOff.isError).toBe(true);
    expect(stillCutOff.text).toMatch(/more exact|project/i);
    expect(
      harness.mock.calls.filter((c) => c.name === "t3_thread_send"),
    ).toHaveLength(sendsBefore);

    // Query with no safe titleContains token (> 256 chars) refuses with zero writes.
    const oversizedToken = "a".repeat(270);
    const unsafeFilter = await harness.callTool("t3_send_message", {
      thread: oversizedToken,
      message: "Should not send.",
    });
    expect(unsafeFilter.isError).toBe(true);
    expect(
      harness.mock.calls.filter((c) => c.name === "t3_thread_send"),
    ).toHaveLength(sendsBefore);

    // Cut-off project list (> 100 projects -> nextCursor !== null) refuses name matching with zero writes.
    for (let i = 1; i <= 100; i += 1) {
      harness.mock.addProject({
        id: `proj-extra-${String(i).padStart(3, "0")}`,
        title: `Extra Service ${i}`,
        workspaceRoot: `/workspace/extra-${i}`,
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-01-12T10:00:00.000Z",
        updatedAt: "2026-01-15T12:00:00.000Z",
        deletedAt: null,
      });
    }
    const launchesBefore = harness.mock.calls.filter(
      (c) => c.name === "t3_thread_launch",
    ).length;
    const cutOffProject = await harness.callTool("t3_launch_thread", {
      project: "Extra Service 99",
      message: "Should not launch.",
    });
    expect(cutOffProject.isError).toBe(true);
    expect(
      harness.mock.calls.filter((c) => c.name === "t3_thread_launch"),
    ).toHaveLength(launchesBefore);

    // Exact project ID on page 1 still resolves when projects are cut off.
    const byFirstPageProjectId = await harness.callTool("t3_launch_thread", {
      project: "proj-alpha",
      message: "Launch by first-page project ID.",
    });
    expect(byFirstPageProjectId.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_launch",
      arguments: { projectId: "proj-alpha" },
    });
  });

  it("handles project/title splits, literal slash titles, and first-page thread IDs on a cut-off thread list", async () => {
    const harness = await startBridgeHarness();
    const baseMs = Date.parse("2026-02-01T00:00:00.000Z");

    // Older target threads past position 100.
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-beta-auth",
        projectId: "proj-beta",
        title: "Auth fix",
        status: "idle",
        updatedAt: new Date(baseMs - 30_000).toISOString(),
      }),
    );
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-alpha-auth",
        projectId: "proj-alpha",
        title: "Auth fix",
        status: "idle",
        updatedAt: new Date(baseMs - 20_000).toISOString(),
      }),
    );
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-literal-slash-old",
        projectId: "proj-alpha",
        title: "API / migration",
        status: "completed",
        settled: true,
        settledAt: "2026-01-14T19:00:00.000Z",
        updatedAt: new Date(baseMs - 10_000).toISOString(),
      }),
    );

    // First-page thread with known ID.
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-first-page",
        projectId: "proj-alpha",
        title: "Top priority build",
        status: "running",
        updatedAt: new Date(baseMs + 200_000).toISOString(),
      }),
    );

    // 110 filler threads push the older targets beyond page 1.
    for (let i = 1; i <= 110; i += 1) {
      harness.mock.addThread(
        makeSampleThread({
          threadId: `thread-pad-${String(i).padStart(3, "0")}`,
          projectId: "proj-gamma",
          title: `Background check ${i}`,
          status: "completed",
          updatedAt: new Date(baseMs + i * 1_000).toISOString(),
        }),
      );
    }

    // "<project> / <title>" and quoted "<project> / \"<title>\"" resolve the older thread in Beta API.
    const pairSend = await harness.callTool("t3_send_message", {
      thread: "Beta API / Auth fix",
      message: "Verify token refresh.",
    });
    expect(pairSend.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_send",
      arguments: {
        threadId: "thread-beta-auth",
        message: "Verify token refresh.",
      },
    });

    const quotedPairRead = await harness.callTool("t3_read_thread", {
      thread: 'Beta API / "Auth fix"',
    });
    expect(quotedPairRead.isError).toBe(false);
    expect(splitSpokenAndRefs(quotedPairRead.text).refs).toContain(
      "threadId=thread-beta-auth",
    );

    // Literal title containing " / " beats project split even when past page 1.
    const literalSend = await harness.callTool("t3_organize_thread", {
      thread: "API / migration",
      action: "unsettle",
    });
    expect(literalSend.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_organize",
      arguments: {
        threadId: "thread-literal-slash-old",
        action: "unsettle",
      },
    });

    // First-page threadId passed in thread input resolves directly.
    const byFirstPageId = await harness.callTool("t3_send_message", {
      thread: "thread-first-page",
      message: "Continue build.",
    });
    expect(byFirstPageId.isError).toBe(false);
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_thread_send",
      arguments: {
        threadId: "thread-first-page",
        message: "Continue build.",
      },
    });

    // Missing threadId passed in thread input refuses cleanly with zero writes.
    const sendsBeforeMissingId = harness.mock.calls.filter(
      (c) => c.name === "t3_thread_send",
    ).length;
    const missingId = await harness.callTool("t3_send_message", {
      thread: "thread-not-on-first-page",
      message: "Should not send.",
    });
    expect(missingId.isError).toBe(true);
    expect(missingId.text).toMatch(/no thread matched/i);
    expect(
      harness.mock.calls.filter((c) => c.name === "t3_thread_send"),
    ).toHaveLength(sendsBeforeMissingId);
  });

  it("auto-targets a single pending question on a snoozed unsettled thread and formats blockedOnThreadWait accurately", async () => {
    const harness = await startBridgeHarness();
    harness.mock.setPendingRequests("thread-1", []);

    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-snoozed-q",
        projectId: "proj-alpha",
        title: "Verify billing webhook",
        status: "completed",
        settled: false,
        snoozed: true,
        snoozedUntil: "2026-01-16T09:00:00.000Z",
        updatedAt: "2026-01-15T11:36:00.000Z",
      }),
    );
    harness.mock.setPendingRequests("thread-snoozed-q", [
      {
        requestId: "req-snoozed-1",
        questions: [
          {
            id: "q-snoozed",
            question: "Retry failed webhook events?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      },
    ]);

    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-blocked-wait",
        projectId: "proj-beta",
        title: "Coordinate release checks",
        status: "running",
        settled: false,
        blockedOnThreadWait: true,
        updatedAt: "2026-01-15T11:37:00.000Z",
      }),
    );
    harness.mock.setPendingRequests("thread-blocked-wait", []);

    const listed = await harness.callTool("t3_list_threads", {
      titleContains: "Coordinate release checks",
    });
    expect(listed.isError).toBe(false);
    expect(listed.text).toContain("waiting on another thread");

    const answered = await harness.callTool("t3_answer_question", {
      answer: "yes",
    });
    expect(answered.isError).toBe(false);
    expect(splitSpokenAndRefs(answered.text).spoken).toBe(
      'Answered "Retry failed webhook events?" with "Yes" on "Verify billing webhook".',
    );
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        threadId: "thread-snoozed-q",
        requestId: "req-snoozed-1",
        answers: { "q-snoozed": "Yes" },
      },
    });
  });

  it("auto-targets a single pending question on a running top-level thread across multiple pages of unsettled threads", async () => {
    const harness = await startBridgeHarness();
    const baseMs = Date.parse("2026-02-01T00:00:00.000Z");

    // Clear default thread-1's question so the only question lives on page 2.
    harness.mock.setPendingRequests("thread-1", []);

    // Add 120 unsettled threads across running, waiting, completed, failed, and child threads.
    for (let i = 1; i <= 120; i += 1) {
      const threadId = `thread-crowd-${String(i).padStart(3, "0")}`;
      const statuses = ["running", "waiting", "completed", "failed"] as const;
      const status = statuses[i % statuses.length] ?? "running";
      const isChild = i % 5 === 0;
      harness.mock.addThread(
        makeSampleThread({
          threadId,
          projectId: "proj-alpha",
          title: `Parallel task ${i}`,
          status,
          settled: false,
          parentThreadId: isChild ? "thread-3" : null,
          relationshipToParent: isChild ? "subagent" : null,
          updatedAt: new Date(baseMs + (200 - i) * 1_000).toISOString(),
        }),
      );
      harness.mock.setPendingRequests(threadId, []);
    }

    // Place the single pending question on a running top-level thread on page 2.
    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-page2-question",
        projectId: "proj-beta",
        title: "Rotate cache keys",
        status: "running",
        settled: false,
        parentThreadId: null,
        relationshipToParent: null,
        updatedAt: new Date(baseMs - 60_000).toISOString(),
      }),
    );
    harness.mock.setPendingRequests("thread-page2-question", [
      {
        requestId: "req-cache-1",
        questions: [
          {
            id: "q-cache",
            question: "Clear stale sessions now?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      },
    ]);

    const answered = await harness.callTool("t3_answer_question", {
      answer: "yes",
    });
    expect(answered.isError).toBe(false);
    const parts = splitSpokenAndRefs(answered.text);
    expect(parts.spoken).toBe(
      'Answered "Clear stale sessions now?" with "Yes" on "Rotate cache keys".',
    );
    expect(parts.refs).toContain("- threadId=thread-page2-question requestId=req-cache-1");
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        threadId: "thread-page2-question",
        requestId: "req-cache-1",
        answers: { "q-cache": "Yes" },
      },
    });
  });

  it("auto-targets a single pending question on a running delegated child thread", async () => {
    const harness = await startBridgeHarness();
    harness.mock.setPendingRequests("thread-1", []);

    harness.mock.addThread(
      makeSampleThread({
        threadId: "thread-child-q",
        projectId: "proj-alpha",
        title: "Audit invoice parser",
        status: "running",
        settled: false,
        parentThreadId: "thread-3",
        relationshipToParent: "subagent",
        updatedAt: "2026-01-15T11:35:00.000Z",
      }),
    );
    harness.mock.setPendingRequests("thread-child-q", [
      {
        requestId: "req-child-1",
        questions: [
          {
            id: "q-child",
            question: "Skip archived invoices?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      },
    ]);

    const answered = await harness.callTool("t3_answer_question", {
      answer: "yes",
    });
    expect(answered.isError).toBe(false);
    const parts = splitSpokenAndRefs(answered.text);
    expect(parts.spoken).toBe(
      'Answered "Skip archived invoices?" with "Yes" on "Audit invoice parser".',
    );
    expect(parts.refs).toContain("- threadId=thread-child-q requestId=req-child-1");
    expect(harness.mock.calls.at(-1)).toMatchObject({
      name: "t3_pending_request",
      arguments: {
        action: "respond",
        threadId: "thread-child-q",
        requestId: "req-child-1",
        answers: { "q-child": "Yes" },
      },
    });
  });

  it("lists pending questions from running and completed threads in t3_brief while keeping background-waiting threads out of questions", async () => {
    const harness = await startBridgeHarness();

    /*
    thread-1 is running with a live question; thread-2 is waiting on background work only;
    add a message-backed question on completed thread-5.
    */
    harness.mock.setPendingRequests("thread-5", [
      {
        requestId: "req-health-1",
        questions: [
          {
            id: "q-health",
            question: "Expose readiness on port 8080?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      },
    ]);

    const brief = await harness.callTool("t3_brief");
    expect(brief.isError).toBe(false);
    const parts = splitSpokenAndRefs(brief.text);
    expect(parts.spoken).toContain("2 threads need attention");
    expect(parts.spoken).toContain("Fix login redirect");
    expect(parts.spoken).toContain("Keep cookie fallback?");
    expect(parts.spoken).toContain("Add health check");
    expect(parts.spoken).toContain("Expose readiness on port 8080?");
    // Schema migration is waiting on background work only, so it must not appear in Needs attention.
    const needsSection = parts.spoken.split("Running:")[0] ?? "";
    expect(needsSection).not.toContain("Schema migration");
    expect(parts.spoken).toContain("Schema migration");
    expect(parts.refs).toContain(
      "- question: threadId=thread-1 requestId=req-1 questionId=q-cookie options=[1:Yes, 2:No]",
    );
    expect(parts.refs).toContain(
      "- question: threadId=thread-5 requestId=req-health-1 questionId=q-health options=[1:Yes, 2:No]",
    );
  });

  it("refuses auto-target without submitting when pending questions exist on threads in different statuses", async () => {
    const harness = await startBridgeHarness();

    // thread-1 is running with req-1; thread-5 is completed with a message-backed question.
    harness.mock.setPendingRequests("thread-5", [
      {
        requestId: "req-completed-1",
        questions: [
          {
            id: "q-completed",
            question: "Keep debug metrics?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      },
    ]);

    const res = await harness.callTool("t3_answer_question", {
      answer: "yes",
    });
    expect(res.isError).toBe(true);
    const parts = splitSpokenAndRefs(res.text);
    expect(parts.spoken).toContain("Fix login redirect");
    expect(parts.spoken).toContain("Add health check");
    expect(parts.refs).toContain("threadId=thread-1");
    expect(parts.refs).toContain("threadId=thread-5");
    expect(
      harness.mock.calls.filter(
        (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
      ),
    ).toHaveLength(0);
  });

  it("refuses auto-target and flags an incomplete brief when more open threads exist than the scan bound", async () => {
    const harness = await startBridgeHarness();
    const baseMs = Date.parse("2026-02-01T00:00:00.000Z");

    harness.mock.setPendingRequests("thread-1", []);
    for (let i = 1; i <= 305; i += 1) {
      const threadId = `thread-overflow-${String(i).padStart(3, "0")}`;
      harness.mock.addThread(
        makeSampleThread({
          threadId,
          projectId: "proj-alpha",
          title: `Overflow task ${i}`,
          status: i % 2 === 0 ? "completed" : "running",
          settled: false,
          updatedAt: new Date(baseMs + (400 - i) * 1_000).toISOString(),
        }),
      );
      harness.mock.setPendingRequests(threadId, []);
    }

    // One question in the scanned pages, one hidden past the 300-thread bound.
    harness.mock.setPendingRequests("thread-overflow-002", [
      {
        requestId: "req-overflow-002",
        questions: [
          {
            id: "q-overflow-002",
            question: "Rebuild search index?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      },
    ]);
    harness.mock.setPendingRequests("thread-1", [
      {
        requestId: "req-overflow-tail",
        questions: [
          {
            id: "q-overflow-tail",
            question: "Drop staging table?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      },
    ]);

    const answerRes = await harness.callTool("t3_answer_question", {
      answer: "yes",
    });
    expect(answerRes.isError).toBe(true);
    const answerParts = splitSpokenAndRefs(answerRes.text);
    expect(answerParts.spoken).toMatch(/too many/i);
    expect(answerParts.spoken).toMatch(/specify.*thread/i);
    expect(answerParts.refs).toContain("threadId=thread-overflow-002");
    expect(
      harness.mock.calls.filter(
        (c) => c.name === "t3_pending_request" && c.arguments.action === "respond",
      ),
    ).toHaveLength(0);

    // Clear the scanned question so 0 questions appear in the scanned window; brief must still flag incomplete view.
    harness.mock.setPendingRequests("thread-overflow-002", []);
    const brief = await harness.callTool("t3_brief");
    expect(brief.isError).toBe(false);
    expect(brief.text).toMatch(/more pending questions may exist/i);
    expect(brief.text).not.toContain("No active threads need attention.");
  });
});
