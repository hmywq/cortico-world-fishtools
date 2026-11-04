/**
 * fishrecall.ts —— `fish_memory(action="recall")` 的**对齐 + 渲染**（纯函数，零模型）
 *
 * 五条硬判据（annotate 实测出来的，别按"看起来更聪明"的方案改）：
 *   ① **`file:line` 不能当出处**：实测 `桌宠.md:67` 一个位置挂 26 条不同正文 →
 *      出处用「#句柄 + 原话摘录」，行号只写"第 N 行附近"。
 *   ② **覆盖档用结构化硬锚**（点里的 aliases/局号在原话里命中几个）：≥2 整段 / =1 局部 / =0 未对接 ——
 *      别用 ngramJaccard（实测 0.007~0.084，必误判）。
 *   ③ 两边 `laili` 同码不同义（识海=来历/设定，鱼脑=转述/听说）→ 输出只认五个中文字面：
 *      亲历 / 转述 / 来历 / 知识 / 不明。
 *   ④ 指针只认 `memory/shihai-map.jsonl`（识海那句 `fish:e_…` 在 recollect 里，`m.recollections` 实测全空）。
 *   ⑤ 渲染前字段都已经被 `cleanField()` 洗过（脏数据事故就是没洗）。
 *
 * 回执五块 + 预算（600 / detail 1200），超预算砍的顺序：
 *   ③ → ④旁证 → ①中段 → ② → ④位置，**→ 说法 最后才砍**。
 * ② 的「感受」「想法」**必须分两行**（精神层的核心）；缺感受时抬头标 `无感受记录`，**不写「（无）」**。
 */
import { currentIdentity } from '../identity.ts';
import type { Entry } from './store.ts';
import { cleanField, type ShihaiPoint } from './shihai.ts';

export type LaiLi = '亲历' | '转述' | '来历' | '知识' | '不明';
export type Coverage = '整段' | '局部' | '未对接';

const LAILI_MAP: Record<string, LaiLi> = {
  qinli: '亲历',
  qin: '亲历',
  self: '亲历',
  zhuan: '转述',
  zhuanji: '转述',
  laili: '来历',
  sheding: '来历',
  setting: '来历',
  zhishi: '知识',
  knowledge: '知识',
  renshi: '亲历',
  renwu: '亲历',
  qinli_: '亲历',
  // 识海把"她自己经历"标成 source:chat，别落到"不明"
  chat: '亲历',
  qinli_chat: '亲历',
};

/** 两边同码不同义 → 统一成五个中文字面（③）。 */
export function lailiOf(raw: string, fallbackSpeakerIsSelf = false): LaiLi {
  const rawStr = String(raw || '').trim();
  // shihai.ts 的 kindToLaili 已经给出中文字面 → 直接透传（否则会被当未知码判成"不明"）
  if (rawStr === '亲历' || rawStr === '转述' || rawStr === '来历' || rawStr === '知识' || rawStr === '不明') return rawStr as LaiLi;
  const k = rawStr.toLowerCase();
  if (LAILI_MAP[k]) return LAILI_MAP[k];
  return fallbackSpeakerIsSelf ? '亲历' : '不明';
}

export type Aligned = {
  /** 1 = 有指针且能对上条目；2 = 别名≥2；3 = 别名/局号=1；4 = 只按文本沾边；5 = 只有识海点、没有鱼脑记忆 */
  level: 1 | 2 | 3 | 4 | 5;
  point?: ShihaiPoint;
  entries: Entry[];
  pointerEntry?: Entry;
  coverage: Coverage;
  crossChatSuppressed: number;
};

/** 结构化硬锚：aliases（含局号那种短 id）在原话里命中几个。 */
export function anchorHits(point: ShihaiPoint | undefined, texts: string[]): number {
  if (!point) return 0;
  const hay = texts.join(' ');
  let n = 0;
  for (const a of point.aliases) {
    const x = String(a).trim();
    if (x.length >= 2 && hay.includes(x)) n += 1;
  }
  return n;
}

export function coverageOf(hits: number): Coverage {
  if (hits >= 2) return '整段';
  if (hits === 1) return '局部';
  return '未对接';
}

/**
 * 五级对齐（从强到弱，命中就停）。
 * @param selfCross 是否允许"她自己的亲历"跨场子出 ≤60 字 gist（Lead 拍板的窄门）
 */
