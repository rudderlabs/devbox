import { describe, expect, it } from "bun:test";
import {
  parseGitlabBaseUrl,
  parseSandboxExtraEnv,
  parseSandboxGitIdentity,
  parseSandboxGitlabGitIdentity,
  parseSandboxLabels,
  parseSandboxRuntimeConfig,
} from "../sandboxConfig";

describe("parseSandboxRuntimeConfig", () => {
  it("defaults to the docker runtime and the local harness image", () => {
    expect(parseSandboxRuntimeConfig({})).toEqual({
      sandboxRuntime: "docker",
      baseImage: "devbox-dev:local",
      sandboxResourceMemory: "8Gi",
      pvcNamespace: "devbox-sandboxes",
      pvcStorageClass: "",
    });
  });

  it("parses every value on k8s", () => {
    expect(
      parseSandboxRuntimeConfig({
        SANDBOX_RUNTIME: "k8s",
        SANDBOX_IMAGE: "ghcr.io/acme/harness:1.2.3",
        SANDBOX_RESOURCE_MEMORY: "16Gi",
        PVC_NAMESPACE: "sandboxes",
        PVC_STORAGE_CLASS: "gp3",
      }),
    ).toEqual({
      sandboxRuntime: "k8s",
      baseImage: "ghcr.io/acme/harness:1.2.3",
      sandboxResourceMemory: "16Gi",
      pvcNamespace: "sandboxes",
      pvcStorageClass: "gp3",
    });
  });

  it("requires PVC_STORAGE_CLASS on k8s", () => {
    const error = new Error("PVC_STORAGE_CLASS is required when SANDBOX_RUNTIME=k8s");
    expect(() => parseSandboxRuntimeConfig({ SANDBOX_RUNTIME: "k8s" })).toThrow(error);
    expect(() =>
      parseSandboxRuntimeConfig({ SANDBOX_RUNTIME: "k8s", PVC_STORAGE_CLASS: "  " }),
    ).toThrow(error);
  });

  it("treats empty values as unset", () => {
    expect(
      parseSandboxRuntimeConfig({ SANDBOX_RUNTIME: "", SANDBOX_IMAGE: "", PVC_NAMESPACE: "" }),
    ).toEqual(parseSandboxRuntimeConfig({}));
  });

  it("rejects an unknown runtime", () => {
    expect(() => parseSandboxRuntimeConfig({ SANDBOX_RUNTIME: "podman" })).toThrow(
      new Error('SANDBOX_RUNTIME must be "k8s" or "docker" (got "podman")'),
    );
  });
});

describe("parseSandboxGitIdentity", () => {
  it("is undefined when neither is set", () => {
    expect(parseSandboxGitIdentity({ SANDBOX_GIT_NAME: " " })).toBeUndefined();
  });

  it("reads both", () => {
    expect(
      parseSandboxGitIdentity({ SANDBOX_GIT_NAME: " Ada ", SANDBOX_GIT_EMAIL: "ada@example.com" }),
    ).toEqual({ name: "Ada", email: "ada@example.com" });
  });

  it("requires both together", () => {
    expect(() => parseSandboxGitIdentity({ SANDBOX_GIT_NAME: "Ada" })).toThrow(
      new Error("SANDBOX_GIT_NAME and SANDBOX_GIT_EMAIL must be set together"),
    );
  });
});

describe("parseGitlabBaseUrl", () => {
  it("is undefined when unset or blank", () => {
    expect(parseGitlabBaseUrl({})).toBeUndefined();
    expect(parseGitlabBaseUrl({ GITLAB_BASE_URL: "  " })).toBeUndefined();
  });

  it("normalises the URL to its origin and path, without a trailing slash", () => {
    expect(parseGitlabBaseUrl({ GITLAB_BASE_URL: "https://gitlab.example.com/" })).toBe(
      "https://gitlab.example.com",
    );
    expect(parseGitlabBaseUrl({ GITLAB_BASE_URL: "https://example.com/gitlab/" })).toBe(
      "https://example.com/gitlab",
    );
  });

  it.each([
    ["gitlab.example.com", "must be an http(s) URL"],
    ["ftp://gitlab.example.com", "must be an http(s) URL"],
    ["https://gitlab.example.com:8443", "must use the default port"],
    ["https://user:pw@gitlab.example.com", "must not have a query, fragment or credentials"],
    ["https://gitlab.example.com/?x=1", "must not have a query, fragment or credentials"],
  ])("rejects %s", (raw, message) => {
    expect(() => parseGitlabBaseUrl({ GITLAB_BASE_URL: raw })).toThrow(message);
  });
});

