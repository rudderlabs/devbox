import { describe, expect, it } from "bun:test";
import { parsePreviewConfig } from "../previewConfig";

const ON = {
  PREVIEW_ENABLED: "true",
  PREVIEW_GATEWAY_DOMAIN: "preview.example.com",
  PREVIEW_PUBLIC_BASE_URL: "https://devbox.example.com",
};

describe("parsePreviewConfig", () => {
  it("is off by default and then requires nothing", () => {
    expect(parsePreviewConfig({})).toEqual({
      enabled: false,
      gatewayDomain: "",
      publicBaseUrl: "",
      maxConcurrentResumes: 5,
      idleKillMs: 3_600_000,
      accessNote: "",
    });
  });

  it("takes the access note as written, trimmed, up to 500 characters", () => {
    expect(
      parsePreviewConfig({ PREVIEW_ACCESS_NOTE: " Needs the <https://x.example|VPN>. " })
        .accessNote,
    ).toBe("Needs the <https://x.example|VPN>.");
    expect(() => parsePreviewConfig({ PREVIEW_ACCESS_NOTE: "x".repeat(501) })).toThrow(
      "PREVIEW_ACCESS_NOTE must be 500 characters or fewer",
    );
  });

  it("only the exact value true turns it on", () => {
    for (const v of ["TRUE", "1", "yes", " true", ""]) {
      expect(parsePreviewConfig({ ...ON, PREVIEW_ENABLED: v }).enabled).toBe(false);
    }
    expect(parsePreviewConfig(ON).enabled).toBe(true);
  });

  it("normalizes the domain and the base URL", () => {
    expect(
      parsePreviewConfig({
        PREVIEW_ENABLED: "true",
        PREVIEW_GATEWAY_DOMAIN: " Preview.Example.com ",
        PREVIEW_PUBLIC_BASE_URL: " https://devbox.example.com// ",
      }),
    ).toEqual({
      enabled: true,
      gatewayDomain: "preview.example.com",
      publicBaseUrl: "https://devbox.example.com",
      maxConcurrentResumes: 5,
      idleKillMs: 3_600_000,
      accessNote: "",
    });
  });

  it("takes the wake limit as a whole number of 1 or more", () => {
    expect(
      parsePreviewConfig({ ...ON, PREVIEW_MAX_CONCURRENT_RESUMES: " 12 " }).maxConcurrentResumes,
    ).toBe(12);
    for (const v of ["0", "-1", "2.5", "many"]) {
      expect(() => parsePreviewConfig({ PREVIEW_MAX_CONCURRENT_RESUMES: v })).toThrow(
        "PREVIEW_MAX_CONCURRENT_RESUMES must be a whole number",
      );
    }
  });

  it("requires both settings when on", () => {
    expect(() => parsePreviewConfig({ ...ON, PREVIEW_GATEWAY_DOMAIN: "" })).toThrow(
      "PREVIEW_GATEWAY_DOMAIN is required",
    );
    expect(() => parsePreviewConfig({ ...ON, PREVIEW_PUBLIC_BASE_URL: undefined })).toThrow(
      "PREVIEW_PUBLIC_BASE_URL is required",
    );
  });

  it("takes the preview idle time as a whole number of milliseconds", () => {
    expect(parsePreviewConfig({ IDLE_SANDBOX_KILL_MS_PREVIEW: " 7200000 " }).idleKillMs).toBe(
      7_200_000,
    );
    expect(parsePreviewConfig({ IDLE_SANDBOX_KILL_MS_PREVIEW: "0" }).idleKillMs).toBe(0);
    for (const v of ["-1", "1.5", "1h"]) {
      expect(() => parsePreviewConfig({ IDLE_SANDBOX_KILL_MS_PREVIEW: v })).toThrow(
        "IDLE_SANDBOX_KILL_MS_PREVIEW must be a whole number",
      );
    }
  });

  it("rejects a gateway domain that is not a bare domain name, on or off", () => {
    for (const v of [
      "https://preview.example.com",
      "preview.example.com:8443",
      "preview.example.com/path",
      "*.preview.example.com",
      "localhost",
      "pre view.example.com",
    ]) {
      expect(() => parsePreviewConfig({ ...ON, PREVIEW_GATEWAY_DOMAIN: v })).toThrow(
        "must be a domain name",
      );
      expect(() => parsePreviewConfig({ PREVIEW_GATEWAY_DOMAIN: v })).toThrow();
    }
  });

  it("rejects a base URL that is not a plain http or https URL", () => {
    for (const v of ["devbox.example.com", "ftp://devbox.example.com", "javascript:alert(1)"]) {
      expect(() => parsePreviewConfig({ ...ON, PREVIEW_PUBLIC_BASE_URL: v })).toThrow(
        "must be an absolute http or https URL",
      );
    }
    for (const v of ["https://devbox.example.com/devbox", "https://devbox.example.com/a/"]) {
      expect(() => parsePreviewConfig({ ...ON, PREVIEW_PUBLIC_BASE_URL: v })).toThrow(
        "must not have a path",
      );
    }
    for (const v of ["https://devbox.example.com?x=1", "https://devbox.example.com#top"]) {
      expect(() => parsePreviewConfig({ ...ON, PREVIEW_PUBLIC_BASE_URL: v })).toThrow(
        "must not have a query or a fragment",
      );
    }
  });
});
