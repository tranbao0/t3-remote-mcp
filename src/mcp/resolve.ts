import type {
  T3BackendClient,
  T3ListThreadsResult,
  T3PendingQuestion,
  T3PendingQuestionOption,
  T3PendingRequestReadResult,
  T3Project,
  T3ThreadSummary,
} from "../contracts.js";
import {
  appendRefs,
  cleanRefLabel,
  formatQuestionRefLine,
  sanitizeSpokenText,
} from "./format.js";

const MAX_AMBIGUOUS_CANDIDATES = 5;
const PENDING_QUESTION_PAGE_SIZE = 100;
const MAX_PENDING_QUESTION_PAGES = 3;
const PENDING_QUESTION_CONCURRENCY = 10;
const MAX_TITLE_CONTAINS_LENGTH = 256;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const EXPLICIT_OPTION_INDEX_RE = /^(?:option|choice|number|#)\s*(\d+)$/i;
const BARE_OPTION_INDEX_RE = /^(\d+)$/;
const ORDINAL_OPTION_RE =
  /^(?:the\s+)?(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|sixth|6th|seventh|7th|eighth|8th|ninth|9th|tenth|10th)(?:\s+(?:one|option|choice))?$/i;

const ORDINAL_TO_INDEX: Record<string, number> = {
  first: 1,
  "1st": 1,
  second: 2,
  "2nd": 2,
  third: 3,
  "3rd": 3,
  fourth: 4,
  "4th": 4,
  fifth: 5,
  "5th": 5,
  sixth: 6,
  "6th": 6,
  seventh: 7,
  "7th": 7,
  eighth: 8,
  "8th": 8,
  ninth: 9,
  "9th": 9,
  tenth: 10,
  "10th": 10,
};

export type ResolveResult<T> =
  | { ok: true; value: T }
  | { ok: false; message: string };

export interface ResolvedProject {
  projectId: string;
  projectName?: string;
}

export interface ResolvedThread {
  threadId: string;
  threadTitle?: string;
  projectName?: string;
}

export interface ResolvedLinkedPullRequest {
  number: number;
  repository: string;
}

export interface ResolvedPendingQuestionTarget {
  threadId: string;
  threadTitle?: string;
  requestId: string;
}

export interface ThreadPendingQuestionEntry {
  thread: T3ThreadSummary;
  requestIds: string[];
}

export interface PendingQuestionsScanResult {
  threads: T3ThreadSummary[];
  withQuestions: ThreadPendingQuestionEntry[];
  incomplete: boolean;
}

export interface ResolvedQuestionAnswer {
  answers: Record<string, unknown>;
  questionText: string;
  submittedDisplay: string;
}

type NameMatchOutcome<T> =
  | { kind: "unique"; match: T }
  | { kind: "ambiguous"; matches: T[] }
  | { kind: "none" };

type ProjectMatchOutcome =
  | { kind: "unique"; project: T3Project }
  | { kind: "ambiguous"; message: string }
  | { kind: "none"; message: string };

function normalizeQuery(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR_RE.test(ch);
}

// Match query words in order and adjacent on whole-word boundaries using the resolver normalization.
function matchesWholeWords(candidate: string, query: string): boolean {
  const normalizedCandidate = normalizeQuery(candidate);
  const normalizedQuery = normalizeQuery(query);
  if (!normalizedCandidate || !normalizedQuery) {
    return false;
  }

  let fromIndex = 0;
  while (fromIndex <= normalizedCandidate.length - normalizedQuery.length) {
    const idx = normalizedCandidate.indexOf(normalizedQuery, fromIndex);
    if (idx === -1) {
      return false;
    }
    const end = idx + normalizedQuery.length;
    const leftOk = idx === 0 || !isWordChar(normalizedCandidate[idx - 1]);
    const rightOk =
      end === normalizedCandidate.length ||
      !isWordChar(normalizedCandidate[end]);
    if (leftOk && rightOk) {
      return true;
    }
    fromIndex = idx + 1;
  }
  return false;
}

// Pick the longest whitespace-free token within T3's 256-char titleContains limit so server filtering preserves all locally matching titles.
function pickSafeTitleFilter(rawQuery: string): string | null {
  const normalized = normalizeQuery(rawQuery);
  if (!normalized) {
    return null;
  }
  const tokens = normalized
    .split(" ")
    .filter(
      (token) => token.length > 0 && token.length <= MAX_TITLE_CONTAINS_LENGTH,
    );
  const [first] = tokens;
  if (!first) {
    return null;
  }
  let longest = first;
  for (const token of tokens) {
    if (token.length > longest.length) {
      longest = token;
    }
  }
  return longest;
}

function isThreadListIncomplete(list: T3ListThreadsResult): boolean {
  return list.total > list.threads.length || list.nextCursor !== null;
}

function cleanDisplayQuery(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (collapsed.length <= 80) {
    return collapsed;
  }
  return `${collapsed.slice(0, 77).trimEnd()}...`;
}

function formatCutOffThreadRefusal(
  rawQuery: string,
  options: { hasProjectScope?: boolean } = {},
): string {
  const hint = options.hasProjectScope
    ? "Specify a more exact thread name or a threadId."
    : "Specify a more exact thread name or include a project.";
  return `Too many matching threads to resolve "${cleanDisplayQuery(rawQuery)}" safely. ${hint}`;
}

function formatCutOffProjectRefusal(rawQuery: string): string {
  return `More projects exist than could be checked for "${cleanDisplayQuery(rawQuery)}". Specify a projectId.`;
}

function stripSurroundingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function matchByName<T>(
  candidates: T[],
  rawQuery: string,
  getName: (candidate: T) => string,
): NameMatchOutcome<T> {
  const normalizedQuery = normalizeQuery(rawQuery);
  const exact = candidates.filter(
    (candidate) => normalizeQuery(getName(candidate)) === normalizedQuery,
  );
  if (exact.length === 1) {
    const [only] = exact;
    if (only !== undefined) {
      return { kind: "unique", match: only };
    }
  }
  if (exact.length > 1) {
    return { kind: "ambiguous", matches: exact };
  }

  const partial = candidates.filter((candidate) =>
    matchesWholeWords(getName(candidate), rawQuery),
  );
  if (partial.length === 1) {
    const [only] = partial;
    if (only !== undefined) {
      return { kind: "unique", match: only };
    }
  }
  if (partial.length > 1) {
    return { kind: "ambiguous", matches: partial };
  }

  return { kind: "none" };
}

function formatAmbiguousProjects(
  rawQuery: string,
  matches: T3Project[],
): string {
  const shown = matches.slice(0, MAX_AMBIGUOUS_CANDIDATES);
  const names = shown.map(
    (project) =>
      sanitizeSpokenText(project.title, {
        verbose: false,
        includeIds: false,
        maxLength: 80,
      }) || project.title,
  );
  const moreCount = matches.length - shown.length;
  const list =
    moreCount > 0
      ? `${names.join(", ")}, and ${moreCount} more`
      : names.join(", ");
  const spoken = `Multiple projects match "${cleanDisplayQuery(rawQuery)}": ${list}. Specify which project you mean.`;
  const refLines = shown.map(
    (project) => `- ${cleanRefLabel(project.title)}: projectId=${project.id}`,
  );
  return appendRefs(spoken, refLines);
}

function matchProjectCandidate(
  projects: T3Project[],
  rawQuery: string,
): ProjectMatchOutcome {
  const active = projects.filter((project) => project.deletedAt === null);
  const trimmed = rawQuery.trim();
  const normalized = normalizeQuery(rawQuery);
  if (!normalized) {
    return { kind: "none", message: "Provide a project name or projectId." };
  }

  const exactId = active.find((project) => project.id === trimmed);
  if (exactId) {
    return { kind: "unique", project: exactId };
  }

  const outcome = matchByName(active, rawQuery, (project) => project.title);
  if (outcome.kind === "unique") {
    return { kind: "unique", project: outcome.match };
  }
  if (outcome.kind === "ambiguous") {
    return {
      kind: "ambiguous",
      message: formatAmbiguousProjects(rawQuery, outcome.matches),
    };
  }
  return {
    kind: "none",
    message: `No project matched "${cleanDisplayQuery(rawQuery)}".`,
  };
}

function formatAmbiguousThreads(
  rawQuery: string,
  matches: T3ThreadSummary[],
  projectNames?: Map<string, string>,
): string {
  const shown = matches.slice(0, MAX_AMBIGUOUS_CANDIDATES);
  const items = shown.map((thread) => {
    const title =
      sanitizeSpokenText(thread.title, {
        verbose: false,
        includeIds: false,
        maxLength: 80,
      }) || thread.title;
    const projectName = projectNames?.get(thread.projectId);
    const label = projectName ? `${projectName} / "${title}"` : `"${title}"`;
    return `${label} (${thread.status})`;
  });
  const moreCount = matches.length - shown.length;
  const list =
    moreCount > 0
      ? `${items.join(", ")}, and ${moreCount} more`
      : items.join(", ");
  const spoken = `Multiple threads match "${cleanDisplayQuery(rawQuery)}": ${list}. Specify which thread you mean.`;
  const refLines = shown.map(
    (thread) =>
      `- ${cleanRefLabel(thread.title)}: threadId=${thread.threadId} projectId=${thread.projectId}`,
  );
  return appendRefs(spoken, refLines);
}

function buildResolvedThread(
  thread: T3ThreadSummary,
  projectNames?: Map<string, string>,
): ResolvedThread {
  return {
    threadId: thread.threadId,
    threadTitle: thread.title,
    projectName: projectNames?.get(thread.projectId),
  };
}

function resolveThreadTier(
  rawQuery: string,
  matches: T3ThreadSummary[],
  projectNames?: Map<string, string>,
): ResolveResult<ResolvedThread> | null {
  if (matches.length === 1 && matches[0]) {
    return {
      ok: true,
      value: buildResolvedThread(matches[0], projectNames),
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      message: formatAmbiguousThreads(rawQuery, matches, projectNames),
    };
  }
  return null;
}

function findExactThreadId(
  threads: T3ThreadSummary[],
  rawQuery: string,
  projectNames?: Map<string, string>,
): ResolveResult<ResolvedThread> | null {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return null;
  }
  const exactId = threads.find((thread) => thread.threadId === trimmed);
  if (!exactId) {
    return null;
  }
  return {
    ok: true,
    value: buildResolvedThread(exactId, projectNames),
  };
}

