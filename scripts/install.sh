#!/bin/sh
# Install Pots (the npm package pi-durable-bot) on macOS or Linux, then set up a bot with pots init:
#
#   curl -fsSL https://pots.sh/install.sh | sh
#
# Pots needs Node.js 24 or newer. This uses the node on PATH when it is new enough and npm can install into its global
# folder without sudo. Else it puts Node.js 24 into ~/.pots/node, only for Pots, and the pots command into ~/.pots/bin,
# which it adds to PATH in your shell's startup files: a Node.js of your own, such as from nvm or mise, stays as it is.
# pots init reads the keyboard from the terminal, not from this pipe. When this computer has bots already, it updates
# Pots and restarts its service instead of making another bot, so run it again to update.
#
# Options, after sh -s --:  --no-init  install only; POTS_NO_INIT=1 does the same.
# Environment: POTS_HOME, Pots' folder (~/.pots); POTS_PACKAGE, what npm installs (pi-durable-bot), such as a packed
# .tgz to test; POTS_NODE_MIRROR, where Node.js comes from (https://nodejs.org/dist).
#
# Everything is in main, which runs on the last line: a download that breaks off runs nothing.
# A variable right before a letter outside ASCII is written ${so}: macOS's sh, bash 3.2, in a UTF-8 locale, reads
# such a letter as part of the name.

set -eu

say() { printf '%s\n' "$*"; }
ok() { printf '\342\234\224 %s\n' "$*"; }
fail() {
  printf 'Pots install: %s\n' "$*" >&2
  exit 1
}

# The language of the computer, as pots init finds it, for the last lines: en, zh or pt.
lang() {
  tag=${LC_ALL:-${LC_MESSAGES:-}}
  if [ -z "$tag" ] && [ "$(uname -s)" = Darwin ]; then
    tag=$(defaults read -g AppleLanguages 2>/dev/null | sed -n 's/^[[:space:]]*"\{0,1\}\([A-Za-z][A-Za-z-]*\).*/\1/p' | head -n 1) || tag=
  fi
  tag=${tag:-${LANG:-}}
  case $tag in
    zh*) echo zh ;;
    pt*) echo pt ;;
    *) echo en ;;
  esac
}

# The last lines, in the language of the computer.
words() {
  case "$(lang).$1" in
    zh.new-terminal) say "要用 pots 命令，请打开一个新的终端窗口。" ;;
    pt.new-terminal) say "Para usar o comando pots, abra uma nova janela do terminal." ;;
    *.new-terminal) say "To use the pots command, open a new terminal window." ;;
    zh.updated) say "Pots 已更新到 ${2}。要和你的 bot 聊天，输入 pots chat。要再建一个 bot，输入 pots init。" ;;
    pt.updated) say "O Pots foi atualizado para $2. Para falar com o seu bot, digite pots chat. Para criar outro bot, digite pots init." ;;
    *.updated) say "Pots is now $2. To talk to your bot, type pots chat. To make another bot, type pots init." ;;
    zh.no-terminal) say "这里没有终端，所以没有运行 pots init。要建你的 bot，在终端里运行 pots init。" ;;
    pt.no-terminal) say "Aqui não há terminal, por isso o pots init não rodou. Para criar o seu bot, execute pots init num terminal." ;;
    *.no-terminal) say "There is no terminal here, so pots init did not run. To make your bot, run pots init in a terminal." ;;
    zh.next) say "要建你的 bot，运行 pots init。" ;;
    pt.next) say "Para criar o seu bot, execute pots init." ;;
    *.next) say "To make your bot, run pots init." ;;
  esac
}

# Print a URL's content, or save it to a file.
fetch() {
  if command -v curl >/dev/null 2>&1; then
    if [ -n "${2:-}" ]; then curl -fsSL --retry 3 -o "$2" "$1"; else curl -fsSL --retry 3 "$1"; fi
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "${2:--}" "$1"
  else
    fail "this needs curl or wget"
  fi
}

# The major version of a node, or 0.
node_major() {
  "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
}

# Whether a folder can be made and written by this user: it, or the first folder above it that exists, is writable.
writable() {
  dir=$1
  while [ ! -e "$dir" ]; do dir=$(dirname "$dir"); done
  [ -d "$dir" ] && [ -w "$dir" ]
}

