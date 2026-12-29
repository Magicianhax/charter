"""Fake-door tests for charter_agent: no network, no payment, no wallet.

The graph builder takes its tools by injection, so these tests hand it fake
LangChain tools named like charter-mcp's and pin three things: the call order
offers -> run_python (with charter_lease only when the job outlives the
wait), the result printed, and that a usage error exits 2 with zero tool
calls -- in particular zero paid calls.

Run:  python -m unittest test_charter_agent -v
"""

from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

from langchain_core.tools import tool  # noqa: E402

import charter_agent  # noqa: E402

LEASE_ID = "a" * 32
OFFERS = {
    "offers": [
        {
            "offerId": "fakehost:1",
            "usdcPerInterval": "0.01",
            "intervalSeconds": 3600,
            "cpu": 1,
            "memoryMiB": 1024,
            "images": ["charter-job-python"],
        }
    ],
    "maxUsdcPerHour": "0.02",
    "maxUsdcPerDay": "0.50",
    "spentTodayUsdc": "0",
}
RENTED = {
    "leaseId": LEASE_ID,
    "offerId": "fakehost:1",
    "paidUsdc": "0.01",
    "paidThrough": "2026-12-06T05:00:00Z",
    "tx": "0xfake",
}
OUTPUT = {"stdout": "4\n", "stderr": "", "exitCode": 0}
RUN_DONE = {
    "rented": RENTED,
    "lease": {"leaseId": LEASE_ID, "state": "done", "outputParts": 1},
    "output": OUTPUT,
}
RUN_RUNNING = {
    "rented": RENTED,
    "lease": {"leaseId": LEASE_ID, "state": "running", "outputParts": 0},
    "next": "Still running. Call charter_lease with this leaseId to collect the output.",
}
LEASE_DONE = {
    "lease": {"leaseId": LEASE_ID, "state": "done", "outputParts": 1},
    "output": OUTPUT,
}
WALLET = {
    "address": "0x" + "1" * 40,
    "usdcOnBase": "1.5",
    "maxUsdcPerHour": "0.02",
    "maxUsdcPerDay": "0.50",
    "spentTodayUsdc": "0",
}


def make_tools(run_result=RUN_DONE, lease_result=LEASE_DONE, run_error=None, offers_text=None):
    """Fake Charter tools that record every call as (name, args)."""
    calls: list[tuple[str, dict]] = []

    @tool
    async def charter_offers() -> str:
        """Fake charter_offers."""
        calls.append(("charter_offers", {}))
        return offers_text if offers_text is not None else json.dumps(OFFERS)

    @tool
    async def charter_run_python(script: str, waitSeconds: int = 40) -> str:
        """Fake charter_run_python."""
        calls.append(
            ("charter_run_python", {"script": script, "waitSeconds": waitSeconds})
        )
        if run_error is not None:
            raise run_error
        return json.dumps(run_result)

    @tool
    async def charter_lease(leaseId: str) -> str:
        """Fake charter_lease."""
        calls.append(("charter_lease", {"leaseId": leaseId}))
        return json.dumps(lease_result)

    @tool
    async def charter_wallet() -> str:
        """Fake charter_wallet."""
        calls.append(("charter_wallet", {}))
        return json.dumps(WALLET)

    tools = [charter_offers, charter_run_python, charter_lease, charter_wallet]
    return tools, calls


def run_main(argv, tools):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = charter_agent.main(argv, tools=tools)
    return code, out.getvalue(), err.getvalue()


def paid_calls(calls):
    return [c for c in calls if c[0] == "charter_run_python"]


class CharterAgentTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.script = Path(self.tmp.name) / "job.py"
        self.script.write_text("print(2 + 2)\n", encoding="utf-8")

    def test_offers_then_run_python_order_and_output(self):
        tools, calls = make_tools()
        code, out, _ = run_main([str(self.script)], tools)
        self.assertEqual(code, 0)
        self.assertEqual([c[0] for c in calls], ["charter_offers", "charter_run_python"])
        self.assertEqual(
            calls[1][1], {"script": "print(2 + 2)\n", "waitSeconds": 40}
        )
        doc = json.loads(out)
        self.assertEqual(doc["leaseId"], LEASE_ID)
        self.assertEqual(doc["paidUsdc"], "0.01")
        self.assertEqual(doc["tx"], "0xfake")
        self.assertEqual(doc["output"], OUTPUT)

    def test_lease_collects_output_when_run_returns_only_lease_id(self):
        tools, calls = make_tools(run_result=RUN_RUNNING)
        code, out, _ = run_main([str(self.script), "--wait-seconds", "10"], tools)
        self.assertEqual(code, 0)
        self.assertEqual(
            [c[0] for c in calls],
            ["charter_offers", "charter_run_python", "charter_lease"],
        )
        self.assertEqual(calls[2][1], {"leaseId": LEASE_ID})
        self.assertEqual(json.loads(out)["output"], OUTPUT)

    def test_missing_script_file_exits_2_with_no_calls(self):
        tools, calls = make_tools()
        code, _, err = run_main([str(Path(self.tmp.name) / "nope.py")], tools)
        self.assertEqual(code, 2)
        self.assertIn("not found", err)
        self.assertEqual(calls, [])
        self.assertEqual(paid_calls(calls), [])

    def test_oversized_script_exits_2_with_no_calls(self):
        big = Path(self.tmp.name) / "big.py"
        big.write_bytes(b"#" * (charter_agent.MAX_SCRIPT_BYTES + 1))
        tools, calls = make_tools()
        code, _, err = run_main([str(big)], tools)
        self.assertEqual(code, 2)
        self.assertIn("8192", err)
        self.assertEqual(calls, [])
        self.assertEqual(paid_calls(calls), [])

    def test_empty_script_exits_2_with_no_calls(self):
        empty = Path(self.tmp.name) / "empty.py"
        empty.write_bytes(b"")
        tools, calls = make_tools()
        code, _, _ = run_main([str(empty)], tools)
        self.assertEqual(code, 2)
        self.assertEqual(calls, [])

    def test_wait_out_of_range_exits_2_with_no_calls(self):
        tools, calls = make_tools()
        code, _, _ = run_main([str(self.script), "--wait-seconds", "5"], tools)
        self.assertEqual(code, 2)
        self.assertEqual(calls, [])
        self.assertEqual(paid_calls(calls), [])

    def test_unknown_flag_exits_2_with_no_calls(self):
        tools, calls = make_tools()
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as raised:
                charter_agent.main([str(self.script), "--bogus"], tools=tools)
        self.assertEqual(raised.exception.code, 2)
        self.assertEqual(calls, [])
        self.assertEqual(paid_calls(calls), [])

    def test_tool_refusal_exits_1(self):
        tools, calls = make_tools(run_error=Exception("the wallet's payment was turned down"))
        code, out, err = run_main([str(self.script)], tools)
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("charter_run_python refused", err)
        self.assertEqual([c[0] for c in calls], ["charter_offers", "charter_run_python"])

    def test_refused_offers_stop_before_any_paid_call(self):
        # charter-mcp reports a refusal as plain "Error: ..." text (its fail()
        # answer), not JSON and not an exception through the adapter.
        tools, calls = make_tools(offers_text="Error: the door is unreachable")
        code, out, err = run_main([str(self.script)], tools)
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("charter_offers refused", err)
        self.assertIn("the door is unreachable", err)
        self.assertEqual([c[0] for c in calls], ["charter_offers"])
        self.assertEqual(paid_calls(calls), [])

    def test_offers_only_is_free(self):
        tools, calls = make_tools()
        code, out, _ = run_main(["--offers-only"], tools)
        self.assertEqual(code, 0)
        self.assertEqual([c[0] for c in calls], ["charter_offers"])
        self.assertEqual(json.loads(out)["offers"], OFFERS)

    def test_wallet_only_is_free(self):
        tools, calls = make_tools()
        code, out, _ = run_main(["--wallet-only"], tools)
        self.assertEqual(code, 0)
        self.assertEqual([c[0] for c in calls], ["charter_wallet"])
        self.assertEqual(json.loads(out)["wallet"], WALLET)


class ServerEnvTest(unittest.TestCase):
    def test_only_charter_and_runtime_vars_are_forwarded(self):
        with mock.patch.dict(
            os.environ,
            {
                "PATH": "/usr/bin",
                "HOME": "/home/operator",
                "CHARTER_MAX_USDC_PER_DAY": "5",
                "AWS_SECRET_ACCESS_KEY": "not-forwarded",
                "OPENAI_API_KEY": "not-forwarded",
            },
            clear=True,
        ):
            env = charter_agent._server_env()
        self.assertEqual(
            env,
            {
                "PATH": "/usr/bin",
                "HOME": "/home/operator",
                "CHARTER_MAX_USDC_PER_DAY": "5",
            },
        )


if __name__ == "__main__":
    unittest.main()
