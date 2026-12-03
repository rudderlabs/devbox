// An OpenSandbox that is already in the cluster (opensandbox.enabled false):
// nothing of the bundled one is installed, the namespaces are the
// deployment's, and devbox's policies in the shared sandbox namespace select
// only devbox's own pods.
import { describe, expect, it } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CASES, CHART, type Doc, helmTemplate, parseManifests, type Rendered, renderWith } from "./render";

const VALUES = join(import.meta.dir, "values");
const FILES = ["base.yaml", "existing-opensandbox.yaml"];
// tests/values/existing-opensandbox.yaml: the release is in `agents`, the
// server in `sandbox-system`, its sandboxes in `shared-sandboxes`.
const NS = "agents";
const SANDBOX_NS = "shared-sandboxes";
const SANDBOX_LABELS = { "app.kubernetes.io/part-of": "devbox", "app.kubernetes.io/component": "sandbox" };

const render = (set: string[] = [], setJson: string[] = []) => renderWith(FILES, set, setJson, NS);
const env = (r: Rendered): Doc[] =>
  (r[`Deployment/${NS}/devbox-control-plane`] as Doc).spec.template.spec.containers[0].env;
const envValue = (r: Rendered, name: string) => env(r).find((e) => e.name === name);

async function failure(set: string[], files = FILES, namespace = NS, setJson: string[] = []): Promise<string> {
  const r = await helmTemplate(
    [
      ...files.flatMap((f) => ["-f", join(VALUES, f)]),
      ...set.flatMap((s) => ["--set", s]),
      ...setJson.flatMap((s) => ["--set-json", s]),
    ],
    namespace,
  );
  expect(r.code).not.toBe(0);
  return r.stderr;
}

