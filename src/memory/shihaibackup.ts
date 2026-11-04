/**
 * shihaibackup.ts —— 识海 journal 的每日只读备份（**实现层**，CLI 与 world.ts 定时器共用这一份）
 *
 * 2026-10-30 主人拍板：备份**跟着 Coo 的生命周期走**，所以定时器挂在 world.ts 里，
 * 但逻辑只写一份 —— `tools/shihai-backup.mjs` 只是这层上面的薄 CLI（手工补跑/巡检用）。
 *
 * ⚠️ 为什么必须有备份（这是本文件存在的唯一理由）：
 *   识海 `Store.compact()` 在日志满 4000 行时**原地重写**，把全部 op 历史压成「每个活点一条 add」；
 *   墓碑的 `ts` 还会被改写成 `m.created`。而识海自己的数据目录里**一个备份都没有**。
 *   所以每丢一天没备份的日子，就永久失去那一天的「谁在什么时候写了/改了什么」。
 *
 * 三条设计红线（都是踩出来的）：
 *   ① **只读识海**：源目录一个字节都不写；`auth.json` 不复制（那是口令/门票，不该扩散）。
 *   ② **变小绝不覆盖**：同一天重跑时，如果新副本比已有的**小**（`compact()` 压行 / 被人 `clear()`），
 *      绝不覆盖旧文件，改写 `<档>.journal.<HHMMSS>.jsonl` —— 不能让「变小的一次」顶掉唯一一份大的。
 *   ③ **写完要能读回来**：`.tar.gz` 用自写 ustar + `zlib.gzipSync`（零依赖，不赌 PATH 里的 tar），
 *      压完 `gunzip` 回来验字节数，验过了才删明文目录。
 *
 * 零依赖（只用 node:fs / node:path / node:crypto / node:zlib）。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, renameSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

/* ───────────────────────── 类型 ───────────────────────── */

export type JournalFile = {
  profile: string;
  /** 源文件绝对路径 */
  file: string;
  /** 源文件字节数 */
  bytes: number;
  /** 非空行数（识海 journal 一行一个 op，所以等于 op 数） */
  lines: number;
  sha256: string;
  /** 源文件 mtime（ISO） */
  mtime: string;
};

/** create = 今天第一次；update = 当天已有且新副本更大；same = 完全一样；shrink-keep-old = 新副本更小（保护） */
export type BackupActionMode = 'create' | 'update' | 'same' | 'shrink-keep-old';

export type BackupAction = JournalFile & {
  target: string;
  mode: BackupActionMode;
};

export type RetentionAction = 'keep-raw' | 'compress' | 'delete' | 'keep-archive' | 'delete-archive';

export type RetentionItem = {
  name: string;
  /** 距今天数（本地时区，向下取整；NaN 表示名字不是日期） */
  ago: number;
  action: RetentionAction;
};

export type BackupPlan = {
  day: string;
  dayDir: string;
  actions: BackupAction[];
  retention: RetentionItem[];
};

export type BackupState = {
  /** 上次真跑成功那天的本地日期 YYYY-MM-DD（每日闸就看它） */
  lastDay?: string;
  lastAt?: string;
  lines?: number;
  bytes?: number;
  profiles?: number;
};

export type BackupRunResult = {
  ran: boolean;
  reason: string;
  day?: string;
  profiles: Array<{ profile: string; lines: number; bytes: number; sha256: string; mode: BackupActionMode }>;
  written?: number;
  pruned?: number;
  manifestPath?: string;
};

