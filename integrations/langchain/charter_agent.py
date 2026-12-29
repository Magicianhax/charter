#!/usr/bin/env python3
"""A LangGraph agent that rents a Charter machine and runs a Python job on it.

The graph is deterministic -- no LLM is involved. Three nodes call the
``charter-mcp`` tools in order, exactly as a tool-calling agent would:

    charter_offers  ->  charter_run_python  ->  charter_lease (only when the
    (free)              (paid, one interval)     job outlives the wait; free)

``charter-mcp`` runs beside this process as a stdio MCP server
(``npx -y charter-mcp@0.9``) and LangChain's MCP adapters turn its tools into
LangChain tools. All money rules -- the price read before signing, the hourly
and daily spend caps, the payee check -- live in ``charter-mcp``; this file
only checks the shape of its own arguments (a script file that exists, at most
8192 bytes, a wait of 10 to 240 seconds, the input limits the tool itself
states) and refuses them before any tool is called.

Exit codes: 0 the job's output was read, 1 a tool refused or the result is
not ready, 2 a usage error (nothing was called, so nothing was paid).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path
from typing import Any, Mapping, Sequence, TypedDict

from langchain_core.tools import BaseTool
from langgraph.graph import END, START, StateGraph

# The input limits charter_run_python states in its own tool description.
MAX_SCRIPT_BYTES = 8192
MIN_WAIT_SECONDS = 10
MAX_WAIT_SECONDS = 240
DEFAULT_WAIT_SECONDS = 40

CHARTER_MCP_PACKAGE = "charter-mcp@0.9"


class UsageError(Exception):
    """An argument this example can reject before any tool call (exit 2)."""


class AgentState(TypedDict, total=False):
    script: str
    wait_seconds: int
    offers: Any
    run_result: Any
    lease_result: Any
    lease_id: str
    output: Any
    error: str


def _tool_text(result: Any) -> str:
    """The text of a tool result, whether it came back as a string, as MCP
    content blocks, or already parsed."""
    if isinstance(result, str):
        return result
    if isinstance(result, list):
        parts = []
        for block in result:
            if isinstance(block, dict) and isinstance(block.get("text"), str):
                parts.append(block["text"])
            elif isinstance(block, str):
                parts.append(block)
        return "".join(parts)
    return json.dumps(result)


def _parse(result: Any) -> Any:
    """A charter-mcp tool answers with one JSON document as text. A refusal
    comes back as plain text starting with "Error:" (charter-mcp's fail()
    answer), which is not JSON: raise it, so a refused free read stops the
    graph instead of being stored as the tool's answer and routing onward
    to the paid call."""
    text = _tool_text(result)
    if text.startswith("Error:"):
        raise RuntimeError(text[len("Error:"):].strip() or "the tool refused")
    try:
        return json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return text


async def _call(tool: BaseTool, args: dict[str, Any]) -> Any:
    return _parse(await tool.ainvoke(args))


def build_graph(tools: Sequence[BaseTool] | Mapping[str, BaseTool]):
    """Compile the offers -> run_python -> lease graph over injected tools.

    ``tools`` is the list ``MultiServerMCPClient.get_tools()`` returns in
    production; the tests pass fake tools with the same names instead, so the
    graph runs against a fake door with no network and no payment.
    """
    by_name: dict[str, BaseTool] = (
        dict(tools) if isinstance(tools, Mapping) else {t.name: t for t in tools}
    )
    missing = [n for n in ("charter_offers", "charter_run_python", "charter_lease") if n not in by_name]
    if missing:
        raise ValueError(f"missing Charter tool(s): {', '.join(missing)}")

    async def check_offers(state: AgentState) -> AgentState:
        try:
            return {"offers": await _call(by_name["charter_offers"], {})}
        except Exception as e:  # a tool refusal is a result, not a crash
            return {"error": f"charter_offers refused: {e}"}

    async def run_python(state: AgentState) -> AgentState:
        try:
            result = await _call(
                by_name["charter_run_python"],
                {"script": state["script"], "waitSeconds": state["wait_seconds"]},
            )
        except Exception as e:
            return {"error": f"charter_run_python refused: {e}"}
        update: AgentState = {"run_result": result}
        if isinstance(result, dict):
            rented = result.get("rented") or {}
            lease = result.get("lease") or {}
            lease_id = rented.get("leaseId") or lease.get("leaseId")
            if lease_id:
                update["lease_id"] = lease_id
            if "output" in result:
                update["output"] = result["output"]
        if "output" not in update and "lease_id" not in update:
            update["error"] = "charter_run_python returned neither output nor a leaseId"
        return update

    async def collect_lease(state: AgentState) -> AgentState:
        try:
            result = await _call(by_name["charter_lease"], {"leaseId": state["lease_id"]})
        except Exception as e:
            return {"error": f"charter_lease refused: {e}"}
        update: AgentState = {"lease_result": result}
        if isinstance(result, dict) and "output" in result:
            update["output"] = result["output"]
            return update
        lease = result.get("lease") or {} if isinstance(result, dict) else {}
        lease_state = lease.get("state", "unknown")
        if lease_state in ("done", "closed"):
            update["error"] = f"lease {state['lease_id']} ended ({lease_state}) with no output"
        else:
            update["error"] = (
                f"lease {state['lease_id']} is still {lease_state}; collect its output "
                "later with charter_lease (free, the interval is already paid)"
            )
        return update

    def after_offers(state: AgentState) -> str:
        return END if state.get("error") else "run_python"

    def after_run(state: AgentState) -> str:
        if state.get("error") or "output" in state:
            return END
        return "collect_lease" if state.get("lease_id") else END

    graph = StateGraph(AgentState)
    graph.add_node("check_offers", check_offers)
    graph.add_node("run_python", run_python)
    graph.add_node("collect_lease", collect_lease)
    graph.add_edge(START, "check_offers")
    graph.add_conditional_edges("check_offers", after_offers, ["run_python", END])
    graph.add_conditional_edges("run_python", after_run, ["collect_lease", END])
    graph.add_edge("collect_lease", END)
    return graph.compile()


# Only these variables, plus every CHARTER_* setting, reach the charter-mcp
# subprocess; the rest of the operator's environment stays in this process.
_FORWARDED_ENV_VARS = frozenset(
    {
        "PATH",
        "HOME",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "http_proxy",
        "https_proxy",
        "NO_PROXY",
        "no_proxy",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    }
)


def _server_env() -> dict[str, str]:
    """The charter-mcp subprocess environment: PATH/HOME and the proxy/CA
    settings npx needs, plus every CHARTER_* setting (the spend caps among
    them). Unrelated shell variables are not forwarded."""
    return {
        key: value
        for key, value in os.environ.items()
        if key.startswith("CHARTER_") or key in _FORWARDED_ENV_VARS
    }


async def load_charter_tools() -> list[BaseTool]:
    """Start charter-mcp as a stdio MCP server and return its LangChain tools.

    Only PATH/HOME, the proxy/CA settings npx needs, and the operator's
    CHARTER_* settings (the spend caps CHARTER_MAX_USDC_PER_HOUR and
    CHARTER_MAX_USDC_PER_DAY among them) are forwarded to the server; the
    caps themselves are enforced by charter-mcp, not here.
    """
    from langchain_mcp_adapters.client import MultiServerMCPClient

    client = MultiServerMCPClient(
        {
            "charter": {
                "transport": "stdio",
                "command": "npx",
                "args": ["-y", CHARTER_MCP_PACKAGE],
                "env": _server_env(),
            }
        }
    )
    return await client.get_tools()


def load_script(path_text: str) -> str:
    """The script file's source, or a UsageError before any tool is called."""
    path = Path(path_text)
    if not path.is_file():
        raise UsageError(f"script file not found: {path_text}")
    try:
        data = path.read_bytes()
    except OSError as e:
        raise UsageError(f"cannot read script file {path_text}: {e}") from e
    if len(data) == 0:
        raise UsageError(f"script file is empty: {path_text}")
    if len(data) > MAX_SCRIPT_BYTES:
        raise UsageError(
            f"script is {len(data)} bytes; charter_run_python takes at most "
            f"{MAX_SCRIPT_BYTES} bytes"
        )
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as e:
        raise UsageError(f"script file is not valid UTF-8: {path_text}") from e


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="charter_agent.py",
        description=(
            "Rent a Charter machine through charter-mcp and run a Python "
            "script on it (charter_offers, then the paid charter_run_python, "
            "then charter_lease if the job outlives the wait)."
        ),
    )
    parser.add_argument(
        "script",
        nargs="?",
        help="Python script file to run on the rented machine (at most 8192 bytes)",
    )
    parser.add_argument(
        "--wait-seconds",
        type=int,
        default=DEFAULT_WAIT_SECONDS,
        help=(
            "how long charter_run_python waits for the job before handing "
            f"back a leaseId ({MIN_WAIT_SECONDS} to {MAX_WAIT_SECONDS}, "
            f"default {DEFAULT_WAIT_SECONDS})"
        ),
    )
    free = parser.add_mutually_exclusive_group()
    free.add_argument(
        "--offers-only",
        action="store_true",
        help="free: print charter_offers (machines, prices, caps) and stop",
    )
    free.add_argument(
        "--wallet-only",
        action="store_true",
        help="free: print charter_wallet (address to fund, balance, caps) and stop",
    )
    return parser.parse_args(argv)


