"""All fixtures are synthetic. No SDK, provider, subscription or HTTP calls."""

import asyncio
import builtins
import importlib.util
import json
import os
import tempfile
import unittest
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "counterpart",
    Path(__file__).resolve().parents[1] / "integrations/viktor_counterpart.py",
)
m = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(m)
NOW = 1800000000000
RID = "00000000-0000-4000-8000-000000000001"
ACCOUNT = "0" * 32


def config():
    return {
        "enabled": True,
        "owner_approved": True,
        "router_origin": "https://router.example.invalid",
        "source_path": "/automations/synthetic",
        "trigger_source_id": "trigger_fixture",
        "source_kind": "webhook",
        "source_id": "source_fixture",
        "endpoint_id": "primary",
        "providers": {
            "github": {
                "identity": {"login": "synthetic-login"},
                "actions": ["check", "list_pull_requests"],
                "resources": {"repo": {"repository": "synthetic/example"}},
            },
            "cloudflare": {
                "identity": {
                    "connection_id": "synthetic_connection",
                    "account_id": ACCOUNT,
                    "expected_user_id": "2" * 32,
                },
                "actions": ["check", "latest_deployment"],
                "resources": {
                    "worker": {"account_id": ACCOUNT, "script_name": "synthetic-worker"}
                },
            },
        },
    }


def event(provider="github", action="check"):
    c = config()
    rid = "repo" if provider == "github" else "worker"
    return SimpleNamespace(
        id="event_fixture",
        source_path=c["source_path"],
        source_id=c["trigger_source_id"],
        source_kind="webhook",
        received_at=datetime.now(timezone.utc),
        headers={},
        payload={
            "kind": m.KIND,
            "request_id": RID,
            "source_id": c["source_id"],
            "endpoint_id": "primary",
            "provider": provider,
            "resource_id": rid,
            "resource": deepcopy(c["providers"][provider]["resources"][rid]),
            "action": action,
            "requested_at": NOW,
            "expires_at": NOW + 300000,
            "callback_url": f"{c['router_origin']}/api/integrations/callback/{RID}?token={'a' * 64}",
        },
    )


def repository():
    return {
        "full_name": "synthetic/example",
        "default_branch": "main",
        "open_issues_count": 3,
        "archived": False,
        "private": True,
        "owner": {"login": "must-not-escape"},
        "body": "secret",
    }


def pull():
    return {
        "number": 17,
        "title": "Safe\x00 title\x85\u202e",
        "state": "open",
        "draft": False,
        "html_url": "https://github.com/synthetic/example/pull/17",
        "body": "MUST NOT LEAK",
        "user": {"login": "MUST NOT LEAK"},
    }


def deployment():
    return {
        "success": True,
        "result": {
            "deployments": [
                {
                    "id": RID,
                    "created_on": "2026-12-16T01:02:03.000Z",
                    "versions": [{}, {}],
                    "author_email": "MUST NOT LEAK",
                }
            ]
        },
    }


def ok(data):
    return SimpleNamespace(kind="data", ok=True, data=data)


class Fixtures:
    def __init__(self):
        self.calls = []

    async def github(self, p, policy):
        self.calls.append(p["action"])
        return m.github_result(
            p, [pull()] if p["action"] == "list_pull_requests" else repository()
        )

    async def cloudflare(self, p, policy):
        self.calls.append(p["action"])
        return m.cloudflare_result(p, deployment())


