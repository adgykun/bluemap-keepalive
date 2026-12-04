# bluemap-keepalive

InstaBox 免费机器的保活器。每 9 分钟给机器续一次租约，防止因为空闲被自动挂起。

## 这东西解决什么问题

InstaBox 的免费实例有个设定：**空闲 30 分钟自动挂起**（`autoSuspendAfterSeconds: 1800`）。

机器一旦挂起，上面的服务全停，下次要用得重新等它冷启动。如果你需要机器一直在线，就得定期「摸」它一下，告诉平台「我还在用」。

这个 Worker 干的就是这件事。

## 不只是续租 —— 它带状态机

最初的版本只会调 `PUT /activity-leases/keepalive` 续租。

**但续租对已经挂起的机器毫无作用。** 机器一旦 `suspended`，你续一百次租约它也醒不过来。当时有个坑：机器挂了 21 小时，保活任务每分钟都在跑、每次都「成功」，但机器一动不动。

2026-12-04 补上了状态机：

```
读取机器状态
  ├─ suspended / paused  →  POST /resume
  ├─ stopped             →  POST /start
  └─ running             →  继续

然后统一续租（PUT activity-leases）

最后检查运行时长：
  running 且已运行 ≥ 105 分钟
    → POST /suspend → POST /start
    （重置运行计时，避免撞上 maxRunMinutes 被强制停）
```

### 为什么是 105 分钟

机器实测 `maxRunMinutes = 120`。留 15 分钟余量提前做 suspend→start 循环，比被平台强制停掉更可控 —— 强制停会丢一次运行窗口。

> 早前误以为 `maxRunMinutes` 是 480，把阈值设成了 460，结果机器每次都被强制停。看 API 原始响应才发现是 120。

## 它跑在哪

**GitHub Actions**，由 **cron-job.org 每 9 分钟**外部触发 `workflow_dispatch`。

### ⚠️ 为什么必须外部触发

GitHub 自带的 `schedule` 在免费版**延迟 5-8 小时是常态**，整日丢失也发生过（这个账号上另一个项目就踩过）。

用它保活等于没保：

```
cron 说每 9 分钟
实际可能几小时后才跑
机器 30 分钟就挂起了
```

所以真正的触发源是 cron-job.org，`on.schedule` 只是兜底。

## 它操作哪台机器

配置在 `index.js` 的 `MACHINE_NAMES`：

```js
const MACHINE_NAMES = ['machine2'];
```

凭据从环境变量按名字推导：

```
name: 'machine2'  →  读 IB_KEY_MACHINE2 / IB_MID_MACHINE2
```

**加一台机器**：往数组里加名字，再补两对 secret 即可，代码不用动。

> 曾经还有 `machine1`（bluemap-web）。后来那台机器装了 mihomo 代理，被 InstaBox 判定为 `abuse_proxy`（免费套餐条款 2(e)）而暂停。继续保活等于一解封就唤醒被封的代理，有账号被封的风险，所以从列表里移除了。

## 部署

推到 GitHub 就生效，没有编译步骤。

手动跑一次：

```bash
gh workflow run keepalive.yml
```

或直接用 API：

```bash
curl -X POST \
  -H "Authorization: Bearer $GH_PAT" \
  -H "Accept: application/vnd.github+json" \
  -H "Content-Type: application/json" \
  -d '{"ref":"main"}' \
  https://api.github.com/repos/adgykun/bluemap-keepalive/actions/workflows/keepalive.yml/dispatches
```

### 配置 cron-job.org 外部触发

用它的 REST API 建（比点界面可靠）：

```bash
curl -X PUT https://api.cron-job.org/jobs \
  -H "Authorization: Bearer $CRON_JOB_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "job": {
      "title": "bluemap-keepalive 机器保活",
      "url": "https://api.github.com/repos/adgykun/bluemap-keepalive/actions/workflows/keepalive.yml/dispatches",
      "enabled": true,
      "requestMethod": 1,
      "requestTimeout": 30,
      "schedule": {
        "timezone": "Asia/Shanghai",
        "hours": [-1],
        "mdays": [-1],
        "minutes": [0,9,18,27,36,45,54],
        "months": [-1],
        "wdays": [-1],
        "expiresAt": 0
      },
      "extendedData": {
        "headers": {
          "Authorization": "Bearer GITHUB_PAT",
          "Accept": "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json"
        },
        "body": "{\"ref\":\"main\"}"
      },
      "notification": { "onFailure": true, "onSuccess": false, "onDisable": true }
    }
  }'
```

两个要点：

- `schedule` 里 `-1` 是通配符（表示「所有」）
- cron-job.org **不支持 `*/9` 这种步进语法**，分钟必须枚举成 `[0,9,18,27,36,45,54]`

## 需要的凭据

| Secret | 说明 |
|---|---|
| `IB_KEY_MACHINE2` | InstaBox API key（`ibk_` 开头） |
| `IB_MID_MACHINE2` | 机器 ID（`m_` 开头） |
| `HEALTHCHECKS_URL` | 可选，Healthchecks.io 心跳地址 |

## 失败通知

保活失败时自动推飞书。

**每 9 分钟跑一次，失败会很吵。** 但沉默更危险 —— 机器挂起了你也不知道，
等要用的时候才发现已经停机几小时。

如果觉得通知太频繁，有两个选择：

- 把 workflow 里的失败通知步骤删掉，改用心跳（Healthchecks.io）的告警
- 或者接受噪音 —— 保活失败通常意味着 API key 失效或机器被封，值得立刻知道

实现是根目录的 `notify.sh`，在 workflow 的 `if: failure()` 步骤里调用。

**两个坑**：

- **飞书失败时也返回 HTTP 200**，真正要看响应体里的 `code` 字段。
  `{"code":0}` 是成功，`{"code":9499}` 是失败。只判断 HTTP 状态码会把失败当成功。
- **JSON 转义不能依赖 python3**。最初用 `python3 -c 'json.dumps(...)'`，
  本地 Git bash 没有它，转义直接失败，飞书回 9499 Bad Request。
  现在改成纯 bash 字符串替换，零依赖。

通知失败不影响主任务 —— `notify.sh` 退出码永远是 0。

## 出问题怎么查

**Actions 显示成功但机器还是挂的**：看日志里的 `stateBefore` / `stateAfter`。

```
{"name":"machine2","stateBefore":"suspended","stateAfter":"running","woke":true}
```

如果 `stateAfter` 不是 `running`，说明 resume/start 没生效，可能是：

- API key 失效
- 机器被平台限制（比如 abuse 封禁）
- 免费额度用完了

**Actions 报「缺少必需的环境变量」**：去仓库 Settings → Secrets 补上，退出码 1 是故意设计的 —— 宁可报错也不让 Actions 亮绿灯却什么都没做。

**cron-job.org 上显示失败**：看它的 HISTORY。如果是 401，说明 GitHub PAT 过期了；如果是 404，说明 workflow 文件名改了或仓库重命名了。

## 许可

MIT