def _summary(state: AgentState) -> dict[str, Any]:
    """The one JSON document printed on success."""
    if "wallet" in state:
        return {"wallet": state["wallet"]}
    summary: dict[str, Any] = {"offers": state.get("offers")}
    if state.get("lease_id"):
        summary["leaseId"] = state["lease_id"]
    run = state.get("run_result")
    rented = run.get("rented") or {} if isinstance(run, dict) else {}
    for key in ("paidUsdc", "paidThrough", "tx"):
        if rented.get(key):
            summary[key] = rented[key]
    if "output" in state:
        summary["output"] = state["output"]
    return summary


async def _run(args: argparse.Namespace, script: str | None, tools: Any) -> AgentState:
    if tools is None:
        tools = await load_charter_tools()
    by_name = dict(tools) if isinstance(tools, Mapping) else {t.name: t for t in tools}
    if args.wallet_only or args.offers_only:
        name = "charter_wallet" if args.wallet_only else "charter_offers"
        key = "wallet" if args.wallet_only else "offers"
        if name not in by_name:
            return {"error": f"missing Charter tool: {name}"}
        try:
            return {key: await _call(by_name[name], {})}  # type: ignore[typeddict-item]
        except Exception as e:
            return {"error": f"{name} refused: {e}"}
    graph = build_graph(by_name)
    return await graph.ainvoke({"script": script, "wait_seconds": args.wait_seconds})