function matchExactThread(
  threads: T3ThreadSummary[],
  rawQuery: string,
  projectNames?: Map<string, string>,
): ResolveResult<ResolvedThread> | null {
  const normalized = normalizeQuery(rawQuery);
  if (!normalized) {
    return null;
  }

  const exactIdResult = findExactThreadId(threads, rawQuery, projectNames);
  if (exactIdResult) {
    return exactIdResult;
  }

  const exactActive = threads.filter(
    (thread) => !thread.settled && normalizeQuery(thread.title) === normalized,
  );
  const exactActiveResult = resolveThreadTier(
    rawQuery,
    exactActive,
    projectNames,
  );
  if (exactActiveResult) {
    return exactActiveResult;
  }

  const exactSettled = threads.filter(
    (thread) => thread.settled && normalizeQuery(thread.title) === normalized,
  );
  return resolveThreadTier(rawQuery, exactSettled, projectNames);
}

function matchThreadCandidate(
  threads: T3ThreadSummary[],
  rawQuery: string,
  projectNames?: Map<string, string>,
): ResolveResult<ResolvedThread> {
  const normalized = normalizeQuery(rawQuery);
  if (!normalized) {
    return { ok: false, message: "Provide a thread name or threadId." };
  }

  // Rank match quality ahead of activity: exact ID, exact active, exact settled, partial active, partial settled.
  const exactResult = matchExactThread(threads, rawQuery, projectNames);
  if (exactResult) {
    return exactResult;
  }

  const partialActive = threads.filter(
    (thread) => !thread.settled && matchesWholeWords(thread.title, rawQuery),
  );
  const partialActiveResult = resolveThreadTier(
    rawQuery,
    partialActive,
    projectNames,
  );
  if (partialActiveResult) {
    return partialActiveResult;
  }

  const partialSettled = threads.filter(
    (thread) => thread.settled && matchesWholeWords(thread.title, rawQuery),
  );
  const partialSettledResult = resolveThreadTier(
    rawQuery,
    partialSettled,
    projectNames,
  );
  if (partialSettledResult) {
    return partialSettledResult;
  }

  return {
    ok: false,
    message: `No thread matched "${cleanDisplayQuery(rawQuery)}".`,
  };
}

