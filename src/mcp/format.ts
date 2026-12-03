import type {
  T3CiLogsResult,
  T3CiRerunResult,
  T3InterruptThreadResult,
  T3LaunchThreadResult,
  T3ListProjectsResult,
  T3ListPullRequestsResult,
  T3ListThreadsResult,
  T3OrganizeAction,
  T3PendingQuestion,
  T3PendingRequestReadResult,
  T3PendingRequestRespondResult,
  T3PrSafeAction,
  T3PullRequestCommentResult,
  T3PullRequestDetail,
  T3PullRequestMergeMethod,
  T3PullRequestMergeResult,
  T3PullRequestWatchResult,
  T3SendMessageResult,
  T3ThreadDetail,
  T3ThreadSummary,
} from "../contracts.js";

const CONCISE_SNIPPET_MAX = 220;
const CONCISE_TOTAL_MAX = 1200;
const VERBOSE_TOTAL_MAX = 4000;

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?(?:```|$)/g;
const STACK_FRAME_RE = /^\s*at\s+(?:.+?\s+\()?(?:[^\s)]+:\d+(?::\d+)?|native|<anonymous>)\)?\s*$/;
const SIMPLE_STACK_FRAME_RE = /^\s{2,}at\s+\S+/;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((?:https?|t3):\/\/[^)]+\)/g;
const RAW_URL_RE = /\b(?:https?|t3):\/\/[^\s)>]+/gi;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const COMMIT_SHA_RE = /\b[0-9a-f]{40}\b/gi;
const INTERNAL_ID_RE = /\b(?:mcp:launch|thread|run|proj|msg|item):[A-Za-z0-9._:-]+\b/gi;

export interface SanitizeOptions {
  verbose?: boolean;
  includeIds?: boolean;
  maxLength?: number;
}

function boundText(text: string, maxLength: number): string {
  if (maxLength <= 0) {
    return "";
  }
  if (text.length <= maxLength) {
    return text;
  }
  if (maxLength <= 3) {
    return text.slice(0, maxLength);
  }
  const slice = text.slice(0, maxLength - 3);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace > maxLength * 0.6 ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}...`;
}

export function sanitizeSpokenText(
  raw: string,
  options: SanitizeOptions = {},
): string {
  const verbose = options.verbose === true;
  const includeIds = options.includeIds === true;
  const maxLength =
    options.maxLength ?? (verbose ? VERBOSE_TOTAL_MAX : CONCISE_TOTAL_MAX);

  let text = raw.replace(/\r\n/g, "\n");

  if (!verbose) {
    text = text.replace(FENCED_CODE_BLOCK_RE, " [code omitted] ");
  }

  // Drop stack trace frames while keeping the single error summary line above them.
  const filteredLines: string[] = [];
  for (const line of text.split("\n")) {
    if (STACK_FRAME_RE.test(line) || SIMPLE_STACK_FRAME_RE.test(line)) {
      continue;
    }
    filteredLines.push(line);
  }
  text = filteredLines.join("\n");

  if (!includeIds) {
    text = text.replace(MARKDOWN_LINK_RE, "$1");
    text = text.replace(RAW_URL_RE, "");
    text = text.replace(UUID_RE, "");
    text = text.replace(COMMIT_SHA_RE, "");
    text = text.replace(INTERNAL_ID_RE, "");
    text = text.replace(/\(\s*\)|\[\s*\]/g, "");
  }

  if (verbose) {
    text = text.replace(/\n{3,}/g, "\n\n").trim();
  } else {
    text = text
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .filter((line) => line.length > 0)
      .join(" ");
    text = text
      .replace(/(\[code omitted\]\s*){2,}/g, "[code omitted] ")
      .replace(/\s+([.,;:!?])/g, "$1")
      .replace(/\s{2,}/g, " ")
      .trim();
  }

  return boundText(text, maxLength);
}

export function formatErrorForVoice(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "An unexpected error occurred.";
  const cleaned = sanitizeSpokenText(raw, {
    verbose: false,
    includeIds: false,
    maxLength: 240,
  });
  return cleaned || "The request could not be completed.";
}

