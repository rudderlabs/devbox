import { describe, expect, test } from "bun:test";
import { resolvePackages } from "./submit-bun-lock";

const lock = (workspaces: unknown, packages: unknown, lockfileVersion = 1) =>
  JSON.stringify({ lockfileVersion, workspaces, packages });

describe("resolvePackages", () => {
  test("separates direct from indirect and runtime from development", () => {
    const resolved = resolvePackages(
      lock(
        { "": { dependencies: { app: "1" }, devDependencies: { tool: "1" } } },
        {
          app: ["app@1.0.0", "", { dependencies: { "@scope/shared": "1" } }, "sha"],
          tool: ["tool@1.0.0", "", { dependencies: { "@scope/shared": "1", only: "1" } }, "sha"],
          "@scope/shared": ["@scope/shared@1.2.3", "", {}, "sha"],
          only: ["only@2.0.0", "", {}, "sha"],
        },
      ),
    );
    expect(resolved).toEqual({
      "pkg:npm/app@1.0.0": {
        package_url: "pkg:npm/app@1.0.0",
        relationship: "direct",
        scope: "runtime",
        dependencies: ["pkg:npm/%40scope/shared@1.2.3"],
      },
      "pkg:npm/tool@1.0.0": {
        package_url: "pkg:npm/tool@1.0.0",
        relationship: "direct",
        scope: "development",
        dependencies: ["pkg:npm/%40scope/shared@1.2.3", "pkg:npm/only@2.0.0"],
      },
      "pkg:npm/%40scope/shared@1.2.3": {
        package_url: "pkg:npm/%40scope/shared@1.2.3",
        relationship: "indirect",
        scope: "runtime",
        dependencies: [],
      },
      "pkg:npm/only@2.0.0": {
        package_url: "pkg:npm/only@2.0.0",
        relationship: "indirect",
        scope: "development",
        dependencies: [],
      },
    });
  });

  test("a nested version wins over the top-level one for its parent only", () => {
    const resolved = resolvePackages(
      lock(
        { "": { dependencies: { "@s/a": "1", b: "1" } } },
        {
          "@s/a": ["@s/a@1.0.0", "", { dependencies: { dep: "1" } }, "sha"],
          b: ["b@1.0.0", "", { dependencies: { dep: "2" } }, "sha"],
          dep: ["dep@2.0.0", "", {}, "sha"],
          "@s/a/dep": ["dep@1.0.0", "", {}, "sha"],
        },
      ),
    );
    expect(resolved["pkg:npm/%40s/a@1.0.0"]?.dependencies).toEqual(["pkg:npm/dep@1.0.0"]);
    expect(resolved["pkg:npm/b@1.0.0"]?.dependencies).toEqual(["pkg:npm/dep@2.0.0"]);
  });

  test("submits an aliased package under its real name", () => {
    const resolved = resolvePackages(
      lock(
        { "": { dependencies: { alias: "npm:real@1" } } },
        { alias: ["real@1.0.0", "", {}, ""] },
      ),
    );
    expect(Object.keys(resolved)).toEqual(["pkg:npm/real@1.0.0"]);
  });

  test("reads the dependencies of every workspace", () => {
    const resolved = resolvePackages(
      lock(
        { "": { name: "root" }, "packages/api": { name: "api", dependencies: { dep: "1" } } },
        {
          api: ["api@workspace:packages/api"],
          dep: ["dep@2.0.0", "", {}, ""],
          "api/dep": ["dep@1.0.0", "", {}, ""],
        },
      ),
    );
    expect(resolved["pkg:npm/dep@1.0.0"]?.relationship).toBe("direct");
    expect(Object.keys(resolved)).not.toContain("pkg:npm/api@workspace");
  });

  test("keeps a package that nothing reaches as runtime", () => {
    const resolved = resolvePackages(lock({ "": {} }, { lost: ["lost@1.0.0", "", {}, ""] }));
    expect(resolved["pkg:npm/lost@1.0.0"]?.scope).toBe("runtime");
  });

  test("allows an absent optional dependency or optional peer", () => {
    const info = {
      optionalDependencies: { mac: "1" },
      peerDependencies: { peer: "1" },
      optionalPeers: ["peer"],
    };
    const resolved = resolvePackages(
      lock({ "": { dependencies: { app: "1" } } }, { app: ["app@1.0.0", "", info, ""] }),
    );
    expect(resolved["pkg:npm/app@1.0.0"]?.dependencies).toEqual([]);
  });

  test.each([
    { kind: "dependency", info: { dependencies: { gone: "1" } } },
    { kind: "peer", info: { peerDependencies: { gone: "1" } } },
    {
      kind: "dependency that is also an optional peer",
      info: {
        dependencies: { gone: "1" },
        peerDependencies: { gone: "1" },
        optionalPeers: ["gone"],
      },
    },
  ])("fails on a missing required $kind", ({ info }) => {
    expect(() =>
      resolvePackages(
        lock({ "": { dependencies: { app: "1" } } }, { app: ["app@1.0.0", "", info, ""] }),
      ),
    ).toThrow('no package for "gone"');
  });

  test("reads lockfile version 2", () => {
    const resolved = resolvePackages(lock({ "": {} }, { app: ["app@1.0.0", "", {}, ""] }, 2));
    expect(Object.keys(resolved)).toEqual(["pkg:npm/app@1.0.0"]);
  });

  test("fails on a lockfile version it does not know", () => {
    expect(() => resolvePackages(lock({ "": {} }, {}, 3))).toThrow(
      "unsupported bun.lock version 3",
    );
  });

  test.each([
    {
      path: "control-plane/bun.lock",
      direct: ["hono", "winston", "%40linear/sdk", "drizzle-kit"],
      indirect: ["logform", "%40colors/colors", "esbuild"],
    },
    {
      path: "cli/bun.lock",
      direct: ["commander", "hono", "typescript"],
      indirect: ["bun-types", "undici-types", "%40types/node"],
    },
  ])("reads $path", async ({ path, direct, indirect }) => {
    const lockfile = Bun.file(new URL(`../../${path}`, import.meta.url));
    const resolved = Object.values(resolvePackages(await lockfile.text()));
    const relationshipsOf = (name: string) => [
      ...new Set(
        resolved
          .filter((entry) => entry.package_url.startsWith(`pkg:npm/${name}@`))
          .map((entry) => entry.relationship),
      ),
    ];
    for (const name of direct) expect([name, relationshipsOf(name)]).toEqual([name, ["direct"]]);
    for (const name of indirect) {
      expect([name, relationshipsOf(name)]).toEqual([name, ["indirect"]]);
    }
  });
});