async function loadCompleteThreadCandidates(
  backend: T3BackendClient,
  initial: T3ListThreadsResult,
  options: {
    rawQuery: string;
    filterSource: string;
    projectId?: string;
  },
): Promise<ResolveResult<T3ThreadSummary[]>> {
  if (!isThreadListIncomplete(initial)) {
    return { ok: true, value: initial.threads };
  }

  const filter = pickSafeTitleFilter(options.filterSource);
  if (!filter) {
    return {
      ok: false,
      message: formatCutOffThreadRefusal(options.rawQuery, {
        hasProjectScope: options.projectId !== undefined,
      }),
    };
  }

  const narrowed = await backend.listThreads({
    projectId: options.projectId,
    allProjects: options.projectId ? undefined : true,
    titleContains: filter,
    limit: 100,
  });
  if (isThreadListIncomplete(narrowed)) {
    return {
      ok: false,
      message: formatCutOffThreadRefusal(options.rawQuery, {
        hasProjectScope: options.projectId !== undefined,
      }),
    };
  }
  return { ok: true, value: narrowed.threads };
}

export async function resolveProject(
  backend: T3BackendClient,
  input: { project?: string; projectId?: string },
): Promise<ResolveResult<ResolvedProject>> {
  const directId = input.projectId?.trim();
  if (directId) {
    return { ok: true, value: { projectId: directId } };
  }

  const rawProject = input.project;
  if (!rawProject || normalizeQuery(rawProject).length === 0) {
    return { ok: false, message: "Provide a project name or projectId." };
  }

  const result = await backend.listProjects({ limit: 100 });
  const active = result.projects.filter((project) => project.deletedAt === null);
  const exactId = active.find((project) => project.id === rawProject.trim());
  if (exactId) {
    return {
      ok: true,
      value: {
        projectId: exactId.id,
        projectName: exactId.title,
      },
    };
  }
  if (result.nextCursor !== null) {
    return { ok: false, message: formatCutOffProjectRefusal(rawProject) };
  }

  const outcome = matchProjectCandidate(active, rawProject);
  if (outcome.kind === "unique") {
    return {
      ok: true,
      value: {
        projectId: outcome.project.id,
        projectName: outcome.project.title,
      },
    };
  }
  return { ok: false, message: outcome.message };
}

