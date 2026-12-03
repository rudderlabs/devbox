# An OpenSandbox that is already in the cluster

The chart bundles OpenSandbox: its controller, its CRDs, two cluster roles and
its server. A cluster takes only one of these. The CRDs and the cluster roles
are cluster-wide, and the controller watches every namespace, so a second
install collides with the first.

If your cluster already runs OpenSandbox for other workloads, set
`opensandbox.enabled: false`. The chart then installs none of the bundled
OpenSandbox and uses the server you name.

This is a GitOps install ([README.md](README.md#install-with-gitops)).
`bun run k8s:install` installs only the bundled OpenSandbox and refuses a
target file that turns it off.

## Two ways to use it

What a cluster takes only one of is the controller and the CRDs. It can run
more than one OpenSandbox server under them, each with its own sandbox
namespace and pod template. So there are two routes, and the first is the one
to choose unless you have a reason not to:

| | A server and a namespace for devbox alone (recommended) | A shared server and namespace |
|---|---|---|
| What you run | A second OpenSandbox server under the cluster's existing controller and CRDs, with a sandbox namespace nothing else uses. | Nothing new. devbox uses the server and the namespace the cluster's other workloads use. |
| The pod template | That server's one template is devbox's ([below](#the-pod-template)). | The template is shared, so devbox's settings need an admission policy. |
| Who else is in the sandbox namespace | Nobody. | Every other user of the server, and whatever else creates pods there. |
| What you have to trust | Who may reach that server. | Everything that can create a pod in the namespace or a sandbox through the server ([below](#what-others-there-can-do-to-devbox)). |

The rest of this page applies to both, and says where they differ.

## What becomes yours

With the bundled OpenSandbox, devbox controls the three things its sandbox
isolation rests on. With an existing one it controls only part of them.
Read this table before you choose.

| | Bundled OpenSandbox | Existing OpenSandbox |
|---|---|---|
| The sandbox pod template | The chart's. It sends DNS to iron-proxy, mounts iron-proxy's CA and drops the service account token. | The server's own. devbox cannot change it. See [The pod template](#the-pod-template). |
| The sandbox namespace | `devbox-sandboxes`, used by devbox alone. | The namespace your server creates sandboxes in, shared with its other users. See [The shared namespace](#the-shared-namespace). |
| Who can reach the server | Only the control plane, by a NetworkPolicy the chart installs. | Whoever your own policies allow. See [Who can reach the server](#who-can-reach-the-server). |

What devbox still enforces itself is the network boundary of its own
sandboxes: they can reach only iron-proxy, and only your server can reach
them. That does not depend on the server's pod template. It depends on the
server putting devbox's labels on each sandbox's pod, which the control plane
checks ([below](#how-devboxs-sandboxes-are-told-apart)).

The boundary keeps devbox's sandboxes in. It does not keep others in a shared
namespace out of what devbox has there: read
[What others there can do to devbox](#what-others-there-can-do-to-devbox)
before you share one.

## Values

```yaml
opensandbox:
  enabled: false

existingOpenSandbox:
  # The server, as the control plane reaches it: <host>:<port>, plain HTTP.
  address: opensandbox-server.sandbox-system:80
  # A Secret in the release namespace with key `api-key`. Leave it out when
  # the server takes requests without a key.
  apiKeySecret: sandbox-server-key
  # The namespace the server creates sandboxes in. It must exist already.
  sandboxNamespace: shared-sandboxes
  # Where the server's pods run and the labels that select them.
  serverNamespace: sandbox-system
  serverPodLabels:
    app.kubernetes.io/name: opensandbox-server

sandbox:
  # Optional: more labels on every devbox sandbox pod, for example one your
  # admission policies select by.
  podLabels:
    example.com/egress: proxied
```

| Value | Meaning |
|---|---|
| `opensandbox.enabled` | `false` leaves out the bundled controller, CRDs, cluster roles and server. |
| `existingOpenSandbox.address` | Required. `<host>:<port>` of the server's API, without a scheme or a path. |
| `existingOpenSandbox.apiKeySecret` | The Secret that holds the server's API key under `api-key`. Empty: no key is sent. |
| `existingOpenSandbox.sandboxNamespace` | Required. The namespace the server creates sandboxes in. devbox does not create or delete it, and it cannot be the release namespace, which holds the real tokens. |
| `existingOpenSandbox.serverNamespace`, `serverPodLabels` | Required. They select the server's pods, the only ones allowed to open connections to devbox's sandboxes. |
| `sandbox.podLabels` | Extra labels on every sandbox pod. It works with the bundled OpenSandbox too. |

The chart fails to render when a required value is missing, and when an
`existingOpenSandbox` value is set while `opensandbox.enabled` is still true.

With an existing OpenSandbox the release may be installed in any namespace.
With the bundled one it is `devbox`, as before.

## What the chart installs

| Where | With an existing OpenSandbox |
|---|---|
| Cluster-wide | Nothing. No CRDs, no cluster roles. |
| The release namespace | The control plane, iron-proxy, the bundled Postgres if it is on, their Secrets, and two NetworkPolicies. No OpenSandbox controller or server, no `devbox-opensandbox` API key Secret, and no policy on a server. |
| The sandbox namespace | The control plane's Role, the snapshot builder with its CronJob, Role and scratch volume, the ConfigMap `devbox-iron-proxy-ca-cert` with iron-proxy's public CA certificate, and two NetworkPolicies. Every name starts with `devbox-`. |

The chart creates neither namespace. Create the release namespace yourself;
the sandbox namespace is your server's.

One devbox release fits in one sandbox namespace: a second release there
would use the same names.

## What the server has to do

- **Create sandboxes in `sandboxNamespace`**, with the BatchSandbox workload
  provider. That is `namespace` and `workload_provider = "batchsandbox"` in
  the server's `[kubernetes]` configuration.
- **Mount a PersistentVolumeClaim a request names.** Each task's workspace is
  a claim the control plane creates in the sandbox namespace and passes to the
  server.
- **Copy a sandbox's metadata onto its pod as labels.** OpenSandbox's
  Kubernetes runtime does. This was checked with server v0.2.3, the version
  the chart bundles.
- **Be reachable from the release namespace** at `address`.

The chart is tested with the versions in its `values.yaml`: server v0.2.3 and
controller v0.2.0. Another version of your own is not tested.

## How devbox's sandboxes are told apart

A shared server has one pod template for all its sandboxes, so the template
cannot mark devbox's. The control plane does it: with every sandbox it
creates, it sends these labels as the sandbox's metadata, and the server puts
them on the pod.

```yaml
app.kubernetes.io/part-of: devbox
app.kubernetes.io/component: sandbox
# and each label in sandbox.podLabels
```

The chart sets them on the control plane as `SANDBOX_LABELS`.

The two NetworkPolicies in the sandbox namespace select pods by both of
devbox's labels, so they leave the server's other sandboxes alone:

- `devbox-sandbox`: a devbox sandbox may open connections only to iron-proxy,
  and only the server's pods may open connections to it.
- `devbox-snapshot-builder`: the snapshot builder's own pods.

iron-proxy, which holds the real tokens, admits only pods from the sandbox
namespace that carry both labels.

Because the labels do not come from the template, a devbox sandbox is inside
this boundary even when the template gives it nothing. A sandbox without the
template settings below cannot resolve a name and its task fails. As with the
bundled OpenSandbox, this needs a CNI that enforces NetworkPolicy.

### The control plane checks the labels

All of this rests on the server copying a sandbox's metadata onto its pod.
OpenSandbox's Kubernetes runtime does that, but its API does not promise it,
so the control plane does not take it on trust:

- After it creates a sandbox, it reads the sandbox's pod, which it finds by
  the volume the pod mounts and not by a label, and checks that every label
  is on it.
- A pod without one of them is outside the policies. The control plane kills
  that sandbox and fails the task at once, without a retry: the server would
  do the same to the next one. The control plane's log names the missing
  labels and says the server did not put the sandbox's metadata on its pod.
- If the pod is not listed within 30 seconds, or the pods cannot be listed,
  it kills the sandbox too and the task is tried again within its usual
  retries.
- A sandbox it finds already running on a task's volume, and would reuse, has
  to pass the same check.
- No task is given to a sandbox before the check. The task's file is written
  into the sandbox only afterwards.

The check bounds the time a pod without the labels can run. It does not make
that time zero: such a pod exists, with an idle harness and only the
placeholder tokens, from the moment it starts until the check kills it.

Check the labels on a running sandbox:

```bash
kubectl -n <sandbox namespace> get pods \
  -l app.kubernetes.io/part-of=devbox,app.kubernetes.io/component=sandbox
```

## The pod template

devbox's sandbox pods need these settings from the server's template. The
chart renders them, with your iron-proxy address and `sandbox.*` values
filled in, as a ConfigMap that nothing mounts:

```bash
kubectl -n <release namespace> get configmap devbox-sandbox-template \
  -o 'jsonpath={.data.batchsandbox-template\.yaml}'
```

| Setting | Why |
|---|---|
| `dnsPolicy: None` with iron-proxy's address as the only nameserver | Every name a sandbox looks up resolves to iron-proxy, which allows or refuses the request. |
| The ConfigMap `devbox-iron-proxy-ca-cert` mounted at `/run/iron-proxy` | The sandbox trusts iron-proxy's certificate. |
| `automountServiceAccountToken: false` | The sandbox gets no Kubernetes credential. |
| `enableServiceLinks: false`, `restartPolicy: Never` | No Service addresses in the environment, and a finished harness is not restarted. |
| `sandbox.runtimeClassName`, `privileged`, `tolerations`, `nodeSelector`, `imagePullSecrets`, `extraVolumes`, `extraVolumeMounts` | These values only shape that ConfigMap. They reach a sandbox when your template has them. |

`sandbox.cpu`, `sandbox.memory` and `sandbox.maxConcurrent` do not depend on
the template. The control plane sends them with each sandbox.

A template applies to every sandbox of its server. Putting the DNS setting in
a shared server's template would send its other users' lookups to devbox's
iron-proxy, which refuses them. How devbox's sandboxes get the settings is
the difference between the [two routes](#two-ways-to-use-it):

- **A server for devbox alone (recommended).** A second OpenSandbox server
  under your existing controller, with its own sandbox namespace and this
  template as its own. Install it as a release of its own, so that its
  cluster-wide role and binding get names of their own. Point `address` and
  `sandboxNamespace` at it.
- **A shared server, with an admission policy.** Keep the shared server, and
  have a mutating admission policy add the settings to pods that carry
  devbox's labels. `sandbox.podLabels` adds a label of your choosing for it.

The rendered ConfigMap carries no labels with an existing OpenSandbox, so that
a template copied from it does not mark other sandboxes as devbox's.

**`sandbox.privileged` does nothing by itself here.** It only adds
`securityContext.privileged` to the reference template. A sandbox runs
privileged only when your server's template or your admission policy makes it
so. The chart still refuses the value without `sandbox.runtimeClassName`, but
that check is about the reference too: it does not tell you what runtime your
server's sandboxes use. So:

- On a server for devbox alone, copy the setting together with the runtime
  class, and check that the class is a VM-grade runtime
  ([Docker in sandboxes](customizing.md#docker-in-sandboxes)).
- On a shared server, never put it in the template: every user's sandboxes
  would run privileged. Have the admission policy add it, with the runtime
  class, only to pods that carry devbox's labels.

When you change a `sandbox.*` value or the chart is upgraded, compare the
ConfigMap with what your server or policy applies. A server reads its template
only at start.

## The shared namespace

The chart's Roles give devbox more in the sandbox namespace than it uses,
because Kubernetes RBAC cannot narrow a rule by label or by name prefix:

- The control plane may create, read and delete any PersistentVolumeClaim
  there, list pods and read VolumeSnapshots. It deletes only claims it
  created, named `devbox-pvc-…`.
- The snapshot builder may create and delete any VolumeSnapshot there. It
  deletes only snapshots that carry its own two labels.

The control plane restores a workspace only from a snapshot with the
builder's labels. The snapshots are named `repos-<timestamp>`. Another
workload in the namespace that picks snapshots by that name alone would pick
up devbox's. If the namespace already has snapshots named `repos-…`, set
`snapshotBuilder.namePrefix` to a prefix that does not start with `repos-`,
such as `devbox-repos-` (described in [README.md](README.md)).

The sandbox namespace's own policies still apply to devbox's pods. If it has
a default-deny policy for ingress, allow the server's pods to reach the
sandboxes as before.

### What others there can do to devbox

Nothing in the chart protects devbox from the other users of a shared
sandbox namespace. If you share one, you trust everything that can create a
pod in it, and everything that can create a sandbox through the shared
server:

- **devbox's two labels identify a pod. They do not authenticate it.**
  iron-proxy admits any pod in the sandbox namespace that carries both.
  Anyone who can create a pod there with those labels, or a sandbox through
  the shared server with them as its metadata, gets a pod that can send
  requests through iron-proxy. iron-proxy completes such a request with the
  real GitHub or GitLab token, or the model key, in place of the placeholder,
  which is the same string in every install. That pod is not given the
  tokens, but within the allowlist it can use them: push to your
  repositories and call the model.
- **The snapshot builder's service account can read the token Secrets.**
  `devbox-snapshot-builder` lives in the sandbox namespace, because that is
  where it takes snapshots. A Role in the release namespace lets it read the
  GitHub token Secret, and the GitLab token Secret and the CA bundle when
  those are configured. Any pod created in the sandbox namespace can name
  that service account and read them.
- **Any pod there can mount devbox's volumes.** That is the scratch volume
  `devbox-repos-scratch` and every task's workspace. Reading one gives the
  source of your private repositories. Writing to the scratch volume changes
  what every later task starts from, since the next snapshot is taken from
  it. A sandbox created through the shared server can name one of these
  volumes too.

This is why a server and a namespace for devbox alone is the recommended
route. There, the only thing that creates pods in the sandbox namespace is
devbox's own server.

## Who can reach the server

The server's `/sandboxes/{id}/proxy/{port}` endpoint reaches into a sandbox
and skips the API key. With the bundled OpenSandbox, a NetworkPolicy lets only
the control plane reach the server. Your server is not devbox's to put a
policy on. Whoever can reach it can reach into devbox's sandboxes, so limit
that with a policy of your own, and allow the control plane's pods in the
release namespace.

## Install

1. Create the release namespace. The sandbox namespace exists already.

   ```bash
   kubectl create namespace <release namespace>
   ```

2. Create the Secrets in the release namespace, as in
   [step 2 of GitOps](README.md#2-create-the-secrets), and the API key Secret
   if your server has a key:

   ```bash
   kubectl -n <release namespace> create secret generic sandbox-server-key \
     --from-literal=api-key="$OPENSANDBOX_API_KEY"
   ```

3. Choose iron-proxy's address ([step 3 of GitOps](README.md#iron-proxy-address)).

4. Add the values above to your values file and apply the chart:

   ```bash
   helm upgrade --install devbox deploy/helm/devbox -n <release namespace> \
     -f values.yaml --wait --timeout 15m
   ```

5. Give devbox's sandboxes the pod settings, through a server of their own or
   an admission policy ([above](#the-pod-template)). Then run a task and check
   the labels on its pod.

## Uninstall

`helm uninstall` removes what the chart installed in both namespaces. Do not
delete the sandbox namespace: it is your server's. What devbox created there
outside Helm stays until you delete it:

```bash
# Sandboxes that are still running. They end at their timeout otherwise.
kubectl -n <sandbox namespace> delete batchsandbox \
  -l app.kubernetes.io/part-of=devbox,app.kubernetes.io/component=sandbox
kubectl -n <sandbox namespace> delete configmap devbox-iron-proxy-ca-cert
kubectl -n <sandbox namespace> delete pvc devbox-repos-scratch
# Repo snapshots:
kubectl -n <sandbox namespace> delete volumesnapshot \
  -l app.kubernetes.io/component=repo-snapshot,app.kubernetes.io/managed-by=devbox-snapshot-builder
# Task workspaces, named devbox-pvc-<task>-<suffix>:
kubectl -n <sandbox namespace> get pvc -o name | grep '/devbox-pvc-'
```

The OpenSandbox CRDs, controller and server are yours and are not touched.
