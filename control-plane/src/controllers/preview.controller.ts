import type { Context } from "hono";
import type { PreviewService, PreviewState } from "../services/preview.service";
import {
  expiredPage,
  failedPage,
  notFoundPage,
  servicesPage,
  startingPage,
  unavailablePage,
  WAKE_HEADER,
  wakePath,
} from "../services/previewPages";

// How long the page of a running sandbox waits before it asks for a repair.
// A service that does not answer is most often still starting.
const REPAIR_AFTER_MS = 30_000;

// The preview routes:
//   GET  /preview/:taskId               — the task's page
//   GET  /preview/:taskId/svc/:name[/…] — 302 to the service at the gateway
//   GET  /preview/:taskId/status        — JSON, asked by the starting page
//   POST /preview/:taskId/wake          — bring a stopped preview back
//
// The control plane never carries a preview's traffic. It answers with a
// redirect to the gateway the deployer runs in front of the sandboxes, so
// websockets and large responses do not pass through it.
//
// Every GET only reads. A link that a chat client unfurls or a crawler
// follows must not start a sandbox: only the POST does, and the starting
// page's script is what sends it. No route asks for a login: who may reach
// these routes and the gateway is the deployer's network to decide.
export class PreviewController {
  constructor(private previewService: PreviewService) {}

  async index(c: Context): Promise<Response> {
    const taskId = c.req.param("taskId") ?? "";
    const state = await this.previewService.getState(taskId);
    switch (state.kind) {
      case "unknown":
        return c.html(notFoundPage(), 404);
      case "expired":
        return c.html(expiredPage(), 410);
      case "failed":
        return c.html(failedPage(), 410);
      case "unavailable":
        return c.html(unavailablePage(), 200);
      case "live":
        return c.html(servicesPage(taskId, state.manifest), 200);
      case "checking":
      case "stale":
      case "dormant":
      case "waking":
        return c.html(startingPage(taskId, null), 200);
    }
  }

  // A browser gets pages; anything else gets JSON, with Retry-After when
  // asking again can help, so a script backs off without parsing HTML.
  async service(c: Context): Promise<Response> {
    const taskId = c.req.param("taskId") ?? "";
    const name = c.req.param("name") ?? "";
    const html = wantsHtml(c);
    const state = await this.previewService.getState(taskId);
    switch (state.kind) {
      case "unknown":
        return html ? c.html(notFoundPage(), 404) : c.json({ status: "unknown" }, 404);
      case "expired":
        return html ? c.html(expiredPage(), 410) : c.json({ status: "expired" }, 410);
      case "failed":
        return html ? c.html(failedPage(), 410) : c.json({ status: "failed" }, 410);
      case "unavailable":
        return html ? c.html(unavailablePage(), 200) : c.json({ status: "unavailable" }, 404);
      case "live": {
        const port = this.previewService.resolveService(state.manifest, name);
        if (port === null) return c.json({ status: "unknown_service" }, 404);
        const suffix = serviceSuffix(c);
        // The sandbox runs, and the port may not answer yet. Redirecting now
        // would land the browser on a gateway error.
        if (await this.previewService.isServiceReady(state.sandboxId, port)) {
          return c.redirect(
            `${this.previewService.gatewayUrl(state.sandboxId, port)}${suffix}`,
            302,
          );
        }
        const target = `${name}${suffix}`;
        if (html) return c.html(startingPage(taskId, target, REPAIR_AFTER_MS), 200);
        c.header("Retry-After", "10");
        return c.json({ status: "starting", wake: wakePath(taskId, target) }, 503);
      }
      case "checking":
      case "stale":
      case "dormant":
      case "waking": {
        // The name is checked while the sandbox is down too, so a wrong one
        // is refused now and not after a sandbox was started for it.
        if (this.previewService.resolveService(state.manifest, name) === null) {
          return c.json({ status: "unknown_service" }, 404);
        }
        const target = `${name}${serviceSuffix(c)}`;
        if (html) return c.html(startingPage(taskId, target), 200);
        c.header("Retry-After", "60");
        return c.json({ status: state.kind, wake: wakePath(taskId, target) }, 503);
      }
    }
  }

  // The only route that changes anything. `?target=<name>[/path]` is the
  // service the page was opened for; only its name is used.
  //   200 live — the preview runs, nothing to do.
  //   202 waking — a wake is in flight; ask /status.
  //   503 capacity, with Retry-After — too many previews are starting.
  //   403 — the request lacks the header the starting page sends.
  //   404 unknown, 409 unavailable (it never reported a preview), 410 expired
  //   or failed (the task's assignment failed).
  async wake(c: Context): Promise<Response> {
    if (!c.req.header(WAKE_HEADER)) return c.json({ status: "forbidden" }, 403);
    const taskId = c.req.param("taskId") ?? "";
    const target = /^[^/?#]+/.exec(c.req.query("target") ?? "")?.[0];
    switch (await this.previewService.wake(taskId, target)) {
      case "already_live":
        return c.json({ status: "live" }, 200);
      case "woken":
      case "already_waking":
        return c.json({ status: "waking" }, 202);
      case "capacity":
        c.header("Retry-After", "120");
        return c.json({ status: "capacity" }, 503);
      case "unknown":
        return c.json({ status: "unknown" }, 404);
      case "unavailable":
        return c.json({ status: "unavailable" }, 409);
      case "failed":
        return c.json({ status: "failed" }, 410);
      case "expired":
        return c.json({ status: "expired" }, 410);
    }
  }

  // `?target=<name>[/path]` is the service the page was opened for. When that
  // service answers, `url` is its address at the gateway.
  async status(c: Context): Promise<Response> {
    const taskId = c.req.param("taskId") ?? "";
    const state = await this.previewService.getState(taskId);
    if (state.kind === "unknown") return c.json({ status: "unknown" }, 404);
    if (state.kind !== "live") return c.json({ status: state.kind }, 200);
    const target = this.targetOf(state, c.req.query("target") ?? null);
    if (!target) return c.json({ status: "live" }, 200);
    if (!(await this.previewService.isServiceReady(state.sandboxId, target.port))) {
      return c.json({ status: "starting" }, 200);
    }
    return c.json({ status: "live", url: target.url }, 200);
  }

  // The service a target names, with its address. The name is the target's
  // first path segment; the rest is kept as the path and query to open.
  private targetOf(
    state: Extract<PreviewState, { kind: "live" }>,
    target: string | null,
  ): { port: number; url: string } | null {
    const match = target ? /^([^/?#]+)([/?][^#]*)?$/.exec(target) : null;
    const name = match?.[1];
    if (!name) return null;
    const port = this.previewService.resolveService(state.manifest, name);
    if (port === null) return null;
    return {
      port,
      url: `${this.previewService.gatewayUrl(state.sandboxId, port)}${match?.[2] ?? ""}`,
    };
  }
}

function wantsHtml(c: Context): boolean {
  return (c.req.header("accept") ?? "").includes("text/html");
}

// What follows /preview/:taskId/svc/:name in the request: the path and the
// query to open on the service. Taken from the raw URL, so nothing is decoded
// and encoded again on the way.
function serviceSuffix(c: Context): string {
  const url = new URL(c.req.url);
  const rest = /^\/preview\/[^/]+\/svc\/[^/]+(\/.*)?$/.exec(url.pathname)?.[1] ?? "";
  return `${rest}${url.search}`;
}
