/**
 * dsh-agent-diagnostics —— 把"会话加载"和"工具注册"变成可查的事实。
 *
 * ## 为什么需要它
 *
 * 2026-11-18 用户报：「重启太快，QQ 预设会丢工具，从 standard 继承来的都丢了，
 * 只剩 QQ 相关的几个」，而且「目前还不知道原因」。
 *
 * 查 DSH 源码找到了机制（`dsh-agent-preset-registry` 的 `mountPreset`）：
 *
 *   await tree.root.update(plugins)      // 把预设里每一行插件挂上去
 *   const audit = await auditRows(tree)  // 逐行审计
 *   if (audit.failed.length > 0) throw   // ← 任何一行没起来，整个预设 mount 失败
 *
 * 而 `auditRows` 判定失败的两种情形：
 *   · `fiber === undefined`  → "never started"（重启太快时最可能就是它）
 *   · `fiber.await()` 抛错   → 导入/激活失败
 *
 * **一行失败 = 整个预设不挂**，于是会话只剩 Host 层工具（`qq_*`、`memory_*` 这些），
 * 预设里的 standard 工具全没了。这正是用户看到的现象。
 *
 * 失败本身**有**被记录：`activate()` 的 catch 里就 `logger.warn(...)`。
 * 但那个 warn 只走控制台、**不落盘**（`~/.dsh/logs/` 里只有零星的 startup 日志），
 * 窗口一滚就没，所以"不知道原因"。
 *
 * ## 这个插件怎么补
 *
 * 在 `agent/created` 之后**采样两次**：
 *   · T+0     ：刚创建时的工具清单（预设通常还没挂完）
 *   · T+settle：等一会儿再采（预设应该挂完了）
 *
 * 两次的差异就是"加载中还在补"的证据；如果 settle 之后仍然只有宿主工具，
 * 那就是预设 mount 失败。日志落盘，事后能直接对照。
 *
 * 它**不改任何行为**，只读 + 记日志。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'agent-diagnostics';

// tools / agentPresets 都是"有就用，没有就降级" —— 不写进 inject 是为了
// 不因为可选服务缺失而让整个插件挂不上（那样诊断工具自己先坏了）。
export const inject = ['agents'];

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 日志落点：插件目录下。用户偏好——不放系统临时目录，也不放用户主目录。 */
function resolveLogDir(config) {
  const configured = typeof config?.logDir === 'string' ? config.logDir.trim() : '';
  return configured !== '' ? configured : path.join(HERE, 'logs');
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

function stamp(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
  );
}

/**
 * 该 agent 现在能看到哪些工具。
 *
 * `tools.definitions(scope)` 的 scope 参数就是 viewing Agent
 * （`dsh-tools` 的契约写着 "viewing Agent or preset; omitted selects the global view"），
 * 所以直接把自己的 agent 传进去。
 *
 * 返回 null 表示拿不到（服务缺失或 API 变了）——**不要伪造成空数组**，
 * 那会让日志看起来像"工具真的没了"。
 */