# Put Node.js 24 into $node_dir, from nodejs.org's latest 24 release, checked against its SHA-256.
install_node() {
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "this script is for macOS and Linux; on Windows, use install.ps1" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    armv7l) arch=armv7l ;;
    ppc64le) arch=ppc64le ;;
    s390x) arch=s390x ;;
    *) fail "Node.js has no build for this processor ($(uname -m)). Install Node.js 24 or newer, then run this again." ;;
  esac
  # A shell that runs under Rosetta on an Apple silicon Mac.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -in sysctl.proc_translated 2>/dev/null)" = 1 ]; then arch=arm64; fi
  if [ "$os" = linux ] && { ls /lib/ld-musl-* >/dev/null 2>&1 || ldd --version 2>&1 | grep -qi musl; }; then
    fail "Node.js has no build for this Linux (musl, such as Alpine). Install Node.js 24 or newer with its package manager, then run this again."
  fi
  mirror=${POTS_NODE_MIRROR:-https://nodejs.org/dist}
  sums=$(fetch "$mirror/latest-v24.x/SHASUMS256.txt") || fail "could not download $mirror/latest-v24.x/SHASUMS256.txt"
  file=$(printf '%s\n' "$sums" | awk -v want="-$os-$arch.tar.gz" '{ if (substr($2, length($2) - length(want) + 1) == want) { print $2; exit } }')
  [ -n "$file" ] || fail "nodejs.org has no Node.js 24 for $os-$arch"
  sum=$(printf '%s\n' "$sums" | awk -v file="$file" '$2 == file { print $1; exit }')
  tmp=$(mktemp -d 2>/dev/null || mktemp -d -t pots)
  trap 'rm -rf "$tmp"' EXIT
  say "Downloading ${file%.tar.gz}…"
  fetch "$mirror/latest-v24.x/$file" "$tmp/$file" || fail "could not download $mirror/latest-v24.x/$file"
  if command -v sha256sum >/dev/null 2>&1; then
    got=$(sha256sum "$tmp/$file" | cut -d ' ' -f 1)
  elif command -v shasum >/dev/null 2>&1; then
    got=$(shasum -a 256 "$tmp/$file" | cut -d ' ' -f 1)
  else
    fail "this needs sha256sum or shasum to check the download"
  fi
  [ "$got" = "$sum" ] || fail "$file does not match its SHA-256 in SHASUMS256.txt"
  tar -xzf "$tmp/$file" -C "$tmp" || fail "could not unpack $file"
  mkdir -p "$(dirname "$node_dir")"
  rm -rf "$node_dir.old"
  if [ -e "$node_dir" ]; then mv "$node_dir" "$node_dir.old"; fi
  mv "$tmp/${file%.tar.gz}" "$node_dir"
  rm -rf "$node_dir.old" "$tmp"
  trap - EXIT
}

# Whether npm's global folder of the prefix $1 has a Pots.
has_pots() { [ -e "$1/lib/node_modules/pi-durable-bot" ] && [ -e "$1/bin/pots" ]; }

# Build $package beside the Pots of the prefix $1, with the node and npm on PATH. It takes the old one's place once it is
# whole, as with pots update: npm alone takes the old one away first. npm gets a new cache: it reads all packages that
# its cache has into memory at once, 400 MB more than when it downloads them, and a small server does not have that.
install_beside() {
  stage=$1/lib/node_modules/.pots-update-$$
  settings=$(npm config get globalconfig --prefix "$1")
  if npm install --global --prefix "$stage" --globalconfig "$settings" --cache "$stage/cache" --install-links --no-audit --no-fund --loglevel=error "$package"; then
    place=$stage/lib/node_modules/pi-durable-bot/dist/cli/place.js
    if [ -f "$place" ]; then
      node "$place" "$stage"
      return
    fi
    # A version from before place.js.
    rm -rf "$stage"
    npm install --global --prefix "$1" --no-audit --no-fund --loglevel=error "$package"
  else
    rm -rf "$stage"
    return 1
  fi
}

# Add a line that puts $dir first on PATH to a startup file, once.
add_line() {
  if ! grep -qsF "$dir" "$1"; then
    # shellcheck disable=SC2016 # $PATH is for the startup file to expand
    printf '\n# Pots\nexport PATH="%s:$PATH"\n' "$dir" >>"$1"
  fi
}