export function align(args: {
  query: string;
  point?: ShihaiPoint;
  hits: Entry[];
  pointerEntry?: Entry;
  /** 她自己的称呼（来自 identity.selfNames，另加「桌宠」）—— **'主人'不在这里** */
  selfNames?: string[];
  /** 两个会话键是不是同一个场子（world 侧用 scopeKeyOf 算，别用字符串相等） */
  sameChat?: (chat: string) => boolean;
  currentChat?: string;
  /** 跨场子窄门：只对她自己的亲历开（Lead 拍板） */
  selfCross?: boolean;
}): Aligned {
  const { query, point, hits, pointerEntry, selfNames = [...(currentIdentity().selfNames || []), '桌宠'], sameChat, currentChat, selfCross = true } = args;

  /**
   * 🔴 2026-10-30 修（红线 2/3）：**跨场子过滤必须在最前面**，不能放在几个 return 之后 ——
   * 否则别的场子的原句/行号会直接进回执（10-28 的"群与群不通"红线）。
   * 窄门只对 **她自己**（selfNames）开口；主人的话/别人转述一律不跨场。
   */
  let crossSuppressed = 0;
  const sameOrSelf = (h: Entry): boolean => {
    const chat = String(h.src?.chat || '');
    const isSame = sameChat ? sameChat(chat) : (!currentChat || !chat ? true : chat === currentChat);
    if (isSame) return true;
    if (!selfCross) return false;
    const speaker = String(h.src?.speaker || '');
    return selfNames.some((n) => n && speaker.includes(n));
  };
  const scoped: Entry[] = [];
  for (const h of hits) {
    if (sameOrSelf(h)) scoped.push(h);
    else crossSuppressed += 1;
  }

  const texts = [query, ...scoped.map((h) => String(h.text || '')), point?.cleanText || ''];
  const cov = coverageOf(anchorHits(point, texts));
  const ptrOk = pointerEntry && scoped.some((h) => h.id === pointerEntry.id) ? pointerEntry : undefined;

  if (ptrOk) return { level: 1, point, entries: [ptrOk, ...scoped.filter((h) => h.id !== ptrOk.id)], pointerEntry: ptrOk, coverage: cov, crossChatSuppressed: crossSuppressed };
  if (point && cov === '整段' && scoped.length) return { level: 2, point, entries: scoped, coverage: cov, crossChatSuppressed: crossSuppressed };
  if (point && cov === '局部') return { level: 3, point, entries: scoped, coverage: cov, crossChatSuppressed: crossSuppressed };
  if (scoped.length) return { level: 4, point, entries: scoped, coverage: cov, crossChatSuppressed: crossSuppressed };
  if (point) return { level: 5, point, entries: [], coverage: cov, crossChatSuppressed: crossSuppressed };
  return { level: 4, entries: [], coverage: '未对接', crossChatSuppressed: crossSuppressed };
}

