/**
 * paths.ts —— 所有默认路径都在这里算出来，源码里不再出现某台机器的绝对路径。
 *
 * 解析顺序（先命中先用）：
 *   1. 环境变量覆盖：FISHTOOLS_DATA_DIR（直接指到 companion 目录）、FISHTOOLS_MEMORY_DIR、
 *      FISHTOOLS_STICKER_INDEX、FISHTOOLS_EMOJI_DIR、FISHTOOLS_IMAGE_DIR、FISHTOOLS_FFMPEG
 *   2. 从本文件所在目录往上找 Coo 数据目录：谁的机器都能找到 `<Coo>/data/home/companion`
 *   3. 实在找不到就给空串 —— 相关功能自己降级（表情/点歌/看图不可用，记忆退到进程工作目录下 data/memory），
 *      但不会因为路径不存在把整个扩展拖崩。
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * 往上找 Coo 的 companion 目录。部署后扩展在
 * `<Coo>/data/extensions/node_modules/.pnpm/.../node_modules/cortico-world-fishtools/src`，
 * 插件市场装上后是 `<Coo>/data/extensions/node_modules/cortico-world-fishtools/src`，
 * 手工安装是 `<Coo>/data/extensions/local/fishbrain/src`，
 * 三种都能在十几层内碰到 `<Coo>`，在那里断言 `data/home/companion` 是否存在。
 *
 * ⚠️ 2026-10-29 加厚（群友实测报「装了是空的、一点都召回不了」）：
 *   原来只认上面那条"顺藤摸瓜"路线。一旦扩展被复制到 Coo 树**外面**
 *   （比如用户把 zip 解压到 D:\下载\鱼脑\extension 再让 Coo 指过去），
 *   或者 Coo 装在了非标准目录结构里，`COMPANION` 就是 null，
 *   然后路径悄悄降级到 `process.cwd()/data/memory` —— 记忆写到没人找得到的地方，
 *   面板一片空白。**这种"静默降级"是最难查的故障**，所以现在多给几条退路。
 *
 * 新增的退路（依次尝试）：
 *   ② `FISHTOOLS_DATA_DIR` 环境变量（原有）
 *   ③ 从 `process.cwd()` 往上找（Coo 启动时工作目录通常是 Coo 根）
 *   ④ 从 Coo 常见安装位置直接找（同盘 `Coopanion` / `Coo` / `CooApp` 等）
 *   ⑤ 仍然找不到 → 返回 null，由上层**大声报错**（不再静默降级）
 */
export function findCompanionDir(from: string = HERE): string | null {
  const envDir = String(process.env.FISHTOOLS_DATA_DIR || '').trim();
  if (envDir && existsSync(envDir)) return resolve(envDir);

  // ③ 从扩展自身往上爬
  const climb = (start: string): string | null => {
    let cur = resolve(start);
    for (let i = 0; i < 16; i += 1) {
      for (const cand of [join(cur, 'data', 'home', 'companion'), join(cur, 'home', 'companion')]) {
        if (existsSync(join(cand, 'workspace'))) return cand;
      }
      const up = dirname(cur);
      if (up === cur) break;
      cur = up;
    }
    return null;
  };

  const a = climb(from);
  if (a) return a;

  // ④ 从进程工作目录往上爬（Coo 启动时 cwd 一般就是 Coo 根或其子目录）
  try {
    const b = climb(process.cwd());
    if (b) return b;
  } catch {
    /* 取不到 cwd 就跳过 */
  }

  // ⑤ 从扩展所在盘符的常见 Coo 位置直接找（最后一招，只读探测，不创建任何东西）
  try {
    const drive = /^([A-Za-z]:)/.exec(resolve(from))?.[1] || /^([A-Za-z]:)/.exec(process.cwd())?.[1] || '';
    if (drive) {
      const names = ['Coopanion', 'Coo', 'CooApp', 'Cortico', 'coopanion'];
      for (const n of names) {
        for (const base of [join(drive, n), join(drive, 'Program Files', n)]) {
          const cand = join(base, 'data', 'home', 'companion');
          if (existsSync(join(cand, 'workspace'))) return cand;
        }
      }
    }
  } catch {
    /* 探测失败就算了 */
  }

  return null;
}

/** `<Coo>/data/home/companion` → `<Coo>`；不是这种结构就返回 null。 */
export function cooRootOf(companionDir: string | null): string | null {
  if (!companionDir) return null;
  const root = resolve(companionDir, '..', '..', '..');
  return existsSync(join(root, 'resources', 'app')) ? root : null;
}

const COMPANION = findCompanionDir();
const COO_ROOT = cooRootOf(COMPANION);

