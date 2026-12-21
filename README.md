# istio-headlamp-plugin

[![Artifact Hub](https://img.shields.io/endpoint?url=https://artifacthub.io/badge/repository/istio-headlamp-plugin)](https://artifacthub.io/packages/search?repo=istio-headlamp-plugin)
[![CI](https://github.com/eottabom/istio-headlamp-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/eottabom/istio-headlamp-plugin/actions/workflows/ci.yml)
[![Coverage](https://img.shields.io/endpoint?url=https://eottabom.github.io/istio-headlamp-plugin/coverage/badge.json)](https://eottabom.github.io/istio-headlamp-plugin/coverage/)

An Istio service mesh plugin for [Headlamp](https://headlamp.dev), built around two things
existing Istio UIs in Headlamp do not do:

**1. Every resource shows its spec, without opening the editor.**
Istio custom resources are almost entirely `spec`. A detail view that renders only metadata
and conditions tells you nothing about a `DestinationRule` or `ServiceEntry`, so you end up
clicking _Edit_ just to read the configuration. Here, typed sections render the parts we
model, and a generic recursive renderer covers everything else, including fields added by
Istio releases newer than this plugin.

**2. Ambient mode is first-class.**
Waypoints, ztunnel, `istio-cni`, namespace enrolment and the L4/L7 split are surfaced
directly, including the two ways an L7 `AuthorizationPolicy` misses its mark: reaching ztunnel
instead of a waypoint, where an ALLOW rule never matches (so the traffic it was meant to allow
is denied unless another ALLOW policy allows it) and a DENY rule can block nothing, or binding
to nothing at all and leaving the traffic it was meant to filter unchecked.

![Demo](docs/images/demo.gif)

## Install

### Download the GitHub release package

Download `eottabom-istio-headlamp-plugin-<version>.tar.gz` from the
[latest GitHub release](https://github.com/eottabom/istio-headlamp-plugin/releases/latest).
Use the plugin `.tar.gz` asset under **Assets**, not GitHub's **Source code** archives.
The package contains the built plugin; Node.js and npm are not needed to install it.

### Headlamp desktop (Linux / macOS)

Download and extract the package into the desktop app's plugin directory:
`~/.config/Headlamp/plugins` on Linux, `~/Library/Application Support/Headlamp/plugins`
on macOS.

```sh
VERSION="$(curl -fsSL https://api.github.com/repos/eottabom/istio-headlamp-plugin/releases/latest \
  | sed -n 's/.*"tag_name": *"v\([^"]*\)".*/\1/p')"
ARCHIVE="eottabom-istio-headlamp-plugin-${VERSION}.tar.gz"
curl -fL --output "$ARCHIVE" \
  "https://github.com/eottabom/istio-headlamp-plugin/releases/download/v${VERSION}/${ARCHIVE}"
if [ "$(uname)" = Darwin ]; then
  PLUGINS="$HOME/Library/Application Support/Headlamp/plugins"
else
  PLUGINS="$HOME/.config/Headlamp/plugins"
fi
mkdir -p "$PLUGINS"
tar -xzf "$ARCHIVE" -C "$PLUGINS"
```

On Windows, extract the same package into `%APPDATA%\Headlamp\Config\plugins`.
Restart Headlamp after installing. The extracted layout must be:

```text
plugins/
└── istio-headlamp-plugin/
    ├── main.js
    └── package.json
```

Keep any other files included in the package alongside these files.

### Headlamp in a cluster or container (GitHub Packages)

The [GitHub Package](https://github.com/eottabom/istio-headlamp-plugin/pkgs/container/istio-headlamp-plugin)
`ghcr.io/eottabom/istio-headlamp-plugin` carries only the plugin, at
`/plugins/istio-headlamp-plugin`. Tags are release versions plus `latest`; pin a version.
Add it as an init container to your Headlamp Deployment:

```yaml
spec:
  template:
    spec:
      initContainers:
        - name: install-istio-plugin
          image: ghcr.io/eottabom/istio-headlamp-plugin:latest # or a pinned version
          command: ['/bin/sh', '-c']
          args: ['cp -R /plugins/. /headlamp/plugins/']
          volumeMounts:
            - name: headlamp-plugins
              mountPath: /headlamp/plugins
      containers:
        - name: headlamp # match your existing Headlamp container name
          # Keep your existing image and args; add -plugins-dir=/headlamp/plugins.
          volumeMounts:
            - name: headlamp-plugins
              mountPath: /headlamp/plugins
      volumes:
        - name: headlamp-plugins
          emptyDir: {}
```

This is a fragment, not a whole manifest: keep your existing image, args and plugin volume.
For a local container, run the image with a directory mounted at `/headlamp/plugins` and
mount the same directory into Headlamp. See Headlamp's
[deployment guide](https://headlamp.dev/docs/latest/development/plugins/building/).

### Plugin Catalog (desktop only)

If your desktop app includes **Plugin Catalog**, you can also search there for **Istio**.
This is a community plugin, so you may need to allow non-official plugins in the catalog.
Check that the source is `eottabom/istio-headlamp-plugin` before installing.

To build the package from source, see [CONTRIBUTING.md](.github/CONTRIBUTING.md#development).

### What it needs to read

Read-only access is enough. The plugin reads:

- **Istio APIs:** networking.istio.io, security.istio.io, telemetry.istio.io, extensions.istio.io
- **Gateway API:** Gateways
- **Kubernetes:** Namespaces, Services, Pods, Deployments, ReplicaSets and DaemonSets

Optional reads let a view confirm more:

- **Deployments, DaemonSets and ConfigMaps in all namespaces:** find istiod, ztunnel,
  istio-cni and a custom mesh root namespace outside `istio-system` and `kube-system`.
- **GatewayClasses:** confirm which Gateways are waypoints and what traffic they take.
- **MutatingWebhookConfigurations:** confirm that a sidecar injector selects a namespace,
  find namespaces injected without a label (`enableNamespacesByDefault`), and spot an
  injector whose istiod is stopped.
- **ControlPlaneRevisions** (`mesh.cloud.google.com`): recognise a GKE managed control plane.
- **Traffic Map:** `get` on `services/proxy` for the Prometheus service it reads, and a
  cluster-wide Service `list` to find one by itself.

A view that cannot read something says what it could not confirm rather than guessing.

## Features

Every Istio resource gets its own entry in the sidebar. The entries are always there; on a
cluster without a resource's CRD, its list page says the CRD is not installed (when the
plugin can list CRDs).

<img src="docs/images/sidebar.png" alt="Istio section of the Headlamp sidebar" width="260">

### Spec-first detail views

| Resource                                                                                      | What the detail page shows                                                                                                                      |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `DestinationRule`                                                                             | Load balancing, connection pool (TCP + HTTP), outlier detection, upstream TLS, subsets with per-subset overrides, port-level settings           |
| `ServiceEntry`                                                                                | Hosts, location, resolution, ports, endpoints table, and a warning when the combination silently does nothing (e.g. `STATIC` with no endpoints) |
| `VirtualService`                                                                              | Per-route match summary, warnings for match fields a proxy ignores, relative traffic shares, timeouts/retries/fault/mirror                      |
| `Gateway` (Istio API)                                                                         | Servers table with port, protocol, hosts, TLS mode and credential                                                                               |
| `AuthorizationPolicy`                                                                         | Action, rules as from/to/when, and the ambient L7 enforcement check                                                                             |
| `PeerAuthentication`                                                                          | mTLS mode, port-level overrides, warnings for `PERMISSIVE` and `DISABLE`                                                                        |
| `RequestAuthentication`                                                                       | JWT rules with issuer, audiences, JWKS source and timeout, token location, what passes upstream, and space-delimited claims                     |
| `Telemetry`                                                                                   | Tracing, metrics and access logging, with sampling percentage                                                                                   |
| `WasmPlugin`                                                                                  | URL, phase, priority and plugin config                                                                                                          |
| `Sidecar`, `WorkloadEntry`, `WorkloadGroup`, `ProxyConfig`, `EnvoyFilter`, `TrafficExtension` | Typed header fields plus the full spec renderer                                                                                                 |

![DestinationRule detail](docs/images/destinationrule.png)

Lists carry the fields that make a resource identifiable, so a page of policies is readable
without opening any of them.

![AuthorizationPolicy list](docs/images/authorizationpolicies.png)

Every page ends with a **Full spec** section, so nothing in the resource is ever hidden.

### Ambient mode

- **Mesh Overview**: control-plane version, ztunnel and `istio-cni` health, ambient and
  sidecar namespace counts, installed Istio APIs. Counts from partial reads are labelled,
  never shown as totals.
- **Waypoints**: each waypoint, what is enrolled to it through `istio.io/use-waypoint`, the
  L7 policies attached to it, and a warning for waypoints nothing routes through.
- **L7 enforcement check**: an `AuthorizationPolicy` with HTTP attributes is checked
  against what actually enforces it: a waypoint, a sidecar, ztunnel, or nothing. Under
  ztunnel an ALLOW rule **never matches**, so the traffic it meant to allow is denied unless
  another ALLOW policy allows it, and a DENY rule blocks **nothing** or **more than written**.
  A `targetRef` to a Service with no waypoint is **not enforced** at all. A misspelt
  `use-waypoint` label is caught too.
- **Mesh column**: Headlamp's Pod and workload lists gain an `Ambient` / `Sidecar` /
  `Out of mesh` column, from what istio-cni and the injector actually did, not from
  namespace labels. A yellow chip flags a Pod meant for ambient that ztunnel does not
  capture, and a workload row shows a split such as `Sidecar 2/3`.

![Waypoints](docs/images/waypoints.png)

![Mesh column on the Pod list](docs/images/pods-mesh-column.png)

### Istio context on built-in pages

On a cluster with Istio, as its API groups tell, sections are injected into Headlamp's own
resource views:

- **Service** → VirtualServices routing to it, DestinationRules for its host, ServiceEntries
  claiming that host, AuthorizationPolicies, and its waypoint.
- **Pod** → mesh state with the reason, proxy image, waypoint.
- **Namespace** → dataplane mode, default waypoint, and the _effective_ mTLS mode resolved
  from namespace and mesh-wide `PeerAuthentication`.

The **Istio** section on the `reviews` Service links its routing resources,
authorization policies and waypoint:

![Istio section on the reviews Service: routing resources, policies and waypoint](docs/images/service-context.png)

### Traffic Map

**Istio → Traffic Map** draws the traffic between workloads, with or without mTLS,
from Istio's standard metrics: those of the selected namespaces, or of the whole
cluster when none is selected. It works for ambient and sidecar workloads.
An edge is drawn as mTLS, as No mTLS, or as mTLS not reported when only the
calling side reports the flow (leaving the mesh, to a waypoint or to another
cluster), as Istio does not say there whether the connection used mTLS.

It reads a Prometheus-compatible service (Prometheus, Thanos Query,
VictoriaMetrics) that scrapes Istio, through the API server's service proxy. For
each cluster, it uses, in this order:

1. the address set for the cluster in this plugin's settings, as
   `namespace/service:port/path`, for example `istio-system/prometheus:9090`;
   when set, it is the only one tried;
2. the address set in the [Headlamp Prometheus plugin](https://github.com/headlamp-k8s/plugins/tree/main/prometheus)
   for the cluster, when it is not left to auto-detect;
3. a well-known service: a Service labelled `headlamp-prometheus=true` (the label
   the Prometheus plugin looks for), `istio-system/prometheus`,
   `prometheus-operated`, or a Service labelled `app.kubernetes.io/name=prometheus`.
   Thanos Query and VictoriaMetrics are not looked up, as they often hold the
   metrics of several clusters and the map has no cluster filter: set their
   address instead.

A service is used only once a query shows it has the byte metrics the map reads.
The Prometheus plugin's address and up to six services found are checked
together, and the first in that order wins. The info icon at the top right of the
map says which service the map reads and why, and names the others with Istio
metrics, as a team's own Prometheus may hold part of the traffic only. When none works, the
map says what it tried. A service found is kept for the session, until a query
to it fails; after a failure, opening the map again looks again. A refresh costs
one query, aggregated in Prometheus; nothing refreshes by itself.

With several clusters selected, each gets its own map, Prometheus and side panel;
clicking a cluster's name folds its map and stops its reads. A peer that Istio
reports in another cluster is drawn as one node named by its cluster ID, with no
link. Each map expects a Prometheus holding its own cluster's metrics only.

The map opens on the traffic between namespaces. Selecting namespaces, or
double-clicking one, shows their workloads and the workloads they talk to.

Group By, Fold and Hide keep busy clusters readable: workloads can be grouped by
namespace or by app, a node reaching more than 10 peers has them folded into one
node (on by default), and flows under 1% of the traffic at both ends can be
hidden (off by default). The map says how many flows these keep from being drawn.

Behind a waypoint, the map draws client -> waypoint -> service: waypoints' own
reports are not read.

Each node shows its bytes per second In and Out, and a ring around its icon splits
them into mTLS, No mTLS and mTLS not reported. In counts the flows it receives and
Out the flows it starts, each with its bytes both ways, as on the edges. They count
all its traffic of the kinds shown, the flows Fold and Hide keep off the map
included, so they match its side panel and can be more than its edges add up to. A
side with no traffic is left out, and a fold node, like its panel, shows its ring
only. An edge's width follows its rate: the busiest edge drawn is widest, and
edges a thousandth of it or less are thinnest. An edge runs straight when nothing
is in its way, no node, no other namespace's box and no edge beside it; otherwise
it keeps its route around them.

Clicking a node opens a side panel: what it is, and its traffic In and Out, peer by
peer, with the security of each flow, including the flows Fold and Hide keep off the
map. For a namespace, workload or app, the panel also charts the last 24 h of In and
Out, with and without mTLS, from one range query read when the node is selected: a
point every 10 minutes, and a dot at the end for the rates the map read.
Clicking an edge lists the flows it sums and, between two namespaces, workloads or
apps, charts its last 24 h the same way.

## Compatibility

- Headlamp v0.46 or later; on older releases a list can read as complete while a namespace
  is still loading.
- Istio 1.2x and 1.3x. Each resource registers every API version Istio serves for it
  (`networking.istio.io/v1`, `/v1beta1`, `/v1alpha3`, …) and Headlamp falls back through them.
- Works against sidecar-only meshes; ambient views explain themselves when ztunnel is absent.

## Contributing

Building from source, the local dev cluster, tests, the code layout and releasing are in
[CONTRIBUTING.md](.github/CONTRIBUTING.md).
