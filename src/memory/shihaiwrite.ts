/**
 * shihaiwrite.ts —— 识海（shihai）**写操作**封装，供 fish_* 工具调用。
 *
 * 为什么单开一个写口：识海的 journal 现在只有 `shihaistore.ts` 一个读写口，
 * 读在 `shihai.ts`（loadPoints），写就收在这里 —— fish_* 工具不直接碰 Store 细节，
 * 也把"写之前该守的纪律"压在一处。
 *
 * 硬纪律（写操作最容易犯的错，都在这里兜住）：
 *   ① 原文不可改 —— text 写进去就锁死，任何函数都不许改已写点的 text；
 *      看法变了只能 appendMeaning 追加意义层。
 *   ② 不静默降级 —— store 为空 / resolve 失败 / remember 抛错 → 返回 {error}，绝不返回假成功。
 *   ③ 写前清洗协议残渣 —— text 里的 </param> / </text> / DSML / <parameter 是模型工具调用
 *      被解析坏时漏进来的尾巴，要砍掉残渣及其之后的部分；整段都是残渣就拒绝写入。
 *   ④ provenance 只认 fish:e_xxx 纯串 —— 混了别的或残渣，收敛成第一个 fish: 指针，没有就置空。
 */
import { join, resolve } from 'node:path';
import { readEntriesSnapshot, transactEntries } from './txn.ts';
import { Store, isBasis, isKind } from './shihaistore.ts';
import { LINK_STRENGTH } from './shihaitypes.ts';
import type { AttentionConfig } from './shihaistore.ts';
import type { LinkBasis, Memory, MemoryKind } from './shihaitypes.ts';
import { handleOf } from './handle.ts';

/** 协议残渣：模型工具调用被解析坏时漏进字段的尾巴。 */
const RESIDUE_RE = /<\/param>|<\/text>|DSML|<parameter/i;
/** 鱼脑指针：fish:e_xxx。 */
const FISH_PTR_RE = /fish:(e_[A-Za-z0-9_\u4e00-\u9fff]{4,})/;

/** 默认锚（对齐 SHIHAI_DEFAULTS.anchors 的「活下去 / 安心 / 好奇」）。 */
const DEFAULT_ANCHORS: readonly string[] = ['活下去', '安心', '好奇'];

/** 写口用的 cfg：remember() 要取 cfg().anchors 当默认锚，这里给一份真的。 */
const makeCfg = (): AttentionConfig => ({ capacity: 5, floor: 0.15, anchors: DEFAULT_ANCHORS, mode: 'time' });

export type WritePointInput = {
  kind: MemoryKind;
  /** 明确声明"没有原话出处"（她的感受/想法/知识）。不传且没有 provenance = 拒写。 */
  noSource?: boolean;
  text: string;
  gist?: string;
  aliases?: string[];
  mood?: string;
  feeling?: string;
  thought?: string;
  provenance?: string;
};

export type WriteResult = { handle: string; gist: string } | { error: string };

/** 严格清洗正文：残渣只能在尾部，砍掉残渣及其之后；整段是残渣就拒绝。 */
function cleanText(raw: unknown): { text: string } | { error: string } {
  const s = String(raw ?? '').trim();
  if (!s) return { error: '正文为空' };
  const cut = s.search(RESIDUE_RE);
  if (cut < 0) return { text: s };
  if (cut === 0) return { error: '正文以协议残渣开头，拒绝写入' };
  const text = s.slice(0, cut).trim();
  if (!text) return { error: '正文清洗后为空，拒绝写入' };
  return { text };
}

/** 宽松清洗（gist / feeling / thought / mood / aliases）：砍掉尾部残渣；整段是残渣就当没写。 */
function cleanLoose(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const cut = s.search(RESIDUE_RE);
  if (cut === 0) return '';
  return (cut > 0 ? s.slice(0, cut) : s).trim();
}

/** provenance 只认 fish:e_xxx 纯串；否则收敛成第一个 fish: 指针，没有就置空。 */
function cleanProvenance(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^fish:e_[A-Za-z0-9_\u4e00-\u9fff]{4,}$/.test(s)) return s;
  const m = s.match(FISH_PTR_RE);
  return m ? `fish:${m[1]}` : '';
}

/** 按 #句柄 / id 解析成一条活点；失败给 error，不静默。 */
function resolveId(store: Store, ref: string): { id: string; m: Memory } | { error: string } {
  const r = String(ref ?? '').trim();
  if (!r) return { error: 'ref 为空' };
  let m: Memory | undefined;
  try {
    m = store.resolve(r);
  } catch {
    return { error: `resolve 失败: ${r}` };
  }
  if (!m) return { error: `找不到点: ${r}` };
  return { id: m.id, m };
}

