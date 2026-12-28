#!/usr/bin/env bash
# Runner-only port of ../run.sh. Two fresh namespaces; no host account/profile mounts.
set -Eeuo pipefail
cd -- "$(dirname -- "$0")"
lab=$PWD
mode=${1:?mixed or tun}
[[ $mode == mixed || $mode == tun ]]
pack=${PACK_DIR:?}
mihomo=${MIHOMO:?}
tmp=$(mktemp -d /tmp/pots-clash-c1178.XXXXXX)
chmod 755 "$tmp"
name=${tmp##*/}; name=${name//./-}
client=$name-client relay=$name-relay
D=(timeout 20s sudo -n docker)
T=(timeout 5s env LANG=C.UTF-8 tmux -L "$name")
pty_id=0
cleanup() {
  "${T[@]}" kill-server 2>/dev/null || true
  "${D[@]}" rm -f "$client" "$relay" >/dev/null 2>&1 || true
  "${D[@]}" network rm "$name" >/dev/null 2>&1 || true
  rm -rf -- "$tmp"
  echo 'LAB cleanup'
}
trap cleanup EXIT
trap 'exit 124' TERM INT
trap 'printf "LAB failed line %s rc %s\n" "$LINENO" "$?"' ERR
cat >"$tmp/relay.yaml" <<'YAML'
mixed-port: 18880
allow-lan: true
bind-address: '*'
mode: rule
ipv6: false
log-level: info
rules:
  - MATCH,DIRECT
YAML
chmod 644 "$tmp/relay.yaml"
"${D[@]}" network create --internal "$name" >/dev/null
"${D[@]}" run -d --name "$relay" --memory 240m -v "$mihomo:/opt/mihomo:ro" -v "$tmp:/lab:ro" -v "$pack:/pack:ro" node:24-bookworm \
  bash -ec 'python3 -m http.server 18780 --directory /pack >/tmp/origin.log 2>&1 & exec /opt/mihomo -d /tmp/mihomo -f /lab/relay.yaml' >/dev/null
"${D[@]}" network connect --alias relay "$name" "$relay"
peer=$("${D[@]}" inspect -f "{{(index .NetworkSettings.Networks \"$name\").IPAddress}}" "$relay")
[[ $peer =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
echo 'LAB relay-ready'
cat >"$tmp/client.yaml" <<YAML
mixed-port: 7890
allow-lan: false
mode: rule
ipv6: false
log-level: info
proxies:
  - name: Relay
    type: socks5
    server: $peer
    port: 18880
    udp: true
rules:
  - MATCH,Relay
YAML
if [[ $mode == tun ]]; then
  cat >>"$tmp/client.yaml" <<'YAML'
dns:
  enable: true
  enhanced-mode: fake-ip
  nameserver:
    - 'https://1.1.1.1/dns-query#Relay'
  fake-ip-filter:
    - '*.lan'
    - '*.local'
    - 'region1.v2.argotunnel.com'
    - 'region2.v2.argotunnel.com'
tun:
  enable: true
  device: ClashLab
  stack: mixed
  auto-route: true
  auto-detect-interface: true
  dns-hijack:
    - any:53
    - tcp://any:53
YAML
fi
"${D[@]}" run -d --name "$client" --privileged --cgroupns=private --memory 1500m --network "$name" \
  --device=/dev/net/tun --tmpfs /run --tmpfs /run/lock \
  -v "$mihomo:/opt/mihomo:ro" -v "$tmp:/lab:ro" -v "$pack:/pack:ro" pots-clash-1229-systemd:local >/dev/null
for _ in {1..15}; do if "${D[@]}" exec "$client" loginctl enable-linger pilot; then break; fi; sleep 1; done
for _ in {1..15}; do if "${D[@]}" exec "$client" test -S /run/user/1001/bus; then break; fi; sleep 1; done
"${D[@]}" exec "$client" test -S /run/user/1001/bus
pid=$("${D[@]}" inspect --format '{{.State.Pid}}' "$client")
[[ $pid =~ ^[1-9][0-9]*$ ]]
[[ $(sudo -n readlink "/proc/$pid/ns/net") != "$(readlink /proc/self/ns/net)" ]]
net() { sudo -n nsenter -t "$pid" -n -- "$@"; }
DE=(sudo -n docker exec -u pilot -e HOME=/home/pilot -e XDG_RUNTIME_DIR=/run/user/1001
    -e DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1001/bus -e LANG=zh_CN.UTF-8 -e NO_COLOR=1
    -e NPM_CONFIG_PROGRESS=false -e npm_config_fetch_retries=0 -e npm_config_fetch_timeout=20000 -e BROWSER=/bin/true -w /home/pilot)
call() { timeout 22s "${DE[@]}" "$client" bash -ec 'export PATH=$HOME/.pots/bin:$PATH; eval "$1"' -- "$1"; }
if [[ $mode == tun ]]; then
  net ip route add default via "${peer%.*}.1" dev eth0
  net iptables -A OUTPUT -o eth0 ! -d "${peer%.*}.0/24" -j REJECT
  "${D[@]}" exec "$client" sh -c 'printf "nameserver 192.0.2.53\noptions timeout:1 attempts:2\n" > /etc/resolv.conf'
fi
# No direct IP egress before the core. This avoids DNS interpreting a failed lookup as proof.
"${D[@]}" exec "$client" bash -ec '! curl -sSf --connect-timeout 3 --max-time 5 https://1.1.1.1/ >/dev/null'
echo 'LAB isolated'
"${D[@]}" exec -d "$client" sh -c 'exec /opt/mihomo -d /tmp/mihomo -f /lab/client.yaml >/tmp/core.log 2>&1'
for _ in {1..12}; do if "${D[@]}" exec "$client" grep -q 'Mixed.*7890' /tmp/core.log; then break; fi; sleep 1; done
px=http://127.0.0.1:7890
setup_env="export https_proxy=$px http_proxy=$px no_proxy=127.0.0.1,localhost; "
if [[ $mode == tun ]]; then
  setup_env=''
  net ip link show ClashLab >/dev/null
  net ip route show table 2022 | rg '^default .*dev ClashLab' >/dev/null
  call '! env | cut -d= -f1 | grep -Ei "^(http|https|all|no)_proxy$"'
  call 'getent ahostsv4 dns.google | grep -E "^198\.(18|19)\." >/dev/null'
  echo 'LAB fake-ip-verified'
  call 'curl -fsSI --connect-timeout 8 https://nodejs.org/ >/dev/null'
  echo 'LAB tun-ready'
else
  "${D[@]}" exec "$client" bash -ec '! curl -sSf --connect-timeout 3 --max-time 5 https://1.1.1.1/ >/dev/null'
  call "https_proxy=$px curl -fsSI --connect-timeout 7 https://nodejs.org/ >/dev/null"
fi
echo 'LAB core-ready'

snap() { "${T[@]}" capture-pane -p -S -500 -t p; }
keys() { "${T[@]}" send-keys -t p "$@"; }
wait_for() {
  local label=$1 pattern=$2 max=$3 start=$SECONDS
  while (( SECONDS - start < max )); do
    if (snap | rg "$pattern" >/dev/null) 2>/dev/null; then return 0; fi
    sleep 1
  done
  printf 'LAB wait-failed %s\n' "$label"
  return 1
}
pty() {
  "${T[@]}" kill-server 2>/dev/null || true
  pty_id=$((pty_id + 1))
  T=(timeout 5s env LANG=C.UTF-8 tmux -L "$name-$pty_id")
  local cmd
  printf -v cmd '%q ' "${DE[@]}" -it "$client" timeout -k 4s 430s bash -c "export PATH=\$HOME/.pots/bin:\$PATH; $1; rc=\$?; printf '\\n[native exit=%s]\\n' \"\$rc\"; sleep 95"
  "${T[@]}" new-session -d -x 220 -y 65 -s p "$cmd"
}
pty "${setup_env}set -o pipefail; curl -fsSL --noproxy '$peer' --max-time 8 http://$peer:18780/install.sh | POTS_PACKAGE=/pack/pi-durable-bot-0.9.15.tgz sh -s -- --no-init"
wait_for installer '\[native exit=' 125
snap | rg '\[native exit=0\]' >/dev/null
[[ $(call 'pots --version' | tr -d '\r') == 'pots v0.9.15' ]]
echo 'LAB installed'

get_url() { snap | sed -nE 's@^\s*(https?://[^ /]+/i/[A-Za-z0-9_-]+/).*$@\1@p' | tail -1; }
assert_runtime() {
  call 'pid=$(cat ~/.pots/gateway.pid); test "$(systemctl --user show pots.service -p MainPID --value)" = "$pid"; ! tr "\0" "\n" <"/proc/$pid/environ" | cut -d= -f1 | grep -Ei "^(http|https|all|no)_proxy$"'
  echo 'LAB no-proxy-env'
  if [[ $mode == mixed ]]; then
    call 'node -e "const s=require(process.env.HOME+\"/.pi/agent/settings.json\"); if (s.httpProxy !== \"http://127.0.0.1:7890\") process.exit(1)"'
    echo 'LAB mixed-proxy-saved'
  else
    call 'test ! -f ~/.pi/agent/settings.json || ! grep -F httpProxy ~/.pi/agent/settings.json'
  fi
}
assert_no_auth() {
  call 'node -e "const f=require(\"node:fs\"), p=process.env.HOME+\"/.pi/agent/auth.json\"; if (f.existsSync(p) && Object.keys(JSON.parse(f.readFileSync(p))).length) process.exit(1)"'
  echo 'LAB no-credentials'
}
browser() {
  mkdir -p "$tmp/browser-home"
  printf '%s\n' "$1" | timeout -k 5s 48s env -u DISPLAY -u WAYLAND_DISPLAY -u DBUS_SESSION_BUS_ADDRESS \
    HOME="$tmp/browser-home" XDG_CONFIG_HOME="$tmp/browser-home" XDG_CACHE_HOME="$tmp/browser-home" node "$lab/browser.cjs"
}
if [[ $mode == mixed ]]; then
  # Pick LAN directly: local evidence already covers the explicit HTTP tunnel failure.
  pty "${setup_env}pots init"
  wait_for setup-menu '想在哪里设置|Where do you want to set up' 35
  keys Down Enter
  wait_for lan-link 'http://[0-9.]+:[0-9]+/i/[a-zA-Z0-9_-]+/' 25
  assert_runtime
  u=$(get_url)
  [[ $u =~ ^http://[0-9.]+:[0-9]+/i/[A-Za-z0-9_-]+/$ ]]
  browser "$u"
  unset u
  keys C-c
  pty "${setup_env}pots init --terminal"
  wait_for terminal-permission '继续吗|Continue' 30
  keys y
  wait_for terminal-provider '用哪家的 AI|AI provider' 30
  keys Enter
  wait_for terminal-login 'Device code login|输入代码' 28
  if ! snap | rg '输入代码' >/dev/null; then keys Down Enter; fi
  wait_for terminal-code '输入代码 [A-Z0-9]+-[A-Z0-9]+' 34
  echo 'LAB terminal-code'
  keys C-c
  assert_no_auth
  exit 0
fi

# The app retries after cloudflared exits. Let its first invocation use the exact
# candidate-pinned binary, but refuse further launches in this one-shot lab.
version=${CLOUDFLARED_VERSION:?}
digest=${CLOUDFLARED_SHA256:?}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $digest =~ ^[a-f0-9]{64}$ ]]
timeout 56s sudo -n docker exec "$client" sh -ec '
  curl -fsSL --connect-timeout 8 --max-time 50 -o /opt/cloudflared-real "https://github.com/cloudflare/cloudflared/releases/download/$1/cloudflared-linux-amd64"
  printf "%s  /opt/cloudflared-real\n" "$2" | sha256sum -c
  chmod 755 /opt/cloudflared-real
' sh "$version" "$digest"
"${D[@]}" cp "$lab/cloudflared-once" "$client:/usr/local/bin/cloudflared"
"${D[@]}" exec "$client" chmod 755 /usr/local/bin/cloudflared
pty 'pots init'
wait_for setup-menu '想在哪里设置|Where do you want to set up' 35
keys Enter
echo 'LAB quick-tunnel-launch'
setup_wait=$SECONDS
while ((SECONDS - setup_wait < 115)); do
  if "${D[@]}" exec "$client" grep -Eiq 'too many requests|(^|[^0-9])429([^0-9]|$)' /tmp/first-cloudflared.log 2>/dev/null; then
    echo 'LAB quick-tunnel-429'
    exit 4
  fi
  u=$(get_url)
  if [[ $u == https://*.trycloudflare.com/i/*/ ]]; then break; fi
  sleep 1
done
if [[ $u != https://*.trycloudflare.com/i/*/ ]]; then
  echo 'LAB wait-failed public-link'
  exit 1
fi
link_seen=$SECONDS
waiting='正在等你在页面上完成设置|Waiting for the setup on the page'
wait_for public-waiting "$waiting" 10
assert_runtime
warning='这个链接可能要等几分钟才能打开，打不开时等一会儿再试。|This link may take a few minutes to open, so wait and try again if it does not open\.'
warned=0
if snap | rg "$warning" >/dev/null; then
  warned=1
  echo 'LAB quick-tunnel-warning'
else
  echo 'LAB quick-tunnel-no-warning'
fi
# Verify the notice against the gateway's own first readiness decision, not
# another resolver's view of the address. No journal lines reach public logs.
readiness=$("${D[@]}" exec "$client" journalctl --no-pager -o cat _SYSTEMD_USER_UNIT=pots.service 2>/dev/null \
  | rg 'quick tunnel (ready|connected; its address may not open yet)' | head -1 || true)
if [[ $readiness == *'its address may not open yet'* ]] && ((!warned)); then
  echo 'LAB quick-tunnel-warning-missing'
  exit 2
elif [[ $readiness == *'quick tunnel ready'* ]] && ((warned)); then
  echo 'LAB quick-tunnel-warning-unexpected'
  exit 2
elif [[ -z $readiness ]]; then
  echo 'LAB quick-tunnel-warning-not-classified'
fi
unset readiness
# Real browser access decides reachability. The DNS snapshots are observations.
printf '%s\n' "$u" | timeout -k 5s 170s bash "$lab/poll-tun.sh" "$client" || true
browser "$u"
assert_no_auth

if ((warned)); then
  # Reuse can kick off a nonblocking DNS check after 30 seconds. The first
  # reused link can still warn. Give the lookup time, then observe a new link.
  same_tunnel_link() {
    local next
    pty 'pots init --link' || return 1
    wait_for reused-link "$waiting" 12 >/dev/null || return 1
    next=$(get_url) || return 1
    [[ -n $next && $next != "$u" && ${next%/i/*} == "${u%/i/*}" ]]
  }
  elapsed=$((SECONDS - link_seen))
  ((elapsed >= 31)) || sleep "$((31 - elapsed))"
  if same_tunnel_link; then
    if snap | rg "$warning" >/dev/null; then
      sleep 11
      if ! same_tunnel_link; then
        echo 'LAB same-tunnel-recheck-unobserved'
      elif snap | rg "$warning" >/dev/null; then
        echo 'LAB same-tunnel-recheck-still-warning'
      else
        echo 'LAB same-tunnel-recheck-warning-cleared'
      fi
    else
      echo 'LAB same-tunnel-recheck-warning-cleared'
    fi
  else
    echo 'LAB same-tunnel-recheck-unobserved'
  fi
fi
unset u
