/**
 * sanitize.ts —— 入库前脱敏 / 出站号码闸（2026-10-29 小助手6号）
 *
 * 口径（主人 2026-10-29 03:2x 拍板）：
 *   「只脱一定不该存的」—— 手机号 / 身份证 / 银行卡 / 密码 / token 密钥；
 *   **QQ 号、群号保持明文**（认人、认场子、跨群隔离全靠它，打码等于把记忆弄瞎）。
 *
 * 为什么要这一层：记忆是**永久**落盘的（entries.jsonl 只追加、不删行），
 * 一旦把主人的手机号、别人的身份证、一把 token 写进去，事后想拔出来就得改历史。
 * 入库时拦一次，比事后清洗便宜两个数量级。
 *
 * 实测存量（2026-10-29 03:20，1456 条有效）：手机号 0 个、身份证 0 个，
 * 只有 212 个 `@QQ号` 和 42 条聊到「token/密码」字眼（都是玩笑），所以这一层
 * 主要是给**未来**的消息兜底，不是清洗存量。
 *
 * 纯函数、零依赖。故意用「高置信度」模式：宁可漏，不可把正常聊天改成星号。
 */

export type ScrubResult = {
  text: string;
  /** 命中了多少处 */
  hits: number;
  /** 命中的类别（日志/面板用） */
  kinds: string[];
};

/** 手机号打码：138****1234（留首 3 尾 4，够认"是不是同一个号"，不够拨） */
const RE_PHONE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
/** 身份证：留首 3 尾 2 */
const RE_IDCARD = /(?<!\d)\d{17}[\dXx](?!\d)/g;
/**
 * 银行卡：16~19 位连续数字（QQ/群号最多 12 位，不会误伤），只留尾 4。
 *
 * 2026-11-10 收紧（89dd 评估 §3.3 / R6）：原来只排除「前一位是数字」，于是
 * URL 路径里的内容站 id 也被当卡号打码 —— 知乎 `zhuanlan.zhihu.com/p/1983565967167599814`、
 * 头条 `.../article/7642818379610407433/`、番茄 `.../page/7564065830518918169` 全被打成
 * `***************9814`，正文损坏。实测 seen.jsonl 里 5 处 16~19 位长数字**全是** URL 路径 id，
 * 没有一处是真卡号。
 *
 * 现在：前一位是 `/`、`:`、`.`、`_`、`-` 或字母的一律不碰（这些是 URL 路径 / 键值 / 版本号 / 下划线 id
 * 的上下文，正常聊天里没人这么写银行卡），裸数字照旧打码。
 * 仍然遵守本文件的老口径「宁可漏，不可把正常内容改成星号」。
 */
const RE_BANKCARD = /(?<![\d\/.:_\-A-Za-z])\d{16,19}(?!\d)/g;

/**
 * 账号级标识（2026-11-10 补，89dd §3.3）：`org_01M5P31TPKZPEMWNQH0HNYA84R` 这种
 * 字母+数字混排的账号 id，之前一条规则都不覆盖，原样入库。opencode 控制台 URL 里带 7 行。
 *
 * 收紧口径（避免误伤英文词）：前缀后必须 ≥8 位、且这一串里**至少有一个数字**——
 * `user_profile` / `team_member` / `org_chart` 这类正常的词一个数字都没有，不碰。
 */
const RE_ACCT_ID = /(?<![A-Za-z0-9])(?:org|user|team)_(?=[A-Za-z0-9]{8,})(?=[A-Za-z0-9]*\d)[A-Za-z0-9]+/g;

/**
 * 本机地址 + 端口（2026-11-10 补，R8）：`127.0.0.1:19870`、`localhost:17789`。
 * 端口指认「本机跑着什么服务」，要打；回环地址本身留着（不打的话 URL 就不成样子了）。
 * 非回环的公网/内网 IP 连地址一起盖掉。
 */
const RE_IP_PORT = /(?<![\d.])((?:\d{1,3}\.){3}\d{1,3}):(\d{2,5})(?!\d)/g;
const RE_LOCALHOST_PORT = /(?<![A-Za-z0-9.\-])(localhost):(\d{2,5})(?!\d)/gi;

/**
 * 本地绝对路径（2026-11-10 补，R8）：`file:///path/to/Coopanion/workspace/x.html`、`<local-path>\...`、
 * `/home/xxx/...`。记忆里留着「盘符 + 目录」等于把她机器怎么摆的写进永久库。
 * `file://` 整段盖；盘符也一起盖（不保留「记忆库在 E 盘」这条线索）。
 */
