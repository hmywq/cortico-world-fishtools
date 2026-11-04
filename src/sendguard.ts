/**
 * sendguard.ts —— **发送前硬校验**（2026-10-30 串区事故应急）
 *
 * 事故实录（toolcalls.jsonl）：
 *   `{"to": null, "text": "说不了什么…</text>\n<parameter name="to">group:915679169</parameter>\n"}`
 * 也就是 provider 的工具调用解析崩了：**`to` 变 null、群号被吞进 text**，
 * 结果她私聊说的内容被发进了群（23:14 她自己发现并说了这件事）。
 *
 * 三条**硬拦截**（不是告警，宁可这条不发，也不能串区）：
 *   ① `to` 必须是 `private:<QQ>` / `group:<群号>`，**null/空/猜的一律拒**；
 *   ② `text` 出现协议标签（`</text>` `<parameter` `<invoke` `<antml` `DSML`）→ 截到第一个标签之前；
 *   ③ `text` 里出现 `private:/group:` 且与 `to` 不一致 → 拒（这就是串区的直接来源）。
 *
 * 纯函数、零依赖：既能给发送路径用，也能当工具给她"发之前先过一遍"。
 */

export type GuardResult = {
  ok: boolean;
  /** 清洗后的收件人（ok=true 时有效） */
  to: string;
  /** 清洗后的正文（ok=true 时有效） */
  text: string;
  /** 拒绝原因（ok=false 时给） */
  reason?: 'bad-to' | 'empty-text' | 'addr-mismatch' | 'no-to';
  /** 给人看的一句话（可直接进回执/日志） */
  message: string;
};

const ADDR_IN_TEXT = /(?:private|group):\d+/i;
const PROTO_TAG = /<\/?(?:text|parameter|invoke|antml|DSML)[^>]*>?/i;
const VALID_TO = /^(?:private|group):\d+$/;

/** text 里如果混进了第二个地址（且不是 to），返回它 —— 用来判"串区"。 */
export function foreignAddrIn(text: string, to: string): string {
  const m = ADDR_IN_TEXT.exec(String(text || ''));
  if (!m) return '';
  return m[0].toLowerCase() === String(to || '').trim().toLowerCase() ? '' : m[0];
}

/** 砍掉脏尾巴：从第一个协议标签起全砍。 */
export function stripProtoJunk(text: string): { text: string; cut: boolean } {
  const s = String(text || '');
  const m = PROTO_TAG.exec(s);
  if (!m || m.index === undefined) return { text: s, cut: false };
  return { text: s.slice(0, m.index).trim(), cut: true };
}

/**
 * 发送前硬校验。**调用点必须在真正 fetch/发送之前**，返回 ok=false 就不要发。
 * @param to  模型给的收件人（可能是 null/undefined/空串/带空白）
 * @param text 模型给的正文（可能带脏尾巴）
 */
export function guardSend(to: unknown, text: unknown): GuardResult {
  const rawTo = String(to ?? '').trim();
  const rawText = String(text ?? '');
  if (!rawTo) {
    return { ok: false, to: '', text: '', reason: 'no-to', message: '收件人丢了（to 是空的），这条没发出去 —— 重试一次，把 to 写清楚。' };
  }
  if (!VALID_TO.test(rawTo)) {
    return { ok: false, to: rawTo, text: '', reason: 'bad-to', message: `收件人不合法（to=${rawTo}），这条没发出去 —— 应该是 private:<QQ号> 或 group:<群号>。` };
  }
  const stripped = stripProtoJunk(rawText);
  const body = stripped.text;
  if (!body) {
    return { ok: false, to: rawTo, text: '', reason: 'empty-text', message: '正文被协议残渣吃空了，这条没发出去 —— 重写一句再发。' };
  }
  const foreign = foreignAddrIn(body, rawTo);
  if (foreign) {
    return {
      ok: false,
      to: rawTo,
      text: body,
      reason: 'addr-mismatch',
      message: `正文里出现了另一个收件人（${foreign}）而 to=${rawTo} —— 这就是串区，这条没发出去。`,
    };
  }
  return { ok: true, to: rawTo, text: body, message: stripped.cut ? '（正文里的协议残渣已砍掉）' : '' };
}
