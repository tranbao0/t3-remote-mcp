import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  T3CiLogsResult,
  T3CiRerunResult,
  T3InterruptThreadResult,
  T3LaunchThreadResult,
  T3ListProjectsResult,
  T3ListPullRequestsResult,
  T3ListThreadsResult,
  T3PendingRequestListResult,
  T3PendingRequestReadResult,
  T3PendingRequestRespondResult,
  T3Project,
  T3PullRequestCommentResult,
  T3PullRequestDetail,
  T3PullRequestEntry,
  T3PullRequestMergeResult,
  T3PullRequestWatchResult,
  T3SendMessageResult,
  T3ThreadDetail,
  T3ThreadSummary,
} from "../../src/contracts.js";

export interface MockT3ToolCallRecord {
  name: string;
  arguments: Record<string, unknown>;
  authorization?: string;
  sessionId?: string;
}

export interface MockT3ServerOptions {
  adminToken?: string;
  directMcpToken?: string;
  tokenExpiresInSeconds?: number;
  mintDelayMs?: number;
}

export interface MockT3ServerHandle {
  readonly url: string;
  readonly mcpUrl: string;
  readonly adminToken: string;
  readonly directMcpToken: string;
  readonly calls: MockT3ToolCallRecord[];
  readonly authMintCount: number;
  readonly mcpRequestCount: number;
  readonly mcpInitializeCount: number;
  readonly mcpToolCallCount: number;
  setTokenExpiredOnce(): void;
  setFailNextAuth(): void;
  setAlwaysFailMcpAuth(enabled: boolean): void;
  setSessionExpiredOnce(): void;
  setAlwaysFailSession(enabled: boolean): void;
  setToolFailure(toolName: string, message: string | null): void;
  setPullRequestOverride(override: Partial<T3PullRequestDetail> | null): void;
  addProject(project: T3Project): void;
  addThread(thread: T3ThreadSummary): void;
  setThreadPullRequests(threadId: string, pullRequests: T3PullRequestEntry[]): void;
  setPendingRequests(threadId: string, requests: T3PendingRequestReadResult[]): void;
  close(): Promise<void>;
}

interface PendingAuthCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
}

interface PendingApproval {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
}

function createSampleProjects(): T3Project[] {
  return [
    {
      id: "proj-alpha",
      title: "Alpha App",
      workspaceRoot: "/workspace/alpha-app",
      pinnedAt: null,
      archivedAt: null,
      createdAt: "2026-01-10T10:00:00.000Z",
      updatedAt: "2026-01-15T12:00:00.000Z",
      deletedAt: null,
    },
    {
      id: "proj-beta",
      title: "Beta API",
      workspaceRoot: "/workspace/beta-api",
      pinnedAt: null,
      archivedAt: null,
      createdAt: "2026-01-11T10:00:00.000Z",
      updatedAt: "2026-01-15T12:00:00.000Z",
      deletedAt: null,
    },
    {
      id: "proj-gamma",
      title: "Gamma CLI",
      workspaceRoot: "/workspace/gamma-cli",
      pinnedAt: null,
      archivedAt: null,
      createdAt: "2026-01-12T10:00:00.000Z",
      updatedAt: "2026-01-15T12:00:00.000Z",
      deletedAt: null,
    },
  ];
}

