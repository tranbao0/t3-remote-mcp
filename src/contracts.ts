import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { RequestHandler, Router } from "express";

export type { OAuthTokenVerifier };

export interface StoredConfig {
  publicOrigin: string;
  listenHost?: string;
  listenPort?: number;
  t3McpUrl?: string;
  t3AdminToken?: string;
  t3McpToken?: string;
  ownerSecretHash: string;
  accessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
}

export interface AppConfig {
  configDir: string;
  publicOrigin: string;
  resourceUrl: string;
  listenHost: string;
  listenPort: number;
  t3McpUrl: string;
  t3AdminToken?: string;
  t3McpToken?: string;
  ownerSecretHash: string;
  matchesOwnerSecretHash?: (hash: string) => boolean;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  authRateLimitMaxAttempts: number;
  authRateLimitWindowMs: number;
}

export interface OAuthServerModule {
  readonly router: Router;
  readonly verifier: OAuthTokenVerifier;
  close(): Promise<void>;
}

export interface T3CredentialProvider {
  getToken(): Promise<string>;
  invalidateAndRefresh(): Promise<string | null>;
  close(): Promise<void>;
}

export type T3RuntimeMode =
  | "approval-required"
  | "auto-accept-edits"
  | "auto"
  | "full-access";

export type T3InteractionMode = "default" | "plan";

