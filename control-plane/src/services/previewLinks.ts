// The links of a task's preview. Pure: the base URL is passed in.
//
// They hold the task's id and not its sandbox's, so a published link stays
// valid when the sandbox is removed and made again.
import { type PreviewManifest, primaryService } from "../types/preview";

// The task's preview page, which lists every service.
export function previewPageUrl(taskId: string, baseUrl: string): string {
  return `${baseUrl}/preview/${taskId}`;
}

// One service of the task's preview.
export function previewServiceUrl(taskId: string, name: string, baseUrl: string): string {
  return `${previewPageUrl(taskId, baseUrl)}/svc/${encodeURIComponent(name)}`;
}

// The link to publish for a task: its primary service when the manifest names
// one, and its preview page when it does not.
export function previewUrl(taskId: string, manifest: PreviewManifest, baseUrl: string): string {
  const primary = primaryService(manifest);
  return primary
    ? previewServiceUrl(taskId, primary.name, baseUrl)
    : previewPageUrl(taskId, baseUrl);
}
