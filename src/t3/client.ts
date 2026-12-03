import type {
  T3BackendClient,
  T3CiLogsResult,
  T3CiRerunResult,
  T3CredentialProvider,
  T3InterruptThreadResult,
  T3LaunchThreadResult,
  T3ListProjectsResult,
  T3ListPullRequestsResult,
  T3ListThreadsResult,
  T3OrganizeThreadResult,
  T3PendingRequestListResult,
  T3PendingRequestReadResult,
  T3PendingRequestRespondResult,
  T3PingResult,
  T3PullRequestCommentResult,
  T3PullRequestDetail,
  T3PullRequestMergeMethod,
  T3PullRequestMergeResult,
  T3PullRequestWatchResult,
  T3SendMessageResult,
  T3ThreadDetail,
} from "../contracts.js";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const CLIENT_INFO = {
  name: "t3-remote-mcp",
  version: "0.1.0",
};

export interface T3McpClientOptions {
  t3McpUrl: string;
  credentials: T3CredentialProvider;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

class T3McpError extends Error {
  readonly status?: number;
  readonly code?: string | number;

  constructor(message: string, options?: { status?: number; code?: string | number }) {
    super(message);
    this.name = "T3McpError";
    this.status = options?.status;
    this.code = options?.code;
  }
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
}

interface ToolCallEnvelope {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

interface RetryState {
  authRetried: boolean;
  sessionRetried: boolean;
}

function stripUndefined(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

function isSessionErrorMessage(message: string): boolean {
  return /session/i.test(message) && /(not found|expired|invalid|missing)/i.test(message);
}

function parseSseJsonRpc(bodyText: string): JsonRpcResponse {
  const dataLines: string[] = [];
  const messages: JsonRpcResponse[] = [];

  for (const line of bodyText.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    } else if (line.trim() === "" && dataLines.length > 0) {
      const joined = dataLines.join("\n").trim();
      dataLines.length = 0;
      if (joined && joined !== "[DONE]") {
        messages.push(JSON.parse(joined) as JsonRpcResponse);
      }
    }
  }

  if (dataLines.length > 0) {
    const joined = dataLines.join("\n").trim();
    if (joined && joined !== "[DONE]") {
      messages.push(JSON.parse(joined) as JsonRpcResponse);
    }
  }

  const withResultOrError = messages.find(
    (msg) => msg.result !== undefined || msg.error !== undefined,
  );
  if (!withResultOrError) {
    throw new T3McpError("T3 MCP stream ended without a JSON-RPC response.");
  }
  return withResultOrError;
}

function extractToolErrorDetails(envelope: ToolCallEnvelope): {
  code?: string;
  message: string;
} {
  const rawText = (envelope.content ?? [])
    .filter((entry) => entry.type === "text" && typeof entry.text === "string")
    .map((entry) => entry.text as string)
    .join("\n")
    .trim();

  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as {
        code?: unknown;
        message?: unknown;
        error?: unknown;
      };
      if (typeof parsed.message === "string" && parsed.message.length > 0) {
        return {
          code: typeof parsed.code === "string" ? parsed.code : undefined,
          message: parsed.message,
        };
      }
      if (typeof parsed.error === "string" && parsed.error.length > 0) {
        return {
          code: typeof parsed.code === "string" ? parsed.code : undefined,
          message: parsed.error,
        };
      }
    } catch {
      // Plain text error body.
    }
    return { message: rawText };
  }

  return { message: "T3 Code tool call failed." };
}

function extractStructuredResult<T>(envelope: ToolCallEnvelope): T {
  if (envelope.structuredContent !== undefined) {
    return envelope.structuredContent as T;
  }

  const textEntry = (envelope.content ?? []).find(
    (entry) => entry.type === "text" && typeof entry.text === "string",
  );
  if (textEntry?.text) {
    return JSON.parse(textEntry.text) as T;
  }

  throw new T3McpError("T3 Code returned an empty tool response.");
}

export class T3McpClient implements T3BackendClient {
  private readonly t3McpUrl: string;
  private readonly credentials: T3CredentialProvider;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  private sessionId: string | null = null;
  private serverInfo: { name?: string; version?: string } | null = null;
  private initPromise: Promise<void> | null = null;
  private requestSeq = 0;
  private readonly activeControllers = new Set<AbortController>();
  private closed = false;

