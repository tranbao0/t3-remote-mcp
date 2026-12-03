import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type {
  T3BackendClient,
  T3PendingRequestReadResult,
  T3ThreadStatus,
  T3ThreadSummary,
  T3WorkspaceStrategy,
} from "../contracts.js";
import {
  formatAnswerQuestion,
  formatBrief,
  formatErrorForVoice,
  formatInterruptThread,
  formatLaunchThread,
  formatMergePullRequest,
  formatMergePullRequestBlocked,
  formatMergePullRequestError,
  formatOrganizeThread,
  formatPrAction,
  formatProjects,
  formatPullRequestDetail,
  formatPullRequests,
  formatSendMessage,
  formatThreadDetail,
  formatThreads,
} from "./format.js";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const threadStatusSchema = z.enum([
  "idle",
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

const prStateSchema = z.enum(["open", "closed", "merged"]);

const organizeActionSchema = z.enum([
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
]);

const RUNNING_STATUSES = new Set<T3ThreadStatus>([
  "running",
  "starting",
  "preparing",
  "queued",
]);

function textResult(text: string): CallToolResult {
  return {
    content: [{ type: "text", text }],
  };
}

function errorResult(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

async function runTool(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    return errorResult(formatErrorForVoice(error));
  }
}

function deriveThreadTitle(message?: string): string {
  if (!message) {
    return "New thread";
  }
  const firstLine = message
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return "New thread";
  }
  if (firstLine.length <= 60) {
    return firstLine;
  }
  return firstLine.slice(0, 60).trimEnd();
}

async function fetchPendingRequestsForThread(
  backend: T3BackendClient,
  threadId: string,
  maxRequests = 3,
): Promise<T3PendingRequestReadResult[]> {
  const list = await backend.listPendingRequests({ threadId });
  const results: T3PendingRequestReadResult[] = [];
  for (const requestId of list.requestIds.slice(0, maxRequests)) {
    const detail = await backend.readPendingRequest({ threadId, requestId });
    results.push(detail);
  }
  return results;
}

export function registerT3Tools(
  server: McpServer,
  backend: T3BackendClient,
): void {
  server.registerTool(
    "t3_brief",
    {
      title: "T3 Brief",
      description:
        "Summarize active T3 Code threads grouped into needs attention, running, failed, and recently finished.",
      inputSchema: {
        includeIds: z.boolean().optional(),
        maxPerSection: z.number().int().min(1).max(20).optional(),
      },
      annotations: {
        title: "T3 Brief",
        ...READ_ONLY_ANNOTATIONS,
      },
    },
    async ({ includeIds, maxPerSection }) =>
      runTool(async () => {
        const [projectsResult, threadsResult] = await Promise.all([
          backend.listProjects(),
          backend.listThreads({ allProjects: true, limit: 100 }),
        ]);

        const projectNames = new Map<string, string>(
          projectsResult.projects.map((p) => [p.id, p.title]),
        );

        const needsAttention: T3ThreadSummary[] = [];
        const running: T3ThreadSummary[] = [];
        const failed: T3ThreadSummary[] = [];
        const recentlyFinished: T3ThreadSummary[] = [];

        for (const thread of threadsResult.threads) {
          if (thread.settled) {
            continue;
          }
          if (thread.status === "waiting" || thread.blockedOnThreadWait) {
            needsAttention.push(thread);
          } else if (RUNNING_STATUSES.has(thread.status)) {
            running.push(thread);
          } else if (thread.status === "failed") {
            failed.push(thread);
          } else if (thread.status === "completed") {
            recentlyFinished.push(thread);
          }
        }

        const pendingByThread = new Map<string, T3PendingRequestReadResult[]>();
        const waitingThreads = needsAttention
          .filter((thread) => thread.status === "waiting")
          .slice(0, 3);

        await Promise.all(
          waitingThreads.map(async (thread) => {
            try {
              const pending = await fetchPendingRequestsForThread(
                backend,
                thread.threadId,
                2,
              );
              if (pending.length > 0) {
                pendingByThread.set(thread.threadId, pending);
              }
            } catch {
              // Keep brief resilient if one pending-question lookup fails.
            }
          }),
        );

        return textResult(
          formatBrief({
            projectNames,
            needsAttention,
            running,
            failed,
            recentlyFinished,
            pendingByThread,
            includeIds,
            maxPerSection: maxPerSection ?? 5,
          }),
        );
      }),
  );

  server.registerTool(
    "t3_list_projects",
    {
      title: "List T3 Projects",
      description: "List T3 Code projects.",
      inputSchema: {
        includeIds: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: {
        title: "List T3 Projects",
        ...READ_ONLY_ANNOTATIONS,
      },
    },
    async ({ includeIds, limit }) =>
      runTool(async () => {
        const result = await backend.listProjects(
          limit !== undefined ? { limit } : undefined,
        );
        return textResult(formatProjects(result, { includeIds }));
      }),
  );

  server.registerTool(
    "t3_list_threads",
    {
      title: "List T3 Threads",
      description: "List T3 Code threads across all projects or within one project.",
      inputSchema: {
        projectId: z.string().min(1).optional(),
        statuses: z.array(threadStatusSchema).optional(),
        settled: z.boolean().optional(),
        snoozed: z.boolean().optional(),
        titleContains: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        includeIds: z.boolean().optional(),
      },
      annotations: {
        title: "List T3 Threads",
        ...READ_ONLY_ANNOTATIONS,
      },
    },
    async ({
      projectId,
      statuses,
      settled,
      snoozed,
      titleContains,
      limit,
      includeIds,
    }) =>
      runTool(async () => {
        const result = await backend.listThreads({
          projectId,
          allProjects: projectId ? undefined : true,
          statuses,
          settled,
          snoozed,
          titleContains,
          limit: limit ?? 15,
        });
        return textResult(formatThreads(result, { includeIds }));
      }),
  );

  server.registerTool(
    "t3_read_thread",
    {
      title: "Read T3 Thread",
      description:
        "Read recent messages and any pending questions on a T3 Code thread.",
      inputSchema: {
        threadId: z.string().min(1),
        verbose: z.boolean().optional(),
        limit: z.number().int().min(1).max(50).optional(),
        includeIds: z.boolean().optional(),
      },
      annotations: {
        title: "Read T3 Thread",
        ...READ_ONLY_ANNOTATIONS,
      },
    },
    async ({ threadId, verbose, limit, includeIds }) =>
      runTool(async () => {
        const isVerbose = verbose === true;
        const resolvedLimit = limit ?? (isVerbose ? 10 : 3);
        const detail = await backend.readThread({
          threadId,
          limit: resolvedLimit,
          maxCharsPerItem: isVerbose ? 2000 : 600,
        });

        let pendingRequests: T3PendingRequestReadResult[] = [];
        if (detail.thread.pendingRequestCount > 0) {
          pendingRequests = await fetchPendingRequestsForThread(
            backend,
            threadId,
            5,
          );
        }

        return textResult(
          formatThreadDetail(detail, pendingRequests, {
            verbose: isVerbose,
            includeIds,
          }),
        );
      }),
  );

  server.registerTool(
    "t3_pull_requests",
    {
      title: "Inspect Pull Requests",
      description:
        "List pull requests linked to a thread, or read pull request details and failing CI logs.",
      inputSchema: {
        threadId: z.string().min(1).optional(),
        states: z.array(prStateSchema).optional(),
        number: z.number().int().min(1).optional(),
        repository: z.string().min(1).optional(),
        includeCiLogs: z.boolean().optional(),
        check: z.string().min(1).optional(),
      },
      annotations: {
        title: "Inspect Pull Requests",
        ...READ_ONLY_ANNOTATIONS,
      },
    },
    async ({ threadId, states, number, repository, includeCiLogs, check }) =>
      runTool(async () => {
        if (number !== undefined) {
          const detail = await backend.readPullRequest({
            number,
            repository,
            include: ["checks"],
          });
          const ciLogs =
            includeCiLogs || check
              ? await backend.readCiLogs({
                  number,
                  repository: repository ?? detail.repository,
                  check,
                  tailLines: 40,
                })
              : undefined;
          return textResult(formatPullRequestDetail(detail, ciLogs));
        }

        if (threadId) {
          const list = await backend.listThreadPullRequests({
            threadId,
            states,
          });
          return textResult(formatPullRequests(list));
        }

        return errorResult(
          "Provide either a threadId to list linked pull requests or a pull request number to read details.",
        );
      }),
  );

  server.registerTool(
    "t3_send_message",
    {
      title: "Send Thread Message",
      description:
        "Send a message to an existing T3 Code thread in auto, queue, or steer mode.",
      inputSchema: {
        threadId: z.string().min(1),
        message: z.string().min(1),
        mode: z.enum(["auto", "queue", "steer"]).optional(),
        freshContext: z.boolean().optional(),
        clientRequestId: z.string().min(1).optional(),
      },
      annotations: {
        title: "Send Thread Message",
        ...WRITE_ANNOTATIONS,
      },
    },
    async ({ threadId, message, mode, freshContext, clientRequestId }) =>
      runTool(async () => {
        const result = await backend.sendMessage({
          threadId,
          message,
          mode: mode ?? "auto",
          freshContext,
          clientRequestId,
        });
        return textResult(formatSendMessage(result));
      }),
  );

  server.registerTool(
    "t3_answer_question",
    {
      title: "Answer Thread Question",
      description: "Submit answers to a pending question on a T3 Code thread.",
      inputSchema: {
        threadId: z.string().min(1),
        requestId: z.string().min(1),
        answers: z.record(z.unknown()),
      },
      annotations: {
        title: "Answer Thread Question",
        ...WRITE_ANNOTATIONS,
      },
    },
    async ({ threadId, requestId, answers }) =>
      runTool(async () => {
        const result = await backend.respondPendingRequest({
          threadId,
          requestId,
          answers,
        });
        return textResult(formatAnswerQuestion(requestId, result));
      }),
  );

  server.registerTool(
    "t3_launch_thread",
    {
      title: "Launch T3 Thread",
      description: "Launch a new T3 Code thread in a project or scratch folder.",
      inputSchema: {
        projectId: z.string().min(1).optional(),
        scratch: z.boolean().optional(),
        title: z.string().min(1).optional(),
        message: z.string().min(1).optional(),
        branch: z.string().min(1).optional(),
        baseRef: z.string().min(1).optional(),
        useWorktree: z.boolean().optional(),
        startFromOrigin: z.boolean().optional(),
        model: z.string().min(1).optional(),
        provider: z.string().min(1).optional(),
        runtimeMode: z
          .enum(["approval-required", "auto-accept-edits", "auto", "full-access"])
          .optional(),
        clientRequestId: z.string().min(1).optional(),
      },
      annotations: {
        title: "Launch T3 Thread",
        ...WRITE_ANNOTATIONS,
      },
    },
    async ({
      projectId,
      scratch,
      title,
      message,
      branch,
      baseRef,
      useWorktree,
      startFromOrigin,
      model,
      provider,
      runtimeMode,
      clientRequestId,
    }) =>
      runTool(async () => {
        if (!projectId && !scratch) {
          return errorResult(
            "Provide either a projectId or set scratch to true.",
          );
        }
        if (projectId && scratch) {
          return errorResult(
            "Choose either projectId or scratch, not both.",
          );
        }
        if (provider && !model) {
          return errorResult("Specify a model when setting provider.");
        }

        const wantsWorktree =
          useWorktree === true ||
          branch !== undefined ||
          baseRef !== undefined ||
          startFromOrigin !== undefined;
        if (scratch && wantsWorktree) {
          return errorResult(
            "Worktree options cannot be used with a scratch thread.",
          );
        }

        let workspaceStrategy: T3WorkspaceStrategy | undefined;
        if (wantsWorktree) {
          workspaceStrategy = {
            type: "worktree",
            ...(branch ? { branch } : {}),
            ...(baseRef ? { baseRef } : {}),
            ...(startFromOrigin !== undefined ? { startFromOrigin } : {}),
          };
        } else if (useWorktree === false) {
          workspaceStrategy = { type: "root" };
        }

        const resolvedTitle = title?.trim() || deriveThreadTitle(message);
        const generateTitle = title === undefined ? true : undefined;

        const result = await backend.launchThread({
          projectId,
          scratch,
          title: resolvedTitle,
          generateTitle,
          message,
          workspaceStrategy,
          modelSelection: model
            ? {
                model,
                ...(provider ? { provider } : {}),
              }
            : undefined,
          runtimeMode,
          clientRequestId,
        });
        return textResult(formatLaunchThread(resolvedTitle, result));
      }),
  );

  server.registerTool(
    "t3_interrupt_thread",
    {
      title: "Interrupt or Restart T3 Thread",
      description:
        "Interrupt an active run on a T3 Code thread, or pass a message to interrupt and restart the thread.",
      inputSchema: {
        threadId: z.string().min(1),
        message: z.string().min(1).optional(),
        runId: z.string().min(1).optional(),
        reason: z.string().max(2000).optional(),
        stop: z.boolean().optional(),
        clientRequestId: z.string().min(1).optional(),
      },
      annotations: {
        title: "Interrupt or Restart T3 Thread",
        ...DESTRUCTIVE_ANNOTATIONS,
      },
    },
    async ({ threadId, message, runId, reason, stop, clientRequestId }) =>
      runTool(async () => {
        if (message !== undefined) {
          if (message.trim().length === 0) {
            return errorResult("Restart message must not be empty.");
          }
          if (stop) {
            return errorResult(
              "Provide either a message to restart or stop to halt the thread, not both.",
            );
          }
          const result = await backend.sendMessage({
            threadId,
            message,
            mode: "restart",
            clientRequestId,
          });
          return textResult(formatSendMessage(result));
        }
        const result = await backend.interruptThread({
          threadId,
          runId,
          reason,
          stop,
          clientRequestId,
        });
        return textResult(formatInterruptThread(result));
      }),
  );

  server.registerTool(
    "t3_organize_thread",
    {
      title: "Organize T3 Thread",
      description:
        "Pin, unpin, snooze, unsnooze, settle, unsettle, archive, unarchive, mark unread, or flag needs reply on a thread.",
      inputSchema: {
        threadId: z.string().min(1),
        action: organizeActionSchema,
        snoozedUntil: z.string().min(1).optional(),
        note: z.string().optional(),
      },
      annotations: {
        title: "Organize T3 Thread",
        ...WRITE_ANNOTATIONS,
      },
    },
    async ({ threadId, action, snoozedUntil, note }) =>
      runTool(async () => {
        if (action === "snooze" && !snoozedUntil?.trim()) {
          return errorResult(
            "Snoozing a thread requires a snoozedUntil timestamp.",
          );
        }

        await backend.organizeThread({
          threadId,
          action,
          snoozedUntil,
          note,
        });
        return textResult(formatOrganizeThread(action));
      }),
  );

  server.registerTool(
    "t3_pr_action",
    {
      title: "Pull Request Action",
      description:
        "Rerun CI checks, watch or unwatch a pull request, or post a pull request comment.",
      inputSchema: {
        action: z.enum(["rerun_ci", "watch", "unwatch", "comment"]),
        number: z.number().int().min(1).optional(),
        repository: z.string().min(1).optional(),
        check: z.string().min(1).optional(),
        url: z.string().min(1).optional(),
        threadId: z.string().min(1).optional(),
        body: z.string().min(1).optional(),
      },
      annotations: {
        title: "Pull Request Action",
        ...WRITE_ANNOTATIONS,
      },
    },
    async ({ action, number, repository, check, url, threadId, body }) =>
      runTool(async () => {
        if (action === "rerun_ci") {
          const result = await backend.rerunCi({ number, repository, check });
          return textResult(formatPrAction(action, result));
        }

        if (action === "watch") {
          const result = await backend.watchPullRequest({
            threadId,
            url,
            repository,
            number,
          });
          return textResult(formatPrAction(action, result));
        }

        if (action === "unwatch") {
          const result = await backend.unwatchPullRequest({
            threadId,
            url,
            repository,
            number,
          });
          return textResult(formatPrAction(action, result));
        }

        if (!body?.trim()) {
          return errorResult("Posting a pull request comment requires body text.");
        }
        const result = await backend.commentPullRequest({
          number,
          repository,
          body,
        });
        return textResult(formatPrAction(action, result));
      }),
  );

  server.registerTool(
    "t3_merge_pull_request",
    {
      title: "Merge Pull Request",
      description:
        "Merge an open pull request using squash, merge, or rebase.",
      inputSchema: {
        number: z.number().int().min(1),
        repository: z.string().trim().min(1).optional(),
        method: z.enum(["squash", "merge", "rebase"]).optional(),
      },
      annotations: {
        title: "Merge Pull Request",
        ...DESTRUCTIVE_ANNOTATIONS,
      },
    },
    async ({ number, repository, method }) =>
      runTool(async () => {
        const detail = await backend.readPullRequest({
          number,
          repository,
        });

        if (detail.state !== "open") {
          return errorResult(formatMergePullRequestBlocked(detail, "not_open"));
        }
        if (detail.isDraft) {
          return errorResult(formatMergePullRequestBlocked(detail, "draft"));
        }
        if (!detail.headSha) {
          return errorResult(
            formatMergePullRequestBlocked(detail, "missing_head_sha"),
          );
        }

        const mergeMethod = method ?? "squash";
        let merged;
        try {
          merged = await backend.mergePullRequest({
            number: detail.number,
            repository: repository ?? detail.repository,
            expectedHeadSha: detail.headSha,
            method: mergeMethod,
          });
        } catch (error) {
          return errorResult(formatMergePullRequestError(detail, error));
        }

        const spoken = formatMergePullRequest(detail, merged, mergeMethod);
        if (merged.state === "closed") {
          return errorResult(spoken);
        }
        return textResult(spoken);
      }),
  );
}
