#!/usr/bin/env node
/**
 * run.mjs — 在 GitHub Actions 里执行 InstaBox 保活逻辑
 *
 * 用法：
 *   node run.mjs
 *
 * 这个脚本是 bluemap-keepalive 专用的执行入口。
 * Worker 本体（index.js）是标准 Cloudflare Worker 模块，
 * 同时也能在 Node 里跑 —— 因为它只依赖 fetch 和 console。
 *
 * 为什么需要这个脚本而不是直接 node index.js：
 *   Worker 导出的是 { scheduled(event, env, ctx) }，
 *   需要一个调度器去调用它并组装 env 对象。
 */

import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

// ===============================================================
// 机器名单
//
// index.js 里的 loadMachines() 按这个名字推导环境变量：
//   name: 'machine2' → 读 IB_KEY_MACHINE2 / IB_MID_MACHINE2
//
// 加一台机器：往数组里加名字，再补两对 secret 即可。
// ===============================================================
const MACHINE_NAMES = ['machine2'];

/**
 * 组装 env 并执行保活
 * 缺任何必需变量都直接退出，绝不让 Actions 显示成功却什么都没做。
 */
async function main() {
  const env = {};
  const missing = [];

  for (const raw of MACHINE_NAMES) {
    const suffix = raw.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const keyVar = 'IB_KEY_' + suffix;
    const midVar = 'IB_MID_' + suffix;

    const key = process.env[keyVar];
    const mid = process.env[midVar];

    if (!key) missing.push(keyVar);
    if (!mid) missing.push(midVar);

    if (key && mid) {
      env[keyVar] = key;
      env[midVar] = mid;
    }
  }

  if (missing.length) {
    const msg = '缺少必需的环境变量：' + missing.join(', ');
    console.error('[配置错误] ' + msg);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
          `## bluemap-keepalive\n\n- 结果: ❌ 配置错误\n- 原因: ${msg}\n\n`);
      } catch { /* 非 Actions 环境 */ }
    }
    process.exit(1);
  }

  const entry = path.resolve('index.js');
  if (!fs.existsSync(entry)) {
    console.error('找不到 index.js');
    process.exit(1);
  }

  const pending = [];
  const ctx = {
    waitUntil(p) {
      if (p && typeof p.then === 'function') pending.push(p);
    },
    passThroughOnException() { /* noop */ },
  };

  const event = {
    scheduledTime: Date.now(),
    cron: process.env.GITHUB_EVENT_CRON || 'actions',
  };

  const t0 = Date.now();
  let failed = false;
  let errMsg = '';

  try {
    const mod = await import(pathToFileURL(entry).href);
    const handler = mod.default && mod.default.scheduled;
    if (typeof handler !== 'function') {
      throw new Error('index.js 没有导出 scheduled 处理函数');
    }
    await handler(event, env, ctx);
    if (pending.length) await Promise.allSettled(pending);
  } catch (e) {
    failed = true;
    errMsg = e && e.stack ? e.stack : String(e);
    console.error('执行失败: ' + errMsg);
  }

  const ms = Date.now() - t0;

  const summary = [
    '## bluemap-keepalive',
    '',
    `- 结果: ${failed ? '❌ 失败' : '✅ 成功'}`,
    `- 耗时: ${ms} ms`,
    `- 触发: ${event.cron}`,
    `- 时间: ${new Date().toISOString()}`,
  ];
  if (failed) summary.push('', '```', errMsg.slice(0, 1200), '```');

  const text = summary.join('\n');
  console.log('\n' + text);

  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n\n');
    } catch { /* 忽略 */ }
  }

  process.exit(failed ? 1 : 0);
}

// 只有直接执行时才跑；被 import 时只导出函数，方便测试
const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main();
}

export { main, MACHINE_NAMES };