const RE_FILE_URL = /file:\/\/\/[^\s"'`<>|，。；、）】]*/gi;
const RE_WIN_PATH = /(?<![A-Za-z0-9_.:\/])([A-Za-z]:[\\/][^\s"'`<>|，。；、）】]*)/g;
const RE_POSIX_PATH = /(?<![A-Za-z0-9_.:\/])\/(?:Users|home|root|tmp|var|opt|mnt|private)\/[^\s"'`<>|，。；、）】]*/g;
/** 「密码是 xxx / password: xxx」只留 label，值打星 */
const RE_PASSWD = /((?:密码|口令|passwd|password|pwd)\s*(?:是|为|[:：=])\s*)(\S{4,})/gi;
/**
 * 2026-10-29 补漏（万轮模拟测试实测）：「支付密码是 8 8 6 6 2 0」——有人把密码
 * 用空格 / 短横隔开念，`\S{4,}` 一个字符都抓不到，原样进了库。
 * 这里专门补「密码标签 + 被空格/短横隔开的数字串」。
 */
const RE_PASSWD_SPACED = /((?:密码|口令|passwd|password|pwd)\s*(?:是|为|[:：=])\s*)(\d[\d\s\-]{2,}\d)/gi;
/** 「token 是 xxx / api_key: xxx / 密钥：xxx」只留 label */
const RE_TOKEN = /((?:token|api[_-]?key|secret|密钥|秘钥)\s*(?:是|为|[:：=])\s*)([A-Za-z0-9_\-.]{8,})/gi;
/** 裸的云密钥前缀 */
const RE_BARE_KEY = /(?<![A-Za-z0-9])(?:sk|ghp|xoxb|AKIA)-?[A-Za-z0-9_\-]{12,}/g;

function maskKeep(keepHead: number, keepTail: number, s: string): string {
  const n = s.length;
  if (n <= keepHead + keepTail) return '*'.repeat(n);
  return s.slice(0, keepHead) + '*'.repeat(n - keepHead - keepTail) + s.slice(n - keepTail);
}

/**
 * 脱敏一段文本。没有命中就原样返回（连对象都不新建，调用方可以直接比 `hit`）。
 */
export function scrubSensitive(input: string): ScrubResult {
  const src = String(input ?? '');
  if (!src) return { text: src, hits: 0, kinds: [] };
  let out = src;
  let hits = 0;
  const kinds: string[] = [];
  const apply = (re: RegExp, kind: string, fn: (m: string, ...rest: string[]) => string) => {
    let n = 0;
    out = out.replace(re, (...args) => {
      n++;
      const m = String(args[0]);
      const groups = args.slice(1, -2).map((x) => String(x ?? ''));
      return fn(m, ...groups);
    });
    if (n > 0) {
      hits += n;
      kinds.push(`${kind}×${n}`);
    }
  };

  // 先跑带 label 的（它们要保留前缀），再跑裸模式，避免 label 被后一步吃掉
  // 注意顺序：空格隔开的那条必须在通用 \S{4,} 之前 —— 否则通用版先把第一个数字吃掉。
  apply(RE_PASSWD_SPACED, 'password', (m, label) => `${label}***`);
  apply(RE_PASSWD, 'password', (m, label) => `${label}***`);
  apply(RE_TOKEN, 'token', (m, label) => `${label}***`);
  apply(RE_BARE_KEY, 'cloudkey', (m) => `${m.slice(0, 3)}***`);
  // 2026-11-10 新增三类（顺序：路径最先，免得路径里的长数字被后一步当卡号）
  apply(RE_FILE_URL, 'localpath', () => 'file:///[本地路径]');
  apply(RE_POSIX_PATH, 'localpath', () => '[本地路径]');
  apply(RE_WIN_PATH, 'localpath', () => '[本地路径]');
  apply(RE_ACCT_ID, 'acctid', (m) => `${m.slice(0, m.indexOf('_') + 1)}***${m.slice(-3)}`);
  apply(RE_IP_PORT, 'ipport', (m, host) =>
    /^127\./.test(host) ? `${host}:****` : '***.***.***.***:****',
  );
  apply(RE_LOCALHOST_PORT, 'ipport', (m, host) => `${host}:****`);
  apply(RE_PHONE, 'phone', (m) => maskKeep(3, 4, m));
  apply(RE_IDCARD, 'idcard', (m) => maskKeep(3, 2, m));
  apply(RE_BANKCARD, 'bankcard', (m) => maskKeep(0, 4, m));

  if (!hits) return { text: src, hits: 0, kinds: [] };
  return { text: out, hits, kinds };
}

/** 只要文本的便捷版（不命中返回原串本身）。 */
export function scrubText(input: string): string {
  const r = scrubSensitive(input);
  return r.hits ? r.text : input;
}

/** 数组版：给注入块/上下文行批量脱敏，返回有没有脏东西。 */
export function scrubAnyDirty(texts: string[]): { dirty: boolean } {
  for (const t of texts) if (scrubSensitive(t).hits > 0) return { dirty: true };
  return { dirty: false };
}
