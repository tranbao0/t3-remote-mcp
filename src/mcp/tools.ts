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
import {
  findPendingQuestions,
  resolveLinkedPullRequest,
  resolvePendingQuestionTarget,
  resolveProject,
  resolveQuestionAnswer,
  resolveThread,
  type ResolvedThread,
} from "./resolve.js";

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
        "Summarize active T3 Code threads grouped into needs attention, running, failed, and recently finished. Includes a trailing [Refs - do not read aloud] block with thread, project, request, and question IDs for follow-up calls. Keep spoken replies short in plain English and never read IDs or [Refs - do not read aloud] lines aloud.",
      inputSchema: {
        includeIds: z
          .boolean()
          .optional()
          .describe(
            "Include IDs inline in spoken text; default false because IDs are already in the trailing ref block.",
          ),
        maxPerSection: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe("Maximum threads shown per status section (default 5)."),
      },
      annotations: {
        title: "T3 Brief",
        ...READ_ONLY_ANNOTATIONS,
      },
    },
    async ({ includeIds, maxPerSection }) =>
      runTool(async () => {
        const [projectsResult, scan] = await Promise.all([
          backend.listProjects(),
          findPendingQuestions(backend),
        ]);

        const projectNames = new Map<string, string>(
          projectsResult.projects.map((p) => [p.id, p.title]),
        );

        const questionThreadIds = new Set(
          scan.withQuestions.map((entry) => entry.thread.threadId),
        );
        const needsAttention: T3ThreadSummary[] = scan.withQuestions.map(
          (entry) => entry.thread,
        );
        const running: T3ThreadSummary[] = [];
        const failed: T3ThreadSummary[] = [];
        const recentlyFinished: T3ThreadSummary[] = [];

        for (const thread of scan.threads) {
          if (thread.settled || questionThreadIds.has(thread.threadId)) {
            continue;
          }
          if (RUNNING_STATUSES.has(thread.status) || thread.status === "waiting") {
            running.push(thread);
          } else if (thread.status === "failed") {
            failed.push(thread);
          } else if (thread.status === "completed") {
            recentlyFinished.push(thread);
          }
        }

        const sectionLimit = maxPerSection ?? 5;
        const pendingByThread = new Map<string, T3PendingRequestReadResult[]>();
        const displayedQuestionEntries = scan.withQuestions.slice(0, sectionLimit);

        await Promise.all(
          displayedQuestionEntries.map(async ({ thread, requestIds }) => {
            try {
              const details: T3PendingRequestReadResult[] = [];
              for (const requestId of requestIds.slice(0, 2)) {
                const detail = await backend.readPendingRequest({
                  threadId: thread.threadId,
                  requestId,
                });
                details.push(detail);
              }
              if (details.length > 0) {
                pendingByThread.set(thread.threadId, details);
              }
            } catch {
              // Keep brief resilient if one pending-question read fails.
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
            incomplete: scan.incomplete,
            checkedThreadCount: scan.threads.length,
            includeIds,
            maxPerSection: sectionLimit,
          }),
        );
      }),
  );

  server.registerTool(
    "t3_list_projects",
    {
      title: "List T3 Projects",
      description:
        "List T3 Code projects. Includes a trailing [Refs - do not read aloud] block with project IDs for follow-up calls. Keep spoken replies short in plain English and never read IDs or [Refs - do not read aloud] lines aloud.",
      inputSchema: {
        includeIds: z
          .boolean()
          .optional()
          .describe(
            "Include project IDs inline in spoken text; default false because IDs are already in the trailing ref block.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of projects to return."),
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
      description:
        "List T3 Code threads across all projects or within one project by spoken project name or projectId. Includes a trailing [Refs - do not read aloud] block with thread and project IDs for follow-up calls. Keep spoken replies short in plain English and never read IDs or [Refs - do not read aloud] lines aloud.",
      inputSchema: {
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Project name or ID to filter threads in one call."),
        projectId: z
          .string()
          .min(1)
          .optional()
          .describe("Project ID from a previous ref block to filter threads."),
        statuses: z
          .array(threadStatusSchema)
          .optional()
          .describe("Filter threads by status."),
        settled: z
          .boolean()
          .optional()
          .describe("Filter by settled state."),
        snoozed: z
          .boolean()
          .optional()
          .describe("Filter by snoozed state."),
        titleContains: z
          .string()
          .min(1)
          .optional()
          .describe("Filter threads whose title contains this text."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of threads to return (default 15)."),
        includeIds: z
          .boolean()
          .optional()
          .describe(
            "Include thread IDs inline in spoken text; default false because IDs are already in the trailing ref block.",
          ),
      },
      annotations: {
        title: "List T3 Threads",
        ...READ_ONLY_ANNOTATIONS,
      },
    },
    async ({
      project,
      projectId,
      statuses,
      settled,
      snoozed,
      titleContains,
      limit,
      includeIds,
    }) =>
      runTool(async () => {
        let resolvedProjectId: string | undefined;
        if (project !== undefined || projectId !== undefined) {
          const resolved = await resolveProject(backend, { project, projectId });
          if (!resolved.ok) {
            return errorResult(resolved.message);
          }
          resolvedProjectId = resolved.value.projectId;
        }

        const result = await backend.listThreads({
          projectId: resolvedProjectId,
          allProjects: resolvedProjectId ? undefined : true,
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
        "Read recent messages and any pending questions on a T3 Code thread by spoken thread name or threadId in one call. Includes a trailing [Refs - do not read aloud] block with thread, project, request, and question IDs for follow-up calls. Keep spoken replies short in plain English, summarize code or errors, and never read IDs or [Refs - do not read aloud] lines aloud.",
      inputSchema: {
        thread: z
          .string()
          .min(1)
          .optional()
          .describe("Thread name (or 'Project / Thread') to read in one call."),
        threadId: z
          .string()
          .min(1)
          .optional()
          .describe("Thread ID from a previous ref block."),
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Optional project name or ID to disambiguate the thread."),
        verbose: z
          .boolean()
          .optional()
          .describe("Return more recent messages and code details when needed."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum number of recent items to fetch."),
        includeIds: z
          .boolean()
          .optional()
          .describe(
            "Include IDs inline in spoken text; default false because IDs are already in the trailing ref block.",
          ),
      },
      annotations: {
        title: "Read T3 Thread",
        ...READ_ONLY_ANNOTATIONS,
      },
    },
    async ({ thread, threadId, project, verbose, limit, includeIds }) =>
      runTool(async () => {
        const resolved = await resolveThread(backend, {
          thread,
          threadId,
          project,
        });
        if (!resolved.ok) {
          return errorResult(resolved.message);
        }

        const targetThreadId = resolved.value.threadId;
        const isVerbose = verbose === true;
        const resolvedLimit = limit ?? (isVerbose ? 10 : 3);
        const detail = await backend.readThread({
          threadId: targetThreadId,
          limit: resolvedLimit,
          maxCharsPerItem: isVerbose ? 2000 : 600,
        });

        let pendingRequests: T3PendingRequestReadResult[] = [];
        if (detail.thread.pendingRequestCount > 0) {
          pendingRequests = await fetchPendingRequestsForThread(
            backend,
            targetThreadId,
            5,
          );
        }

        return textResult(
          formatThreadDetail(detail, pendingRequests, {
            projectName: resolved.value.projectName,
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
        "List pull requests linked to a thread by spoken thread name or threadId, or read pull request details and failing CI logs by PR number. Includes a trailing [Refs - do not read aloud] block with PR numbers and repositories for follow-up calls. Keep spoken replies short in plain English, summarize CI errors, and never read IDs or [Refs - do not read aloud] lines aloud.",
      inputSchema: {
        thread: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Thread name (or 'Project / Thread') to list linked pull requests in one call.",
          ),
        threadId: z
          .string()
          .min(1)
          .optional()
          .describe("Thread ID from a previous ref block to list linked PRs."),
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Optional project name or ID to disambiguate the thread."),
        states: z
          .array(prStateSchema)
          .optional()
          .describe("Filter listed PRs by state."),
        number: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Pull request number to inspect."),
        repository: z
          .string()
          .min(1)
          .optional()
          .describe("Repository slug (owner/name) when inspecting a PR."),
        includeCiLogs: z
          .boolean()
          .optional()
          .describe("Include failing CI log summaries."),
        check: z
          .string()
          .min(1)
          .optional()
          .describe("Specific CI check name to inspect."),
      },
      annotations: {
        title: "Inspect Pull Requests",
        ...READ_ONLY_ANNOTATIONS,
      },
    },
    async ({
      thread,
      threadId,
      project,
      states,
      number,
      repository,
      includeCiLogs,
      check,
    }) =>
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

        if (thread !== undefined || threadId !== undefined) {
          const resolved = await resolveThread(backend, {
            thread,
            threadId,
            project,
          });
          if (!resolved.ok) {
            return errorResult(resolved.message);
          }
          const list = await backend.listThreadPullRequests({
            threadId: resolved.value.threadId,
            states,
          });
          return textResult(
            formatPullRequests(list, { threadId: resolved.value.threadId }),
          );
        }

        return errorResult(
          "Provide a pull request number or a thread name to inspect pull requests.",
        );
      }),
  );

  server.registerTool(
    "t3_send_message",
    {
      title: "Send Thread Message",
      description:
        "Send a message to an existing T3 Code thread in auto, queue, or steer mode. Act directly in one call using a spoken thread name or a threadId from a previous [Refs - do not read aloud] block without redundant lookups. Confirm briefly in plain English and never read IDs aloud.",
      inputSchema: {
        thread: z
          .string()
          .min(1)
          .optional()
          .describe("Thread name (or 'Project / Thread') to message in one call."),
        threadId: z
          .string()
          .min(1)
          .optional()
          .describe("Thread ID from a previous ref block."),
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Optional project name or ID to disambiguate the thread."),
        message: z
          .string()
          .min(1)
          .describe("Message text to send to the thread."),
        mode: z
          .enum(["auto", "queue", "steer"])
          .optional()
          .describe("Delivery mode: auto (default), queue, or steer."),
        freshContext: z
          .boolean()
          .optional()
          .describe("Start the turn with fresh context when supported."),
        clientRequestId: z
          .string()
          .min(1)
          .optional()
          .describe("Optional idempotency key for the send request."),
      },
      annotations: {
        title: "Send Thread Message",
        ...WRITE_ANNOTATIONS,
      },
    },
    async ({
      thread,
      threadId,
      project,
      message,
      mode,
      freshContext,
      clientRequestId,
    }) =>
      runTool(async () => {
        const resolved = await resolveThread(backend, {
          thread,
          threadId,
          project,
        });
        if (!resolved.ok) {
          return errorResult(resolved.message);
        }

        const result = await backend.sendMessage({
          threadId: resolved.value.threadId,
          message,
          mode: mode ?? "auto",
          freshContext,
          clientRequestId,
        });
        return textResult(
          formatSendMessage(result, {
            threadTitle: resolved.value.threadTitle,
          }),
        );
      }),
  );

  server.registerTool(
    "t3_answer_question",
    {
      title: "Answer Thread Question",
      description:
        "Answer a pending question on a T3 Code thread in one call. Pass answer alone (by option number, ordinal, label, or text) to answer the only pending question when up to 300 open threads exist, pass thread to target a specific thread, or pass answers keyed by questionId from [Refs - do not read aloud] for multi-question prompts. Cannot approve permission prompts, which stay in the T3 Code app. Confirm briefly in plain English and never read IDs aloud.",
      inputSchema: {
        threadId: z
          .string()
          .min(1)
          .optional()
          .describe("Thread ID from a previous ref block."),
        thread: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Thread name (or 'Project / Thread') to target a specific thread.",
          ),
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Optional project name or ID to disambiguate the thread."),
        requestId: z
          .string()
          .min(1)
          .optional()
          .describe("Pending request ID from a previous ref block."),
        answer: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Spoken answer for a single pending question by option number, ordinal, label, or text.",
          ),
        answers: z
          .record(z.unknown())
          .optional()
          .describe(
            "Map of questionId to selected option value, label, or answer text for multi-question prompts or explicit IDs.",
          ),
      },
      annotations: {
        title: "Answer Thread Question",
        ...WRITE_ANNOTATIONS,
      },
    },
    async ({ threadId, thread, project, requestId, answer, answers }) =>
      runTool(async () => {
        const trimmedAnswer = answer?.trim();
        const hasAnswer = Boolean(trimmedAnswer && trimmedAnswer.length > 0);
        const hasAnswers = Boolean(answers && Object.keys(answers).length > 0);

        if (!hasAnswer && !hasAnswers) {
          return errorResult("Provide either answer or answers.");
        }
        if (hasAnswer && hasAnswers) {
          return errorResult("Provide either answer or answers, not both.");
        }

        const directThreadId = threadId?.trim();
        const directRequestId = requestId?.trim();
        if (directThreadId && directRequestId && hasAnswers && answers) {
          const result = await backend.respondPendingRequest({
            threadId: directThreadId,
            requestId: directRequestId,
            answers,
          });
          return textResult(
            formatAnswerQuestion(directRequestId, result, {
              threadId: directThreadId,
            }),
          );
        }

        const target = await resolvePendingQuestionTarget(backend, {
          threadId,
          thread,
          project,
          requestId,
        });
        if (!target.ok) {
          return errorResult(target.message);
        }

        let finalAnswers: Record<string, unknown>;
        let questionText: string | undefined;
        let answerDisplay: string | undefined;

        if (hasAnswer && trimmedAnswer) {
          const pending = await backend.readPendingRequest({
            threadId: target.value.threadId,
            requestId: target.value.requestId,
          });
          const mapped = resolveQuestionAnswer(pending, trimmedAnswer, {
            threadId: target.value.threadId,
            threadTitle: target.value.threadTitle,
          });
          if (!mapped.ok) {
            return errorResult(mapped.message);
          }
          finalAnswers = mapped.value.answers;
          questionText = mapped.value.questionText;
          answerDisplay = mapped.value.submittedDisplay;
        } else {
          finalAnswers = answers as Record<string, unknown>;
        }

        const result = await backend.respondPendingRequest({
          threadId: target.value.threadId,
          requestId: target.value.requestId,
          answers: finalAnswers,
        });
        return textResult(
          formatAnswerQuestion(target.value.requestId, result, {
            threadId: target.value.threadId,
            threadTitle: target.value.threadTitle,
            questionText,
            answerDisplay,
          }),
        );
      }),
  );

  server.registerTool(
    "t3_launch_thread",
    {
      title: "Launch T3 Thread",
      description:
        "Launch a new T3 Code thread in a project or scratch folder. Act directly in one call using a spoken project name, a projectId from a previous [Refs - do not read aloud] block, or scratch set to true without redundant lookups. Confirm briefly in plain English and never read IDs aloud.",
      inputSchema: {
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Project name or ID to launch the thread in."),
        projectId: z
          .string()
          .min(1)
          .optional()
          .describe("Project ID from a previous ref block."),
        scratch: z
          .boolean()
          .optional()
          .describe("Launch in a scratch folder instead of a project."),
        title: z
          .string()
          .min(1)
          .optional()
          .describe("Short title for the new thread."),
        message: z
          .string()
          .min(1)
          .optional()
          .describe("Initial prompt to run in the new thread."),
        branch: z
          .string()
          .min(1)
          .optional()
          .describe("Branch name for a new worktree."),
        baseRef: z
          .string()
          .min(1)
          .optional()
          .describe("Base git ref for a new worktree."),
        useWorktree: z
          .boolean()
          .optional()
          .describe("Use a dedicated git worktree (true) or project root (false)."),
        startFromOrigin: z
          .boolean()
          .optional()
          .describe("Create the worktree from the remote base ref."),
        model: z
          .string()
          .min(1)
          .optional()
          .describe("Model name to run in the new thread."),
        provider: z
          .string()
          .min(1)
          .optional()
          .describe("Provider name when specifying a model."),
        runtimeMode: z
          .enum(["approval-required", "auto-accept-edits", "auto", "full-access"])
          .optional()
          .describe("Permission mode for the new thread."),
        clientRequestId: z
          .string()
          .min(1)
          .optional()
          .describe("Optional idempotency key for launching the thread."),
      },
      annotations: {
        title: "Launch T3 Thread",
        ...WRITE_ANNOTATIONS,
      },
    },
    async ({
      project,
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
        const hasProjectInput = project !== undefined || projectId !== undefined;
        if (!hasProjectInput && !scratch) {
          return errorResult(
            "Provide a project name, projectId, or set scratch to true.",
          );
        }
        if (hasProjectInput && scratch) {
          return errorResult(
            "Choose either a project or scratch, not both.",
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

        let targetProjectId: string | undefined;
        let targetProjectName: string | undefined;
        if (!scratch) {
          const resolved = await resolveProject(backend, { project, projectId });
          if (!resolved.ok) {
            return errorResult(resolved.message);
          }
          targetProjectId = resolved.value.projectId;
          targetProjectName = resolved.value.projectName;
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
          projectId: targetProjectId,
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
        return textResult(
          formatLaunchThread(resolvedTitle, result, {
            projectName: targetProjectName,
          }),
        );
      }),
  );

  server.registerTool(
    "t3_interrupt_thread",
    {
      title: "Interrupt or Restart T3 Thread",
      description:
        "Interrupt an active run on a T3 Code thread, or pass a message to interrupt and restart the thread. Act directly in one call using a spoken thread name or a threadId from a previous [Refs - do not read aloud] block without redundant lookups. Confirm briefly in plain English and never read IDs aloud.",
      inputSchema: {
        thread: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Thread name (or 'Project / Thread') to interrupt or restart in one call.",
          ),
        threadId: z
          .string()
          .min(1)
          .optional()
          .describe("Thread ID from a previous ref block."),
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Optional project name or ID to disambiguate the thread."),
        message: z
          .string()
          .min(1)
          .optional()
          .describe("New prompt to interrupt and restart the thread with."),
        runId: z
          .string()
          .min(1)
          .optional()
          .describe("Specific run ID to interrupt."),
        reason: z
          .string()
          .max(2000)
          .optional()
          .describe("Short reason for interrupting the run."),
        stop: z
          .boolean()
          .optional()
          .describe("Halt the thread completely instead of restarting."),
        clientRequestId: z
          .string()
          .min(1)
          .optional()
          .describe("Optional idempotency key for the interrupt request."),
      },
      annotations: {
        title: "Interrupt or Restart T3 Thread",
        ...DESTRUCTIVE_ANNOTATIONS,
      },
    },
    async ({
      thread,
      threadId,
      project,
      message,
      runId,
      reason,
      stop,
      clientRequestId,
    }) =>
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
        }

        const resolved = await resolveThread(backend, {
          thread,
          threadId,
          project,
        });
        if (!resolved.ok) {
          return errorResult(resolved.message);
        }

        if (message !== undefined) {
          const result = await backend.sendMessage({
            threadId: resolved.value.threadId,
            message,
            mode: "restart",
            clientRequestId,
          });
          return textResult(
            formatSendMessage(result, {
              threadTitle: resolved.value.threadTitle,
            }),
          );
        }

        const result = await backend.interruptThread({
          threadId: resolved.value.threadId,
          runId,
          reason,
          stop,
          clientRequestId,
        });
        return textResult(
          formatInterruptThread(result, {
            threadTitle: resolved.value.threadTitle,
          }),
        );
      }),
  );

  server.registerTool(
    "t3_organize_thread",
    {
      title: "Organize T3 Thread",
      description:
        "Pin, unpin, snooze, unsnooze, settle, unsettle, archive, unarchive, mark unread, or flag needs reply on a thread. Act directly in one call using a spoken thread name or a threadId from a previous [Refs - do not read aloud] block without redundant lookups. Confirm briefly in plain English and never read IDs aloud.",
      inputSchema: {
        thread: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Thread name (or 'Project / Thread') to organize in one call.",
          ),
        threadId: z
          .string()
          .min(1)
          .optional()
          .describe("Thread ID from a previous ref block."),
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Optional project name or ID to disambiguate the thread."),
        action: organizeActionSchema.describe(
          "Organization action to apply to the thread.",
        ),
        snoozedUntil: z
          .string()
          .min(1)
          .optional()
          .describe("ISO timestamp required when action is snooze."),
        note: z
          .string()
          .optional()
          .describe("Optional note for flag_needs_reply or organize actions."),
      },
      annotations: {
        title: "Organize T3 Thread",
        ...WRITE_ANNOTATIONS,
      },
    },
    async ({ thread, threadId, project, action, snoozedUntil, note }) =>
      runTool(async () => {
        if (action === "snooze" && !snoozedUntil?.trim()) {
          return errorResult(
            "Snoozing a thread requires a snoozedUntil timestamp.",
          );
        }

        const resolved = await resolveThread(backend, {
          thread,
          threadId,
          project,
        });
        if (!resolved.ok) {
          return errorResult(resolved.message);
        }

        await backend.organizeThread({
          threadId: resolved.value.threadId,
          action,
          snoozedUntil,
          note,
        });
        return textResult(
          formatOrganizeThread(action, {
            threadId: resolved.value.threadId,
            threadTitle: resolved.value.threadTitle,
          }),
        );
      }),
  );

  server.registerTool(
    "t3_pr_action",
    {
      title: "Pull Request Action",
      description:
        "Rerun CI checks, watch or unwatch a pull request, or post a pull request comment. Act directly in one call using a spoken thread name, a PR number, or refs from a previous [Refs - do not read aloud] block without redundant lookups. Confirm briefly in plain English and never read IDs aloud.",
      inputSchema: {
        action: z
          .enum(["rerun_ci", "watch", "unwatch", "comment"])
          .describe("Action to run on the pull request."),
        number: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Pull request number from a previous ref block or spoken request."),
        repository: z
          .string()
          .min(1)
          .optional()
          .describe("Repository slug (owner/name) from a previous ref block."),
        check: z
          .string()
          .min(1)
          .optional()
          .describe("Specific CI check name for rerun_ci."),
        url: z
          .string()
          .min(1)
          .optional()
          .describe("Pull request URL for watch or unwatch."),
        thread: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Thread name (or 'Project / Thread') whose open pull request to act on in one call.",
          ),
        threadId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Thread ID from a previous ref block to target its linked pull request or watch/unwatch it.",
          ),
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Optional project name or ID to disambiguate the thread."),
        body: z
          .string()
          .min(1)
          .optional()
          .describe("Comment text required when action is comment."),
      },
      annotations: {
        title: "Pull Request Action",
        ...WRITE_ANNOTATIONS,
      },
    },
    async ({
      action,
      number,
      repository,
      check,
      url,
      thread,
      threadId,
      project,
      body,
    }) =>
      runTool(async () => {
        if (action === "comment" && !body?.trim()) {
          return errorResult("Posting a pull request comment requires body text.");
        }

        const hasThreadInput = thread !== undefined || threadId !== undefined;
        if (
          (action === "rerun_ci" || action === "comment") &&
          number === undefined &&
          !hasThreadInput
        ) {
          return errorResult("Provide a pull request number or a thread name.");
        }
        if (
          (action === "watch" || action === "unwatch") &&
          number === undefined &&
          !url?.trim() &&
          !hasThreadInput
        ) {
          return errorResult(
            "Provide a pull request number, URL, or thread name.",
          );
        }

        let resolved: ResolvedThread | undefined;
        if (hasThreadInput) {
          const resolvedThread = await resolveThread(backend, {
            thread,
            threadId,
            project,
          });
          if (!resolvedThread.ok) {
            return errorResult(resolvedThread.message);
          }
          resolved = resolvedThread.value;
        }

        let targetNumber = number;
        let targetRepository = repository;
        const needsLinkedPr =
          action === "rerun_ci" || action === "comment"
            ? targetNumber === undefined
            : targetNumber === undefined && !url?.trim();

        if (needsLinkedPr && resolved) {
          const linked = await resolveLinkedPullRequest(backend, {
            threadId: resolved.threadId,
            threadTitle: resolved.threadTitle,
          });
          if (!linked.ok) {
            return errorResult(linked.message);
          }
          targetNumber = linked.value.number;
          targetRepository = targetRepository ?? linked.value.repository;
        }

        const formatOptions = {
          threadId: resolved?.threadId,
          threadTitle: resolved?.threadTitle,
        };

        if (action === "rerun_ci") {
          const result = await backend.rerunCi({
            number: targetNumber,
            repository: targetRepository,
            check,
          });
          return textResult(formatPrAction(action, result, formatOptions));
        }

        if (action === "watch") {
          const result = await backend.watchPullRequest({
            threadId: resolved?.threadId,
            url,
            repository: targetRepository,
            number: targetNumber,
          });
          return textResult(formatPrAction(action, result, formatOptions));
        }

        if (action === "unwatch") {
          const result = await backend.unwatchPullRequest({
            threadId: resolved?.threadId,
            url,
            repository: targetRepository,
            number: targetNumber,
          });
          return textResult(formatPrAction(action, result, formatOptions));
        }

        const result = await backend.commentPullRequest({
          number: targetNumber,
          repository: targetRepository,
          body,
        });
        return textResult(formatPrAction(action, result, formatOptions));
      }),
  );

  server.registerTool(
    "t3_merge_pull_request",
    {
      title: "Merge Pull Request",
      description:
        "Merge an open pull request using squash, merge, or rebase. Act directly in one call using a spoken thread name, a PR number, or refs from a previous [Refs - do not read aloud] block without redundant lookups. Confirm briefly in plain English and never read IDs aloud.",
      inputSchema: {
        number: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Pull request number to merge."),
        thread: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Thread name (or 'Project / Thread') whose open pull request to merge in one call.",
          ),
        threadId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Thread ID from a previous ref block whose open pull request to merge.",
          ),
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Optional project name or ID to disambiguate the thread."),
        repository: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Repository slug (owner/name) from a previous ref block."),
        method: z
          .enum(["squash", "merge", "rebase"])
          .optional()
          .describe("Merge strategy: squash (default), merge, or rebase."),
      },
      annotations: {
        title: "Merge Pull Request",
        ...DESTRUCTIVE_ANNOTATIONS,
      },
    },
    async ({ number, thread, threadId, project, repository, method }) =>
      runTool(async () => {
        let targetNumber = number;
        let targetRepository = repository;
        let resolvedThreadId: string | undefined;
        let resolvedThreadTitle: string | undefined;

        if (targetNumber === undefined) {
          if (thread === undefined && threadId === undefined) {
            return errorResult("Provide a pull request number or a thread name.");
          }
          const resolvedThread = await resolveThread(backend, {
            thread,
            threadId,
            project,
          });
          if (!resolvedThread.ok) {
            return errorResult(resolvedThread.message);
          }
          resolvedThreadId = resolvedThread.value.threadId;
          resolvedThreadTitle = resolvedThread.value.threadTitle;

          const linked = await resolveLinkedPullRequest(backend, {
            threadId: resolvedThreadId,
            threadTitle: resolvedThreadTitle,
          });
          if (!linked.ok) {
            return errorResult(linked.message);
          }
          targetNumber = linked.value.number;
          targetRepository = targetRepository ?? linked.value.repository;
        }

        const detail = await backend.readPullRequest({
          number: targetNumber,
          repository: targetRepository,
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
            repository: targetRepository ?? detail.repository,
            expectedHeadSha: detail.headSha,
            method: mergeMethod,
          });
        } catch (error) {
          return errorResult(formatMergePullRequestError(detail, error));
        }

        const spoken = formatMergePullRequest(detail, merged, mergeMethod, {
          threadId: resolvedThreadId,
          threadTitle: resolvedThreadTitle,
        });
        if (merged.state === "closed") {
          return errorResult(spoken);
        }
        return textResult(spoken);
      }),
  );
}
