#!/usr/bin/env node
/**
 * 导入旧记忆（从官方 Coo 或别的鱼脑搬过来）。
 *
 * 官方 Coo 的记忆是 `workspace/memory/<YYYY-MM-DD>/*.md`，一行一件事。本脚本：
 *   1. 扫目录里所有 `YYYY-MM-DD/*.md`
 *   2. 按行解析「时间 + 场子 + 说话人 + 正文」（几种常见写法都认）
 *   3. 去重（同一文件同一行号只进一次）后追加进 `entries.jsonl`（动手前先备份）
 *   4. 打印统计：多少天 / 多少文件 / 多少行 / 解析成功 / 跳过原因
 *
 * 用法：
 *   node scripts/import-memory.mjs --dir "D:\coo\data\home\companion\workspace\memory" --dry-run
 *   node scripts/import-memory.mjs --dir "..." [--since 2026-10-01] [--limit 5000]
 *
 * 说明：**不动你的 md**，只读；写只写 entries.jsonl 和一个导入报告。
 */
import { readdirSync, readFileSync, existsSync, writeFileSync, copyFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join, basename } from 'node:path';

const argv = process.argv.slice(2);
const argOf = (name, dflt = '') => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const DRY = argv.includes('--dry-run');
const MEM = argOf('dir', '');
const SINCE = argOf('since', '');
const LIMIT = Number(argOf('limit', '0')) || 0;

if (!MEM || !existsSync(MEM)) {
  console.error('用法：node scripts/import-memory.mjs --dir "<记忆目录>" [--dry-run] [--since YYYY-MM-DD] [--limit N]');
  process.exit(2);
}

const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/;
const NL = String.fromCharCode(10);

/** 认这几种行写法（越靠前越优先）：
 *  1. `- HH:MM:SS 〔场子〕 **说话人**：正文`   2. `- HH:MM:SS **说话人**：正文`
 *  3. `- HH:MM:SS 〔场子〕 说话人：正文`        4. `[HH:MM:SS] 说话人：正文`
 *  5. `HH:MM 说话人：正文`
 */
const PATTERNS = [
  /^[-*+]\s+(\d{1,2}:\d{2}(?::\d{2})?)\s+〔([^〕]{1,20})〕\s*\*\*([^*]{1,24})\*\*\s*[：:]\s*(.+)$/,
  /^[-*+]\s+(\d{1,2}:\d{2}(?::\d{2})?)\s+\*\*([^*]{1,24})\*\*\s*[：:]\s*(.+)$/,
  /^[-*+]\s+(\d{1,2}:\d{2}(?::\d{2})?)\s+〔([^〕]{1,20})〕\s*([^：:\s]{1,24})\s*[：:]\s*(.+)$/,
  /^\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*([^：:]{1,24})[：:]\s*(.+)$/,
  /^(\d{1,2}:\d{2})\s+([^：:]{1,24})[：:]\s*(.+)$/,
];

const pad = (t) => (t.length === 5 ? t + ':00' : t);

function parseLine(line) {
  for (let i = 0; i < PATTERNS.length; i++) {
    const m = PATTERNS[i].exec(line.trim());
    if (!m) continue;
    if (i === 0) return { t: m[1], scene: m[2], who: m[3], text: m[4] };
    if (i === 1) return { t: m[1], scene: '', who: m[2], text: m[3] };
    if (i === 2) return { t: m[1], scene: m[2], who: m[3], text: m[4] };
    return { t: m[1], scene: '', who: m[2], text: m[3] };
  }
  return null;
}

const sceneKey = (scene, file) => {
  if (scene) return scene;
  const b = basename(file, '.md');
  if (b.startsWith('群-')) return b;
  if (b.startsWith('私聊-')) return b;
  if (b === '桌宠-local' || b === '桌宠') return '桌宠';
  return b;
};