describe("parseSandboxGitlabGitIdentity", () => {
  it("reads both, is undefined with neither, and refuses one without the other", () => {
    expect(parseSandboxGitlabGitIdentity({})).toBeUndefined();
    expect(
      parseSandboxGitlabGitIdentity({
        SANDBOX_GITLAB_GIT_NAME: " devbox ",
        SANDBOX_GITLAB_GIT_EMAIL: "2-devbox@users.noreply.git.example.com",
      }),
    ).toEqual({ name: "devbox", email: "2-devbox@users.noreply.git.example.com" });
    expect(() => parseSandboxGitlabGitIdentity({ SANDBOX_GITLAB_GIT_NAME: "devbox" })).toThrow(
      "SANDBOX_GITLAB_GIT_NAME and SANDBOX_GITLAB_GIT_EMAIL must be set together",
    );
  });
});

describe("parseSandboxLabels", () => {
  const parse = (value: string) => parseSandboxLabels({ SANDBOX_LABELS: value });

  it("is undefined when unset, empty or an empty object", () => {
    expect(parseSandboxLabels({})).toBeUndefined();
    expect(parse("  ")).toBeUndefined();
    expect(parse("{}")).toBeUndefined();
  });

  it("parses a JSON object of labels", () => {
    expect(
      parse(
        '{"app.kubernetes.io/part-of":"devbox","app.kubernetes.io/component":"sandbox","tier":""}',
      ),
    ).toEqual({
      "app.kubernetes.io/part-of": "devbox",
      "app.kubernetes.io/component": "sandbox",
      tier: "",
    });
  });

  it.each(["not json", "[]", '"a=b"', "null", "7"])(
    "rejects %s, which is not a JSON object",
    (value) => {
      expect(() => parse(value)).toThrow(
        new Error("SANDBOX_LABELS must be a JSON object of label names to values"),
      );
    },
  );

  it.each([
    "-starts-with-a-dash",
    "has space",
    "Upper.Case/prefix",
    "two/slashes/here",
    `${"a".repeat(64)}`,
  ])("rejects the name %s", (key) => {
    expect(() => parse(JSON.stringify({ [key]: "x" }))).toThrow(
      new Error(`SANDBOX_LABELS: "${key}" is not a label name`),
    );
  });

  it.each([["has space"], ["-dash"], ["a".repeat(64)], [7], [null], [{ nested: "x" }]])(
    "rejects the value %j",
    (value) => {
      expect(() => parse(JSON.stringify({ tier: value }))).toThrow(
        new Error('SANDBOX_LABELS: the value of "tier" is not a label value'),
      );
    },
  );

  it.each(["opensandbox.io/id", "batch-sandbox.sandbox.opensandbox.io/pod-index"])(
    "rejects %s, a label OpenSandbox sets itself",
    (key) => {
      expect(() => parse(JSON.stringify({ [key]: "x" }))).toThrow(
        new Error(`SANDBOX_LABELS: "${key}" uses a prefix OpenSandbox sets itself`),
      );
    },
  );

  it("accepts a prefix that only ends like OpenSandbox's", () => {
    expect(parse('{"notopensandbox.io/tier":"x"}')).toEqual({ "notopensandbox.io/tier": "x" });
  });

  it.each(["task_id", "external_id", "source"])(
    "rejects %s, which the control plane sets",
    (key) => {
      expect(() => parse(JSON.stringify({ [key]: "x" }))).toThrow(
        new Error(`SANDBOX_LABELS: "${key}" is set by the control plane on every sandbox`),
      );
    },
  );
});