function createSampleThreads(): T3ThreadSummary[] {
  return [
    {
      threadId: "thread-1",
      projectId: "proj-alpha",
      title: "Fix login redirect",
      link: "t3://thread/thread-1",
      status: "running",
      latestRunId: "run-101",
      model: "model-standard",
      runtimeMode: "auto",
      interactionMode: "default",
      pullRequestCount: 1,
      openPullRequestCount: 1,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      pinned: true,
      blockedOnThreadWait: false,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 4,
      createdAt: "2026-01-15T09:00:00.000Z",
      updatedAt: "2026-01-15T11:30:00.000Z",
    },
    {
      threadId: "thread-2",
      projectId: "proj-beta",
      title: "Schema migration",
      link: "t3://thread/thread-2",
      status: "waiting",
      latestRunId: "run-102",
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
      relationshipToParent: null,
      itemCount: 3,
      createdAt: "2026-01-15T08:30:00.000Z",
      updatedAt: "2026-01-15T11:20:00.000Z",
    },
    {
      threadId: "thread-3",
      projectId: "proj-alpha",
      title: "Add dark mode",
      link: "t3://thread/thread-3",
      status: "running",
      latestRunId: "run-103",
      model: "model-standard",
      runtimeMode: "full-access",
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
      itemCount: 2,
      createdAt: "2026-01-15T10:00:00.000Z",
      updatedAt: "2026-01-15T11:25:00.000Z",
    },
    {
      threadId: "thread-4",
      projectId: "proj-gamma",
      title: "Publish build",
      link: "t3://thread/thread-4",
      status: "failed",
      latestRunId: "run-104",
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
      itemCount: 2,
      createdAt: "2026-01-15T07:00:00.000Z",
      updatedAt: "2026-01-15T11:10:00.000Z",
    },
    {
      threadId: "thread-5",
      projectId: "proj-beta",
      title: "Add health check",
      link: "t3://thread/thread-5",
      status: "completed",
      latestRunId: "run-105",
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
      itemCount: 3,
      createdAt: "2026-01-15T06:00:00.000Z",
      updatedAt: "2026-01-15T11:00:00.000Z",
    },
    {
      threadId: "thread-6",
      projectId: "proj-alpha",
      title: "Old cleanup",
      link: "t3://thread/thread-6",
      status: "completed",
      latestRunId: "run-106",
      model: "model-standard",
      runtimeMode: "auto",
      interactionMode: "default",
      pullRequestCount: 0,
      openPullRequestCount: 0,
      settled: true,
      settledAt: "2026-01-14T18:00:00.000Z",
      snoozed: false,
      snoozedUntil: null,
      pinned: false,
      blockedOnThreadWait: false,
      parentThreadId: null,
      itemCount: 2,
      createdAt: "2026-01-14T15:00:00.000Z",
      updatedAt: "2026-01-14T18:00:00.000Z",
    },
  ];
}

function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function mcpToolSuccess(structuredContent: unknown) {
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
    isError: false,
  };
}

function mcpToolError(code: string, message: string) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ _tag: "ToolError", code, message }),
      },
    ],
    isError: true,
  };
}

