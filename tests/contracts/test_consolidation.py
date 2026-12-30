"""Every assistant counts daytime writes after the final committed page."""

import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

from compat.client_config import ASSISTANTS
from hermes.application.consolidation import maybe_consolidate
from hermes.infra.consolidation import FileConsolidationStore
from hermes.ports.client import ClientConfig

ROOT = Path(__file__).resolve().parents[2]
RUN = """
import {readFileSync} from 'node:fs';
const [hosts, tmp, steps, leaves] = JSON.parse(readFileSync(0, 'utf8'));
const out = {};
for (const host of hosts) {
  const {maybeConsolidate} = await import('./'+host+'/hooks/scripts/lib/consolidate.js');
  const config = {url:'http://localhost:9123', key:'test', subject:'alice',
                  dataDir: tmp + '/' + host, consolidateCheckIntervalMs:0};
  out[host] = [];
  for (const [size, task, now] of steps) {
    const client = {
      async listMemories({type,limit}) {
        return {items:type==='state' ? leaves.slice(Math.max(0,size-limit),size).reverse() : []};
      },
      async getTask(id) { if (id !== task.id) throw Error('wrong task'); return task; },
      async consolidate() { return {task_ids:['first']}; },
    };
    const r=await maybeConsolidate(client,config,{subjectId:'alice',now});
    out[host].push([r.reason,r.count ?? null]);
  }
}
console.log(JSON.stringify(out));
"""


def test_automatic_consolidation_counts_the_tail_once(tmp_path):
    # Make the first trailing leaf share a millisecond with the last covered one.
    now = 1_765_440_900_000
    leaves = [
        dict(
            id=f"{now - 1000 + (i // 2):012x}{i:020x}",
            type="state",
            status="valid",
            source={"subject": "alice", "session": "work"},
        )
        for i in range(457)
    ]
    done = dict(
        id="last", state="done", result={"consolidated_through": leaves[256]["id"]}
    )
    steps = [
        (200, {}, now),
        (257, dict(id="first", state="done", next_task="last"), now + 1),
        (400, done, now + 2),
        (456, {}, now + 3),
        (457, {}, now + 4),
    ]
    expected = [
        ["count", 200], ["in_flight", None], ["below_threshold", 143],
        ["below_threshold", 199], ["count", 200],
    ]
    hosts = [h for h in ASSISTANTS if h != "hermes"]
    js = subprocess.run(
        ["node", "--input-type=module", "-e", RUN],
        input=json.dumps([hosts, str(tmp_path), steps, leaves]),
        text=True, check=True, capture_output=True, cwd=ROOT,
    )
    results = json.loads(js.stdout)
    cfg = ClientConfig(
        url="http://localhost:9123", key="test", subject="alice", profile="test",
        client_config=tmp_path / "hermes" / "client.json",
        plugin_config=tmp_path / "hermes" / "plugin.json",
        consolidate_check_interval_ms=0,
    )
    store = FileConsolidationStore(cfg)
    results["hermes"] = []
    for size, task, at in steps:
        client = SimpleNamespace(
            list_memories=lambda p, **kw: {
                "items": leaves[:size][::-1][:p["limit"]] if p["type"] == "state" else []
            },
            get_task=lambda id, **kw: task if id == task["id"] else {},
            consolidate=lambda **kw: {"task_ids": ["first"]},
        )
        response = maybe_consolidate(client, cfg, store=store, now_ms=at)
        results["hermes"].append([response["reason"], response.get("count")])
    assert set(results) == set(ASSISTANTS)
    for host, sequence in results.items():
        assert sequence == expected, host


PAGES = """
import {readFileSync} from 'node:fs';
const [hosts, cases] = JSON.parse(readFileSync(0, 'utf8'));
const result = {};
for (const host of hosts) {
  const {countNewLeaves} = await import('./'+host+'/hooks/scripts/lib/consolidate.js');
  result[host] = [];
  for (const {pages, cap, watermark} of cases) {
    const client = {async listMemories({type,cursor}) {
      return type === 'state' ? pages[cursor ?? 'first'] : {items: []};
    }};
    try {
      const {count} = await countNewLeaves(client, {subjectId:'alice', watermark, cap});
      result[host].push(count);
    } catch (e) {
      result[host].push('error');
    }
  }
}
console.log(JSON.stringify(result));
"""


