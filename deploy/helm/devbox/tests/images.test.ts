// The image references the chart renders from images.*.
import { describe, expect, it } from "bun:test";
import { type Rendered, renderWith } from "./render";

const image = (docs: Rendered, key: string) => docs[key]?.spec.template.spec.containers[0].image;
const cronImage = (docs: Rendered, key: string) =>
  docs[key]?.spec.jobTemplate.spec.template.spec.containers[0].image;
const sandboxImage = (docs: Rendered) =>
  docs["Deployment/devbox/devbox-control-plane"]?.spec.template.spec.containers[0].env.find(
    (e: { name: string }) => e.name === "SANDBOX_IMAGE",
  )?.value;

describe("image tags", () => {
  it("gives both images images.tag when no tag of their own is set", async () => {
    const docs = await renderWith(["base.yaml"], ["images.tag=1.2.3"]);
    expect(image(docs, "Deployment/devbox/devbox-control-plane")).toBe("rudderlabs/devbox-control-plane:1.2.3");
    expect(sandboxImage(docs)).toBe("rudderlabs/devbox-harness:1.2.3");
  });

  // An image built on the published harness image has its own versions, and
  // a pinned image has a digest. Neither should move the other image.
  it("lets each image have a tag of its own", async () => {
    const docs = await renderWith(
      ["base.yaml"],
      ["images.tag=1.2.3", "images.harnessTag=7.0.0@sha256:abc", "images.harness=registry.example/harness"],
    );
    expect(sandboxImage(docs)).toBe("registry.example/harness:7.0.0@sha256:abc");
    expect(image(docs, "Deployment/devbox/devbox-control-plane")).toBe("rudderlabs/devbox-control-plane:1.2.3");

    const pinned = await renderWith(["base.yaml"], ["images.tag=1.2.3", "images.controlPlaneTag=1.2.3@sha256:def"]);
    expect(sandboxImage(pinned)).toBe("rudderlabs/devbox-harness:1.2.3");
    // Every workload that runs the control-plane image follows it.
    for (const key of ["Deployment/devbox/devbox-control-plane", "Job/devbox/devbox-bootstrap"]) {
      expect(image(pinned, key)).toBe("rudderlabs/devbox-control-plane:1.2.3@sha256:def");
    }
    expect(cronImage(pinned, "CronJob/devbox-sandboxes/devbox-snapshot-builder")).toBe(
      "rudderlabs/devbox-control-plane:1.2.3@sha256:def",
    );
    expect(image(pinned, "Job/devbox-sandboxes/devbox-snapshot-builder-install")).toBe(
      "rudderlabs/devbox-control-plane:1.2.3@sha256:def",
    );
  });
});
