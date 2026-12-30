#!/bin/bash
# Replacement spend watchdog for the running DeepSWE full run (limit raised from $50 to $95 by the user).
# Watches the two harbor jobs already started by run_deepswe_continue.sh; SIGINTs both at the limit.
# Usage, from the repo root on the bench host: bench/watchdog_deepswe.sh <limit_usd> <kreeya_pid> <opencode_pid>
set -uo pipefail
set -a; . ~/.bench-env; set +a   # provides OPENROUTER_API_KEY (never echoed)
LIMIT_USD=$1 K=$2 O=$3
J=bench/jobs/deepswe-full
usage() { curl -s https://openrouter.ai/api/v1/key -H "Authorization: Bearer $OPENROUTER_API_KEY" | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["usage"])'; }
echo "watchdog_limit=$LIMIT_USD usage=$(usage) $(date -u +%FT%TZ)" | tee -a $J/usage.txt

while kill -0 $K 2>/dev/null || kill -0 $O 2>/dev/null; do
  u=$(usage || echo 0); echo "$(date -u +%FT%TZ) usage=$u" >> $J/usage.txt
  if python3 -c "import sys; sys.exit(0 if float('$u') >= $LIMIT_USD else 1)"; then
    echo "SPEND_LIMIT_REACHED usage=$u" | tee -a $J/usage.txt
    kill -INT $K $O 2>/dev/null || true
    break
  fi
  sleep 60
done
# The jobs are not our children, so wait by polling.
while kill -0 $K 2>/dev/null || kill -0 $O 2>/dev/null; do sleep 10; done
echo "openrouter_usage_after=$(usage) $(date -u +%FT%TZ)" | tee -a $J/usage.txt
echo "FULL_DONE"
