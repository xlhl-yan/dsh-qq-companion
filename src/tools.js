/**
 * QQ 工具集：agent 用来"看群 / 说话 / 等回复 / 标已读"的原生工具。
 *
 * 为什么是原生工具而不是 MCP
 * -------------------------
 * 这是整个重做方案的核心收益。qq-bridge 为了实现这些能力，不得不：
 *   ① 维护一个独立进程；
 *   ② 在里面自建 38 个工具的 MCP server；
 *   ③ 再让 DSH 通过 stdio 去连它。
 * 插件内 `ctx.tools.register()` 一步到位 —— 没有进程边界，没有 MCP 协议往返，
 * 工具直接读写同一份内存状态（缓冲、水位、唤醒配置）。
 *
 * 为什么手写 ToolDefinition 而不是 defineTool()
 * --------------------------------------------
 * 外部插件解析不到 `@deepseek-ai/dsh-tools`（实测 ERR_MODULE_NOT_FOUND）。
 * 但 registry 只认形状、不认出处，所以按 defineTool 的产物手写即可：
 *   { name, description, parameters(标准 JSON Schema), output: { schema, render }, execute }
 * 注意 parameters 要**编译后的**标准 JSON Schema，不是官方源码里那种简写 spec。
 */

import { sendImage, sendVoice, uploadPrivateFile } from './onebot.js';


const KEY_DESCRIPTION =
  'QQ 会话标识，形如 group:123456（群聊）或 private:789012（私聊）。来自唤醒提示或 qq_social_state。';

/** 统一把 JSON 值渲染成给模型看的文本块。 */
function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

/**
 * 探测「一个字符串其实是 JSON 数组字符串」并解包。
 *
 * 2026-12-04 报告里的失败 2 就是这个：
 * ```json
 * "sent": [{ "text": "[\"行，那就试水一个月…\", \"到时候我提醒你记一笔…\"]" }]
 * ```
 * 上游某一层把**已经是数组**的值又 `JSON.stringify` 了一次（或反过来），
 * 插件收到的是一个字符串。原来的代码把它当单条文本发出去，SnowLuma 那边
 * 再解析成消息段数组 → 报 `message segment array entries must be objects`。
 *
 * 只在**看起来像 JSON 数组**时才尝试解析，不做无边界的猜测：
 * 必须 `[` 开头、`]` 结尾、能 parse 成**全是字符串的数组**。
 *
 * @param {string} text
 * @returns {string[] | null} 解出来的数组；不像就不动，返回 null
 */
