{{/* Labels on every devbox resource. */}}
{{- define "devbox.labels" -}}
app.kubernetes.io/part-of: devbox
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end }}

{{/* Selector labels; the argument is the component name. */}}
{{- define "devbox.selectorLabels" -}}
app.kubernetes.io/part-of: devbox
app.kubernetes.io/component: {{ . }}
{{- end }}

{{/* "true" when the chart installs its bundled OpenSandbox: unless
opensandbox.enabled is explicitly false. A missing key counts as true. A
release upgraded with `helm upgrade --reuse-values` keeps the values it was
installed with, which predate the key, and Helm's own dependency condition
installs the subchart when the key is missing, so the templates must agree. */}}
{{- define "devbox.bundledOpenSandbox" -}}
{{- $opensandbox := .Values.opensandbox | default dict -}}
{{- if not (and (hasKey $opensandbox "enabled") (eq (toString $opensandbox.enabled) "false")) }}true{{ end -}}
{{- end }}

{{/* Sandboxes, task PVCs and repo snapshots live here. With the bundled
OpenSandbox the name is fixed (its server's config in values.yaml names it);
with an existing one it is the namespace that server creates sandboxes in. */}}
{{- define "devbox.sandboxNamespace" -}}
{{- if include "devbox.bundledOpenSandbox" . -}}devbox-sandboxes{{- else -}}{{ .Values.existingOpenSandbox.sandboxNamespace }}{{- end -}}
{{- end }}

{{/* The ConfigMap in the sandbox namespace that holds iron-proxy's public CA
certificate. A namespace shared with other workloads may already hold one of
the plain name, so there it carries devbox's prefix. */}}
{{- define "devbox.caConfigMap" -}}
{{- if include "devbox.bundledOpenSandbox" . -}}iron-proxy-ca-cert{{- else -}}devbox-iron-proxy-ca-cert{{- end -}}
{{- end }}

{{/* The labels of every sandbox pod, as YAML: the two devbox selects its
sandboxes by, then sandbox.podLabels. The bundled OpenSandbox gets them from
the pod template; an existing one from the control plane, with each sandbox it
creates (SANDBOX_LABELS). */}}
{{- define "devbox.sandboxPodLabels" -}}
{{ include "devbox.selectorLabels" "sandbox" }}
{{- with .Values.sandbox.podLabels }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{/* The start of every repo snapshot's name, for the builder that names them
and the control plane that restores from them. `helm upgrade --reuse-values`
keeps the old release's values, which have no namePrefix, so a missing value
is the default and not an empty prefix. */}}
{{- define "devbox.snapshotNamePrefix" -}}
{{- (.Values.snapshotBuilder | default dict).namePrefix | default "repos-" -}}
{{- end }}

{{- /* The prefix the control plane restores workspaces from: the builder's,
unless workspace.snapshotNamePrefix names another job's snapshots. */ -}}
{{- define "devbox.restoreSnapshotNamePrefix" -}}
{{- (.Values.workspace | default dict).snapshotNamePrefix | default (include "devbox.snapshotNamePrefix" .) -}}
{{- end }}

{{- define "devbox.tag" -}}{{ .Values.images.tag | default .Chart.AppVersion }}{{- end }}
{{- define "devbox.controlPlaneImage" -}}{{ printf "%s:%s" (required "images.controlPlane is required: the control-plane image repository" .Values.images.controlPlane) (.Values.images.controlPlaneTag | default (include "devbox.tag" .)) }}{{- end }}
{{- define "devbox.harnessImage" -}}{{ printf "%s:%s" (required "images.harness is required: the harness image repository" .Values.images.harness) (.Values.images.harnessTag | default (include "devbox.tag" .)) }}{{- end }}
{{- define "devbox.controlPlaneImagePullSecrets" -}}
{{- $secrets := .Values.images.controlPlanePullSecrets -}}
{{- if $secrets }}
imagePullSecrets: {{- toYaml $secrets | nindent 2 }}
{{- end }}
{{- end }}

{{/* Secret names: the user's existingSecret, else the installer's. */}}
{{- define "devbox.githubSecret" -}}{{ .Values.secrets.github.existingSecret | default "devbox-github" }}{{- end }}
{{- define "devbox.llmSecret" -}}{{ .Values.secrets.llm.existingSecret | default "devbox-llm" }}{{- end }}
{{- define "devbox.githubAppSecret" -}}{{ .Values.secrets.githubApp.existingSecret | default "devbox-github-app" }}{{- end }}
{{- define "devbox.integrationsSecret" -}}{{ .Values.secrets.integrations.existingSecret | default "devbox-integrations" }}{{- end }}
{{/* The GitLab token Secret: always the user's own, never created by the chart. */}}
{{- define "devbox.gitlabSecret" -}}{{ .Values.secrets.gitlab.existingSecret }}{{- end }}

