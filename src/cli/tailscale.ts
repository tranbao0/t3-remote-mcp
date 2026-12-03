import type { CommandRunner } from "../contracts.js";

const FUNNEL_PORTS_CAP_PREFIX = "https://tailscale.com/cap/funnel-ports";
const DEFAULT_FUNNEL_PORTS = [443, 8443, 10000];

export interface TailscaleInspection {
  available: boolean;
  running: boolean;
  backendState: string | null;
  dnsName: string | null;
  funnelCapable: boolean;
  funnelPorts: number[];
  existingPort443Proxy: string | null;
  proxyOnPort(port: number): string | null;
  funnelActiveOnPort(port: number): boolean;
}

export interface EnableFunnelResult {
  ok: boolean;
  message: string;
}

interface RawTailscaleStatus {
  BackendState?: unknown;
  CertDomains?: unknown;
  Self?: {
    DNSName?: unknown;
    CapMap?: unknown;
  };
}

interface RawTailscaleFunnelStatus {
  Web?: Record<
    string,
    {
      Handlers?: Record<string, { Proxy?: unknown }>;
    }
  >;
  AllowFunnel?: Record<string, unknown>;
}

function stripTrailingDots(value: string): string {
  return value.trim().replace(/\.+$/, "");
}

function parseJsonObject<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as T;
    }
    return null;
  } catch {
    return null;
  }
}

function extractDnsName(status: RawTailscaleStatus): string | null {
  if (Array.isArray(status.CertDomains)) {
    for (const domain of status.CertDomains) {
      if (typeof domain === "string") {
        const cleaned = stripTrailingDots(domain);
        if (cleaned.length > 0) {
          return cleaned;
        }
      }
    }
  }

  if (typeof status.Self?.DNSName === "string") {
    const cleaned = stripTrailingDots(status.Self.DNSName);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }

  return null;
}

function extractFunnelCapabilities(status: RawTailscaleStatus): {
  funnelCapable: boolean;
  funnelPorts: number[];
} {
  const rawCapMap = status.Self?.CapMap;
  if (!rawCapMap || typeof rawCapMap !== "object" || Array.isArray(rawCapMap)) {
    return { funnelCapable: false, funnelPorts: [] };
  }

  const keys = Object.keys(rawCapMap);
  let hasFunnelKey = false;
  const ports: number[] = [];

  for (const key of keys) {
    if (key === "funnel") {
      hasFunnelKey = true;
      continue;
    }
    if (key.startsWith(FUNNEL_PORTS_CAP_PREFIX)) {
      hasFunnelKey = true;
      try {
        const parsedUrl = new URL(key);
        const portsParam = parsedUrl.searchParams.get("ports") ?? "";
        for (const token of portsParam.split(",")) {
          const port = Number.parseInt(token.trim(), 10);
          if (Number.isInteger(port) && port > 0 && port <= 65535 && !ports.includes(port)) {
            ports.push(port);
          }
        }
      } catch {
        // Ignore malformed capability URI parameters and fall back to default ports.
      }
    }
  }

  if (!hasFunnelKey) {
    return { funnelCapable: false, funnelPorts: [] };
  }

  return {
    funnelCapable: true,
    funnelPorts: ports.length > 0 ? ports : [...DEFAULT_FUNNEL_PORTS],
  };
}

function isMissingBinaryResult(exitCode: number, stderr: string): boolean {
  if (exitCode === 127) {
    return true;
  }
  if (exitCode === -1 && /enoent|not found/i.test(stderr)) {
    return true;
  }
  return false;
}

export function normalizeProxyTarget(url: string | null): string | null {
  if (!url) {
    return null;
  }
  return url.trim().replace(/\/+$/, "");
}

export function buildFunnelCommand(localPort: number, httpsPort = 443): string[] {
  return [
    "funnel",
    "--bg",
    `--https=${httpsPort}`,
    "--yes",
    `http://127.0.0.1:${localPort}`,
  ];
}

