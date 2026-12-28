#!/usr/bin/env bash
set -Eeuo pipefail
lab=$(cd -- "$(dirname -- "$0")" && pwd)
cd "$lab/.."
[[ $(uname -m) == x86_64 ]]
[[ $(git rev-parse 'HEAD^1^{tree}') == "$(cat "$lab/expected-tree")" ]]
[[ $(git diff --name-only HEAD^1 HEAD | sed -E '/^\.clash-lab\//d; /^\.github\/workflows\/clash-1229\.yml$/d' | wc -l) == 0 ]]
umask 077
scratch=$(mktemp -d "${RUNNER_TEMP:-/tmp}/pots-clash-test.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch"/{candidate,pack}
# The harness is never in the packaged tree. Keep the archive separate from checkout and runner credentials.
git archive HEAD^1 | tar -x -C "$scratch/candidate"
printf 'Candidate source tree: %s\n' "$(git rev-parse 'HEAD^1^{tree}')"
cat "$lab/candidate-heads.tsv"
export npm_config_cache="$scratch/npm-cache" npm_config_audit=false npm_config_fund=false npm_config_userconfig=/dev/null
(
  cd "$scratch/candidate"
  npm version 0.9.15 --no-git-tag-version --ignore-scripts
  npm ci
  npm pack --pack-destination "$scratch/pack" --loglevel=error
  cp scripts/install.sh "$scratch/pack/"
)
sha256sum "$scratch/pack/"{install.sh,pi-durable-bot-0.9.15.tgz}
mihomo='mihomo-linux-amd64-v1.19.36.gz'
curl -fsSL --max-time 65 -o "$scratch/$mihomo" "https://github.com/MetaCubeX/mihomo/releases/download/v1.19.36/$mihomo"
printf '%s  %s\n' 05b3d60ccfd828ce62f5b70e1e24f15b8e4cda312e4795d82775ed3ce0c0ffcf "$scratch/$mihomo" | sha256sum -c
gzip -dc "$scratch/$mihomo" > "$scratch/mihomo"
chmod 755 "$scratch/mihomo"
# Docker workloads use non-root users and mount only these public inputs.
chmod 755 "$scratch/pack"
chmod 644 "$scratch/pack/"*
export PACK_DIR="$scratch/pack" MIHOMO="$scratch/mihomo" PLAYWRIGHT_CORE="$scratch/candidate/node_modules/playwright-core"
cloudflared="$scratch/candidate/src/pages/cloudflared.ts"
CLOUDFLARED_VERSION=$(sed -nE 's/^export const CLOUDFLARED_VERSION = "([^"]+)";$/\1/p' "$cloudflared")
CLOUDFLARED_SHA256=$(sed -nE 's/^  "linux-x64": \{ name: "cloudflared-linux-amd64", sha256: "([a-f0-9]+)" \},$/\1/p' "$cloudflared")
export CLOUDFLARED_VERSION CLOUDFLARED_SHA256
status=0
for mode in mixed tun; do
  rc=0
  timeout -k 22s 540s bash "$lab/run.sh" "$mode" >"$scratch/$mode.private" 2>&1 || rc=$?
  printf '=== %s: exit %s ===\n' "$mode" "$rc"
  # Do not publish process output, even on failure. Only these controlled markers may leave scratch.
  LC_ALL=C rg '^(LAB (isolated|relay-ready|core-ready|installed|tun-ready|mixed-proxy-saved|no-proxy-env|lan-200|public-200|browser-code|terminal-code|no-credentials|quick-tunnel-launch|quick-tunnel-429|quick-tunnel-warning|quick-tunnel-no-warning|quick-tunnel-warning-missing|quick-tunnel-warning-unexpected|quick-tunnel-warning-not-classified|same-tunnel-recheck-unobserved|same-tunnel-recheck-still-warning|same-tunnel-recheck-warning-cleared|provider-error|cleanup|failed line [0-9]+ rc [0-9]+|wait-failed [a-z-]+|fake-ip-verified))$' "$scratch/$mode.private" || true
  ((rc == 0)) || status=1
done
exit "$status"