function plural(count: number, singular: string, pluralForm?: string): string {
  return count === 1 ? singular : (pluralForm ?? `${singular}s`);
}

function formatQuestionSummary(question: T3PendingQuestion): string {
  const prompt = sanitizeSpokenText(question.question, {
    verbose: false,
    includeIds: false,
    maxLength: 140,
  });
  const optionLabels = (question.options ?? [])
    .map((opt) => opt.label.trim())
    .filter((label) => label.length > 0);
  if (optionLabels.length > 0) {
    return `"${prompt}" (options: ${optionLabels.join(", ")})`;
  }
  return `"${prompt}"`;
}

export interface BriefInput {
  projectNames: Map<string, string>;
  needsAttention: T3ThreadSummary[];
  running: T3ThreadSummary[];
  failed: T3ThreadSummary[];
  recentlyFinished: T3ThreadSummary[];
  pendingByThread: Map<string, T3PendingRequestReadResult[]>;
  includeIds?: boolean;
  maxPerSection?: number;
}

export function formatBrief(input: BriefInput): string {
  const maxPerSection = input.maxPerSection ?? 5;
  const includeIds = input.includeIds === true;

  const totalCount =
    input.needsAttention.length +
    input.running.length +
    input.failed.length +
    input.recentlyFinished.length;

  if (totalCount === 0) {
    return "No active threads need attention.";
  }

  const headerParts: string[] = [];
  if (input.needsAttention.length > 0) {
    const n = input.needsAttention.length;
    headerParts.push(
      `${n} ${plural(n, "thread")} ${n === 1 ? "needs" : "need"} attention`,
    );
  }
  if (input.running.length > 0) {
    headerParts.push(`${input.running.length} running`);
  }
  if (input.failed.length > 0) {
    headerParts.push(`${input.failed.length} failed`);
  }
  if (input.recentlyFinished.length > 0) {
    headerParts.push(`${input.recentlyFinished.length} recently finished`);
  }

  const lines: string[] = [`${headerParts.join(", ")}.`];

  const labelThread = (thread: T3ThreadSummary): string => {
    const project = input.projectNames.get(thread.projectId);
    const title = sanitizeSpokenText(thread.title, {
      verbose: false,
      includeIds,
      maxLength: 80,
    });
    const base = project ? `${project} / "${title}"` : `"${title}"`;
    return includeIds ? `${base} [${thread.threadId}]` : base;
  };

  if (input.needsAttention.length > 0) {
    lines.push("Needs attention:");
    for (const thread of input.needsAttention.slice(0, maxPerSection)) {
      const pendingList = input.pendingByThread.get(thread.threadId) ?? [];
      const firstReq = pendingList[0];
      const firstQuestion = firstReq?.questions[0];

      if (firstQuestion) {
        const reqSuffix = includeIds && firstReq ? ` (request ${firstReq.requestId})` : "";
        lines.push(
          `- ${labelThread(thread)}: waiting on question ${formatQuestionSummary(firstQuestion)}${reqSuffix}.`,
        );
      } else if (thread.blockedOnThreadWait) {
        lines.push(`- ${labelThread(thread)}: waiting on thread reply.`);
      } else {
        lines.push(`- ${labelThread(thread)}: waiting for input.`);
      }
    }
    if (input.needsAttention.length > maxPerSection) {
      lines.push(`- plus ${input.needsAttention.length - maxPerSection} more.`);
    }
  }

  if (input.running.length > 0) {
    lines.push("Running:");
    for (const thread of input.running.slice(0, maxPerSection)) {
      lines.push(`- ${labelThread(thread)}.`);
    }
    if (input.running.length > maxPerSection) {
      lines.push(`- plus ${input.running.length - maxPerSection} more.`);
    }
  }

  if (input.failed.length > 0) {
    lines.push("Failed:");
    for (const thread of input.failed.slice(0, maxPerSection)) {
      lines.push(`- ${labelThread(thread)}.`);
    }
    if (input.failed.length > maxPerSection) {
      lines.push(`- plus ${input.failed.length - maxPerSection} more.`);
    }
  }

  if (input.recentlyFinished.length > 0) {
    lines.push("Recently finished:");
    for (const thread of input.recentlyFinished.slice(0, maxPerSection)) {
      lines.push(`- ${labelThread(thread)}.`);
    }
    if (input.recentlyFinished.length > maxPerSection) {
      lines.push(`- plus ${input.recentlyFinished.length - maxPerSection} more.`);
    }
  }

  return boundText(lines.join("\n"), includeIds ? VERBOSE_TOTAL_MAX : CONCISE_TOTAL_MAX);
}