{{- define "devbox.publicBaseUrl" -}}
{{- if .Values.controlPlane.publicBaseUrl -}}
{{ .Values.controlPlane.publicBaseUrl }}
{{- else if .Values.ingress.api.enabled -}}
{{ ternary "https" "http" (not (empty .Values.ingress.api.tls)) }}://{{ .Values.ingress.api.host }}
{{- else -}}
http://localhost:3000
{{- end -}}
{{- end }}

{{/* LLM host and the one endpoint the harness calls, as control-plane/scripts/up/ironProxy.ts
derives them: <baseUrl>/responses for openai, <baseUrl>/v1/messages for anthropic. */}}
{{- define "devbox.llmHost" -}}{{ (urlParse .Values.llm.baseUrl).host }}{{- end }}
{{- define "devbox.llmPath" -}}
{{- $path := regexReplaceAll "/+$" (urlParse .Values.llm.baseUrl).path "" -}}
{{- ternary (printf "%s/v1/messages" $path) (printf "%s/responses" $path) (eq .Values.llm.provider "anthropic") -}}
{{- end }}

{{/* LLM stage keys and env suffixes. Keep in sync with values.schema.json llm.stages and control-plane/scripts/up/config.ts LLM_STAGES. */}}
{{- define "devbox.llmStages" -}}
- key: orientation
  env: ORIENTATION
- key: planning
  env: PLANNING
- key: planReview
  env: PLAN_REVIEW
- key: implementation
  env: IMPLEMENTATION
- key: distillation
  env: DISTILLATION
- key: review
  env: REVIEW
- key: followup
  env: FOLLOWUP
{{- end }}

{{/* Owner and name of a repo URL https://github.com/<owner>/<name>.git. */}}
{{- define "devbox.repoOwner" -}}{{ regexReplaceAll "^https://github\\.com/([^/]+)/([^/]+)\\.git$" . "${1}" }}{{- end }}
{{- define "devbox.repoName" -}}{{ regexReplaceAll "^https://github\\.com/([^/]+)/([^/]+)\\.git$" . "${2}" }}{{- end }}

{{/* The GitLab instance: gitlab.baseUrl without a trailing slash, its host, and the
path prefix of a relative URL root ("" at the root). Empty when GitLab is off. */}}
{{- define "devbox.gitlabBaseUrl" -}}{{ .Values.gitlab.baseUrl | default "" | trimSuffix "/" }}{{- end }}
{{- define "devbox.gitlabHost" -}}{{ with include "devbox.gitlabBaseUrl" . }}{{ (urlParse .).host }}{{ end }}{{- end }}
{{- define "devbox.gitlabPrefix" -}}{{ with include "devbox.gitlabBaseUrl" . }}{{ (urlParse .).path | trimSuffix "/" }}{{ end }}{{- end }}

{{/* "true" when a repo URL is under gitlab.baseUrl. The argument is a dict of ctx (the
root context) and url. */}}
{{- define "devbox.repoIsGitlab" -}}
{{- $base := include "devbox.gitlabBaseUrl" .ctx -}}
{{- if and $base (hasPrefix (printf "%s/" $base) .url) }}true{{ end -}}
{{- end }}

{{/* The project path of a GitLab repo URL, group[/subgroup]/project without .git; same
argument as repoIsGitlab. */}}
{{- define "devbox.gitlabProjectPath" -}}
{{- $base := include "devbox.gitlabBaseUrl" .ctx -}}
{{- .url | trimPrefix (printf "%s/" $base) | trimSuffix ".git" -}}
{{- end }}

{{/* The repo list as one "<url> <branch>" line per repo; toJson keeps the newlines escaped. */}}
{{- define "devbox.reposEnv" -}}
{{- range .Values.repos }}{{ printf "%s %s\n" .url (.branch | default "main") }}{{- end }}
{{- end }}

{{/* The snapshot builder's pod, shared by the CronJob and the install hook. */}}
{{- define "devbox.snapshotBuilderPod" -}}
metadata:
  labels: {{- include "devbox.selectorLabels" "snapshot-builder" | nindent 4 }}
