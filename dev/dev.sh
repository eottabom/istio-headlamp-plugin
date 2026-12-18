#!/usr/bin/env bash
# One entrypoint for running the plugin in a local Headlamp.
#
#   dev.sh cluster   kind + Istio ambient + samples (kind-istio-ambient.sh)
#   dev.sh serve     build, prepare, start Headlamp and leave it running
#   dev.sh e2e       serve, run Playwright, stop again (extra args go to playwright)
#   dev.sh desktop   copy the build into the desktop app (and any folders given)
#   dev.sh down      stop the containers
#
# Env: CLUSTER (istio-dev), PORT (4466; e2e uses 4476), BASE_PORT (4467; e2e
#      uses 4477), HEADLAMP_IMAGE, PROFILE=base to also start Headlamp under
#      /headlamp. e2e always starts both and runs the tests against each.
#      SECOND_CLUSTER=1 lists the cluster a second time, as kind-<cluster>-b, to
#      try several clusters by hand; e2e always does.
#      MULTICLUSTER=1 works on two clusters in one mesh instead, kind-<cluster>-1
#      and -2 (CLUSTER istio-mc, kind-istio-multicluster.sh), in folders, compose
#      projects and ports of their own (4486; e2e 4496); its e2e runs the
#      @multicluster tests only.
# e2e runs in its own compose project and folder, so it never touches a
# Headlamp left running by `serve`.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "${MULTICLUSTER:-}" = 1 ] && [ "${1:-}" = e2e ]; then
  export CLUSTER="${CLUSTER:-istio-mc}" PORT="${PORT:-4496}" DEV_DIR="$PWD/.dev-mc/e2e" \
    COMPOSE_PROJECT_NAME=istio-headlamp-mc-e2e SECOND_CLUSTER=
  CLUSTERS=("${CLUSTER}-1" "${CLUSTER}-2")
elif [ "${MULTICLUSTER:-}" = 1 ]; then
  export CLUSTER="${CLUSTER:-istio-mc}" PORT="${PORT:-4486}" DEV_DIR="$PWD/.dev-mc" \
    COMPOSE_PROJECT_NAME=istio-headlamp-mc SECOND_CLUSTER=
  CLUSTERS=("${CLUSTER}-1" "${CLUSTER}-2")
elif [ "${1:-}" = e2e ]; then
  export CLUSTER="${CLUSTER:-istio-dev}"
  export PORT="${PORT:-4476}" BASE_PORT="${BASE_PORT:-4477}" PROFILE=base \
    DEV_DIR="$PWD/.dev-e2e" COMPOSE_PROJECT_NAME=istio-headlamp-e2e SECOND_CLUSTER=1
else
  export CLUSTER="${CLUSTER:-istio-dev}" PORT="${PORT:-4466}" DEV_DIR="$PWD/.dev"
fi
# Always include the base profile on teardown so no container is orphaned.
COMPOSE=(docker compose -f "$PWD/dev/compose.yaml" --profile base)
UP=(docker compose -f "$PWD/dev/compose.yaml" ${PROFILE:+--profile "$PROFILE"})

# Headlamp needs package.json next to main.js or it disables the plugin, and a
# read-only dist/ mount cannot take one, so collect the files into one folder.
# Copy all of dist, not just main.js: dist/locales is part of the build.
install_to() {
  local dest="$1"
  mkdir -p "$dest"
  rm -rf "$dest/locales"
  cp -R dist/. "$dest/"
  cp package.json "$dest/"
  echo "-> $dest"
}

prepare() {
  npm run build
  mkdir -p "$DEV_DIR/kube" "$DEV_DIR/plugins"
  # The container reaches the cluster over the kind network, not 127.0.0.1.
  # Done before touching the plugin so a missing cluster fails early. The
  # folders themselves are kept: deleting them would orphan the bind mounts.
  if [ "${MULTICLUSTER:-}" = 1 ]; then
    for c in "${CLUSTERS[@]}"; do kind get kubeconfig --name "$c" --internal >"$DEV_DIR/kube/$c"; done
    KUBECONFIG="$DEV_DIR/kube/${CLUSTERS[0]}:$DEV_DIR/kube/${CLUSTERS[1]}" \
      kubectl config view --flatten >"$DEV_DIR/kube/config"
    rm -f "$DEV_DIR/kube/${CLUSTERS[0]}" "$DEV_DIR/kube/${CLUSTERS[1]}"
  else
    kind get kubeconfig --name "$CLUSTER" --internal >"$DEV_DIR/kube/config"
  fi
  # The same cluster under a second name, which Headlamp lists as another
  # cluster: the tests select both to check that each map reads its own.
  if [ "${SECOND_CLUSTER:-}" = 1 ]; then
    kubectl config set-context "kind-${CLUSTER}-b" --cluster "kind-${CLUSTER}" \
      --user "kind-${CLUSTER}" --kubeconfig "$DEV_DIR/kube/config" >/dev/null
  fi
  rm -rf "$DEV_DIR/plugins/istio-headlamp-plugin"
  install_to "$DEV_DIR/plugins/istio-headlamp-plugin"
  chmod -R a+rX "$DEV_DIR"
}

wait_for() {
  for _ in $(seq 1 60); do
    curl -fs "$1/config" >/dev/null && return
    sleep 1
  done
  echo "Headlamp did not answer at $1" >&2
  "${UP[@]}" logs --tail 20 >&2
  exit 1
}

