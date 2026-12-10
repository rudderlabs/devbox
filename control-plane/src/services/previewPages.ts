// The pages of a task's preview. Pure: each returns a whole HTML document.
//
// Service names and notes come from a sandbox, which is not trusted: every
// value put into a page goes through escapeHtml, and notes are shown as text.
import type { PreviewManifest } from "../types/preview";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 40rem;
         margin: 4rem auto; padding: 0 1rem; color: #1a1a2e; }
  h1 { font-size: 1.3rem; }
  ul { line-height: 2; }
  .muted { color: #667; }
  .notes { border: 1px solid #dde; border-radius: 6px; padding: 0.5rem 1rem;
           margin: 1.5rem 0; background: #f8f8fc; }
  .spinner { display: inline-block; width: 1em; height: 1em; border: 2px solid #ccd;
             border-top-color: #56f; border-radius: 50%; animation: spin 0.8s linear infinite;
             vertical-align: -0.15em; margin-right: 0.4em; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head>
<body>
${body}
</body>
</html>`;
}

// The path of one service of a task's preview, as a link on these pages.
export function servicePath(taskId: string, name: string): string {
  return `/preview/${encodeURIComponent(taskId)}/svc/${encodeURIComponent(name)}`;
}

export function statusPath(taskId: string, target: string | null): string {
  const base = `/preview/${encodeURIComponent(taskId)}/status`;
  return target ? `${base}?target=${encodeURIComponent(target)}` : base;
}

// The task's page while its sandbox runs: every service, and the notes.
export function servicesPage(taskId: string, manifest: PreviewManifest): string {
  const items = manifest.services
    .map((s) => {
      const main = s.primary ? ' <span class="muted">· opens from the task\'s link</span>' : "";
      return `  <li><a href="${escapeHtml(servicePath(taskId, s.name))}">${escapeHtml(s.name)}</a> <span class="muted">(${escapeHtml(s.protocol || "tcp")}, port ${s.port})</span>${main}</li>`;
    })
    .join("\n");
  const list = manifest.services.length
    ? `<ul>\n${items}\n</ul>`
    : `<p class="muted">This preview names no services.</p>`;
  const notes = manifest.notes?.length
    ? `<section class="notes">\n${manifest.notes.map((n) => `<p>${escapeHtml(n)}</p>`).join("\n")}\n</section>`
    : "";
  return page(
    "Preview",
    `<h1>Preview</h1>
${list}
${notes}
<p class="muted">Each link goes to the service in the task's sandbox.</p>`,
  );
}

export function wakePath(taskId: string, target: string | null): string {
  const base = `/preview/${encodeURIComponent(taskId)}/wake`;
  return target ? `${base}?target=${encodeURIComponent(target)}` : base;
}

// A wake must carry this header. A page on another site cannot add a header
// to a request it sends here, so it cannot start sandboxes through the
// browser of someone who can reach this host.
export const WAKE_HEADER = "x-devbox-preview";

// Shown whenever the preview is not there to open yet: the sandbox is
// stopped, is being made again, or runs while the service does not answer.
//
// The script asks for a wake, then asks /status every 3 seconds and goes to
// the service when it is live. `wakeAfterMs` is how long it waits before the
// wake: 0 for a stopped sandbox, longer for a running one, whose service is
// most often still starting and needs no repair. Told that too many previews
// are starting, it asks again every 30 seconds, and so it does when the
// status says the sandbox is stopped again or that a wake still waits. After 5 minutes it says so
// and keeps asking. After 20 it stops, so a forgotten tab does not ask for
// ever.
//
// Only the script wakes. Fetching the page does not, so a link that a chat
// client unfurls or a crawler follows starts nothing.
export function startingPage(taskId: string, target: string | null, wakeAfterMs = 0): string {
  return page(
    "Starting preview…",
    `<h1><span class="spinner" id="spin"></span>Starting preview…</h1>
<p id="lede">The preview is starting. This can take a few minutes. This page
opens it when it answers.</p>
<p id="notice" class="muted" style="display:none"></p>
<noscript><p>This page needs JavaScript to start the preview.</p></noscript>
<script>
(function () {
  var status = ${JSON.stringify(statusPath(taskId, target))};
  var wake = ${JSON.stringify(wakePath(taskId, target))};
  var wakeAfter = ${Math.max(0, Math.floor(wakeAfterMs))};
  var SOFT_MS = 5 * 60 * 1000, HARD_MS = 20 * 60 * 1000;
  var start = Date.now();
  var stopped = false;
  var notice = document.getElementById("notice");
  function say(text) {
    if (!notice) return;
    notice.textContent = text + " ";
    var a = document.createElement("a");
    a.href = location.pathname + location.search;
    a.textContent = "Retry";
    notice.appendChild(a);
    notice.style.display = "";
  }
  var lastWake = 0;
  function requestWake() {
    if (stopped) return;
    lastWake = Date.now();
    fetch(wake, { method: "POST", headers: { ${JSON.stringify(WAKE_HEADER)}: "wake" } })
      .then(function (r) {
        if (r.status === 503) {
          say("Many previews are starting. This one is waiting for its turn.");
          setTimeout(requestWake, 30000);
        }
      })
      .catch(function () {});
  }
  setTimeout(requestWake, wakeAfter);
  function poll() {
    var elapsed = Date.now() - start;
    if (elapsed > HARD_MS) {
      stopped = true;
      var spin = document.getElementById("spin"); if (spin) spin.style.display = "none";
      var lede = document.getElementById("lede"); if (lede) lede.style.display = "none";
      say("The preview did not come up in time.");
      return;
    }
    if (elapsed > SOFT_MS) say("Still starting. This is taking longer than usual.");
    fetch(status)
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.status === "live") {
          if (d.url) window.location.href = d.url; else window.location.reload();
          return;
        }
        if (d.status === "expired" || d.status === "unknown" || d.status === "unavailable" || d.status === "failed") {
          window.location.reload();
          return;
        }
        // Stopped again, or the wake never got through: ask once more, at
        // most every 30 seconds. Also while a wake waits: it can wait for a
        // sandbox that is gone, and only a wake request takes that one off
        // the task. For a wake that is simply queued it changes nothing.
        if ((d.status === "dormant" || d.status === "stale" || d.status === "waking") && Date.now() - lastWake > 30000) {
          requestWake();
        }
        setTimeout(poll, 3000);
      })
      .catch(function () { setTimeout(poll, 5000); });
  }
  setTimeout(poll, 3000);
})();
</script>`,
  );
}

// A round of the task failed, so its preview is not started again.
export function failedPage(): string {
  return page(
    "Preview not available",
    `<h1>Preview not available</h1>
<p>A round of this task failed, so its preview is not started again. Assign
the task again to get a new one.</p>`,
  );
}

export function unavailablePage(): string {
  return page(
    "No preview yet",
    `<h1>No preview yet</h1>
<p>This task has not reported a preview. Its services may still be starting
for the first time, or it has none.</p>
<p class="muted">If the task started recently, look again in a few minutes.</p>`,
  );
}

export function expiredPage(): string {
  return page(
    "Preview expired",
    `<h1>Preview expired</h1>
<p>This task's workspace has been removed, so its preview cannot be started
again.</p>`,
  );
}

export function notFoundPage(): string {
  return page("Preview not found", "<h1>Preview not found</h1><p>No such task.</p>");
}
