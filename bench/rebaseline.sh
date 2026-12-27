#!/usr/bin/env bash
# rebaseline.sh — on a quiet machine: record the baseline of one model@runtime with the gated method,
# then re-measure it (verify-baseline) as the independent second run. Refuses contaminated runs
# (the bench's load sampler); leaves the previous baseline file untouched in that case.
#
#   bench/rebaseline.sh <alias>[@<runtime>] [--reps 5] [--reasoning-effort low|medium|high|xhigh]
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ref="${1:?alias or alias@runtime}"; shift || true
reps=5; effort=()
while [ $# -gt 0 ]; do case "$1" in --reps) reps="$2"; shift 2 ;; --reasoning-effort) effort=(--reasoning-effort "$2"); shift 2 ;; *) echo "unknown arg $1" >&2; exit 2 ;; esac; done
alias="${ref%@*}"; runtime="${ref#*@}"; [ "$runtime" = "$ref" ] && runtime=""
rt=(); [ -n "$runtime" ] && rt=(--runtime "$runtime")
echo "== $(date '+%H:%M:%S') baseline $ref (reps $reps${effort[*]+", ${effort[*]}"})"
node "$here/bench.mjs" baseline "base-$alias" --model "$alias" ${rt[@]+"${rt[@]}"} --reps "$reps" ${effort[@]+"${effort[@]}"}
echo "== $(date '+%H:%M:%S') verify-baseline $ref"
node "$here/bench.mjs" verify-baseline "$alias@${runtime:-brew}" ${effort[@]+"${effort[@]}"}
echo "EXIT=0"