function toolNamesOf(agent) {
  try {
    const tools = agent?.ctx?.get?.('tools');
    if (!tools || typeof tools.definitions !== 'function') return null;

    // `definitions(scope)` 的 scope 契约是 "viewing Agent or preset; omitted selects
    // the global view" —— 字面读是"传 agent"。但它是运行时 JS、没有类型约束，
    // 而按 scope 做的 shadowing 实际可能需要 ScopeKey 而不是 Agent 对象。
    //
    // 我没有在这个版本上实测过哪种对（插件要重启才有机会跑），所以**依次尝试**，
    // 取第一个能返回数组的。三路都不行就返回 null（如实表示"取不到"），
    // 绝不伪造成空数组 —— 那会让日志看起来像"工具真的没了"。
    const attempts = [agent, agent?.ctx, undefined];
    for (const scope of attempts) {
      let defs;
      try {
        defs = tools.definitions(scope);
      } catch {
        continue;
      }
      if (!Array.isArray(defs)) continue;
      const names = defs
        .map((d) => d?.name)
        .filter((n) => typeof n === 'string' && n !== '')
        .sort();
      // 全局视图（scope=undefined）也返回空的话没意义，继续找；返回非空就用它
      if (names.length > 0) return names;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 预设绑定的三处状态，用来区分"没绑上"到底是哪一种。
 *
 * 2026-12-08 查到 `agentPresets.list()` 显示**所有预设都没有 broken** ——
 * 说明不是"挂载失败"，而是"这个会话没被绑定"。两种可能必须分开：
 *
 *   · `recorded`（session projection 里记着的）是 'qq'，但 `composed` 是 null
 *     → 记了但没绑成功。嫌疑在 `reuseLive()`：它遇到 `target === current` 就直接
 *       return 不 mount；而 `select()` 对跑过 turn 的会话会抛 `agent-preset/locked`，
 *       `reuseLive` 又把 locked 静默 catch 掉。
 *   · `recorded` 也是 null
 *     → 这个会话从来没选过预设，问题在更上游（谁决定给它挂 qq）。
 *
 * 另外把 `lastTurn` 打出来 —— locked 的判据就是它。
 */
function presetBindingOf(ctx, agent) {
  const out = { composed: '?', recorded: '?', header: '?', lastTurn: '?' };
  try {
    const presets = ctx.get('agentPresets');
    if (presets && typeof presets.composedPreset === 'function') {
      out.composed = presets.composedPreset(agent.ctx) ?? null;
    }
    if (presets && typeof presets.presetForSession === 'function') {
      out.recorded = presets.presetForSession(agent.session) ?? null;
    }
  } catch (error) {
    out.error = String(error?.message ?? error);
  }
  try {
    out.header = agent?.session?.header?.agentPreset ?? null;
  } catch {
    /* 拿不到就算了 */
  }
  try {
    const agents = ctx.get('agents');
    if (agents && typeof agents.turnBoundaryOf === 'function') {
      const boundary = agents.turnBoundaryOf(agent.session);
      if (boundary !== undefined) out.lastTurn = boundary.lastTurn ?? 0;
    }
  } catch {
    /* 拿不到就算了 */
  }
  return out;
}

/** 该 agent 绑定了哪个预设。拿不到就返回 null（同样不猜）。 */
function presetOf(ctx, agent) {
  try {
    const presets = ctx.get('agentPresets');
    if (!presets || typeof presets.composedPreset !== 'function') return null;
    const id = presets.composedPreset(agent.ctx);
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

/**
 * 向 preset registry 问：**哪些预设挂载失败了、失败在哪一行**。
 *
 * registry 的 `list()` 每一项都带 `broken` 字段 —— 那就是 `auditRows` 的
 * 失败明细（"entry xxx: never started" 这类）。`logger.warn` 也会打同一份内容，
 * 但它只走控制台、不落盘，窗口一滚就没了。
 *
 * ⚠️ 内部会 `owner.loader.await()` 等 Host 树 settle，**有延迟**。
 * 所以只在"已经判定有问题"时才调，不要放进每次采样。
 *
 * @returns {Promise<Array<{id: string, broken: string}> | null>} 失败列表；
 *           拿不到（服务缺失/接口变了）返回 null；查询本身出错返回 `{ error }`。
 */
async function brokenPresetsOf(ctx) {
  try {
    const presets = ctx.get('agentPresets');
    if (!presets || typeof presets.list !== 'function') return null;
    const list = await presets.list();
    if (!Array.isArray(list)) return null;
    return list
      .filter((one) => typeof one?.broken === 'string' && one.broken !== '')
      .map((one) => ({ id: String(one.id ?? '?'), broken: one.broken }));
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
}

/** 会话标识：尽量短但能跟 session 对上。 */
function sessionIdOf(agent) {
  const id = agent?.session?.header?.id ?? agent?.id;
  return typeof id === 'string' ? id : null;
}

/**
 * 把工具名分组成便于一眼扫的形式。
 *
 * 目的不是好看，是**让"丢了哪一类"看得见**：
 * 全量 60 个工具铺开没法读，但 `qq*:9 / memory*:6 / fs*:4 ...` 这种摘要，
 * 少了一整组立刻能看出来。
 */
function summarize(names) {
  const groups = new Map();
  for (const n of names) {
    // 前缀取到第一个下划线或大写边界：qq_send_message → qq，team_task_create → team_task
    const m = /^([a-z]+(?:[_-][a-z]+)?)/.exec(n);
    const key = m ? m[1] : n;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  // 只把"成组"的（≥2 个）单独列，散装的名字直接并入 misc
  const parts = [];
  let misc = 0;
  for (const [k, c] of [...groups].sort()) {
    if (c >= 2) parts.push(`${k}×${c}`);
    else misc += c;
  }
  if (misc > 0) parts.push(`其它×${misc}`);
  return parts.join(' ');
}

export function apply(ctx, config = {}) {
  const logDir = resolveLogDir(config);
  const settleMs = Number.isFinite(Number(config?.settleMs))
    ? Math.max(0, Number(config.settleMs))
    : 4000;

  let file = null;
  if (ensureDir(logDir)) file = path.join(logDir, 'agent-loads.log');

  /**
   * 一条一行，方便 grep / tail。
   *
   * `alsoConsole`：除了写文件，也打到控制台。用在这两种场合 ——
   *   · 启动标记：让你一眼知道这个插件加载了、日志在哪
   *   · `[!!` 开头的异常：这才是需要立刻看见的东西
   * 普通采样流水（created/settled/delta）只写文件，否则每次启动几十行噪音。
   */
  const write = (line, alsoConsole = false) => {
    let written = false;
    if (file !== null) {
      try {
        fs.appendFileSync(file, `${line}\n`, 'utf8');
        written = true;
      } catch {
        /* 落到下面的兜底 */
      }
    }
    // `[!!` 是异常标记，自动上控制台 —— 这类事不该只在文件里等你去翻。
    if (written && !alsoConsole && !line.includes('[!!')) return;
    try {
      console.log(`[agent-diagnostics] ${line}`);
    } catch {
      /* 真的没地方写了，放弃 */
    }
  };

  // 启动时先画一条分隔线，事后能分清"哪次启动到哪次启动"。
  // 同时打到控制台 —— 否则用户在控制台看到一堆别的插件输出，唯独没有这个，
  // 会以为它没加载（2026-12-08 就是这么被问的）。
  write(`\n${'='.repeat(70)}\n=== DSH 启动 ${stamp()} ===`, true);
  if (file !== null) {
    console.log(`[agent-diagnostics] 日志文件 → ${file}`);
  } else {
    console.log('[agent-diagnostics] ⚠️ 日志目录不可写，全部输出到控制台');
  }

  /** 记录某个 agent 的一次采样。 */
  const sample = (agent, phase) => {
    const names = toolNamesOf(agent);
    const preset = presetOf(ctx, agent);
    const sid = sessionIdOf(agent);
    const short = shortIdOf(sid);

    if (names === null) {
      // 拿不到 ≠ 没有。如实写"取不到"，否则以后会误判成"工具丢了"。
      write(
        `${stamp()} [${phase}] session=${short} preset=${preset ?? '?'} ` +
          `tools=(取不到 tools 服务)`,
      );
      return null;
    }

    write(
      `${stamp()} [${phase}] session=${short} preset=${preset ?? '(未绑定)'} ` +
        `count=${names.length} | ${summarize(names)}`,
    );
    return { names, preset };
  };

  ctx.on('agent/created', ({ agent }) => {
    // T+0：刚创建。预设这时候通常还在异步 mount，所以先拍一张基线。
    const first = sample(agent, 'created');

    if (settleMs <= 0) return;

    // T+settle：预设应该挂完了。和 T+0 对比就能看出"挂了多久 / 是不是没挂上"。
    const timer = setTimeout(() => {
      const later = sample(agent, 'settled');
      if (first === null || later === null) return;

      const added = later.names.filter((n) => !first.names.includes(n));
      const removed = first.names.filter((n) => !later.names.includes(n));

      if (added.length > 0 || removed.length > 0) {
        // 加载过程中补齐的工具 —— 这是正常但值得记的（能看出 mount 花了多久）
        write(
          `${stamp()} [delta] session=${shortOf(agent)} preset=${later.preset ?? '(未绑定)'} ` +
            `+${added.length}${added.length > 0 ? ` (${added.slice(0, 8).join(', ')}${added.length > 8 ? ' …' : ''})` : ''} ` +
            `-${removed.length}${removed.length > 0 ? ` (${removed.slice(0, 8).join(', ')})` : ''}`,
        );
      }

      // 预设异常的判定 —— 2026-12-08 重写过判据。
      //
      // 旧判据只有「工具数 < 20」，那是个很差的代理指标：
      // 那天出问题的会话有 126 个工具（Host 层 + 一部分预设工具），
      // 远超 20，所以一行警告都没打 —— 日志记了，但最该被看见的那行不存在。
      //
      // 现在的判据分三种，按严重程度：
      //   ① preset 取不到（null）→ 这个会话根本没绑定预设，工具必然缺一大块
      //   ② 工具数为 0 → 洪观上什么都没挂上
      //   ③ 工具数 < 20 且没有 delta → 预设极可能挂载失败
      if (later.preset === null) {
        write(
          `${stamp()} [!! 预设未绑定] session=${shortOf(agent)} ` +
            `这个会话拿不到 preset id —— 工具会缺（当前 ${later.names.length} 个）。`,
        );
        // 三处状态：实际绑的 / projection 记的 / header 里写的 / 跑过几个 turn。
        // 这决定往哪个方向查（详见 presetBindingOf 的注释）。
        const bind = presetBindingOf(ctx, agent);
        write(
          `${stamp()} [   绑定状态] session=${shortOf(agent)} ` +
            `实际=${JSON.stringify(bind.composed)} ` +
            `记录=${JSON.stringify(bind.recorded)} ` +
            `header=${JSON.stringify(bind.header)} ` +
            `lastTurn=${bind.lastTurn}` +
            (bind.error === undefined ? '' : ` 查询出错=${bind.error}`),
        );
        // 紧接着问 registry 到底哪个预设坏了、坏在哪一行。
        // 单独一次异步，不阻塞采样（`list()` 会等 Host 树 settle，可能几百毫秒）。
        brokenPresetsOf(ctx).then((broken) => {
          const sid = shortOf(agent);
          if (broken === null) {
            write(`${stamp()} [!! 问不到 preset 诊断] session=${sid} agentPresets.list 不可用`);
            return;
          }
          if (!Array.isArray(broken)) {
            write(`${stamp()} [!! 查 preset 诊断出错] session=${sid} ${broken.error}`);
            return;
          }
          if (broken.length === 0) {
            // 没有 broken 却绑不上：说明失败发生在这一步之前，或者已被清理。
            write(
              `${stamp()} [!! 没有 preset 报 broken] session=${sid} ` +
                `但会话确实绑不上 —— 看看启动控制台里有没有 "agent preset" 开头的 warn`,
            );
            return;
          }
          for (const one of broken) {
            // broken 可能是多行（每个失败的行一条）—— 缩进后逐行写，方便 grep
            const body = one.broken
              .split('\n')
              .map((line) => `      ${line}`)
              .join('\n');
            write(`${stamp()} [!! 预设挂载失败] ${one.id}\n${body}`);
          }
        });
      } else if (later.names.length === 0) {
        write(`${stamp()} [!! 一个工具都没有] session=${shortOf(agent)} preset=${later.preset}`);
      } else if (later.names.length < 20 && added.length === 0 && removed.length === 0) {
        write(
          `${stamp()} [!! 预设可能未挂载] session=${shortOf(agent)} ` +
            `preset=${later.preset} 只有 ${later.names.length} 个工具：` +
            later.names.join(', '),
        );
      }
    }, settleMs);
    timer.unref?.();
  });

  ctx.on('agent/disposed', ({ agent }) => {
    write(`${stamp()} [disposed] session=${shortOf(agent)}`);
  });

  // 关停时也画一条，和启动那条配对
  ctx.effect(
    () => () => {
      write(`=== DSH 关闭 ${stamp()} ===`);
    },
    'agent-diagnostics.epilogue',
  );
}

function shortIdOf(id) {
  if (typeof id !== 'string' || id === '') return '?';
  // ⚠️ 不能直接 slice(0,8)：DSH 的 session id 形如
  // "session-93e4d549-f910-4d13-8595-bb0f91b98a8a"，前 8 位全是 "session-" ——
  // 所有会话在日志里长一样，根本分不清是哪个（2026-12-08 发现的）。
  // 去掉公共前缀再取。
  return id.replace(/^session-/, '').slice(0, 8);
}

function shortOf(agent) {
  return shortIdOf(sessionIdOf(agent));
}