export function formatProjects(
  result: T3ListProjectsResult,
  options: { includeIds?: boolean } = {},
): string {
  const active = result.projects.filter((project) => project.deletedAt === null);
  if (active.length === 0) {
    return "No projects found.";
  }

  const names = active.map((project) =>
    options.includeIds ? `${project.title} (${project.id})` : project.title,
  );
  return boundText(
    `${active.length} ${plural(active.length, "project")}: ${names.join(", ")}.`,
    options.includeIds ? VERBOSE_TOTAL_MAX : CONCISE_TOTAL_MAX,
  );
}

export function formatThreads(
  result: T3ListThreadsResult,
  options: { includeIds?: boolean } = {},
): string {
  if (result.threads.length === 0) {
    return "No matching threads.";
  }

  const includeIds = options.includeIds === true;
  const header =
    result.total > result.threads.length
      ? `Showing ${result.threads.length} of ${result.total} threads:`
      : `${result.threads.length} ${plural(result.threads.length, "thread")}:`;

  const lines = [header];
  for (const thread of result.threads) {
    const flags: string[] = [thread.status];
    if (thread.blockedOnThreadWait) {
      flags.push("waiting on reply");
    }
    if (thread.pinned) {
      flags.push("pinned");
    }
    if (thread.snoozed) {
      flags.push("snoozed");
    }
    if (thread.settled) {
      flags.push("settled");
    }
    const title = sanitizeSpokenText(thread.title, {
      verbose: false,
      includeIds,
      maxLength: 80,
    });
    const idTag = includeIds ? ` [${thread.threadId}]` : "";
    lines.push(`- "${title}" (${flags.join(", ")})${idTag}.`);
  }

  return boundText(lines.join("\n"), includeIds ? VERBOSE_TOTAL_MAX : CONCISE_TOTAL_MAX);
}

export function formatThreadDetail(
  detail: T3ThreadDetail,
  pendingRequests: T3PendingRequestReadResult[],
  options: {
    projectName?: string;
    verbose?: boolean;
    includeIds?: boolean;
  } = {},
): string {
  const verbose = options.verbose === true;
  const includeIds = options.includeIds === true;
  const { thread } = detail;

  const metaParts: string[] = [thread.status];
  if (thread.branch) {
    metaParts.push(`branch ${thread.branch}`);
  }
  if (thread.settled) {
    metaParts.push("settled");
  }
  if (thread.snoozed) {
    metaParts.push("snoozed");
  }

  const title = sanitizeSpokenText(thread.title, {
    verbose: false,
    includeIds,
    maxLength: 100,
  });
  const projectSuffix = options.projectName ? ` in ${options.projectName}` : "";
  const idSuffix = includeIds ? ` [${thread.threadId}]` : "";

  const lines: string[] = [
    `"${title}"${projectSuffix} (${metaParts.join(", ")})${idSuffix}.`,
  ];

  for (const pending of pendingRequests) {
    for (const q of pending.questions) {
      const qText = sanitizeSpokenText(q.question, {
        verbose: false,
        includeIds,
        maxLength: 200,
      });
      const opts = (q.options ?? [])
        .map((opt) => opt.label.trim())
        .filter((label) => label.length > 0);
      const optSuffix = opts.length > 0 ? ` Options: ${opts.join(", ")}.` : "";
      lines.push(
        `Pending question (request ${pending.requestId}): ${qText}${optSuffix}`,
      );
    }
  }

  const textItems = detail.items.filter(
    (item) => typeof item.text === "string" && item.text.trim().length > 0,
  );

  if (textItems.length === 0) {
    lines.push("No recent messages.");
  } else if (verbose) {
    lines.push("Recent messages:");
    for (const item of textItems) {
      const speaker = item.createdBy || item.type;
      const body = sanitizeSpokenText(item.text ?? "", {
        verbose: true,
        includeIds,
        maxLength: 1200,
      });
      lines.push(`${speaker}: ${body}`);
    }
  } else {
    const latest = textItems.at(-1);
    if (latest?.text) {
      const snippet = sanitizeSpokenText(latest.text, {
        verbose: false,
        includeIds,
        maxLength: CONCISE_SNIPPET_MAX,
      });
      lines.push(`Latest update: ${snippet}`);
    }
  }

  return boundText(
    lines.join("\n"),
    verbose ? VERBOSE_TOTAL_MAX : CONCISE_TOTAL_MAX,
  );
}

