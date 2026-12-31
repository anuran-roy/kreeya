#!/bin/bash
# DeepSWE Phase 4 smoke test. Setup check: 5 SWE-bench Verified tasks/agent (not a result: likely
# contaminated). Cost check: 3 DeepSWE 1.1 tasks/agent. All 4 jobs and all their tasks run concurrently.
# Run on the bench host from the repo root.
set -euo pipefail
set -a; . ~/.bench-env; set +a   # provides OPENROUTER_API_KEY (never echoed)
MODEL=openrouter/deepseek/deepseek-v4.1-flash-1214
H=bench/.venv/bin/harbor
J=bench/jobs/deepswe-smoke
# DeepSWE agents run with no network; allow only the model API, identically for both agents
NET=(--allow-agent-host openrouter.ai)
usage() { curl -s https://openrouter.ai/api/v1/key -H "Authorization: Bearer $OPENROUTER_API_KEY" | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["usage"])'; }
sel() { local org=$1 f=$2; while read -r t; do printf -- '-i\n%s/%s\n' "$org" "$t"; done < "$f"; }
mapfile -t SWE < <(sel swe-bench bench/swe-verified-setup-tasks.txt)
mapfile -t DEEP < <(sel datacurve bench/deepswe-cost-tasks.txt)
mkdir -p $J
echo "openrouter_usage_before_${PART:-all}=$(usage)" | tee -a $J/usage.txt
run() { local name=$1 ds=$2 n=$3 agent=$4; shift 4
  PYTHONPATH=. $H run -q -d $ds "$@" -a $agent -m $MODEL -k 1 -n $n "${NET[@]}" -o $J/$name > $J/$name.log 2>&1; }
PART=${PART:-all}   # all | swe | deep (rerun one half after a setup fix)
jobs_n=0
if [ "$PART" != deep ]; then
  run swe-kreeya    swe-bench/swe-bench-verified 5 bench.kreeya_agent:KreeyaAgent "${SWE[@]}" &
  run swe-opencode  swe-bench/swe-bench-verified 5 opencode "${SWE[@]}" &
  jobs_n=$((jobs_n+2))
fi
if [ "$PART" != swe ]; then
  run deep-kreeya   datacurve/deep-swe-1-1 3 bench.kreeya_agent:KreeyaAgent "${DEEP[@]}" &
  run deep-opencode datacurve/deep-swe-1-1 3 opencode "${DEEP[@]}" &
  jobs_n=$((jobs_n+2))
fi
rc=0; for i in $(seq 1 $jobs_n); do wait -n || rc=1; done
echo "openrouter_usage_after=$(usage)" | tee -a $J/usage.txt
echo "SMOKE_DONE part=$PART rc=$rc"