def test_leaf_scan_follows_cursors_until_threshold_or_covered_boundary():
    from hermes.application.consolidation import count_new_leaves

    def leaf(i, session="work"):
        return dict(
            id=f"{1_765_440_900_000 + i:012x}{i:020x}", type="state",
            source={"subject": "alice", "session": session}, status="valid",
        )

    def pages(items):
        return {
            str(i) if i else "first": {
                "items": items[i:i + 200],
                "next_cursor": str(i + 200) if i + 200 < len(items) else None,
            }
            for i in range(0, len(items), 200)
        }

    leaves = [leaf(i) for i in range(601, 0, -1)]
    summaries = [leaf(i, None) for i in range(1002, 601, -1)]
    sparse = {
        "first": {"items": [leaf(3)], "next_cursor": "short"},
        "short": {"items": [], "next_cursor": "last"},
        "last": {"items": [leaf(2), leaf(1)]},
    }
    looping = {
        "first": {"items": [], "next_cursor": "a"},
        "a": {"items": [], "next_cursor": "b"},
        "b": {"items": [], "next_cursor": "a"},
    }
    cases = [
        dict(pages=pages(leaves), cap=601, watermark={}),
        dict(pages=pages(summaries + leaves[:200]), cap=200, watermark={}),
        dict(pages=sparse, cap=10, watermark={"lastWatermarkId": leaf(1)["id"]}),
        dict(pages=looping, cap=200, watermark={}),
    ]
    expected = [601, 200, 2, "error"]
    js = subprocess.run(
        ["node", "--input-type=module", "-e", PAGES],
        input=json.dumps([[h for h in ASSISTANTS if h != "hermes"], cases]),
        text=True, check=True, capture_output=True, cwd=ROOT, timeout=20,
    )
    results = json.loads(js.stdout)
    results["hermes"] = []
    for case in cases:
        def fetch(params, *, timeout, pages=case["pages"]):
            return pages[params.get("cursor", "first")] if params["type"] == "state" else {"items": []}

        try:
            count, _, _ = count_new_leaves(
                SimpleNamespace(list_memories=fetch), subject_id="alice",
                watermark=case["watermark"], cap=case["cap"],
            )
        except ValueError:
            count = "error"
        results["hermes"].append(count)
    assert set(results) == set(ASSISTANTS)
    for host, counts in results.items():
        assert counts == expected, host


def test_conditional_consolidation_uses_server_count_without_listing(tmp_path):
    hosts = [h for h in ASSISTANTS if h != "hermes"]
    now = 1_765_440_900_000
    late = now + 5 * 60 * 60 * 1000
    expected = [["below_threshold", 199, "count", 200], ["idle", 30, "idle", 30]]
    js = """
import {readFileSync} from 'node:fs';
const [hosts, tmp, times] = JSON.parse(readFileSync(0, 'utf8'));
const out = {};
for (const host of hosts) {
  const {maybeConsolidate} = await import('./'+host+'/hooks/scripts/lib/consolidate.js');
  const config = {url:'http://localhost:9123', key:'test', subject:'alice',
                  dataDir: tmp + '/' + host, consolidateCheckIntervalMs:0};
  out[host] = [];
  for (const [now, count] of times) {
    let observed;
    const client = { async consolidate(body) {
      if (Object.keys(body).join() !== 'auto_trigger') throw Error('unexpected since');
      observed=body.auto_trigger;
      return {task_ids:count>=observed.min_count ? ['first'] : [],pending_leaf_count:count};
    }};
    const engineStatus={ok:true,consolidationTrigger:true,strategies:['agent_memory.consolidate']};
    const r=await maybeConsolidate(client,config,{subjectId:'alice',now,engineStatus});
    out[host].push([r.reason,r.count,observed.reason,observed.min_count]);
  }
}
console.log(JSON.stringify(out));
"""
    times = [(now, 199), (late, 30)]
    results = json.loads(subprocess.run(
        ["node", "--input-type=module", "-e", js],
        input=json.dumps([hosts, str(tmp_path), times]),
        text=True, check=True, capture_output=True, cwd=ROOT,
    ).stdout)
    cfg = ClientConfig(
        url="http://localhost:9123", key="test", subject="alice", profile="test",
        client_config=tmp_path / "hermes" / "client.json",
        plugin_config=tmp_path / "hermes" / "plugin.json",
        consolidate_check_interval_ms=0,
    )
    results["hermes"] = []
    store = FileConsolidationStore(cfg)
    for at, count in times:
        requests = []

        def submit(*, auto_trigger, timeout):
            requests.append(auto_trigger)
            return {"task_ids": ["first"] if count >= auto_trigger["min_count"] else [],
                    "pending_leaf_count": count}

        response = maybe_consolidate(
            SimpleNamespace(consolidate=submit), cfg, store=store, now_ms=at,
            engine_status={"ok": True, "raw": {"consolidation_trigger": True}},
        )
        check, = requests
        results["hermes"].append([response["reason"], response["count"],
                                  check["reason"], check["min_count"]])
    for host, sequence in results.items():
        assert sequence == expected, host