/* ───────────────────────── 小工具 ───────────────────────── */

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 本地时区的 YYYY-MM-DD（**不能用 toISOString**：那是 UTC，东八区凌晨会错一天）。 */
export function localDay(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

function localStamp(now: Date = new Date()): string {
  return `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
}

/** 日期名距今天数（本地时区）。 */
export function daysAgoOf(name: string, now: Date = new Date()): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(name));
  if (!m) return Number.NaN;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((t0.getTime() - d.getTime()) / 86_400_000);
}

/** 给人看的体积。 */
export function humanBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/* ───────────────────────── 极简 ustar 打包（零依赖） ───────────────────────── */

export type TarEntry = { name: string; data: Buffer; mtime?: Date };

/** 打一个 `.tar.gz`。只支持普通文件（备份场景够用）。 */
export function makeTarGz(files: TarEntry[], mtime: Date = new Date()): Buffer {
  const blocks: Buffer[] = [];
  for (const f of files) {
    const data = f.data;
    const h = Buffer.alloc(512, 0);
    const put = (str: string, off: number, len: number): void => void h.write(String(str).slice(0, len), off, len, 'utf8');
    const oct = (n: number, len: number): string => `${n.toString(8).padStart(len - 1, '0')}\0`;
    put(f.name.replace(/\\/g, '/').replace(/^\/+/, ''), 0, 100);
    put(oct(0o644, 8), 100, 8);   // mode
    put(oct(0, 8), 108, 8);       // uid
    put(oct(0, 8), 116, 8);       // gid
    put(oct(data.length, 12), 124, 12);
    put(oct(Math.floor((f.mtime ?? mtime).getTime() / 1000), 12), 136, 12);
    h.write('        ', 148, 8, 'ascii'); // 校验和位置先填空格
    h.write('0', 156, 1, 'ascii');        // typeflag：普通文件
    h.write('ustar\0', 257, 6, 'ascii');
    h.write('00', 263, 2, 'ascii');
    put('node', 265, 32);
    put('node', 297, 32);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(h, data);
    const padLen = (512 - (data.length % 512)) % 512;
    if (padLen) blocks.push(Buffer.alloc(padLen, 0));
  }
  blocks.push(Buffer.alloc(1024, 0)); // 两个全零块 = 结束
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

/** 解回来验一遍（只证明写出的包没坏，不做通用解包）。返回解压后的字节数。 */
export function verifyTarGz(buf: Buffer): number {
  return gunzipSync(buf).length;
}

/* ───────────────────────── 源 / 目标 ───────────────────────── */

/**
 * 列出识海所有档的 journal。
 * @param shihaiRoot 识海根（含 `profiles/<档>/journal.jsonl`）
 */
export function collectJournals(shihaiRoot: string): JournalFile[] {
  const out: JournalFile[] = [];
  const dir = join(String(shihaiRoot ?? ''), 'profiles');
  if (!dir || !existsSync(dir)) return out;
  let names: string[] = [];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    const file = join(dir, name, 'journal.jsonl');
    if (!existsSync(file)) continue;
    try {
      const st = statSync(file);
      if (!st.isFile()) continue;
      const buf = readFileSync(file);
      out.push({
        profile: name,
        file,
        bytes: buf.length,
        lines: buf.toString('utf8').split('\n').filter((l) => l.trim()).length,
        sha256: createHash('sha256').update(buf).digest('hex'),
        mtime: new Date(st.mtimeMs).toISOString(),
      });
    } catch {
      /* 单个档读不到不影响其它档 */
    }
  }
  return out;
}

/** 备份根下现状：日期目录（明文）/ `<日期>.tar.gz` / 其它（手工留的，原样不动）。 */
export function listBackups(backupDir: string, now: Date = new Date()): {
  dir: string;
  days: Array<{ name: string; path: string; bytes: number; jsonl: number; ago: number }>;
  archives: Array<{ name: string; path: string; bytes: number; ago: number }>;
  others: Array<{ name: string; path: string; bytes: number }>;
} {
  const days: Array<{ name: string; path: string; bytes: number; jsonl: number; ago: number }> = [];
  const archives: Array<{ name: string; path: string; bytes: number; ago: number }> = [];
  const others: Array<{ name: string; path: string; bytes: number }> = [];
  if (!existsSync(backupDir)) return { dir: backupDir, days, archives, others };
  let names: string[] = [];
  try {
    names = readdirSync(backupDir).sort();
  } catch {
    return { dir: backupDir, days, archives, others };
  }
  for (const name of names) {
    const p = join(backupDir, name);
    try {
      const st = statSync(p);
      if (st.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(name)) {
        let bytes = 0;
        let jsonl = 0;
        for (const f of readdirSync(p)) {
          try {
            const s2 = statSync(join(p, f));
            if (!s2.isFile()) continue;
            bytes += s2.size;
            if (f.endsWith('.jsonl')) jsonl += 1;
          } catch {
            /* 单个文件读不到就跳过 */
          }
        }
        days.push({ name, path: p, bytes, jsonl, ago: daysAgoOf(name, now) });
      } else if (/^\d{4}-\d{2}-\d{2}\.tar\.gz$/.test(name)) {
        archives.push({ name, path: p, bytes: st.size, ago: daysAgoOf(name.replace(/\.tar\.gz$/, ''), now) });
      } else {
        others.push({ name, path: p, bytes: st.isDirectory() ? 0 : st.size });
      }
    } catch {
      /* 单个条目坏了不影响盘点 */
    }
  }
  return { dir: backupDir, days, archives, others };
}

/** 算一份「今天该做什么」的计划（纯函数 + 读目录，不写任何东西）。 */
export function buildPlan(
  shihaiRoot: string,
  backupDir: string,
  now: Date = new Date(),
  opts: { rawDays?: number; keepDays?: number } = {}
): BackupPlan {
  const rawDays = Math.max(1, Number(opts.rawDays ?? 14) || 14);
  const keepDays = Math.max(rawDays, Number(opts.keepDays ?? 30) || 30);
  const journals = collectJournals(shihaiRoot);
  const day = localDay(now);
  const dayDir = join(backupDir, day);
  const actions: BackupAction[] = [];
  for (const j of journals) {
    const target = join(dayDir, `${j.profile}.journal.jsonl`);
    let mode: BackupActionMode = 'create';
    if (existsSync(target)) {
      try {
        const old = statSync(target).size;
        if (old === j.bytes) mode = 'same';
        else if (j.bytes < old) mode = 'shrink-keep-old'; // 红线②：绝不覆盖更大的旧副本
        else mode = 'update';
      } catch {
        mode = 'update';
      }
    }
    actions.push({ ...j, target, mode });
  }
  const { days, archives } = listBackups(backupDir, now);
  const retention: RetentionItem[] = [];
  for (const d of days) {
    if (d.ago < rawDays) retention.push({ name: d.name, ago: d.ago, action: 'keep-raw' });
    else if (d.ago < keepDays) retention.push({ name: d.name, ago: d.ago, action: 'compress' });
    else retention.push({ name: d.name, ago: d.ago, action: 'delete' });
  }
  for (const a of archives) {
    retention.push({ name: a.name, ago: a.ago, action: a.ago >= keepDays ? 'delete-archive' : 'keep-archive' });
  }
  return { day, dayDir, actions, retention };
}

/** 执行计划：写副本 + manifest + 保留策略。**会写盘**，调用方自己决定要不要 dry-run。 */
export function applyPlan(
  plan: BackupPlan,
  backupDir: string,
  now: Date = new Date(),
  opts: { noPrune?: boolean } = {}
): { written: BackupAction[]; pruned: Array<{ name: string; action: string; out?: string; bytes?: number }>; manifestPath: string } {
  const written: BackupAction[] = [];
  mkdirSync(plan.dayDir, { recursive: true });
  for (const a of plan.actions) {
    if (a.mode === 'same') continue;
    let target = a.target;
    if (a.mode === 'shrink-keep-old') {
      // 另存一份带时分的：旧的大副本原样保留
      target = a.target.replace(/\.jsonl$/, `.${localStamp(now)}.jsonl`);
    }
    const tmp = `${target}.tmp-${process.pid}`;
    writeFileSync(tmp, readFileSync(a.file)); // 读源（只读）→ 临时文件 → 改名
    renameSync(tmp, target);
    written.push({ ...a, target });
  }

  // manifest：一天一份，按档合并（同一天多次跑不堆垃圾）
  const manifestPath = join(plan.dayDir, '_manifest.json');
  let manifest: { day: string; updatedAt?: string; items: Array<Record<string, unknown>> } = { day: plan.day, items: [] };
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      /* 坏了就重建 */
    }
    if (!Array.isArray(manifest.items)) manifest.items = [];
  }
  const byProfile = new Map(manifest.items.map((x) => [String(x.profile ?? ''), x]));
  for (const a of plan.actions) {
    byProfile.set(a.profile, {
      profile: a.profile,
      file: basename(a.target),
      bytes: a.bytes,
      lines: a.lines,
      sha256: a.sha256,
      source: a.file,
      sourceMtime: a.mtime,
      copiedAt: now.toISOString(),
    });
  }
  manifest = { day: plan.day, updatedAt: now.toISOString(), items: [...byProfile.values()] };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  // 保留策略
  const pruned: Array<{ name: string; action: string; out?: string; bytes?: number }> = [];
  for (const r of plan.retention) {
    if (opts.noPrune && (r.action === 'delete' || r.action === 'delete-archive')) continue;
    if (r.action === 'compress') {
      const dir = join(backupDir, r.name);
      if (!existsSync(dir)) continue;
      try {
        const files = readdirSync(dir).filter((f) => {
          try { return statSync(join(dir, f)).isFile(); } catch { return false; }
        });
        if (!files.length) continue;
        const pack: TarEntry[] = files.map((f) => {
          const fp = join(dir, f);
          return { name: `${r.name}/${f}`, data: readFileSync(fp), mtime: statSync(fp).mtime };
        });
        const gz = makeTarGz(pack, now);
        const rawLen = verifyTarGz(gz); // 读回来验：验不过就不删明文
        const out = join(backupDir, `${r.name}.tar.gz`);
        writeFileSync(out, gz);
        if (rawLen > 0 && existsSync(out) && statSync(out).size > 0) {
          rmSync(dir, { recursive: true, force: true });
          pruned.push({ name: r.name, action: 'compressed', out, bytes: statSync(out).size });
        }
      } catch {
        /* 压缩失败就保留明文目录，下一天再试 */
      }
    } else if (r.action === 'delete' || r.action === 'delete-archive') {
      const p = join(backupDir, r.name);
      if (existsSync(p)) {
        try {
          rmSync(p, { recursive: true, force: true });
          pruned.push({ name: r.name, action: 'deleted' });
        } catch {
          /* 删不掉就留着，不报错 */
        }
      }
    }
  }
  return { written, pruned, manifestPath };
}

/* ───────────────────────── 每日闸（world.ts 定时器用这个） ───────────────────────── */

export function backupStateFile(backupDir: string): string {
  return join(backupDir, '_last.json');
}

export function readBackupState(backupDir: string): BackupState {
  try {
    const raw = readFileSync(backupStateFile(backupDir), 'utf8');
    const st = JSON.parse(raw) as BackupState;
    return st && typeof st === 'object' ? st : {};
  } catch {
    return {};
  }
}

export function writeBackupState(backupDir: string, st: BackupState): void {
  try {
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(backupStateFile(backupDir), JSON.stringify(st, null, 2), 'utf8');
  } catch {
    /* 状态写不下不影响备份本身，下次按「今天没备份过」处理（备份是幂等的） */
  }
}

/**
 * 今天要不要真跑？
 * 判据只有一条：**上次成功备份的本地日期 ≠ 今天**。
 * （所以定时器每 6 小时检查一次，一天最多真跑一次；跨天后的第一次检查就会跑。）
 */
export function shihaiBackupDue(state: BackupState, now: Date = new Date()): { due: boolean; reason: string } {
  const today = localDay(now);
  if (!state.lastDay) return { due: true, reason: 'never' };
  if (state.lastDay !== today) return { due: true, reason: `lastDay=${state.lastDay}` };
  return { due: false, reason: 'already-today' };
}

/**
 * 定时器入口：该跑就跑，跑完记 `_last.json`。**绝不抛**。
 * @param opts.force 忽略每日闸（手工补跑用）
 */
export function runShihaiBackup(opts: {
  shihaiRoot: string;
  backupDir: string;
  now?: Date;
  force?: boolean;
  rawDays?: number;
  keepDays?: number;
  noPrune?: boolean;
}): BackupRunResult {
  const now = opts.now ?? new Date();
  const shihaiRoot = String(opts.shihaiRoot ?? '').trim();
  const backupDir = String(opts.backupDir ?? '').trim();
  if (!shihaiRoot || !backupDir) return { ran: false, reason: 'no-path', profiles: [] };

  const state = readBackupState(backupDir);
  if (!opts.force) {
    const { due, reason } = shihaiBackupDue(state, now);
    if (!due) return { ran: false, reason, profiles: [] };
  }

  let plan: BackupPlan;
  try {
    plan = buildPlan(shihaiRoot, backupDir, now, { rawDays: opts.rawDays, keepDays: opts.keepDays });
  } catch (err) {
    return { ran: false, reason: `plan-failed: ${(err as Error)?.message ?? err}`, profiles: [] };
  }
  if (!plan.actions.length) return { ran: false, reason: 'no-journal', profiles: [] };

  let applied: ReturnType<typeof applyPlan>;
  try {
    applied = applyPlan(plan, backupDir, now, { noPrune: opts.noPrune });
  } catch (err) {
    return { ran: false, reason: `apply-failed: ${(err as Error)?.message ?? err}`, profiles: [] };
  }

  const profiles = plan.actions.map((a) => ({
    profile: a.profile,
    lines: a.lines,
    bytes: a.bytes,
    sha256: a.sha256,
    mode: a.mode,
  }));
  const totalLines = profiles.reduce((s, p) => s + p.lines, 0);
  const totalBytes = profiles.reduce((s, p) => s + p.bytes, 0);

  writeBackupState(backupDir, {
    lastDay: plan.day,
    lastAt: now.toISOString(),
    lines: totalLines,
    bytes: totalBytes,
    profiles: profiles.length,
  });

  return {
    ran: true,
    reason: 'ok',
    day: plan.day,
    profiles,
    written: applied.written.length,
    pruned: applied.pruned.length,
    manifestPath: applied.manifestPath,
  };
}
