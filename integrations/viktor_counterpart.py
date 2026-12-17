"""Owner-installed, deterministic read-only Router integration handler (stdlib core)."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import time
import unicodedata
import urllib.request
from datetime import datetime
from pathlib import Path

KIND = "router.integration.request.v1"
LIMIT = 16384
CALLBACK_LIMIT = 32768
SAFE = 2**53 - 1
UUID = r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"
ID = r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}"
REPO = r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?/[A-Za-z0-9_.-]{1,100}"
ACTIONS = {
    "github": {"check", "list_pull_requests"},
    "cloudflare": {"check", "latest_deployment"},
}
CONFIG_DIR = Path(__file__).resolve().parent
CONFIG_FILES = {
    "owner": "owner-config.json",
    "example": "viktor-counterpart.example.json",
}
REQUEST_KEYS = {
    "kind",
    "request_id",
    "source_id",
    "endpoint_id",
    "provider",
    "resource_id",
    "resource",
    "action",
    "requested_at",
    "expires_at",
    "callback_url",
}


class Rejected(ValueError):
    """Fixed, non-sensitive rejection; never report untrusted data."""


class ApprovalNeeded(Rejected):
    """SDK returned a draft: no successful provider read occurred."""


def require(ok):
    if not ok:
        raise Rejected("unavailable")


def match(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def integer(value):
    return type(value) is int and 0 <= value <= SAFE


def exact(value, keys):
    return type(value) is dict and set(value) == set(keys)


def bounded_json(value, limit=LIMIT):
    raw = json.dumps(value, ensure_ascii=False, allow_nan=False).encode()
    require(len(raw) <= limit)
    return raw


def resource_valid(provider, resource):
    if provider == "github":
        return (
            exact(resource, ["repository"])
            and match(REPO, resource["repository"])
            and resource["repository"].split("/")[1] not in (".", "..")
        )
    return (
        exact(resource, ["account_id", "script_name"])
        and match(r"[a-f0-9]{32}", resource["account_id"])
        and match(r"[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?", resource["script_name"])
    )


def validate_config(c):
    require(
        exact(
            c,
            [
                "enabled",
                "owner_approved",
                "router_origin",
                "source_path",
                "trigger_source_id",
                "source_kind",
                "source_id",
                "endpoint_id",
                "providers",
            ],
        )
    )
    require(c["enabled"] is True and c["owner_approved"] is True)
    require(
        match(
            r"https://[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[1-9][0-9]{0,4})?",
            c["router_origin"],
        )
    )
    require(
        match(r"/[A-Za-z0-9_/-]+", c["source_path"])
        and all(p not in ("", ".", "..") for p in c["source_path"].split("/")[1:])
    )
    require(match(ID, c["trigger_source_id"]) and c["source_kind"] == "webhook")
    require(match(ID, c["source_id"]))
    require(c["endpoint_id"] == "primary" or match(UUID, c["endpoint_id"]))
    require(type(c["providers"]) is dict and 1 <= len(c["providers"]) <= 2)
    for provider, policy in c["providers"].items():
        require(provider in ACTIONS)
        require(exact(policy, ["identity", "actions", "resources"]))
        require(
            type(policy["actions"]) is list
            and 1 <= len(policy["actions"]) <= 2
            and all(a in ACTIONS[provider] for a in policy["actions"])
            and len(set(policy["actions"])) == len(policy["actions"])
        )
        if provider == "github":
            require(
                exact(policy["identity"], ["login"])
                and match(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}", policy["identity"]["login"])
            )
        else:
            require(
                exact(
                    policy["identity"],
                    ["connection_id", "account_id", "expected_user_id"],
                )
                and match(ID, policy["identity"]["connection_id"])
                and match(r"[a-f0-9]{32}", policy["identity"]["account_id"])
                and match(
                    r"(?:user:)?[a-f0-9]{32}",
                    policy["identity"]["expected_user_id"],
                )
            )
        resources = policy["resources"]
        require(type(resources) is dict and 1 <= len(resources) <= 20)
        for rid, resource in resources.items():
            require(match(ID, rid) and resource_valid(provider, resource))
            if provider == "cloudflare":
                require(resource["account_id"] == policy["identity"]["account_id"])


def validate_request(event, c, now):
    validate_config(c)
    require(
        getattr(event, "source_path", None) == c["source_path"]
        and getattr(event, "source_id", None) == c["trigger_source_id"]
        and getattr(event, "source_kind", None) == c["source_kind"]
        and match(r"[A-Za-z0-9_-]{1,128}", getattr(event, "id", None))
    )
    p = event.payload
    bounded_json(p)
    require(exact(p, REQUEST_KEYS) and p["kind"] == KIND)
    require(
        match(UUID, p["request_id"])
        and p["source_id"] == c["source_id"]
        and p["endpoint_id"] == c["endpoint_id"]
    )
    require(p["provider"] in c["providers"])
    policy = c["providers"][p["provider"]]
    require(p["action"] in policy["actions"] and match(ID, p["resource_id"]))
    require(
        p["resource_id"] in policy["resources"]
        and p["resource"] == policy["resources"][p["resource_id"]]
        and resource_valid(p["provider"], p["resource"])
    )
    require(
        integer(p["requested_at"])
        and integer(p["expires_at"])
        and now - 300000 <= p["requested_at"] <= now + 10000
        and now < p["expires_at"] <= p["requested_at"] + 300000
        and p["requested_at"] < p["expires_at"]
    )
    expected = (
        re.escape(c["router_origin"])
        + "/api/integrations/callback/"
        + re.escape(p["request_id"])
        + r"\?token=[a-f0-9]{64}"
    )
    require(match(expected, p["callback_url"]))
    return p, policy


def clean_title(value):
    require(isinstance(value, str))
    # Strip Unicode format/control characters too, not just C0/C1.
    return "".join(ch for ch in value if not unicodedata.category(ch).startswith("C"))[
        :200
    ]


def github_result(p, raw):
    repo = p["resource"]["repository"]
    if p["action"] == "list_pull_requests":
        require(type(raw) is list and len(raw) <= 20)
        rows = []
        for row in raw:
            require(
                type(row) is dict
                and integer(row.get("number"))
                and row["number"] > 0
                and row.get("state") == "open"
                and type(row.get("draft")) is bool
            )
            url = f"https://github.com/{repo}/pull/{row['number']}"
            require(row.get("html_url") == url)
            rows.append(
                {
                    "number": row["number"],
                    "title": clean_title(row.get("title")),
                    "state": "open",
                    "draft": row["draft"],
                    "url": url,
                }
            )
        require(len({r["number"] for r in rows}) == len(rows))
        return {"repository": repo, "pull_requests": rows}
    require(type(raw) is dict and raw.get("full_name") == repo)
    branch = raw.get("default_branch")
    require(
        match(r"[A-Za-z0-9_./-]{1,255}", branch)
        and not any(s in branch for s in ("..", "//"))
        and not branch.startswith(("/", "-"))
        and not branch.endswith(("/", "."))
        and not re.search(r"[a-fA-F0-9]{64}", branch)
    )
    require(
        integer(raw.get("open_issues_count"))
        and type(raw.get("archived")) is bool
        and type(raw.get("private")) is bool
    )
    return {
        "repository": repo,
        "default_branch": branch,
        "open_issues": raw["open_issues_count"],
        "archived": raw["archived"],
        "private": raw["private"],
    }


def cloudflare_result(p, raw):
    require(type(raw) is dict and raw.get("success") is True)
    result = raw.get("result")
    require(type(result) is dict)
    deployments = result.get("deployments")
    require(type(deployments) is list and 1 <= len(deployments) <= 20)
    # Cloudflare deployments endpoint is newest-first; never read script source/bindings.
    row = deployments[0]
    require(
        type(row) is dict
        and match(UUID, row.get("id"))
        and match(r"\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)", row.get("created_on"))
    )
    datetime.fromisoformat(row["created_on"].replace("Z", "+00:00"))
    require(type(row.get("versions")) is list and len(row["versions"]) <= 100)
    return {
        "worker": p["resource"]["script_name"],
        "deployment_id": row["id"],
        "created_on": row["created_on"],
        "versions": len(row["versions"]),
    }


def sdk_data(result):
    if getattr(result, "kind", None) == "draft":
        raise ApprovalNeeded("approval_required")
    require(getattr(result, "ok", False) is True)
    return result.data


class SDKProviders:
    """Lazy SDK imports: no credential access during disabled/dry-run invocation."""

    async def github(self, p, policy):
        from sdk.tools.github_tools import coworker_github_cli

        async def read(path, projection):
            r = await coworker_github_cli(
                args=["api", "--method", "GET", path, "--jq", projection]
            )
            require(
                r.exit_code == 0 and not r.error and len(r.stdout.encode()) <= 262144
            )
            return json.loads(r.stdout)

        user = await read("user", "{login}")
        require(type(user) is dict and user.get("login") == policy["identity"]["login"])
        path = "repos/" + p["resource"]["repository"]
        projection = "{full_name,default_branch,open_issues_count,archived,private}"
        if p["action"] == "list_pull_requests":
            path += "/pulls?state=open&per_page=20"
            projection = "[.[] | {number,title,state,draft,html_url}]"
        return github_result(p, await read(path, projection))

    async def cloudflare(self, p, policy):
        from sdk.v2 import ApprovalRequired

        try:
            return await self._cloudflare(p, policy)
        except ApprovalRequired as error:
            # Unattended scripts raise instead of producing an interactive draft.
            raise ApprovalNeeded("approval_required") from error

    async def _cloudflare(self, p, policy):
        from sdk.v2 import connect

        c = connect("cloudflare", connection_id=policy["identity"]["connection_id"])
        who = sdk_data(await c.whoami())
        account = policy["identity"]["account_id"]
        # whoami identifies a user, not an account. Never forward its email.
        require(
            type(who) is dict
            and who.get("id") == policy["identity"]["expected_user_id"]
        )
        # Discover/confirm the fixed endpoint contract, never execute returned code.
        spec = sdk_data(
            await c.search(
                code='async () => { const path = "/accounts/{account_id}/workers/scripts/{script_name}/deployments"; return {path, method: "GET", available: Boolean(spec.paths[path]?.get)}; }',
                truncate=True,
            )
        )
        require(
            exact(spec, ["path", "method", "available"])
            and spec["path"]
            == "/accounts/{account_id}/workers/scripts/{script_name}/deployments"
            and spec["method"] == "GET"
            and spec["available"] is True
        )
        path = (
            f"/accounts/{account}/workers/scripts/"
            f"{p['resource']['script_name']}/deployments"
        )
        code = (
            'async () => await cloudflare.request({method: "GET", path: '
            + json.dumps(path)
            + "})"
        )
        raw = sdk_data(await c.execute(code=code, account_id=account, truncate=True))
        return cloudflare_result(p, raw)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise Rejected("unavailable")


def send_callback(url, body):
    """Only called with an already validated capability; never follow redirects."""
    if os.environ.get("TRIGGER_TEST_FIRE") == "1":
        return
    data = bounded_json(body, CALLBACK_LIMIT)
    request = urllib.request.Request(
        url, data=data, method="POST", headers={"Content-Type": "application/json"}
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=10) as response:
        require(200 <= response.status < 300)
        require(len(response.read(LIMIT + 1)) <= LIMIT)


async def handle(event, config, providers=None, sender=send_callback, clock=None):
    clock = clock or (lambda: int(time.time() * 1000))
    try:
        p, policy = validate_request(event, config, clock())
    except Exception:  # noqa: BLE001 - redact all failures at untrusted/SDK boundaries
        return "rejected"
    body = {
        key: p[key]
        for key in (
            "request_id",
            "source_id",
            "endpoint_id",
            "provider",
            "resource_id",
            "action",
        )
    }
    try:
        providers = providers or SDKProviders()
        # Bound SDK work; no retries, polling, draft submission or arbitrary dispatch.
        result = await asyncio.wait_for(
            getattr(providers, p["provider"])(p, policy), timeout=45
        )
        # Re-project even injected adapters through the typed result schemas.
        if p["provider"] == "github":
            if p["action"] == "list_pull_requests":
                require(
                    exact(result, ["repository", "pull_requests"])
                    and result["repository"] == p["resource"]["repository"]
                )
                result = github_result(
                    p, [{**r, "html_url": r["url"]} for r in result["pull_requests"]]
                )
            else:
                require(
                    exact(
                        result,
                        [
                            "repository",
                            "default_branch",
                            "open_issues",
                            "archived",
                            "private",
                        ],
                    )
                )
                result = github_result(
                    p,
                    {
                        **result,
                        "full_name": result["repository"],
                        "open_issues_count": result["open_issues"],
                    },
                )
        else:
            require(
                exact(result, ["worker", "deployment_id", "created_on", "versions"])
                and result["worker"] == p["resource"]["script_name"]
                and integer(result["versions"])
                and result["versions"] <= 100
            )
            cloudflare_result(
                p,
                {
                    "success": True,
                    "result": {
                        "deployments": [
                            {
                                "id": result["deployment_id"],
                                "created_on": result["created_on"],
                                "versions": [None] * result["versions"],
                            }
                        ]
                    },
                },
            )
        bounded_json(result, CALLBACK_LIMIT)
        require(not re.search(r"[a-f0-9]{64}", json.dumps(result), re.IGNORECASE))
        body.update(status="connected", result=result, error=None)
    except ApprovalNeeded:
        body.update(status="error", result=None, error="approval_required")
    except Exception:  # noqa: BLE001 - redact all failures at untrusted/SDK boundaries
        body.update(status="error", result=None, error="provider_unavailable")
    now = clock()
    if now >= p["expires_at"] or now < p["requested_at"] - 10000:
        return "expired"
    body["observed_at"] = now
    if os.environ.get("TRIGGER_TEST_FIRE") == "1":
        return "test_fire"
    try:
        sender(p["callback_url"], body)
        return "delivered"
    except Exception:  # noqa: BLE001 - redact all failures at untrusted/SDK boundaries
        return "callback_unavailable"


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", choices=tuple(CONFIG_FILES), default="owner")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    try:
        # A selector is not a file path: only fixed files beside the installed
        # script can be read. Reject links; do not let a model choose local files.
        path = CONFIG_DIR / CONFIG_FILES[args.config]
        require(not path.is_symlink())
        with path.open("rb") as stream:
            raw = stream.read(65537)
        require(len(raw) <= 65536)
        config = json.loads(raw)
        if (
            config.get("enabled") is not True
            or config.get("owner_approved") is not True
        ):
            return 0
        validate_config(config)
        if args.dry_run:
            return 0
        from sdk.utils.trigger import get_event

        outcome = asyncio.run(handle(get_event(), config))
        return 0 if outcome in ("delivered", "test_fire") else 1
    except Exception:  # noqa: BLE001 - redact all failures at untrusted/SDK boundaries
        # Never print raw SDK errors, payloads, identities, callback capabilities.
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
