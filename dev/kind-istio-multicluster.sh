#!/usr/bin/env bash
# Two kind clusters in one Istio mesh, for the multi-cluster Traffic Map: sidecar
# multi-primary on one network (https://istio.io/latest/docs/setup/install/multicluster/multi-primary/),
# with pod routes between the clusters as Istio's own kind setup makes them, one root CA
# for both, and in each a Prometheus and dev/sample-multicluster.yaml.
#
# Run again to repair a pair after a Docker restart: routes and remote secrets are made
# anew, and the clusters, CA and Istio are kept.
#
# Env: CLUSTER (istio-mc; the clusters are <CLUSTER>-1 and <CLUSTER>-2), ISTIO_VERSION (1.30.1)
set -euo pipefail

CLUSTER="${CLUSTER:-istio-mc}"
ISTIO_VERSION="${ISTIO_VERSION:-1.30.1}"
here="$(cd "$(dirname "$0")" && pwd)"
names=("${CLUSTER}-1" "${CLUSTER}-2")
# Istio's cluster IDs, unlike the kind names: the plugin has to read them from Prometheus.
ids=(east west)
# Kept with the multi-cluster dev files, so a second run signs with the same root.
ca="${here}/../.dev-mc/ca"

k() { kubectl --context "kind-${names[$1]}" "${@:2}"; }

# kind switches the current context to a cluster it creates; put it back after.
current="$(kubectl config current-context 2>/dev/null || true)"
for i in 0 1; do
  echo "==> kind cluster: ${names[$i]}"
  if ! kind get clusters 2>/dev/null | grep -qx "${names[$i]}"; then
    # Pod and service ranges of their own, so a route can tell the clusters apart.
    kind create cluster --name "${names[$i]}" --config - <<EOF
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  podSubnet: 10.$((i + 1))0.0.0/16
  serviceSubnet: 10.255.$((i + 1))0.0/24
nodes:
  - role: control-plane
EOF
  fi
done
[ -z "$current" ] || kubectl config use-context "$current" >/dev/null

node_ip() { docker inspect -f '{{.NetworkSettings.Networks.kind.IPAddress}}' "${names[$1]}-control-plane"; }

echo "==> pod routes between the clusters"
for i in 0 1; do
  j=$((1 - i))
  # Given to the node shortly after kind creates it.
  cidr=""
  for _ in $(seq 1 60); do
    cidr="$(k "$j" get node "${names[$j]}-control-plane" -o jsonpath='{.spec.podCIDR}')"
    [ -n "$cidr" ] && break
    sleep 2
  done
  [ -n "$cidr" ] || { echo "no pod range on ${names[$j]}'s node" >&2; exit 1; }
  docker exec "${names[$i]}-control-plane" ip route replace "$cidr" via "$(node_ip "$j")"
done

echo "==> root CA, and an intermediate CA per cluster"
mkdir -p "$ca"
if [ ! -f "$ca/root-cert.pem" ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/O=Istio/CN=Root CA" \
    -keyout "$ca/root-key.pem" -out "$ca/root-cert.pem" 2>/dev/null
fi
for i in 0 1; do
  d="$ca/${ids[$i]}"
  mkdir -p "$d"
  # cert-chain.pem is written last: without it, a run stopped half way is done again.
  if [ ! -f "$d/cert-chain.pem" ]; then
    printf '%s\n' "basicConstraints=critical,CA:true,pathlen:0" \
      "keyUsage=critical,digitalSignature,nonRepudiation,keyEncipherment,keyCertSign" \
      "subjectAltName=URI:spiffe://cluster.local/ns/istio-system/sa/citadel" >"$d/ext.cnf"
    openssl req -newkey rsa:2048 -nodes -subj "/O=Istio/CN=Intermediate CA/L=${ids[$i]}" \
      -keyout "$d/ca-key.pem" -out "$d/ca.csr" 2>/dev/null
    openssl x509 -req -days 730 -in "$d/ca.csr" -CA "$ca/root-cert.pem" -CAkey "$ca/root-key.pem" \
      -set_serial "0x$(openssl rand -hex 8)" -extfile "$d/ext.cnf" -out "$d/ca-cert.pem" 2>/dev/null
    cat "$d/ca-cert.pem" "$ca/root-cert.pem" >"$d/cert-chain.pem"
  fi
  k "$i" create namespace istio-system --dry-run=client -o yaml | k "$i" apply -f - >/dev/null
  k "$i" -n istio-system create secret generic cacerts --dry-run=client -o yaml \
    --from-file="$d/ca-cert.pem" --from-file="$d/ca-key.pem" \
    --from-file=root-cert.pem="$ca/root-cert.pem" --from-file="$d/cert-chain.pem" |
    k "$i" apply -f - >/dev/null
done

for i in 0 1; do
  echo "==> Istio ${ISTIO_VERSION} on ${names[$i]}, cluster ID ${ids[$i]}"
  # Before istiod first starts, or it signs with a root of its own until restarted.
  # minimal: istiod alone, no ingress gateway, which nothing here uses. Istio 1.30 pulls
  # from registry.istio.io by default, which Istio shuts down on 2026-12-16:
  # https://istio.io/latest/blog/2026/retirement-of-gcr.io-follow-up/
  istioctl install --context "kind-${names[$i]}" --skip-confirmation \
    --set profile=minimal --set hub=docker.io/istio --set values.global.tag="${ISTIO_VERSION}" \
    --set values.global.meshID=mesh1 --set values.global.multiCluster.clusterName="${ids[$i]}" \
    --set values.global.network=network1
  k "$i" -n istio-system rollout status deploy/istiod --timeout=180s
done

echo "==> remote secrets: each istiod reads the other cluster's endpoints"
for i in 0 1; do
  j=$((1 - i))
  # By node IP, which the API server's certificate names, and which a run after a Docker
  # restart may find changed.
  istioctl create-remote-secret --context "kind-${names[$j]}" --name "${ids[$j]}" \
    --server "https://$(node_ip "$j"):6443" | k "$i" apply -f - >/dev/null
done

echo "==> Prometheus and dev/sample-multicluster.yaml in each"
for i in 0 1; do
  KUBE_CONTEXT="kind-${names[$i]}" ISTIO_VERSION="${ISTIO_VERSION}" "${here}/traffic-addons.sh" prometheus
  k "$i" apply -f "${here}/sample-multicluster.yaml" >/dev/null
done
for i in 0 1; do k "$i" -n mc rollout status deploy/echo deploy/client --timeout=180s; done

echo
echo "Done. Contexts: kind-${names[0]} (${ids[0]}), kind-${names[1]} (${ids[1]})"
echo "Remove: kind delete cluster --name ${names[0]} && kind delete cluster --name ${names[1]}"
