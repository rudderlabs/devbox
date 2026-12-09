// Preview settings. Pure: takes the env, so it is testable without mocking
// ../config. config.ts calls it at startup; a bad value fails boot.
//
// A preview is a link to what a task's sandbox serves. It is off unless
// PREVIEW_ENABLED is exactly "true", and with it off nothing here is required.

export type PreviewConfig = {
  enabled: boolean;
  // The wildcard domain the deployer runs in front of sandbox ports, for
  // example "preview.example.com". A service is reached at
  // https://<sandbox id>-<port>.<gatewayDomain>. Empty when preview is off.
  gatewayDomain: string;
  // No trailing slash. The base of the task links that are published, for
  // example "https://devbox.example.com". Empty when preview is off.
  publicBaseUrl: string;
  // How many preview links may be waiting for a sandbox at once, over all
  // tasks. Each wake starts a sandbox, so this keeps a burst of opened links
  // from taking every sandbox slot.
  maxConcurrentResumes: number;
  // How long, in milliseconds, a task that has reported a preview may be idle
  // before its sandbox is removed. The reaper never uses less than the normal
  // idle time (IDLE_SANDBOX_KILL_MS), whatever this says.
  idleKillMs: number;
  // Shown with the preview link in the Slack message: who can open it, for
  // example that it needs the VPN. Slack mrkdwn, sent as written. Empty for
  // none.
  accessNote: string;
};

const DEFAULT_MAX_CONCURRENT_RESUMES = 5;
const DEFAULT_IDLE_KILL_MS = 60 * 60_000;

// A DNS name: labels of letters, digits and hyphens, at least two of them.
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

export function parsePreviewConfig(env: Record<string, string | undefined>): PreviewConfig {
  const enabled = env.PREVIEW_ENABLED === "true";
  const gatewayDomain = (env.PREVIEW_GATEWAY_DOMAIN ?? "").trim().toLowerCase();
  const publicBaseUrl = (env.PREVIEW_PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "");

  if (enabled && !gatewayDomain) {
    throw new Error("PREVIEW_GATEWAY_DOMAIN is required when PREVIEW_ENABLED=true");
  }
  if (gatewayDomain && !DOMAIN_RE.test(gatewayDomain)) {
    throw new Error("PREVIEW_GATEWAY_DOMAIN must be a domain name, without a scheme or a port");
  }
  if (enabled && !publicBaseUrl) {
    throw new Error("PREVIEW_PUBLIC_BASE_URL is required when PREVIEW_ENABLED=true");
  }
  if (publicBaseUrl) {
    let url: URL | null = null;
    try {
      url = new URL(publicBaseUrl);
    } catch {}
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
      throw new Error("PREVIEW_PUBLIC_BASE_URL must be an absolute http or https URL");
    }
    if (url.search || url.hash) {
      throw new Error("PREVIEW_PUBLIC_BASE_URL must not have a query or a fragment");
    }
    // The preview pages link to each other by absolute path, so they have to
    // be served at the root of this address.
    if (url.pathname !== "/") {
      throw new Error("PREVIEW_PUBLIC_BASE_URL must not have a path");
    }
  }
  const rawMax = (env.PREVIEW_MAX_CONCURRENT_RESUMES ?? "").trim();
  const maxConcurrentResumes = rawMax ? Number(rawMax) : DEFAULT_MAX_CONCURRENT_RESUMES;
  if (!Number.isInteger(maxConcurrentResumes) || maxConcurrentResumes < 1) {
    throw new Error("PREVIEW_MAX_CONCURRENT_RESUMES must be a whole number, 1 or more");
  }
  const rawIdle = (env.IDLE_SANDBOX_KILL_MS_PREVIEW ?? "").trim();
  const idleKillMs = rawIdle ? Number(rawIdle) : DEFAULT_IDLE_KILL_MS;
  if (!Number.isInteger(idleKillMs) || idleKillMs < 0) {
    throw new Error("IDLE_SANDBOX_KILL_MS_PREVIEW must be a whole number of milliseconds");
  }
  const accessNote = (env.PREVIEW_ACCESS_NOTE ?? "").trim();
  if (accessNote.length > 500) {
    throw new Error("PREVIEW_ACCESS_NOTE must be 500 characters or fewer");
  }
  return { enabled, gatewayDomain, publicBaseUrl, maxConcurrentResumes, idleKillMs, accessNote };
}