export function formatPullRequests(result: T3ListPullRequestsResult): string {
  if (result.pullRequests.length === 0) {
    return "No linked pull requests found.";
  }

  const lines = [
    `${result.pullRequests.length} linked ${plural(result.pullRequests.length, "pull request")}:`,
  ];
  for (const pr of result.pullRequests) {
    const state = pr.isDraft ? "draft" : (pr.state ?? "unknown");
    const title = pr.title
      ? sanitizeSpokenText(pr.title, { maxLength: 100 })
      : "Untitled";
    const watchTag = pr.watching ? ", watching" : "";
    lines.push(`- PR #${pr.number} (${state}${watchTag}): ${title} in ${pr.repository}.`);
  }

  return boundText(lines.join("\n"), CONCISE_TOTAL_MAX);
}

export function formatPullRequestDetail(
  detail: T3PullRequestDetail,
  ciLogs?: T3CiLogsResult,
): string {
  const state = detail.isDraft ? "draft" : detail.state;
  const lines: string[] = [
    `PR #${detail.number} in ${detail.repository} (${state}): ${sanitizeSpokenText(detail.title, { maxLength: 120 })}.`,
    `Branch ${detail.headBranch} into ${detail.baseBranch}, mergeability ${detail.mergeability}.`,
  ];

  const checkParts: string[] = [];
  if (detail.checks.passed > 0) {
    checkParts.push(`${detail.checks.passed} passed`);
  }
  if (detail.checks.pending > 0) {
    checkParts.push(`${detail.checks.pending} pending`);
  }
  if (detail.checks.failed.length > 0) {
    checkParts.push(`${detail.checks.failed.length} failed (${detail.checks.failed.join(", ")})`);
  }
  if (checkParts.length > 0) {
    lines.push(`Checks: ${checkParts.join(", ")}.`);
  }
  if (detail.unresolvedThreads > 0) {
    lines.push(
      `${detail.unresolvedThreads} unresolved review ${plural(detail.unresolvedThreads, "thread")}.`,
    );
  }

  if (ciLogs && ciLogs.checks.length > 0) {
    lines.push("CI failure summary:");
    for (const check of ciLogs.checks.slice(0, 3)) {
      const summary = check.log
        ? sanitizeSpokenText(check.log, {
            verbose: false,
            includeIds: false,
            maxLength: CONCISE_SNIPPET_MAX,
          })
        : (check.detail ?? "No log output.");
      lines.push(`- ${check.name}: ${summary}`);
    }
  }

  return boundText(lines.join("\n"), CONCISE_TOTAL_MAX);
}

export function formatSendMessage(result: T3SendMessageResult): string {
  if (result.delivery === "restarted") {
    return `Interrupted and restarted thread (${result.status}).`;
  }
  return `Message ${result.delivery} on thread (${result.status}).`;
}

export function formatAnswerQuestion(
  requestId: string,
  result: T3PendingRequestRespondResult,
): string {
  return `Submitted answer for request ${requestId} (sequence ${result.sequence}).`;
}

