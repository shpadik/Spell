"""Offline wire-contract driver. No SDK imports or external network calls."""

import asyncio
import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location(
    "counterpart",
    Path(__file__).resolve().parents[1] / "integrations/viktor_counterpart.py",
)
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)

payload = json.load(sys.stdin)
config = {
    "enabled": True,
    "owner_approved": True,
    "router_origin": "https://viktor-router.claudeiscool67.workers.dev",
    "source_path": "/automations/router-fixture",
    "trigger_source_id": "fixture-trigger",
    "source_kind": "webhook",
    "source_id": "fixture-source",
    "endpoint_id": "primary",
    "providers": {
        "github": {
            "identity": {"login": "fixture-org"},
            "actions": ["check", "list_pull_requests"],
            "resources": {"repo": {"repository": "fixture-org/router"}},
        },
        "cloudflare": {
            "identity": {
                "connection_id": "fixture-connection",
                "account_id": "a" * 32,
                "expected_user_id": "b" * 32,
            },
            "actions": ["check", "latest_deployment"],
            "resources": {
                "worker": {"account_id": "a" * 32, "script_name": "fixture-router"}
            },
        },
    },
}


class Providers:
    async def github(self, request, policy):
        return adapter.github_result(
            request,
            [
                {
                    "number": 17,
                    "title": "Counterpart contract fixture",
                    "state": "open",
                    "draft": False,
                    "html_url": "https://github.com/fixture-org/router/pull/17",
                    "body": "PRIVATE BODY MUST NOT LEAK",
                }
            ],
        )

    async def cloudflare(self, request, policy):
        return adapter.cloudflare_result(
            request,
            {
                "success": True,
                "result": {
                    "deployments": [
                        {
                            "id": "11111111-2222-4333-8444-555555555555",
                            "created_on": "2026-12-16T01:02:03.000Z",
                            "versions": [{}, {}],
                            "author_email": "PRIVATE IDENTITY MUST NOT LEAK",
                        }
                    ]
                },
            },
        )


sent = []
event = SimpleNamespace(
    id="fixture-event",
    source_path=config["source_path"],
    source_id=config["trigger_source_id"],
    source_kind="webhook",
    payload=payload,
)
outcome = asyncio.run(
    adapter.handle(
        event,
        config,
        Providers(),
        lambda url, body: sent.append({"url": url, "body": body}),
        lambda: payload["requested_at"] + 50,
    )
)
assert outcome == "delivered" and len(sent) == 1
print(json.dumps(sent[0]))
