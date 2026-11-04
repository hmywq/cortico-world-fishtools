/**
 * types.ts —— 从 cortico-world-social-media@0.6.4 的 src/platform.ts 提取的
 * 只读工具所需类型（CommentTarget / Video / PlatformError）。
 * 写操作相关类型（SendReceipt / VisibilityReport / NotificationPage / Account / FocusMention 等）
 * 不在只读范围内，未搬。
 */

/** B 站评论定位：oid=视频 aid 或动态 id；type=1 视频 / 11、17 动态。 */
export interface CommentTarget {
  oid: string;
  type: number;
  root: string;
  parent: string;
}

/** 视频详情（含分 P 列表）。 */
export interface Video {
  kind?: 'video' | 'images';
  ownerId?: string;
  publishedAt?: number;
  id: string;
  aid: string;
  cid: string;
  title: string;
  description: string;
  author: string;
  durationSec: number;
  cover: string;
  url: string;
  parts: Array<{ cid: string; title: string; durationSec: number }>;
}

export class PlatformError extends Error {
  readonly kind: 'auth' | 'rate' | 'rejected' | 'network' | 'invalid';
  constructor(
    message: string,
    kind: 'auth' | 'rate' | 'rejected' | 'network' | 'invalid' = 'invalid',
  ) {
    super(message);
    this.kind = kind;
  }
}
