// The snapshot builder's install hook Job.
import { describe, expect, it } from "bun:test";
import { renderWith } from "./render";

describe("snapshot builder install hook", () => {
  // Helm never deletes hooks on uninstall, and the pod of a finished Job still
  // mounts the scratch PVC, whose pvc-protection then blocks
  // `helm uninstall --wait`. A failed Job stays, for its logs.
  it("is deleted once it succeeds", async () => {
    const job = (await renderWith(["base.yaml"]))["Job/devbox-sandboxes/devbox-snapshot-builder-install"];
    expect(job?.metadata.annotations).toEqual({
      "helm.sh/hook": "post-install",
      "helm.sh/hook-weight": "5",
      "helm.sh/hook-delete-policy": "before-hook-creation,hook-succeeded",
    });
  });

  // A chart PVC on a WaitForFirstConsumer class never binds before the
  // post-install hook that mounts it, and `helm --wait` waits for it first.
  // The bootstrap hook creates the claim instead (files/bootstrap.sh).
  it("declares no scratch PVC; the bootstrap hook creates it", async () => {
    const docs = await renderWith(["base.yaml"]);
    expect(Object.keys(docs).filter((k) => k.startsWith("PersistentVolumeClaim/"))).toEqual([]);
    const job = docs["Job/devbox/devbox-bootstrap"];
    const env = Object.fromEntries(
      job?.spec.template.spec.containers[0].env.map((e: { name: string; value: string }) => [e.name, e.value]),
    );
    expect(env).toMatchObject({
      SCRATCH_PVC: "devbox-repos-scratch",
      STORAGE_CLASS: "csi-hostpath-sc",
      WORKSPACE_SIZE: "15Gi",
    });
    const role = docs["Role/devbox-sandboxes/devbox-bootstrap"];
    expect(role?.rules).toContainEqual({ apiGroups: [""], resources: ["persistentvolumeclaims"], verbs: ["create"] });
    expect(role?.rules).toContainEqual({
      apiGroups: [""], resources: ["persistentvolumeclaims"], resourceNames: ["devbox-repos-scratch"], verbs: ["get"],
    });
  });

  // A class for workspaces only may carry a parameter that an empty volume is
  // refused with, such as an initialization rate for volumes restored from a
  // snapshot. So only the control plane, which restores workspaces, gets it.
  it("gives a workspace StorageClass to task workspaces only", async () => {
    const env = (docs: Awaited<ReturnType<typeof renderWith>>, key: string) =>
      Object.fromEntries(
        docs[key]?.spec.template.spec.containers[0].env.map((e: { name: string; value: string }) => [e.name, e.value]),
      );
    const unset = await renderWith(["base.yaml"]);
    expect(env(unset, "Deployment/devbox/devbox-control-plane").PVC_STORAGE_CLASS).toBe("csi-hostpath-sc");

    const docs = await renderWith(["base.yaml"], ["storage.workspaceStorageClass=workspaces-fast"]);
    expect(env(docs, "Deployment/devbox/devbox-control-plane").PVC_STORAGE_CLASS).toBe("workspaces-fast");
    expect(env(docs, "Job/devbox/devbox-bootstrap").STORAGE_CLASS).toBe("csi-hostpath-sc");
    expect(docs["StatefulSet/devbox/devbox-postgres"]?.spec.volumeClaimTemplates[0].spec.storageClassName).toBe(
      "csi-hostpath-sc",
    );
  });

  // `kubectl create job --from=cronjob` gives the Job a non-controller owner
  // reference, so the CronJob's history limits never prune it. A TTL on the
  // template covers scheduled, manual and hook Jobs alike.
  it("gives every builder Job a TTL after it finishes", async () => {
    const docs = await renderWith(["base.yaml"]);
    expect(docs["CronJob/devbox-sandboxes/devbox-snapshot-builder"]?.spec.jobTemplate.spec.ttlSecondsAfterFinished).toBe(600);
    expect(docs["Job/devbox-sandboxes/devbox-snapshot-builder-install"]?.spec.ttlSecondsAfterFinished).toBe(600);
  });

  // The builder names snapshots with the prefix and the control plane restores
  // only names that start with it, so the two must never differ.
  // `--set key=null` removes the key, which is what `helm upgrade
  // --reuse-values` leaves an install from before this value with.
  it.each([
    [[], "repos-"],
    [["snapshotBuilder.namePrefix=team-a-repos-"], "team-a-repos-"],
    [["snapshotBuilder.namePrefix=null"], "repos-"],
  ] as [string[], string][])("gives the builder and the control plane one snapshot name prefix (%p)", async (set, prefix) => {
    const docs = await renderWith(["base.yaml"], set);
    const prefixOf = (podSpec: { containers: { env: { name: string; value?: string }[] }[] } | undefined) =>
      podSpec?.containers[0].env.find((e) => e.name === "SNAPSHOT_NAME_PREFIX")?.value;
    expect(prefixOf(docs["CronJob/devbox-sandboxes/devbox-snapshot-builder"]?.spec.jobTemplate.spec.template.spec)).toBe(prefix);
    expect(prefixOf(docs["Job/devbox-sandboxes/devbox-snapshot-builder-install"]?.spec.template.spec)).toBe(prefix);
    expect(prefixOf(docs["Deployment/devbox/devbox-control-plane"]?.spec.template.spec)).toBe(prefix);
  });

  // Another job in the sandbox namespace may build the snapshots tasks start
  // from. The builder must keep its own prefix then: it prunes by it, and with
  // the other job's prefix it would delete that job's snapshots.
  it.each([
    [["workspace.snapshotNamePrefix=other-repos-"], "repos-", "other-repos-"],
    [["workspace.snapshotNamePrefix=other-repos-", "snapshotBuilder.namePrefix=team-a-repos-"], "team-a-repos-", "other-repos-"],
    [["workspace.snapshotNamePrefix="], "repos-", "repos-"],
    [["workspace.snapshotNamePrefix=null", "snapshotBuilder.namePrefix=team-a-repos-"], "team-a-repos-", "team-a-repos-"],
  ] as [string[], string, string][])(
    "lets the control plane restore from another prefix and leaves the builder's alone (%p)",
    async (set, builderPrefix, restorePrefix) => {
      const docs = await renderWith(["base.yaml"], set);
      const prefixOf = (podSpec: { containers: { env: { name: string; value?: string }[] }[] } | undefined) =>
        podSpec?.containers[0].env.find((e) => e.name === "SNAPSHOT_NAME_PREFIX")?.value;
      expect(prefixOf(docs["CronJob/devbox-sandboxes/devbox-snapshot-builder"]?.spec.jobTemplate.spec.template.spec)).toBe(builderPrefix);
      expect(prefixOf(docs["Job/devbox-sandboxes/devbox-snapshot-builder-install"]?.spec.template.spec)).toBe(builderPrefix);
      expect(prefixOf(docs["Deployment/devbox/devbox-control-plane"]?.spec.template.spec)).toBe(restorePrefix);
    },
  );

  // With `repos-` and `repos-images-` the builder would prune the other job's
  // snapshots down to `keep`; the other way round, tasks would start from
  // whichever snapshot is newest.
  it.each([
    [["workspace.snapshotNamePrefix=repos-images-"]],
    [["workspace.snapshotNamePrefix=repos-", "snapshotBuilder.namePrefix=repos-own-"]],
    [["workspace.snapshotNamePrefix=team-a-", "snapshotBuilder.namePrefix=team-a-repos-"]],
  ] as [string[]][])("refuses a restore prefix and a builder prefix of which one begins with the other (%p)", async (set) => {
    await expect(renderWith(["base.yaml"], set)).rejects.toThrow(/overlap: neither may begin with the other/);
  });

  it("refuses a restore prefix that is not a name prefix", async () => {
    await expect(renderWith(["base.yaml"], ["workspace.snapshotNamePrefix=Other_Repos"])).rejects.toThrow(/snapshotNamePrefix/);
  });
});
