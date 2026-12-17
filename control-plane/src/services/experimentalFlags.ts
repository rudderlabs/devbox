import { isServiceLinkEnvName } from "../forwardedEnv";
import { parseTrustList } from "../integrations/env";

export const EXPERIMENTAL_FLAG_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const EXPERIMENTAL_FLAG_TOKEN_RE = /(^|\s)#devbox:exp:([A-Z][A-Z0-9_]*)(?=$|\s|[.,;:!?)}\]])/g;

function isExperimentalFlagName(flag: string): boolean {
  return EXPERIMENTAL_FLAG_NAME_RE.test(flag) && !isServiceLinkEnvName(`HARNESS_EXP_${flag}`);
}

export function parseExperimentalFlags(description: string | null | undefined): {
  flags: string[];
  strippedDescription: string | null;
} {
  if (description == null) return { flags: [], strippedDescription: null };

  const flags = new Set<string>();
  let foundToken = false;
  const stripped = description.replace(EXPERIMENTAL_FLAG_TOKEN_RE, (_match, leading, rawName) => {
    foundToken = true;
    if (isExperimentalFlagName(rawName)) {
      flags.add(rawName);
    }
    return leading;
  });

  if (!foundToken) return { flags: [], strippedDescription: description };

  return {
    flags: [...flags],
    strippedDescription: stripped,
  };
}

export function extractExperimentalFlags(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return [];
  const flags = (metadata as { experimentalFlags?: unknown }).experimentalFlags;
  if (!Array.isArray(flags)) return [];

  const unique = new Set<string>();
  for (const flag of flags) {
    if (typeof flag === "string" && isExperimentalFlagName(flag)) {
      unique.add(flag);
    }
  }
  return [...unique];
}

// `prefix` is lower-cased, for flagsForTask's match.
type TaskKeyPrefixFlag = { prefix: string; flag: string };

// TASK_KEY_PREFIX_FLAGS, a list of PREFIX:FLAG pairs. A prefix takes only the
// characters a stored task key can hold (TaskService.assign), so one that could
// never match fails startup, and so does an empty one, which would match every
// task.
export function parseTaskKeyPrefixFlags(
  env: Record<string, string | undefined>,
): TaskKeyPrefixFlag[] {
  return parseTrustList(env.TASK_KEY_PREFIX_FLAGS).map((pair) => {
    const [, prefix, flag] = /^([A-Za-z0-9-]+):(.+)$/.exec(pair) ?? [];
    if (!prefix || !flag) {
      throw new Error(
        `TASK_KEY_PREFIX_FLAGS: "${pair}" is not PREFIX:FLAG with a prefix of letters, digits and "-"`,
      );
    }
    if (!isExperimentalFlagName(flag)) {
      throw new Error(`TASK_KEY_PREFIX_FLAGS: "${flag}" in "${pair}" is not a valid flag name`);
    }
    return { prefix: prefix.toLowerCase(), flag };
  });
}

// The flags a task's sandbox is created with: its stored flags, then those its
// key's prefixes give. Ignores case, like the unique index on the key.
export function flagsForTask(
  task: { key: string; metadata: unknown },
  prefixFlags: TaskKeyPrefixFlag[],
): string[] {
  const key = task.key.toLowerCase();
  const fromKey = prefixFlags.filter((p) => key.startsWith(p.prefix)).map((p) => p.flag);
  return [...new Set([...extractExperimentalFlags(task.metadata), ...fromKey])];
}

export function experimentalEnvName(flag: string): string | null {
  if (!isExperimentalFlagName(flag)) return null;
  return `HARNESS_EXP_${flag}`;
}
