#!/usr/bin/env bash
# Reads the ephemeral setup URL over stdin. The only paths from the two vantage points are
# (a) the host observing from a separate network namespace and (b) the isolated test client through mihomo TUN.
set -euo pipefail
c=${1:?own lab container}
[[ $c == pots-clash-c1178-*-client ]]
read -r u
[[ $u == https://*.trycloudflare.com/i/*/ ]]
h=${u#https://}; h=${h%%/*}
C=(timeout 6s sudo -n docker exec -i "$c")
start=$(date +%s)
printf 'URL printed at %s (bearer URL omitted). Every row is seconds from the user getting the URL.\n' "$(date -Is)"
auth_check() {
  local raw status
  raw=$(timeout 4s dig +time=2 +tries=1 +norecurse +noall +answer +authority +comments "@$1" "$h" A 2>/dev/null) || true
  status=$(sed -nE 's/.*status: ([A-Z]+),.*/\1/p' <<<"$raw" | head -1)
  printf '%s/%s' "${status:-none}" "$(awk '$4=="A"{a++} END{print a+0}' <<<"$raw")"
}
doh_check() {
  local raw
  raw=$(curl --noproxy '*' -fsS --max-time 3 -H 'accept: application/dns-json' --get --data-urlencode "name=$h" --data-urlencode type=A "$1" 2>/dev/null) || true
  [[ -z $raw ]] && { printf none; return; }
  jq -r '"\(.Status)/\([.Answer[]? | select(.type==1)] | length)"' <<<"$raw" 2>/dev/null || true
}
request() {
  local rc=0 code
  # URL stays on stdin, never appears in a child process's arguments or in results.
  code=$(printf 'url = "%s"\n' "$u" | "$@" -K - --noproxy '*' -s --connect-timeout 3 --max-time 4 -o /dev/null -w '%{http_code}') || rc=$?
  printf '%s(rc:%s)' "${code:-000}" "$rc"
}
# Sample both authoritative nameservers, both public recursive endpoints, and actual page opens concurrently.
# Deliberately ask the local and outside caches at the same time a human gets the URL.
for _ in {1..30}; do
  dt=$(($(date +%s)-start))
  a=$(auth_check kevin.ns.cloudflare.com) b=$(auth_check marjory.ns.cloudflare.com)
  g=$(doh_check https://dns.google/resolve) f=$(doh_check https://cloudflare-dns.com/dns-query)
  inside=$(request "${C[@]}" curl)
  outside=$(request curl)
  printf '+%3ss authK=%-12s authM=%-12s CF-DoH=%-9s Google-DoH=%-9s inside=%-11s outside=%s\n' "$dt" "$a" "$b" "$f" "$g" "$inside" "$outside"
  if [[ $inside == 200* && $outside == 200* && $g == 0/* && $f == 0/* ]]; then exit 0; fi
  if (( $(date +%s)-start >= 145 )); then exit 4; fi
  sleep 4
done
exit 4