def main(
    argv: Sequence[str] | None = None,
    tools: Sequence[BaseTool] | Mapping[str, BaseTool] | None = None,
) -> int:
    """Run the agent. ``tools`` is injectable so tests use a fake door.

    Returns 0 when the job's output was read, 1 when a tool refused (or the
    result is not ready), and 2 on a usage error -- in which case no tool
    was called and nothing was paid. argparse's own errors also exit 2.
    """
    args = parse_args(argv)
    script: str | None = None
    try:
        if not (args.offers_only or args.wallet_only):
            if args.script is None:
                raise UsageError(
                    "a script file is required (or use --offers-only / --wallet-only)"
                )
            script = load_script(args.script)
            if not MIN_WAIT_SECONDS <= args.wait_seconds <= MAX_WAIT_SECONDS:
                raise UsageError(
                    f"--wait-seconds is {args.wait_seconds}; charter_run_python "
                    f"takes {MIN_WAIT_SECONDS} to {MAX_WAIT_SECONDS}"
                )
    except UsageError as e:
        print(f"charter_agent: {e}", file=sys.stderr)
        return 2
    try:
        state = asyncio.run(_run(args, script, tools))
    except Exception as e:  # the MCP server would not start, a tool is missing, ...
        print(f"charter_agent: {e}", file=sys.stderr)
        return 1
    if state.get("error"):
        print(f"charter_agent: {state['error']}", file=sys.stderr)
        return 1
    print(json.dumps(_summary(state), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