  constructor(options: T3McpClientOptions) {
    this.t3McpUrl = options.t3McpUrl;
    this.credentials = options.credentials;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async ping(): Promise<T3PingResult> {
    const retryState: RetryState = { authRetried: false, sessionRetried: false };
    await this.ensureSession(retryState);
    return {
      ok: true,
      ...(this.serverInfo?.name ? { serverName: this.serverInfo.name } : {}),
      ...(this.serverInfo?.version ? { serverVersion: this.serverInfo.version } : {}),
    };
  }

  async listProjects(input?: {
    cursor?: number;
    limit?: number;
  }): Promise<T3ListProjectsResult> {
    return this.callTool<T3ListProjectsResult>(
      "t3_project_list",
      stripUndefined({
        cursor: input?.cursor,
        limit: input?.limit,
      }),
    );
  }

  async listThreads(input?: {
    projectId?: string;
    allProjects?: boolean;
    statuses?: Array<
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
      | "rolled_back"
    >;
    titleContains?: string;
    settled?: boolean;
    snoozed?: boolean;
    includeSubagents?: boolean;
    cursor?: number;
    limit?: number;
  }): Promise<T3ListThreadsResult> {
    // Outside a thread, T3 requires either projectId or allProjects: true.
    const allProjects =
      input?.allProjects !== undefined
        ? input.allProjects
        : input?.projectId
          ? undefined
          : true;

    return this.callTool<T3ListThreadsResult>(
      "t3_thread_list",
      stripUndefined({
        projectId: input?.projectId,
        allProjects,
        statuses: input?.statuses,
        titleContains: input?.titleContains,
        settled: input?.settled,
        snoozed: input?.snoozed,
        includeSubagents: input?.includeSubagents,
        cursor: input?.cursor,
        limit: input?.limit,
      }),
    );
  }

  async readThread(input: {
    threadId: string;
    view?: "messages" | "activity";
    afterPosition?: number;
    beforePosition?: number;
    limit?: number;
    runLimit?: number;
    maxCharsPerItem?: number;
  }): Promise<T3ThreadDetail> {
    return this.callTool<T3ThreadDetail>(
      "t3_thread_read",
      stripUndefined({ ...input }),
    );
  }

  async listPendingRequests(input: {
    threadId: string;
  }): Promise<T3PendingRequestListResult> {
    return this.callTool<T3PendingRequestListResult>("t3_pending_request", {
      action: "list",
      threadId: input.threadId,
    });
  }

  async readPendingRequest(input: {
    threadId: string;
    requestId: string;
  }): Promise<T3PendingRequestReadResult> {
    return this.callTool<T3PendingRequestReadResult>("t3_pending_request", {
      action: "read",
      threadId: input.threadId,
      requestId: input.requestId,
    });
  }

  async respondPendingRequest(input: {
    threadId: string;
    requestId: string;
    answers: Record<string, unknown>;
  }): Promise<T3PendingRequestRespondResult> {
    return this.callTool<T3PendingRequestRespondResult>("t3_pending_request", {
      action: "respond",
      threadId: input.threadId,
      requestId: input.requestId,
      answers: input.answers,
    });
  }

  async sendMessage(input: {
    threadId: string;
    message: string;
    mode?: "auto" | "queue" | "steer" | "restart";
    freshContext?: boolean;
    clientRequestId?: string;
  }): Promise<T3SendMessageResult> {
    return this.callTool<T3SendMessageResult>(
      "t3_thread_send",
      stripUndefined({ ...input }),
    );
  }

  async launchThread(input: {
    projectId?: string;
    scratch?: boolean;
    title: string;
    generateTitle?: boolean;
    message?: string;
    workspaceStrategy?: {
      type: "root" | "existing_worktree" | "worktree";
      branch?: string;
      worktreePath?: string;
      baseRef?: string;
      startFromOrigin?: boolean;
    };
    modelSelection?: {
      provider?: string;
      instanceId?: string;
      model: string;
      options?: Record<string, unknown>;
    };
    runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
    interactionMode?: "default" | "plan";
    clientRequestId?: string;
  }): Promise<T3LaunchThreadResult> {
    return this.callTool<T3LaunchThreadResult>(
      "t3_thread_launch",
      stripUndefined({ ...input }),
    );
  }

  async interruptThread(input: {
    threadId: string;
    runId?: string;
    reason?: string;
    stop?: boolean;
    clientRequestId?: string;
  }): Promise<T3InterruptThreadResult> {
    return this.callTool<T3InterruptThreadResult>(
      "t3_thread_interrupt",
      stripUndefined({ ...input }),
    );
  }

  async organizeThread(input: {
    threadId: string;
    action:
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
    snoozedUntil?: string;
    note?: string;
  }): Promise<T3OrganizeThreadResult> {
    return this.callTool<T3OrganizeThreadResult>(
      "t3_thread_organize",
      stripUndefined({ ...input }),
    );
  }

  async listThreadPullRequests(input: {
    threadId: string;
    states?: Array<"open" | "closed" | "merged">;
    cursor?: string;
  }): Promise<T3ListPullRequestsResult> {
    return this.callTool<T3ListPullRequestsResult>(
      "list_thread_pull_requests",
      stripUndefined({ ...input }),
    );
  }

  async readPullRequest(input: {
    number?: number;
    repository?: string;
    include?: Array<"body" | "checks" | "threads" | "comments" | "diff">;
    includeResolved?: boolean;
    cursor?: string;
  }): Promise<T3PullRequestDetail> {
    return this.callTool<T3PullRequestDetail>(
      "pull_request_read",
      stripUndefined({ ...input }),
    );
  }

  async readCiLogs(input: {
    number?: number;
    repository?: string;
    check?: string;
    tailLines?: number;
  }): Promise<T3CiLogsResult> {
    return this.callTool<T3CiLogsResult>(
      "ci_logs",
      stripUndefined({ ...input }),
    );
  }

  async rerunCi(input: {
    number?: number;
    repository?: string;
    check?: string;
  }): Promise<T3CiRerunResult> {
    return this.callTool<T3CiRerunResult>(
      "ci_rerun",
      stripUndefined({ ...input }),
    );
  }

  async watchPullRequest(input: {
    threadId?: string;
    url?: string;
    repository?: string;
    number?: number;
    host?: string;
    until?: "checks" | "merged";
  }): Promise<T3PullRequestWatchResult> {
    return this.callTool<T3PullRequestWatchResult>(
      "watch_pull_request",
      stripUndefined({ ...input }),
    );
  }

  async unwatchPullRequest(input: {
    threadId?: string;
    url?: string;
    repository?: string;
    number?: number;
    host?: string;
  }): Promise<T3PullRequestWatchResult> {
    return this.callTool<T3PullRequestWatchResult>(
      "unwatch_pull_request",
      stripUndefined({ ...input }),
    );
  }

  async commentPullRequest(input: {
    number?: number;
    repository?: string;
    reviewThreadId?: string;
    body?: string;
    resolved?: boolean;
  }): Promise<T3PullRequestCommentResult> {
    return this.callTool<T3PullRequestCommentResult>(
      "pull_request_respond",
      stripUndefined({ ...input }),
    );
  }

  async mergePullRequest(input: {
    number?: number;
    repository?: string;
    expectedHeadSha: string;
    method?: T3PullRequestMergeMethod;
  }): Promise<T3PullRequestMergeResult> {
    return this.callTool<T3PullRequestMergeResult>(
      "pull_request_merge",
      stripUndefined({ ...input }),
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    this.sessionId = null;
    this.serverInfo = null;
    this.initPromise = null;
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
  }

  private async callTool<T>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    if (this.closed) {
      throw new T3McpError("T3 MCP client is closed.");
    }

    const retryState: RetryState = { authRetried: false, sessionRetried: false };
    const result = await this.executeToolCall(name, args, retryState);
    const envelope = result as ToolCallEnvelope;

    if (envelope.isError) {
      const { code, message } = extractToolErrorDetails(envelope);
      throw new T3McpError(message, { code });
    }

    return extractStructuredResult<T>(envelope);
  }

  private async executeToolCall(
    name: string,
    args: Record<string, unknown>,
    retryState: RetryState,
  ): Promise<unknown> {
    await this.ensureSession(retryState);

    let token = await this.credentials.getToken();

    // Bounded loop: at most 1 auth retry + 1 session retry.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await this.postRpc(
        {
          jsonrpc: "2.0",
          id: ++this.requestSeq,
          method: "tools/call",
          params: {
            name,
            arguments: args,
          },
        },
        token,
        this.sessionId,
      );

      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        if (!retryState.authRetried) {
          retryState.authRetried = true;
          const refreshed = await this.credentials.invalidateAndRefresh();
          if (refreshed) {
            token = refreshed;
            continue;
          }
        }
        throw new T3McpError(
          "T3 Code rejected the MCP credential with HTTP 401.",
          { status: 401, code: "invalid_mcp_credential" },
        );
      }

      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        if (!retryState.sessionRetried) {
          retryState.sessionRetried = true;
          this.sessionId = null;
          await this.ensureSession(retryState);
          token = await this.credentials.getToken();
          continue;
        }
        throw new T3McpError(
          "T3 Code MCP session was rejected with HTTP 404 after re-initializing.",
          { status: 404, code: "session_not_found" },
        );
      }

      if (!response.ok) {
        const text = await response.text().catch(() => response.statusText);
        throw new T3McpError(
          `T3 Code MCP request failed with HTTP ${response.status}: ${text.slice(0, 200)}`,
          { status: response.status },
        );
      }

      const rpc = await this.parseRpcResponse(response);
      if (rpc.error) {
        const errMessage = rpc.error.message ?? "T3 Code JSON-RPC error.";
        if (!retryState.sessionRetried && isSessionErrorMessage(errMessage)) {
          retryState.sessionRetried = true;
          this.sessionId = null;
          await this.ensureSession(retryState);
          token = await this.credentials.getToken();
          continue;
        }
        throw new T3McpError(errMessage, { code: rpc.error.code });
      }

      return rpc.result;
    }

    throw new T3McpError("T3 Code MCP request exceeded retry limit.");
  }

  private async ensureSession(retryState: RetryState): Promise<void> {
    if (this.sessionId) {
      return;
    }

    if (this.initPromise) {
      await this.initPromise;
      return;
    }

    const promise = this.initializeSession(retryState).finally(() => {
      if (this.initPromise === promise) {
        this.initPromise = null;
      }
    });
    this.initPromise = promise;
    await promise;
  }

  private async initializeSession(retryState: RetryState): Promise<void> {
    let token = await this.credentials.getToken();

    // Bounded loop: initial attempt plus at most 1 retry after credential refresh.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await this.postRpc(
        {
          jsonrpc: "2.0",
          id: ++this.requestSeq,
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: CLIENT_INFO,
          },
        },
        token,
        null,
      );

      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        if (!retryState.authRetried) {
          retryState.authRetried = true;
          const refreshed = await this.credentials.invalidateAndRefresh();
          if (refreshed) {
            token = refreshed;
            continue;
          }
        }
        throw new T3McpError(
          "T3 Code rejected MCP initialization with HTTP 401.",
          { status: 401, code: "invalid_mcp_credential" },
        );
      }

      if (!response.ok) {
        const text = await response.text().catch(() => response.statusText);
        throw new T3McpError(
          `T3 Code MCP initialization failed with HTTP ${response.status}: ${text.slice(0, 200)}`,
          { status: response.status },
        );
      }

      const rpc = await this.parseRpcResponse(response);
      if (rpc.error) {
        throw new T3McpError(
          rpc.error.message ?? "T3 Code MCP initialization returned an error.",
          { code: rpc.error.code },
        );
      }

      const sessionHeader = response.headers.get("mcp-session-id");
      if (!sessionHeader) {
        throw new T3McpError(
          "T3 Code MCP initialization did not return an Mcp-Session-Id header.",
        );
      }

      if (this.closed) {
        return;
      }

      const initResult = rpc.result as
        | { serverInfo?: { name?: string; version?: string } }
        | undefined;
      this.sessionId = sessionHeader;
      this.serverInfo = initResult?.serverInfo ?? null;

      const notifRes = await this.postRpc(
        {
          jsonrpc: "2.0",
          method: "notifications/initialized",
        },
        token,
        sessionHeader,
      );
      await notifRes.body?.cancel().catch(() => undefined);
      return;
    }

    throw new T3McpError("T3 Code MCP initialization exceeded retry limit.");
  }

  private async postRpc(
    payload: Record<string, unknown>,
    token: string,
    sessionId: string | null,
  ): Promise<Response> {
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timer.unref?.();

    // T3 /mcp rejects any browser Origin header with HTTP 403.
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
    };
    if (sessionId) {
      headers["Mcp-Session-Id"] = sessionId;
    }

    try {
      return await this.fetchImpl(this.t3McpUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(controller);
    }
  }

  private async parseRpcResponse(response: Response): Promise<JsonRpcResponse> {
    const contentType = response.headers.get("content-type") ?? "";
    const text = await response.text();
    if (contentType.includes("text/event-stream")) {
      return parseSseJsonRpc(text);
    }
    try {
      return JSON.parse(text) as JsonRpcResponse;
    } catch {
      throw new T3McpError("T3 Code returned invalid JSON on /mcp.");
    }
  }
}
