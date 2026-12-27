#!/usr/bin/env bash
# One-shot install / upgrade of the local llm server on this Mac. Idempotent; safe to re-run.
#
#   bin/bootstrap.sh                  daemon (launchd) + CLI on PATH + config files; uses the Homebrew
#                                     llama.cpp when present, otherwise asks for --runtime
#   bin/bootstrap.sh --runtime        also build the pinned llama.cpp from source (bin/llama-runtime install;
#                                     needs cmake + Xcode CLT, ~5–10 min on M5 Max)
#   bin/bootstrap.sh --bar            also build + install the menu bar app (needs Xcode CLT)
#   bin/bootstrap.sh --models-dir D   where the weights are / go (default ~/Models/local-llm-server);
#                                     only used to create the dir and print the registry paths to check
#   bin/bootstrap.sh --selftest       after install: control /health, `llama-srvd doctor`, and one real
#                                     request to the default model when its weights are present
#   bin/bootstrap.sh --tests          run the repo's test suite first (node --test, ~20 s, no model needed)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
models_dir="$HOME/Models/local-llm-server"
with_runtime=0; with_bar=0; selftest=0; run_tests=0
while [ $# -gt 0 ]; do
  case "$1" in
    --runtime) with_runtime=1 ;; --bar) with_bar=1 ;; --selftest) selftest=1 ;; --tests) run_tests=1 ;;
    --models-dir) models_dir="${2:?}"; shift ;;
    *) echo "unknown option $1"; exit 2 ;;
  esac; shift
done
step() { printf '\n==> %s\n' "$*"; }

step "prerequisites"
command -v node >/dev/null || { echo "node not found: brew install node"; exit 1; }
node -e 'const [a]=process.versions.node.split("."); if (+a < 18) { console.error("node >= 18 required, got " + process.version); process.exit(1) }'
if [ "$run_tests" = 1 ]; then step "tests"; node --test "$here/tests/" 2>&1 | tail -8; fi

step "model store: $models_dir"
mkdir -p "$models_dir"
if [ -f "$here/config/registry.toml" ]; then
  grep -E '^path\s*=' "$here/config/registry.toml" | sed -E 's/^path\s*=\s*"?~\/Models\/local-llm-server\/?/?  /' | sed 's/^/  registry expects weights under: /' | head -5
fi

step "runtime"
if [ "$with_runtime" = 1 ]; then "$here/bin/llama-runtime" install
elif ! command -v llama-server >/dev/null; then echo "llama-server not found and --runtime not given: brew install llama.cpp, or rerun with --runtime"; exit 1
else echo "brew llama-server: $(command -v llama-server) — $(llama-server --version 2>/dev/null | head -1)"; fi

if [ "$with_bar" = 1 ]; then step "menu bar app"; "$here/bin/build-bar.sh"; fi

step "daemon (launchd)"
"$here/bin/install.sh"

step "waiting for the control port"
for _ in $(seq 1 30); do
  if curl -s -m 2 http://127.0.0.1:${SRVD_CONTROL_PORT:-1237}/health >/dev/null 2>&1; then break; fi; sleep 1
done
curl -s -m 3 http://127.0.0.1:${SRVD_CONTROL_PORT:-1237}/health || { echo "daemon did not come up — see ~/Library/Logs/llama-srvd/daemon.log"; exit 1; }
echo

if [ "$selftest" = 1 ]; then
  step "doctor"; "$here/bin/llama-srvd" doctor || true
  step "one real request to the default model (if its weights are present)"
  default_alias="$(curl -s -m 3 http://127.0.0.1:${SRVD_CONTROL_PORT:-1237}/status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);const w=j.workers[j.default];console.log(w&&w.model&&!w.model.invalid.length&&require("fs").existsSync(w.model.path)?j.default:"")}catch{console.log("")}})')"
  if [ -n "$default_alias" ]; then
    curl -s -m 600 http://127.0.0.1:${SRVD_LISTEN_PORT:-1235}/v1/chat/completions -H 'content-type: application/json' \
      -d "{\"model\":\"$default_alias\",\"messages\":[{\"role\":\"user\",\"content\":\"Reply with exactly: bootstrap-ok\"}],\"max_tokens\":8,\"temperature\":0}" \
      | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log("reply:",JSON.stringify(j.choices?.[0]?.message?.content??j))})'
  else echo "default model weights not present — skipped (download them, then: llama-srvd load)"; fi
fi
step "done"
echo "status:   llama-srvd status          (CLI is on PATH as ~/.local/bin/llama-srvd)"
echo "models:   llama-srvd models          registry: ~/.config/llama-srvd/registry.toml"
echo "DSH:      link the plugin (plugin/) into your DSH profile; see README § DSH plugin"
echo "MCP:      node $here/bin/mcp-server.mjs   (stdio; tools llama_status, llama_models, llama_bench, ...)"