describe("an existing OpenSandbox", () => {
  it("installs nothing of the bundled OpenSandbox", async () => {
    // The raw output, CRDs included: parseManifests would drop nothing either.
    const r = await render();
    const kinds = new Set(Object.values(r).map((doc) => doc.kind));
    for (const kind of ["CustomResourceDefinition", "ClusterRole", "ClusterRoleBinding", "Namespace"]) {
      expect(kinds.has(kind)).toBe(false);
    }
    expect(Object.keys(r).filter((key) => /opensandbox/i.test(key))).toEqual([]);
    // Only the control plane and its own helpers run: no controller, no server.
    expect(Object.keys(r).filter((key) => key.startsWith("Deployment/")).sort()).toEqual([
      `Deployment/${NS}/devbox-control-plane`,
      `Deployment/${NS}/devbox-iron-proxy`,
    ]);
  });

  it("puts every object in the release namespace or the given sandbox namespace", async () => {
    const namespaces = new Set(Object.values(await render()).map((doc) => doc.metadata.namespace));
    expect([...namespaces].sort()).toEqual([NS, SANDBOX_NS]);
  });

  it("points the control plane at the given server, key and namespace", async () => {
    const r = await render();
    expect(envValue(r, "OPENSANDBOX_DOMAIN")?.value).toBe("opensandbox-server.sandbox-system:80");
    expect(envValue(r, "OPENSANDBOX_API_KEY")?.valueFrom).toEqual({
      secretKeyRef: { name: "sandbox-server-key", key: "api-key" },
    });
    expect(envValue(r, "PVC_NAMESPACE")?.value).toBe(SANDBOX_NS);
  });

  it("quotes the API key Secret's name, so one made of digits stays a string", async () => {
    const r = await render([], ['existingOpenSandbox.apiKeySecret="20261201"']);
    expect(envValue(r, "OPENSANDBOX_API_KEY")?.valueFrom).toEqual({
      secretKeyRef: { name: "20261201", key: "api-key" },
    });
  });

  it("sends no API key to a server that has none", async () => {
    const r = await render(["existingOpenSandbox.apiKeySecret="]);
    expect(envValue(r, "OPENSANDBOX_API_KEY")).toBeUndefined();
    expect(envValue(r, "OPENSANDBOX_DOMAIN")?.value).toBe("opensandbox-server.sandbox-system:80");
  });

  it("has the control plane label each sandbox, with sandbox.podLabels", async () => {
    const r = await render();
    expect(JSON.parse(envValue(r, "SANDBOX_LABELS")?.value)).toEqual({
      ...SANDBOX_LABELS,
      "example.com/egress": "proxied",
    });
    const plain = await render([], ["sandbox.podLabels={}"]);
    expect(JSON.parse(envValue(plain, "SANDBOX_LABELS")?.value)).toEqual(SANDBOX_LABELS);
  });

  it("lets only the existing server in and only iron-proxy out of devbox's sandboxes", async () => {
    const r = await render();
    expect((r[`NetworkPolicy/${SANDBOX_NS}/devbox-sandbox`] as Doc).spec).toEqual({
      podSelector: { matchLabels: SANDBOX_LABELS },
      policyTypes: ["Ingress", "Egress"],
      ingress: [
        {
          from: [
            {
              namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "sandbox-system" } },
              podSelector: { matchLabels: { "app.kubernetes.io/name": "opensandbox-server" } },
            },
          ],
        },
      ],
      egress: [
        {
          to: [
            {
              namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": NS } },
              podSelector: { matchLabels: { "app.kubernetes.io/component": "iron-proxy" } },
            },
          ],
          ports: [
            { protocol: "UDP", port: 5353 },
            { protocol: "TCP", port: 5353 },
            { protocol: "TCP", port: 8080 },
            { protocol: "TCP", port: 8443 },
          ],
        },
      ],
    });
  });

  it("admits to iron-proxy only pods with both of devbox's sandbox labels", async () => {
    const r = await render();
    expect((r[`NetworkPolicy/${NS}/devbox-iron-proxy`] as Doc).spec.ingress[0].from).toEqual([
      {
        namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": SANDBOX_NS } },
        podSelector: { matchLabels: SANDBOX_LABELS },
      },
    ]);
  });

  it("selects only devbox's own pods in every policy in the shared namespace", async () => {
    const r = await render();
    const shared = Object.entries(r).filter(([key]) => key.startsWith(`NetworkPolicy/${SANDBOX_NS}/`));
    expect(shared.map(([key]) => key).sort()).toEqual([
      `NetworkPolicy/${SANDBOX_NS}/devbox-sandbox`,
      `NetworkPolicy/${SANDBOX_NS}/devbox-snapshot-builder`,
    ]);
    for (const [, policy] of shared) {
      expect(policy.spec.podSelector.matchLabels["app.kubernetes.io/part-of"]).toBe("devbox");
      expect(policy.spec.podSelector.matchLabels["app.kubernetes.io/component"]).toBeString();
    }
    // The snapshot builder's pods carry both labels the policy selects by.
    const builder = (r[`CronJob/${SANDBOX_NS}/devbox-snapshot-builder`] as Doc).spec.jobTemplate.spec.template;
    expect(builder.metadata.labels).toEqual(
      (r[`NetworkPolicy/${SANDBOX_NS}/devbox-snapshot-builder`] as Doc).spec.podSelector.matchLabels,
    );
  });

  it("puts no policy on a server it does not run", async () => {
    const policies = Object.keys(await render()).filter((key) => key.startsWith("NetworkPolicy/"));
    expect(policies.sort()).toEqual([
      `NetworkPolicy/${NS}/devbox-iron-proxy`,
      `NetworkPolicy/${NS}/devbox-postgres`,
      `NetworkPolicy/${SANDBOX_NS}/devbox-sandbox`,
      `NetworkPolicy/${SANDBOX_NS}/devbox-snapshot-builder`,
    ]);
  });

  it("generates no API key and names the CA ConfigMap as devbox's own", async () => {
    const r = await render();
    const job = (r[`Job/${NS}/devbox-bootstrap`] as Doc).spec.template.spec.containers[0];
    const jobEnv = Object.fromEntries((job.env as Doc[]).map((e) => [e.name, e.value]));
    expect(jobEnv.BUNDLED_OPENSANDBOX).toBe("false");
    expect(jobEnv.CA_CONFIGMAP).toBe("devbox-iron-proxy-ca-cert");
    expect(jobEnv.SANDBOX_NAMESPACE).toBe(SANDBOX_NS);
    expect(jobEnv.RELEASE_NAMESPACE).toBe(NS);
    const named = (key: string) =>
      (r[key] as Doc).rules.flatMap((rule: Doc) => rule.resourceNames ?? []) as string[];
    expect(named(`Role/${NS}/devbox-bootstrap`)).not.toContain("devbox-opensandbox");
    expect(named(`Role/${SANDBOX_NS}/devbox-bootstrap`)).toContain("devbox-iron-proxy-ca-cert");
    expect(named(`Role/${SANDBOX_NS}/devbox-bootstrap`)).not.toContain("iron-proxy-ca-cert");
  });

  it("renders the pod template as a reference, without devbox's labels", async () => {
    const r = await render();
    const configMap = r[`ConfigMap/${NS}/devbox-sandbox-template`] as Doc;
    expect(configMap.metadata.annotations).toEqual({ "devbox.io/reference-only": "true" });
    const template = Bun.YAML.parse(configMap.data["batchsandbox-template.yaml"]) as Doc;
    // A template is for every sandbox of its server; the labels are set per
    // sandbox by the control plane.
    expect(template.spec.template.metadata).toBeUndefined();
    expect(template.spec.template.spec).toEqual({
      restartPolicy: "Never",
      enableServiceLinks: false,
      automountServiceAccountToken: false,
      dnsPolicy: "None",
      dnsConfig: { nameservers: ["10.96.0.20"] },
      volumes: [{ name: "iron-proxy-ca", configMap: { name: "devbox-iron-proxy-ca-cert" } }],
      containers: [
        {
          name: "sandbox",
          volumeMounts: [{ name: "iron-proxy-ca", mountPath: "/run/iron-proxy", readOnly: true }],
        },
      ],
    });
  });

  it("also installs in namespace devbox", async () => {
    const r = await renderWith(FILES);
    expect(Object.keys(r)).toContain("Deployment/devbox/devbox-control-plane");
    expect(Object.keys(r).filter((key) => /opensandbox/i.test(key))).toEqual([]);
  });

  it.each([
    [["existingOpenSandbox.address="], "opensandbox.enabled is false: existingOpenSandbox.address is required"],
    [
      ["existingOpenSandbox.sandboxNamespace="],
      "opensandbox.enabled is false: existingOpenSandbox.sandboxNamespace is required",
    ],
    [
      ["existingOpenSandbox.serverNamespace="],
      "opensandbox.enabled is false: existingOpenSandbox.serverNamespace is required",
    ],
    [
      ["existingOpenSandbox.address=http://opensandbox-server:80"],
      "existingOpenSandbox.address: must be <host>:<port> without a scheme or a path",
    ],
    [
      ["existingOpenSandbox.address=opensandbox-server.sandbox-system"],
      "existingOpenSandbox.address: must be <host>:<port> without a scheme or a path",
    ],
    [
      ["existingOpenSandbox.address=opensandbox-server:80/v1"],
      "existingOpenSandbox.address: must be <host>:<port> without a scheme or a path",
    ],
    [
      ["existingOpenSandbox.sandboxNamespace=Shared_Sandboxes"],
      'existingOpenSandbox.sandboxNamespace: "Shared_Sandboxes" is not a namespace name',
    ],
    [
      [`existingOpenSandbox.sandboxNamespace=${NS}`],
      "existingOpenSandbox.sandboxNamespace: sandboxes cannot run in the release namespace",
    ],
  ])("refuses %j", async (set, message) => {
    expect(await failure(set)).toContain(message);
  });

  it("refuses an existing server without labels to select its pods by", async () => {
    expect(await failure([], FILES, NS, ["existingOpenSandbox.serverPodLabels={}"])).toContain(
      "opensandbox.enabled is false: existingOpenSandbox.serverPodLabels is required",
    );
  });
});

