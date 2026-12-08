import { describe, expect, it } from "bun:test";
import {
  MAX_PREVIEW_NOTES,
  MAX_PREVIEW_SERVICES,
  parsePreviewManifest,
  primaryService,
} from "../preview";

const web = { name: "web", port: 3000, protocol: "http" };

describe("parsePreviewManifest", () => {
  it("keeps the known fields and drops the rest", () => {
    expect(
      parsePreviewManifest({
        version: 1,
        extra: "x",
        services: [
          { ...web, primary: true, source: "docker-compose", pid: 7 },
          { name: "api", port: 8080, protocol: "http", primary: false },
        ],
        notes: ["Sign in as demo@example.com"],
      }),
    ).toEqual({
      version: 1,
      services: [
        { ...web, source: "docker-compose", primary: true },
        { name: "api", port: 8080, protocol: "http" },
      ],
      notes: ["Sign in as demo@example.com"],
    });
  });

  it("accepts a manifest with no services, and leaves empty notes out", () => {
    expect(parsePreviewManifest({ version: 1, services: [], notes: [] })).toEqual({
      version: 1,
      services: [],
    });
  });

  it("rejects what is not a manifest", () => {
    for (const v of [null, "x", [], {}, { version: 1 }, { services: [] }]) {
      expect(parsePreviewManifest(v)).toBeNull();
    }
    expect(parsePreviewManifest({ version: 1.5, services: [] })).toBeNull();
    expect(parsePreviewManifest({ version: 1, services: [[]] })).toBeNull();
  });

  it("rejects a service with a bad name, port, protocol, source or primary", () => {
    const bad = [
      { ...web, name: "" },
      { ...web, name: "n".repeat(101) },
      { ...web, name: 3 },
      { ...web, port: 0 },
      { ...web, port: 65536 },
      { ...web, port: 80.5 },
      { ...web, port: "3000" },
      { ...web, protocol: 1 },
      { ...web, protocol: "p".repeat(21) },
      { ...web, source: 1 },
      { ...web, source: "s".repeat(101) },
      { ...web, primary: "yes" },
    ];
    for (const service of bad) {
      expect(parsePreviewManifest({ version: 1, services: [service] })).toBeNull();
    }
  });

  it("rejects two services with one name, and two primary services", () => {
    expect(
      parsePreviewManifest({ version: 1, services: [web, { ...web, port: 3001 }] }),
    ).toBeNull();
    expect(
      parsePreviewManifest({
        version: 1,
        services: [
          { ...web, primary: true },
          { name: "api", port: 8080, protocol: "http", primary: true },
        ],
      }),
    ).toBeNull();
  });

  it("bounds the number of services", () => {
    const services = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ name: `s${i}`, port: 3000 + i, protocol: "http" }));
    expect(
      parsePreviewManifest({ version: 1, services: services(MAX_PREVIEW_SERVICES) }),
    ).not.toBeNull();
    expect(
      parsePreviewManifest({ version: 1, services: services(MAX_PREVIEW_SERVICES + 1) }),
    ).toBeNull();
  });

  it("bounds the notes", () => {
    const base = { version: 1, services: [web] };
    expect(parsePreviewManifest({ ...base, notes: "one line" })).toBeNull();
    expect(parsePreviewManifest({ ...base, notes: [""] })).toBeNull();
    expect(parsePreviewManifest({ ...base, notes: [3] })).toBeNull();
    expect(parsePreviewManifest({ ...base, notes: ["n".repeat(501)] })).toBeNull();
    expect(
      parsePreviewManifest({ ...base, notes: Array(MAX_PREVIEW_NOTES + 1).fill("n") }),
    ).toBeNull();
    expect(
      parsePreviewManifest({ ...base, notes: Array(MAX_PREVIEW_NOTES).fill("n") }),
    ).not.toBeNull();
  });
});

describe("primaryService", () => {
  it("is the service marked primary, or null", () => {
    const api = { name: "api", port: 8080, protocol: "http" };
    expect(primaryService({ version: 1, services: [api, { ...web, primary: true }] })?.name).toBe(
      "web",
    );
    expect(primaryService({ version: 1, services: [api, web] })).toBeNull();
  });
});
