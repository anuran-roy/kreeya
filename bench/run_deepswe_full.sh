#!/bin/bash
# DeepSWE 1.1 full run (approved): all 113 tasks x 3 attempts x 2 agents, same model/timeouts/network.
# Task list: bench/deepswe-all-tasks.tsv (saved before the run). Run on the bench host from the repo root.
set -euo pipefail
set -a; . ~/.bench-env; set +a   # provides OPENROUTER_API_KEY (never echoed)
MODEL=openrouter/deepseek/deepseek-v4.1-flash-1214
LIMIT_USD=50   # total OpenRouter spend for the whole benchmark, including earlier runs
N=${N:-6}      # concurrent trials per agent
H=bench/.venv/bin/harbor
J=bench/jobs/deepswe-full
NET=(--allow-agent-host openrouter.ai)
usage() { curl -s https://openrouter.ai/api/v1/key -H "Authorization: Bearer $OPENROUTER_API_KEY" | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["usage"])'; }
mkdir -p $J
TASKS=(); while IFS=$'\t' read -r t _; do TASKS+=(-i "datacurve/$t"); done < bench/deepswe-all-tasks.tsv
[ "${#TASKS[@]}" -eq 226 ] || { echo "expected 113 tasks"; exit 1; }
echo "openrouter_usage_before=$(usage) $(date -u +%FT%TZ)" | tee -a $J/usage.txt

PYTHONPATH=. $H run -q -d datacurve/deep-swe-1-1 "${TASKS[@]}" -a bench.kreeya_agent:KreeyaAgent -m $MODEL -k 3 -n $N "${NET[@]}" -o $J/kreeya > $J/kreeya.log 2>&1 &
K=$!
sleep 120   # let the first job fill Harbor's task cache; concurrent downloads of the same task race
$H run -q -d datacurve/deep-swe-1-1 "${TASKS[@]}" -a opencode -m $MODEL -k 3 -n $N "${NET[@]}" -o $J/opencode > $J/opencode.log 2>&1 &
O=$!

# Spend watchdog: stop both jobs (SIGINT lets Harbor clean up) once total spend reaches the limit
while kill -0 $K 2>/dev/null || kill -0 $O 2>/dev/null; do
  u=$(usage || echo 0); echo "$(date -u +%FT%TZ) usage=$u" >> $J/usage.txt
  if python3 -c "import sys; sys.exit(0 if float('$u') >= $LIMIT_USD else 1)"; then
    echo "SPEND_LIMIT_REACHED usage=$u" | tee -a $J/usage.txt
    kill -INT $K $O 2>/dev/null || true
    break
  fi
  sleep 60
done
rc=0; wait $K || rc=1; wait $O || rc=1
echo "openrouter_usage_after=$(usage) $(date -u +%FT%TZ)" | tee -a $J/usage.txt
echo "FULL_DONE rc=$rc"
