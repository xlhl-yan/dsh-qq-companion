/**
 * 唤醒投递：把"某会话有新消息"变成一条真正进入 DSH agent 的用户消息。
 *
 * 为什么单独成模块
 * --------------
 * 这段逻辑原本写在 index.js 的 onWake 回调里。问题在于：apply() 内部创建的 runtime
 * 外部拿不到，于是"绑定解析 → 取 agent → steer"这条最容易出错的链路完全无法单测，
 * 只能靠"重启 DSH 看日志"来验证 —— 而重启 DSH 会中断当前对话，成本极高。
 * 抽出来之后可以用假的 agents 服务把每种失败分支都覆盖一遍。
 */

import { resolveBinding } from './session-map.js';

/** 把"多久以前"算清楚 —— 模型看到裸 epoch 算不出相对时间，会抢进早已散场的话题。 */
export function humanAgo(timestampSeconds, nowMs = Date.now()) {
  if (!Number.isFinite(timestampSeconds)) return '';
  const seconds = Math.max(0, Math.round(nowMs / 1000 - timestampSeconds));
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`;
  return `${Math.round(seconds / 86400)} 天前`;
}

/**
 * 拼唤醒提示。
 *
 * 只给"可见窗口"，不拼对话历史 —— 历史由 DSH 会话自己持久化，
 * 插件重复搬运只会浪费上下文（qq-bridge 的 unread/recent 也是这个定位）。
 */
/**
 * 三种唤醒场景的文案表。
 *
 * 这样写是为了把「proactive / busy / idle 的判断」收拢到**选表那一步**，
 * 主流程从此是线性的：抬头 → 提示 → 历史 → 尾部。
 * 之前这三个维度散在五处 if 里（抬头、历史提示、空历史、尾部、消息展开），
 * 每次加个场景要在五个地方对齐。
 */
/**
 * 每条消息在提示里最多展示多少字。
 *
 * 2026-12-08 之前的策略是**完全不展开**（只报条数），为省 token。
 * 结果是模型必须主动调 `qq_wait_for_messages` 才看得到内容 —— 而它经常不调，
 * 于是用户发的消息等于石沉大海。省下的 token 换来的是"AI 不理人"。
 *
 * 现在改成带正文（截断）：模型不用调任何工具就能看到你在说什么，
 * 看到内容才谈得上"决定要不要停下"。代价是每次唤醒多几百字。
 */
const PREVIEW_CHARS = 300;

/** 一次最多展开几条。再多就提示用 get_unread 看全。 */
const PREVIEW_COUNT = 5;

/** 把消息列表渲染成带正文的几行。 */
function previewLines(unread, now) {
  const shown = unread.slice(-PREVIEW_COUNT);
  const lines = shown.map((m, i) => {
    const name = m.senderName || String(m.sender ?? '对方');
    const text = String(m.text ?? '').replace(/\s+/g, ' ').trim();
    const cut = text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…（后略）` : text;
    const stamp = formatStamp(new Date(m.time ?? now));
    const extra = m.images?.length > 0 ? `［${m.images.length} 张图］` : '';
    const rest = m.segments?.filter((s) => s !== 'text').join('/');
    return `  ${i + 1}. [${stamp}] ${name}：${cut}${extra || (rest ? `［${rest}］` : '')}`;
  });
  if (unread.length > PREVIEW_COUNT) {
    lines.unshift(`  （共 ${unread.length} 条，这里只展开最近 ${PREVIEW_COUNT} 条）`);
  }
  return lines;
}

const SCENES = {
  proactive: {
    title: () => '【主动苏醒】现在没有新消息 —— 这是定时的主动苏醒',
    lead: () => ['（聊什么由你定；上面那些对话就在你的上下文里，不用我再重复）'],
    tail: () => '想聊就用 qq_send_message；不想聊就什么都不调，安静结束这轮很正常。',
  },
  busy: {
    title: (n) => `【QQ 新消息】**主人发来 ${n} 条** —— 你正在跑手上的任务`,
    // 带上正文：模型不用调 wait 也能直接看到内容
    lead: (unread, now) => previewLines(unread, now),
    tail: () =>
      '**先看上面这几条再决定。** 主人主动发消息通常是有事找你，' +
      '不是"等我做完再说"。如果只是句闲话、你手上正好两分钟就完事，可以先收尾；' +
      '**但要停下来给个回应** —— 告诉他你在做什么、大概还要多久。\n' +
      '真想看全文/标已读就用 qq_wait_for_messages 或 qq_get_unread_messages 加 qq_mark_read。',
  },
  idle: {
    title: (n) => `【QQ 新消息】**主人发来 ${n} 条**`,
    lead: (unread, now) => previewLines(unread, now),
    tail: () =>
      '正文已经列在上面了（想拿结构化数据/图片路径用 qq_wait_for_messages）。' +
      '回话用 qq_send_message；不回就 qq_mark_read 标记已读。',
  },
};