/**
 * 打开识海 store 并 load()。
 * @param shihaiDir 含 profiles 的识海目录（Coo 数据目录下的 `data/shihai`）
 * @returns Store；缺 journal 时只加载空状态，实际写入统一走事务；加载失败返回 null。
 */
export function openShihaiStore(shihaiDir: string): Store | null {
  const base = String(shihaiDir ?? '').trim();
  if (!base) return null;
  const dataDir = join(base, 'profiles');
  const subdir = 'default';
  try {
    const store = new Store(
      dataDir,
      () => new Date().toISOString(),
      // 注意：shihai.ts 读侧用 () => ({}) as never —— 那只读，remember 不会碰 cfg。
      // 这里是写口，remember() 要读 cfg().anchors，必须给真 cfg，否则 writePoint 必抛错。
      makeCfg,
      { subdir },
    );
    store.load();
    return store;
  } catch {
    return null;
  }
}

/**
 * 写一个新点。text 只做写前清洗，写进去就锁死（看法变了只能 appendMeaning）。
 * @returns 新点的 handle + gist；失败给 {error}。
 */
/* ── 指针闸（2026-11-03 主人：不许靠自觉，没指针就写不进去）─────────────
 * 校验顺序：精确命中 → 唯一前缀补全 → 拒写并进「待补指针」队列。
 * 全部同步、无网络、毫秒级；失败必留痕，不静默通过。
 */
/** Private cache binds both explicit source path and fresh byte revision. */
type Idx = { ids: Set<string>; byHandle: Map<string, string>; byFileLine: Map<string, string> };
let indexCache: { file: string; revision: string; index: Idx } | null = null;
function loadIdx(memoryRoot: string): Idx {
  if (!memoryRoot.trim()) throw Error('MEMORY_SOURCE_UNBOUND');
  const file = resolve(memoryRoot, 'entries.jsonl'), snapshot = readEntriesSnapshot(file);
  if (indexCache?.file === file && indexCache.revision === snapshot.revision) return indexCache.index;
  const out: Idx = { ids: new Set(), byHandle: new Map(), byFileLine: new Map() };
  for (const row of snapshot.entries) {
    if (row.invalid || row.hidden || typeof row.id !== 'string' || !row.id) continue;
    const id = row.id; out.ids.add(id);
    const handle = handleOf(id); if (handle) out.byHandle.set(handle.toUpperCase(), id);
    const source = row.src as { file?: string; line?: number } | undefined;
    if (typeof source?.file === 'string' && Number(source.line) > 0) out.byFileLine.set(`${source.file}:${source.line}`, id);
  }
  indexCache = { file, revision: snapshot.revision, index: out };
  return out;
}