describe("the bundled OpenSandbox", () => {
  it("refuses existingOpenSandbox values, which would otherwise be ignored", async () => {
    expect(await failure(["existingOpenSandbox.address=opensandbox-server.sandbox-system:80"], ["base.yaml"], "devbox")).toContain(
      "existingOpenSandbox.address is set but opensandbox.enabled is true: set opensandbox.enabled to false",
    );
  });

  it("still refuses a release namespace other than devbox, and says what allows one", async () => {
    expect(await failure([], ["base.yaml"], NS)).toContain(
      "another namespace needs an existing OpenSandbox (opensandbox.enabled false)",
    );
  });

  // `helm upgrade --reuse-values` renders the new templates with the values
  // the release was installed with, the old chart's defaults included, so the
  // keys this mode added are missing: Helm does not add the new chart's
  // defaults. `helm template` always adds them, so the test renders a copy of
  // the chart whose values.yaml has the three keys taken out.
  it("renders the same manifests when its values predate opensandbox.enabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "devbox-old-values-"));
    try {
      const copy = join(dir, "chart");
      await cp(CHART, copy, { recursive: true });
      const values = Bun.YAML.parse(await Bun.file(join(CHART, "values.yaml")).text()) as Doc;
      // The keys are there to take out, or this test would prove nothing.
      expect(values.opensandbox.enabled).toBe(true);
      expect(values.existingOpenSandbox).toBeDefined();
      expect(values.sandbox.podLabels).toEqual({});
      delete values.opensandbox.enabled;
      delete values.existingOpenSandbox;
      delete values.sandbox.podLabels;
      // JSON is YAML.
      await Bun.write(join(copy, "values.yaml"), JSON.stringify(values, null, 2));

      for (const name of ["defaults", "sandbox-options", "github-app"]) {
        const args = (CASES[name] as string[]).flatMap((f) => ["-f", join(VALUES, f)]);
        const old = await helmTemplate(args, "devbox", copy);
        const current = await helmTemplate(args);
        expect(old.stderr).not.toContain("Error");
        expect(old.code).toBe(0);
        const manifests = parseManifests(old.stdout);
        // The bundled OpenSandbox is installed, CRDs and server included.
        expect(Object.keys(manifests)).toContain("Deployment/devbox/opensandbox-server");
        expect(Object.values(manifests).some((doc) => doc.kind === "CustomResourceDefinition")).toBe(true);
        expect(manifests).toEqual(parseManifests(current.stdout));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gets sandbox.podLabels from the pod template, not from the control plane", async () => {
    const r = await renderWith(["base.yaml"], [], ['sandbox.podLabels={"example.com/egress":"proxied"}']);
    const template = Bun.YAML.parse(
      (r["ConfigMap/devbox/devbox-sandbox-template"] as Doc).data["batchsandbox-template.yaml"],
    ) as Doc;
    expect(template.spec.template.metadata.labels).toEqual({ ...SANDBOX_LABELS, "example.com/egress": "proxied" });
    const names = (r["Deployment/devbox/devbox-control-plane"] as Doc).spec.template.spec.containers[0].env.map(
      (e: Doc) => e.name,
    );
    expect(names).not.toContain("SANDBOX_LABELS");
    // The policies select by devbox's two labels, whatever else a pod carries.
    expect((r["NetworkPolicy/devbox-sandboxes/devbox-sandbox"] as Doc).spec.podSelector.matchLabels).toEqual(
      SANDBOX_LABELS,
    );
  });
});

describe("sandbox.podLabels", () => {
  it.each([
    "app.kubernetes.io/part-of",
    "app.kubernetes.io/component",
    "opensandbox.io/id",
    "batch-sandbox.sandbox.opensandbox.io/pod-index",
    "task_id",
    "external_id",
    "source",
  ])("refuses %s, which devbox or OpenSandbox sets", async (key) => {
    const stderr = await failure([], ["base.yaml"], "devbox", [`sandbox.podLabels=${JSON.stringify({ [key]: "x" })}`]);
    expect(stderr).toContain(`sandbox.podLabels: "${key}" is set by devbox or OpenSandbox; use another name`);
  });

  it.each([
    ['{"example.com/egress":"not a label value"}', "does not match pattern"],
    ['{"-bad":"x"}', "does not match pattern"],
    ['{"example.com/egress":7}', "got number, want string"],
  ])("refuses %s (not a label)", async (json, message) => {
    expect(await failure([], ["base.yaml"], "devbox", [`sandbox.podLabels=${json}`])).toContain(message);
  });
});

describe("the raw render with an existing OpenSandbox", () => {
  it("holds no CustomResourceDefinition", async () => {
    const r = await helmTemplate(FILES.flatMap((f) => ["-f", join(VALUES, f)]), NS);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("CustomResourceDefinition");
    expect(Object.keys(parseManifests(r.stdout)).length).toBeGreaterThan(20);
  });
});