export interface T3Project {
  id: string;
  title: string;
  workspaceRoot: string;
  pinnedAt?: string | null;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface T3ListProjectsResult {
  projects: T3Project[];
  nextCursor: number | null;
}

export type T3ThreadStatus =
  | "idle"
  | "preparing"
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back";

export interface T3ThreadSummary {
  threadId: string;
  projectId: string;
  title: string;
  link?: string | null;
  status: T3ThreadStatus;
  latestRunId: string | null;
  model: string;
  runtimeMode: string;
  interactionMode: string;
  pullRequestCount?: number | null;
  openPullRequestCount?: number | null;
  settled: boolean;
  settledAt: string | null;
  snoozed: boolean;
  snoozedUntil: string | null;
  pinned?: boolean | null;
  blockedOnThreadWait?: boolean | null;
  parentThreadId: string | null;
  relationshipToParent?: "fork" | "subagent" | null;
  itemCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface T3ListThreadsResult {
  projectId: string | null;
  currentThreadId: string | null;
  threads: T3ThreadSummary[];
  nextCursor: number | null;
  total: number;
}

export interface T3ThreadItem {
  position: number;
  itemId: string;
  runId: string | null;
  createdBy: string | null;
  type: string;
  status: string;
  title: string | null;
  text: string | null;
  textTruncated: boolean;
  updatedAt: string;
}

export interface T3ThreadRun {
  runId: string;
  ordinal: number;
  status: T3ThreadStatus;
  model: string;
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface T3ThreadDetail {
  thread: T3ThreadSummary & {
    activeRunId: string | null;
    branch: string | null;
    worktreePath: string | null;
    runCount: number;
    pendingRequestCount: number;
    archived: boolean;
  };
  recentRuns: T3ThreadRun[];
  items: T3ThreadItem[];
  nextPosition: number | null;
  hasMore: boolean;
  earlierPosition: number | null;
}

export interface T3PendingQuestionOption {
  label: string;
  description?: string;
  value?: string;
}

export interface T3PendingQuestion {
  id?: string;
  header?: string;
  question: string;
  options?: T3PendingQuestionOption[];
  multiSelect?: boolean;
  allowCustomAnswer?: boolean;
}

export interface T3PendingRequestListResult {
  requestIds: string[];
}

export interface T3PendingRequestReadResult {
  requestId: string;
  questions: T3PendingQuestion[];
}

export interface T3PendingRequestRespondResult {
  sequence: number;
}

export type T3PullRequestState = "open" | "closed" | "merged";

export interface T3PullRequestStack {
  kind: string;
  position: number;
  size: number;
}

export interface T3PullRequestEntry {
  host: string;
  repository: string;
  number: number;
  url: string;
  source: string;
  watching: boolean;
  state: T3PullRequestState | null;
  title: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  isDraft: boolean | null;
  stack: T3PullRequestStack | null;
}

export interface T3ListPullRequestsResult {
  pullRequests: T3PullRequestEntry[];
  chains: Array<{ kind: string; numbers: number[] }>;
  nextCursor: string | null;
}

export interface T3PullRequestCheckRun {
  name: string;
  status: string;
  description: string | null;
  url: string | null;
  required?: boolean | null;
}

export interface T3PullRequestDetail {
  host: string;
  repository: string;
  number: number;
  url: string;
  title: string;
  state: T3PullRequestState;
  isDraft: boolean;
  author: string | null;
  headBranch: string;
  baseBranch: string;
  headSha: string | null;
  mergeability: string;
  behindBy: number | null;
  autoMergeEnabled: boolean | null;
  checks: {
    passed: number;
    pending: number;
    failed: string[];
    incomplete?: boolean | null;
  };
  unresolvedThreads: number;
  body?: string | null;
  checkRuns?: T3PullRequestCheckRun[] | null;
}

export interface T3CiLogEntry {
  name: string;
  url: string | null;
  log: string | null;
  truncated: boolean;
  detail: string | null;
}

export interface T3CiLogsResult {
  host: string;
  repository: string;
  number: number;
  url: string;
  checks: T3CiLogEntry[];
}

export interface T3CiRerunEntry {
  name: string;
  rerun: boolean;
  detail: string | null;
}

export interface T3CiRerunResult {
  host: string;
  repository: string;
  number: number;
  url: string;
  checks: T3CiRerunEntry[];
}

export interface T3PullRequestWatchResult {
  host: string;
  repository: string;
  number: number;
  url: string;
  watching: boolean;
  wasWatching: boolean;
  state?: "merged" | "closed" | null;
  checksState?: "passing" | "failing" | "pending" | null;
  next?: string | null;
}

export interface T3PullRequestCommentResult {
  host: string;
  repository: string;
  number: number;
  url: string;
  replied: boolean;
  resolved: boolean | null;
}

export type T3PullRequestMergeMethod = "squash" | "merge" | "rebase";

export interface T3PullRequestMergeResult {
  host: string;
  repository: string;
  number: number;
  url: string;
  state: T3PullRequestState;
}

export type T3SendMode = "auto" | "queue" | "steer" | "restart";

export type T3OrganizeAction =
  | "pin"
  | "unpin"
  | "snooze"
  | "unsnooze"
  | "settle"
  | "unsettle"
  | "archive"
  | "unarchive"
  | "mark_unread"
  | "flag_needs_reply"
  | "dismiss_needs_reply";

export type T3PrSafeAction = "rerun_ci" | "watch" | "unwatch" | "comment";

export interface T3SendMessageResult {
  threadId: string;
  link?: string | null;
  messageId: string;
  runId: string;
  taskId?: string | null;
  status: T3ThreadStatus;
  delivery: "started" | "queued" | "steered" | "restarted";
}

export interface T3WorkspaceStrategy {
  type: "root" | "existing_worktree" | "worktree";
  branch?: string;
  worktreePath?: string;
  baseRef?: string;
  startFromOrigin?: boolean;
}

export interface T3ModelSelection {
  provider?: string;
  instanceId?: string;
  model: string;
  options?: Record<string, unknown>;
}

export interface T3LaunchThreadResult {
  threadId: string;
  link?: string | null;
  projectId: string;
  runId: string | null;
  status: T3ThreadStatus | null;
}

export interface T3InterruptThreadResult {
  threadId: string;
  runId: string | null;
  status: string;
}

export type T3OrganizeThreadResult = Record<string, unknown>;

export interface T3PingResult {
  ok: true;
  serverName?: string;
  serverVersion?: string;
}

export interface T3BackendClient {
  listProjects(input?: {
    cursor?: number;
    limit?: number;
  }): Promise<T3ListProjectsResult>;
  listThreads(input?: {
    projectId?: string;
    allProjects?: boolean;
    statuses?: T3ThreadStatus[];
    titleContains?: string;
    settled?: boolean;
    snoozed?: boolean;
    includeSubagents?: boolean;
    cursor?: number;
    limit?: number;
  }): Promise<T3ListThreadsResult>;
  readThread(input: {
    threadId: string;
    view?: "messages" | "activity";
    afterPosition?: number;
    beforePosition?: number;
    limit?: number;
    runLimit?: number;
    maxCharsPerItem?: number;
  }): Promise<T3ThreadDetail>;
  listPendingRequests(input: {
    threadId: string;
  }): Promise<T3PendingRequestListResult>;
  readPendingRequest(input: {
    threadId: string;
    requestId: string;
  }): Promise<T3PendingRequestReadResult>;
  respondPendingRequest(input: {
    threadId: string;
    requestId: string;
    answers: Record<string, unknown>;
  }): Promise<T3PendingRequestRespondResult>;
  sendMessage(input: {
    threadId: string;
    message: string;
    mode?: T3SendMode;
    freshContext?: boolean;
    clientRequestId?: string;
  }): Promise<T3SendMessageResult>;
  launchThread(input: {
    projectId?: string;
    scratch?: boolean;
    title: string;
    generateTitle?: boolean;
    message?: string;
    workspaceStrategy?: T3WorkspaceStrategy;
    modelSelection?: T3ModelSelection;
    runtimeMode?: T3RuntimeMode;
    interactionMode?: T3InteractionMode;
    clientRequestId?: string;
  }): Promise<T3LaunchThreadResult>;
  interruptThread(input: {
    threadId: string;
    runId?: string;
    reason?: string;
    stop?: boolean;
    clientRequestId?: string;
  }): Promise<T3InterruptThreadResult>;
  organizeThread(input: {
    threadId: string;
    action: T3OrganizeAction;
    snoozedUntil?: string;
    note?: string;
  }): Promise<T3OrganizeThreadResult>;
  listThreadPullRequests(input: {
    threadId: string;
    states?: T3PullRequestState[];
    cursor?: string;
  }): Promise<T3ListPullRequestsResult>;
  readPullRequest(input: {
    number?: number;
    repository?: string;
    include?: Array<"body" | "checks" | "threads" | "comments" | "diff">;
    includeResolved?: boolean;
    cursor?: string;
  }): Promise<T3PullRequestDetail>;
  readCiLogs(input: {
    number?: number;
    repository?: string;
    check?: string;
    tailLines?: number;
  }): Promise<T3CiLogsResult>;
  rerunCi(input: {
    number?: number;
    repository?: string;
    check?: string;
  }): Promise<T3CiRerunResult>;
  watchPullRequest(input: {
    threadId?: string;
    url?: string;
    repository?: string;
    number?: number;
    host?: string;
    until?: "checks" | "merged";
  }): Promise<T3PullRequestWatchResult>;
  unwatchPullRequest(input: {
    threadId?: string;
    url?: string;
    repository?: string;
    number?: number;
    host?: string;
  }): Promise<T3PullRequestWatchResult>;
  commentPullRequest(input: {
    number?: number;
    repository?: string;
    reviewThreadId?: string;
    body?: string;
    resolved?: boolean;
  }): Promise<T3PullRequestCommentResult>;
  mergePullRequest(input: {
    number?: number;
    repository?: string;
    expectedHeadSha: string;
    method?: T3PullRequestMergeMethod;
  }): Promise<T3PullRequestMergeResult>;
  ping(): Promise<T3PingResult>;
  close(): Promise<void>;
}

export interface McpBridgeModule {
  handleRequest: RequestHandler;
  close(): Promise<void>;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<CommandResult>;

export interface StartServerOptions {
  configDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface RunningBridgeServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

export type StartServerFn = (
  options?: StartServerOptions,
) => Promise<RunningBridgeServer>;
