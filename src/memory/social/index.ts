/**
 * social —— 鱼脑 B 站「只读」模块（自 cortico-world-social-media@0.6.4 移植）。
 *
 * 供 fishtools 后续注册 fish_bili_* 工具使用；本步只搬读能力：
 *   - search   搜索视频         → adapter.search
 *   - video    视频详情 + 字幕   → adapter.video + adapter.subtitles
 *   - comments 读评论           → adapter.comments
 *   - feed     推荐流           → adapter.nextVideo（B 站 adapter 没有该方法，见下）
 *
 * cookie：源包用 secret `SOCIALMEDIA_BILIBILI_COOKIE`（ctx.secret）。本步按任务要求
 * 先直接读 process.env.SOCIALMEDIA_BILIBILI_COOKIE（现有登录态），不改 Chrome profile。
 * 统一到 Chrome profile 是后续步骤。
 *
 * 注意：源包的推荐流 `nextVideo` 只实现在 douyin / kuaishou，bilibili.ts 里**没有**
 * 这个方法（world.ts 里 socialmedia_feed 遇 bilibili 会直接抛「该平台尚未提供推荐流浏览」）。
 * 因此这里的 feed() 提供一个明确报错的占位，待后续补 bilibili 推荐流实现。
 */
import { BilibiliPlatform } from './bilibili.ts';
import { PlatformError } from './types.ts';
import type { CommentTarget, Video } from './types.ts';

export * from './types.ts';
export {
  BilibiliPlatform,
  cleanCookie,
  normalizeTarget,
  numericId,
  parsePlatformJson,
  safeAssetUrl,
  videoId,
} from './bilibili.ts';

/** 源包 config.ts 里定义的 secret 名：SOCIALMEDIA_SECRET。 */
export const COOKIE_SECRET = 'SOCIALMEDIA_BILIBILI_COOKIE';

/** 当前 cookie 来源：先读环境变量（本步不改 Chrome profile）。 */
export function readCookie(): string {
  return process.env[COOKIE_SECRET] ?? '';
}

let instance: BilibiliPlatform | null = null;

/** 取单例 adapter；传入 cookieProvider 可显式换源（测试/后续接 Chrome profile）。 */
export function bilibili(cookieProvider?: () => string): BilibiliPlatform {
  if (cookieProvider) return new BilibiliPlatform(cookieProvider);
  if (!instance) instance = new BilibiliPlatform(readCookie);
  return instance;
}

/** 搜索视频：adapter.search(query, page, signal)。 */
export async function search(query: string, page = 1, signal?: AbortSignal) {
  return bilibili().search(query, page, signal);
}

/**
 * 看视频详情 + 字幕：adapter.video(input, part, signal) + adapter.subtitles(video, signal)。
 * 字幕读取失败不抛错，降级为 { available: false, reason }（对齐 world.ts 的 socialmedia_video）。
 */
export async function video(input: string, part = 1, signal?: AbortSignal) {
  const adapter = bilibili();
  const v = await adapter.video(input, part, signal);
  let subtitles: unknown;
  try {
    subtitles = await adapter.subtitles(v, signal);
  } catch (e) {
    subtitles = { available: false, reason: e instanceof Error ? e.message : '字幕未读取' };
  }
  return { video: v, subtitles };
}

/** 读评论：adapter.comments(target, page, signal, cursor)。顶层翻页传上一页返回的 nextCursor。 */
export async function comments(
  input: CommentTarget,
  page = 1,
  signal?: AbortSignal,
  cursor?: string,
) {
  return bilibili().comments(input, page, signal, cursor);
}

/**
 * 推荐流占位。源包 bilibili adapter 没有 nextVideo（仅 douyin/kuaishou 有），
 * socialmedia_feed 在 B 站上本就不通；这里显式报错，待后续补 B 站推荐流再实现。
 */
export async function feed(_seen: string[] = [], _signal?: AbortSignal): Promise<Video> {
  throw new PlatformError(
    'B 站未提供推荐流（源包 nextVideo 仅 douyin/kuaishou 实现），请用 search 或 video 代替。',
    'invalid',
  );
}