export function unwrapJsonArrayString(text) {
  const s = String(text ?? '').trim();
  if (s.length < 4) return null;
  if (!s.startsWith('[') || !s.endsWith(']')) return null;

  let parsed;
  try {
    parsed = JSON.parse(s);
  } catch {
    // 像但坏了（比如失败 1 那种裸中文）→ 交给调用方按单条发，不强行猜
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  if (!parsed.every((item) => typeof item === 'string')) return null;
  const cleaned = parsed.map((item) => item.trim()).filter((item) => item !== '');
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * 宽容地把 `messages` 参数收成一个字符串数组 —— **写错了要能指出错在哪**。
 *
 * 2026-12-04 用户报：「模型调用参数老写错，一写错对话就断了」。
 *
 * 原来这一行是：
 * ```js
 * const messages = Array.isArray(args?.messages) ? args.messages : [args?.messages ?? ''];
 * ```
 * 参数名写成 `message`（单数）时 `args.messages` 是 `undefined` → 变成 `['']` →
 * `sendText` 里 `if (!one) continue` 把它跳过 → 返回 `{ok:false, sent:[]}`，
 * **而且没有任何 error**。模型只看到"发送失败"，不知道是参数名写错了。
 *
 * 而「数组被多序列化一层」那个失败会走到另一条更坏的路上：字符串原样发出去，
 * 变成一条内容是 `["a","b"]` 的消息 —— 对方会看到一个 JSON 字面量。
 * 所以字符串形态要单独探测一次（见 `unwrapJsonArrayString`）。
 *
 * @param {object} args - 工具收到的原始参数
 * @returns {{ ok: true, messages: string[], notes: string[] } | { ok: false, error: string }}
 */
export function normalizeMessages(args) {
  const notes = [];

  // ① 先看 messages，没有就挨个试常见别名
  let raw = args?.messages;
  if (raw === undefined || raw === null) {
    for (const alias of ['message', 'text', 'content', 'msgs', 'msg']) {
      if (args?.[alias] !== undefined && args?.[alias] !== null) {
        raw = args[alias];
        // 明确告诉模型"你用错了字段名，我帮你按 message 处理了" ——
        // 沉默地接受只会让它一直写错。
        notes.push(`参数名写成了 "${alias}"，已按 messages 处理（正确字段名是 messages）`);
        break;
      }
    }
  }

  if (raw === undefined || raw === null) {
    return {
      ok: false,
      error:
        '缺少 messages 参数。正确写法：{"key":"private:123456","messages":"一句话"} ' +
        '或 {"key":"private:123456","messages":["第一句","第二句"]}',
    };
  }

  // ② 统一成数组（字符串 = 单条；数组 = 连发）
  let list;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    // 「数组被多序列化一层」的解包：字符串形态先探测一次
    const unwrapped = unwrapJsonArrayString(raw);
    if (unwrapped !== null) {
      list = unwrapped;
      notes.push(
        `messages 收到的是 JSON 数组字符串（被多包了一层），已自动解包成 ${unwrapped.length} 条`,
      );
    } else {
      // ⚠️ 形如 `["a","b` 这种**残缺**的 JSON 数组，最需要说清楚 ——
      // 报告里的失败 1 就是这种（引号都没了），它看起来像数组但其实坏了。
      if (raw.trim().startsWith('[')) {
        notes.push(
          'messages 以 "[" 开头但解析不成字符串数组（可能是引号丢失或内容被截断）。' +
            '这次按单条文本发送；如果你本想连发，请传真正的数组而不是 JSON 字符串。',
        );
      }
      list = [raw];
    }
  } else if (typeof raw === 'number' || typeof raw === 'boolean') {
    // ⚠️ 拒绝，不转字符串。
    //
    // 2026-12-04 报告里的教训：`[object Object]` 之所以能发出去，就是因为
    // 某一层对不该接受的值做了 String() 兜底 —— 结果是**静默的坏事**：
    // ok:true、error:null、对方收到一串乱码，发送方以为成功了。
    //
    // 123 → "123" 是同一类问题的轻量版：看起来"无害地宽容了"，但调用方
    // 永远学不会写对，而且像 0 / false 这种值转成字符串往往不是它想发的。
    // **类型不对就明说，别猜。**
    return {
      ok: false,
      error:
        `messages 必须是字符串或字符串数组，收到的是 ${typeof raw}（${JSON.stringify(raw)}）。` +
        '如果确实想发这个值，请自己写成字符串。',
    };
  } else {
    return {
      ok: false,
      error:
        `messages 必须是字符串或字符串数组，收到的是 ${Object.prototype.toString.call(raw)}。`,
    };
  }

  // ③ 逐条校验：**只接受非空字符串**，其它一律报错说清是第几条。
  //
  // 2026-12-04 报告原话：「`messages` 应该只接受 `string` 或 `string[]`，
  // 其他一律拒绝，报错带上实际类型，绝不 `String()` 兜底。」
  // 之前这里对数字/布尔做了转换、对带 text 字段的对象取了 text —— 都删了：
  // 那和 `[object Object]` 是同一类"好心办坏事"，只是没那么明显。
  const messages = [];
  const bad = [];
  list.forEach((item, index) => {
    if (typeof item !== 'string') {
      bad.push(
        `第 ${index + 1} 条不是字符串（收到 ${Object.prototype.toString.call(item)}）`,
      );
      return;
    }
    // 空串要拦：`sendText` 里 `if (!one) continue` 会静默跳过它，
    // 结果是 ok:true 但少发了一条 —— 又是一处静默不一致。
    if (item.trim() === '') bad.push(`第 ${index + 1} 条是空字符串`);
    else messages.push(item);
  });

  if (bad.length > 0) {
    return {
      ok: false,
      error:
        `messages 里有 ${bad.length} 条不合法：${bad.join('；')}。` +
        '数组的每个元素都应该是非空字符串，例如 ["第一句","第二句"]。',
    };
  }
  if (messages.length === 0) {
    return { ok: false, error: 'messages 是空数组，没有可发送的内容。' };
  }

  return { ok: true, messages, notes };
}

/**
 * @param {import('./runtime.js').QQCompanionRuntime} runtime
 * @returns {Array<object>} 可直接交给 ctx.tools.register() 的 ToolDefinition 数组
 */
export function createQQTools(runtime) {
  return [
    {
      name: 'qq_send_message',
      description:
        '在 QQ 里发消息。这是唯一能把话发到 QQ 的方式 —— 你的文本输出不会自动发出去。\n' +
        '**优先传单个字符串**（参数名是 `messages`，复数但可以只给一个）：`"你好"`。\n' +
        '确实要一次连发几条气泡时，才传字符串数组 `["第一句","第二句"]` —— ' +
        '**数组里的每一对引号都是一次出错机会，长文本建议分多次调用**。\n' +
        '不要用空格在一个元素里假装停顿 —— 那是假分条；也不要把几句话拼成一个元素。\n' +
        '⚠️ **参数必须是合法 JSON**：字符串里的双引号写成 \\"、换行写成 \\n、反斜杠写成 \\\\。' +
        '引号一旦漏掉，整个调用会被框架丢弃 —— 那时**你不会收到任何返回值**，' +
        '消息不会发出去，而你可能以为已经发了。\n' +
        '**返回值里如果带 `unread`，那是对方已经发来、你还没看的内容** —— ' +
        '发完话顺手看一眼再继续；不看也不会丢，下次 qq_wait_for_messages 照样拿得到。\n' +
        '**连接断了插件会自己重连并补发**（返回值里会带 `note` 说明），你不用管。' +
        '如果它报「自动重连也失败」，说明协议端真没起来 —— **这时候别改用 MCP 发送**，' +
        '那条路的编码会把中文发成乱码；直接告诉老大「协议端连不上，需要重启 SnowLuma」。',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: KEY_DESCRIPTION },
          messages: {
            // 故意把 type 收窄成 string，而不是 oneOf[string, array]。
            //
            // 2026-12-04 的两次真实失败都出在"模型生成参数文本时引号出错"：
            //   "messages": 页面写 120 实际不知道——这…   ← 引号根本没打开
            // 那个错误发生在 pi-ai 解析参数时就抛了（parseToolCallArguments），
            // 插件拿到的是 {}，execute 根本不会被调用 —— 插件侧无法兜底。
            //
            // 能做的只有"降低模型写错的概率"：
            //   · 数组形态要求连续输出 [ " … " , " … " ] 这一串结构，
            //     每多一对引号就多一次出错机会；
            //   · oneOf 还会让它在两种形态间犹豫。
            // 所以主形态定为 string（schema 层也只声明 string），数组仍然接受
            // （normalizeMessages 里支持），只是不再在 schema 里主动引导。
            type: 'string',
            description:
              '要发送的文本。**直接传字符串就行**（合法 JSON 前提下，内容里的引号要转义）。' +
              '传字符串数组也能被接受（一次连发多条，每个元素一个气泡），' +
              '但长文本建议分多次调用 —— 数组的引号更多，更容易生成出非法 JSON。',
          },
          delayMs: {
            type: 'number',
            description: '多条之间的间隔毫秒数，默认 400。',
          },
        },
        required: ['key', 'messages'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            sent: { type: 'array', items: { type: 'object' } },
            sentCount: { type: 'number' },
            failedCount: { type: 'number' },
            // 发消息时顺带带出的未读（只读，不消费 —— 仍算未读）
            unread: { type: 'array', items: { type: 'object' } },
            unreadCount: { type: 'number' },
            unreadHint: { type: 'string' },
            // 参数被自动纠正过时的说明（比如字段名写成了 message）
            note: { type: 'string' },
            error: { type: 'string' },
          },
        },
        render: renderJson,
      },
      async execute(args) {
        const key = String(args?.key ?? '');
        if (!/^(group|private):\d+$/.test(key)) {
          // 把错误说清楚：模型常常传 private:123 之外的东西（漏冒号、用 QQ 号直接当 key）
          return {
            ok: false,
            sent: [],
            sentCount: 0,
            failedCount: 0,
            error:
              `key 形状不合法：${JSON.stringify(key)}。` +
              '应该是 "private:12345678" 或 "group:12345678"（冒号前后不能有空格）。',
          };
        }

        // 先校验参数再动手。写错了要**明确告诉模型错在哪**，而不是发一条空消息
        // 然后返回一个没有原因的 ok:false —— 那会让它重试同样的错，对话就断了。
        const checked = normalizeMessages(args);
        if (!checked.ok) {
          return { ok: false, sent: [], sentCount: 0, failedCount: 0, error: checked.error };
        }

        const result = await runtime.send(key, checked.messages, { delayMs: args?.delayMs });
        // 把「部分成功」摊平到顶层：ok 只代表全部成功，模型需要知道发出去几条、
        // 失败几条 —— 否则只看到 ok:false 会以为整批都没发出去。
        const sent = result.sent ?? [];
        // 参数被自动纠正过（比如字段名写错）就带上说明，让模型下次写对；
        // 插件自动重连过也要说（`result.note`），否则模型不知道这次为什么慢。
        const mergedNote = [checked.notes.join('；'), result.note ?? '']
          .filter((one) => typeof one === 'string' && one !== '')
          .join('；')

        // 顺带带出对方已经发来、但正文还没交给模型的消息。
        //
        // 只读不消费：不调 markDelivered，这些消息仍留在 `ready`。
        // "送达"的判据是内容真的到消费者手上了，而调 send 的意图是发不是读 ——
        // 一搬进 unconfirmed，万一模型没注意返回值，就成了"记成送达、实际没读"。
        // 不搬的好处：没看也不丢，下次 wait / get_unread 照样拿得到。
        const pending = runtime.unread(key)
        // 积压很多时全塞进返回值太吵，截断并提示还有多少。
        const MAX_INLINE = 10
        const unreadInline = pending.slice(-MAX_INLINE)

        return {
          ok: result.ok,
          sent,
          sentCount: sent.filter((one) => one.ok).length,
          failedCount: sent.filter((one) => !one.ok).length,
          // 只在真有未读时才带这两个字段，避免每条返回都拖着空数组
          ...(pending.length > 0
            ? {
                unread: unreadInline,
                unreadCount: pending.length,
                unreadHint:
                  pending.length > MAX_INLINE
                    ? `你发消息期间对方又发来 ${pending.length} 条，这里只显示最近 ${MAX_INLINE} 条；` +
                      '用 qq_get_unread_messages 看全部，处理完用 qq_mark_read 标已读'
                    : '这是对方发来、你还没看的消息。处理完用 qq_mark_read 标已读',
              }
            : {}),
          // note 有两个来源，合并成一条：
          //   · checked.notes —— 参数被自动纠正（"参数名写成了 message"）
          //   · result.note —— 连接坏了、插件自动重连后补发成功
          // 只取前者会丢掉后者，模型就不知道"这次为什么慢了几秒"。
          ...(mergedNote !== '' ? { note: mergedNote } : {}),
          ...(result.error ? { error: result.error } : {}),
        }
      },
    },

    {
      name: 'qq_get_unread_messages',
      description:
        '查看某个 QQ 会话里还没读过的消息，以及当前已读水位。' +
        '每条带 seq（本地序号，标已读时要传它）、发送者、文本与消息段类型。',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: KEY_DESCRIPTION },
        },
        required: ['key'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            messages: { type: 'array', items: { type: 'object' } },
            watermark: { type: 'number' },
            maxSeq: { type: 'number' },
          },
        },
        render: renderJson,
      },
      async execute(args) {
        const key = String(args?.key ?? '');
        const stats = runtime.buffer.stats(key);
        return {
          // 返回「还没标已读」的全部 —— 包括已投递但模型没确认的。
        // 只返回 ready 的话，模型收到"有 N 条"再调这个会是空数组（2026-11-16 反馈）。
        messages: runtime.pendingMessages(key),
          watermark: stats.watermark,
          maxSeq: stats.maxSeq,
        };
      },
    },

    {
      name: 'qq_mark_read',
      description:
        '把某个 QQ 会话的已读水位推进到 throughSeq（只能用 qq_get_unread_messages 里看到的 seq）。' +
        '水位只能前进，且不能超过已收到的最大 seq。',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: KEY_DESCRIPTION },
          throughSeq: { type: 'number', description: '读到的本地 seq 水位。' },
        },
        required: ['key', 'throughSeq'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            watermark: { type: 'number' },
            why: { type: 'string' },
          },
        },
        render: renderJson,
      },
      async execute(args) {
        return runtime.markRead(String(args?.key ?? ''), Number(args?.throughSeq));
      },
    },

    {
      name: 'qq_wait_for_messages',
      description:
        '挂起等待某个 QQ 会话的新消息（长轮询）。' +
        '当对方明显还没说完、或者你想等他的下一句时使用，比反复查询省事。' +
        '超时不算错误，返回 timeout=true 和期间收到的消息。',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: KEY_DESCRIPTION },
          timeoutMs: { type: 'number', description: '最长等待毫秒数，默认 60000，上限 600000。' },
          minCount: { type: 'number', description: '至少等到几条才算满足，默认 1。' },
        },
        required: ['key'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            timeout: { type: 'boolean' },
            messages: { type: 'array', items: { type: 'object' } },
          },
        },
        render: renderJson,
      },
      async execute(args) {
        return runtime.waitForMessages(String(args?.key ?? ''), {
          timeoutMs: Number(args?.timeoutMs) || 60000,
          minCount: Number(args?.minCount) || 1,
        });
      },
    },

    {
      name: 'qq_social_state',
      description:
        '查看 QQ 伴侣插件与某个会话的当前状态：是否连上协议端、是否观察模式、' +
        '当前唤醒配置、缓冲里有多少未读、已读水位。排查"它怎么不理我"时先调这个。',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: KEY_DESCRIPTION },
        },
        required: ['key'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            selfId: { type: 'string' },
            connected: { type: 'boolean' },
            observedOnly: { type: 'boolean' },
            wake: { type: 'object' },
            buffer: { type: 'object' },
          },
        },
        render: renderJson,
      },
      async execute(args) {
        return runtime.summary(String(args?.key ?? ''));
      },
    },

    {
      name: 'qq_send_image',
      description:
        '在 QQ 里发一张本地图片（png/jpg/jpeg/gif/webp/bmp）。' +
        'imagePath 传本地绝对路径，会以 base64 内联发送（不需要先上传）。' +
        '可选 caption 作为同一气泡的配文。单张上限 3 MiB。',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: KEY_DESCRIPTION },
          imagePath: {
            type: 'string',
            description: '本地图片的绝对路径。接收到的图片会落在状态目录的 images/ 下。',
          },
          caption: {
            type: 'string',
            description: '可选：同一气泡的配文（一句完整的话，别太长）。',
          },
        },
        required: ['key', 'imagePath'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            messageId: { type: 'number' },
            bytes: { type: 'number' },
            error: { type: 'string' },
          },
        },
        render: renderJson,
      },
      async execute(args) {
        const key = String(args?.key ?? '');
        const matched = /^(group|private):(\d+)$/.exec(key);
        if (!matched) return { ok: false, error: `key 形状不合法：${key}` };
        if (!runtime.endpoint) return { ok: false, error: '协议端点未就绪' };
        const result = await sendImage({
          baseUrl: runtime.endpoint.baseUrl,
          token: runtime.endpoint.token,
          kind: matched[1],
          target: matched[2],
          imagePath: String(args?.imagePath ?? ''),
          caption: String(args?.caption ?? ''),
        });
        // 聊天日志要有来有回：图片也记一笔，"发了张图"同样是要复盘的信息。
        runtime.logOutgoing(key, result, '图片');
        // ⚠️ 成功时**不要**带 error 字段。
        //
        // 这里踩过一个连环坑：一开始返回 `error: undefined` —— 过不了 DSH 的
        // lossless JSON 校验（undefined 键会被 JSON.stringify 丢掉）；
        // 改成 `error: null` 之后又过不了 schema 校验，因为下面 properties 里
        // 写的是 `type: 'string'`，报 `"value.error" must be a string`。
        // 正确做法是**失败时才带这个字段**：schema 里没有 required，缺省合法。
        return result.error ? result : { ok: result.ok, messageId: result.messageId, bytes: result.bytes };
      },
    },

    {
      name: 'qq_send_voice',
      description:
        '在 QQ 里发一条语音。voicePath 传本地音频绝对路径（mp3/wav/ogg/amr/m4a/aac/flac 都行，' +
        'SnowLuma 会自动转成 QQ 的 silk 格式）。' +
        '**和发图片/发文件不同：这个不能带配文** —— 想同时说句话，发完语音再单独调 qq_send_message。' +
        '文件必须在 SnowLuma 所在的那台机器上。单条上限 20 MiB。',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: KEY_DESCRIPTION },
          voicePath: {
            type: 'string',
            description: '本地音频文件的绝对路径。',
          },
        },
        required: ['key', 'voicePath'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            messageId: { type: 'number' },
            bytes: { type: 'number' },
            error: { type: 'string' },
          },
        },
        render: renderJson,
      },
      async execute(args) {
        const key = String(args?.key ?? '');
        const matched = /^(group|private):(\d+)$/.exec(key);
        if (!matched) return { ok: false, error: `key 形状不合法：${key}` };
        if (!runtime.endpoint) return { ok: false, error: '协议端点未就绪' };
        const result = await sendVoice({
          baseUrl: runtime.endpoint.baseUrl,
          token: runtime.endpoint.token,
          kind: matched[1],
          target: matched[2],
          voicePath: String(args?.voicePath ?? ''),
        });
        runtime.logOutgoing(key, result, '语音');
        // 成功时不带 error 字段（理由见 qq_send_image 的注释）。
        return result.error ? result : { ok: result.ok, messageId: result.messageId, bytes: result.bytes };
      },
    },

    {
      name: 'qq_send_file',
      description:
        '在 QQ 里发一个文件（不是图片，是"上传文件并发送"）。' +
        'filePath 传本地绝对路径，name 可指定对方看到的文件名（默认用原文件名）。' +
        '注意：这个动作**不能带配文** —— 想附一句话，发完文件后再单独调 qq_send_message。' +
        '视频走这里对方收到的是「文件」，点开才能播，不是点一下就播的视频消息。',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: KEY_DESCRIPTION },
          filePath: {
            type: 'string',
            description: '本地文件的绝对路径（D:\\path\\file.mp4）。文件必须在 DSH 这台机器上、且 SnowLuma 能读到。',
          },
          name: {
            type: 'string',
            description: '可选：对方看到的文件名，比如 "成品.mp4"。不传就用原文件名。',
          },
        },
        required: ['key', 'filePath'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            fileId: { type: 'string' },
            bytes: { type: 'number' },
            error: { type: 'string' },
          },
        },
        render: renderJson,
      },
      async execute(args) {
        const key = String(args?.key ?? '');
        const matched = /^(group|private):(\d+)$/.exec(key);
        if (!matched) return { ok: false, error: `key 形状不合法：${key}` };
        if (!runtime.endpoint) return { ok: false, error: '协议端点未就绪' };
        const result = await uploadPrivateFile({
          baseUrl: runtime.endpoint.baseUrl,
          token: runtime.endpoint.token,
          kind: matched[1],
          target: matched[2],
          filePath: String(args?.filePath ?? ''),
          name: String(args?.name ?? ''),
        });
        runtime.logOutgoingFile(key, result);
        return result.error ? result : { ok: result.ok, fileId: result.fileId, bytes: result.bytes };
      },
    },

    {
      name: 'qq_chat_log_path',
      description:
        '告诉你 QQ 聊天记录存在哪个文件（收到的每条、发出的每条都记在里面，带时间戳和 message_id）。' +
        '想回查某段对话、或者确认某条消息到底有没有收发出去，就拿到 file 路径去读它。',
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: '可选：QQ 会话标识。不传就用当前绑定的第一个会话。',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            key: { type: 'string' },
            root: { type: 'string', description: '所有会话日志的根目录' },
            dir: { type: 'string', description: '这个会话的日志目录' },
            file: { type: 'string', description: '今天的日志文件（完整路径）' },
            day: { type: 'string' },
            exists: { type: 'boolean', description: '今天的文件是不是已经存在了' },
          },
        },
        render: renderJson,
      },
      async execute(args) {
        const key =
          String(args?.key ?? '').trim() || String(runtime.config.bindings?.[0]?.key ?? '').trim();
        if (key === '') {
          // 没绑定任何会话时也要给个完整形状：字段全给，别留 undefined
          // （DSH 对工具返回值有无损 JSON 校验，undefined 键会被拒）。
          return { ok: false, key: '', root: '', dir: '', file: '', day: '', exists: false };
        }
        const info = runtime.chatLogPath(key);
        return { ok: true, key, ...info };
      },
    },
    {
      name: 'qq_set_next_wake',
      description:
        '自己决定下次什么时候再主动来找老大。' +
        '▸ 什么时候用：你被主动唤醒后，发现老大明显在忙、没空理你（他上一条消息在说忙、' +
        '或者你说话后他没回），就把下次苏醒推迟到更合适的时间，别按固定间隔又来打扰。' +
        '▸ 只生效一次：到那个时间醒来之后，自动恢复正常的固定间隔，除非你再调一次。' +
        '▸ 上限 12 小时（720 分钟），超了按 720 算。' +
        '▸ 老大中途主动说话时，这个设定自动作废（他回来了，就不用等了）。' +
        '▸ 只在私聊、且配了绑定的会话上有效；不调用就是按设置里的固定间隔走。',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: KEY_DESCRIPTION },
          minutes: {
            type: 'number',
            description: '多少分钟后再来。1 ~ 720（12 小时）。填 90 就是 90 分钟后。',
          },
          reason: {
            type: 'string',
            description: '一句话说明为什么推后（如"老大说在开会"），只进日志方便回查。',
          },
        },
        required: ['minutes'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            why: { type: 'string' },
            nextAt: { type: 'number' },
            nextInMinutes: { type: 'number' },
            reason: { type: 'string' },
          },
        },
        render: renderJson,
      },
      async execute(args) {
        // key 可省略（只有 1 个绑定时用不着填），reason 可省略。
        return runtime.setNextWake(
          String(args?.key ?? '').trim(),
          Number(args?.minutes),
          String(args?.reason ?? '').trim(),
        );
      },
    },
    // qq_end_conversation 已删除（2026-11-19 用户拍板）：
    // 主动苏醒的排期现在由 session/event 的 turn/end 自动重排 —— 每轮对话
    // 结束必然发生一次，不需要 Agent 记得调。留着一个"永远不会被触发所以
    // 看不出对错"的工具，比删掉更危险。
    //
    // 注意 qq_set_next_wake 和它不是一回事：那个是"从现在起再算一遍固定间隔"
    // （turn/end 已经代劳），这个是"指定一个具体时间点"（turn/end 给不了）。
  ];
}