serve() {
  prepare
  "${UP[@]}" up -d
  wait_for "http://localhost:${PORT}"
  echo "Headlamp: http://localhost:${PORT}  (rebuild with 'serve' again, then reload the page)"
  if [ "${PROFILE:-}" = base ]; then
    wait_for "http://localhost:${BASE_PORT:-4467}/headlamp"
    echo "Headlamp under a base URL: http://localhost:${BASE_PORT:-4467}/headlamp/"
  fi
}

case "${1:-}" in
  cluster)
    if [ "${MULTICLUSTER:-}" = 1 ]; then ./dev/kind-istio-multicluster.sh; else ./dev/kind-istio-ambient.sh; fi
    ;;
  serve) serve ;;
  e2e)
    shift
    if [ "${MULTICLUSTER:-}" = 1 ]; then
      trap '"${COMPOSE[@]}" down >/dev/null 2>&1 || true' EXIT
      serve
      # Calls from the other cluster, which the tests are about, not just any traffic:
      # without routes or remote secrets a client still reports its calls.
      for c in "${CLUSTERS[@]}"; do
        KUBE_CONTEXT="kind-$c" PROBE='count(count by (source_cluster) (istio_request_bytes_sum{reporter="destination",source_cluster!="unknown"})) > 1' \
          ./dev/traffic-addons.sh wait
      done
      cd e2e
      [ -d node_modules ] || npm ci
      npx playwright install chromium >/dev/null
      MULTICLUSTER=1 HEADLAMP_URL="http://localhost:${PORT}/" HEADLAMP_CLUSTER="kind-${CLUSTERS[0]}" \
        HEADLAMP_CLUSTER_2="kind-${CLUSTERS[1]}" npx playwright test "$@"
      exit
    fi
    # The extra samples label namespaces of their own; never relabel one by
    # such a name that something else created. One read each: empty means not
    # found, and any other failure stops here rather than counting as absent.
    for own in e2e-dual-dataplane e2e-injector-open e2e-injector-closed e2e-custom-waypoint; do
      found="$(kubectl --context "kind-${CLUSTER}" get namespace "$own" --ignore-not-found \
        -o jsonpath='{.metadata.name}/{.metadata.labels.app\.kubernetes\.io/managed-by}')" || {
        echo "could not read namespace $own; not applying the e2e samples" >&2
        exit 1
      }
      if [ -n "$found" ] && [ "$found" != "$own/istio-headlamp-plugin-e2e" ]; then
        echo "namespace $own exists and is not managed by the e2e suite; not relabelling it" >&2
        exit 1
      fi
    done
    # Nor take over a GatewayClass of the sample's name: it is cluster-wide.
    found="$(kubectl --context "kind-${CLUSTER}" get gatewayclass e2e-custom-waypoint --ignore-not-found \
      -o jsonpath='{.metadata.name}/{.metadata.labels.app\.kubernetes\.io/managed-by}')" || {
      echo "could not read GatewayClass e2e-custom-waypoint; not applying the e2e samples" >&2
      exit 1
    }
    if [ -n "$found" ] && [ "$found" != "e2e-custom-waypoint/istio-headlamp-plugin-e2e" ]; then
      echo "GatewayClass e2e-custom-waypoint exists and is not managed by the e2e suite; not changing it" >&2
      exit 1
    fi
    # The extra samples' stopped istiod takes the installed istiod's image,
    # so it adds no version of its own.
    image="$(kubectl --context "kind-${CLUSTER}" -n istio-system get deployment istiod \
      -o jsonpath='{.spec.template.spec.containers[0].image}')"
    [ -n "$image" ] || {
      echo "could not read the istiod image in istio-system; not applying the e2e samples" >&2
      exit 1
    }
    kubectl --context "kind-${CLUSTER}" apply -f dev/sample-istio-config.yaml >/dev/null
    sed "s|image: ISTIOD_IMAGE|image: ${image}|" dev/sample-istio-config-extra.yaml |
      kubectl --context "kind-${CLUSTER}" apply -f - >/dev/null
    # The Traffic Map tests need Prometheus and traffic, which clusters built before
    # they joined kind-istio-ambient.sh lack. Applied now, waited for after the build.
    ./dev/traffic-addons.sh apply
    trap '"${COMPOSE[@]}" down >/dev/null 2>&1 || true' EXIT
    serve
    ./dev/traffic-addons.sh wait
    cd e2e
    [ -d node_modules ] || npm ci
    npx playwright install chromium >/dev/null
    HEADLAMP_URL="http://localhost:${PORT}/" \
      HEADLAMP_BASE_URL="http://localhost:${BASE_PORT}/headlamp/" \
      HEADLAMP_CLUSTER="kind-${CLUSTER}" npx playwright test "$@"
    ;;
  desktop)
    shift
    npm run build
    # The desktop app keeps its plugins in its data folder, which on macOS is
    # not ~/.config.
    if [ "$(uname)" = Darwin ]; then
      plugins="$HOME/Library/Application Support/Headlamp/plugins"
    else
      plugins="$HOME/.config/Headlamp/plugins"
    fi
    install_to "$plugins/istio-headlamp-plugin"
    for extra in "$@"; do install_to "$extra/istio-headlamp-plugin"; done
    echo "Reload the page (or restart the desktop app) to pick it up."
    shasum -a 256 dist/main.js
    ;;
  down) "${COMPOSE[@]}" down ;;
  *) sed -n '2,18p' "$0"; exit 1 ;;
esac
