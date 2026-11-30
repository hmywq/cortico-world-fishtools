#!/usr/bin/env node
/**
 * l2a-parse.mjs —— L2a 原型解析器（只读 md，输出 L2a 结构化条目）
 *
 * 用途：把她自己写的日结提炼稿（`##` 小节 + 前置概要 + `**名字**（QQ）` 人物卡）
 *       变成 propositions / profiles。**0 token**，纯本地。
 *
 * 用法：
 *   node l2a-parse.mjs <md文件> [--stats] [--json]
 *   node l2a-parse.mjs --all [--stats]      # 扫整个 memory 目录
 *
 * 处理的三种文件形态（实测）：
 *   A  `# 私聊 · 某人(123456789) · 10-27`       会话 · 昵称(QQ) · 日期
 *   A' `# 博德之门3交流群，蒸！(915679169) · 10-27`      群名(QQ) · 日期
 *   B  `# ？！九鱼城寨！？（1129696764）`                全角括号，无日期
 *   C  `# <标题>`（无 QQ）/  D 无标题（10-28 起，纯流水）
 *
 * 只读：不写任何文件，结果打到 stdout。
 */
import { readFileSync, readdirSync, lstatSync, existsSync } from 'node:fs';
import { join, basename, relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.env.FISH_MEMORY_DIR || "";

// ── 与 extract.ts:31 一致的流水行 ──────────────────────────────
const FLOW_RE = /^(?:[-*+]\s*)?(\d{2}:\d{2}:\d{2})\s+\*\*([^*]{1,24})\*\*[：:]\s*(.*)$/;
// 提炼 bullet：`- ` 开头，且不是流水行
const BULLET_RE = /^[-*+]\s+(.*)$/;
// `**标题**：正文` / `**标题。** 正文` / `**标题**正文`
const TITLE_RE = /^\*\*(.+?)\*\*[\s:：。，、]*(.*)$/;

// ── 小节名 → (level, kind, decay, salience, epistemic 倾向) ────
// 顺序敏感：先匹配的赢
const SECTION_RULES = [
  { re: /让我办的事|待办|要做的事|交办/,            level: 'l2', kind: 'task',       decay: ['fast', 7],    sal: 0.90 },
  { re: /^人$|^群友$|成员|人物|画像/,                level: 'l3', kind: 'identity',   decay: ['slow', 180],  sal: 0.85 },
  { re: /规矩|规则|雷点|禁忌|边界/,                  level: 'l2', kind: 'rule',       decay: ['permanent', 0], sal: 0.95 },
  { re: /共识|惯例|风气/,                            level: 'l2', kind: 'fact',       decay: ['slow', 180],  sal: 0.70 },
  { re: /画风|^梗|用语|黑话|口头禅|绰号/,            level: 'l2', kind: 'fact',       decay: ['slow', 180],  sal: 0.65 },
  { re: /服务器|配置|模组|玩法|参数|设置/,            level: 'l2', kind: 'fact',       decay: ['medium', 365], sal: 0.70 },
  { re: /问题|求助|问答|问的/,                       level: 'l2', kind: 'fact',       decay: ['medium', 365], sal: 0.60 },
  { re: /要紧|发生的|说过的话|今天|事件|经过/,        level: 'l2', kind: 'event',      decay: ['fast', 14],   sal: 0.75 },
  { re: /小事|杂项|其他/,                            level: 'l2', kind: 'event',      decay: ['fast', 14],   sal: 0.35 },
];
const SECTION_DEFAULT = { level: 'l2', kind: 'fact', decay: ['medium', 180], sal: 0.50 };

// ── 头部解析 ──────────────────────────────────────────────────
/**
 * 文件名里的真实场子地址（world.ts 归档命名：`群-915679169.md` / `私聊-1476831728.md`）。
 * 2026-11-10（W13）：归档 md 大多**没有 H1**，第一条就是流水行；有 H1 的那几天
 * 写的是**页面模板标题**（`# 时间线（索引：时刻 + 场子 + 谁 + 正文前 15 字）`）。
 * 原来 chatKey 一律走 `h.sessionName || basename(filename)`，于是造出 16,100 条
 * `n时间线（索引：…）` 假场子 —— 跨会话闸 100% 剔掉，白占词表还拖慢检索。
 * 所以文件名能给出地址时优先用文件名。
 */
const VENUE_GROUP_FILE_RE = /^(?:群|group)[-_](\d{5,12})(?:[-_.].*)?$/i;
const VENUE_PRIVATE_FILE_RE = /^(?:私聊|私信|private)[-_](\d{5,12})(?:[-_.].*)?$/i;
/** 页面模板标题（不是场子名）：日结时间线、交接页、流水、牌局账、星邮之类 */
const PAGE_TITLE_RE = /索引|时间线|交接页|HANDOFF|SESSION_STATE|牌局账|星邮|STARPOST|流水|日报|周报/i;

export function venueKeyFromFilename(filename) {
  const base = basename(filename, '.md');
  const g = VENUE_GROUP_FILE_RE.exec(base);
  if (g) return 'g' + g[1];
  const p = VENUE_PRIVATE_FILE_RE.exec(base);
  if (p) return 'p' + p[1];
  return null;
}

export function parseHeader(line, filename, day) {
  const h = { raw: line ?? null, sessionName: null, peerName: null, qq: null, date: null,
              privacy: null, chatKey: null, form: 'D' };
  const isPrivate = /私聊/.test(filename);
  const isPet = /桌宠/.test(filename);
  h.privacy = isPet ? 'pet' : isPrivate ? 'private' : 'group';

  if (line) {
    const body = line.replace(/^#\s*/, '').trim();
    // (QQ) 或 （QQ）
    const qqM = body.match(/[(（](\d{5,12})[)）]/);
    if (qqM) h.qq = qqM[1];
    // 日期 ` · 10-27` 或 ` · 2026-10-27`
    const dM = body.match(/·\s*(\d{1,2})-(\d{1,2})\s*$/);
    if (dM) h.date = `${day.slice(0, 4)}-${String(dM[1]).padStart(2, '0')}-${String(dM[2]).padStart(2, '0')}`;

    const segs = body.split(/\s*·\s*/).map(s => s.trim()).filter(Boolean);
    // `私聊 · 昵称(QQ) · 日期`
    if (segs.length >= 2 && /[(（]\d+[)）]/.test(segs[1])) {
      h.sessionName = segs[0];
      h.peerName = segs[1].replace(/[(（].*$/, '').trim();
      h.form = 'A';
    } else if (qqM) {
      h.sessionName = body.replace(/[(（]\d+[)）].*$/, '').trim();
      h.form = /[(（]/.test(body) && /（/.test(body) ? 'B' : "A'";
      if (h.form === "A'") h.form = 'A';
    } else {
      h.sessionName = body;
      h.form = 'C';
    }
  }

  // chatKey：群用 g<QQ>，私聊用 p<QQ>，桌宠用 pet，其余用 n<归一名字>
  // 2026-11-10（W13）顺序：桌宠 → 文件名里的地址 → 头部里的 QQ → 名字（跳过页面模板标题）
  const fileVenue = venueKeyFromFilename(filename);
  if (h.privacy === 'pet') h.chatKey = 'pet';
  else if (fileVenue) h.chatKey = fileVenue;
  else if (h.qq) h.chatKey = (h.privacy === 'private' ? 'p' : 'g') + h.qq;
  else {
    // 模板标题当名字会造出假场子（16.1k 条）→ 退回文件名
    const nameLike = !!h.sessionName && !PAGE_TITLE_RE.test(h.sessionName);
    const nm = String(nameLike ? h.sessionName : basename(filename, '.md')).replace(/[，,。！!？?、\s]/g, '');
    h.chatKey = 'n' + nm.slice(0, 24);
  }
  return h;
}

// ── 小节名 → 规则 ─────────────────────────────────────────────
function sectionRule(title) {
  for (const r of SECTION_RULES) if (r.re.test(title)) return r;
  return SECTION_DEFAULT;
}

// ── epistemic 启发式 ──────────────────────────────────────────
function guessEpistemic(text) {
  if (/「[^」]{2,}」|原话|他说|她说|说的/.test(text) && /[「」]/.test(text)) return 'stated';
  if (/教训|说明|意思是|所以|看来|估计|应该|可能/.test(text)) return 'inferred';
  return 'observed';
}
const CONF = { stated: 0.90, observed: 0.78, inferred: 0.60, hearsay: 0.65 };

// ── 从一行提炼 bullet 抽 (title, body) ────────────────────────
function splitBullet(raw) {
  let t = raw.trim().replace(/^[↓→>]+\s*/, '');   // 剥她自己加的「↓ 有一条记错方向的」这类指针
  const tm = t.match(TITLE_RE);
  if (tm) {
    const title = tm[1].replace(/[：:。，、\s]+$/, '').trim();
    const body = tm[2].replace(/^[\s：:。，、]+/, '').trim();
    return { title, body };
  }
  // 无粗体：`11:31 他问我…` 这种以时间开头的
  return { title: null, body: t };
}

// ── 主解析 ────────────────────────────────────────────────────
export function parseFile(path, root = ROOT, raw = readFileSync(path, 'utf8')) {
  const day = basename(join(path, '..'));
  const filename = basename(path);
  const lines = raw.split(/\r?\n/);

  const header = parseHeader(lines[0]?.startsWith('# ') ? lines[0] : null, filename, day);

  const state = {
    file: relative(root, path).replace(/\\/g, '/'),
    day, chatKey: header.chatKey, session: header,
    propositions: [], profiles: [],
    stats: { totalLines: lines.length, sections: [], bullets: 0, proseBullets: 0, flowLines: 0,
             dropped: 0, people: new Set(), qqs: new Set(), preamble: false },
  };

  let curSec = null;       // { title, line, rule }
  let inFlowZone = false;  // 本节是否已进入流水区（后续流水行忽略）
  let seq = 0;

  const push = (o) => {
    seq += 1;
    state.propositions.push({
      id: `p_${day.replace(/-/g, '')}_${header.chatKey}_${String(seq).padStart(4, '0')}`,
      text: o.text, title: o.title, kind: o.kind, epistemic: o.epistemic, level: o.level,
      subject: o.subject, scope: { chatKey: header.chatKey, chatName: header.sessionName || filename.replace(/\.md$/, ''),
                                   privacy: header.privacy, crossOk: header.privacy === 'group' },
      when: { kind: 'document-date', from: header.date || day, to: null, text: `${day} 日结（文档日期，事件时刻未知）` },
      decay: { class: o.decay[0], tauDays: o.decay[1] },
      confidence: o.confidence, salience: o.salience,
      evidence: [{ file: state.file, line: o.line, at: null, speaker: null, author: 'Coo',
                   kind: 'authored-digest', speakerStatus: 'unknown', timeStatus: 'document-date', quote: o.quote }],
      support: { n: 1, speakers: 0, days: 1 },
      status: 'active', conflictWith: [],
      section: o.section, srcWindow: { day, chatKey: header.chatKey, chunk: 'digest', builder: 'l2a-v1' },
      builtAt: new Date().toISOString(), model: 'none(l2a-rule)',
    });
  };

  // 先扫一遍找第一个 `##`，之前的是前置概要
  const firstSec = lines.findIndex(l => /^##\s+/.test(l));
  const preEnd = firstSec === -1 ? lines.length : firstSec;

  // 前置概要（`# 标题` 之后的非空、非流水、非 bullet 段落行）
  if (lines[0]?.startsWith('# ')) {
    for (let i = 1; i < preEnd; i++) {
      const L = lines[i].trim();
      if (!L || FLOW_RE.test(L)) continue;
      // 过程噪音：指路到 archive 的句子剥掉（同一行里如果有真内容的，保留真内容）
      const body = L.replace(/^[-*+]\s+/, '')
        .split(/(?<=。)/)
        .filter(s => !/原始流水|archive\/|这里只留提炼|这里是提炼过|原始记录/.test(s))
        .join('').trim()
        .replace(/[，,；;]\s*$/, '');
      if (body.length < 8) { state.stats.dropped += 1; continue; }
      state.stats.preamble = true;
      push({
        text: `${header.sessionName || filename}：${body}`, title: null, kind: 'fact',
        epistemic: 'observed', level: 'l2', decay: ['medium', 365], salience: 0.6,
        confidence: 0.75, section: '(前置概要)', line: i + 1, quote: body,
        subject: header.privacy === 'group'
          ? { type: 'group', id: header.chatKey, name: header.sessionName }
          : { type: 'person', id: header.qq ? 'q' + header.qq : header.chatKey, name: header.peerName || header.sessionName },
      });
    }
  }

  for (let i = preEnd; i < lines.length; i++) {
    const L = lines[i];
    const secM = L.match(/^##\s+(.+)$/);
    if (secM) {
      const title = secM[1].trim();
      curSec = { title, line: i + 1, rule: sectionRule(title) };
      inFlowZone = false;
      state.stats.sections.push({ title, line: i + 1, level: curSec.rule.level, kind: curSec.rule.kind });
      continue;
    }
    if (!curSec) continue;

    const fm = L.match(FLOW_RE);
    if (fm) { state.stats.flowLines += 1; inFlowZone = true; continue; }   // 流水归 L0，不重复收

    const bm0 = L.match(BULLET_RE);
    // 兜底：昵称里带 `*` 时 FLOW_RE 会失配（实测 5 行，昵称 `₍˄·͈༝·͈˄*₎◞ ̑̑`），
    // 但只要 bullet 正文以 HH:MM:SS 开头就还是流水，不能当提炼收
    if (bm0 && /^\d{2}:\d{2}:\d{2}\b/.test(bm0[1])) { state.stats.flowLines += 1; inFlowZone = true; continue; }

    const bm = L.match(BULLET_RE);
    if (!bm) continue;                                                      // 空行/普通段落忽略
    state.stats.bullets += 1;
    if (inFlowZone && !/^\*\*/.test(bm[1])) {
      // 流水区之后又出现不带粗体标题的 bullet：多半是流水转述，仍收但降权
      state.stats.dropped += 0; // 保留，见下
    }

    const { title, body } = splitBullet(bm[1]);
    if (!body || body.length < 6) { state.stats.dropped += 1; continue; }

    // 纯噪音行（图片/表情/blob/合并转发/纯 @）
    const cleaned = body
      .replace(/\[图片[:：][^\]]*\]/g, '').replace(/\[动画表情\]/g, '')
      .replace(/\[blob log:[^\]]*\]/g, '').replace(/\[引用图片\]/g, '')
      .replace(/\[合并转发消息\]/g, '').trim();
    const noun = /\*\*/.test(bm[1]) ? body : cleaned;
    if (!noun || noun.length < 6) { state.stats.dropped += 1; continue; }
    // 仍含大量结构标记 → 是流水残渣
    if (/\[blob |qq-quoted-image|\[图片|\[动画表情\]/.test(noun) && noun.replace(/\[[^\]]*\]/g, '').trim().length < 12) {
      state.stats.dropped += 1; continue;
    }

    state.stats.proseBullets += 1;
    const rule = curSec.rule;
    // 标题与正文拼接：正文以括号/冒号开头时不再补冒号，避免「标题：（……）：」这种双冒号
    const sep = !title ? '' : /^[（(：:]/.test(noun) ? '' : '：';
    const text = title ? `${title}${sep}${noun}` : noun;
    const epis = title && rule.kind === 'rule' ? 'stated' : guessEpistemic(noun + (title || ''));

    // 人物 / QQ
    for (const m of (title ? title + noun : noun).matchAll(/(\d{5,12})/g)) state.stats.qqs.add(m[1]);
    for (const m of (title ? title + noun : noun).matchAll(/\*\*([^*]{1,16})\*\*/g)) state.stats.people.add(m[1]);
    for (const m of (title ? title + noun : noun).matchAll(/([\u4e00-\u9fa5A-Za-z0-9·]{2,14})[(（](\d{5,12})/g)) {
      state.stats.people.add(m[1]); state.stats.qqs.add(m[2]);
    }

    const subject = rule.level === 'l3'
      ? { type: 'person', id: null, name: title || null, raw: text }
      : header.privacy === 'group'
        ? { type: 'group', id: header.chatKey, name: header.sessionName }
        : { type: 'person', id: header.qq ? 'q' + header.qq : header.chatKey, name: header.peerName || header.sessionName };

    if (rule.level === 'l3') {
      state.profiles.push({ text, title, section: curSec.title, line: i + 1, file: state.file,
                            qqs: [...(text.match(/\d{5,12}/g) || [])] });
    }
    push({ text, title, kind: rule.kind, epistemic: epis, level: rule.level,
           decay: rule.decay, salience: rule.sal, confidence: CONF[epis] ?? 0.7,
           section: curSec.title, line: i + 1, quote: noun, subject });
  }

  // 去重（同文件内 bigram Jaccard ≥ 0.85）
  const dedup = [];
  const bg = (s) => { const b = new Set(); const t = s.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
    for (let i = 0; i < t.length - 1; i++) b.add(t.slice(i, i + 2)); return b; };
  const jac = (a, b) => { let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n || 1); };
  for (const p of state.propositions) {
    const B = bg(p.text);
    if (dedup.some(q => jac(B, bg(q.text)) >= 0.85)) { state.stats.dropped += 1; continue; }
    dedup.push(p);
  }
  state.propositions = dedup;

  state.stats.nProps = state.propositions.length;
  state.stats.nProfiles = state.profiles.length;
  state.stats.byKind = state.propositions.reduce((a, p) => (a[p.kind] = (a[p.kind] || 0) + 1, a), {});
  state.stats.bySection = state.propositions.reduce((a, p) => (a[p.section] = (a[p.section] || 0) + 1, a), {});
  state.stats.people = [...state.stats.people];
  state.stats.qqs = [...state.stats.qqs];
  return state;
}


// ── 生产入口：L2a 接生产线 ────────────────────────────────────
// 设计约束（27 号报告 §12）：
//   1. 只读 L0 的 md，不读 L1 —— L1 收多收少不影响 L2 质量
//   2. 0 token、幂等 —— 同一批 md 反复跑产出相同
//   3. 产出行分隔 JSON，写盘由调用方负责

/** 收集 memoryDir 下所有按天归档的 md（`YYYY-MM-DD/xxx.md`），跳过顶层 rules.md 等 */
export function collectMdFiles(memoryDir: string): string[] {
  const out: string[] = [];
  if (!existsSync(memoryDir)) return out;
  for(let path=resolve(memoryDir);;path=dirname(path)){
    if(lstatSync(path).isSymbolicLink())throw Error('UNSAFE_L2A_SOURCE');
    if(dirname(path)===path)break;
  }
  let visited=0;
  const walk = (dir: string, depth=0) => {
    if(depth>32)throw Error('L2A_SOURCE_CAPACITY');
    for (const e of readdirSync(dir)) {
      if(++visited>10000)throw Error('L2A_SOURCE_CAPACITY');
      if(e.startsWith('.'))continue;
      const p = join(dir, e);
      const stat=lstatSync(p);
      if(stat.isSymbolicLink())throw Error('UNSAFE_L2A_SOURCE');
      if (stat.isDirectory()) walk(p,depth+1);
      else if (e.endsWith('.md') && /^\d{4}-\d{2}-\d{2}$/.test(basename(dir))) {
        if(!stat.isFile()||stat.nlink!==1)throw Error('UNSAFE_L2A_SOURCE');
        if(stat.size>4*1024*1024||out.length>=1024)throw Error('L2A_SOURCE_CAPACITY');
        out.push(p);
      }
    }
  };
  walk(memoryDir);
  return out.sort();
}

/** 粗去重键：去掉空白与标点，取前 120 字 */
function normForDedup(s: any): string {
  return String(s || '').replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 120);
}

/** 扫全库并做跨文件去重，返回 { propositions, profiles, stats } */
export function buildL2a(memoryDir: string, snapshots?: {file:string;raw:string}[]) {
  const files = snapshots ? snapshots.map(s=>s.file) : collectMdFiles(memoryDir);
  const byFile = snapshots ? new Map(snapshots.map(s=>[s.file,s.raw])) : undefined;
  const props: any[] = [];
  const profiles: any[] = [];
  const stats: any = { files: files.length, withSections: 0, props: 0, profiles: 0,
                       byKind: {} as Record<string, number>, dropped: 0, people: 0, qqs: 0 };
  const seen = new Set<string>();
  const people = new Set<string>();
  const qqs = new Set<string>();

  for (const f of files) {
    const r: any = byFile ? parseFile(f,memoryDir,byFile.get(f)) : parseFile(f,memoryDir);
    if (r.stats.sections.length) stats.withSections += 1;
    for (const p of r.propositions) {
      const key = normForDedup(p.text);
      if (!key || seen.has(key)) { stats.dropped += 1; continue; }
      seen.add(key);
      props.push(p);
    }
    for (const pr of r.profiles) profiles.push(pr);
    for (const [k, v] of Object.entries(r.stats.byKind)) {
      stats.byKind[k] = (stats.byKind[k] || 0) + (v as number);
    }
    r.stats.people.forEach((x: string) => people.add(x));
    r.stats.qqs.forEach((x: string) => qqs.add(x));
  }
  stats.props = props.length;
  stats.profiles = profiles.length;
  stats.people = people.size;
  stats.qqs = qqs.size;
  return { propositions: props, profiles, stats };
}
