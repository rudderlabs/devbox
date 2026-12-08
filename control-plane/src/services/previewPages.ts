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

// Shown while the sandbox runs and the service asked for does not answer yet.
// The script asks /status every 3 seconds and goes to the service when it is
// live. After 5 minutes it says so and keeps asking. After 20 it stops: each
// ask renews the sandbox, and a forgotten tab must not keep one alive.
export function startingPage(taskId: string, target: string | null): string {
  return page(
    "Starting preview…",
    `<h1><span class="spinner" id="spin"></span>Starting preview…</h1>
<p id="lede">The service is starting. This page opens it when it answers.</p>
<p id="notice" class="muted" style="display:none"></p>
<script>
(function () {
  var status = ${JSON.stringify(statusPath(taskId, target))};
  var SOFT_MS = 5 * 60 * 1000, HARD_MS = 20 * 60 * 1000;
  var start = Date.now();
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
  function poll() {
    var elapsed = Date.now() - start;
    if (elapsed > HARD_MS) {
      var spin = document.getElementById("spin"); if (spin) spin.style.display = "none";
      var lede = document.getElementById("lede"); if (lede) lede.style.display = "none";
      say("The preview did not come up in time.");
      return;
    }
    if (elapsed > SOFT_MS) say("Still starting. This is taking longer than usual.");
    fetch(status)
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.status === "live" && d.url) { window.location.href = d.url; return; }
        if (d.status !== "starting") { window.location.reload(); return; }
        setTimeout(poll, 3000);
      })
      .catch(function () { setTimeout(poll, 5000); });
  }
  setTimeout(poll, 3000);
})();
</script>`,
  );
}

// The task's sandbox is not running. Its volume is still there.
export function dormantPage(): string {
  return page(
    "Preview is not running",
    `<h1>Preview is not running</h1>
<p>This task's sandbox has been stopped. Its workspace is kept.</p>
<p class="muted">Send the task a message to start its sandbox again.</p>`,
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
