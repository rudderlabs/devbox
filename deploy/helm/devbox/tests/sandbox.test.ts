// The sandbox lockdown: the pod template the
// OpenSandbox server merges into every sandbox, and the NetworkPolicies.
import { describe, expect, it } from "bun:test";
import { type Doc, renderWith } from "./render";

// Values the control plane's own variables could hold when Kubernetes expands
// the ones below them in the list.
const controlPlaneSecrets: Record<string, string> = {
  OPENSANDBOX_API_KEY: "real-api-key",
  DATABASE_URL: "postgres://real",
};

// Kubernetes' expansion of an env value, as in its
// third_party/forked/golang/expansion/expand.go: $(NAME) becomes the value of
// a variable defined earlier and stays as written when there is none, $$ is
// one $, and any other $ is itself.
function kubeletExpand(input: string, vars: Record<string, string>): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];
    if (ch !== "$" || next === undefined) {
      out += ch;
    } else if (next === "$") {
      out += "$";
      i += 1;
    } else if (next === "(") {
      const close = input.indexOf(")", i + 2);
      if (close === -1) {
        out += "$(";
        i += 1;
      } else {
        const name = input.slice(i + 2, close);
        out += name in vars ? vars[name] : `$(${name})`;
        i = close;
      }
    } else {
      out += `$${next}`;
      i += 1;
    }
  }
  return out;
}

const template = (r: Record<string, Doc>) =>
  Bun.YAML.parse(
    (r["ConfigMap/devbox/devbox-sandbox-template"] as Doc).data["batchsandbox-template.yaml"],
  ) as Doc;

describe("sandbox template", () => {
  it("locks sandboxes to iron-proxy with the public CA and no ServiceAccount token", async () => {
    expect(template(await renderWith(["base.yaml"]))).toEqual({
      metadata: {},
      spec: {
        replicas: 1,
        template: {
          metadata: {
            labels: { "app.kubernetes.io/part-of": "devbox", "app.kubernetes.io/component": "sandbox" },
          },
          spec: {
            restartPolicy: "Never",
            enableServiceLinks: false,
            automountServiceAccountToken: false,
            dnsPolicy: "None",
            dnsConfig: { nameservers: ["10.96.0.20"] },
            volumes: [{ name: "iron-proxy-ca", configMap: { name: "iron-proxy-ca-cert" } }],
            containers: [
              {
                name: "sandbox",
                volumeMounts: [{ name: "iron-proxy-ca", mountPath: "/run/iron-proxy", readOnly: true }],
              },
            ],
          },
        },
      },
    });
  });

  it("passes runtime class, scheduling, pull secrets and extra volumes through", async () => {
    const spec = template(await renderWith(["base.yaml", "sandbox-options.yaml"])).spec.template.spec;
    expect(spec.runtimeClassName).toBe("kata");
    expect(spec.tolerations).toEqual([{ key: "sandbox", operator: "Exists", effect: "NoSchedule" }]);
    expect(spec.nodeSelector).toEqual({ pool: "sandboxes" });
    expect(spec.imagePullSecrets).toEqual([{ name: "registry" }]);
    expect(spec.volumes).toEqual([
      { name: "iron-proxy-ca", configMap: { name: "iron-proxy-ca-cert" } },
      { name: "cache", emptyDir: {} },
    ]);
    expect(spec.containers[0].volumeMounts).toEqual([
      { name: "iron-proxy-ca", mountPath: "/run/iron-proxy", readOnly: true },
      { name: "cache", mountPath: "/cache" },
    ]);
  });

  it("runs the sandbox container privileged only when asked", async () => {
    const container = (r: Record<string, Doc>) => template(r).spec.template.spec.containers[0];
    expect(container(await renderWith(["base.yaml"])).securityContext).toBeUndefined();
    expect(container(await renderWith(["base.yaml", "sandbox-options.yaml"])).securityContext).toEqual({
      privileged: true,
    });
  });

  it("gives the control plane the sandboxes' extra env as one JSON object", async () => {
    const env = (r: Record<string, Doc>) =>
      (r["Deployment/devbox/devbox-control-plane"] as Doc).spec.template.spec.containers[0].env as Array<{
        name: string;
        value?: string;
      }>;
    const named = (r: Record<string, Doc>) => env(r).filter((e) => e.name === "SANDBOX_EXTRA_ENV");
    expect(named(await renderWith(["base.yaml"]))).toEqual([]);
    const [entry] = named(await renderWith(["base.yaml", "sandbox-options.yaml"]));
    // What the control plane's process gets: the kubelet expands the value first.
    expect(JSON.parse(kubeletExpand(entry?.value ?? "", controlPlaneSecrets))).toEqual({
      HARNESS_PLUGIN_ACME_CHECKS_MODE: "fast",
      STACK_URL: "http://127.0.0.1:9",
      SHELL_TEXT: "echo $(date) $HOME $$ $(OPENSANDBOX_API_KEY) $$(DATABASE_URL) end$",
    });
  });

  it("lets Kubernetes put none of the control plane's variables into the sandboxes' extra env", async () => {
    const r = await renderWith(["base.yaml", "sandbox-options.yaml"]);
    const env = (r["Deployment/devbox/devbox-control-plane"] as Doc).spec.template.spec.containers[0].env as Array<{
      name: string;
      value?: string;
    }>;
    const value = env.find((e) => e.name === "SANDBOX_EXTRA_ENV")?.value ?? "";
    // The rule itself: without the escape, the same text picks up the key.
    const written = "echo $(OPENSANDBOX_API_KEY) $$(DATABASE_URL)";
    expect(kubeletExpand(written, controlPlaneSecrets)).toBe("echo real-api-key $(DATABASE_URL)");
    // A function, because "$$" as a replacement string means one $ in JavaScript.
    const doubled = written.replaceAll("$", () => "$$");
    expect(doubled).toBe("echo $$(OPENSANDBOX_API_KEY) $$$$(DATABASE_URL)");
    expect(kubeletExpand(doubled, controlPlaneSecrets)).toBe(written);
    // The rendered value holds no reference Kubernetes would expand.
    const expanded = kubeletExpand(value, controlPlaneSecrets);
    expect(expanded).not.toContain("real-api-key");
    expect(expanded).not.toContain("postgres://real");
    // The key is defined above it in the list, so it is one Kubernetes could expand.
    const names = env.map((e) => e.name);
    expect(names.indexOf("OPENSANDBOX_API_KEY")).toBeGreaterThanOrEqual(0);
    expect(names.indexOf("OPENSANDBOX_API_KEY")).toBeLessThan(names.indexOf("SANDBOX_EXTRA_ENV"));
  });

  it("passes control-plane pull secrets to every control-plane image workload", async () => {
    const expected = [{ name: "control-plane-registry" }];
    const r = await renderWith(["base.yaml", "sandbox-options.yaml", "github-app.yaml"]);
    expect((r["Deployment/devbox/devbox-control-plane"] as Doc).spec.template.spec.imagePullSecrets).toEqual(expected);
    expect((r["Job/devbox/devbox-bootstrap"] as Doc).spec.template.spec.imagePullSecrets).toEqual(expected);
    expect((r["CronJob/devbox-sandboxes/devbox-snapshot-builder"] as Doc).spec.jobTemplate.spec.template.spec.imagePullSecrets).toEqual(expected);
    expect((r["Job/devbox-sandboxes/devbox-snapshot-builder-install"] as Doc).spec.template.spec.imagePullSecrets).toEqual(expected);
    expect((r["Deployment/devbox/devbox-github-token"] as Doc).spec.template.spec.imagePullSecrets).toEqual(expected);
    expect((r["Job/devbox/devbox-github-token-seed"] as Doc).spec.template.spec.imagePullSecrets).toEqual(expected);
  });

  it("points sandbox DNS, iron-proxy's Service and its proxy_ip at the same address", async () => {
    const r = await renderWith(["base.yaml"], ["ironProxy.clusterIP=10.100.0.77"]);
    const config = Bun.YAML.parse((r["ConfigMap/devbox/devbox-iron-proxy-config"] as Doc).data["config.yaml"]) as Doc;
    expect(template(r).spec.template.spec.dnsConfig.nameservers).toEqual(["10.100.0.77"]);
    expect((r["Service/devbox/devbox-iron-proxy"] as Doc).spec.clusterIP).toBe("10.100.0.77");
    expect(config.dns.proxy_ip).toBe("10.100.0.77");
  });
});

