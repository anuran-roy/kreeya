"""Harbor installed-agent adapter for Kreeya.

Run from the repo root so `bench` is importable:
    PYTHONPATH=. harbor run -a bench.kreeya_agent:KreeyaAgent -m openrouter/<model> ...

Installs the repo's current HEAD commit (tracked files only) into the task container and runs
`kreeya --trust --yes-in-sandbox --apply --prompt <instruction>` against the task's working folder.
Kreeya's defaults are kept, including the nono sandbox, hardDeny rules and the network allowlist;
the only config change is the shell command timeout.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import shlex
import subprocess
import tempfile
import urllib.request
import uuid
from pathlib import Path
from typing import Any, ClassVar

from pydantic import Field

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent, PackageSpec, with_prompt_template
from harbor.agents.options import InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

REPO_ROOT = Path(__file__).resolve().parent.parent
NONO_VERSION = "0.84.0"
BUN_VERSION = "1.2.21"  # matches local dev bun
PNPM_VERSION = "10.15.1"  # matches package.json packageManager
SHELL_TIMEOUT_MS = 6_000_000  # 6000 s per shell command, as agreed for the benchmark

# Harbor provider prefix -> (Kreeya provider prefix, API key env vars Kreeya reads)
PROVIDERS: dict[str, tuple[str, tuple[str, ...]]] = {
    "openrouter": ("openrouter", ("OPENROUTER_API_KEY",)),
    "anthropic": ("anthropic", ("ANTHROPIC_API_KEY",)),
    "openai": ("openai", ("OPENAI_API_KEY",)),
    "gemini": ("google-studio", ("GEMINI_API_KEY", "GOOGLE_API_KEY")),
    "google": ("google-studio", ("GEMINI_API_KEY", "GOOGLE_API_KEY")),
}
# Kreeya thinking levels are off|low|medium|high
THINKING = {"none": "off", "off": "off", "minimal": "low", "low": "low", "medium": "medium", "high": "high"}

REMOTE_SRC = "/opt/kreeya"
INSTALL_PATH = "export BUN_INSTALL=/opt/bun PNPM_HOME=/opt/pnpm; export PATH=/opt/bun/bin:/opt/pnpm:$PATH"


def openrouter_limits(model: str) -> dict[str, int]:
    """Published context and max-output limits for an OpenRouter model id (e.g. deepseek/x).

    Kreeya assumes a 16,384-token output cap for models missing from its catalog; reasoning models can
    spend all of it thinking and end the turn with no edits. Per-model setup, not per-task tuning.
    """
    with urllib.request.urlopen("https://openrouter.ai/api/v1/models", timeout=30) as r:
        models = json.load(r)["data"]
    m = next((x for x in models if x["id"] == model), None)
    if m is None:
        raise ValueError(f"OpenRouter does not list model {model}")
    top = m.get("top_provider") or {}
    limits = {"contextWindow": int(m.get("context_length") or top.get("context_length") or 0)}
    if top.get("max_completion_tokens"):
        limits["maxOutputTokens"] = int(top["max_completion_tokens"])
    return {k: v for k, v in limits.items() if v > 0}


class KreeyaOptions(InstalledAgentOptions):
    reasoning_effort: str | None = Field(
        default=None, description="Mapped to Kreeya's preferences.thinkingLevel (off|low|medium|high)."
    )


def _git(*args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=REPO_ROOT, check=True, capture_output=True, text=True
    ).stdout.strip()


class KreeyaAgent(BaseInstalledAgent):
    capabilities = AgentCapabilities(reasoning_effort=True)
    options_model = KreeyaOptions
    options: KreeyaOptions
    SYSTEM_PACKAGES: ClassVar[dict[str, PackageSpec]] = {
        **BaseInstalledAgent.SYSTEM_PACKAGES,
        "unzip": PackageSpec.standard("unzip"),
        "tar": PackageSpec.standard("tar"),
        "gzip": PackageSpec.standard("gzip"),
    }

    _OUTPUT = "kreeya.txt"
    _SESSIONS = "kreeya-sessions"

    def __init__(self, *args: Any, **kwargs: Any):
        super().__init__(*args, **kwargs)
        self._commit = _git("rev-parse", "HEAD")
        if _git("status", "--porcelain", "--untracked-files=no"):
            self.logger.warning("Kreeya repo has uncommitted tracked changes; only HEAD is installed")
        self._exit_code: int | None = None
        self._harness_commit: str | None = None
        self._model_limits: dict[str, int] | None = None

    @staticmethod
    def name() -> str:
        return "kreeya"

    def version(self) -> str | None:
        return self._commit

    def get_version_command(self) -> str | None:
        return None

    def _provider(self) -> tuple[str, str, tuple[str, ...]]:
        """Returns (kreeya model id, kreeya provider, key env vars)."""
        if not self.model_name or "/" not in self.model_name:
            raise ValueError("Model must be provider/model, e.g. openrouter/anthropic/claude-sonnet-4")
        provider, rest = self.model_name.split("/", 1)
        if provider not in PROVIDERS:
            raise ValueError(f"Unsupported provider for Kreeya adapter: {provider}")
        kp, keys = PROVIDERS[provider]
        return f"{kp}/{rest}", kp, keys

    async def install(self, environment: BaseEnvironment) -> None:
        await self.ensure_system_dependencies(environment, ("curl", "bash", "git", "unzip", "tar", "gzip"))
        nono_sh = f"""
