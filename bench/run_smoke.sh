#!/bin/bash
# Phase 4 smoke test: 3 tasks per agent, same model/timeouts, k=1. Both agents and all tasks run concurrently.
# Run on the bench host from the repo root.
set -euo pipefail
set -a; . ~/.bench-env; set +a   # provides OPENROUTER_API_KEY (never echoed)
MODEL=openrouter/anthropic/claude-sonnet-4.5
DS=terminal-bench/terminal-bench-2-1
N=3
TASKS=(); while read -r t; do TASKS+=(-i "terminal-bench/$t"); done < bench/smoke-tasks.txt
H=bench/.venv/bin/harbor
usage() { curl -s https://openrouter.ai/api/v1/key -H "Authorization: Bearer $OPENROUTER_API_KEY" | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["usage"])'; }
mkdir -p bench/jobs
echo "openrouter_usage_before=$(usage)" | tee bench/jobs/smoke-usage.txt
PYTHONPATH=. $H run -q -d $DS "${TASKS[@]}" -a bench.kreeya_agent:KreeyaAgent -m $MODEL -k 1 -n $N -o bench/jobs/smoke-kreeya > bench/jobs/smoke-kreeya.log 2>&1 &
$H run -q -d $DS "${TASKS[@]}" -a opencode -m $MODEL -k 1 -n $N -o bench/jobs/smoke-opencode > bench/jobs/smoke-opencode.log 2>&1 &
rc=0; wait -n || rc=1; wait -n || rc=1
echo "openrouter_usage_after=$(usage)" | tee -a bench/jobs/smoke-usage.txt
echo "SMOKE_DONE rc=$rc"