/** 三种写法都能认：原话 id / #句柄（4 位码）/ 「文件:行号」。 */
function verifyProvenance(prov: string, memoryRoot: string): { ok: boolean; prov: string; fixed?: boolean; why?: string } {
  let raw = prov.trim().replace(/^fish:/, '');
  const idx = loadIdx(memoryRoot);
  if (!idx.ids.size) return { ok: false, prov, why: '当前原话库没有可核验的有效出处' };
  // ① #句柄 或 纯 4 位句柄
  const hm = raw.match(/^#?([0-9A-Za-z]{4})$/);
  if (hm) {
    const id = idx.byHandle.get(hm[1].toUpperCase());
    if (id) return { ok: true, prov: `fish:${id}`, fixed: true, why: `按句柄 #${hm[1].toUpperCase()} 定位到 ${id}` };
    return { ok: false, prov, why: `句柄 #${hm[1].toUpperCase()} 在记忆库里对不上（句柄是 4 位大写字母数字）` };
  }
  // ② 文件:行号（如 2026-11-04/私聊-1476831728.md:127）
  const fm = raw.match(/^(.+?\.md):(\d+)$/i);
  if (fm) {
    const file = fm[1].replace(/\\/g, '/');
    const line = Number(fm[2]);
    const direct = idx.byFileLine.get(`${file}:${line}`);
    if (direct) return { ok: true, prov: `fish:${direct}`, fixed: true, why: `按 ${file}:${line} 定位到 ${direct}` };
    const tail = idx.byFileLine.get(`${file.split('/').pop()}:${line}`);
    if (tail) return { ok: true, prov: `fish:${tail}`, fixed: true, why: `按 ${file.split('/').pop()}:${line} 定位到 ${tail}` };
    return { ok: false, prov, why: `没找到 ${file}:${line} 这一行对应的原话（行号可能不准，可用 query 回执里的 #句柄）` };
  }
  // ③ 原话 id
  if (idx.ids.has(raw)) return { ok: true, prov: `fish:${raw}` };
  const cand = [...idx.ids].filter((x) => x.startsWith(`${raw}_`));
  if (cand.length === 1) return { ok: true, prov: `fish:${cand[0]}`, fixed: true, why: `补全序号：${raw} → ${cand[0]}` };
  if (cand.length > 1) return { ok: false, prov, why: `有 ${cand.length} 个同前缀条目，不猜` };
  // ④ 差一两位时给候选（按同前缀 + 行号最近）
  const stem = raw.replace(/[_\-][0-9A-Za-z]{4}$/, '');
  const near = [...idx.ids]
    .filter((x) => x.startsWith(`${stem}_`))
    .map((x) => ({ id: x, n: Number((x.match(/([0-9]+)$/) ?? [])[1] ?? 0) }))
    .sort((a, b) => Math.abs(a.n - lineGuess(raw)) - Math.abs(b.n - lineGuess(raw)))
    .slice(0, 3);
  const tip = near.length ? `；同前缀的还有 ${near.map((x) => x.id).join(' / ')}` : '';
  return { ok: false, prov, why: `记忆库里没有这条 id${tip}` };
}

/** 从 id 尾巴取数字（用于挑最近的候选）。 */
function lineGuess(id: string): number {
  const m = id.match(/([0-9]+)$/);
  return m ? Number(m[1]) : 0;
}

/** 拒写时落进待补队列，谁都能看见、能补。 */
function queueUnpointed(memoryRoot: string, payload: Record<string, unknown>): string {
  if (!memoryRoot.trim()) return '未入队：记忆目录未绑定';
  try {
    const file = resolve(memoryRoot, 'shihai', 'pending-points.jsonl');
    const suffix = Buffer.from(JSON.stringify({ at: new Date().toISOString(), ...payload }) + '\n');
    transactEntries(file, snapshot => ({ raw: Buffer.concat([snapshot.rawBytes, snapshot.rawBytes.length && snapshot.rawBytes.at(-1) !== 10 ? Buffer.from('\n') : Buffer.alloc(0), suffix]) }));
    return '已放进待补队列';
  } catch (error) { return '未入队：待补失败（' + (error as Error).message + '）'; }
}

export function writePoint(store: Store | null, input: WritePointInput, memoryRoot = ''): WriteResult {
  if (!store) return { error: 'store 为空' };
  {
    const prov = cleanProvenance(input?.provenance);
    if (prov) {
      let v: ReturnType<typeof verifyProvenance>;
      try { v = verifyProvenance(prov, memoryRoot); }
      catch (error) { return { error: '出处核验失败：' + (error as Error).message }; }
      if (!v.ok) {
        const queued = queueUnpointed(memoryRoot, { why: v.why, provenance: prov, kind: input?.kind, text: String(input?.text ?? '').slice(0, 200) });
        return { error: `指针挂不上：${v.why}（${queued}）。补法：把真实原话 id 填进 sourceEntryId 重写，或确认没原话就加 noSource:true。` };
      }
      input = { ...input, provenance: v.prov };
    } else if (input?.noSource !== true) {
      const queued = queueUnpointed(memoryRoot, { why: '没有 provenance 也没声明 noSource', kind: input?.kind, text: String(input?.text ?? '').slice(0, 200) });
      return { error: `没有指针：要么给 sourceEntryId/provenance，要么明确 noSource:true。${queued}。` };
    }
  }
  const kind = String(input?.kind ?? '').trim().toLowerCase() as MemoryKind;
  if (!isKind(kind))
    return {
      error: `kind 只能是这五个之一：qinli(亲历) / laili(来历) / renshi(认识) / zhishi(知识) / renwu(人物)，你给的是「${String(input?.kind ?? '')}」。`,
    };

  const t = cleanText(input?.text);
  if ('error' in t) return t;

  try {
    const m = store.remember({
      kind,
      text: t.text,
      gist: cleanLoose(input?.gist) || undefined,
      aliases: (Array.isArray(input?.aliases) ? input.aliases : [])
        .map((a) => cleanLoose(a))
        .filter(Boolean)
        .slice(0, 8),
      mood: cleanLoose(input?.mood) || undefined,
      feeling: cleanLoose(input?.feeling) || undefined,
      thought: cleanLoose(input?.thought) || undefined,
      provenance: cleanProvenance(input?.provenance) || undefined,
    });
    return { handle: m.handle, gist: m.gist };
  } catch (e) {
    return { error: `remember 抛错: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** 追加意义层（看法变了只能加，不改原文）。 */
export function appendMeaning(store: Store | null, ref: string, text: string): { id: string; handle: string } | { error: string } {
  if (!store) return { error: 'store 为空' };
  const t = String(text ?? '').trim();
  if (!t) return { error: 'meaning 文本为空' };
  const r = resolveId(store, ref);
  if ('error' in r) return r;
  try {
    const m = store.addMeaning(r.id, t);
    if (!m) return { error: `addMeaning 失败: ${ref}` };
  } catch (e) {
    return { error: `addMeaning 抛错: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { id: r.id, handle: r.m.handle };
}

/** 事后补标情绪（只动情绪一格）。ref 支持 #句柄 / id。 */
export function setMoodByRef(
  store: Store | null,
  ref: string,
  mood: string,
  by: string,
  reason?: string,
): { id: string; handle: string; gist: string } | { error: string } {
  if (!store) return { error: 'store 为空' };
  const r = resolveId(store, ref);
  if ('error' in r) return r;
  try {
    const m = store.setMood(r.id, mood, by, reason);
    if (!m) return { error: `setMood 失败: ${ref}` };
    return { id: m.id, handle: m.handle, gist: m.gist };
  } catch (e) {
    return { error: `setMood 抛错: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** 连线（双向）。basis 取 LinkBasis 枚举，cred/weight 用 LINK_STRENGTH 默认值。 */
export function linkPoints(
  store: Store | null,
  fromRef: string,
  toRef: string,
  basis: string,
): { from: string; to: string; basis: LinkBasis } | { error: string } {
  if (!store) return { error: 'store 为空' };
  const b = String(basis ?? '').trim().toLowerCase() as LinkBasis;
  if (!isBasis(b)) return { error: `非法 basis: ${String(basis ?? '')}` };
  const a = resolveId(store, fromRef);
  if ('error' in a) return a;
  const z = resolveId(store, toRef);
  if ('error' in z) return z;
  if (a.id === z.id) return { error: '不能给自己连线' };
  const s = LINK_STRENGTH[b];
  try {
    const out = store.addLink(a.id, z.id, b, s.cred, s.weight);
    if (!out) return { error: `addLink 失败: ${fromRef} → ${toRef}` };
  } catch (e) {
    return { error: `addLink 抛错: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { from: a.id, to: z.id, basis: b };
}

/**
 * 遗忘 / 删除。
 * @param mode 'erase' 删除（必须带 reason，否则拒）；'fade' 淡化（固定 factor 0.35）。
 */
export function forgetPoint(
  store: Store | null,
  ref: string,
  mode: 'erase' | 'fade',
  reason?: string,
): { id: string; handle: string; mode: 'erase' | 'fade' } | { error: string } {
  if (!store) return { error: 'store 为空' };
  if (mode !== 'erase' && mode !== 'fade') return { error: `非法 mode: ${String(mode)}` };
  const r = resolveId(store, ref);
  if ('error' in r) return r;
  if (mode === 'erase') {
    if (!String(reason ?? '').trim()) return { error: 'erase 必须带 reason（为什么删）' };
    try {
      if (!store.erase(r.id)) return { error: `erase 失败: ${ref}` };
    } catch (e) {
      return { error: `erase 抛错: ${e instanceof Error ? e.message : String(e)}` };
    }
    return { id: r.id, handle: r.m.handle, mode: 'erase' };
  }
  // fade
  try {
    const m = store.fade(r.id, 0.35);
    if (!m) return { error: `fade 失败: ${ref}` };
  } catch (e) {
    return { error: `fade 抛错: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { id: r.id, handle: r.m.handle, mode: 'fade' };
}

/**
 * 事后回填指针：往识海点的 recollect 里补一条 `fish:<id>`。
 * 为什么走 recollect 不写 provenance：识海原文/provenance 写进去就锁死，
 * 事后补指针只能追加「回忆」（recollect）—— 读侧 pointersIn 会从 recollect 里捞，
 * 体检 withPtr 也认 recollectionTexts，所以补完「点挂着鱼脑指针」的计数会真变。
 */
export function appendPointer(
  store: Store | null,
  ref: string,
  pointer: string,
): { id: string; handle: string; pointer: string; already: boolean } | { error: string } {
  if (!store) return { error: 'store 为空' };
  const p = String(pointer ?? '').trim();
  if (!/^fish:e_[A-Za-z0-9_\u4e00-\u9fff]{4,}$/.test(p)) return { error: `非法指针: ${String(pointer ?? '')}` };
  const r = resolveId(store, ref);
  if ('error' in r) return r;
  // 幂等防重：provenance 或已有 recollect 里已经带这个指针，就不再追加（否则每次回填都多一条 recollect）。
  const already =
    String(r.m.provenance ?? '').includes(p) ||
    (r.m.recollections ?? []).some((rc) => String(rc.text ?? '').includes(p));
  if (already) {
    return { id: r.id, handle: r.m.handle, pointer: p, already: true };
  }
  try {
    const m = store.addRecollection(r.id, p);
    if (!m) return { error: `addRecollection 失败: ${ref}` };
  } catch (e) {
    return { error: `addRecollection 抛错: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { id: r.id, handle: r.m.handle, pointer: p, already: false };
}