export async function resolveThread(
  backend: T3BackendClient,
  input: {
    thread?: string;
    threadId?: string;
    project?: string;
    projectId?: string;
  },
): Promise<ResolveResult<ResolvedThread>> {
  const directId = input.threadId?.trim();
  if (directId) {
    return { ok: true, value: { threadId: directId } };
  }

  const rawThread = input.thread?.trim();
  if (!rawThread || normalizeQuery(rawThread).length === 0) {
    return { ok: false, message: "Provide a thread name or threadId." };
  }

  if (input.project !== undefined || input.projectId !== undefined) {
    const resolvedProject = await resolveProject(backend, {
      project: input.project,
      projectId: input.projectId,
    });
    if (!resolvedProject.ok) {
      return resolvedProject;
    }

    const list = await backend.listThreads({
      projectId: resolvedProject.value.projectId,
      limit: 100,
    });
    const projectNames = resolvedProject.value.projectName
      ? new Map([[resolvedProject.value.projectId, resolvedProject.value.projectName]])
      : undefined;
    const firstPageId = findExactThreadId(list.threads, rawThread, projectNames);
    if (firstPageId) {
      return firstPageId;
    }
    const candidates = await loadCompleteThreadCandidates(backend, list, {
      rawQuery: rawThread,
      filterSource: rawThread,
      projectId: resolvedProject.value.projectId,
    });
    if (!candidates.ok) {
      return candidates;
    }
    return matchThreadCandidate(candidates.value, rawThread, projectNames);
  }

  const separatorIndex = rawThread.indexOf(" / ");
  if (separatorIndex > 0) {
    const left = rawThread.slice(0, separatorIndex).trim();
    const right = stripSurroundingQuotes(rawThread.slice(separatorIndex + 3));
    if (normalizeQuery(left).length > 0 && normalizeQuery(right).length > 0) {
      const [projectsResult, threadsResult] = await Promise.all([
        backend.listProjects({ limit: 100 }),
        backend.listThreads({ allProjects: true, limit: 100 }),
      ]);
      const activeProjects = projectsResult.projects.filter(
        (project) => project.deletedAt === null,
      );
      const projectNames = new Map<string, string>(
        activeProjects.map((project) => [project.id, project.title]),
      );
      const firstPageId = findExactThreadId(
        threadsResult.threads,
        rawThread,
        projectNames,
      );
      if (firstPageId) {
        return firstPageId;
      }
      // Narrow on a whitespace-free token from right so both full-title and project-split matches remain in scope.
      const candidates = await loadCompleteThreadCandidates(
        backend,
        threadsResult,
        {
          rawQuery: rawThread,
          filterSource: right,
        },
      );
      if (!candidates.ok) {
        return candidates;
      }
      const exactFullMatch = matchExactThread(
        candidates.value,
        rawThread,
        projectNames,
      );
      if (exactFullMatch) {
        return exactFullMatch;
      }
      const exactProjectId = activeProjects.find(
        (project) => project.id === left,
      );
      if (exactProjectId) {
        const scopedThreads = candidates.value.filter(
          (thread) => thread.projectId === exactProjectId.id,
        );
        return matchThreadCandidate(scopedThreads, right, projectNames);
      }
      if (projectsResult.nextCursor !== null) {
        return { ok: false, message: formatCutOffProjectRefusal(left) };
      }
      const projectOutcome = matchProjectCandidate(activeProjects, left);
      if (projectOutcome.kind === "unique") {
        const scopedThreads = candidates.value.filter(
          (thread) => thread.projectId === projectOutcome.project.id,
        );
        return matchThreadCandidate(scopedThreads, right, projectNames);
      }
      if (projectOutcome.kind === "ambiguous") {
        return { ok: false, message: projectOutcome.message };
      }
      return matchThreadCandidate(candidates.value, rawThread, projectNames);
    }
  }

  const list = await backend.listThreads({ allProjects: true, limit: 100 });
  const firstPageId = findExactThreadId(list.threads, rawThread);
  if (firstPageId) {
    return firstPageId;
  }
  const candidates = await loadCompleteThreadCandidates(backend, list, {
    rawQuery: rawThread,
    filterSource: rawThread,
  });
  if (!candidates.ok) {
    return candidates;
  }
  return matchThreadCandidate(candidates.value, rawThread);
}

