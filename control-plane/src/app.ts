import { Hono } from "hono";
import { realClock } from "./clock";
import { config } from "./config";
import { ApiController } from "./controllers/api.controller";
import { HealthController } from "./controllers/health.controller";
import { PreviewController } from "./controllers/preview.controller";
import { db } from "./db";
import { definitions } from "./integrations";
import { api } from "./integrations/api";
import { apiTaskRepository } from "./repositories/apiTask.repository";
import { apiTokenRepository } from "./repositories/apiToken.repository";
import { inboxRepository } from "./repositories/inbox.repository";
import { taskRepository } from "./repositories/task.repository";
import { taskEventRepository } from "./repositories/taskEvent.repository";
import { createApiRoutes } from "./routes/api";
import { createHealthRoutes } from "./routes/health";
import { createPreviewRoutes } from "./routes/preview";
import { createWebhookRoutes } from "./routes/webhook";
import { ApiAuthService } from "./services/apiAuth.service";
import { ApiTaskService } from "./services/apiTask.service";
import { BackgroundWork } from "./services/backgroundWork";
import { EventDispatcher } from "./services/eventDispatcher";
import { InboxService } from "./services/inbox.service";
import { IntegrationRegistry } from "./services/integrationRegistry";
import { PreviewService } from "./services/preview.service";
import { ReplyHolds } from "./services/replyHolds";
import { SandboxManager } from "./services/sandboxManager.service";
import { SlackNotifierService } from "./services/slackNotifier.service";
import { TaskProcessorService } from "./services/taskProcessor.service";

export type AppBundle = {
  app: Hono;
  taskProcessor: TaskProcessorService;
  stopApiStreams: () => void;
};

// Trust lists are forwarded to the sandbox only when configured.
function joinIfAny(list: string[]): string | undefined {
  return list.length > 0 ? list.join(",") : undefined;
}