export function formatLaunchThread(
  title: string,
  result: T3LaunchThreadResult,
): string {
  const status = result.status ?? "idle";
  return `Launched thread "${sanitizeSpokenText(title, { maxLength: 80 })}" (${status}, id ${result.threadId}).`;
}

export function formatInterruptThread(result: T3InterruptThreadResult): string {
  return `Interrupted thread (${result.status}).`;
}

export function formatOrganizeThread(action: T3OrganizeAction): string {
  const labels: Record<T3OrganizeAction, string> = {
    pin: "Pinned thread.",
    unpin: "Unpinned thread.",
    snooze: "Snoozed thread.",
    unsnooze: "Unsnoozed thread.",
    settle: "Settled thread.",
    unsettle: "Unsettled thread.",
    archive: "Archived thread.",
    unarchive: "Unarchived thread.",
    mark_unread: "Marked thread unread.",
    flag_needs_reply: "Flagged thread as needing reply.",
    dismiss_needs_reply: "Cleared needs-reply flag.",
  };
  return labels[action];
}

export function formatPrAction(
  action: T3PrSafeAction,
  result: T3CiRerunResult | T3PullRequestWatchResult | T3PullRequestCommentResult,
): string {
  if (action === "rerun_ci") {
    const rerun = result as T3CiRerunResult;
    const names = rerun.checks
      .filter((c) => c.rerun)
      .map((c) => c.name);
    if (names.length > 0) {
      return `Queued CI rerun on PR #${rerun.number}: ${names.join(", ")}.`;
    }
    return `Requested CI rerun on PR #${rerun.number}.`;
  }

  if (action === "watch") {
    const watch = result as T3PullRequestWatchResult;
    return watch.watching
      ? `Now watching PR #${watch.number} in ${watch.repository}.`
      : `PR #${watch.number} in ${watch.repository} is already ${watch.state ?? "closed"}.`;
  }

  if (action === "unwatch") {
    const watch = result as T3PullRequestWatchResult;
    return `Stopped watching PR #${watch.number} in ${watch.repository}.`;
  }

  const comment = result as T3PullRequestCommentResult;
  return `Posted comment on PR #${comment.number} in ${comment.repository}.`;
}

function formatPullRequestLabel(number: number, rawTitle: string): string {
  const title = sanitizeSpokenText(rawTitle, {
    verbose: false,
    includeIds: false,
    maxLength: 100,
  });
  return title ? `PR #${number} "${title}"` : `PR #${number}`;
}

export function formatMergePullRequest(
  detail: T3PullRequestDetail,
  result: T3PullRequestMergeResult,
  method: T3PullRequestMergeMethod,
): string {
  const label = formatPullRequestLabel(result.number, detail.title);
  if (result.state === "merged") {
    return `Merged ${label} using ${method}.`;
  }
  if (result.state === "open") {
    return `Queued ${label} to merge using ${method}. It is still open while checks finish.`;
  }
  return `${label} was not merged because it is closed.`;
}

export function formatMergePullRequestBlocked(
  detail: T3PullRequestDetail,
  reason: "not_open" | "draft" | "missing_head_sha",
): string {
  const label = formatPullRequestLabel(detail.number, detail.title);
  if (reason === "not_open") {
    if (detail.state === "merged") {
      return `${label} is already merged.`;
    }
    return `${label} is ${detail.state} and cannot be merged.`;
  }
  if (reason === "draft") {
    return `${label} is still a draft and cannot be merged.`;
  }
  return `${label} has no head commit available to merge safely.`;
}

export function formatMergePullRequestError(
  detail: T3PullRequestDetail,
  error: unknown,
): string {
  const label = formatPullRequestLabel(detail.number, detail.title);
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (/\bhead\b.*\b(moved|changed|mismatch|out of date)\b|expectedHeadSha/i.test(raw)) {
    return `Could not merge ${label} because new commits were pushed while checking it.`;
  }
  const reason = formatErrorForVoice(error);
  return boundText(`Could not merge ${label}: ${reason}`, 280);
}
