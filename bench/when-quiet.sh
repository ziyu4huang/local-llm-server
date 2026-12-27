#!/usr/bin/env bash
# when-quiet.sh — run a benchmark only once the machine is quiet (K0087: OrbStack, other sessions and
# downloads perturb tok/s by up to 8 %, which is larger than the gate's tolerances).
#
#   bench/when-quiet.sh [--streak 3] [--every 60] [--max-wait 28800] <command...>
#
# "Quiet" = no `docker run`, no `hf download`, OrbStack Helper below 60 % CPU, CPU of all other processes
# below 300 % (the bench server is excluded), WindowServer below 40 % (someone is using the GUI = GPU
# contention), for `--streak` consecutive checks `--every` seconds apart. Exit 3 when it never gets quiet.
# Mirrors bench.mjs's load sampler (BUSY), slightly stricter because a run lasts minutes.
set -uo pipefail
streak_needed=3; every=60; max_wait=28800
while [ $# -gt 0 ]; do
  case "$1" in
    --streak) streak_needed="$2"; shift 2 ;;
    --every) every="$2"; shift 2 ;;
    --max-wait) max_wait="$2"; shift 2 ;;
    --) shift; break ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || { echo "usage: when-quiet.sh [--streak N] [--every S] [--max-wait S] <command...>" >&2; exit 2; }

quiet() {
  pgrep -f "docker run" >/dev/null 2>&1 && return 1
  pgrep -f "hf download" >/dev/null 2>&1 && return 1
  # one ps pass: OrbStack Helper / WindowServer / everything else (llama-server excluded) in % CPU
  ps -Ao pcpu,comm | awk '
    /llama-server/ { next }
    { cpu = $1; $1 = ""; n = split($0, parts, "/"); comm = parts[n] }
    comm == "OrbStack Helper" { orb += cpu; next }
    comm == "WindowServer"    { win += cpu; next }
    { other += cpu }
    END { exit !(orb < 60 && win < 40 && other < 300) }' || return 1
  return 0
}
state() {
  echo "$(ps -Ao pcpu,comm | awk '/llama-server/ { next } { cpu = $1; $1 = ""; n = split($0, parts, "/"); comm = parts[n] } comm == "OrbStack Helper" { orb += cpu; next } comm == "WindowServer" { win += cpu; next } { other += cpu } END { printf "orbstack %.0f%% windowserver %.0f%% other %.0f%%", orb, win, other }') load $(sysctl -n vm.loadavg | awk '{for (i = 1; i <= NF; i++) if ($i ~ /^[0-9.]+$/) {print $i; exit}}') docker $(pgrep -f 'docker run' >/dev/null && echo run || echo -) dl $(pgrep -f 'hf download' >/dev/null && echo run || echo -)"
}

t0=$(date +%s); streak=0
while [ $(( $(date +%s) - t0 )) -lt "$max_wait" ]; do
  if quiet; then streak=$((streak + 1)); else streak=0; fi
  st=$(state)
  echo "$(date '+%H:%M:%S') quiet streak $streak/$streak_needed ($st)"
  [ "$streak" -ge "$streak_needed" ] && break
  sleep "$every"
done
[ "$streak" -ge "$streak_needed" ] || { echo "EXIT=3 (never quiet within ${max_wait}s)"; exit 3; }
echo "== $(date '+%H:%M:%S') quiet: running: $*"
"$@"
rc=$?
echo "EXIT=$rc"
exit $rc
