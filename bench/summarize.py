"""Summarize Harbor job folders: one row per trial, then per-agent totals.

Usage: python3 bench/summarize.py <job-root> [<job-root> ...]
Each job root is a harbor -o folder (e.g. bench/jobs/smoke-kreeya). Reads only Harbor output files.
"""

import json
import math
import statistics
import sys
from datetime import datetime
from pathlib import Path


def secs(span):
    if not span or not span.get("started_at") or not span.get("finished_at"):
        return None
    f = lambda s: datetime.fromisoformat(s.replace("Z", "+00:00"))
    return (f(span["finished_at"]) - f(span["started_at"])).total_seconds()


def tool_calls(trial_dir: Path, meta: dict):
    if "tool_calls" in meta:  # Kreeya adapter
        return meta["tool_calls"]
    traj = trial_dir / "agent" / "trajectory.json"  # ATIF (OpenCode)
    if not traj.exists():
        return None
    steps = json.loads(traj.read_text()).get("steps", [])
    return sum(len(s.get("tool_calls") or []) for s in steps)


def wilson(k, n, z=1.96):
    if n == 0:
        return (0.0, 0.0)
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (max(0.0, c - h), min(1.0, c + h))


def trials(roots):
    for root in roots:
        for rj in sorted(Path(root).glob("*/*/result.json")):
            d = json.loads(rj.read_text())
            ar = d.get("agent_result") or {}
            meta = ar.get("metadata") or {}
            exc = d.get("exception_info") or {}
            reward = ((d.get("verifier_result") or {}).get("rewards") or {}).get("reward")
            yield {
                "agent": d["agent_info"]["name"],
                "version": d["agent_info"].get("version"),
                "task": d["task_name"].split("/")[-1],
                "trial": rj.parent.name,
                "reward": reward,
                "exception": exc.get("exception_type"),
                "exc_msg": (exc.get("exception_message") or "")[:160].replace("\n", " "),
                "in": ar.get("n_input_tokens") or 0,
                "cached": ar.get("n_cache_tokens") or 0,
                "out": ar.get("n_output_tokens") or 0,
                "cost": ar.get("cost_usd") or 0.0,
                "agent_secs": secs(d.get("agent_execution")),
                "tool_calls": tool_calls(rj.parent, meta),
                "exit": meta.get("kreeya_exit_code"),
                "refused": meta.get("refused_tool_calls"),
                "path": str(rj.parent),
            }


def main(roots):
    rows = list(trials(roots))
    print(f"{'agent':9} {'task':30} {'reward':>6} {'exception':28} {'in':>9} {'cached':>9} {'out':>7} {'cost$':>7} {'secs':>6} {'tools':>5}")
    for r in rows:
        print(
            f"{r['agent']:9} {r['task'][:30]:30} {str(r['reward']):>6} {str(r['exception'] or '-')[:28]:28} "
            f"{r['in']:>9} {r['cached']:>9} {r['out']:>7} {r['cost']:>7.3f} {r['agent_secs'] or 0:>6.0f} {str(r['tool_calls']):>5}"
        )
        if r["exception"]:
            print(f"          ↳ {r['exc_msg']}")
    print()
    for agent in sorted({r["agent"] for r in rows}):
        rs = [r for r in rows if r["agent"] == agent]
        solved = sum(1 for r in rs if (r["reward"] or 0) >= 1)
        lo, hi = wilson(solved, len(rs))
        cost = sum(r["cost"] for r in rs)
        tin = sum(r["in"] for r in rs)
        tcached = sum(r["cached"] for r in rs)
        times = [r["agent_secs"] for r in rs if r["agent_secs"] is not None]
        tools = [r["tool_calls"] for r in rs if r["tool_calls"] is not None]
        print(
            f"{agent}: solved {solved}/{len(rs)} ({solved / len(rs):.0%}, 95% CI {lo:.0%}-{hi:.0%}); "
            f"cost ${cost:.2f} (${cost / solved:.2f}/solve)" if solved else
            f"{agent}: solved 0/{len(rs)} (95% CI {lo:.0%}-{hi:.0%}); cost ${cost:.2f}",
        )
        print(
            f"  tokens in {tin} (cached {tcached / tin:.0%})" if tin else "  tokens in 0",
            f"out {sum(r['out'] for r in rs)}; median agent time {statistics.median(times) if times else 0:.0f}s; "
            f"median tool calls {statistics.median(tools) if tools else 'n/a'}; exceptions {sum(1 for r in rs if r['exception'])}",
        )


if __name__ == "__main__":
    assert abs(wilson(5, 10)[0] - 0.2366) < 1e-3  # self-check
    main(sys.argv[1:])