const days = readdirSync(MEM).filter((d) => DAY_DIR.test(d)).filter((d) => (SINCE ? d >= SINCE : true)).sort();
const stat = { days: days.length, files: 0, lines: 0, parsed: 0, short: 0, daydirEmpty: 0 };
const out = [];
const MAX_TEXT = 600;

for (const day of days) {
  const dir = join(MEM, day);
  let names = [];
  try {
    if (!statSync(dir).isDirectory()) continue;
    names = readdirSync(dir).filter((n) => n.endsWith('.md'));
  } catch { continue; }
  if (!names.length) { stat.daydirEmpty++; continue; }
  for (const name of names) {
    stat.files++;
    const file = join(dir, name);
    let text = '';
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (!raw.trim()) continue;
      stat.lines++;
      const p = parseLine(raw);
      if (!p) continue;
      const body = p.text.trim();
      if (body.length < 2) { stat.short++; continue; }
      stat.parsed++;
      out.push({
        id: `${day}_${basename(name, '.md')}_${String(i + 1).padStart(4, '0')}`,
        t: `${day}T${pad(p.t)}+08:00`,
        text: body.slice(0, MAX_TEXT),
        region: 'episode',
        level: 'normal',
        tags: ['导入'],
        src: { file: `${day}/${name}`, line: i + 1, speaker: p.who, chat: sceneKey(p.scene, name) },
      });
      if (LIMIT && out.length >= LIMIT) break;
    }
    if (LIMIT && out.length >= LIMIT) break;
  }
  if (LIMIT && out.length >= LIMIT) break;
}

// 去重：同 id 只留一条
const seen = new Set();
const uniq = out.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));

console.log('扫描目录：', MEM);
console.log(`日期目录 ${stat.days} 天 / md 文件 ${stat.files} 个 / 非空行 ${stat.lines} 行`);
console.log(`可解析 ${stat.parsed} 行 → 去重后 ${uniq.length} 条（太短跳过 ${stat.short}）`);
if (uniq.length) {
  const sample = uniq.slice(0, 3).map((e) => `  ${e.t} ${e.src.chat} | ${e.src.speaker} | ${e.text.slice(0, 40)}`);
  console.log('样例：' + NL + sample.join(NL));
}

if (DRY) {
  console.log('（dry-run，没有写入任何文件）');
  process.exit(0);
}
if (!uniq.length) {
  console.log('没有可导入的条目，退出。');
  process.exit(0);
}

const ENTRIES = join(MEM, 'entries.jsonl');
const store = await import(new URL('../src/memory/store.ts', import.meta.url).href);
if (existsSync(ENTRIES)) {
  copyFileSync(ENTRIES, ENTRIES + '.bak-import-' + new Date().toISOString().replace(/[:.]/g, '-'));
  // COO-DATA-001：导入也走 appendEntries 的跨进程事务（保留坏行、按 id 判重）。
  const r = store.appendEntries(ENTRIES, uniq, { batch: 'import-memory' });
  console.log(`已追加 ${r.added} 条（重复/合并跳过 ${uniq.length - r.added} 条）`);
} else {
  const r = store.appendEntries(ENTRIES, uniq, { batch: 'import-memory' });
  console.log(`新建 entries.jsonl，写入 ${r.added} 条`);
}
const report = join(MEM, `导入报告-${new Date().toISOString().slice(0, 10)}.md`);
writeFileSync(report, [
  '# 旧记忆导入报告',
  '',
  `- 源目录：${MEM}`,
  `- 日期目录：${stat.days} 天（最早 ${days[0] ?? '-'}，最晚 ${days[days.length - 1] ?? '-'}）`,
  `- md 文件：${stat.files} 个；非空行：${stat.lines} 行`,
  `- 解析成功：${stat.parsed} 行；去重后：${uniq.length} 条`,
  `- 太短跳过：${stat.short} 行`,
  '',
  '> region 统一先标 `episode` + 标签「导入」，后续由夜间巩固与重要性评估自行调整。',
  '',
].join(NL), 'utf8');
console.log('报告：', report);