class HandlerTests(unittest.TestCase):
    def run_handler(self, e=None, c=None, providers=None):
        sent = []
        providers = providers or Fixtures()
        status = asyncio.run(
            m.handle(
                e or event(),
                c or config(),
                providers,
                lambda url, body: sent.append((url, body)),
                lambda: NOW,
            )
        )
        return status, sent, providers

    def test_all_actions_exact_callbacks(self):
        for provider, actions in m.ACTIONS.items():
            for action in actions:
                with self.subTest(provider=provider, action=action):
                    status, sent, adapter = self.run_handler(event(provider, action))
                    self.assertEqual(status, "delivered")
                    body = sent[0][1]
                    self.assertEqual(
                        set(body),
                        {
                            "request_id",
                            "source_id",
                            "endpoint_id",
                            "provider",
                            "resource_id",
                            "action",
                            "status",
                            "observed_at",
                            "result",
                            "error",
                        },
                    )
                    self.assertEqual(body["action"], action)
                    self.assertEqual(body["status"], "connected")
                    self.assertNotIn("MUST NOT LEAK", json.dumps(body))
                    self.assertNotIn("must-not-escape", json.dumps(body))
                    self.assertEqual(adapter.calls, [action])

    def test_pr_projection_sanitizes_and_bounds_title(self):
        p = event(action="list_pull_requests").payload
        row = pull()
        row["title"] += "x" * 500
        result = m.github_result(p, [row])
        self.assertEqual(set(result), {"repository", "pull_requests"})
        entry = result["pull_requests"][0]
        self.assertEqual(set(entry), {"number", "title", "state", "draft", "url"})
        self.assertEqual(len(entry["title"]), 200)
        self.assertNotIn("\x85", entry["title"])
        self.assertNotIn("\u202e", entry["title"])

    def test_twenty_max_unicode_titles_fit_callback(self):
        class MaxTitles:
            async def github(self, p, policy):
                return {
                    "repository": "synthetic/example",
                    "pull_requests": [
                        {
                            "number": n,
                            "title": "😀" * 200,
                            "state": "open",
                            "draft": False,
                            "url": f"https://github.com/synthetic/example/pull/{n}",
                        }
                        for n in range(1, 21)
                    ],
                }

        status, sent, _ = self.run_handler(
            event(action="list_pull_requests"), providers=MaxTitles()
        )
        self.assertEqual(status, "delivered")
        self.assertEqual(sent[0][1]["status"], "connected")
        self.assertLessEqual(len(m.bounded_json(sent[0][1], m.CALLBACK_LIMIT)), 32768)

    def test_empty_pull_list_valid(self):
        self.assertEqual(
            m.github_result(event(action="list_pull_requests").payload, []),
            {"repository": "synthetic/example", "pull_requests": []},
        )

    def test_malformed_pr_rejected(self):
        for field, bad in [
            ("number", True),
            ("number", 0),
            ("number", 2**53),
            ("state", "closed"),
            ("draft", "false"),
            ("title", None),
            ("html_url", "https://evil.invalid/pull/17"),
            ("html_url", "https://github.com/synthetic/example/pull/17?x=1"),
        ]:
            row = pull()
            row[field] = bad
            with self.subTest(field=field, bad=bad), self.assertRaises(m.Rejected):
                m.github_result(event(action="list_pull_requests").payload, [row])
        for rows in [[pull()] * 21, [pull(), pull()]]:
            with self.assertRaises(m.Rejected):
                m.github_result(event(action="list_pull_requests").payload, rows)

    def test_payload_all_fields_strict_before_reads(self):
        invalid = {
            "kind": "chat",
            "request_id": "invalid",
            "source_id": "other",
            "endpoint_id": "other",
            "provider": "shell",
            "resource_id": "other",
            "resource": {"repository": "other/repo"},
            "action": "delete",
            "requested_at": True,
            "expires_at": NOW,
            "callback_url": "https://evil.invalid/",
        }
        for field, bad in invalid.items():
            e = event()
            e.payload[field] = bad
            with self.subTest(field=field):
                status, sent, adapter = self.run_handler(e)
                self.assertEqual((status, sent, adapter.calls), ("rejected", [], []))
        for key in m.REQUEST_KEYS:
            e = event()
            del e.payload[key]
            self.assertEqual(self.run_handler(e)[0], "rejected", key)
        e = event()
        e.payload["command"] = "rm -rf /"
        self.assertEqual(self.run_handler(e)[0], "rejected")

    def test_envelope_identity_pinned(self):
        for field in ["id", "source_path", "source_id", "source_kind"]:
            e = event()
            setattr(e, field, "wrong" if field != "id" else "")
            status, sent, adapter = self.run_handler(e)
            self.assertEqual((status, sent, adapter.calls), ("rejected", [], []))

    def test_callback_exact_origin_path_and_capability(self):
        good = event().payload["callback_url"]
        bad_urls = [
            good.replace("https:", "http:"),
            good.replace("router.", "router.evil."),
            good.replace("/api/", "//api/"),
            good + "&x=1",
            good + "#fragment",
            good.replace("?token=", "?token=x&token="),
            good.replace(RID, "x"),
            good.replace("?token=", "?TOKEN="),
            good.replace("a" * 64, "A" * 64),
            good.replace("https://", "https://user@"),
            good.replace("https://", "https://user:password@"),
        ]
        for url in bad_urls:
            e = event()
            e.payload["callback_url"] = url
            status, sent, adapter = self.run_handler(e)
            self.assertEqual((status, sent, adapter.calls), ("rejected", [], []), url)

    def test_time_bounds(self):
        for field, bad in [
            ("requested_at", NOW + 10001),
            ("requested_at", NOW - 300001),
            ("expires_at", NOW + 300001),
            ("expires_at", NOW - 1),
            ("requested_at", 1.5),
            ("expires_at", 2**53),
        ]:
            e = event()
            e.payload[field] = bad
            self.assertEqual(self.run_handler(e)[0], "rejected")

    def test_approval_and_action_policy_required(self):
        for field in ["enabled", "owner_approved"]:
            c = config()
            c[field] = False
            self.assertEqual(self.run_handler(c=c)[0], "rejected")
        c = config()
        c["providers"]["github"]["actions"] = ["check"]
        self.assertEqual(
            self.run_handler(event(action="list_pull_requests"), c)[0], "rejected"
        )

    def test_exact_resource_schema_and_account_identity(self):
        c = config()
        c["providers"]["cloudflare"]["resources"]["worker"]["account_id"] = "1" * 32
        self.assertEqual(self.run_handler(event("cloudflare"), c)[0], "rejected")
        c = config()
        c["providers"]["github"]["resources"]["repo"]["command"] = "arbitrary"
        self.assertEqual(self.run_handler(c=c)[0], "rejected")

    def test_cloudflare_user_pin_shapes(self):
        for user_id in ("2" * 32, "user:" + "2" * 32):
            c = config()
            c["providers"]["cloudflare"]["identity"]["expected_user_id"] = user_id
            with self.subTest(user_id=user_id):
                self.assertEqual(
                    self.run_handler(event("cloudflare"), c)[0], "delivered"
                )
        for user_id in (
            "",
            "account:" + "2" * 32,
            "USER:" + "2" * 32,
            "user:" + "2" * 31,
            "user:" + "a" * 31 + "G",
            "user:user:" + "2" * 32,
            "user:" + "2" * 32 + " ",
            "must-not-escape@example.invalid",
            None,
            True,
        ):
            c = config()
            c["providers"]["cloudflare"]["identity"]["expected_user_id"] = user_id
            with self.subTest(user_id=user_id):
                status, sent, adapter = self.run_handler(event("cloudflare"), c)
                self.assertEqual((status, sent, adapter.calls), ("rejected", [], []))

    def test_oversize_payload_no_reads(self):
        e = event()
        e.payload["extra"] = "x" * m.LIMIT
        self.assertEqual(self.run_handler(e)[0], "rejected")

    def test_provider_exception_redacted(self):
        class Broken:
            async def github(self, *args):
                raise RuntimeError("SECRET TOKEN AND BODY")

        status, sent, _ = self.run_handler(providers=Broken())
        self.assertEqual(status, "delivered")
        self.assertEqual(sent[0][1]["error"], "provider_unavailable")
        self.assertIsNone(sent[0][1]["result"])
        self.assertNotIn("SECRET", json.dumps(sent))

    def test_draft_approval_is_not_connected(self):
        class DraftProvider:
            async def cloudflare(self, *args):
                return m.sdk_data(
                    SimpleNamespace(
                        kind="draft", ok=False, data={"draft_id": "must-not-escape"}
                    )
                )

        status, sent, _ = self.run_handler(
            event("cloudflare"), providers=DraftProvider()
        )
        self.assertEqual(status, "delivered")
        self.assertEqual(sent[0][1]["status"], "error")
        self.assertEqual(sent[0][1]["error"], "approval_required")
        self.assertIsNone(sent[0][1]["result"])
        self.assertNotIn("must-not-escape", json.dumps(sent))

    def test_test_fire_never_calls_sender(self):
        with patch.dict(os.environ, {"TRIGGER_TEST_FIRE": "1"}):
            status, sent, _ = self.run_handler()
        self.assertEqual((status, sent), ("test_fire", []))

    def test_no_callback_after_provider_outlives_capability(self):
        ticks = iter([NOW, NOW + 300000])
        sent = []
        status = asyncio.run(
            m.handle(
                event(),
                config(),
                Fixtures(),
                lambda *a: sent.append(a),
                lambda: next(ticks),
            )
        )
        self.assertEqual((status, sent), ("expired", []))

    def test_disabled_and_dry_run_never_import_sdk(self):
        original = builtins.__import__

        def guard(name, *args, **kwargs):
            if name == "sdk" or name.startswith("sdk."):
                self.fail("SDK loaded")
            return original(name, *args, **kwargs)

        for enabled, dry in [(False, False), (True, True)]:
            c = config()
            c["enabled"] = enabled
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "owner-config.json"
                path.write_text(json.dumps(c))
                with (
                    patch("builtins.__import__", guard),
                    patch.object(m, "send_callback", side_effect=AssertionError),
                    patch.object(m, "CONFIG_DIR", Path(tmp)),
                ):
                    self.assertEqual(
                        m.main(["--config", "owner"] + (["--dry-run"] if dry else [])),
                        0,
                    )