set -euo pipefail
case "$(uname -m)" in
  x86_64) T=x86_64-unknown-linux-musl ;;
  aarch64|arm64) T=aarch64-unknown-linux-gnu ;;
  *) echo "unsupported arch $(uname -m)"; exit 1 ;;
esac
cd "$(mktemp -d)"
U=https://github.com/always-further/nono/releases/download/v{NONO_VERSION}
curl -fsSLO "$U/nono-v{NONO_VERSION}-$T.tar.gz" && curl -fsSLO "$U/SHA256SUMS.txt"
grep " nono-v{NONO_VERSION}-$T.tar.gz$" SHA256SUMS.txt | sha256sum -c -
tar -xzf nono-v{NONO_VERSION}-$T.tar.gz
install -m 0755 "$(find . -type f -name nono | head -1)" /usr/local/bin/nono
nono --version
# Fail setup (not the task) when the kernel cannot sandbox, e.g. Landlock missing or under x86 emulation
mkdir -p /tmp/nono-probe && cd /tmp/nono-probe && nono run --silent --allow /tmp/nono-probe -- true
"""
        await self.exec_as_root(environment, command=nono_sh)
        await self.exec_as_root(
            environment,
            command=(
                f"set -euo pipefail; {INSTALL_PATH}; "
                # Run from / so pnpm does not read the task repo's packageManager field (npm/yarn repos made it refuse)
                "cd /; "
                # Retry transient download failures (seen: bun.sh install failing mid-run)
                "retry() { for i in 1 2 3 4 5; do \"$@\" && return 0; sleep $((i*10)); done; return 1; }; "
                f'retry bash -c \'curl -fsSL --retry 5 https://bun.sh/install | bash -s "bun-v{BUN_VERSION}"\' && bun --version && '
                f"retry bash -c 'curl -fsSL --retry 5 https://get.pnpm.io/install.sh | env PNPM_VERSION={PNPM_VERSION} SHELL=bash sh -' "
                "&& pnpm --version"
            ),
        )

        # Ship HEAD's tracked files (never untracked/ignored files such as local secrets)
        with tempfile.TemporaryDirectory() as tmp:
            tarball = Path(tmp) / "kreeya.tar.gz"
            subprocess.run(
                ["git", "archive", "--format=tar.gz", "-o", str(tarball), self._commit],
                cwd=REPO_ROOT,
                check=True,
            )
            await environment.upload_file(tarball, "/tmp/kreeya.tar.gz")
        await self.exec_as_root(
            environment,
            command=(
                f"set -euo pipefail; {INSTALL_PATH}; rm -rf {REMOTE_SRC} && mkdir -p {REMOTE_SRC} && "
                f"tar -xzf /tmp/kreeya.tar.gz -C {REMOTE_SRC} && cd {REMOTE_SRC} && "
                "pnpm install --frozen-lockfile && "
                f"ln -sf {REMOTE_SRC}/bin/kreeya /usr/local/bin/kreeya && "
                "ln -sf /opt/bun/bin/bun /usr/local/bin/bun && kreeya --version"
            ),
        )

    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        model_id, kprovider, key_names = self._provider()
        env = {k: v for k in key_names if (v := self._get_env(k))}
        if not env:
            raise ValueError(f"None of {key_names} is set in the host environment")

        config: dict[str, Any] = {
            "preferences": {"model": model_id},
            "security": {"timeoutMs": SHELL_TIMEOUT_MS},
        }
        if kprovider == "openrouter":
            rest = model_id.split("/", 1)[1]
            limits = openrouter_limits(rest)
            config["rootServices"] = {"providers": {"openrouter": {"models": {rest: limits}}}}
            self._model_limits = limits
        if self.options.reasoning_effort:
            level = THINKING.get(self.options.reasoning_effort.lower())
            if level is None:
                raise ValueError(f"Unsupported reasoning_effort: {self.options.reasoning_effort}")
            config["preferences"]["thinkingLevel"] = level
        await self.exec_as_agent(environment, command="mkdir -p -m 0700 ~/.kreeya")
        home = (await environment.exec(command="printf %s \"$HOME\"")).stdout.strip()
        await self._upload_config_text(
            environment, content=json.dumps(config), remote_path=f"{home}/.kreeya/config.json", filename="config.json"
        )

        workdir = (await environment.exec(command="pwd")).stdout.strip() or "/app"
        # Kreeya needs a git repo; give the task folder a baseline commit if it has none
        await self.exec_as_agent(
            environment,
            cwd=workdir,
            command=(
                "git config --global --add safe.directory '*'; "
                "git rev-parse --is-inside-work-tree >/dev/null 2>&1 || "
                "(git init -q && git add -A && git -c user.name=bench -c user.email=bench@local "
                "commit -q --allow-empty -m baseline)"
            ),
        )

        prompt_path = f"/tmp/kreeya-instruction-{uuid.uuid4().hex}.txt"
        await self._upload_config_text(
            environment, content=instruction, remote_path=prompt_path, filename="instruction.txt"
        )
        logs = self.environment_logs_dir.as_posix()
        out = shlex.quote(f"{logs}/{self._OUTPUT}")
        try:
            # Raw exec: a non-zero Kreeya exit (e.g. one refused tool call) is a result to record, not a crash
            result = await environment.exec(
                command=(
                    f"{INSTALL_PATH}; mkdir -p {shlex.quote(logs)}; "
                    f"kreeya --repo {shlex.quote(workdir)} --trust --yes-in-sandbox --apply "
                    f'--no-color -p "$(cat {prompt_path})" >{out} 2>&1; echo $?'
                ),
                cwd=workdir,
                env=env,
            )
            tail = (result.stdout or "").strip().splitlines()
            self._exit_code = int(tail[-1]) if tail and tail[-1].isdigit() else None

            # Kreeya commits only inside its isolated worktree and --apply leaves the changes uncommitted, but
            # graders such as DeepSWE diff <base>..HEAD. Commit what --apply wrote, on a new branch off main.
            commit = await environment.exec(
                cwd=workdir,
                command=(
                    "git config --global --add safe.directory '*'; "
                    "if [ -n \"$(git status --porcelain)\" ]; then "
                    "case \"$(git rev-parse --abbrev-ref HEAD)\" in main|master|HEAD) git checkout -q -b kreeya/changes;; esac; "
                    "git add -A && git -c user.name=kreeya -c user.email=kreeya@local commit -q -m 'Kreeya changes' "
                    "&& git rev-parse HEAD; fi"
                ),
            )
            self._harness_commit = (commit.stdout or "").strip() or None
        finally:
            # Also on agent timeout, when Harbor cancels run(): keep the sessions so usage and the transcript survive
            with contextlib.suppress(Exception):
                await asyncio.wait_for(
                    environment.exec(
                        command=(
                            f"set -e; D={shlex.quote(logs + '/' + self._SESSIONS)}; mkdir -p \"$D\"; "
                            "for s in ~/.kreeya/sessions/*/; do n=$(basename \"$s\"); mkdir -p \"$D/$n\"; "
                            "cp \"$s\"events.jsonl \"$s\"session.json \"$D/$n/\" 2>/dev/null || true; done"
                        )
                    ),
                    timeout=60,
                )

    def populate_context_post_run(self, context: AgentContext) -> None:
        inp = cached = out = 0
        cost = 0.0
        tool_calls = refused = 0
        model_committed = False
        provider = self._provider()[1] if self.model_name else ""
        for events in (self.logs_dir / self._SESSIONS).glob("*/events.jsonl"):
            for line in events.read_text(errors="replace").splitlines():
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if ev.get("type") == "usage_recorded":
                    inp += ev.get("inputTokens", 0)
                    cached += ev.get("cachedTokens", 0)
                    out += ev.get("outputTokens", 0)
                    cost += ev.get("costUsd", 0.0)
                elif ev.get("type") == "tool_call":
                    tool_calls += 1
                    args = ev.get("args") or {}
                    model_committed |= ev.get("tool") == "git_commit" or (
                        isinstance(args, dict) and "git commit" in str(args.get("command", ""))
                    )
                elif ev.get("type") == "tool_result" and not ev.get("ok", True):
                    o = str(ev.get("output", ""))
                    refused += o.startswith("[policy:") or o.startswith("[untrusted-workspace]")
        # Harbor counts cached tokens inside input; Anthropic reports input_tokens without cache reads
        context.n_input_tokens = inp + cached if provider == "anthropic" else inp
        context.n_cache_tokens = cached
        context.n_output_tokens = out
        context.cost_usd = cost
        context.metadata = {
            **(context.metadata or {}),
            "kreeya_commit": self._commit,
            "kreeya_exit_code": self._exit_code,
            "tool_calls": tool_calls,
            "refused_tool_calls": refused,
            # harness_commit: SHA the adapter committed in the task repo; model_committed: the model itself
            # committed (in its worktree), the analogue of OpenCode committing on its own
            "model_limits": self._model_limits,
            "harness_commit": self._harness_commit,
            "model_committed": model_committed,
            "cost_source": "kreeya catalog estimate",
        }
