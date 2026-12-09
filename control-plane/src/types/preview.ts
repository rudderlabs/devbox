// What a sandbox serves, as it reports it in a `preview_ready` event. The
// control plane stores it on the task (tasks.preview_manifest) and routes the
// task's preview link by it: a service's `name` is looked up here to find the
// port to send the browser to. It is written again each time the sandbox
// reports ready, so it describes what is running now.
export type PreviewManifestService = {
  name: string;
  port: number;
  protocol: string;
  // Where the service was declared, for example "docker-compose". For people
  // reading the row; nothing is routed on it.
  source?: string;
  // The service a task's preview link opens. At most one.
  primary?: true;
};

export type PreviewManifest = {
  version: number;
  services: PreviewManifestService[];
  // Short lines for the task's preview page, for example how to sign in to a
  // seeded local stack. Shown as text, never as markup.
  notes?: string[];
};

// A sandbox is not trusted. Its service names end up in URLs and pages and its
// notes on a page, so their number and length are bounded here.
export const MAX_PREVIEW_SERVICES = 50;
// A name is a path segment of the task's link and a line of text wherever the
// link is published, so it is letters, digits, "_" and "-" only: nothing that
// a URL, HTML or Markdown reads as more than a name. No "." either: Markdown
// turns "www.x" into a link.
export const PREVIEW_SERVICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
// What a service speaks. Shown on the task's page; nothing is routed on it.
export const PREVIEW_PROTOCOLS = ["http", "https", "ws", "wss", "grpc", "tcp"];
const MAX_SOURCE_LEN = 100;
export const MAX_PREVIEW_NOTES = 10;
const MAX_NOTE_LEN = 500;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Checks a manifest read from an event or from tasks.preview_manifest. Returns
// it with only the known fields, or null when it does not fit: callers treat
// null as "no manifest".
export function parsePreviewManifest(v: unknown): PreviewManifest | null {
  if (!isObject(v)) return null;
  // The only version there is. One with no services is no preview.
  if (v.version !== 1) return null;
  if (!Array.isArray(v.services)) return null;
  if (v.services.length === 0 || v.services.length > MAX_PREVIEW_SERVICES) return null;

  const services: PreviewManifestService[] = [];
  const names = new Set<string>();
  let primaries = 0;
  for (const raw of v.services) {
    if (!isObject(raw)) return null;
    const { name, port, protocol, source, primary } = raw;
    if (typeof name !== "string" || !PREVIEW_SERVICE_NAME_RE.test(name)) return null;
    // Two services with one name could not both be reached by it.
    if (names.has(name)) return null;
    names.add(name);
    if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
      return null;
    }
    if (typeof protocol !== "string" || !PREVIEW_PROTOCOLS.includes(protocol)) return null;
    if (source !== undefined && (typeof source !== "string" || source.length > MAX_SOURCE_LEN)) {
      return null;
    }
    if (primary !== undefined && typeof primary !== "boolean") return null;
    if (primary === true) primaries += 1;
    services.push({
      name,
      port,
      protocol,
      ...(source !== undefined ? { source } : {}),
      ...(primary === true ? { primary: true as const } : {}),
    });
  }
  if (primaries > 1) return null;

  let notes: string[] | undefined;
  if (v.notes !== undefined) {
    if (!Array.isArray(v.notes) || v.notes.length > MAX_PREVIEW_NOTES) return null;
    for (const note of v.notes) {
      if (typeof note !== "string" || note.length === 0 || note.length > MAX_NOTE_LEN) return null;
    }
    notes = v.notes as string[];
  }
  return { version: v.version, services, ...(notes?.length ? { notes } : {}) };
}

// The service a task's preview link opens, if the manifest names one.
export function primaryService(manifest: PreviewManifest): PreviewManifestService | null {
  return manifest.services.find((s) => s.primary === true) ?? null;
}