describe("NetworkPolicies", () => {
  it("allows sandboxes only iron-proxy out and only the OpenSandbox server in", async () => {
    const r = await renderWith(["base.yaml"]);
    expect((r["NetworkPolicy/devbox-sandboxes/devbox-sandbox"] as Doc).spec).toEqual({
      podSelector: { matchLabels: { "app.kubernetes.io/part-of": "devbox", "app.kubernetes.io/component": "sandbox" } },
      policyTypes: ["Ingress", "Egress"],
      ingress: [
        {
          from: [
            {
              namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "devbox" } },
              podSelector: { matchLabels: { "app.kubernetes.io/component": "opensandbox-server" } },
            },
          ],
        },
      ],
      egress: [
        {
          to: [
            {
              namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "devbox" } },
              podSelector: { matchLabels: { "app.kubernetes.io/component": "iron-proxy" } },
            },
          ],
          // Container ports: policies apply after the Service's port mapping.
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

  it("ships all five policies", async () => {
    const r = await renderWith(["base.yaml"]);
    expect(Object.keys(r).filter((k) => k.startsWith("NetworkPolicy/")).sort()).toEqual([
      "NetworkPolicy/devbox-sandboxes/devbox-sandbox",
      "NetworkPolicy/devbox-sandboxes/devbox-snapshot-builder",
      "NetworkPolicy/devbox/devbox-iron-proxy",
      "NetworkPolicy/devbox/devbox-opensandbox-server",
      "NetworkPolicy/devbox/devbox-postgres",
    ]);
  });
});

describe("Jira stays in the control plane", () => {
  it("no JIRA_* and no integrations Secret reach sandboxes or any other workload", async () => {
    const r = await renderWith(["base.yaml", "jira.yaml"]);
    const tpl = JSON.stringify(template(r));
    expect(tpl).not.toContain("JIRA_");
    expect(tpl).not.toContain("devbox-integrations");
    // Only the control plane's Deployment names a Jira setting or the Secret holding its token.
    const holders = Object.entries(r)
      .filter(([, doc]) => /JIRA_|devbox-integrations/.test(JSON.stringify(doc)))
      .map(([key]) => key);
    expect(holders).toEqual(["Deployment/devbox/devbox-control-plane"]);
  });
});

describe("ClickUp stays in the control plane", () => {
  it("no CLICKUP_* and no integrations Secret reach sandboxes or any other workload", async () => {
    const r = await renderWith(["base.yaml", "clickup.yaml"]);
    const tpl = JSON.stringify(template(r));
    expect(tpl).not.toContain("CLICKUP_");
    expect(tpl).not.toContain("devbox-integrations");
    // Only the control plane's Deployment names a ClickUp setting or the Secret holding its token.
    const holders = Object.entries(r)
      .filter(([, doc]) => /CLICKUP_|devbox-integrations/.test(JSON.stringify(doc)))
      .map(([key]) => key);
    expect(holders).toEqual(["Deployment/devbox/devbox-control-plane"]);
  });
});
