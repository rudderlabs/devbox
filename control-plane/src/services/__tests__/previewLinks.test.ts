import { describe, expect, it } from "bun:test";
import { previewPageUrl, previewServiceUrl, previewUrl } from "../previewLinks";

const BASE = "https://devbox.example.com";
const ID = "0198c0de-0000-7000-8000-000000000001";

describe("preview links", () => {
  it("build the task's page and a service under it", () => {
    expect(previewPageUrl(ID, BASE)).toBe(`${BASE}/preview/${ID}`);
    expect(previewServiceUrl(ID, "web", BASE)).toBe(`${BASE}/preview/${ID}/svc/web`);
  });

  it("escape a service name, which a sandbox chose", () => {
    expect(previewServiceUrl(ID, "a/b ?#", BASE)).toBe(`${BASE}/preview/${ID}/svc/a%2Fb%20%3F%23`);
  });

  it("publish the primary service, or the page when there is none", () => {
    const api = { name: "api", port: 8080, protocol: "http" };
    const web = { name: "web", port: 3000, protocol: "http" };
    expect(previewUrl(ID, { version: 1, services: [api, { ...web, primary: true }] }, BASE)).toBe(
      `${BASE}/preview/${ID}/svc/web`,
    );
    expect(previewUrl(ID, { version: 1, services: [api, web] }, BASE)).toBe(
      `${BASE}/preview/${ID}`,
    );
  });
});
