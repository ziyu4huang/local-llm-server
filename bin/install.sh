#!/usr/bin/env bash
# Install / upgrade / remove the llama-srvd launchd agent (gui domain, current user).
#   bin/install.sh            install (or upgrade) and start now; also puts `llama-srvd` on PATH
#   bin/install.sh --remove   stop and unload
#   bin/install.sh --status   launchctl view + control-port health
# Never overwrites ~/.config/llama-srvd/server.conf or registry.toml; installs them if absent.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
label="local.llama-srvd"
legacy_label="com.dsh.llama-srvd"
plist="$HOME/Library/LaunchAgents/$label.plist"
conf_dir="$HOME/.config/llama-srvd"
log_dir="$HOME/Library/Logs/llama-srvd"
node_bin="${NODE_BIN:-$(command -v node)}"
port="${SRVD_CONTROL_PORT:-1237}"

case "${1:-}" in
  --status)
    launchctl print "gui/$(id -u)/$label" 2>/dev/null | grep -E 'state|pid|last exit' || echo "agent not loaded"
    curl -s -m 3 "http://127.0.0.1:${port}/health" || echo "(control port not answering)"
    exit 0 ;;
  --remove)
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    rm -f "$plist"
    echo "removed $label"; exit 0 ;;
esac
[ -n "$node_bin" ] || { echo "node not found (brew install node)"; exit 1; }

mkdir -p "$conf_dir" "$log_dir" "$(dirname "$plist")" "$HOME/.local/bin"
[ -f "$conf_dir/server.conf" ] || cp "$here/config/server.conf.default" "$conf_dir/server.conf"
if [ ! -f "$conf_dir/registry.toml" ]; then
  cp "$here/config/registry.toml" "$conf_dir/registry.toml"
  echo "installed $conf_dir/registry.toml — edit the model paths (weights live in ~/Models/local-llm-server, never in the repo)"
fi
sed -e "s|__NODE__|$node_bin|g" -e "s|__SRVD__|$here/srvd/srvd.mjs|g" -e "s|__HOME__|$HOME|g" \
  "$here/config/local.llama-srvd.plist.template" > "$plist"
plutil -lint "$plist" >/dev/null

# migrate from the label this project had before it became its own repo
if [ -f "$HOME/Library/LaunchAgents/$legacy_label.plist" ]; then
  launchctl bootout "gui/$(id -u)/$legacy_label" 2>/dev/null || true
  rm -f "$HOME/Library/LaunchAgents/$legacy_label.plist"
  echo "migrated launchd label $legacy_label -> $label"
fi
ln -sfn "$here/bin/llama-srvd" "$HOME/.local/bin/llama-srvd"

launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true   # stop first so the new code is what runs
sleep 1
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "installed $label -> $plist"
echo "node=$node_bin  srvd=$here/srvd/srvd.mjs  cli=~/.local/bin/llama-srvd"
echo "conf=$conf_dir/{server.conf,registry.toml}  logs=$log_dir"
