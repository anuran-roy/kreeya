#!/bin/bash
# Restart the DeepSWE full run after the task-cache crash and the Kreeya model-limits fix.
# Both agents start fresh jobs together (harbor job resume refused OpenCode's job: lock mismatch).
# Earlier partial results are kept: deepswe-full/kreeya-16k-cap, deepswe-full/opencode-run1-partial.
# Same model, timeouts, network and $50 total spend limit. Run on the bench host from the repo root.
set -euo pipefail
set -a; . ~/.bench-env; set +a   # provides OPENROUTER_API_KEY (never echoed)
MODEL=openrouter/deepseek/deepseek-v4.1-flash-1214
LIMIT_USD=50
N=${N:-6}
H=bench/.venv/bin/harbor
J=bench/jobs/deepswe-full
usage() { curl -s https://openrouter.ai/api/v1/key -H "Authorization: Bearer $OPENROUTER_API_KEY" | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["usage"])'; }
TASKS=(); while IFS=$'\t' read -r t _; do TASKS+=(-i "datacurve/$t"); done < bench/deepswe-all-tasks.tsv
[ "${#TASKS[@]}" -eq 226 ] || { echo "expected 113 tasks"; exit 1; }
echo "openrouter_usage_before_continue=$(usage) $(date -u +%FT%TZ)" | tee -a $J/usage.txt

PYTHONPATH=. $H run -q -d datacurve/deep-swe-1-1 "${TASKS[@]}" -a bench.kreeya_agent:KreeyaAgent -m $MODEL -k 3 -n $N --allow-agent-host openrouter.ai -o $J/kreeya > $J/kreeya.log 2>&1 &
K=$!
sleep 30   # stagger start (task cache is already complete)
$H run -q -d datacurve/deep-swe-1-1 "${TASKS[@]}" -a opencode -m $MODEL -k 3 -n $N --allow-agent-host openrouter.ai -o $J/opencode > $J/opencode.log 2>&1 &
O=$!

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