# Add a folder to PATH for the shells to come: ~/.profile; the login file bash reads instead, if there is one; the
# startup files of bash and zsh in a terminal; fish's. Once each.
path_changed=
add_to_path() {
  case ":$PATH:" in *":$1:"*) return ;; esac
  # $HOME stays a word in the files, so they read well and survive a new home folder.
  case $1 in
    "$HOME"/*) dir="\$HOME/${1#"$HOME"/}" ;;
    *) dir=$1 ;;
  esac
  add_line "$HOME/.profile"
  # A login bash reads the first of these that exists, and then not .profile.
  if [ -f "$HOME/.bash_profile" ]; then
    add_line "$HOME/.bash_profile"
  elif [ -f "$HOME/.bash_login" ]; then
    add_line "$HOME/.bash_login"
  fi
  shell=$(basename "${SHELL:-sh}")
  if [ "$shell" = bash ] || [ -f "$HOME/.bashrc" ]; then add_line "$HOME/.bashrc"; fi
  if [ "$shell" = zsh ] || [ -f "${ZDOTDIR:-$HOME}/.zshrc" ]; then add_line "${ZDOTDIR:-$HOME}/.zshrc"; fi
  if [ "$shell" = fish ] || [ -d "$HOME/.config/fish" ]; then
    mkdir -p "$HOME/.config/fish/conf.d"
    # shellcheck disable=SC2016 # $PATH is for fish to expand
    printf '# Pots\ncontains "%s" $PATH; or set -gx PATH "%s" $PATH\n' "$1" "$1" >"$HOME/.config/fish/conf.d/pots.fish"
  fi
  path_changed=1
}

main() {
  no_init=${POTS_NO_INIT:-}
  for arg in "$@"; do
    case $arg in
      --no-init) no_init=1 ;;
      *) fail "unknown option $arg" ;;
    esac
  done
  [ -n "${HOME:-}" ] || fail "HOME is not set"
  pots_dir=${POTS_HOME:-$HOME/.pots}
  node_dir=$pots_dir/node
  package=${POTS_PACKAGE:-pi-durable-bot}
  export NPM_CONFIG_UPDATE_NOTIFIER=false

  # Which Node.js: the one Pots put here before, the one on PATH, or a new one for Pots only.
  own=
  if [ -x "$node_dir/bin/node" ] && [ "$(node_major "$node_dir/bin/node")" -ge 24 ]; then
    own=1
    ok "Node.js $("$node_dir/bin/node" --version) (in $node_dir)"
  elif command -v node >/dev/null 2>&1 && [ "$(node_major node)" -ge 24 ] && command -v npm >/dev/null 2>&1 &&
    prefix=$(npm prefix -g 2>/dev/null) && [ -n "$prefix" ] && writable "$prefix/lib/node_modules" && writable "$prefix/bin"; then
    ok "Node.js $(node --version) (already installed)"
  else
    if command -v node >/dev/null 2>&1; then
      say "The Node.js on PATH ($(node --version 2>/dev/null || echo "?")) is older than 24, or its npm cannot install without sudo. Pots gets a Node.js of its own, in $node_dir; yours stays as it is."
    fi
    install_node
    own=1
    ok "Node.js $("$node_dir/bin/node" --version) (installed in $node_dir)"
  fi

  # Pots itself, and the pots command that runs it.
  say "Installing ${package}…"
  if [ -n "$own" ]; then
    (
      PATH=$node_dir/bin:$PATH
      if has_pots "$node_dir"; then
        install_beside "$node_dir"
      else
        npm install --global --prefix "$node_dir" --no-audit --no-fund --loglevel=error "$package"
      fi
    ) || fail "could not install $package"
    # As the gateway writes it at each start: this node and this package, whatever PATH has.
    mkdir -p "$pots_dir/bin"
    printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$node_dir/bin/node" "$node_dir/lib/node_modules/pi-durable-bot/dist/cli/pots.js" >"$pots_dir/bin/pots"
    chmod 755 "$pots_dir/bin/pots"
    pots=$pots_dir/bin/pots
    add_to_path "$pots_dir/bin"
  else
    if has_pots "$prefix"; then
      install_beside "$prefix"
    else
      # npm keeps a link that is there, also one that leads nowhere, and then does not make the command executable.
      [ -e "$prefix/bin/pots" ] || rm -f "$prefix/bin/pots"
      npm install --global --no-audit --no-fund --loglevel=error "$package"
    fi || fail "could not install $package"
    bin=$(npm prefix -g)/bin
    # Version managers that put shims on PATH (mise, asdf) learn of a new command this way; Volta makes its own.
    hash -r 2>/dev/null || true
    if ! command -v pots >/dev/null 2>&1; then
      if command -v mise >/dev/null 2>&1; then mise reshim >/dev/null 2>&1 || true; fi
      if command -v asdf >/dev/null 2>&1; then asdf reshim nodejs >/dev/null 2>&1 || true; fi
    fi
    pots=$(command -v pots 2>/dev/null || true)
    if [ -x "$bin/pots" ] && [ -z "$pots" ]; then
      # npm's folder is not on PATH.
      pots=$bin/pots
      add_to_path "$bin"
    elif [ -x "$bin/pots" ] && [ "$("$pots" --version 2>/dev/null)" != "$("$bin/pots" --version 2>/dev/null)" ]; then
      # Another pots comes first on PATH. Moving npm's folder before it would also move that node before the user's.
      say "Another pots comes first on PATH: $pots ($("$pots" --version 2>/dev/null || echo "?")). Remove it, or run $bin/pots."
      pots=$bin/pots
    fi
    [ -n "$pots" ] || fail "npm installed $package, but made no pots command. See npm's settings, such as bin-links, and run this again."
  fi
  version=$("$pots" --version) || fail "the pots command does not run: $pots"
  version=${version#pots }
  ok "Pots $version"

  bots=$("$pots" bot list) || fail "pots bot list failed. Fix what it says above, then run this again."
  if [ -n "$bots" ]; then
    # An update: the bots are there. The service is written again, for this node and this package; that restarts it.
    services=$("$pots" status | sed -n 's/^service: installed (\(.*\))$/\1/p')
    if [ -n "$services" ]; then
      scope=
      if [ "$services" = systemd ]; then scope=--system; fi
      # shellcheck disable=SC2086 # no scope is no word
      "$pots" service install $scope || fail "Pots is updated, but its service did not start again. See pots service logs."
    fi
    words updated "$version"
  elif [ -n "$no_init" ]; then
    words next
  elif (: </dev/tty) 2>/dev/null; then
    say "Starting pots init…"
    say ""
    "$pots" init </dev/tty || status=$?
  else
    words no-terminal
  fi
  if [ -n "$path_changed" ]; then words new-terminal; fi
  return "${status:-0}"
}

main "$@"