function envOr(key: string, fallback: string): string {
  const v = String(process.env[key] || '').trim();
  return v || fallback;
}

function joinOr(base: string | null, ...rest: string[]): string {
  return base ? join(base, ...rest) : '';
}

/**
 * 记忆库目录（内含 entries.jsonl / .index / 日期子目录的 md）。
 *
 * ⚠️ 2026-10-29 改（群友报「装了是空的」）：原来找不到 companion 时会**悄悄**降级到
 * `process.cwd()/data/memory`。那是静默失败：面板空白、召回全空手，用户完全不知道为什么。
 * 现在降级路径**写成显式标记**，由 `describePaths().degraded` 和面板灯大声报出来。
 */
const FALLBACK_MEMORY_DIR = join(process.cwd(), 'data', 'memory');

export const DEFAULT_MEMORY_DIR = envOr(
  'FISHTOOLS_MEMORY_DIR',
  joinOr(COMPANION, 'workspace', 'memory') || FALLBACK_MEMORY_DIR,
);

/** 记忆路径是不是降级了（降级 = 大概率找不到 Coo 数据目录，功能会"看起来是空的"）。 */
export function isDegradedMemoryDir(memoryDir: string): boolean {
  if (!memoryDir) return true;
  if (memoryDir === FALLBACK_MEMORY_DIR) return true;
  // 落到扩展自身安装目录里也算降级（说明没找到 Coo 树）
  try {
    const target = resolve(memoryDir);
    const rel = relative(resolve(HERE), target);
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) return true;
    return process.platform === 'win32'
      ? target.toLowerCase() === resolve(FALLBACK_MEMORY_DIR).toLowerCase()
      : target === resolve(FALLBACK_MEMORY_DIR);
  } catch {
    return false;
  }
}

/** 表情索引 + 表情文件目录（必须和 worlds.qqbot 的 emojiDir 一致）。 */
export const DEFAULT_STICKER_INDEX = envOr(
  'FISHTOOLS_STICKER_INDEX',
  joinOr(COMPANION, 'data', 'sticker-index.json'),
);
export const DEFAULT_EMOJI_DIR = envOr('FISHTOOLS_EMOJI_DIR', joinOr(COMPANION, 'stickers'));

/** qq_image 的图片库（和表情库刻意分开）。 */
export const DEFAULT_IMAGE_DIR = envOr(
  'FISHTOOLS_IMAGE_DIR',
  joinOr(COO_ROOT, 'resources', 'app', 'build', 'cortico', 'bots', 'cormini', 'images'),
);

/** ffmpeg 默认留空 = 走 PATH；配置里写死绝对路径换机器就废。 */
export const DEFAULT_FFMPEG = envOr('FISHTOOLS_FFMPEG', '');

/** 给「诊断/首启」用：一次把这些路径的解析结果摊开，方便用户自己核对。 */
export function describePaths(): Record<string, string> {
  return {
    companionDir: COMPANION || '(未找到)',
    cooRoot: COO_ROOT || '(未找到)',
    memoryDir: DEFAULT_MEMORY_DIR,
    stickerIndex: DEFAULT_STICKER_INDEX,
    emojiDir: DEFAULT_EMOJI_DIR,
    imageDir: DEFAULT_IMAGE_DIR,
    ffmpeg: DEFAULT_FFMPEG || '(PATH)',
  };
}

/**
 * 中文诊断文案：给「首启/面板/日志」直接用。
 * 群友看不到路径解析过程，所以必须有人话解释 —— 这是修「装了是空的」的一部分。
 */
export function diagnosePaths(): { ok: boolean; problems: string[]; advice: string } {
  const problems: string[] = [];
  if (!COMPANION) {
    problems.push(
      '没找到 Coo 的 companion 目录（正常应该是 <Coo>/data/home/companion）。' +
        '这说明扩展和 Coo 不在同一棵树里，或者 Coo 装在非常规位置。'
    );
  }
  if (isDegradedMemoryDir(DEFAULT_MEMORY_DIR)) {
    problems.push(
      `记忆目录降级到了 ${DEFAULT_MEMORY_DIR} —— 这个位置不是 Coo 的数据目录，` +
        '所以面板会显示"一条记忆都没有"，召回也永远是空的。'
    );
  }
  const advice = problems.length
    ? '解决：① 确认扩展是通过 Coo 的「扩展安装」入口装的（不要手动把文件夹拷到别处）；' +
      '② 或者在鱼脑设置里把「记忆目录」手动指到 <Coo>/data/home/companion/workspace/memory；' +
      '③ 或者设环境变量 FISHTOOLS_DATA_DIR 指向 <Coo>/data/home/companion。'
    : '路径正常。';
  return { ok: problems.length === 0, problems, advice };
}
