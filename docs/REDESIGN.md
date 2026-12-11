# pi-quota 架构重设计（草案）

分支：`redesign`　基线：upstream `08f0cf5`（0.13.3），测试 115/115 通过。

## 1. 现状

```
index.ts            读 settings → createQuotaExtension({adapters, aliases, footerWindows})
extension.ts        胶水层：footer 定时器(10s)、session/model/turn 事件、/usage 命令、auth 解析
query/              纯查询层（不依赖 Pi）
  adapters          codex / kimi / opencode-go / deepseek / new-api / sub2api / yescode / exec / alias
  registry.ts       适配器注册 + validateSnapshot（统一校验输出）
  controller.ts     单 provider 状态机：节流 intervalMs(默认 60s)、错误退避、超时、取消
  settings.ts       quotaUsage 配置解析（白名单式 if 链）
bar/                footer 与 /usage 卡片渲染
```

适配器、校验、渲染这三块设计得好，**保留不动**。问题集中在"什么时候查、查几次"。

## 2. 问题（按痛感排序）

| # | 问题 | 后果 |
|---|------|------|
| P1 | 轮询间隔写死 60s，settings 改不了 | 只能像现在这样写包装扩展绕过 |
| P2 | 每个 pi 窗口各自轮询，无跨进程共享 | 开 N 个窗口 = N 倍请求；Codex `wham/usage`、Anthropic `oauth/usage` 容易 429 |
| P3 | 不区分是否在用：pi 挂着不动也一直查 | 开一夜 ≈ 每窗口 1440 次/天 |
| P4 | 不能按 provider 设置策略；内置 ID（`openai-codex` 等）禁止出现在 `providers` 里 | 没法单独给 Codex 设更长间隔 |
| P5 | `extension.ts` 255 行混了 footer、命令、spinner、auth | 改调度逻辑时容易碰到 UI 代码 |

## 3. 目标架构

```
settings.json ─► config.ts ─► RefreshPolicy { intervalMs, idleAfterMs }（全局默认 + 按 provider 覆盖）
                                   │
            ┌──────────────────────┴───────────────────┐
            ▼                                          ▼
   QuotaController（不变的状态机               SnapshotStore（新，可注入接口）
   + 读 policy + 查询前先问 store）  ◄──────►     memoryStore：测试 / 非 Pi 使用
            │                                    fileStore：~/.pi/agent/cache/pi-quota/*.json，多窗口共享
            ▼
   adapters（不变） ──► validateSnapshot（不变）

extension.ts：只负责接线 + 记录"最后活动时间"给空闲判断
```

### 3.1 配置（解决 P1、P4）

```jsonc
"quotaUsage": {
  "refresh": {
    "intervalSeconds": 300,        // 全局默认；下限 30
    "idleAfterMinutes": 15,        // 超过这么久没活动就停止后台查询；0 = 不暂停
    "providers": { "openai-codex": { "intervalSeconds": 600 } }  // 按 provider 覆盖，内置 ID 也允许
  },
  "providers": { ... },            // 不变
  "footerWindows": 2               // 不变
}
```

刷新策略和适配器绑定分开放，这样内置 ID 不用解除"保留"限制。未配置时行为与上游完全一致（60s、不暂停），便于提 PR 回上游。

### 3.2 跨窗口共享缓存（解决 P2）

`SnapshotStore` 接口：`read(key) / write(key, entry)`，`entry = { snapshot?, nextAttempt, failures }`。

- **key** = `provider + sha256(apiKey | authorization | baseUrl)` 截前 16 位。只存哈希，不落盘任何密钥；换账号就自动换 key。
- **查询前**：读 store，`now < nextAttempt` 就直接发布缓存的 snapshot，不发请求。
- **占位（lease）**：真正发请求前先写入 `nextAttempt = now + timeout`，其他窗口看到后就等着，不会同时发请求。
- **写入**：tmp 文件 + `rename`，保证原子性；读到损坏的文件就当作没有缓存。
- 错误退避（failures、retryAfter）也写进 store，所以一个窗口遇到 429 后，其他窗口也会一起退避。
- `/usage` 照旧强制刷新，但结果会写回 store，其他窗口可以直接用。

### 3.3 空闲暂停（解决 P3）

`extension.ts` 在 `session_start / model_select / turn_end / input` 时记录 `lastActivity`。footer 定时器照常每 10s 重绘倒计时（纯本地，不发请求），但 `now - lastActivity > idleAfter` 时不调用 refresh。重新有活动时，`turn_end` 会触发一次 refresh，此时仍受 store 节流。

### 3.4 拆分 extension.ts（P5，可选）

拆成 `footer.ts`（定时器 + 重绘 + 空闲判断）、`usage-command.ts`、`extension.ts`（接线）。只是搬代码、不改逻辑，放到最后做，也可以不做。

## 4. 不做的事

- 不改适配器、`validateSnapshot`、渲染层。
- 不做常驻守护进程：文件缓存已经能做到多窗口共用一次查询。
- 不做插件式适配器加载、不加新 UI。

## 5. 里程碑（每步独立可测、可单独提 PR）

| 步 | 内容 | 测试 |
|----|------|------|
| M1 | `refresh.intervalSeconds` + 按 provider 覆盖，Controller 按 provider 取 interval | 配置解析、节流时间 |
| M2 | 空闲暂停 | 假时钟：空闲后不查、活动后恢复 |
| M3 | `SnapshotStore` + fileStore + lease | 两个 Controller 共用一个 store 只发 1 次请求；429 退避共享；损坏文件 |
| M4 | （可选）拆分 extension.ts | 现有 extension 测试不变即通过 |

完成后本机切换：`settings.json` 的 packages 改成指向本地 fork，删除 `~/.pi/agent/extensions/quota-slow.ts`。

## 6. 状态

- M1–M3 已实现（`src/query/settings.ts`、`src/query/store.ts`、`src/query/controller.ts`、`src/extension.ts`、`src/index.ts`），测试见 `test/refresh.test.ts` 和 `test/extension.test.ts` 中的 idle 用例。
- 默认值保持上游行为（60s、不暂停），本机通过 settings 设为 300s + 15 分钟空闲。共享缓存始终开启：它只减少请求，不改变显示。
- `providers` 仍然必填（与上游一致），只配 refresh 时写 `"providers": {}`。
- M4（拆分 extension.ts）暂不做：现有改动只多了几行，拆分收益小。
- 上游没有 LICENSE：发布到 npm 前先征得作者同意。