spec:
  serviceAccountName: devbox-snapshot-builder
{{ include "devbox.controlPlaneImagePullSecrets" . | indent 2 }}
  restartPolicy: Never
  securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 }
  containers:
    - name: snapshot-builder
      image: {{ include "devbox.controlPlaneImage" . }}
      imagePullPolicy: {{ .Values.images.pullPolicy }}
      command: [sh, /scripts/snapshot-builder.sh]
      env:
        - { name: REPOS, value: {{ include "devbox.reposEnv" . | toJson }} }
        - { name: RELEASE_NAMESPACE, value: {{ .Release.Namespace | quote }} }
        - { name: SANDBOX_NAMESPACE, value: {{ include "devbox.sandboxNamespace" . | quote }} }
        - { name: GITHUB_SECRET, value: {{ include "devbox.githubSecret" . | quote }} }
        {{- if include "devbox.gitlabBaseUrl" . }}
        - { name: GITLAB_BASE_URL, value: {{ include "devbox.gitlabBaseUrl" . | quote }} }
        - { name: GITLAB_SECRET, value: {{ include "devbox.gitlabSecret" . | quote }} }
        {{- end }}
        {{- with .Values.ironProxy.caBundle }}
        # The instance's private CA (a Secret in the release namespace, read
        # through the API like the tokens), added to git's trust for the clones.
        - { name: GITLAB_CA_SECRET, value: {{ . | quote }} }
        {{- end }}
        - { name: SCRATCH_PVC, value: devbox-repos-scratch }
        - { name: SNAPSHOT_CLASS, value: {{ .Values.storage.volumeSnapshotClass | quote }} }
        - { name: KEEP, value: {{ .Values.snapshotBuilder.keep | quote }} }
        - { name: SNAPSHOT_NAME_PREFIX, value: {{ include "devbox.snapshotNamePrefix" . | quote }} }
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
      volumeMounts:
        - { name: repos, mountPath: /repos }
        - { name: scripts, mountPath: /scripts, readOnly: true }
  volumes:
    - name: repos
      persistentVolumeClaim: { claimName: devbox-repos-scratch }
    - name: scripts
      configMap: { name: devbox-snapshot-builder-script }
{{- end }}

{{/* "true" when the chart runs the GitHub token minter: the App is on and devbox
mints its tokens. Empty otherwise. */}}
{{- define "devbox.githubMinter" -}}
{{- $app := .Values.integrations.githubApp | default dict -}}
{{- if and $app.enabled (eq ($app.tokens | default "") "devbox") }}true{{ end -}}
{{- end }}

{{/* The minter's pod, shared by its Deployment and the seed Job; the argument
is a dict of the root context (ctx), the component name and the command. */}}
{{- define "devbox.githubTokenPod" -}}
{{- $ := .ctx -}}
{{- $app := $.Values.integrations.githubApp -}}
{{- $names := list -}}
{{- /* Narrowed unless the whole installation is asked for. */ -}}
{{- if ne ($app.tokenScope | default "") "installation" -}}
{{- /* GitHub repos only: a GitLab repo has no place in the App's token. */ -}}
{{- range $.Values.repos }}{{ if not (include "devbox.repoIsGitlab" (dict "ctx" $ "url" .url)) }}{{ $names = append $names (include "devbox.repoName" .url) }}{{ end }}{{ end -}}
{{- end -}}
metadata:
  labels: {{- include "devbox.selectorLabels" .component | nindent 4 }}
spec:
  {{- with .restartPolicy }}
  restartPolicy: {{ . }}
  {{- end }}
  serviceAccountName: devbox-github-token
{{ include "devbox.controlPlaneImagePullSecrets" $ | indent 2 }}
  # fsGroup: the key file is group-readable (0440) for the pod's group.
  securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 }
  containers:
    - name: {{ .component }}
      image: {{ include "devbox.controlPlaneImage" $ }}
      imagePullPolicy: {{ $.Values.images.pullPolicy }}
      command: {{ toJson .command }}
      env:
        - { name: GITHUB_APP_ID, value: {{ $app.appId | int64 | toString | quote }} }
        - { name: GITHUB_APP_INSTALLATION_ID, value: {{ $app.installationId | int64 | toString | quote }} }
        - { name: GITHUB_APP_PRIVATE_KEY_FILE, value: /var/run/devbox/github-app/private-key }
        # Repo names without owners; empty asks for the whole installation.
        - { name: GITHUB_APP_REPOSITORIES, value: {{ $names | uniq | join "," | quote }} }
        - { name: GITHUB_TOKEN_SINK, value: {{ printf "secret:%s/%s" $.Release.Namespace (include "devbox.githubSecret" $) | quote }} }
      resources:
        requests: { cpu: 50m, memory: 64Mi }
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
      volumeMounts:
        - { name: github-app-key, mountPath: /var/run/devbox/github-app, readOnly: true }
  volumes:
    - name: github-app-key
      secret:
        secretName: {{ include "devbox.githubAppSecret" $ }}
        defaultMode: 0440
        items: [{ key: private-key, path: private-key }]
{{- end }}