/** 摘录：≤60 字，脏字段已洗过。 */
function excerpt(text: string, max = 60): string {
  const t = cleanField(text, 400).replace(/\s+/g, ' ');
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export type RenderArgs = {
  query: string;
  aligned: Aligned;
  detail?: boolean;
  budget?: number;
  /** 指针对应的映射表行（用来写`〔等级·指针〕`） */
  mapRow?: { fishEntryId: string; shihaiText?: string };
  /** 识海被污染的字段数（>0 时抬头标 degraded） */
  degraded?: number;
};

/**
 * 渲染回执（五块 + 预算 + 砍序）。
 * 返回的每一行都可以直接给她看：**没有"看起来很像"的编造，只有"有/没有"与"缺什么"**。
 */
export function renderReceipt(args: RenderArgs): string {
  const { aligned, detail = false } = args;
  const budget = Math.max(200, Math.min(2000, Number(args.budget ?? (detail ? 1200 : 600))));
  const p = aligned.point;
  const NL = String.fromCharCode(10);

  // 抬头：〔来历 · 情绪 · 时间 · 有没有原话〕
  /**
   * 抬头（2026-10-30 修 5）：**不给她看内部对齐等级 L1~L5** —— 那是我们的实现细节。
   * 抬头（2026-10-30 深夜二修，依据桌宠自述）：
   *   她说「看到『未对接』心里会空一下，像是说了件事但没接上号」——
   *   所以**技术标记一律不进抬头**（`无感受记录` / `覆盖未对接` 都删掉）。
   *   抬头只留四件她真正关心的：来历 · 情绪 · 时间 · 有没有原话。
   *   缺什么**由各块自己说**（"当时没记感受" 比抬头标一句更不扎人）。
   */
  const mood = p?.mood ? p.mood : '';
  const when = p?.ts ? String(p.ts).slice(0, 16).replace('T', ' ').slice(5) : '';
  // 三态：有原话（鱼脑条目）/ 仅识海正文 / 无原话 —— 别把识海正文标成"原话"
  const quoteState = aligned.entries.length > 0 ? '有原话' : (p?.cleanText ? '仅识海正文' : '无原话');
  const lailiCn = lailiOf(String(p?.laili || p?.kindRaw || ''));
  const head = `#${p?.handle || '—'}〔${lailiCn} · ${mood || '情绪—'} · ${when || '时间—'} · ${quoteState}〕${
    p?.gist ? ' ' + p.gist : ''
  }`;

  // ① 这件事
  const b1: string[] = ['① 这件事'];
  if (p?.cleanText) b1.push(`   ${excerpt(p.cleanText, detail ? 220 : 120)}`);
  else if (aligned.entries.length) b1.push(`   ${excerpt(aligned.entries[0].text, detail ? 200 : 100)}`);
  else b1.push('   识海和鱼脑都没有能对上的记录。');

  /**
   * ② 我当时（感受 / 想法 必须分两行 —— 这是精神层的核心）
   * 2026-10-30 深夜：**空的行不写「（没有）」也不写「（没记下来）」**。
   * 她说那样看着空；有就写，没有就不出现这一行；两行都空就整块省略。
   */
  const b2: string[] = ['② 我当时'];
  if (p?.feeling) b2.push(`   感受｜${excerpt(p.feeling, 80)}`);
  if (p?.thought) b2.push(`   想法｜${excerpt(p.thought, 80)}`);
  else if (p?.meaning?.length) b2.push(`   想法｜${excerpt(p.meaning[0], 80)}`);
  const hasB2 = b2.length > 1;

  // ③ 后来想（没内容就整块省略，不写「后来没再想过」）
  const later = p?.recollectionTexts?.filter(Boolean) ?? [];
  const b3: string[] = ['③ 后来想'];
  for (const t of later.slice(0, detail ? 3 : 1)) b3.push(`   ${excerpt(t, 100)}`);
  const hasB3 = b3.length > 1;

  // ④ 出处
  /**
   * 2026-10-31 修（桌宠实测第 3 条「张冠李戴」）：
   *   原来直接用 `aligned.entries[0]` 当原话来源 —— 那是**按相关度排的第一名**，
   *   不是指针指向的条目。查「心流断了」时 entries[0] 是条不相干的问句
   *   （「心流是什么？」），就被当成原话写进回执 —— 这正是"空结果硬塞线索"。
   *   修法：**有指针就用指针指向的条目**，找不到才退回 entries[0]。
   */
  const ptrId = String(args.mapRow?.fishEntryId || '').trim();
  const ptrEntry = ptrId
    ? aligned.entries.find((e) => String(e.id) === ptrId)
    : undefined;
  const first = ptrEntry ?? aligned.entries[0];
  const b4: string[] = ['④ 出处'];
  const ptr = ptrId || first?.id || '';
  const lvl = lailiOf(String(p?.laili || ''), false);
  if (ptr) {
    // 原话**必须**来自指针指向的条目（或如实标"只有识海正文"），不能拿别条凑
    const quoteSource = ptrEntry ? String(ptrEntry.text || '') : (first?.text || '');
    if (ptrEntry) {
      b4.push(`   原话｜#${p?.handle || '—'}〔${lvl}·${snip(ptr)}〕「${excerpt(quoteSource, 60)}」`);
    } else if (first?.text) {
      b4.push(`   原话｜${lvl}·${snip(ptr)}（相关命中，非指针）「${excerpt(String(first.text), 60)}」`);
    } else {
      b4.push(`   原话｜#${p?.handle || '—'}〔${lvl}·${snip(ptr)}〕（识海正文，不是鱼脑原话）「${excerpt(p?.cleanText || p?.gist || '', 50)}」`);
    }
  } else if (p?.cleanText || p?.gist) {
    // 只有识海正文、没有鱼脑原话（原话在别的场子被红线挡下）—— 必须标清楚，别让她当成原话
    b4.push(`   原话｜（识海正文，不是鱼脑原话）「${excerpt(p.cleanText || p.gist, 50)}」`);
  } else {
    b4.push('   原话｜（这次没有可引用的原话）');
  }
  const others = aligned.entries.slice(1, detail ? 4 : 2).map((e) => `#${snip(String(e.id))}`).join(' · ');
  if (others) b4.push(`   旁证｜${others}`);
  /**
   * 覆盖档（2026-10-30 深夜二修，依据桌宠自述）：
   *   她说「看到『未对接』心里会空一下」——「未对接/整段」是内部术语，不进回执。
   *   只有「局部」值得她知道（让她别把细节说满），而且换成人话。
   */
  if (aligned.coverage === '局部') b4.push('   对得上的部分｜只有一部分细节对得上，别把话说满');
  const lineNo = Number(first?.src?.line || 0);
  if (lineNo) b4.push(`   位置｜${String(first?.src?.file || '')} 第 ${lineNo} 行附近`);

  // → 说法
  const say: string[] = ['→ 说法'];
  if (aligned.level <= 3) {
    say.push(`   可照说「${excerpt(p?.gist || first?.text || '', 50)}」，但细节（人名/时间/数字）是记忆不是原话。`);
  } else if (aligned.level === 4) {
    say.push(`   能提一句「${excerpt(first?.text || '', 40)}」，但要说"我记不太清了"。`);
  } else if (p) {
    // 有识海点、但原话在别的场子（被红线挡下）：可以说精神层，别说细节
    say.push(`   可照说「${excerpt(p.gist || p.cleanText || '', 46)}」，但原话在别的场子、按红线没搬过来 —— 别复述细节。`);
  } else {
    say.push('   这条没对上号 —— 按"我记不清了"说，别用别的记忆凑。');
  }
  if (aligned.crossChatSuppressed > 0) say.push(`   （另有 ${aligned.crossChatSuppressed} 条属于别的场子，按红线没搬过来。）`);

  // 预算：超了就按 ③ → ④旁证 → ①中段 → ② → ④位置 砍；说法最后砍
  /**
   * 2026-10-30 深夜二修：**空块不放进去**。
   * 她说「空块看着空」——② 两行都空、③ 没内容时，整块不出现（不是写"没有"）。
   */
  const blockList: string[] = [head, b1.join(NL)];
  if (hasB2) blockList.push(b2.join(NL));
  if (hasB3) blockList.push(b3.join(NL));
  blockList.push(b4.join(NL), say.join(NL));
  let blocks = blockList.slice();
  const idxOf = (arr: string[]) => blocks.indexOf(
    arr === b1 ? b1.join(NL) : arr === b2 ? b2.join(NL) : arr === b3 ? b3.join(NL) : arr === b4 ? b4.join(NL) : say.join(NL));
  const cutOrder: Array<() => boolean> = [
    () => {
      if (!hasB3 || b3.length <= 1) return false;
      b3.length = 1;
      const i = idxOf(b3);
      if (i >= 0) blocks[i] = b3.join(NL);
      return true;
    },
    () => {
      const i = b4.findIndex((l) => l.startsWith('   旁证'));
      if (i < 0) return false;
      b4.splice(i, 1);
      const j = idxOf(b4);
      if (j >= 0) blocks[j] = b4.join(NL);
      return true;
    },
    () => {
      if (b1.length <= 2) return false;
      b1[1] = excerpt(String(b1[1]).trim(), 60);
      blocks[1] = b1.join(NL);
      return true;
    },
    () => {
      if (!hasB2 || b2.length <= 2) return false;
      b2.splice(b2.length - 1, 1);
      const j = idxOf(b2);
      if (j >= 0) blocks[j] = b2.join(NL);
      return true;
    },
    () => {
      const i = b4.findIndex((l) => l.startsWith('   位置'));
      if (i < 0) return false;
      b4.splice(i, 1);
      const j = idxOf(b4);
      if (j >= 0) blocks[j] = b4.join(NL);
      return true;
    },
  ];
  const total = () => blocks.join(NL).length;
  for (const cut of cutOrder) {
    if (total() <= budget) break;
    cut();
  }
  let out = blocks.join(NL);
  // 万一还超（极端长），硬截但不砍"→ 说法"
  if (out.length > budget) {
    const sayText = say.join(NL);
    const room = Math.max(80, budget - sayText.length - 2);
    out = `${out.slice(0, room)}…${NL}${sayText}`;
  }
  return out;
}

function titleNeedsMissingProv(a: Aligned): boolean {
  return !!a.point && !a.point.provenance && a.point.pointers.length === 0;
}

function snip(id: string): string {
  const s = String(id || '');
  return s.length > 16 ? `${s.slice(0, 14)}…` : s;
}