export function formatManualFunnelCommand(localPort: number, httpsPort = 443): string {
  return `tailscale funnel --bg --https=${httpsPort} http://127.0.0.1:${localPort}`;
}

export async function inspectTailscale(
  runner: CommandRunner,
): Promise<TailscaleInspection> {
  const emptyInspection = (
    available: boolean,
    backendState: string | null = null,
  ): TailscaleInspection => ({
    available,
    running: false,
    backendState,
    dnsName: null,
    funnelCapable: false,
    funnelPorts: [],
    existingPort443Proxy: null,
    proxyOnPort: () => null,
    funnelActiveOnPort: () => false,
  });

  const statusResult = await runner("tailscale", ["status", "--json"]);
  const statusJson = parseJsonObject<RawTailscaleStatus>(statusResult.stdout);

  if (!statusJson) {
    if (isMissingBinaryResult(statusResult.exitCode, statusResult.stderr)) {
      return emptyInspection(false);
    }
    if (statusResult.exitCode === -1) {
      return emptyInspection(true, "Timed out");
    }
    return emptyInspection(true);
  }

  const backendState =
    typeof statusJson.BackendState === "string" ? statusJson.BackendState : null;
  const running = backendState === "Running";
  const dnsName = extractDnsName(statusJson);
  const { funnelCapable, funnelPorts } = extractFunnelCapabilities(statusJson);

  const webProxies = new Map<string, string>();
  const allowFunnel = new Map<string, boolean>();

  if (running) {
    const funnelResult = await runner("tailscale", ["funnel", "status", "--json"]);
    const funnelJson = parseJsonObject<RawTailscaleFunnelStatus>(funnelResult.stdout);

    if (funnelJson?.Web && typeof funnelJson.Web === "object") {
      for (const [hostPort, entry] of Object.entries(funnelJson.Web)) {
        const proxy = entry?.Handlers?.["/"]?.Proxy;
        if (typeof proxy === "string" && proxy.trim().length > 0) {
          webProxies.set(hostPort, proxy.trim());
        }
      }
    }

    if (funnelJson?.AllowFunnel && typeof funnelJson.AllowFunnel === "object") {
      for (const [hostPort, enabled] of Object.entries(funnelJson.AllowFunnel)) {
        if (enabled === true) {
          allowFunnel.set(hostPort, true);
        }
      }
    }
  }

  const findHostPortKey = (map: Map<string, unknown>, port: number): string | null => {
    if (dnsName) {
      const exactKey = `${dnsName}:${port}`;
      if (map.has(exactKey)) {
        return exactKey;
      }
    }
    const suffix = `:${port}`;
    for (const key of map.keys()) {
      if (key.endsWith(suffix)) {
        return key;
      }
    }
    return null;
  };

  const proxyOnPort = (port: number): string | null => {
    const key = findHostPortKey(webProxies, port);
    return key ? (webProxies.get(key) ?? null) : null;
  };

  const funnelActiveOnPort = (port: number): boolean => {
    const key = findHostPortKey(allowFunnel, port);
    return key ? allowFunnel.get(key) === true : false;
  };

  return {
    available: true,
    running,
    backendState,
    dnsName,
    funnelCapable,
    funnelPorts,
    existingPort443Proxy: proxyOnPort(443),
    proxyOnPort,
    funnelActiveOnPort,
  };
}

export async function enableTailscaleFunnel(
  runner: CommandRunner,
  localPort: number,
  httpsPort = 443,
): Promise<EnableFunnelResult> {
  const result = await runner("tailscale", buildFunnelCommand(localPort, httpsPort));
  if (result.exitCode === 0) {
    return {
      ok: true,
      message: result.stdout.trim() || `Tailscale Funnel is active on port ${httpsPort}.`,
    };
  }
  return {
    ok: false,
    message:
      result.stderr.trim() ||
      result.stdout.trim() ||
      `Tailscale Funnel failed with exit code ${result.exitCode}.`,
  };
}
