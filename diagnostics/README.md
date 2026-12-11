# dsh-agent-diagnostics

把「会话加载」和「工具注册」变成可查的事实。

> **为什么住在 dsh-qq-companion 仓库里**
>
> 它是**通用**的 —— 监听所有 `agent/created`，cordis / standard / ptc / qq 预设的会话都记
> （日志里 cordis 76 次、standard 64 次、qq 39 次）。
> 但当初是**为了查「QQ 预设丢工具」才写的**，主要用途也在这边，所以代码跟着这个项目走。
>
> **它是独立插件**（`@local/dsh-agent-diagnostics`），和 qq 插件互不依赖 ——
> qq 插件不加载时它照样工作，反之亦然。放在子目录只是为了统一版本控制。

## 它解决什么问题

**现象**：重启太快时，QQ 预设会丢工具 —— 从 standard 继承来的工具全没了，只剩 `qq_*` 那几个。原因不明。

**查 DSH 源码找到的机制**（`dsh-agent-preset-registry` 的 `mountPreset`）：

```js
await tree.root.update(plugins)       // 把预设里每一行插件挂上去
const audit = await auditRows(tree)   // 逐行审计
if (audit.failed.length > 0) throw    // ← 任何一行没起来，整个预设 mount 失败
```

`auditRows` 判定失败的两种情形：

| 情形 | 诊断文本 |
|---|---|
| `fiber === undefined` | **`never started`**（重启太快最可能是这个） |
| `fiber.await()` 抛错 | 导入/激活失败的具体原因 |

**一行失败 = 整个预设不挂。** 于是会话只剩 Host 层工具（`qq_*`、`memory_*` 等），预设里的 standard 工具一个都没有 —— 正是观察到的现象。

**这个失败本来就有日志**，`activate()` 的 catch 里：

```js
record.broken = error.message;
this.owner.logger.warn(`agent preset ${record.config.id}: ${record.broken}`);
```

**但那个 warn 只走控制台、不落盘**（`~/.dsh/logs/` 里只有零星的 startup 日志），窗口一滚就没了。

## 它做什么

在 `agent/created` 之后**采样两次**：

```
T+0      [created] session=xxxx preset=qq count=12 | ...
T+4000   [settled] session=xxxx preset=qq count=63 | ...
T+4000   [delta]   +51 (task, subagent, …)
```

| 判据 | 含义 |
|---|---|
| `created` 少、`settled` 多 | **正常**，预设正在异步挂载，能看出花了多久 |
| **`preset=(未绑定)` + `[!! 预设未绑定]`** | **预设层没挂上** —— 最准确的指纹，见下 |
| `settled` 仍然只有十几个 + `[!! 预设可能未挂载]` | 预设没挂上（工具数很少的旧判据，仍保留） |
| `tools=(取不到 tools 服务)` | API 变了或服务缺失（**不是**工具丢了） |

### `preset=(未绑定)` 意味着什么（2026-12-08 查实）

`composedPreset(ctx)` 的实现是 `generationFor(ctx)?.mount.presetId` ——
**绑定被撤销时它就返回 undefined**，日志里显示成 `(未绑定)`。

而 `mountPreset` 失败时正是这么干的：

```js
} catch (error) {
  record.broken = error.message;
  this.owner.logger.warn(`agent preset ${record.config.id}: ${record.broken}`);
  await scope.dispose();      // ← 绑定被撤 → composedPreset 变 undefined
}
```

**所以 `preset=(未绑定)` 不是"这个会话本来就没绑预设"，而是"绑过、但 mountPreset 审计失败后撤掉了"。**
常见原因：重启太快，审计里有一行插件 `never started` → 整个预设 throw。
**对照工具数量**：正常 qq 预设会话约 150 个工具，未绑定的约 126 个（少的那批就是预设里的）。

⚠️ **2026-12-08 之前的判据只有「工具数 < 20」**，而未绑定的会话有 126 个工具，
远超 20 → **一行警告都不打**。日志记了，但最该被看见的那行不存在。现在补上了 `preset === null` 这个判据。

### 会顺带问出"坏在哪一行"

到 `preset=(未绑定)` 时，日志还会去问 preset registry，把**具体的失败明细**写下来：

```
[!! 预设未绑定] session=93e4d549 ... 当前 126 个
[!! 预设挂载失败] qq
      entry "persona": never started
      entry "tool-x": never started
```

靠的是 registry 的 `list()` —— 它每一项都带 `broken` 字段，内容就是 `auditRows` 的失败明细：

```js
async list() {
  const broken = await this.diagnostic(record);
  return { id, ..., ...broken === undefined ? {} : { broken } };
}
```

`logger.warn` 本来也会打同一份内容，但它**只走控制台、不落盘** —— 这就是以前
「问题很早就有、但不知道原因」的原因：不是没记录，是记录去了看不见的地方。

三种查不到的情况也会如实写，不装作用：
- `[!! 问不到 preset 诊断]` —— `agentPresets.list` 不存在（接口变了）
- `[!! 查 preset 诊断出错]` —— `list()` 自己抛错
- `[!! 没有 preset 报 broken]` —— 没有 preset 报错但会话确实绑不上，说明失败发生得更早

### `session=` 为什么是 8 位十六进制

DSH 的 session id 形如 `session-93e4d549-f910-4d13-8595-bb0f91b98a8a`，
**前 8 位全是 `session-`** —— 直接 `slice(0,8)` 会让所有会话在日志里长得一模一样
（2026-12-08 之前就是这样，导致没法区分是哪个会话出的问题）。
现在先去掉 `session-` 前缀再取 8 位。

## 日志落点

```
<插件目录>/logs/agent-loads.log
```

格式按行、可 grep：

```bash
# 看最近的加载情况
tail -40 logs/agent-loads.log

# 只看可疑的
grep "!! 预设可能未挂载" logs/agent-loads.log

# 看某次启动的全貌
awk '/DSH 启动/{buf=""} {buf=buf $0 "\n"} END{printf "%s", buf}' logs/agent-loads.log
```

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `settleMs` | `4000` | 第二次采样延迟。调大能捕捉更慢的挂载 |
| `logDir` | `<插件目录>/logs` | 日志目录 |

## 安装

```
plugin_manager install_bundle target="D:\AgentWorkspace\DeepSeekHarness\DSH-Plugins\dsh-agent-diagnostics"
```

**这是普通插件，不是 bundle** —— 但它没有 `dsh.bundle.patch`，所以要用 profile 的 `cordis.patch.yml` 挂：

```yaml
- insert:
    - id: agent-diagnostics
      name: '@local/dsh-agent-diagnostics'
```

（也可以直接 `link:` 进 profile 依赖后手写进 patch。）

## 它不改任何行为

只读 `tools.definitions()` 和 `agentPresets.composedPreset()`，只写日志文件。不拦工具、不改预设、不影响投递。

## 已知不确定

**`tools.definitions(scope)` 的 scope 到底该传 Agent 还是 ScopeKey** —— 我从 `dsh-tools` 的 JSDoc 推断是 "viewing Agent"，但没实测过。代码里**依次尝试三种**（`agent` / `agent.ctx` / `undefined` 全局视图），取第一个能返回非空数组的。都没有就如实写「取不到」，不伪造空数组。

**如果日志里一直是「取不到 tools 服务」**，说明这个 API 判断错了，需要回头看 `dsh-tools` 的实际契约。
