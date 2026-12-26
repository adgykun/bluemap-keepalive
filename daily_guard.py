#!/usr/bin/env python3
"""Day-level missed-run guard for GitHub Actions scheduled jobs.

Instead of relying on a short-period external heartbeat (which GitHub Actions
free-tier cron cannot reliably satisfy), this checks the repository's own
Actions run history on every run. When no successful scheduled/dispatch run of
the target workflow has occurred within GUARD_MAX_GAP_HOURS, it pushes one
Feishu alert per Beijing calendar day. State is kept in .guard-state.json.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.request
from datetime import datetime, timedelta, timezone

BJ = timezone(timedelta(hours=8))
STATE_FILE = ".guard-state.json"
RUNS_API = "https://api.github.com/repos/{repo}/actions/runs?per_page=100"


def fetch_runs(repo: str, token: str) -> list[dict]:
    req = urllib.request.Request(
        RUNS_API.format(repo=repo),
        headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/vnd.github+json",
            "User-Agent": "daily-guard",
        },
    )
    with urllib.request.urlopen(req, timeout=25) as resp:
        data = json.load(resp)
    return data.get("workflow_runs") or []


def parse_bj(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(BJ)


def load_state() -> dict:
    try:
        with open(STATE_FILE, encoding="utf-8") as fh:
            data = json.load(fh)
            return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(state: dict) -> None:
    with open(STATE_FILE, "w", encoding="utf-8") as fh:
        json.dump(state, fh, ensure_ascii=False, indent=2)
        fh.write("\n")


def send_feishu(webhook: str, title: str, text: str) -> bool:
    if not webhook:
        return False
    payload = {"msg_type": "text", "content": {"text": title + "\n" + text}}
    req = urllib.request.Request(
        webhook,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            body = json.load(resp)
    except Exception as exc:  # noqa: BLE001
        print("daily_guard: feishu send failed: %s" % exc, file=sys.stderr, flush=True)
        return False
    return str(body.get("code", 0)) in ("0", "200", "1000")


def evaluate(
    runs: list[dict],
    *,
    workflow: str,
    max_gap_hours: float,
    now: datetime,
    state: dict,
) -> tuple[bool, str, dict, float, str]:
    """Return (alert, reason, next_state, gap_hours, last_success_bj)."""
    next_state = dict(state)
    today = now.astimezone(BJ).strftime("%Y-%m-%d")
    success = [
        r for r in runs
        if r.get("event") in ("schedule", "workflow_dispatch")
        and r.get("conclusion") == "success"
        and (not workflow or r.get("name") == workflow)
    ]
    if not success:
        return False, "no successful run in history", next_state, 0.0, ""

    last = max(parse_bj(r.get("run_started_at") or r["created_at"]) for r in success)
    gap = (now.astimezone(BJ) - last).total_seconds() / 3600.0
    last_str = last.strftime("%Y-%m-%d %H:%M")
    if gap <= max_gap_hours:
        if next_state.get("last_ok") != last_str:
            next_state["last_ok"] = last_str
        return False, "healthy", next_state, round(gap, 2), last_str

    if state.get("alert_date") == today:
        return False, "already alerted today", next_state, round(gap, 2), last_str

    next_state["alert_date"] = today
    next_state["alert_gap_hours"] = round(gap, 2)
    return True, "missed runs", next_state, round(gap, 2), last_str


def main() -> int:
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    webhook = os.environ.get("FEISHU_WEBHOOK", "").strip()
    workflow = os.environ.get("GUARD_WORKFLOW", "").strip()
    try:
        max_gap = float(os.environ.get("GUARD_MAX_GAP_HOURS", "18"))
    except ValueError:
        max_gap = 18.0
    if not token or not repo:
        print("::warning::daily_guard missing GITHUB_TOKEN or GITHUB_REPOSITORY")
        return 0
    try:
        runs = fetch_runs(repo, token)
    except Exception as exc:  # noqa: BLE001
        # API jitter must never produce a false alarm.
        print("::warning::daily_guard API error: %s" % exc, flush=True)
        return 0

    now = datetime.now(timezone.utc)
    alert, reason, state, gap, last_str = evaluate(
        runs,
        workflow=workflow,
        max_gap_hours=max_gap,
        now=now,
        state=load_state(),
    )
    if alert:
        title = "⚠️ %s 定时任务可能漏跑" % repo
        text = (
            "仓库 %s 自北京时间 %s 起已 %.1f 小时没有成功运行"
            "（容忍阈值 %g 小时），请检查 Actions 是否被延迟/丢弃或任务持续失败。"
            % (repo, last_str, gap, max_gap)
        )
        if not send_feishu(webhook, title, text):
            print("::warning::daily_guard feishu alert send failed", flush=True)
            return 0
        print("daily_guard: feishu alert sent (%s)" % reason, flush=True)
    save_state(state)
    print(
        json.dumps(
            {
                "alert": alert,
                "reason": reason,
                "gap_hours": gap,
                "last_success_bj": last_str,
                "state": state,
            },
            ensure_ascii=False,
        ),
        flush=True,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