// integrationConfigs: each integration's settings, parsed by index.ts before
// migrations run (parseIntegrationConfigs).
export function createApp(integrationConfigs: ReadonlyMap<string, unknown>): AppBundle {
  const sandboxManager = new SandboxManager({
    domain: config.opensandbox.domain,
    apiKey: config.opensandbox.apiKey,
    baseImage: config.opensandbox.baseImage,
    resourceCpu: config.opensandbox.sandboxResourceCpu,
    resourceMemory: config.opensandbox.sandboxResourceMemory,
    timeoutSeconds: config.opensandbox.timeoutSeconds,
    reposMountPath: config.opensandbox.reposMountPath,
    requestTimeoutSeconds: config.opensandbox.requestTimeoutSeconds,
    readyTimeoutSeconds: config.opensandbox.readyTimeoutSeconds,
    reconcileFilesTimeoutMs: config.opensandbox.reconcileFilesTimeoutMs,
    gitIdentity: config.opensandbox.gitIdentity,
    gitlabGitIdentity: config.opensandbox.gitlabGitIdentity,
    sandboxLabels: config.opensandbox.sandboxLabels,
    sandboxRuntime: config.opensandbox.sandboxRuntime,
    reposBaseVolume: config.opensandbox.reposBaseVolume,
    snapshotNamePrefix: config.opensandbox.snapshotNamePrefix,
    pvcNamespace: config.opensandbox.pvcNamespace,
    pvcStorageClass: config.opensandbox.pvcStorageClass,
    pvcStorageSize: config.opensandbox.pvcStorageSize,
    forwardedEnv: config.opensandbox.forwardedEnv,
    extraEnv: config.opensandbox.extraEnv,
    trustedOrgs: joinIfAny(config.codeHost.trustedOrgs),
    trustedUsers: joinIfAny(config.codeHost.trustedUsers),
    gitlabBaseUrl: config.gitlab.baseUrl,
    gitlabTrustedGroups: joinIfAny(config.gitlab.trustedGroups),
    gitlabTrustedUsers: joinIfAny(config.gitlab.trustedUsers),
  });

  // Work that outlives its caller (hooks, Slack posts, a restart's sandbox
  // kill); TaskProcessor.stop() drains it.
  const background = new BackgroundWork();
  // Sends held because they failed before anything went out; each
  // integration's status reports its own.
  const replyHolds = new ReplyHolds();
  // The registry builds the TaskServices, the only way tasks and rounds are
  // created.
  const registry = new IntegrationRegistry(definitions, integrationConfigs, {
    taskRepo: taskRepository,
    inboxRepo: inboxRepository,
    sandboxManager,
    background,
    holds: replyHolds,
  });
  // Only these sources are claimed and reconciled, so an older image never
  // works a task whose source it doesn't know.
  const taskSources = registry.taskSources;

  const inboxService = new InboxService(
    inboxRepository,
    sandboxManager,
    registry,
    config.preview.enabled ? { gatewayDomain: config.preview.gatewayDomain } : null,
  );

  const slackNotifier = new SlackNotifierService(
    taskRepository,
    config.slack?.botToken ?? "",
    config.slack?.channel ?? "",
    (task, meta) => registry.for(task.source).assignee(task, meta),
    undefined,
    undefined,
    config.preview.enabled
      ? { publicBaseUrl: config.preview.publicBaseUrl, accessNote: config.preview.accessNote }
      : null,
    config.slack?.threadAttachmentSource
      ? {
          source: config.slack.threadAttachmentSource,
          lookup: (task, source, meta) => registry.for(task.source).slackThread(task, source, meta),
        }
      : null,
  );

  const eventDispatcher = new EventDispatcher(
    taskRepository,
    inboxRepository,
    sandboxManager,
    slackNotifier,
    registry,
    replyHolds,
    background,
    config.preview.enabled ? { publicBaseUrl: config.preview.publicBaseUrl } : null,
  );

  const taskProcessor = new TaskProcessorService(
    taskRepository,
    inboxRepository,
    sandboxManager,
    eventDispatcher,
    inboxService,
    slackNotifier,
    registry,
    replyHolds,
    taskSources,
    background,
  );

  const healthController = new HealthController(db);

  const app = new Hono();
  app.route("/", createHealthRoutes(healthController));
  app.route("/", createWebhookRoutes(registry.webhooks()));

  // The preview routes only mount when previews are on.
  if (config.preview.enabled) {
    const previewService = new PreviewService(taskRepository, inboxRepository, sandboxManager, {
      gatewayDomain: config.preview.gatewayDomain,
      maxConcurrentResumes: config.preview.maxConcurrentResumes,
    });
    app.route("/", createPreviewRoutes(new PreviewController(previewService)));
  }

  // /api only mounts when explicitly enabled: a CP deployed before the
  // internal ingress exists must expose nothing.
  let stopApiStreams = () => {};
  if (config.api.enabled) {
    const apiTaskService = new ApiTaskService(
      apiTaskRepository,
      registry.tasks(api.name),
      taskEventRepository,
      {
        publicBaseUrl: config.api.publicBaseUrl,
        taskKeyPrefix: config.api.taskKeyPrefix,
        now: () => new Date(),
        previewBaseUrl: config.preview.enabled ? config.preview.publicBaseUrl : undefined,
      },
    );
    const apiController = new ApiController(apiTaskService, {
      authEnabled: config.api.authEnabled,
      ssePollMs: config.api.ssePollMs,
      sseMaxDurationMs: config.api.sseMaxDurationMs,
      clock: realClock,
      taskSources,
    });
    app.route(
      "/",
      createApiRoutes(apiController, new ApiAuthService(apiTokenRepository), {
        authEnabled: config.api.authEnabled,
        allowedHosts: config.api.allowedHosts,
        status: (name) => registry.status(name),
      }),
    );
    stopApiStreams = () => apiController.closeStreams();
  }

  return { app, taskProcessor, stopApiStreams };
}