export async function startMockT3Server(
  options: MockT3ServerOptions = {},
): Promise<MockT3ServerHandle> {
  const adminToken = options.adminToken ?? "mock-admin-token-001";
  const directMcpToken = options.directMcpToken ?? "mock-direct-mcp-token-001";
  const tokenExpiresInSeconds = options.tokenExpiresInSeconds ?? 2_592_000;
  const mintDelayMs = options.mintDelayMs ?? 0;

  const projects = createSampleProjects();
  const threads = createSampleThreads();
  const threadPullRequests = new Map<string, T3PullRequestEntry[]>([
    [
      "thread-1",
      [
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
      ],
    ],
  ]);
  const pendingRequestsByThread = new Map<string, T3PendingRequestReadResult[]>([
    [
      "thread-1",
      [
        {
          requestId: "req-1",
          questions: [
            {
              id: "q-cookie",
              header: "Fallback",
              question: "Keep cookie fallback?",
              options: [
                { label: "Yes", description: "Keep the existing cookie fallback" },
                { label: "No", description: "Remove the cookie fallback" },
              ],
              multiSelect: false,
            },
          ],
        },
      ],
    ],
  ]);
  const calls: MockT3ToolCallRecord[] = [];

  const registeredClients = new Map<string, { clientName: string; redirectUris: string[] }>();
  const pendingApprovals = new Map<string, PendingApproval>();
  const pendingCodes = new Map<string, PendingAuthCode>();
  const validMcpTokens = new Set<string>([directMcpToken]);
  const validSessions = new Set<string>();
  const toolFailures = new Map<string, string>();
  let pullRequestOverride: Partial<T3PullRequestDetail> | null = null;

  let clientSeq = 0;
  let csrfSeq = 0;
  let codeSeq = 0;
  let tokenSeq = 0;
  let sessionSeq = 0;
  let threadSeq = 10;

  let authMintCount = 0;
  let mcpRequestCount = 0;
  let mcpInitializeCount = 0;
  let mcpToolCallCount = 0;

  let expireTokenOnce = false;
  let failNextAuth = false;
  let alwaysFailMcpAuth = false;
  let expireSessionOnce = false;
  let alwaysFailSession = false;

  const server = createServer((req, res) => {
    void handleHttpRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const mcpUrl = `${baseUrl}/mcp`;

  async function handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const pathname = new URL(req.url ?? "/", baseUrl).pathname;

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    const rawBody = await readRawBody(req);

    if (pathname === "/oauth/mcp/register") {
      handleRegister(rawBody, res);
      return;
    }
    if (pathname === "/oauth/mcp/approval") {
      handleApproval(req, rawBody, res);
      return;
    }
    if (pathname === "/oauth/mcp/decision") {
      handleDecision(req, rawBody, res);
      return;
    }
    if (pathname === "/oauth/mcp/token") {
      await handleToken(rawBody, res);
      return;
    }
    if (pathname === "/mcp") {
      handleMcp(req, rawBody, res);
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  }

  function extractBearer(req: IncomingMessage): string | null {
    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) {
      return null;
    }
    return header.slice("Bearer ".length).trim();
  }

  function handleRegister(rawBody: string, res: ServerResponse): void {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid_request", message: "Invalid JSON body." });
      return;
    }

    const clientName =
      typeof body.client_name === "string" ? body.client_name : "t3-remote-mcp";
    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((v): v is string => typeof v === "string")
      : [];
    const authMethod =
      typeof body.token_endpoint_auth_method === "string"
        ? body.token_endpoint_auth_method
        : "none";

    if (redirectUris.length === 0 || authMethod !== "none") {
      sendJson(res, 400, { error: "invalid_client_metadata" });
      return;
    }

    clientSeq += 1;
    const clientId = `mock-client-${clientSeq}`;
    registeredClients.set(clientId, { clientName, redirectUris });

    sendJson(res, 201, {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  }

  function handleApproval(
    req: IncomingMessage,
    rawBody: string,
    res: ServerResponse,
  ): void {
    if (failNextAuth) {
      failNextAuth = false;
      sendJson(res, 401, {
        error: "invalid_admin_token",
        message: "Admin session rejected.",
      });
      return;
    }

    const bearer = extractBearer(req);
    if (bearer !== adminToken) {
      sendJson(res, 401, {
        error: "unauthorized",
        message: "Valid admin bearer token required.",
      });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }

    const clientId = String(body.client_id ?? "");
    const redirectUri = String(body.redirect_uri ?? "");
    const codeChallenge = String(body.code_challenge ?? "");
    const codeChallengeMethod = String(body.code_challenge_method ?? "");
    const resource = String(body.resource ?? "");
    const client = registeredClients.get(clientId);

    if (
      body.response_type !== "code" ||
      !client ||
      !client.redirectUris.includes(redirectUri) ||
      codeChallengeMethod !== "S256" ||
      codeChallenge.length === 0 ||
      resource !== mcpUrl
    ) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }

    csrfSeq += 1;
    const csrfToken = `mock-csrf-${csrfSeq}`;
    pendingApprovals.set(csrfToken, {
      clientId,
      redirectUri,
      codeChallenge,
      resource,
    });

    sendJson(res, 200, {
      clientName: client.clientName,
      redirectHost: "127.0.0.1",
      environmentHost: `127.0.0.1:${address.port}`,
      csrfToken,
      oneClickAccess: [
        "read-only",
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ],
    });
  }

  function handleDecision(
    req: IncomingMessage,
    rawBody: string,
    res: ServerResponse,
  ): void {
    const bearer = extractBearer(req);
    if (bearer !== adminToken) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }

    const decision = body.decision as Record<string, unknown> | undefined;
    const authorization = body.authorization as Record<string, unknown> | undefined;
    const csrfToken = typeof decision?.csrfToken === "string" ? decision.csrfToken : "";
    const approval = pendingApprovals.get(csrfToken);

    if (
      !approval ||
      decision?._tag !== "browser-session" ||
      decision?.access !== "full-access" ||
      authorization?.client_id !== approval.clientId ||
      authorization?.redirect_uri !== approval.redirectUri ||
      authorization?.code_challenge !== approval.codeChallenge
    ) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }

    pendingApprovals.delete(csrfToken);
    codeSeq += 1;
    const code = `mock-code-${codeSeq}`;
    pendingCodes.set(code, approval);

    const redirectUrl = new URL(approval.redirectUri);
    redirectUrl.searchParams.set("code", code);
    redirectUrl.searchParams.set("iss", baseUrl);

    sendJson(res, 200, { redirectTo: redirectUrl.toString() });
  }

  async function handleToken(rawBody: string, res: ServerResponse): Promise<void> {
    if (mintDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, mintDelayMs));
    }

    const params = new URLSearchParams(rawBody);
    const grantType = params.get("grant_type");
    const code = params.get("code") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    const clientId = params.get("client_id") ?? "";
    const codeVerifier = params.get("code_verifier") ?? "";
    const resource = params.get("resource") ?? "";

    const pending = pendingCodes.get(code);
    if (
      grantType !== "authorization_code" ||
      !pending ||
      pending.clientId !== clientId ||
      pending.redirectUri !== redirectUri ||
      pending.resource !== resource
    ) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }

    const expectedChallenge = createHash("sha256")
      .update(codeVerifier)
      .digest("base64url");
    if (expectedChallenge !== pending.codeChallenge) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }

    pendingCodes.delete(code);
    tokenSeq += 1;
    authMintCount += 1;
    const accessToken = `mock-minted-token-${tokenSeq}`;
    validMcpTokens.add(accessToken);

    sendJson(res, 200, {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: tokenExpiresInSeconds,
      scope: "orchestration:read orchestration:operate settings:write source-control:write",
    });
  }

  function handleMcp(
    req: IncomingMessage,
    rawBody: string,
    res: ServerResponse,
  ): void {
    mcpRequestCount += 1;

    if (req.headers.origin !== undefined) {
      sendJson(res, 403, {
        error: "forbidden_origin",
        message: "Browser Origin headers are rejected on /mcp.",
      });
      return;
    }

    const bearer = extractBearer(req);
    const unauthorizedHeaders = {
      "WWW-Authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`,
    };

    if (alwaysFailMcpAuth) {
      sendJson(
        res,
        401,
        {
          error: "invalid_mcp_credential",
          message: "A valid T3 Code MCP credential is required.",
        },
        unauthorizedHeaders,
      );
      return;
    }

    if (expireTokenOnce) {
      expireTokenOnce = false;
      if (bearer) {
        validMcpTokens.delete(bearer);
      }
      sendJson(
        res,
        401,
        {
          error: "invalid_mcp_credential",
          message: "MCP credential expired.",
        },
        unauthorizedHeaders,
      );
      return;
    }

    if (!bearer || !validMcpTokens.has(bearer)) {
      sendJson(
        res,
        401,
        {
          error: "invalid_mcp_credential",
          message: "A valid T3 Code MCP credential is required.",
        },
        unauthorizedHeaders,
      );
      return;
    }

    let rpc: {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };
    try {
      rpc = JSON.parse(rawBody) as typeof rpc;
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    if (rpc.method === "initialize") {
      mcpInitializeCount += 1;
      sessionSeq += 1;
      const sessionId = `mock-session-${sessionSeq}`;
      validSessions.add(sessionId);
      sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: rpc.id ?? 1,
          result: {
            protocolVersion: "2025-06-18",
            serverInfo: { name: "T3 Code", version: "0.1.13" },
            capabilities: {
              logging: {},
              tools: { listChanged: true },
              completions: {},
            },
          },
        },
        { "Mcp-Session-Id": sessionId },
      );
      return;
    }

    if (rpc.method === "notifications/initialized") {
      res.writeHead(202, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    const sessionHeader = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;

    if (alwaysFailSession) {
      sendJson(res, 404, {
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        error: { code: -32001, message: "Session not found." },
      });
      return;
    }

    if (expireSessionOnce) {
      expireSessionOnce = false;
      if (sessionId) {
        validSessions.delete(sessionId);
      }
      sendJson(res, 404, {
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        error: { code: -32001, message: "Session expired." },
      });
      return;
    }

    if (!sessionId || !validSessions.has(sessionId)) {
      sendJson(res, 404, {
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        error: { code: -32001, message: "Session not found." },
      });
      return;
    }

    if (rpc.method === "tools/list") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: rpc.id ?? 1,
        result: {
          tools: [
            { name: "t3_project_list" },
            { name: "t3_thread_list" },
            { name: "t3_thread_read" },
            { name: "t3_pending_request" },
            { name: "t3_thread_send" },
            { name: "t3_thread_launch" },
            { name: "t3_thread_interrupt" },
            { name: "t3_thread_organize" },
            { name: "list_thread_pull_requests" },
            { name: "pull_request_read" },
            { name: "ci_logs" },
            { name: "ci_rerun" },
            { name: "watch_pull_request" },
            { name: "unwatch_pull_request" },
            { name: "pull_request_respond" },
            { name: "pull_request_merge" },
          ],
        },
      });
      return;
    }

    if (rpc.method === "tools/call") {
      mcpToolCallCount += 1;
      const params = rpc.params ?? {};
      const name = String(params.name ?? "");
      const args =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};

      calls.push({
        name,
        arguments: args,
        authorization: req.headers.authorization,
        sessionId,
      });

      const forcedFailure = toolFailures.get(name);
      if (forcedFailure) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: rpc.id ?? 1,
          result: mcpToolError("forced_failure", forcedFailure),
        });
        return;
      }

      const toolResult = dispatchMockTool(name, args);
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: rpc.id ?? 1,
        result: toolResult,
      });
      return;
    }

    sendJson(res, 200, {
      jsonrpc: "2.0",
      id: rpc.id ?? null,
      error: { code: -32601, message: `Method not found: ${String(rpc.method)}` },
    });
  }

  function dispatchMockTool(name: string, args: Record<string, unknown>) {
    switch (name) {
      case "t3_project_list": {
        const activeProjects = projects.filter((p) => p.deletedAt === null);
        const cursor =
          typeof args.cursor === "number" &&
          Number.isInteger(args.cursor) &&
          args.cursor >= 0
            ? args.cursor
            : 0;
        let limit = 20;
        if (typeof args.limit === "number") {
          if (!Number.isInteger(args.limit) || args.limit < 1) {
            return mcpToolError("invalid_params", "limit must be a positive integer.");
          }
          limit = Math.min(args.limit, 100);
        }
        const page = activeProjects.slice(cursor, cursor + limit);
        const result: T3ListProjectsResult = {
          projects: page,
          nextCursor:
            cursor + limit < activeProjects.length ? cursor + limit : null,
        };
        return mcpToolSuccess(result);
      }

      case "t3_thread_list": {
        if (!args.projectId && args.allProjects !== true) {
          return mcpToolError(
            "invalid_params",
            "Specify projectId or set allProjects to true when outside a thread.",
          );
        }

        const includeSubagents = args.includeSubagents !== false;
        let filtered = [...threads]
          .filter(
            (t) =>
              includeSubagents ||
              (t.relationshipToParent !== "subagent" &&
                (t.relationshipToParent === "fork" || t.parentThreadId === null)),
          )
          .sort(
            (left, right) =>
              Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
              right.threadId.localeCompare(left.threadId),
          );
        if (typeof args.projectId === "string") {
          filtered = filtered.filter((t) => t.projectId === args.projectId);
        }
        if (Array.isArray(args.statuses) && args.statuses.length > 0) {
          const allowed = new Set(args.statuses as string[]);
          filtered = filtered.filter((t) => allowed.has(t.status));
        }
        if (typeof args.settled === "boolean") {
          filtered = filtered.filter((t) => t.settled === args.settled);
        }
        if (typeof args.snoozed === "boolean") {
          filtered = filtered.filter((t) => t.snoozed === args.snoozed);
        }
        if (typeof args.titleContains === "string") {
          const trimmed = args.titleContains.trim();
          if (trimmed.length === 0 || trimmed.length > 256) {
            return mcpToolError(
              "invalid_params",
              "titleContains must be a non-empty string up to 256 characters.",
            );
          }
          const needle = trimmed.toLocaleLowerCase();
          filtered = filtered.filter((t) =>
            t.title.toLocaleLowerCase().includes(needle),
          );
        }

        const cursor =
          typeof args.cursor === "number" &&
          Number.isInteger(args.cursor) &&
          args.cursor >= 0
            ? args.cursor
            : 0;
        let limit = 10;
        if (typeof args.limit === "number") {
          if (!Number.isInteger(args.limit) || args.limit < 1) {
            return mcpToolError("invalid_params", "limit must be a positive integer.");
          }
          limit = Math.min(args.limit, 100);
        }
        const total = filtered.length;
        const result: T3ListThreadsResult = {
          projectId: typeof args.projectId === "string" ? args.projectId : null,
          currentThreadId: null,
          threads: filtered.slice(cursor, cursor + limit),
          nextCursor: cursor + limit < total ? cursor + limit : null,
          total,
        };
        return mcpToolSuccess(result);
      }

      case "t3_thread_read": {
        const threadId = String(args.threadId ?? "");
        const summary = threads.find((t) => t.threadId === threadId);
        if (!summary) {
          return mcpToolError("not_found", `Thread ${threadId} was not found.`);
        }

        const items =
          threadId === "thread-1"
            ? [
                {
                  position: 1,
                  itemId: "item-1",
                  runId: "run-101",
                  createdBy: "user",
                  type: "user_message",
                  status: "completed",
                  title: null,
                  text: "Check the redirect behavior after login.",
                  textTruncated: false,
                  updatedAt: "2026-01-15T11:00:00.000Z",
                },
                {
                  position: 2,
                  itemId: "item-2",
                  runId: "run-101",
                  createdBy: "assistant",
                  type: "assistant_message",
                  status: "completed",
                  title: null,
                  text: [
                    "Updated the redirect validator and ran tests.",
                    "```ts",
                    "const fallback = cookie.get('next');",
                    "```",
                    "Reference 550e8400-e29b-41d4-a716-446655440000 and https://example.test/logs/123.",
                    "One decision is needed before finishing.",
                  ].join("\n"),
                  textTruncated: false,
                  updatedAt: "2026-01-15T11:30:00.000Z",
                },
              ]
            : [
                {
                  position: 1,
                  itemId: "item-10",
                  runId: summary.latestRunId,
                  createdBy: "assistant",
                  type: "assistant_message",
                  status: "completed",
                  title: null,
                  text:
                    threadId === "thread-4"
                      ? "Error: Exit code 1 during lint\n    at runLint (/workspace/gamma-cli/src/cli.ts:42:9)\n    at main (/workspace/gamma-cli/src/index.ts:10:3)"
                      : `Latest progress on ${summary.title}.`,
                  textTruncated: false,
                  updatedAt: summary.updatedAt,
                },
              ];

        const detail: T3ThreadDetail = {
          thread: {
            ...summary,
            activeRunId: summary.status === "running" ? summary.latestRunId : null,
            branch: threadId === "thread-1" ? "fix/login" : "main",
            worktreePath: threadId === "thread-1" ? "/workspace/alpha-app-wt" : null,
            runCount: 2,
            pendingRequestCount: (pendingRequestsByThread.get(threadId) ?? []).length,
            archived: false,
          },
          recentRuns: [
            {
              runId: summary.latestRunId ?? "run-1",
              ordinal: 1,
              status: summary.status,
              model: summary.model,
              requestedAt: summary.createdAt,
              startedAt: summary.createdAt,
              completedAt: summary.status === "running" ? null : summary.updatedAt,
            },
          ],
          items: items.slice(-(typeof args.limit === "number" ? args.limit : 10)),
          nextPosition: null,
          hasMore: false,
          earlierPosition: null,
        };
        return mcpToolSuccess(detail);
      }

      case "t3_pending_request": {
        const action = String(args.action ?? "");
        const threadId = String(args.threadId ?? "");

        if (action === "list") {
          const pending = pendingRequestsByThread.get(threadId) ?? [];
          const result: T3PendingRequestListResult = {
            requestIds: pending.map((req) => req.requestId),
          };
          return mcpToolSuccess(result);
        }

        if (action === "read") {
          const requestId = String(args.requestId ?? "");
          const pending = pendingRequestsByThread.get(threadId) ?? [];
          const found = pending.find((req) => req.requestId === requestId);
          if (!found) {
            return mcpToolError("not_found", `Pending request ${requestId} not found.`);
          }
          return mcpToolSuccess(found);
        }

        if (action === "respond") {
          const result: T3PendingRequestRespondResult = { sequence: 12 };
          return mcpToolSuccess(result);
        }

        return mcpToolError("invalid_params", `Unknown pending request action: ${action}`);
      }

      case "t3_thread_send": {
        const mode = String(args.mode ?? "auto");
        const deliveryMap: Record<string, T3SendMessageResult["delivery"]> = {
          auto: "started",
          queue: "queued",
          steer: "steered",
          restart: "restarted",
        };
        const result: T3SendMessageResult = {
          threadId: String(args.threadId ?? ""),
          link: `t3://thread/${String(args.threadId ?? "")}`,
          messageId: "msg-201",
          runId: "run-201",
          taskId: null,
          status: "running",
          delivery: deliveryMap[mode] ?? "started",
        };
        return mcpToolSuccess(result);
      }

      case "t3_thread_launch": {
        if (typeof args.title !== "string" || args.title.trim().length === 0) {
          return mcpToolError("invalid_params", "title is required.");
        }
        if (!args.projectId && args.scratch !== true) {
          return mcpToolError("invalid_params", "projectId or scratch is required.");
        }
        threadSeq += 1;
        const newThreadId = `thread-${threadSeq}`;
        const result: T3LaunchThreadResult = {
          threadId: newThreadId,
          link: `t3://thread/${newThreadId}`,
          projectId: typeof args.projectId === "string" ? args.projectId : "proj-scratch",
          runId: typeof args.message === "string" ? `run-${threadSeq}` : null,
          status: typeof args.message === "string" ? "starting" : "idle",
        };
        return mcpToolSuccess(result);
      }

      case "t3_thread_interrupt": {
        const result: T3InterruptThreadResult = {
          threadId: String(args.threadId ?? ""),
          runId: typeof args.runId === "string" ? args.runId : "run-103",
          status: "interrupted",
        };
        return mcpToolSuccess(result);
      }

      case "t3_thread_organize": {
        const action = String(args.action ?? "");
        if (action === "snooze" && typeof args.snoozedUntil !== "string") {
          return mcpToolError("invalid_params", "snoozedUntil is required for snooze.");
        }
        return mcpToolSuccess({
          threadId: String(args.threadId ?? ""),
          action,
          ok: true,
        });
      }

      case "list_thread_pull_requests": {
        const threadId = String(args.threadId ?? "");
        let linked = [...(threadPullRequests.get(threadId) ?? [])];
        if (Array.isArray(args.states) && args.states.length > 0) {
          const allowed = new Set(args.states as string[]);
          linked = linked.filter(
            (pr) => pr.state !== null && allowed.has(pr.state),
          );
        }
        const result: T3ListPullRequestsResult = {
          pullRequests: linked,
          chains: [],
          nextCursor: null,
        };
        return mcpToolSuccess(result);
      }

      case "pull_request_read": {
        const num = typeof args.number === "number" ? args.number : 42;
        const repo =
          typeof args.repository === "string" ? args.repository : "example/alpha-app";
        const result: T3PullRequestDetail = {
          host: "github.example.test",
          repository: repo,
          number: num,
          url: `https://github.example.test/${repo}/pull/${num}`,
          title: "Fix login redirect validation",
          state: "open",
          isDraft: false,
          author: "sample-user",
          headBranch: "fix/login",
          baseBranch: "main",
          headSha: "abc1234",
          mergeability: "clean",
          behindBy: 0,
          autoMergeEnabled: false,
          checks: {
            passed: 3,
            pending: 0,
            failed: ["lint"],
            incomplete: false,
          },
          unresolvedThreads: 1,
          body: "Updates redirect validation.",
          checkRuns: [
            {
              name: "lint",
              status: "failed",
              description: "ESLint reported 1 error",
              url: "https://github.example.test/example/alpha-app/runs/1",
              required: true,
            },
          ],
          ...(pullRequestOverride ?? {}),
        };
        return mcpToolSuccess(result);
      }

      case "ci_logs": {
        const num = typeof args.number === "number" ? args.number : 42;
        const repo =
          typeof args.repository === "string" ? args.repository : "example/alpha-app";
        const result: T3CiLogsResult = {
          host: "github.example.test",
          repository: repo,
          number: num,
          url: `https://github.example.test/${repo}/pull/${num}`,
          checks: [
            {
              name: typeof args.check === "string" ? args.check : "lint",
              url: "https://github.example.test/example/alpha-app/runs/1",
              log: "Error: Unused variable in redirect.ts\n    at lintFile (/workspace/alpha-app/src/redirect.ts:18:5)\n    at run (/workspace/alpha-app/node_modules/eslint/lib/cli.js:90:12)",
              truncated: false,
              detail: "Exit code 1",
            },
          ],
        };
        return mcpToolSuccess(result);
      }

      case "ci_rerun": {
        const num = typeof args.number === "number" ? args.number : 42;
        const repo =
          typeof args.repository === "string" ? args.repository : "example/alpha-app";
        const result: T3CiRerunResult = {
          host: "github.example.test",
          repository: repo,
          number: num,
          url: `https://github.example.test/${repo}/pull/${num}`,
          checks: [
            {
              name: typeof args.check === "string" ? args.check : "lint",
              rerun: true,
              detail: "Queued rerun",
            },
          ],
        };
        return mcpToolSuccess(result);
      }

      case "watch_pull_request": {
        const num = typeof args.number === "number" ? args.number : 42;
        const repo =
          typeof args.repository === "string" ? args.repository : "example/alpha-app";
        const result: T3PullRequestWatchResult = {
          host: "github.example.test",
          repository: repo,
          number: num,
          url:
            typeof args.url === "string"
              ? args.url
              : `https://github.example.test/${repo}/pull/${num}`,
          watching: true,
          wasWatching: false,
          state: null,
          checksState: "pending",
          next: null,
        };
        return mcpToolSuccess(result);
      }

      case "unwatch_pull_request": {
        const num = typeof args.number === "number" ? args.number : 42;
        const repo =
          typeof args.repository === "string" ? args.repository : "example/alpha-app";
        const result: T3PullRequestWatchResult = {
          host: "github.example.test",
          repository: repo,
          number: num,
          url:
            typeof args.url === "string"
              ? args.url
              : `https://github.example.test/${repo}/pull/${num}`,
          watching: false,
          wasWatching: true,
          state: null,
          checksState: "passing",
          next: null,
        };
        return mcpToolSuccess(result);
      }

      case "pull_request_respond": {
        const num = typeof args.number === "number" ? args.number : 42;
        const repo =
          typeof args.repository === "string" ? args.repository : "example/alpha-app";
        const result: T3PullRequestCommentResult = {
          host: "github.example.test",
          repository: repo,
          number: num,
          url: `https://github.example.test/${repo}/pull/${num}`,
          replied: true,
          resolved: null,
        };
        return mcpToolSuccess(result);
      }

      case "pull_request_merge": {
        if (
          typeof args.expectedHeadSha !== "string" ||
          args.expectedHeadSha.trim().length === 0
        ) {
          return mcpToolError("invalid_params", "expectedHeadSha is required.");
        }
        const currentSha =
          pullRequestOverride && "headSha" in pullRequestOverride
            ? pullRequestOverride.headSha
            : "abc1234";
        if (currentSha && args.expectedHeadSha !== currentSha) {
          return mcpToolError(
            "head_moved",
            `Head moved from ${args.expectedHeadSha} to ${currentSha}.`,
          );
        }
        const num = typeof args.number === "number" ? args.number : 42;
        const repo =
          typeof args.repository === "string" ? args.repository : "example/alpha-app";
        const result: T3PullRequestMergeResult = {
          host: "github.example.test",
          repository: repo,
          number: num,
          url: `https://github.example.test/${repo}/pull/${num}`,
          state: "merged",
        };
        return mcpToolSuccess(result);
      }

      default:
        return mcpToolError("unknown_tool", `Unknown tool: ${name}`);
    }
  }

  return {
    url: baseUrl,
    mcpUrl,
    adminToken,
    directMcpToken,
    calls,
    get authMintCount() {
      return authMintCount;
    },
    get mcpRequestCount() {
      return mcpRequestCount;
    },
    get mcpInitializeCount() {
      return mcpInitializeCount;
    },
    get mcpToolCallCount() {
      return mcpToolCallCount;
    },
    setTokenExpiredOnce() {
      expireTokenOnce = true;
    },
    setFailNextAuth() {
      failNextAuth = true;
    },
    setAlwaysFailMcpAuth(enabled: boolean) {
      alwaysFailMcpAuth = enabled;
    },
    setSessionExpiredOnce() {
      expireSessionOnce = true;
    },
    setAlwaysFailSession(enabled: boolean) {
      alwaysFailSession = enabled;
    },
    setToolFailure(toolName: string, message: string | null) {
      if (message === null) {
        toolFailures.delete(toolName);
      } else {
        toolFailures.set(toolName, message);
      }
    },
    setPullRequestOverride(override: Partial<T3PullRequestDetail> | null) {
      pullRequestOverride = override;
    },
    addProject(project: T3Project) {
      projects.push(project);
    },
    addThread(thread: T3ThreadSummary) {
      threads.push(thread);
    },
    setThreadPullRequests(threadId: string, pullRequests: T3PullRequestEntry[]) {
      threadPullRequests.set(threadId, [...pullRequests]);
    },
    setPendingRequests(threadId: string, requests: T3PendingRequestReadResult[]) {
      pendingRequestsByThread.set(threadId, [...requests]);
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
