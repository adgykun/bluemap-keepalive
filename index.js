/**
 * InstaBox keepalive Worker — machine2 only (2026-12-01).
 *
 * machine1 (bluemap-web) was REMOVED from this worker: it was paused by
 * InstaBox for abuse_proxy (mihomo on :7890, free plan Terms 2(e)).
 * Keeping it alive here would wake it the moment its cooldown ends and let the
 * banned proxy resurface, risking permanent account closure.
 *
 * 2026-12-04 修复：原版只会"续租"，机器一旦 suspended 就永远醒不过来
 * （续租对挂起的机器毫无作用）。现在补齐状态机：
 *   suspended / paused → resume
 *   stopped            → start
 *   然后一律续租，running 且接近 maxRunMinutes 时做 suspend→start 重置计时。
 */

// API key 与机器 ID 由 env 注入（wrangler secret / 环境变量），仓库里不含真实值。
//   IB_KEY_<NAME>   该机器的 API key
//   IB_MID_<NAME>   该机器的 machine id
// 例：MACHINES 里 name:'machine2' 读取 IB_KEY_MACHINE2 / IB_MID_MACHINE2
const MACHINE_NAMES = ['machine2'];

function loadMachines(env) {
  const out = [];
  for (const raw of MACHINE_NAMES) {
    const suffix = raw.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const key = env['IB_KEY_' + suffix];
    const mid = env['IB_MID_' + suffix];
    if (!key || !mid) {
      console.warn('[keepalive] 缺少 env IB_KEY_%s / IB_MID_%s，跳过 %s', suffix, suffix, raw);
      continue;
    }
    out.push({ name: raw, key, mid });
  }
  return out;
}

const IB_API = 'https://api.instabox.sh';
// 机器实测 maxRunMinutes=120（不是 480）。留 15 分钟余量提前循环，
// 到点会被强制停，停后再 start 一样能恢复，但会丢一次运行窗口。
const CYCLE_AT_MINUTES = 105;

async function ibFetch(m, method, path, body) {
  const h = {
    'X-API-Key': m.key,
    'Content-Type': 'application/json',
    'Idempotency-Key': crypto.randomUUID(),
  };
  const r = await fetch(IB_API + path, {
    method,
    headers: h,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  try {
    return { status: r.status, json: JSON.parse(text) };
  } catch {
    return { status: r.status, text: text.slice(0, 200) };
  }
}

// 机器操作是异步的（返回 operation），必须等它真落地，否则下一句读状态读到的是旧的
async function waitOp(m, opId, maxMs) {
  if (!opId) return 'no_op_id';
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const rr = await ibFetch(m, 'GET', '/v1/operations/' + opId);
    const st = rr.json && rr.json.state;
    if (st === 'succeeded' || st === 'failed' || st === 'cancelled') return st;
    await new Promise((res) => setTimeout(res, 2000));
  }
  return 'timeout';
}

async function keepAlive(m) {
  const st = await ibFetch(m, 'GET', '/v1/machines/' + m.mid);
  if (st.status !== 200 || !st.json) {
    return { name: m.name, error: 'state_read_failed', status: st.status };
  }
  const s = st.json;
  const before = s.state;

  // A) 唤醒：这一步是原版缺的。挂起的机器不 resume，续租再多也没用。
  let woke = null;
  if (s.state === 'suspended' || s.state === 'paused') {
    const r = await ibFetch(m, 'POST', '/v1/machines/' + m.mid + '/resume', {});
    woke = await waitOp(m, r.json && r.json.id, 90000);
  } else if (s.state === 'stopped') {
    const r = await ibFetch(m, 'POST', '/v1/machines/' + m.mid + '/start', {});
    woke = await waitOp(m, r.json && r.json.id, 90000);
  }

  // B) 续租：让空闲自动挂起（autoSuspendAfterSeconds=1800）永不触发
  const lease = await ibFetch(m, 'PUT', '/v1/machines/' + m.mid + '/activity-leases/keepalive', {
    ttlSeconds: 900,
  });

  // C) 重置运行窗口：maxRunMinutes=480 是硬限制，到点会被强制停
  let cycled = false;
  const after = woke ? await ibFetch(m, 'GET', '/v1/machines/' + m.mid) : st;
  const cur = (after.json || {});
  if (cur.state === 'running' && cur.runStartedAt) {
    const mins = (Date.now() - new Date(cur.runStartedAt).getTime()) / 60000;
    if (mins >= CYCLE_AT_MINUTES) {
      const sp = await ibFetch(m, 'POST', '/v1/machines/' + m.mid + '/suspend', {});
      await waitOp(m, sp.json && sp.json.id, 60000);
      await new Promise((r) => setTimeout(r, 2000));
      const su = await ibFetch(m, 'POST', '/v1/machines/' + m.mid + '/start', {});
      await waitOp(m, su.json && su.json.id, 90000);
      cycled = true;
    }
  }

  return {
    name: m.name,
    mid: m.mid,
    stateBefore: before,
    stateAfter: cur.state || before,
    ready: cur.runtime ? cur.runtime.ready : null,
    cooldownUntil: cur.cooldownUntil || null,
    woke,
    leaseStatus: lease.status,
    cycled,
  };
}

export default {
  async scheduled(event, env, ctx) {
    const results = [];
    const machines = loadMachines(env);
    if (!machines.length) {
      console.error('[keepalive] 未配置任何机器，请设置 IB_KEY_* / IB_MID_* 环境变量');
      return;
    }
    for (const m of machines) {
      try {
        results.push(await keepAlive(m));
      } catch (e) {
        results.push({ name: m.name, error: String(e).slice(0, 160) });
      }
    }
    console.log(JSON.stringify({ ts: new Date().toISOString(), results }));
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/status') {
      const out = [];
      for (const m of loadMachines(env)) {
        const st = await ibFetch(m, 'GET', '/v1/machines/' + m.mid);
        out.push({ name: m.name, mid: m.mid, ...(st.json || { status: st.status }) });
      }
      return new Response(JSON.stringify(out, null, 2), {
        headers: { 'Content-Type': 'application/json;charset=utf-8' },
      });
    }

    if (url.pathname === '/keepalive') {
      const out = [];
      for (const m of loadMachines(env)) {
        try {
          out.push(await keepAlive(m));
        } catch (e) {
          out.push({ name: m.name, error: String(e).slice(0, 160) });
        }
      }
      return new Response(JSON.stringify(out, null, 2), {
        headers: { 'Content-Type': 'application/json;charset=utf-8' },
      });
    }

    return new Response(
      'BlueMap keepalive (machine2 only; machine1 removed for Terms 2(e))\n/status\n/keepalive',
      { headers: { 'Content-Type': 'text/plain;charset=utf-8' } }
    );
  },
};
