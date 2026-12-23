// GitHub's dependency graph does not read bun.lock, so Dependabot alerts miss indirect packages.
// This submits the resolved packages: https://docs.github.com/rest/dependency-graph/dependency-submission

type DependencyMap = Record<string, string>;

interface DependencyInfo {
  dependencies?: DependencyMap;
  devDependencies?: DependencyMap;
  optionalDependencies?: DependencyMap;
  peerDependencies?: DependencyMap;
  optionalPeers?: string[];
}

interface BunLock {
  lockfileVersion: number;
  workspaces: Record<string, DependencyInfo & { name?: string }>;
  packages: Record<string, [string, ...unknown[]]>;
}

export interface ResolvedPackage {
  package_url: string;
  relationship: "direct" | "indirect";
  scope: "runtime" | "development";
  dependencies: string[];
}

function identity(entry: [string, ...unknown[]]): { name: string; version: string } {
  const at = entry[0].indexOf("@", 1);
  return { name: entry[0].slice(0, at), version: entry[0].slice(at + 1) };
}

function packageUrl(entry: [string, ...unknown[]]): string | undefined {
  const { name, version } = identity(entry);
  if (!/^\d/.test(version)) return undefined;
  return `pkg:npm/${name.replaceAll("@", "%40")}@${encodeURIComponent(version)}`;
}

function infoOf(entry: [string, ...unknown[]]): DependencyInfo {
  return (entry.find((part) => typeof part === "object" && part !== null) ?? {}) as DependencyInfo;
}

function pathSegments(key: string): string[] {
  return key.match(/@[^/]+\/[^/]+|[^/]+/g) ?? [];
}

export function resolvePackages(text: string): Record<string, ResolvedPackage> {
  const lock = Bun.JSONC.parse(text) as BunLock;
  if (![1, 2].includes(lock.lockfileVersion)) {
    throw new Error(`unsupported bun.lock version ${lock.lockfileVersion}`);
  }

  // A nested key such as "axios/https-proxy-agent" overrides the top-level package for "axios".
  const resolve = (from: string, name: string): string | undefined => {
    const parents = pathSegments(from);
    for (let depth = parents.length; depth >= 0; depth--) {
      const key = [...parents.slice(0, depth), name].join("/");
      if (Object.hasOwn(lock.packages, key)) return key;
    }
    return undefined;
  };

  const resolveAll = (from: string, info: DependencyInfo, includeDev = false): string[] => {
    const required = { ...info.dependencies, ...(includeDev ? info.devDependencies : {}) };
    const optional = [
      ...Object.keys(info.optionalDependencies ?? {}),
      ...(info.optionalPeers ?? []).filter((name) => !Object.hasOwn(required, name)),
    ];
    const names = [
      ...Object.keys(required),
      ...Object.keys(info.peerDependencies ?? {}),
      ...optional,
    ];
    const keys: string[] = [];
    for (const name of new Set(names)) {
      const key = resolve(from, name);
      if (key !== undefined) keys.push(key);
      else if (!optional.includes(name)) {
        throw new Error(`bun.lock has no package for "${name}", required by "${from || "root"}"`);
      }
    }
    return keys;
  };

  const direct = new Set<string>();
  const runtimeRoots: string[] = [];
  const allRoots: string[] = [];
  for (const [path, workspace] of Object.entries(lock.workspaces)) {
    const from = path === "" ? "" : (workspace.name ?? "");
    runtimeRoots.push(...resolveAll(from, workspace));
    allRoots.push(...resolveAll(from, workspace, true));
  }
  for (const key of allRoots) direct.add(key);

  const reach = (roots: string[]): Set<string> => {
    const seen = new Set<string>();
    const queue = [...roots];
    for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
      const entry = lock.packages[key];
      if (entry === undefined || seen.has(key)) continue;
      seen.add(key);
      queue.push(...resolveAll(key, infoOf(entry)));
    }
    return seen;
  };
  const runtime = reach(runtimeRoots);
  const reachable = reach(allRoots);

  const resolved: Record<string, ResolvedPackage> = {};
  for (const [key, entry] of Object.entries(lock.packages)) {
    const url = packageUrl(entry);
    if (url === undefined) {
      if (!identity(entry).version.startsWith("workspace:")) {
        console.warn(`not an npm registry package, so not submitted: ${entry[0]}`);
      }
      continue;
    }
    const previous = resolved[url];
    const dependencies = resolveAll(key, infoOf(entry)).flatMap((dependency) => {
      const target = lock.packages[dependency];
      return (target && packageUrl(target)) ?? [];
    });
    // An unreachable package counts as runtime, so a gap in this walk cannot hide an alert.
    const isRuntime = runtime.has(key) || !reachable.has(key);
    resolved[url] = {
      package_url: url,
      relationship: direct.has(key) || previous?.relationship === "direct" ? "direct" : "indirect",
      scope: isRuntime || previous?.scope === "runtime" ? "runtime" : "development",
      dependencies: [...new Set([...(previous?.dependencies ?? []), ...dependencies])],
    };
  }
  return resolved;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function main(lockfiles: string[]): Promise<void> {
  if (lockfiles.length === 0) throw new Error("usage: submit-bun-lock.ts <bun.lock>...");
  const manifests: Record<string, unknown> = {};
  for (const path of lockfiles) {
    const resolved = resolvePackages(await Bun.file(path).text());
    manifests[path] = { name: path, file: { source_location: path }, resolved };
    console.log(`${path}: ${Object.keys(resolved).length} packages`);
  }

  const repository = env("GITHUB_REPOSITORY");
  const response = await fetch(
    `${env("GITHUB_API_URL")}/repos/${repository}/dependency-graph/snapshots`,
    {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${env("GITHUB_TOKEN")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: 0,
        sha: env("GITHUB_SHA"),
        ref: env("GITHUB_REF"),
        job: {
          id: env("GITHUB_RUN_ID"),
          correlator: `${env("GITHUB_WORKFLOW")}_${env("GITHUB_JOB")}`,
        },
        detector: {
          name: "submit-bun-lock",
          version: "1.0.0",
          url: `${env("GITHUB_SERVER_URL")}/${repository}`,
        },
        scanned: new Date().toISOString(),
        manifests,
      }),
    },
  );
  const body = await response.text();
  // ACCEPTED means that GitHub stored the snapshot but did not update the dependencies.
  if (response.status !== 201 || JSON.parse(body).result !== "SUCCESS") {
    throw new Error(`GitHub did not update the dependencies: ${response.status} ${body}`);
  }
  console.log(body);
}

if (import.meta.main) await main(process.argv.slice(2));