/**
 * 绝对时间锚点。消息用的都是相对时间（"9 分钟前"），没有基准就对不上。
 * 只到分钟 —— 秒没意义；带 MM-DD 是为了跨天时还能分辨。
 */
function formatStamp(now) {
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

const lastSeq = (list) => (list.length > 0 ? list[list.length - 1].seq : 0);

export function buildWakePrompt(runtime, key, reason, nowMs = Date.now(), busy = false) {
  const now = new Date(nowMs);
  const unread = runtime.unread(key);
  const proactive = reason === 'proactive';
  const scene = SCENES[proactive ? 'proactive' : busy ? 'busy' : 'idle'];

  // 提示里带不带对话内容，2026-12-08 改过一次（这是第二次改，方向相反）：
  //   · 2026-11-16 从"展开正文"改成"只报条数"，为省 token；
  //   · 2026-12-08 又改回"带正文（截断）"—— 因为用户发现 AI 根本不调 wait，
  //     "只报条数"等于让消息石沉大海。省 token 换来的是 AI 不理人，不划算。
  //   · 主动苏醒仍然**不附 recent** —— 那段对话本来就在会话上下文里，
  //     插件再从内存副本里捞一份是重复搬运（用户 2026-11-16 指出）。
  const lines = [
    '【QQ消息】',
    `【当前时间 】：${formatStamp(now)} 【会话标识】：${key}`,
    scene.title(unread.length, lastSeq(unread)),
    ...scene.lead(unread, now),
    '',
    scene.tail(unread, now),
  ];

  return lines.join('\n');
}

/**
 * 构造投递给 DSH 的 UserMessage。
 *
 * 为什么 id 要带 `qq-` 前缀：`steer` 在 agent 正在跑时会并进当前 turn，
 * 之后如果要做"这条回复是不是针对这次唤醒"的精确配对，得靠 messageId 去
 * `user/message` 事件里定位起始 seq。现在先留好记号。
 */
export function buildUserMessage(text) {
  return {
    id: `qq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

/**
 * 把一次唤醒投进对应的 DSH 会话。
 *
 * 所有失败分支都返回结果而不是抛异常 —— 调用方在事件回调里，
 * 抛出去会变成一个没人接的 unhandled rejection。
 *
 * @returns {{ok:boolean, why?:string, sessionId?:string, messageId?:string}}
 */
/**
 * 造一个"按 sessionId 拿 agent"的解析器，拿不到就 resume。
 *
 * 为什么需要它
 * ----------
 * `agents.get()` 只返回**活跃**（已加载）的 agent。DSH 重启后，会话虽然持久化还在，
 * 但只有被打开过的才会进活跃列表 —— 于是「关掉窗口就收不到唤醒」。
 * 对一个常驻陪伴插件来说这是硬伤，所以这里补一条兜底：
 * 拿不到就 `agents.resume({ resumeSessionId })` 把持久化会话复活。
 *
 * 为什么还要缓存
 * ------------
 * resume 会创建新的 Agent 实例（AgentHandle 带 dispose capability）。如果每次唤醒都
 * resume，会不断堆积实例。所以缓存起来，并在发现它已从 registry 消失时先 dispose 再重建。
 *
 * @param {object} agents  ctx.get('agents')
 * @param {(msg:string)=>void} log
 */
/**
 * 拼 resume 需要的 agentOptions。
 *
 * 从 agentDefaultModel.currentSelection() 读当前默认模型；拿不到就返回空对象
 * （保持原行为，不要因为缺这个服务就让 resume 整个失败）。
 */
function resumeAgentOptions(getDefaultModel) {
  try {
    const selection = getDefaultModel?.() ?? undefined;
    if (!selection || typeof selection !== 'object') return {};
    const { provider, model, reasoningEffort } = selection;
    if (typeof provider !== 'string' || typeof model !== 'string') return {};
    return {
      agentOptions: {
        provider,
        model,
        ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}),
      },
    };
  } catch {
    return {};
  }
}

export function createAgentResolver(agents, log = () => {}, getDefaultModel = () => undefined) {
  /** @type {Map<string, {agent:object, handle:object|undefined}>} */
  const cache = new Map();

  return async function resolveAgent(sessionId) {
    if (!agents || typeof agents.get !== 'function') return undefined;

    // 先问 registry：它是最权威的"活着"判据
    let live;
    try {
      live = agents.get(sessionId);
    } catch (error) {
      log(`✗ agents.get 抛错：${String(error?.message ?? error)}`);
      return undefined;
    }
    if (live) return live;

    // registry 里没有：可能缓存的是已 dispose 的旧实例，先清掉
    const cached = cache.get(sessionId);
    if (cached) {
      cache.delete(sessionId);
      try {
        cached.handle?.dispose?.();
      } catch {
        // dispose 失败无所谓，反正已经从 registry 掉了
      }
    }

    if (typeof agents.resume !== 'function') {
      log('✗ agents.resume 不可用，无法恢复会话');
      return undefined;
    }

    try {
      log(`… 会话 ${sessionId.slice(0, 18)}… 不在活跃列表，尝试 resume 恢复`);
      // resume 不传 agentOptions 的话，恢复出来的 agent 没有 provider/model
      // （实测日志：provider=(none) model=(none)）。而 system prompt 里的
      // {{model}} 取的是 context.agent.options.model —— 于是重启后第一轮就报
      // "has no value for this assembly"。补上默认模型选择即可。
      const handle = await agents.resume({
        resumeSessionId: sessionId,
        ...resumeAgentOptions(getDefaultModel),
      });
      const agent = handle?.agent ?? handle;
      if (!agent || typeof agent.steer !== 'function') {
        log('✗ resume 返回的句柄没有 steer 方法');
        return undefined;
      }
      cache.set(sessionId, { agent, handle });
      // 把恢复出来的 agent 实际拿到的 provider/model 记下来。
      // prompt 里的 {{model}} 取自 context.agent.options.model，为空就会
      // 报 "has no value for this assembly"，而恢复路径是唯一不走
      // 「新建会话」的入口，很可能就是它少了这两个值。
      const opts = agent.options ?? {};
      log(
        `✓ 会话已恢复（resume）：${sessionId.slice(0, 18)}… · ` +
          `provider=${opts.provider ?? '(none)'} model=${opts.model ?? '(none)'}`,
      );
      if (!opts.model) {
        log('⚠️ 恢复出来的 agent 没有 model，它的 prompt 里一旦有 {{model}} 就会报错');
      }
      return agent;
    } catch (error) {
      log(`✗ resume 失败：${String(error?.message ?? error)}`);
      return undefined;
    }
  };
}

/**
 * 把一次唤醒投进对应的 DSH 会话。
 *
 * 所有失败分支都返回结果而不是抛异常 —— 调用方在事件回调里，
 * 抛出去会变成一个没人接的 unhandled rejection。
 *
 * @returns {Promise<{ok:boolean, why?:string, sessionId?:string, messageId?:string, resumed?:boolean}>}
 */
export async function deliverWake({
  resolveAgent,
  config,
  runtime,
  key,
  reason,
  busy = false,
  log = () => {},
}) {
  const binding = resolveBinding(config, key);
  if (!binding.ok) {
    const why = `唤醒丢弃：${binding.why}`;
    log(`✗ ${why}`);
    return { ok: false, why };
  }

  if (typeof resolveAgent !== 'function') {
    const why = 'agents 服务不可用';
    log(`✗ ${why}`);
    return { ok: false, why };
  }

  const agent = await resolveAgent(binding.sessionId);
  if (!agent) {
    const why = `会话 ${binding.sessionId.slice(0, 18)}… 取不到（既不在活跃列表，resume 也失败）`;
    log(`✗ ${why}`);
    return { ok: false, why };
  }

  // 图片是异步落盘的，而唤醒几乎和消息同时触发。投递前等一下，
  // 让提示里能带真实路径而不是"还在下载"。
  if (typeof runtime?.settleImages === 'function') {
    const settled = await runtime.settleImages(key, 2000);
    if (!settled.ok) log(`… 图片下载未在期限内完成，先投递（提示里会标注）`);
  }

  // ⚠️ 投递前最后一道闸（2026-11-18 用户实测反馈后加的）。
  //
  // 到这里已经隔了 `await resolveAgent()` + `await settleImages()` —— 几十毫秒到 2 秒。
  // 这期间模型完全可能正好调了 `qq_wait_for_messages`：wait 走 immediate 分支
  // 直接把 ready 里的这批交出去并 markDelivered。此时再 steer「有 N 条」，
  // 模型就会同时看到「有 2 条新消息」和 wait 返回的那 2 条，像是被通知了两遍。
  //
  // 这里**在 steer 之前**再查一次：有人在等就放弃本次唤醒，让 wait 独占交付。
  // 注意只挡得住"还没发出去的"—— 已经 steer 的撤不回来（DSH 没有 unsend）。
  if (typeof runtime?.hasActiveWaiter === 'function' && runtime.hasActiveWaiter(key)) {
    const why = '已有 qq_wait_for_messages 在等，这批消息由它直接交付，跳过插话';
    log(`⏭ 跳过唤醒 ${key}：${why}`);
    return { ok: false, skipped: true, why };
  }

  const message = buildUserMessage(buildWakePrompt(runtime, key, reason, Date.now(), busy));

  // steer 是同步 void：插到最近的 step 边界，会唤醒 agent，但不返回回复。
  // 回复由 agent 自己用 qq_send_message 发出去 —— 插件不需要接文本，
  // 这正是"群聊伴侣"路线比"文本转发"路线少掉的一大块复杂度。
  try {
    agent.steer(message);
  } catch (error) {
    const why = `steer 失败：${String(error?.message ?? error)}`;
    log(`✗ ${why}`);
    return { ok: false, why };
  }

  log(`→ 已投递唤醒到 ${binding.sessionId.slice(0, 18)}…（${key} · ${reason}）`);
  return { ok: true, sessionId: binding.sessionId, messageId: message.id };
}