class ConfigPathTests(unittest.TestCase):
    def test_cli_selector_rejects_paths_and_config_links(self):
        with (
            patch("pathlib.Path.open", side_effect=AssertionError("must not read")),
            self.assertRaises(SystemExit),
        ):
            m.main(["--config", "../../secrets.json"])
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            target = base / "other.json"
            target.write_text("{}")
            (base / "owner-config.json").symlink_to(target)
            with patch.object(m, "CONFIG_DIR", base):
                self.assertEqual(m.main(["--config", "owner", "--dry-run"]), 1)

    def test_config_read_is_bounded_before_json_parsing(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / "owner-config.json").write_text(" " * 65537)
            with patch.object(m, "CONFIG_DIR", base):
                self.assertEqual(m.main(["--config", "owner", "--dry-run"]), 1)


class SDKContractTests(unittest.TestCase):
    def test_github_fixed_get_calls_and_login_pin(self):
        async def run(login):
            calls = []

            async def cli(*, args):
                calls.append(args)
                data = {"login": login} if args[3] == "user" else [pull()]
                return SimpleNamespace(exit_code=0, error=None, stdout=json.dumps(data))

            module = ModuleType("sdk.tools.github_tools")
            module.coworker_github_cli = cli
            with patch.dict("sys.modules", {"sdk.tools.github_tools": module}):
                try:
                    result = await m.SDKProviders().github(
                        event(action="list_pull_requests").payload,
                        config()["providers"]["github"],
                    )
                except m.Rejected:
                    result = None
            return calls, result

        calls, result = asyncio.run(run("synthetic-login"))
        self.assertEqual(
            calls,
            [
                ["api", "--method", "GET", "user", "--jq", "{login}"],
                [
                    "api",
                    "--method",
                    "GET",
                    "repos/synthetic/example/pulls?state=open&per_page=20",
                    "--jq",
                    "[.[] | {number,title,state,draft,html_url}]",
                ],
            ],
        )
        self.assertEqual(len(result["pull_requests"]), 1)
        calls, result = asyncio.run(run("Synthetic-login"))
        self.assertEqual(len(calls), 1)
        self.assertIsNone(result)

    def test_cloudflare_identity_draft_and_fixed_get(self):
        async def run(draft_at=None, user_id="2" * 32, expected_user_id="2" * 32):
            calls = []

            class UnattendedApprovalRequired(Exception):
                pass

            class Connection:
                async def whoami(self):
                    calls.append(("whoami", {}))
                    if draft_at == "unattended":
                        raise UnattendedApprovalRequired("redacted")
                    return ok(
                        {"id": user_id, "email": "must-not-escape@example.invalid"}
                    )

                async def search(self, **kw):
                    calls.append(("search", kw))
                    return (
                        SimpleNamespace(
                            kind="draft", ok=False, data={"draft_id": "synthetic"}
                        )
                        if draft_at == "search"
                        else ok(
                            {
                                "path": "/accounts/{account_id}/workers/scripts/{script_name}/deployments",
                                "method": "GET",
                                "available": True,
                            }
                        )
                    )

                async def execute(self, **kw):
                    calls.append(("execute", kw))
                    return (
                        SimpleNamespace(
                            kind="draft", ok=False, data={"draft_id": "synthetic"}
                        )
                        if draft_at == "execute"
                        else ok(deployment())
                    )

            module = ModuleType("sdk.v2")
            module.ApprovalRequired = UnattendedApprovalRequired

            def connect(name, **kw):
                self.assertEqual(
                    (name, kw),
                    ("cloudflare", {"connection_id": "synthetic_connection"}),
                )
                return Connection()

            module.connect = connect
            with patch.dict("sys.modules", {"sdk.v2": module}):
                policy = config()["providers"]["cloudflare"]
                policy["identity"]["expected_user_id"] = expected_user_id
                try:
                    result = await m.SDKProviders().cloudflare(
                        event("cloudflare", "latest_deployment").payload, policy
                    )
                except m.Rejected:
                    result = None
            return calls, result

        for draft, count in [("unattended", 1), ("search", 2), ("execute", 3)]:
            calls, result = asyncio.run(run(draft))
            self.assertEqual(len(calls), count)
            self.assertIsNone(result)
        calls, result = asyncio.run(run(user_id="1" * 32))
        self.assertEqual(len(calls), 1)
        self.assertIsNone(result)
        prefixed_id = "user:" + "2" * 32
        for actual, expected in (
            (prefixed_id, "2" * 32),
            ("2" * 32, prefixed_id),
            ("user:" + "1" * 32, prefixed_id),
            ("account:" + "2" * 32, prefixed_id),
        ):
            with self.subTest(actual=actual, expected=expected):
                calls, result = asyncio.run(
                    run(user_id=actual, expected_user_id=expected)
                )
                self.assertEqual(len(calls), 1)
                self.assertIsNone(result)
        calls, result = asyncio.run(
            run(user_id=prefixed_id, expected_user_id=prefixed_id)
        )
        self.assertEqual(result["versions"], 2)
        self.assertEqual(len(calls), 3)
        self.assertNotIn(prefixed_id, json.dumps(result))
        calls, result = asyncio.run(run())
        self.assertEqual(result["versions"], 2)
        self.assertNotIn("email", json.dumps(result))
        self.assertIn("spec.paths", calls[1][1]["code"])
        code = calls[2][1]["code"]
        self.assertIn('cloudflare.request({method: "GET"', code)
        self.assertIn(
            f"/accounts/{ACCOUNT}/workers/scripts/synthetic-worker/deployments", code
        )
        self.assertNotIn("fetch(", code)
        self.assertEqual(calls[2][1]["account_id"], ACCOUNT)

    def test_callback_bounded_timeout_and_test_fire(self):
        response = SimpleNamespace(status=200, read=lambda size: b"{}")
        context = unittest.mock.MagicMock()
        context.__enter__.return_value = response
        opener = unittest.mock.Mock()
        opener.open.return_value = context
        with patch.object(m.urllib.request, "build_opener", return_value=opener):
            with patch.dict(os.environ, {"TRIGGER_TEST_FIRE": "0"}):
                m.send_callback("https://router.example.invalid/", {"ok": True})
            self.assertEqual(opener.open.call_args.kwargs["timeout"], 10)
            self.assertEqual(opener.open.call_args.args[0].method, "POST")
            with patch.dict(os.environ, {"TRIGGER_TEST_FIRE": "1"}):
                m.send_callback("https://router.example.invalid/", {"ok": True})
            self.assertEqual(opener.open.call_count, 1)
            response.read = lambda size: b"x" * size
            with self.assertRaises(m.Rejected):
                m.send_callback("https://router.example.invalid/", {"ok": True})

    def test_redirects_refused(self):
        for status in [301, 302, 303, 307, 308]:
            with self.assertRaises(m.Rejected):
                m.NoRedirect().redirect_request(
                    None, None, status, "", {}, "https://evil.invalid"
                )


if __name__ == "__main__":
    unittest.main()