describe("parseSandboxExtraEnv", () => {
  const parse = (value: unknown) =>
    parseSandboxExtraEnv({
      SANDBOX_EXTRA_ENV: typeof value === "string" ? value : JSON.stringify(value),
    });

  it("is empty when unset or blank", () => {
    expect(parseSandboxExtraEnv({})).toEqual({});
    expect(parseSandboxExtraEnv({ SANDBOX_EXTRA_ENV: "  " })).toEqual({});
    expect(parse({})).toEqual({});
  });

  it("returns the names and values as written", () => {
    expect(
      parse({
        HARNESS_PLUGIN_ACME_CHECKS_MODE: "fast",
        STACK_URL: "http://127.0.0.1:9",
        EMPTY: "",
      }),
    ).toEqual({
      HARNESS_PLUGIN_ACME_CHECKS_MODE: "fast",
      STACK_URL: "http://127.0.0.1:9",
      EMPTY: "",
    });
  });

  it("lets a deployment turn an experimental flag on for every sandbox", () => {
    expect(parse({ HARNESS_EXP_SOMETHING_NEW: "true" })).toEqual({
      HARNESS_EXP_SOMETHING_NEW: "true",
    });
  });

  it("rejects anything but a JSON object of strings", () => {
    const shape = "SANDBOX_EXTRA_ENV must be a JSON object of string values";
    expect(() => parse("{not json")).toThrow(new Error(`${shape} (it is not valid JSON)`));
    for (const value of ['["A=b"]', '"A=b"', "null", "3"]) {
      expect(() => parse(value)).toThrow(new Error(shape));
    }
    for (const value of [8080, true, null, ["x"], { nested: "x" }]) {
      expect(() => parse({ PORT: value })).toThrow(
        new Error("SANDBOX_EXTRA_ENV: the value of PORT must be a string"),
      );
    }
  });

  it("rejects a name that is not an environment variable name", () => {
    for (const name of ["", "1ST", "WITH-DASH", "WITH SPACE", "A=B"]) {
      expect(() => parse({ [name]: "x" })).toThrow(
        new Error(`SANDBOX_EXTRA_ENV: "${name}" is not a valid environment variable name`),
      );
    }
  });

  it("rejects a harness setting the control plane forwards", () => {
    for (const name of ["HARNESS_MODEL", "HARNESS_LLM_API_KEY", "HARNESS_PLANNING_MODEL"]) {
      expect(() => parse({ [name]: "x" })).toThrow(
        new Error(
          `SANDBOX_EXTRA_ENV: ${name} is a harness setting the control plane forwards; set it on the control plane instead`,
        ),
      );
    }
  });

  it("rejects a name the control plane sets or relies on", () => {
    for (const name of [
      "WORKSPACE",
      "HARNESS_TRUSTED_ORGS",
      "HARNESS_GITLAB_TRUSTED_USERS",
      "GITLAB_BASE_URL",
      "IRON_PROXY_EGRESS",
      "SSL_CERT_FILE",
      "GIT_AUTHOR_EMAIL",
      "DEVBOX_DIR",
      "HARNESS_EXP_SECURITY",
    ]) {
      expect(() => parse({ [name]: "x" })).toThrow(
        new Error(
          `SANDBOX_EXTRA_ENV: ${name} is set by the control plane and cannot be overridden`,
        ),
      );
    }
  });

  it("rejects the tokens git sends from a sandbox", () => {
    for (const name of [
      "GITHUB_TOKEN",
      "GITHUB_PROXY_TOKEN",
      "GITLAB_TOKEN",
      "GITLAB_PROXY_TOKEN",
    ]) {
      expect(() => parse({ [name]: "x" })).toThrow(
        new Error(
          `SANDBOX_EXTRA_ENV: ${name} is the token git sends from a sandbox; iron-proxy swaps in the real one, and a sandbox must not hold it`,
        ),
      );
    }
  });

  it("rejects every name with the harness's own prefix", () => {
    for (const name of [
      "DEVBOX_BOOTSTRAP_DIR",
      "DEVBOX_SCRIPTS_DIR",
      "DEVBOX_PROMPTS_DIR",
      "DEVBOX_SHARED_SKILLS_DIR",
      "DEVBOX_RUNTIME_DIR",
      "DEVBOX_ADDED_LATER",
    ]) {
      expect(() => parse({ [name]: "/workspace/x" })).toThrow(
        new Error(
          `SANDBOX_EXTRA_ENV: ${name} starts with DEVBOX_, which is for the harness's own settings`,
        ),
      );
    }
  });

  it("accepts a name that only resembles a refused one", () => {
    const env = { MY_DEVBOX_DIR: "/opt/x", GITHUB_TOKEN_HINT: "none", devbox_lower: "x" };
    expect(parse(env)).toEqual(env);
  });
});