export async function resolveLinkedPullRequest(
  backend: T3BackendClient,
  input: { threadId: string; threadTitle?: string },
): Promise<ResolveResult<ResolvedLinkedPullRequest>> {
  const list = await backend.listThreadPullRequests({
    threadId: input.threadId,
    states: ["open"],
  });
  const threadTitle = input.threadTitle
    ? sanitizeSpokenText(input.threadTitle, {
        verbose: false,
        includeIds: false,
        maxLength: 80,
      })
    : "";
  const threadLabel = threadTitle ? `"${threadTitle}"` : "that thread";

  if (list.pullRequests.length === 0 && list.nextCursor === null) {
    return {
      ok: false,
      message: `No open pull request is linked to ${threadLabel}.`,
    };
  }

  const [singlePr] = list.pullRequests;
  if (list.pullRequests.length === 1 && singlePr && list.nextCursor === null) {
    return {
      ok: true,
      value: {
        number: singlePr.number,
        repository: singlePr.repository,
      },
    };
  }

  const shown = list.pullRequests.slice(0, MAX_AMBIGUOUS_CANDIDATES);
  const items = shown.map((pr) => {
    const title = pr.title
      ? sanitizeSpokenText(pr.title, {
          verbose: false,
          includeIds: false,
          maxLength: 80,
        })
      : "";
    return title ? `PR #${pr.number} "${title}"` : `PR #${pr.number}`;
  });
  const refLines = shown.map(
    (pr) => `- pr: number=${pr.number} repository=${pr.repository}`,
  );
  if (list.nextCursor !== null && list.pullRequests.length <= 1) {
    const detail = items[0] ? `, including ${items[0]}` : "";
    const spoken = `More open pull requests exist than could be listed for ${threadLabel}${detail}. Specify a pull request number.`;
    return {
      ok: false,
      message: appendRefs(spoken, refLines),
    };
  }
  const moreCount = list.pullRequests.length - shown.length;
  const prList =
    moreCount > 0
      ? `${items.join(", ")}, and ${moreCount} more`
      : list.nextCursor !== null
        ? `${items.join(", ")}, and more`
        : items.join(", ");
  const spoken = `Multiple open pull requests are linked to ${threadLabel}: ${prList}. Specify a pull request number.`;
  return {
    ok: false,
    message: appendRefs(spoken, refLines),
  };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      const item = items[current];
      if (item !== undefined) {
        results[current] = await fn(item);
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/*
T3 thread list status does not signal pending user questions: live questions
list as running and message-backed questions outlive the run as completed or
cancelled, while waiting means awaited background work. Pending user questions
can only sit on unsettled threads (including delegated child and snoozed
threads), so this lookup pages through all unsettled threads and queries
t3_pending_request per thread.
*/
export async function findPendingQuestions(
  backend: T3BackendClient,
  options: { projectId?: string } = {},
): Promise<PendingQuestionsScanResult> {
  const threads: T3ThreadSummary[] = [];
  const seenThreadIds = new Set<string>();
  let cursor = 0;
  let pagesRead = 0;
  let nextCursor: number | null = 0;

  while (nextCursor !== null && pagesRead < MAX_PENDING_QUESTION_PAGES) {
    const page = await backend.listThreads({
      projectId: options.projectId,
      allProjects: options.projectId ? undefined : true,
      settled: false,
      includeSubagents: true,
      cursor,
      limit: PENDING_QUESTION_PAGE_SIZE,
    });
    pagesRead += 1;
    for (const thread of page.threads) {
      if (seenThreadIds.has(thread.threadId)) {
        continue;
      }
      seenThreadIds.add(thread.threadId);
      threads.push(thread);
    }
    nextCursor = page.nextCursor;
    if (nextCursor === null) {
      break;
    }
    if (nextCursor <= cursor || page.threads.length === 0) {
      break;
    }
    cursor = nextCursor;
  }

  const incomplete = nextCursor !== null;
  const inspected = await mapWithConcurrency(
    threads,
    PENDING_QUESTION_CONCURRENCY,
    async (thread): Promise<ThreadPendingQuestionEntry> => {
      const pending = await backend.listPendingRequests({
        threadId: thread.threadId,
      });
      return { thread, requestIds: pending.requestIds };
    },
  );
  const withQuestions = inspected.filter(
    (entry) => entry.requestIds.length > 0,
  );

  return {
    threads,
    withQuestions,
    incomplete,
  };
}

export async function resolvePendingQuestionTarget(
  backend: T3BackendClient,
  input: {
    threadId?: string;
    thread?: string;
    project?: string;
    requestId?: string;
  },
): Promise<ResolveResult<ResolvedPendingQuestionTarget>> {
  let targetThreadId: string;
  let targetThreadTitle: string | undefined;
  let knownRequestIds: string[] | undefined;

  if (input.threadId !== undefined || input.thread !== undefined) {
    const resolvedThread = await resolveThread(backend, {
      threadId: input.threadId,
      thread: input.thread,
      project: input.project,
    });
    if (!resolvedThread.ok) {
      return resolvedThread;
    }
    targetThreadId = resolvedThread.value.threadId;
    targetThreadTitle = resolvedThread.value.threadTitle;
  } else {
    let scopedProjectId: string | undefined;
    if (input.project !== undefined) {
      const resolvedProject = await resolveProject(backend, {
        project: input.project,
      });
      if (!resolvedProject.ok) {
        return resolvedProject;
      }
      scopedProjectId = resolvedProject.value.projectId;
    }

    const scan = await findPendingQuestions(backend, {
      projectId: scopedProjectId,
    });
    const { withQuestions } = scan;

    if (scan.incomplete) {
      if (withQuestions.length === 0) {
        return {
          ok: false,
          message:
            "Too many threads are open to pick one automatically. Specify which thread to answer.",
        };
      }
      const shown = withQuestions.slice(0, MAX_AMBIGUOUS_CANDIDATES);
      const refLines = shown.map(
        ({ thread, requestIds }) =>
          `- ${cleanRefLabel(thread.title)}: threadId=${thread.threadId} requestIds=[${requestIds.join(", ")}]`,
      );
      const titles = shown.map(({ thread }) => {
        const title =
          sanitizeSpokenText(thread.title, {
            verbose: false,
            includeIds: false,
            maxLength: 80,
          }) || thread.title;
        return `"${title}"`;
      });
      const moreCount = withQuestions.length - shown.length;
      const listText =
        moreCount > 0
          ? `${titles.join(", ")}, and ${moreCount} more`
          : titles.join(", ");
      const foundText =
        withQuestions.length === 1
          ? `found a question on ${listText}`
          : `found questions on ${listText}`;
      const spoken = `Too many threads are open to pick one automatically; checked ${scan.threads.length} and ${foundText}. Specify which thread to answer.`;
      return { ok: false, message: appendRefs(spoken, refLines) };
    }

    if (withQuestions.length === 0) {
      if (scan.threads.length > 0) {
        return {
          ok: false,
          message:
            "No pending questions found. Permission approvals must be handled in the T3 Code app.",
        };
      }
      return {
        ok: false,
        message: "No threads have a pending question.",
      };
    }

    if (withQuestions.length > 1) {
      const shown = withQuestions.slice(0, MAX_AMBIGUOUS_CANDIDATES);
      const titles = shown.map(({ thread }) => {
        const title =
          sanitizeSpokenText(thread.title, {
            verbose: false,
            includeIds: false,
            maxLength: 80,
          }) || thread.title;
        return `"${title}"`;
      });
      const moreCount = withQuestions.length - shown.length;
      const listText =
        moreCount > 0
          ? `${titles.join(", ")}, and ${moreCount} more`
          : titles.join(", ");
      const spoken = `Multiple threads have pending questions: ${listText}. Specify which thread to answer.`;
      const refLines = shown.map(
        ({ thread, requestIds }) =>
          `- ${cleanRefLabel(thread.title)}: threadId=${thread.threadId} requestIds=[${requestIds.join(", ")}]`,
      );
      return { ok: false, message: appendRefs(spoken, refLines) };
    }

    const [only] = withQuestions;
    if (!only) {
      return { ok: false, message: "No threads have a pending question." };
    }
    targetThreadId = only.thread.threadId;
    targetThreadTitle = only.thread.title;
    knownRequestIds = only.requestIds;
  }

  const directRequestId = input.requestId?.trim();
  if (directRequestId) {
    return {
      ok: true,
      value: {
        threadId: targetThreadId,
        threadTitle: targetThreadTitle,
        requestId: directRequestId,
      },
    };
  }

  const requestIds =
    knownRequestIds ??
    (await backend.listPendingRequests({ threadId: targetThreadId })).requestIds;

  const cleanTitle = targetThreadTitle
    ? sanitizeSpokenText(targetThreadTitle, {
        verbose: false,
        includeIds: false,
        maxLength: 80,
      })
    : "";

  if (requestIds.length === 0) {
    const targetLabel = cleanTitle ? `"${cleanTitle}"` : "that thread";
    return {
      ok: false,
      message: `No pending questions found on ${targetLabel}. Permission approvals must be handled in the T3 Code app.`,
    };
  }

  const [singleRequestId] = requestIds;
  if (requestIds.length === 1 && singleRequestId) {
    return {
      ok: true,
      value: {
        threadId: targetThreadId,
        threadTitle: targetThreadTitle,
        requestId: singleRequestId,
      },
    };
  }

  const shownIds = requestIds.slice(0, MAX_AMBIGUOUS_CANDIDATES);
  const details = await Promise.all(
    shownIds.map(async (reqId) => {
      try {
        return await backend.readPendingRequest({
          threadId: targetThreadId,
          requestId: reqId,
        });
      } catch {
        return null;
      }
    }),
  );

  const spokenItems = shownIds.map((_reqId, index) => {
    const firstQuestion = details[index]?.questions[0]?.question;
    if (firstQuestion) {
      const prompt = sanitizeSpokenText(firstQuestion, {
        verbose: false,
        includeIds: false,
        maxLength: 80,
      });
      if (prompt) {
        return `${index + 1}. "${prompt}"`;
      }
    }
    return `${index + 1}. pending question ${index + 1}`;
  });
  const moreCount = requestIds.length - shownIds.length;
  const listText =
    moreCount > 0
      ? `${spokenItems.join(", ")}, and ${moreCount} more`
      : spokenItems.join(", ");
  const targetLabel = cleanTitle ? `"${cleanTitle}"` : "that thread";
  const spoken = `Multiple pending questions are waiting on ${targetLabel}: ${listText}. Specify which request to answer.`;
  const refLines = shownIds.map((reqId, index) => {
    const firstQuestion = details[index]?.questions[0]?.question;
    const label = firstQuestion ? cleanRefLabel(firstQuestion) : "request";
    return `- ${label}: threadId=${targetThreadId} requestId=${reqId}`;
  });
  return {
    ok: false,
    message: appendRefs(spoken, refLines),
  };
}

function formatNumberedOptions(
  entries: Array<{ index: number; label: string }>,
): string {
  return entries
    .map((entry) => {
      const spoken =
        sanitizeSpokenText(entry.label, {
          verbose: false,
          includeIds: false,
          maxLength: 80,
        }) || entry.label.trim();
      return `${entry.index}. ${spoken}`;
    })
    .join(", ");
}

function buildSelectedOptionResult(
  questionId: string,
  question: T3PendingQuestion,
  opt: T3PendingQuestionOption,
): ResolveResult<ResolvedQuestionAnswer> {
  const optionValue = opt.value ?? opt.label.trim();
  const submittedValue =
    question.multiSelect === true ? [optionValue] : optionValue;
  return {
    ok: true,
    value: {
      answers: { [questionId]: submittedValue },
      questionText: question.question,
      submittedDisplay: opt.label.trim(),
    },
  };
}

function parseOptionIndex(
  normalized: string,
): { index: number; explicitOrOrdinal: boolean } | null {
  const explicitMatch = normalized.match(EXPLICIT_OPTION_INDEX_RE);
  if (explicitMatch?.[1]) {
    return {
      index: Number.parseInt(explicitMatch[1], 10),
      explicitOrOrdinal: true,
    };
  }

  const bareMatch = normalized.match(BARE_OPTION_INDEX_RE);
  if (bareMatch?.[1]) {
    return {
      index: Number.parseInt(bareMatch[1], 10),
      explicitOrOrdinal: false,
    };
  }

  const ordinalMatch = normalized.match(ORDINAL_OPTION_RE);
  const ordinalWord = ordinalMatch?.[1]?.toLowerCase();
  if (ordinalWord && ORDINAL_TO_INDEX[ordinalWord] !== undefined) {
    return {
      index: ORDINAL_TO_INDEX[ordinalWord],
      explicitOrOrdinal: true,
    };
  }

  return null;
}

export function resolveQuestionAnswer(
  pending: T3PendingRequestReadResult,
  rawAnswer: string,
  context: { threadId: string; threadTitle?: string },
): ResolveResult<ResolvedQuestionAnswer> {
  if (pending.questions.length === 0) {
    return { ok: false, message: "Pending request has no questions to answer." };
  }

  if (pending.questions.length > 1) {
    const cleanTitle = context.threadTitle
      ? sanitizeSpokenText(context.threadTitle, {
          verbose: false,
          includeIds: false,
          maxLength: 80,
        })
      : "";
    const threadSuffix = cleanTitle ? ` on "${cleanTitle}"` : "";
    const lines = [
      `${pending.questions.length} questions are waiting${threadSuffix}. Pass answers keyed by each question ID:`,
    ];
    for (const [index, question] of pending.questions.entries()) {
      const prompt = sanitizeSpokenText(question.question, {
        verbose: false,
        includeIds: false,
        maxLength: 120,
      });
      const options = question.options ?? [];
      const optList =
        options.length > 0
          ? ` (options: ${formatNumberedOptions(
              options.map((opt, optIdx) => ({
                index: optIdx + 1,
                label: opt.label,
              })),
            )})`
          : "";
      lines.push(`${index + 1}. "${prompt}"${optList}`);
    }
    const refLines = pending.questions.map((question) =>
      formatQuestionRefLine(context.threadId, pending.requestId, question),
    );
    return {
      ok: false,
      message: appendRefs(lines.join("\n"), refLines),
    };
  }

  const [q] = pending.questions;
  if (!q || !q.id?.trim()) {
    return {
      ok: false,
      message: "Pending question is missing a question ID.",
    };
  }
  const questionId = q.id;
  const trimmed = rawAnswer.trim();
  const normalized = normalizeQuery(trimmed);
  if (!normalized) {
    return { ok: false, message: "Provide a non-empty answer." };
  }

  const options = q.options ?? [];
  const allNumberedOptions = formatNumberedOptions(
    options.map((opt, idx) => ({ index: idx + 1, label: opt.label })),
  );

  // Match exact label or value before numeric index so numeric option labels take precedence.
  const exactMatches = options
    .map((opt, idx) => ({ opt, index: idx + 1 }))
    .filter(({ opt }) => {
      if (normalizeQuery(opt.label) === normalized) {
        return true;
      }
      return (
        typeof opt.value === "string" &&
        normalizeQuery(opt.value) === normalized
      );
    });
  if (exactMatches.length === 1 && exactMatches[0]) {
    return buildSelectedOptionResult(questionId, q, exactMatches[0].opt);
  }
  if (exactMatches.length > 1) {
    const matchedList = formatNumberedOptions(
      exactMatches.map(({ opt, index }) => ({ index, label: opt.label })),
    );
    return {
      ok: false,
      message: `Multiple options match "${cleanDisplayQuery(trimmed)}": ${matchedList}. Specify which option to choose.`,
    };
  }

  if (options.length > 0) {
    const parsed = parseOptionIndex(normalized);
    if (parsed !== null) {
      if (parsed.index >= 1 && parsed.index <= options.length) {
        const selected = options[parsed.index - 1];
        if (selected) {
          return buildSelectedOptionResult(questionId, q, selected);
        }
      } else if (parsed.explicitOrOrdinal || q.allowCustomAnswer === false) {
        return {
          ok: false,
          message: `Option ${parsed.index} is out of range. Choose one of the listed options: ${allNumberedOptions}.`,
        };
      }
    }

    const partialMatches = options
      .map((opt, idx) => ({ opt, index: idx + 1 }))
      .filter(({ opt }) => matchesWholeWords(opt.label, trimmed));
    if (partialMatches.length === 1 && partialMatches[0]) {
      return buildSelectedOptionResult(questionId, q, partialMatches[0].opt);
    }
    if (partialMatches.length > 1) {
      const matchedList = formatNumberedOptions(
        partialMatches.map(({ opt, index }) => ({
          index,
          label: opt.label,
        })),
      );
      return {
        ok: false,
        message: `Multiple options match "${cleanDisplayQuery(trimmed)}": ${matchedList}. Specify which option to choose.`,
      };
    }

    if (q.allowCustomAnswer === false) {
      return {
        ok: false,
        message: `Choose one of the listed options: ${allNumberedOptions}.`,
      };
    }
  }

  return {
    ok: true,
    value: {
      answers: { [questionId]: trimmed },
      questionText: q.question,
      submittedDisplay: trimmed,
    },
  };
}
