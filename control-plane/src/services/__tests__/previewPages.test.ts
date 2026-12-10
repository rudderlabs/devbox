import { describe, expect, it } from "bun:test";
import {
  escapeHtml,
  expiredPage,
  failedPage,
  notFoundPage,
  servicePath,
  servicesPage,
  startingPage,
  statusPath,
  unavailablePage,
  WAKE_HEADER,
  wakePath,
} from "../previewPages";

const ID = "0198c0de-0000-7000-8000-000000000001";

describe("preview pages", () => {
  it("escape what a sandbox supplied", () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&`)).toBe(
      "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;",
    );
    const html = servicesPage(ID, {
      version: 1,
      services: [{ name: '<script>alert("n")</script>', port: 3000, protocol: "<b>" }],
      notes: ["<img src=x onerror=alert(1)>"],
    });
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain(`/svc/${encodeURIComponent('<script>alert("n")</script>')}`);
  });

  it("the services page lists each service, marks the primary one and shows the notes", () => {
    const html = servicesPage(ID, {
      version: 1,
      services: [
        { name: "web", port: 3000, protocol: "http", primary: true },
        { name: "api", port: 8080, protocol: "" },
      ],
      notes: ["Sign in as demo@example.com"],
    });
    expect(html).toContain(`href="/preview/${ID}/svc/web"`);
    expect(html).toContain("(http, port 3000)");
    expect(html).toContain("(tcp, port 8080)");
    expect(html.match(/opens from the task/g)?.length).toBe(1);
    expect(html).toContain("<p>Sign in as demo@example.com</p>");
  });

  it("the services page says so when there are no services, and has no notes box without notes", () => {
    const html = servicesPage(ID, { version: 1, services: [] });
    expect(html).toContain("names no services");
    expect(html).not.toContain('class="notes"');
  });

  it("the starting page asks the status route for its target, as a JSON string in the script", () => {
    const html = startingPage(ID, 'web/a?b="</script>');
    expect(statusPath(ID, null)).toBe(`/preview/${ID}/status`);
    expect(html).toContain(JSON.stringify(statusPath(ID, 'web/a?b="</script>')));
    // The target is percent-encoded in the path, so it cannot end the script.
    expect(html.match(/<\/script>/g)?.length).toBe(1);
  });

  it("the starting page's script sends the wake, with its header, after the given wait", () => {
    expect(wakePath(ID, null)).toBe(`/preview/${ID}/wake`);
    const html = startingPage(ID, "web/a", 30_000);
    expect(html).toContain(JSON.stringify(wakePath(ID, "web/a")));
    expect(html).toContain(`headers: { ${JSON.stringify(WAKE_HEADER)}: "wake" }`);
    expect(html).toContain("var wakeAfter = 30000;");
    expect(startingPage(ID, null)).toContain("var wakeAfter = 0;");
    // It asks again when the status says the sandbox is stopped again, or
    // that a wake still waits.
    expect(html).toContain(
      'd.status === "dormant" || d.status === "stale" || d.status === "waking"',
    );
    // Nothing but the script wakes: no form, no link and no image points there.
    expect(html).not.toMatch(/(href|src|action)="[^"]*\/wake/);
  });

  it("builds a service's path with both parts encoded", () => {
    expect(servicePath("a/b", "c d")).toBe("/preview/a%2Fb/svc/c%20d");
  });

  it("every page is a whole document that asks not to be indexed", () => {
    for (const html of [
      unavailablePage(),
      failedPage(),
      expiredPage(),
      notFoundPage(),
      startingPage(ID, null),
      servicesPage(ID, { version: 1, services: [] }),
    ]) {
      expect(html.startsWith("<!doctype html>")).toBe(true);
      expect(html).toContain('<meta name="robots" content="noindex">');
    }
  });
});
