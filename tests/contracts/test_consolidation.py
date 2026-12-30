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
