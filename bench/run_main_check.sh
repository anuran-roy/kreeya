#!/bin/bash
# 10-task check (or, via TASKS_FILE/N_TASKS/ATTEMPTS/N/J/LIMIT_USD, the full rerun): Kreeya at this checkout's HEAD on bench/main-check-tasks.tsv, 1 attempt each.
# Same model, timeouts and network as the full run; same $95 total OpenRouter spend limit.
# Run on the bench host from this checkout's root (its HEAD is the Kreeya that gets installed).
set -euo pipefail
set -a; . ~/.bench-env; set +a   # provides OPENROUTER_API_KEY (never echoed)
MODEL=${MODEL:-openrouter/deepseek/deepseek-v4.1-flash-1214}
LIMIT_USD=${LIMIT_USD:-95}
H=~/kreeya/bench/.venv/bin/harbor
J=${J:-bench/jobs/main-check}
mkdir -p $J
usage() { curl -s https://openrouter.ai/api/v1/key -H "Authorization: Bearer $OPENROUTER_API_KEY" | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["usage"])'; }
TASKS=(); while IFS=$'\t' read -r t _; do [[ $t == \#* ]] || TASKS+=(-i "datacurve/$t"); done < ${TASKS_FILE:-bench/main-check-tasks.tsv}
[ "${#TASKS[@]}" -eq $((2*${N_TASKS:-10})) ] || { echo "expected ${N_TASKS:-10} tasks"; exit 1; }
echo "kreeya_commit=$(git rev-parse HEAD) usage_before=$(usage) $(date -u +%FT%TZ)" | tee -a $J/usage.txt

PYTHONPATH=. $H run -q -d datacurve/deep-swe-1-1 "${TASKS[@]}" -a bench.kreeya_agent:KreeyaAgent -m $MODEL -k ${ATTEMPTS:-1} -n ${N:-10} --allow-agent-host openrouter.ai -o $J/kreeya > $J/kreeya.log 2>&1 &
K=$!
while kill -0 $K 2>/dev/null; do
  u=$(usage || echo 0); echo "$(date -u +%FT%TZ) usage=$u" >> $J/usage.txt
  if python3 -c "import sys; sys.exit(0 if float('$u') >= $LIMIT_USD else 1)"; then
    echo "SPEND_LIMIT_REACHED usage=$u" | tee -a $J/usage.txt
    kill -INT $K 2>/dev/null || true
    break
  fi
  sleep 60
done
rc=0; wait $K || rc=1
echo "usage_after=$(usage) $(date -u +%FT%TZ)" | tee -a $J/usage.txt
echo "CHECK_DONE rc=$rc"
