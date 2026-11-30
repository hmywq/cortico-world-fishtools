/**
 * 鱼脑（World）：表情包候选查询与模型明确选图。
 *
 * 设计边界：
 *  · 只做 qqbot 那个 World 做不到/没做的事：**按情绪列出表情包候选**；
 *  · 发送复用既有通道（表情包交回 qq_send 的 [表情包:…]）。
 *  · 设置全部走 webUi().config 的三组配置，改了即时生效（`ctx.cfg` 是活引用）。
 */
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir, appendFile, copyFile, readdir, stat } from 'node:fs/promises';
import { existsSync, statSync, appendFileSync, mkdirSync, openSync, closeSync, readSync as fsReadSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, basename } from 'node:path';
import type { Server } from 'node:http';
import { startStarServer } from './server.ts';
import type { Language } from 'cortico/core/language.ts';
import type { EventEnvelope, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { FISHTOOLS_ID, fishtoolsConfigGroups, nativeFishtoolsConfigGroups, readNativeFishtoolsSettings, resolveEnabledModules, type FishToolsConfigSection } from './config.ts';
import { FISHBRAIN_CANDIDATE } from './candidate-status.ts';
import { EventFoldGate, normalizeFoldConfig } from './fold.ts';
import { NightWatch, normalizeWatchConfig } from './watch.ts';
import { spawn, execFileSync } from 'node:child_process';
import { setIdentity, currentIdentity, selfLabel, isSelfName as _idIsSelfName, isOwnerName as _idIsOwnerName } from './identity.ts';
import { loadIndex, listStickerCandidates, summarise, updateStickerMeta, bumpStickerUses, stickerCountsFile, loadStickerCounts, recordStickerPick, recordStickerSent, saveStickerCounts, stickerSenseLine, stickerCountsLine } from './sticker.ts';
import { checkSpeech, renderVerdict } from './speech.ts';
import { loadEntries, appendEntries, entriesRevision, isRecallableEntry, uniqueRecallEntries, type Entry } from './memory/store.ts';
import { appendWorldMemory, maintenanceOwnsArchive } from './memory/write-port.ts';
import type { WorldMemoryWriteRequest } from './memory/write-port.ts';
import { transactEntries } from './memory/txn.ts';
import { withFileSetBarrier } from './memory/file-set.ts';
import { memoryDataRevision } from './memory/dependencies.ts';
import { lookupImageSeen, recordImageSeen } from './memory/phash.ts';
// 2026-11-03（P2 两刀）：入库闸（本地规则）+ 模型闸（判据判定）。
import { gateEntries, topReasons, type GateStats } from './memory/ingestgate.ts';
import { judgeEntries, type JudgeResult, type JudgeDeferredBatch } from './memory/ingestjudge.ts';
// 2026-11-06（P0）：模型闸失败不再整批放行 —— 判不了的批冻结、下一轮重判、到期隔离。
import { appendDeferred, appendToQuarantine, loadDeferred, pendingJudgeFile, quarantineJudgeFile, queueStats, saveDeferred, type DeferredBatch } from './memory/judgequeue.ts';
// 2026-11-06（P0）：台账按天/按大小轮转 + 孤儿 emotion 清理 + 废弃备份外迁。
import { appendLedgerLine, runP0Maintenance } from './memory/ledger.ts';
import { JUDGE_REJECT_POLICY_VERSION, appendJudgeRejectRows, loadJudgeRejects, shouldRejudge } from './memory/judge-reject.ts';
import { loadHits, foldHits, recordHits, compactHits } from './memory/hits.ts';
import { extractEntries } from './memory/extract.ts';
import { guardScan } from './memory/shihaiguard.ts';
import { checkHealth, renderHealth, type HealthInput } from './memory/health.ts';
import { buildSearchIndex, search, type Hit, type SearchIndex } from './memory/search.ts';
import { gateHits, scopeKeyOf, crossAllowed } from './memory/gate.ts';
import { canSee, subjectOf } from './memory/privacy.ts';
import { recallReranked, queryTerms } from './memory/rerank.ts';
import { loadPropositionEntries, propositionScopeAudit } from './memory/props.ts';
// P0-3（2026-11-10）：只读影子召回 —— 只投影 + 记台账，不注入、不写 entries
import { appendShadowAudit, projectHits } from './memory/shadow.ts';
import { loadIdentityBook, classify, learn, type IdentityBook } from './brain/identity.ts';
import { syncOnce as syncMedia, loadMediaEntries } from './brain/media.ts';
import {
  DEFAULT_PURPOSE_CONFIG, EMPTY_STATE as EMPTY_PURPOSE, evaluatePurposeTick, collectMaterials,
  applyFired, applySkipped, loadState as loadPurposeState, saveState as savePurposeState,
  inQuietHours, localDay,
  type PurposeState, type PurposeIntent,
} from './brain/purpose.ts';
import { readBehavior, readBehaviorAuto, renderBehavior, type BehaviorState } from './brain/behavior.ts';
// 2026-10-30（P0-#5）：`formatRuleAlert` 不再从这里用 —— 铁律提醒改由 world.ts 现场拼一行索引
import { loadRules, formatRulesDigest, matchRules, isRuleAlertText, clearRulesCache, type Rule } from './memory/rules.ts';
import { mineRules, appendPending, loadPending, savePending, adoptPending, formatPendingDigest } from './memory/rulemine.ts';
import { loadChatAlias, saveChatAlias, type ChatAlias } from './memory/chatalias.ts';
import { aliasLookup, aliasIds } from './memory/alias.ts';
import { buildHandleTable, handleOf } from './memory/handle.ts';
import { seedDrafts, renderDrafts } from './memory/shihaiseed.ts';
import { deriveMood, renderMoodLine } from './memory/moodderive.ts';
import { inventoryCapabilities, renderCapabilitiesShort } from './memory/toolself.ts';
import { suggestLinks, renderLinkSuggest, suggestPointers, renderPointerSuggest, suggestSourcesForText } from './memory/shihailink.ts';
import { openShihaiStore, writePoint, appendMeaning, linkPoints, appendPointer, setMoodByRef } from './memory/shihaiwrite.ts';
import { flowFrom, renderFlow } from './memory/shihaiflow.ts';
import { checkSentence, renderCheck } from './memory/shihaicheck.ts';
import { appendSeen, listSeen, searchSeen, renderSeen, seenByPointer, seenStats, unfilledSeen, entriesFromSeen } from './memory/seen.ts';
import { appendExperiences, formatExperiences, searchExperiences, experienceStats, loadExperiences, type ExperienceKind, type ExperienceRecord } from './memory/experience.ts';
import {  } from './memory/social/index.ts';
import { buildTimeline, renderTimelineLine, dayDetail, renderDayDetail, dayOf } from './memory/timeline.ts';
import { sidecarById, readSidecar, appendSidecar, sidecarPath, type SidecarRow } from './memory/sidecar.ts';
import { provBatch } from './memory/provenance.ts';
import { loadAnnotations as loadEmotionAnnotations, scoreEntries, appendEmotions, loadEmotions } from './memory/emotion2.ts';
import { loadHookIndex } from './memory/hooks.ts';
import { formatMemoryBlockRich } from './memory/inject.ts';
import { pickByQuota, poolLabel } from './memory/pools.ts';
import { isWhoQuestion, whoLookup } from './memory/who.ts';
import { relativeWhen } from './memory/context.ts';
import { coreQuery, resolveTimeWindow } from './memory/timequery.ts';
// ⑦ 学习 / ③ 容量（2026-10-29 6号）：consolidate() 以前生产里零调用，这里接真实入口。
import {
  checkCapacity, indexOverBudget, loadMaintainState, recordCapacity, runScheduledConsolidation,
  type MaintainState,
} from './memory/maintain.ts';
import { computeSelfNumbers } from './brain/selfstate.ts';
// 识海备份（2026-10-30 主人拍板）：识海 compact() 会原地重写丢掉 op 历史，而它自己零备份。
// 备份**跟着 Coo 的生命周期走**；逻辑只有一份（memory/shihaibackup.ts），CLI 也 import 它。
import {
  runShihaiBackup,
} from './memory/shihaibackup.ts';
// 情绪状态机（2026-10-29，照人味的结构；主人提醒后改的方向）
import { EMPTY_MOOD, driftMood, moodHint, moodValence, reactToText, type MoodState } from './memory/emotion.ts';
// ⑧⑩ shadow 接线（2026-10-29）：只记录"她本来会怎么判/会不会玩"，**不改变任何实际行为**。
// 为什么先 shadow：47 号万轮实测阈值全是拍的（私聊 32.7% 不回、主动开口恒 0、busy 挡 75.3%），
// 直接开闸等于拿主人当试验田。先跑 24h 拿分布，再标阈值、再真正生效。
import { shadowJudge, loadState as loadReasonState, type ShadowState as ReasonShadowState } from './brain/reason-shadow.ts';
import { shadowPlayTick, loadPlayState, type PlayShadowState } from './brain/play-shadow.ts';
import { harvestGameNotes } from './brain/gamelearn.ts';
// 主人 QQ 自动推断（2026-10-29）：空配置下的跨会话放行全靠它
import { inferOwner } from './memory/owner.ts';
// 路径体检（2026-10-29）：修「装了是空的」—— 路径不降级要大声报出来
import { describePaths, diagnosePaths, isDegradedMemoryDir } from './paths.ts';
// 说法扩展（2026-10-29 桌宠需求一）：别拿原话硬对
import { describeVariants, expandQuery } from './memory/expand.ts';
// 情绪状态落盘（原子写，避免断电把状态写坏）
import { writeTextAtomic } from './memory/store.ts';
import { computePanelLamps, type Lamp } from './brain/status.ts';
// 视觉记忆（2026-10-29）：看过的表情包/图片。主人原话「根本不记得之前看过」。
import { appendVisual, loadVisual, looksLikeImage, stickerMarkerOf, visualFile, visualToEntries, type VisualRecord } from './memory/visual.ts';
// 笔记本（2026-10-29 按桌宠实测）：她手写的 PARTNER/rules/knowledge/handoffs 也要能被检索到
import { loadNotes } from './memory/notes.ts';
// 2026-10-30（H2c）：交接重认的「按锚点捞」要能跨冷库 —— 稀有关系（例如「会吼的剑 + 坐标」）
// 一辈子只命中一次，热库只留近 14 天，不翻冷库就等于永远想不起来。
import { loadCold, coldContains, invalidateColdCache, loadColdIndex } from './memory/splitdb.ts';
// 2026-10-30（fish_memory(action="recall")）：识海只读数据源 + 对齐/渲染（都不 import 识海的包，自己重放 journal）
import { loadPoints, matchPoints, pointersIn, shihaiLoadStats } from './memory/shihai.ts';
import { MOODS } from './memory/shihaitypes.ts';
import { factCheck } from './factcheck.ts';
import { suggestFlowEntry, flowPrompt } from './flow.ts';
import { fallbackMood } from './mood.ts';
import { align as alignReceipt, renderReceipt } from './memory/fishrecall.ts';
import { readFeastDay, renderFeastDay, recordFeastMoment, settleFeastDay, feastDateOf, feastDateNow, feastDatePrevious, feastSummaryText } from './memory/feastday.ts';
import { fpOfEntry } from './memory/fingerprint.ts';
// 2026-10-30（D-2）入库判重要按**入库时的脱敏口径**比正文，否则永远不相等（见 normText 注释）
import { scrubSensitive, scrubText } from './memory/sanitize.ts';
// 2026-10-30（V-1）本地向量召回：任何一步不可用 → **什么都不传**（等价纯 BM25）
// 2026-10-30（N-1）：独立第二道闸「这句不是话题」（[调用]/[系统]/做了:/选了第 N 项/[星邮消息]）。
// 注意：**不要并进 isMetaTalk** —— 那条是"元对话"判据，混一起会误杀真命题。
import { isNotATopic } from './memory/noise.ts';
// 2026-10-30（串区应急）发送前硬校验：to 必须合法、正文协议残渣要砍、正文里不许出现别的地址
// 2026-11-04：`guardSend` 只 import 没接线（发送发生在 qqbot 包，跨包拦不到），
// 先摘掉这个假接线，不留「看起来防了其实没防」的代码。函数本身留在 sendguard.ts。
// 2026-10-30（收尾）**元对话判据同源**：统一用 memory/metatalk.ts 的纯函数，world.ts 不再自己写一份
// （fix-memory 那份还修了"query ≤11 字时真答案被误判"的门槛：≥12 字才算整句照抄）。
import { isMetaTalk as isMetaTalkShared } from './memory/metatalk.ts';
// 2026-10-30（L-1）冷库回捞（C 方案）：**锚点/专有名词字面命中才翻**，语义回指只做加速
import { coldRecall } from './memory/coldrecall.ts';
// 2026-10-30（S-2）「他没回时怎么说话」—— 本轮只做 shadow（只算只记日志，不进前缀、不触发 nudge）
import { shadowSilence, silenceHint } from './memory/silence.ts';
// 复习回路（2026-10-29 接线）：decay 算保真度（措辞用）、touch 标记"刚被想起"
import { recallFidelity, fidelityHintOf } from './memory/decay.ts';
import { touchMemories } from './memory/touch.ts';
// 批注本（2026-10-29）：主人定的思路 —— 不另开一本账，而是"翻到那条记忆、在旁边打标注"。
import { annotationsByEntry, annotationsFile, appendAnnotation, canAnnotate, loadAnnotations, renderAnnotated, type Annotation } from './memory/annotate.ts';
import { loadMind, saveMind, addWant, listMind, doneMind, dropMind } from './mind.ts';
import { loadNotes as loadLearnNotes, saveNotes, addNote, searchNotes, forgetNote, type NoteKind } from './learn.ts';
import { loadSummaries, createPerceptSummary, appendSummary, perceptEventFromEntry, summaryQuality, buildSummaryPrompt, type PerceptEvent } from './perceive.ts';
import { loadGoals, saveGoals, addGoal, addGap, markGoal, listGoals, type GapKind } from './goals.ts';
// humanlike 三块替身（2026-10-31 主人 m02876 批准）：交情 / 作息 / 一起过的时间，为卸 humanlike 做准备
import { loadAffinity, saveAffinity, handleAffinityGet, handleAffinityAdjust, handleAffinityList, renderAffinityPrompt, DEFAULT_AFFINITY_CONFIG, type AffinityGetArgs, type AffinityAdjustArgs } from './affinity.ts';
import { loadLife, saveLife, renderLifePrompt, snapshotText, fishLifeSet, fishLifeEvent, fishLifeNow, deriveMoodFromShihai, type LifeContext } from './life.ts';
import { loadTogether, saveTogether, fishTogetherNote, fishTogetherThread, fishTogetherRecall, fishTogetherResolve, renderTogetherPrompt, togetherWho, TOGETHER_DEFAULTS, type NoteArgs, type ThreadArgs, type RecallArgs, type ResolveArgs } from './together.ts';

/**
 * 2026-11-01：她自己是谁 —— 用于把她**发出去**的消息也按同样格式写进 memory。
 *
 * 主人原话：「鱼脑不会记住你说的话」「除非我引用了，不然你根本不知道你自己说过什么」「必须补」。
 * QQ 号是机器人账号；昵称用于 memory 行里的说话人（和入站行同格式）。
 */
const oneLine = (v: unknown, max = 300): string => String(v ?? '').split(String.fromCharCode(10)).join(' ').split(String.fromCharCode(13)).join(' ').trim().slice(0, max);
const requestedEntryId = (query: string): string => /(?:^|\s|，|,)id\s*=\s*([^\s，,]{4,})/.exec(query)?.[1] ?? '';
/** 自己的账号与显示名来自配置（2026-11-04 打包前抽出，源码不留号码） */
const SELF_QQ = (): string => currentIdentity().selfQQ;
const SELF_NAME = (): string => selfLabel();

/**
 * 牌局账用词表（2026-11-04）：星邮狼人杀事件里 `game.ownRole` 是英文身份（实测 villager / witch），
 * 账要写成人能读的中文；未列到的原样保留，不猜。
 */
const ROLE_CN: Record<string, string> = {
  villager: '村民',
  werewolf: '狼人',
  wolf: '狼人',
  seer: '预言家',
  witch: '女巫',
  hunter: '猎人',
  guard: '守卫',
  idiot: '白痴',
  cupid: '丘比特',
  elder: '长老',
  jester: '小丑',
  judge: '判官',
};
const STATUS_CN: Record<string, string> = {
  scheduled: '还没开',
  night_gods: '第一夜',
  night: '夜里',
  day: '白天',
  vote: '投票中',
  finished: '打完了',
  closed: '散了',
};
const WINNER_CN: Record<string, string> = {
  werewolf: '狼人',
  wolves: '狼人',
  villager: '好人',
  villagers: '好人',
  good: '好人',
};


const ENV_PROMPT_FILE = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
/** 2026-10-30 修复（P0-#5）：「本轮已推」的判定窗口 —— 30 分钟内给过她的 id 不再重复插入。 */
const PUSHED_TTL_MS = 30 * 60 * 1000;

/* ───────── 小道具：时间替身（2026-11-01） ─────────
 * 原来钉在 persona.ts 里（Coo 本体，一升级就被冲掉），按主人 11:31 的要求搬到插件层。
 * 模型自己不知道现在几点；这个工具只是把系统时钟如实念一遍，不做任何推断。
 */
const SYSTEM_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** 时区偏移标签：优先 `longOffset`（Node 18+ 给 "GMT+08:00"），拿不到就退回 UTC。 */
function tzOffsetLabel(tz: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(new Date());
    const name = parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
    return name.startsWith('GMT') ? name.replace('GMT', 'UTC') : 'UTC+00:00';
  } catch {
    return 'UTC+00:00';
  }
}

/**
 * 一行完整时间：`[now] 2026-11-01 11:28:27 星期日 · Asia/Shanghai (UTC+08:00)`。
 * 时区写错（不是 IANA 名）会自动退回系统时区，不让工具挂掉。
 */
function nowLine(tz: string): string {
  const d = new Date();
  const render = (zone: string): string => {
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    const time = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(d);
    const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: zone, weekday: 'long' }).format(d);
    return `[now] ${date} ${time} ${weekday} · ${zone} (${tzOffsetLabel(zone)})`;
  };
  try {
    return render(tz);
  } catch {
    return render(SYSTEM_TZ);
  }
}

export interface FishToolsWorldOptions {
  cfg: FishToolsConfigSection;
  secret: (name: string) => string | undefined;
  /** Trusted offline hosts may suppress this local listener; ordinary hosts keep it. */
  starServer?: boolean;
  readNativeStar?: (filters: unknown) => Promise<unknown>;
  readNativeDiagnostics?: () => unknown;
  readNativeStatus?: () => string;
  nativeUiAllowed?: () => boolean;
  readWorkspaceFiles?: (params: Record<string, unknown>) => Promise<unknown> | unknown;
  readWorkspaceFile?: (params: { path: string; revision: string }) => Promise<unknown> | unknown;
  readLearningState?: () => Promise<unknown> | unknown;
  decideSkill?: (body: { action: 'approve' | 'retire'; targetId: string; expectedVersion: string }) => Promise<unknown> | unknown;
}

export class FishToolsWorld implements World {
  /** 装配层校验：World 实例的 id 必须与定义里的 id 一致，否则整个 World 判为 missing。 */
  readonly id = FISHTOOLS_ID;
  private host: WorldHost | null = null;
  /** Installed by trusted Core assembly, never by a model/config field. A
   * retired integrated capability must not silently reactivate legacy paths. */
  private integratedMemory(): boolean {
    return (this.host as (WorldHost & { memoryRuntimePort?: { mode?: string } }) | null)?.memoryRuntimePort?.mode === 'integrated';
  }

  attachNativeStarReader(readNativeStar: (filters: unknown) => Promise<unknown>): void {
    if (typeof readNativeStar !== 'function') throw new Error('STAR_READER_REQUIRED');
    Object.defineProperty(this.opts, 'readNativeStar', {value: readNativeStar, enumerable: true, configurable: true});
  }

  attachNativeDiagnosticsReader(readNativeDiagnostics: () => unknown): void {
    if (typeof readNativeDiagnostics !== 'function') throw new Error('NATIVE_DIAGNOSTICS_READER_REQUIRED');
    Object.defineProperty(this.opts, 'readNativeDiagnostics', {value: readNativeDiagnostics, enumerable: true, configurable: true});
  }

  attachNativeUiPolicy(nativeUiAllowed: () => boolean): void {
    if (typeof nativeUiAllowed !== 'function') throw new Error('NATIVE_UI_POLICY_REQUIRED');
    Object.defineProperty(this.opts, 'nativeUiAllowed', {value:nativeUiAllowed, enumerable:true, configurable:true});
  }

  readNativeMemorySettings() {
    return readNativeFishtoolsSettings(this.opts.cfg);
  }

  onHandoffEnded(): void {
    const port = (this.host as (WorldHost & { memoryRuntimePort?: { onHandoffEnded?: () => void } }) | null)?.memoryRuntimePort;
    port?.onHandoffEnded?.();
  }
  /** 事件折叠闸（2026-11-01）：高频来源攒够 K 条折成一行摘要，原文留事件库按需展开。 */
  private foldGate: EventFoldGate | null = null;
  /** 守夜（2026-11-04）：她不在时接住高价值外部事件，够了才叫醒一次。 */
  private nightWatch: NightWatch | null = null;
  /** chatKey → 上次用表情包的时间戳（冷却）。 */
  private readonly stickerCooldown = new Map<string, number>();
  /** chatKey → 最近用过的文件名（避免连着同一张）。 */
  private readonly recentlyUsed = new Map<string, Set<string>>();
  /** 记忆召回：entries.jsonl 的 10 分钟缓存（文件变化才重读），避免每轮都扫盘。 */
  private memoryCache: { at: number; mtime: number; rev: string; policy?: string; entries: ReturnType<typeof loadEntries> } | null = null;
  /** 环境块缓存：同样的内容不要每轮重算（保护 prompt 前缀缓存）。 */
  private memoryBlockCache: { at: number; block: string; stamp?: string } | null = null;
  /**
   * 2026-11-06（P0）：ENV_PROMPT.md 里真实引用了哪些 `{{fishtools.xxx}}`。
   * 前缀只算被引用的块 —— 未被引用的块（life / together / affinity / memory / identity …）
   * 以前也会被无脑计算，其中 lifeBlock() 每轮都会 loadPoints() 重放 510KB 的识海 journal，
   * 还顺手 lifeTick()+saveLife() 写盘。这些副作用对前缀零贡献，现在全部跳过。
   */
  private envPromptRefsCache: { at: number; refs: Set<string> } | null = null;
  /** 入库循环防重入（2026-11-06：pending 重判也在这个循环里，重叠会重复抢批）。 */
  private ingestBusy = false;
  /** 检索日志（retrieve.jsonl）路径。 */
  private retrieveLogFile(): string {
    return join(String(this.opts.cfg.memory?.dir ?? ''), 'retrieve.jsonl');
  }

  private readonly opts: FishToolsWorldOptions;

  constructor(opts: FishToolsWorldOptions) {
    // 不用 TS 的「参数属性」写法：Node 的类型剥离跑不了它，写成普通字段就能直接 import 做单测
    this.opts = opts;
    // 身份表：谁是我、谁是主人，全部来自配置（换个人用只改这里）
    try { setIdentity((opts.cfg as Record<string, unknown> | undefined)?.identity); } catch { /* 没配就不认人 */ }
  }

  /** 归档游标：只把「上次之后的新消息」落盘，重启不重扫。 */
  private archiveCursor = 0;
  private archiveTimer: ReturnType<typeof setInterval> | null = null;
  /** 增量抽取：每个归档 md 已经抽到第几行（记在 data/memory/.ingest-state.json）。 */
  private ingestState: Record<string, number> | null = null;
  /** 最近一次"真记住"（抽到新命题）：面板要实时显示，不能造假。 */
  private lastIngestAt = 0;
  private lastIngestAdded = 0;
  private lastIngestText = '';
  private ingestTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * ⑦ 学习：巩固（consolidate 六算子）的检查定时器。
   * 以前这套算子只有 test/pipeline.test.mjs 在调，生产代码零调用 = 「学了从不整理」。
   * 现在按间隔检查：默认启动 5 分钟后看一眼、之后每 30 分钟看一眼，两天内只要跑过一次就跳过。
   */
  private maintainTimer: ReturnType<typeof setInterval> | null = null;
  private maintainBusy = false;
  private maintainState: MaintainState | null = null;
  /**
   * 识海备份（2026-10-30 主人拍板）：**备份跟着 Coo 的生命周期走**，不放外部巡检。
   * 每 6 小时查一次、**每天最多真跑一次**（闸记在 `memory/shihai-backup/_last.json`），
   * 启动后 5 分钟先跑一次（不跟启动抢）。实现全在 `memory/shihaibackup.ts`，这里只管定时。
   */
  private shihaiBackupTimer: ReturnType<typeof setInterval> | null = null;
  private shihaiBackupBusy = false;
  /** ③ 容量：索引超预算的告警节流（同一口气里只喊一次，别每轮刷屏）。 */
  private lastIndexWarnAt = 0;
  /**
   * ⑤ 索引跨轮缓存（2026-10-29 19:2x 主人拍板改）：
   * 库 2.7k 条时建一次索引 ~450ms，早就超过 300ms 预算。原来**每 1.5s 轮询**（有事件时）
   * 和**每次 fish_memory 调用**都整库重建一次 —— 纯烧 CPU，还把 1.5s 轮询拖住。
   * 现在按「条目版本」缓存（entries.jsonl + 命题文件的 mtime/size），版本没变就直接用；
   * 版本变了先在后台重建（不阻塞 tick），重建完之前先用旧索引 —— 最多晚一两分钟看到新条目，
   * 换来轮询不再被 450ms 卡住。
   */
  private idxCache: { version: string; index: SearchIndex; entries: Entry[] } | null = null;
  private idxLastBuildMs = 0;
  /** 归档解析失败告警的节流（30 分钟一次，别刷屏） */
  private lastParseWarnAt = 0;

  /** Route the authoritative hot-store append through the host publication barrier when available. */
  private async appendMemoryEntries(
    file: string,
    entries: Entry[],
    options: Parameters<typeof appendEntries>[2],
    operation: string | WorldMemoryWriteRequest,
  ) {
    const request = typeof operation === 'string' ? { operation, files: [file] } : operation;
    return appendWorldMemory(this.host, request, entries, () => appendEntries(file, entries, options));
  }
  /**
   * 铁律提醒节流（2026-10-29 16:0x 事故后加）：
   *   · `ruleAlertAt`：每条规矩上次提醒的时间 —— 同一条 10 分钟内只提醒一次
   *   · `ruleAlertTimes`：最近 60 秒内推过几次提醒 —— 上限 6 次，超了就停，
   *     不是「嫌多」，是**回环的报警器**：正常聊天一天也用不到这个量。
   */
  private ruleAlertAt = new Map<string, number>();
  private ruleAlertTimes: number[] = [];
  /**
   * 2026-10-30 修复（P0-#5）：**本轮已经给她看过的 id**（内存态，不落盘、不碰任何记忆数据）。
   *
   * 自动回想 / 铁律提醒 / fish_memory / 常驻铁律块 四条通道以前各推各的：
   * 同一条原文能被自动回想推一次、她查一次又贴一次、铁律块每轮再灌一次全文（实测铁律提醒 21 次/小时、
   * 每次全篇）。现在四路共用这一份集合：命中过的不再重复插入。
   * 存 `Map<id, 时间>` 而不是 Set —— 靠 TTL 自然过期，「本轮」= 最近 30 分钟，不用另开清理任务。
   * key 约定：记忆条目用 entry id；铁律用 `rule:r01`（它没有 entry id）。
   */
  private pushedIds = new Map<string, number>();
  /**
   * 2026-10-30 修复（R4）：需要重试的归档事件 → 已经试了几次。
   * 游标现在推进到「最后一个成功处理的事件」，认不出的那条会停在原地重试；
   * 但**永久认不出**的消息不能让游标卡死（那会把后面所有消息一起拖住），所以试满 5 次就跳过并大声告警。
   */
  private archiveRetry = new Map<number, number>();
  /**
   * 2026-10-30 修复（P0-#10）常驻「人物卡」的原料 —— 每个场子最近出现的几个人 + 各自最近一句原话。
   *
   * 为什么用内存环形而不是读文件：她要的是「见到人就在」，不能每次去翻归档 md（那是检索的路）。
   * 归档链路本来就把 `parseQqLine` 的说话人名字和正文解析出来了，这里顺手留一份就行
   * —— **不落盘、不新增任何数据文件**（主人 2.0 图里「心光」那段：一直亮着的灯）。
   * key 用 `scopeKeyOf()` 归一后的场子键（`g915679169` / `p1728` / `pet`），天然不跨场子。
   */
  private recentPeople = new Map<string, {
    label: string;
    at: number;
    people: Array<{ name: string; text: string; at: number }>;
  }>();
  /**
   * 2026-10-30 修复（P0-#10）：人物卡的渲染缓存（5 分钟）。
   * 为什么要缓存：卡片进 system 前缀，**内容一抖动前缀缓存就全失效、成本反升**
   * （Lead 2026-10-30 明确要求"同样的状态出同样的文本"）。这里把"同一场子 + 同一版本原料"
   * 的渲染结果钉住 5 分钟，顺带让相对时间只用粗档（刚刚/刚才/早些）。
   */
  private cardsCache: { at: number; key: string; stamp: string; block: string } | null = null;
  /**
   * 2026-10-30（状态卡·悬着没回）：每个场子「她最后一次说话」的时间（scopeKey → ms）。
   * 用途：人物卡里那一行「谁的那句还悬着没回」——判据是**别人最后说话之后她还没说过话**。
   * 只记在内存里，重启后为空（那时卡片只会少一行，不会错报成"都回了"）。
   */
  private selfSpokeAt = new Map<string, number>();
  /** ② 她最近一次「自己发东西」的时间（qq_send / dsh_send / speaking）—— 判断「想起来了」是不是已经晚了。 */
  private lastSelfSendAt = 0;
  /** ① 素材补位：上次跑的时间（5 分钟节流） */
  private lastReachMaterialAt = 0;
  /**
   * ① 素材补位：已经补过的 life.reach 游标。
   * ⚠️ 2026-10-29 修的坑：这两个字段以前**只被赋值、从来没声明** —— Node 的类型剥离运行时不检查，
   * `this.reachMaterialDone` 读出来是 undefined，`undefined.has()` 每 6 分钟炸一次
   * （09:41 开始刷屏，因为那之前人味一直没发过 life.reach，代码根本没走到这一行）。
   * 教训：**运行时无类型检查 = 声明漏了不会报错，只会安静地定时炸**。
   */
  private reachMaterialDone = new Set<string>();
  /** ⑦/面板：本次开机累计打码条数（给状态灯用） */
  private scrubbedTotal = 0;
  /** 面板：自动回想里"空手"的次数（注入成功次数已经在 autoRecallCount） */
  private recallEmptyCount = 0;
  /** 视觉记忆：当前参与检索的条数（面板/日志用） */
  private lastVisualCount = 0;
  /** 笔记本：当前参与检索的条数（面板/日志用） */
  private lastNoteCount = 0;
  /** 情绪状态机（2026-10-29）：心情是个"会漂移、被对话触发"的状态，不是每句话一个分数 */
  private moodState: MoodState | null = null;
  private moodSavedAt = 0;
  /** ⑧ shadow 状态 */
  private reasonShadow: ReasonShadowState | null = null;
  /** ⑩ shadow 状态 */
  private playShadow: PlayShadowState | null = null;
  /** ⑩ shadow：上次评估时间（10 分钟一次，别每个 tick 都算） */
  private lastPlayShadowAt = 0;
  /** 每个会话最近一条消息是谁说的（身份判定用，只存最近 50 个会话） */
  private lastSpeakers = new Map<string, string>();
  /** 自动推断的主人 QQ（30 分钟缓存） */
  private ownerQqCache: { at: number; qq: string } | null = null;
  private ownerQqLogged = false;
  /** ② 身份沉淀的去重（同 QQ 同一天只写一次） */
  private identityLearnDay = '';
  private identityLearnedToday = new Set<string>();
  /** 记忆总量（有效命题数）+ 今日新增，面板底部条要报实数。 */
  private memTotal = 0;
  private memTodayAdded = 0;
  /** 自动回想：盯着事件库里的新 QQ 消息，自己检索、自己把结果塞回上下文。 */
  private recallTimer: ReturnType<typeof setInterval> | null = null;
  private watchCursor = 0;
  private lastAutoRecallAt = 0;
  private autoRecallCount = 0;
  private chatAlias: ChatAlias | null = null;
  private chatAliasAt = 0;
  /** 主循环节拍器：定时抓「上次摘要之后的新条目」，压一条感知摘要（2026-10-31 主人拍板「发电机」）。 */
  private cycleTimer: ReturnType<typeof setInterval> | null = null;
  /** 世界启动时刻（给星图运行面板显示"跑了多久"） */
  private startedAt = 0;
  /** 星图服务实际监听端口（0 = 没起来） */
  private starServingPort = 0;
  private lastCyclePushAt = 0;
  private lastCycleEntryAt = 0;
  /** 2026-11-03：识海提示的节流与定时器（原来「写识海」挂在「有新对话」分支里，没新对话就永不发）。 */
  private shihaiNudgeTimer: ReturnType<typeof setInterval> | null = null;
  private lastShihaiNudgeAt = 0;
  /** 节拍器「按事触发」计分器（2026-10-31 主人 m02986）：主人的话 +3 / 群里 @我 +1 / 写识海 +5 / 新话头动机 +4，累计 ≥12 提前敲。 */
  private cycleScore = 0;
  private lastPunchAt = 0;
  /** 复盘格（后台八格第一个，2026-10-31 主人「开始」）：定时回头看，有该记的教训/雷点/偏好就提醒用 fish_annotate 打批注。 */
  private reviewTimer: ReturnType<typeof setInterval> | null = null;
  private lastReviewAt = 0;
  private dailyHealthTimer: ReturnType<typeof setInterval> | null = null;
  private lastHealthDay = '';
  private lastReviewPushAt = 0;
  /** 3D 星图小服务（2026-10-31 主人要前端）：只绑 127.0.0.1，随 world 启动/停止。 */
  private starServer: Server | null = null;
  private starPort = 0;

  private chatAliasDirty = false;
  /**
   * V-01b（integrator 32 号 §2「to 参数越权」）：只记录最近 30 分钟**真的投递过消息**的
   * 会话 key，用途仅限于校验 to 是否合法，绝不用来替她猜收件人。
   */
  private liveConvs = new Map<string, number>();
  /** W8-锚：每个会话最近 3 条它自己说的话，用来把「刚才在聊什么」当第二路查询 */
  private recentUtter = new Map<string, string[]>();
  private archiveStateFile(): string {
    return join(dirname(this.opts.cfg.sticker.indexFile), 'fishtools-archive.json');
  }

  async start(host: WorldHost): Promise<void> {
    this.stopping = false;
    this.host = host;
    this.startedAt = Date.now();
    // 事件折叠闸（2026-11-01）：高频来源折成一行摘要；配置每次 tick 现读 cfg.fold，WebUI 改了即生效。
    if (!this.integratedMemory()) try {
      const logLine = (message: string): void => {
        const logger = host.log as unknown as { info?: (m: string) => void; warn?: (m: string) => void };
        if (typeof logger.info === 'function') logger.info(message);
        else if (typeof logger.warn === 'function') logger.warn(message);
      };
      this.foldGate = new EventFoldGate(FISHTOOLS_ID, () => normalizeFoldConfig(this.opts.cfg.fold), logLine);
      this.foldGate.start(host);
      // 守夜：与折叠闸互补——折叠闸吞纯噪声，守夜接住「会叫醒她」的那类，攒够分才叫一次。
      try {
        const watchDir = join(String(this.opts.cfg.memory?.dir ?? ''), '..', 'watch');
        this.nightWatch = new NightWatch(
          () => normalizeWatchConfig((this.opts.cfg as { watch?: unknown }).watch),
          async () => {
            const v = this.systemIdleSec();
            return v < 0 ? null : v;
          },
          watchDir,
          FISHTOOLS_ID,
          logLine,
        );
        this.nightWatch.start(host);
      } catch (error) {
        this.nightWatch = null;
        logLine(`[守夜] 启动失败：${(error as Error)?.message ?? String(error)}`);
      }
    } catch (error) {
      host.log.warn(`[鱼脑] 折叠闸启动失败：${(error as Error)?.message ?? String(error)}`);
      this.foldGate = null;
    }
    /**
     * 启动时先做路径体检（2026-10-29 加，修「装了是空的」）。
     *
     * 为什么必须在启动时就喊：群友装上后看到的只是"面板空白、召回空手"，
     * 完全不知道是路径没解析对。在这里一次性把结论打进日志，出问题时一眼可见。
     */
    if (!this.integratedMemory()) try {
      const diag = diagnosePaths();
      if (!diag.ok) {
        host.log.warn(`[鱼脑] 路径体检不通过：${diag.problems.join(' ｜ ')}`);
        host.log.warn(`[鱼脑] ${diag.advice}`);
      } else {
        host.log.info(`[鱼脑] 路径正常：记忆目录 ${describePaths().memoryDir}`);
      }
    } catch (err) {
      host.log.warn(`[鱼脑] 路径体检本身出错：${(err as Error).message}`);
    }
    // 记忆沉淀：把 QQ 对话按「天/会话」落盘到工作区，她以后能自己翻。
    // 设计取舍：不做 LLM 摘要（会烧钱、world 也没有自己的模型通道），只做**忠实归档**；
    // 她需要时用 list_files / grep_files 自己查。零 token，纯本地。
    if (!this.integratedMemory()) try {
      const raw = await readFile(this.archiveStateFile(), 'utf8');
      const st = JSON.parse(raw) as { cursor?: number };
      if (typeof st.cursor === 'number' && st.cursor >= 0) this.archiveCursor = st.cursor;
    } catch {
      // 第一次跑：从「现在」开始，不把历史一次性倒进工作区
      this.archiveCursor = Math.max(0, host.store.latestCursor() - 50);
    }
    const sec = Math.max(30, Math.min(3600, Number(this.opts.cfg.memory?.intervalSec) || 120));
    if (!this.integratedMemory()) {
      this.archiveTimer = this.ownedInterval(() => void this.archiveTick(), sec * 1000);
      this.archiveTimer.unref?.();
      this.ownedTimeout(() => void this.archiveTick(), 4000);
    }
    // 自动回想：每 1.5s 看一次事件库，来了新消息就先检索记忆，命中就当成「想起来了」推回上下文。
    // 这是「大脑装在她身上」的关键一步：不是等她主动调 fish_memory，而是被消息触发。
    this.watchCursor = host.store.latestCursor();
    // V-02：原来没有 .catch —— 逃逸异常只进 unhandledRejection，游标又已推到批末，
    //       这一批剩下的事件就永久不会再被回想了（就是 P0-3 那个 bug 的 throw 版）。
    if (!this.integratedMemory()) this.recallTimer = this.ownedInterval(
      () =>
        void this.autoRecallTick().catch((err: unknown) => {
          try {
            console.warn('[fishtools] autoRecallTick 逃逸异常：' + String((err as Error)?.message || err));
          } catch {
            /* 连日志都失败就算了，绝不能让定时器挂掉 */
          }
        }),
      1500
    );
    this.recallTimer?.unref?.();
    // 增量抽取：进一句就长一条记忆。独立定时器，空闲也跑（5 分钟一次；启动 8 秒后先跑一遍）。
    if (!this.integratedMemory()) {
      this.ingestTimer = this.ownedInterval(() => void this.ingestNewArchive().catch(() => undefined), 5 * 60 * 1000);
      this.ingestTimer.unref?.();
      this.ownedTimeout(() => void this.ingestNewArchive().catch(() => undefined), 8000);
    }
    // ⑦ 学习 / 整理：把 consolidate() 六算子接进运行流程（以前生产零调用）
    this.scheduleMaintain();
    // 识海备份：跟着 Coo 生命周期走（每 6 小时查、每天最多真跑一次、启动 5 分钟后先跑）
    if (!this.integratedMemory()) this.scheduleShihaiBackup();
    // 主循环节拍器（③动机到期 / ⑥学习缺口 / ⑤心流入口）：让八格不空转，定时软提示。
    this.scheduleCycle();
    this.scheduleShihaiNudge();
    // 2026-11-02：启动 8 秒后核对一次「事件 vs md」缺口（被强杀时唯一可查的证据）
    if (!this.integratedMemory()) { const _r = this.ownedTimeout(() => { void this.replayMissed().then(() => this.reportArchiveGap()).catch(() => undefined); }, 6000); _r.unref?.(); }
    // 复盘格（后台八格第一个）：定时回头看，提醒用 fish_annotate 打复盘批注（30 分钟一次，独立于感知节拍器）。
    this.scheduleReview();
    if (!this.integratedMemory()) this.scheduleDailyHealth();
    // 3D 星图（2026-10-31 主人要前端）：起一个只听 127.0.0.1 的小服务，
    // 独立网页发 scene（不被应用外壳包着），数据直接读记忆文件。起不来不影响世界运行。
    if ((!this.integratedMemory() || typeof this.opts.readNativeStar === 'function') && this.opts.starServer !== false) try {
      const memDir = String(this.opts.cfg.memory?.dir ?? '').trim();
      const bundlePath = fileURLToPath(new URL('../dist/star.js', import.meta.url));
      const started = await startStarServer({
        port: 17789,
        memDir,
        bundlePath,
        log: (m) => host.log.info(m),
        // 节拍器/复盘的时间戳只在内存里，这里给面板一份实时快照
        statusHtml: () => this.renderStatusHtml(),
        ...(this.integratedMemory() ? { nativeData: {
          readGraph: async (filters: Record<string, unknown>) => {
            if (this.opts.nativeUiAllowed?.() !== true || !this.opts.readNativeStar) throw new Error('FISHBRAIN_LOCAL_HTTP_REQUIRED');
            return this.opts.readNativeStar({ limit: 6000, ...filters });
          },
          readSettings: () => this.readNativeMemorySettings(),
          readDiagnostics: () => {
            if (this.opts.nativeUiAllowed?.() !== true || !this.opts.readNativeDiagnostics) throw new Error('FISHBRAIN_DIAGNOSTICS_UNAVAILABLE');
            return this.opts.readNativeDiagnostics();
          },
          allowed: () => this.opts.nativeUiAllowed?.() === true,
          coreConfigUrl: process.env.CORTICO_WEB_CONFIG_URL || 'http://127.0.0.1:17788/api/config',
          readWorkspaceFiles: this.opts.readWorkspaceFiles,
          readWorkspaceFile: this.opts.readWorkspaceFile,
          readLearningState: this.opts.readLearningState,
          decideSkill: this.opts.decideSkill,
        }, settingsBundlePath: fileURLToPath(new URL('../dist/fishbrain-settings.js', import.meta.url)), settingsStylePath: fileURLToPath(new URL('../dist/fishbrain-settings.css', import.meta.url)) } : {}),
        runtime: () => ({
          startedAt: this.startedAt,
          port: this.starServingPort,
          cycle: {
            lastEntryAt: this.lastCycleEntryAt,
            lastPushAt: this.lastCyclePushAt,
            intervalSec: Math.max(180, Math.min(3600, Number(this.opts.cfg.memory?.recall?.unified?.cycleSec) || 600)),
          },
          review: {
            lastAt: this.lastReviewAt,
            lastPushAt: this.lastReviewPushAt,
            intervalSec: 1800,
          },
        }),
      });
      if (started) {
        this.starServingPort = started.port;
        this.starServer = started.server;
        this.starPort = started.port;
      }
    } catch (err) {
      host.log.warn(`[鱼脑·星图] 起服务失败（不影响记忆功能）：${(err as Error).message}`);
    }
    host.log.info(
      `fishtools 已就绪：表情包 + 记忆归档（每 ${sec}s 落一次盘）+ 自动回想（1.5s 轮询）+ 巩固（每 ${
        Math.round((Number(this.opts.cfg.memory?.consolidate?.checkEverySec) || 1800) / 60)
      } 分钟查一次）`
    );
  }

  /**
   * 惰性自愈（2026-10-31 主人追问第三种情况）：用着用着 Ollama 挂了，
   * embed 调用失败时当场触发一次拉起，不等 60s 轮询。节流 5 分钟，别刷屏/吃 CPU。
   */

  /**
   * 向量服务拉起（2026-10-31 主人要求）：Coo 启动时主动探活 Ollama + bge-m3，
   * 不通就 spawn 起来，重试 3 次，全程记日志不静默失败。
   *
   * 关键：spawn 用 `detached + unref`，让 Ollama 独立于 Coo 进程 ——
   * Coo 重启不会顺带把 Ollama 杀掉（这正是主人担心的「你重启了它死掉了」）。
   * 模型目录 OLLAMA_MODELS 指到 E 盘（红线：不装 C 盘）。
   */

  /**
   * 每轮结束钩子（Coo 契约）：数轮次，每 20 轮提醒她回看有没有值得记识海的。
   * 从识海（shihai）搬来的节拍 —— shihai.enabled=false 后这条抓手不能跟着没了。
   * 主人 03:38 问：这条是「让她尽量写」的实际抓手。阈值照旧 20 轮，文案工具名换成 fish_*。
   */
  onTurnEnded(): void {
    if (this.integratedMemory()) return;
    try {
      const every = 20; // 对齐识海 consolidateEvery 默认 20
      this.turns += 1;
      if (this.turns < every) return;
      this.turns = 0;
      void this.host
        ?.pushEvent({
          type: 'fishtools.consolidate',
          source: 'fishtools',
          origin: 'internal',
          ts: new Date().toISOString(),
          senderKey: 'fishtools.consolidate',
          contextDelivery: 'deliver',
          text: `识海：已经聊了 ${every} 轮。回头看这 ${every} 轮，如果有真正值得留下的（用户新说的关于自己的事、一起做过的事、你自己查到的结论），用 fish_note(action="remember") 记 1 到 2 条，并给一句 gist；点之间如果有明确的同人/同事/同天关系，顺手 fish_link。没有就跳过，不要为了记录而记录。`,
        })
        .catch(() => undefined);
      this.remindUnfilledSeen();
    } catch {
      /* 节拍提醒失败不影响主循环 */
    }
  }

  /**
   * 闲逛见闻提醒：扫见闻层里「只看没写感受」的行，带线索提一句，一天最多 3 次，不糊脸。
   *
   * 2026-11-10（89dd 评估 §7.3 ②）加 owner-side 判断：这条提醒是 contextDelivery:'deliver'，
   * **当场子往上下文里投** —— 在群里投，就等于当着所有人念她看了什么（clue 还是 what 的前 20 字）。
   * 所以只在主人这一侧（桌宠 / 主人私聊）投；拿不准就不投（宁可不提醒）。线索本身也过一遍脱敏。
   */
  private remindUnfilledSeen(): void {
    try {
      // 2026-11-10 修（原状：这里的 `cfg` 是裸标识符，本文件没有模块级 cfg → 运行时
      // ReferenceError: cfg is not defined，被下面那个 catch 吃掉，这条见闻提醒一直没投过）：
      // 改成 this.opts.cfg.memory?.dir。owner-side 闸与脱敏已就位 —— 只在主人这一侧、一天 ≤3 次。
      const memDir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (!memDir) return;
      if (!this.currentIsOwnerSide()) return;
      const today = new Date();
      const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      if (this.seenRemind.day !== day) this.seenRemind = { day, count: 0 };
      if (this.seenRemind.count >= 3) return;
      const unfilled = unfilledSeen(memDir);
      if (!unfilled.length) return;
      this.seenRemind.count += 1;
      const clue = unfilled.slice(0, 3).map((r) => `「${scrubText(String(r.what).slice(0, 20))}」`).join('、');
      void this.host
        ?.pushEvent({
          type: 'fishtools.seen-remind',
          source: 'fishtools',
          origin: 'internal',
          ts: new Date().toISOString(),
          senderKey: 'fishtools.seen-remind',
          contextDelivery: 'deliver',
          text: `见闻层有 ${unfilled.length} 条「看过但没写反应」：${clue}${unfilled.length > 3 ? '…' : ''}。挑「你当时真说过一句带情绪/带判断反应」的补（fish_shihai(action="seen") write，source/ref/what 照旧，mine 填你当时那句**原话**——从你自己的话里原样取，不许编、不许润色）；一段最多补 2 条，凑不满就补 1 条，一条反应都没有就不写。没反应的跳过，别为了补而补。`,
        })
        .catch(() => undefined);
    } catch {
      /* ignore */
    }
  }

  private timerEpoch = 0;
  private stopping = false;
  private ownedTimeouts = new Set<ReturnType<typeof setTimeout>>();
  private ownedIntervals = new Set<ReturnType<typeof setInterval>>();

  private ownedTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout> {
    const epoch = this.timerEpoch;
    const timer = setTimeout(() => {
      this.ownedTimeouts.delete(timer);
      if (epoch === this.timerEpoch) callback();
    }, delay);
    this.ownedTimeouts.add(timer);
    return timer;
  }

  private ownedInterval(callback: () => void, delay: number): ReturnType<typeof setInterval> {
    const epoch = this.timerEpoch;
    const timer = setInterval(() => {
      if (epoch === this.timerEpoch) callback();
    }, delay);
    this.ownedIntervals.add(timer);
    return timer;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    // Invalidate queued callbacks before awaiting the final archive flush.
    this.timerEpoch++;
    for (const timer of this.ownedTimeouts) clearTimeout(timer);
    this.ownedTimeouts.clear();
    for (const timer of this.ownedIntervals) clearInterval(timer);
    this.ownedIntervals.clear();
    this.shihaiNudgeTimer = null;

    if (this.archiveTimer) clearInterval(this.archiveTimer);
    this.archiveTimer = null;
    // 2026-11-02 主人要求：退出前把待写队列冲一遍，别让重启吃掉最后 2 分钟的话。
    for (let i = 0; i < 40 && this.archiveBusy; i++) await new Promise((r) => setTimeout(r, 250));
    try { await this.archiveTick(); this.host?.log?.info?.('[归档] 退出前同步落盘完成'); } catch (e) { this.host?.log.warn?.(`[归档] 退出前最后落盘失败：${(e as Error).message}`); }
    if (this.recallTimer) clearInterval(this.recallTimer);
    this.recallTimer = null;
    if (this.ingestTimer) clearInterval(this.ingestTimer);
    this.ingestTimer = null;
    if (this.maintainTimer) clearInterval(this.maintainTimer);
    this.maintainTimer = null;
    if (this.shihaiBackupTimer) clearInterval(this.shihaiBackupTimer);
    this.shihaiBackupTimer = null;
    if (this.cycleTimer) clearInterval(this.cycleTimer);
    this.cycleTimer = null;
    if (this.reviewTimer) clearInterval(this.reviewTimer);
    this.reviewTimer = null;
    if (this.dailyHealthTimer) clearInterval(this.dailyHealthTimer);
    this.dailyHealthTimer = null;
    if (this.starServer) {
      try {
        this.starServer.close();
      } catch {
        /* 关不掉就算了，进程退出会带走 */
      }
      this.starServer = null;
      this.starPort = 0;
    }
    if (this.foldGate) {
      try {
        this.foldGate.stop();
        this.nightWatch?.stop();
        this.nightWatch = null;
      } catch {
        /* 关不掉就算了，进程退出会带走 */
      }
      this.foldGate = null;
    }
    this.host = null;
  }

  // ─────────────────────── ⑦ 学习：巩固定时器（2026-10-29 6号） ───────────────────────

  /** 排上巩固检查：启动后 firstCheckSec 看一眼，之后每 checkEverySec 看一眼（都可配）。 */
  private scheduleMaintain(): void {
    if (this.integratedMemory()) return;
    const m = this.opts.cfg.memory?.consolidate;
    const firstSec = Math.max(20, Math.min(6 * 3600, Number(m?.firstCheckSec) || 300));
    const everySec = Math.max(60, Math.min(12 * 3600, Number(m?.checkEverySec) || 1800));
    const t = this.ownedTimeout(() => void this.maintainTick(), firstSec * 1000);
    t.unref?.();
    this.maintainTimer = this.ownedInterval(() => void this.maintainTick(), everySec * 1000);
    this.maintainTimer.unref?.();
  }

  // ─────────────── 识海备份定时器（2026-10-30 主人拍板） ───────────────

  /**
   * 排上识海备份：启动后 5 分钟先看一次，之后每 6 小时看一次。
   * **「看」不等于「跑」**：真跑与否由 `_last.json` 里的日期决定（一天最多一次），
   * 所以 6 小时一次只是"给跨天留一个不超过 6 小时的响应窗口"。
   */
  private scheduleShihaiBackup(): void {
    const firstSec = 5 * 60;
    const everySec = 6 * 3600;
    const t = this.ownedTimeout(() => void this.shihaiBackupTick(), firstSec * 1000);
    t.unref?.();
    this.shihaiBackupTimer = this.ownedInterval(() => void this.shihaiBackupTick(), everySec * 1000);
    this.shihaiBackupTimer.unref?.();
  }

  // ─────────────────────── 复盘格（后台八格第一个，2026-10-31 主人「开始」） ───────────────────────

  /**
   * 排上复盘格：启动 60 秒先扫一次，之后每 30 分钟扫一次。
   * 复盘 = 事后回头看「这段时间我做错/说岔了没、踩了什么雷、有没有该记住的偏好/人设」，
   * 有就用 fish_annotate 打一条批注（判断类，≤80 字），没有就跳过。
   * 服务硬指标：三天内「没人问、我自己提一条批注」（11-03 闹钟验）。
   * 独立于感知节拍器（cycleTick 往前看压摘要，reviewTick 往后看打批注），别把两个提醒混在一条里。
   */
  private scheduleReview(): void {
    if (this.integratedMemory()) return;
    const t = this.ownedTimeout(() => void this.reviewTick().catch(() => undefined), 60_000);
    t.unref?.();
    this.reviewTimer = this.ownedInterval(() => void this.reviewTick().catch(() => undefined), 30 * 60_000);
    this.reviewTimer.unref?.();
  }

  private async reviewTick(): Promise<void> {
    if (this.integratedMemory()) return;
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return;
    const host = this.host;
    if (!host) return;

    const entries = loadEntries(join(dir, 'entries.jsonl'));
    if (!entries.length) return;
    const latest = entries.reduce((m, e) => Math.max(m, Date.parse(String(e.t ?? '')) || 0), 0);
    if (this.lastReviewAt === 0) {
      // 首次：从「现在」开始，不回头复盘历史
      this.lastReviewAt = latest;
      return;
    }
    const fresh = entries.filter((e) => (Date.parse(String(e.t ?? '')) || 0) > this.lastReviewAt);
    this.lastReviewAt = latest;
    // 少于 5 条新对话不值得复盘（避免空转推提醒）
    if (fresh.length < 5) return;

    const now = Date.now();
    if (now - this.lastReviewPushAt < 25 * 60_000) return;
    this.lastReviewPushAt = now;

    const sample = fresh
      .filter((e) => { const sp = String(e.src?.speaker ?? ''); return sp !== '桌宠' && !_idIsSelfName(sp); })
      .slice(-8)
      .map((e) => `· ${String(e.text ?? '').slice(0, 60)}`)
      .join('\n');
    try {
      await host.pushEvent({
        type: 'fishtools.review',
        source: 'fishtools',
        origin: 'internal',
        ts: new Date().toISOString(),
        senderKey: 'fishtools.review',
        contextDelivery: 'deliver',
        text: `【复盘】回头看一眼这段时间聊的：\n${sample || '（没什么实质对话）'}\n\n有没有「我说岔了 / 做错了」的地方、「踩过的雷」、或者「以后要记住的偏好 / 人设」？有就用 fish_annotate 给对应的记忆打一条批注（≤80 字，写判断、不抄原文，kind 用 雷点/犯错/偏好/人设）；没有就跳过，别硬凑。`,
      });
    } catch (err) {
      host.log.warn(`复盘推送失败：${(err as Error).message}`);
    }
  }

  /**
   * 每日健康一行 + 账本对账（2026-10-31 吸收实施单三道保险之二）。
   * 每天 00:20 后第一次触发：统计各库行数写一行 [鱼脑] 日志；
   * 对 entries/识海 journal/vectors 三个 append-only 文件做「前 N 行 sha256」对账，
   * 证明历史没被改坏（行数只增不减 + 前 N 行哈希不变）。
   */
  private scheduleDailyHealth(): void {
    if (this.integratedMemory()) return;
    const tick = () => void this.dailyHealthTick().catch(() => undefined);
    this.dailyHealthTimer = this.ownedInterval(tick, 60 * 60_000);
    this.dailyHealthTimer.unref?.();
    const t = this.ownedTimeout(tick, 30_000);
    t.unref?.();
  }

  private async dailyHealthTick(): Promise<void> {
    if (this.integratedMemory()) return;
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return;
    const host = this.host;
    if (!host) return;

    const now = new Date();
    const hm = now.getHours() * 60 + now.getMinutes();
    if (hm < 20) return; // 每天 00:20 之后才记（实施单同款时点）
    const dayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (this.lastHealthDay === dayKey) return;
    this.lastHealthDay = dayKey;

    const EOL = String.fromCharCode(10);
    const entriesFile = join(dir, 'entries.jsonl');
    // 识海真实路径是 shihai/profiles/default/journal.jsonl（原来漏了 profiles/default → 每天记「识海=0」）
    const shihaiJournal = join(dir, 'shihai', 'profiles', 'default', 'journal.jsonl');
    const vectorsFile = join(dir, 'vectors.jsonl');
    const emotionsFile = join(dir, 'emotions.jsonl');
    const provFile = join(dir, 'provenance.jsonl');
    const ledgerFile = join(dir, '..', '..', 'data', 'fishtools', 'ledger.json');

    const linesOf = (f: string): string[] => {
      if (!existsSync(f)) return [];
      try { return readFileSync(f, 'utf8').split(EOL).filter((l) => l.trim()); } catch { return []; }
    };
    const headHash = (f: string, lines: number): string => {
      const all = linesOf(f);
      if (lines <= 0 || all.length < lines) return '';
      return createHash('sha256').update(all.slice(0, lines).join(EOL), 'utf8').digest('hex');
    };

    const nEntries = linesOf(entriesFile).length;
    const nShihai = linesOf(shihaiJournal).length;
    const nVectors = linesOf(vectorsFile).length;
    const nEmotions = linesOf(emotionsFile).length;
    const nProv = linesOf(provFile).length;

    let nValid = 0;
    let nInvalid = 0;
    try {
      const entries = loadEntries(entriesFile);
      nValid = entries.filter((e) => !e.invalid && !e.hidden).length;
      nInvalid = entries.filter((e) => e.invalid).length;
    } catch { /* ignore */ }

    let prevLedger: any = null;
    try {
      if (existsSync(ledgerFile)) prevLedger = JSON.parse(readFileSync(ledgerFile, 'utf8'));
    } catch { prevLedger = null; }

    let ledger = 'OK';
    if (prevLedger) {
      const checkOne = (name: string, file: string, curLines: number, prev: any): boolean => {
        if (!prev || !prev.lines) return true;
        if (curLines < prev.lines) { ledger = `CHANGED（${name} 行数倒退）`; return false; }
        const curHead = headHash(file, prev.lines);
        if (curHead && prev.headHash && curHead !== prev.headHash) { ledger = `CHANGED（${name} 历史被改）`; return false; }
        return true;
      };
      checkOne('entries', entriesFile, nEntries, prevLedger.entries);
      if (ledger === 'OK') checkOne('shihai', shihaiJournal, nShihai, prevLedger.shihai);
      if (ledger === 'OK') checkOne('vectors', vectorsFile, nVectors, prevLedger.vectors);
    }

    const nextLedger = {
      date: dayKey,
      entries: { lines: nEntries, headHash: headHash(entriesFile, nEntries) },
      shihai: { lines: nShihai, headHash: headHash(shihaiJournal, nShihai) },
      vectors: { lines: nVectors, headHash: headHash(vectorsFile, nVectors) },
    };
    try {
      mkdirSync(dirname(ledgerFile), { recursive: true });
      writeFileSync(ledgerFile, JSON.stringify(nextLedger, null, 2), 'utf8');
    } catch { /* ignore */ }

    host.log.info(`[鱼脑] ${dayKey} 记忆=${nValid}(无效${nInvalid}) 识海=${nShihai} 情绪=${nEmotions} 证据=${nProv} 对账=${ledger}`);

    // 2026-11-06（P0）：每天一次记忆目录卫生 —— 台账轮转 / 孤儿 emotion 清理 / 废弃备份外迁。
    // 放这里是因为它在 00:20 后只跑一次，和「每日一行」同一个闸。
    try {
      const dataDir = join(dir, '..', '..', 'data', 'fishtools');
      const maint = runP0Maintenance(dir, dataDir, {});
      const em = maint.emotions;
      const bk = maint.backups;
      host.log.info(
        `[鱼脑·卫生] 台账轮转 ${maint.ledger.rotated} 本；情绪清 ${em.removed} 行` +
        `（孤儿 ${em.orphan} / 总 ${em.before} → ${em.after}）；废弃备份外迁 ${Math.round((bk.bytes / 1024 / 1024) * 100) / 100} MB（${bk.moved.length} 项）`,
      );
    } catch (err) {
      host.log.warn(`[鱼脑·卫生] 失败（不影响记账）：${(err as Error)?.message || err}`);
    }
  }

  // ─────────────────────── 主循环节拍器（2026-10-31 主人拍板「发电机」） ───────────────────────

  /**
   * 排上主循环节拍器：启动 15 秒先扫一次，之后每 cycleSec（默认 600s）扫一次。
   * 「扫」= 抓「上次摘要之后」的新条目 → 压成一句话存进感知（summaries.json）。
   *       有 cognition 就自己压并落盘；没 cognition（当前 Persona 未实现）就 pushEvent
   *       把「压摘要任务 + 素材」交给主模型去调 fish_check(action="perceive") save。
   */
  private scheduleCycle(): void {
    if (this.integratedMemory()) return;
    const everySec = Math.max(180, Math.min(3600, Number(this.opts.cfg.memory?.recall?.unified?.cycleSec) || 600));
    const t = this.ownedTimeout(() => void this.cycleTick().catch(() => undefined), 15000);
    t.unref?.();
    this.cycleTimer = this.ownedInterval(() => void this.cycleTick().catch(() => undefined), everySec * 1000);
    this.cycleTimer.unref?.();
  }

  /**
   * 2026-11-03（她实测报的）：**「写识海」的提示原来挂错了地方**。
   *
   * 它原来在 `cycleTick` 末尾那条 pushEvent 里（`if (!fresh.length) return;` 之后），
   * 也就是「这段时间有 N 条新对话」才顺带提一句。可她实测一天 0 次响 ——
   * 因为 `[节拍器] 敲了到期项 1 条（新条目 0 条）`，新条目经常是 0，那句提示压根不发。
   *
   * 现在拆成独立定时器，判据换成「**她自己说了多少话**」而不是「有多少新条目」：
   *   · 距上次识海写入 ≥ 6 小时（`shihaiMinGapHours` 可调）
   *   · 这期间她自己的话 ≥ 15 条（`shihaiMinOwnLines` 可调）
   *   · 每 2 小时最多敲一次
   * 文案里明写「没有就什么都不用做」，不逼她硬凑。
   */
  private scheduleShihaiNudge(): void {
    if (this.integratedMemory()) return;
    const everySec = 2 * 3600;
    const t = this.ownedTimeout(() => void this.shihaiNudgeTick().catch(() => undefined), 5 * 60 * 1000);
    t.unref?.();
    this.shihaiNudgeTimer = this.ownedInterval(() => void this.shihaiNudgeTick().catch(() => undefined), everySec * 1000);
    this.shihaiNudgeTimer.unref?.();
  }

  /** 识海提示：看「距上次写识海多久」+「这期间她说了多少话」，够了就敲一次。只读，不写任何数据。 */
  private async shihaiNudgeTick(): Promise<void> {
    if (this.integratedMemory()) return;
    const host = this.host;
    if (!host) return;
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return;
    const cfg = (this.opts.cfg.memory?.recall?.unified ?? {}) as Record<string, unknown>;
    const minGapH = Number(cfg.shihaiMinGapHours) > 0 ? Number(cfg.shihaiMinGapHours) : 6;
    const minOwn = Number(cfg.shihaiMinOwnLines) > 0 ? Number(cfg.shihaiMinOwnLines) : 15;

    const nowMs = Date.now();
    if (nowMs - this.lastShihaiNudgeAt < 2 * 3600 * 1000) return;

    try {
      // 上次识海写入时间：直接看 journal 的 mtime（不解析 727 行 op 日志，省一次全量读）
      const jf = join(dir, 'shihai', 'profiles', 'default', 'journal.jsonl');
      let lastWrite = 0;
      try {
        lastWrite = statSync(jf).mtimeMs;
      } catch {
        lastWrite = 0;
      }
      const sinceMs = Math.max(lastWrite, nowMs - minGapH * 3600 * 1000);
      if (nowMs - sinceMs < 60 * 60 * 1000) return; // 刚写过（或刚起来），这轮不问

      // 这期间她自己的话有多少条
      const entries = loadEntries(join(dir, 'entries.jsonl'));
      const own = entries.filter((e) => {
        const t = Date.parse(String(e.t ?? '')) || 0;
        if (t <= sinceMs) return false;
        const sp = String(e.src?.speaker ?? '') + String((e.src as Record<string, unknown>)?.spk ?? '');
        return _idIsSelfName(sp) || Boolean(currentIdentity().selfQQ && sp.includes(currentIdentity().selfQQ));
      });
      if (own.length < minOwn) return;

      const hours = Math.max(1, Math.round((nowMs - sinceMs) / 3600000));
      this.lastShihaiNudgeAt = nowMs;
      await host.pushEvent({
        type: 'fishtools.shihai.nudge',
        source: 'fishtools',
        origin: 'internal',
        ts: new Date().toISOString(),
        senderKey: 'fishtools.shihai',
        contextDelivery: 'deliver',
        text:
          '【该写识海了】这 ' + hours + ' 小时里你自己说了 ' + own.length + ' 句话。' +
          String.fromCharCode(10) +
          '有没有哪一件，你以后会想知道「当时我怎么想的」？' +
          String.fromCharCode(10) +
          '有 → 用 fish_note(action="remember") 记一条（一段经历 + 当时的感受 + 后来想法变了补一笔）。' +
          String.fromCharCode(10) +
          '没有 → 什么都不用做，这条就当没看见。',
      });
      host.log.info('[识海提示] 敲了（距上次 ' + hours + ' 小时，这期间她的话 ' + own.length + ' 条）');
    } catch (err) {
      host.log.warn('[识海提示] 失败：' + (err as Error).message);
    }
  }

  /**
   * 2026-11-02 主人要求：节拍器顺带敲③动机账 / ④目标簿（原来只敲①感知）。
   * 只读挑选 + 记账（mind.json 的 lastPushedAt/pushedCount、goal-reminded.json），不改业务判定。
   * 返回要拼进提示的行（0~2 行）；没有就返回空数组，整段不出现。
   */
  private dueLines(dir: string, dataDir: string): string[] {
    const out: string[] = [];
    const nowMs = Date.now();
    const DAY = 24 * 3600 * 1000;
    try {
      const f = join(dataDir, 'mind.json');
      const items = loadMind(f);
      const cand = items
        .filter((m) => !m.doneAt && !m.droppedAt && Number(m.intensity || 0) >= 0.6)
        .filter((m) => nowMs - (Date.parse(String(m.createdAt || '')) || nowMs) >= DAY)
        .filter((m) => nowMs - (Date.parse(String(m.lastPushedAt || '')) || 0) >= DAY)
        .sort((a, b) => Number(b.intensity || 0) - Number(a.intensity || 0));
      // 2026-11-04：原来只敲 cand[0] 一条 → 8 条未了结的动机账里，除最高强度那条，其余永远轮不到。
      // 现在一次最多敲 2 条（先「从没敲过的」，再按强度），每条仍各自守 1 天。总量由最后统一截到 3 条。
      const neverPushed = cand.filter((m) => !m.lastPushedAt);
      const picked = [...neverPushed, ...cand.filter((m) => m.lastPushedAt)].slice(0, 2);
      for (const m of picked) {
        out.push(`③ 还有件事没做：${m.text}（id=${m.id}，强度 ${Number(m.intensity || 0).toFixed(2)}，记于 ${String(m.createdAt).slice(0, 10)}${m.lastPushedAt ? '' : '，之前没敲过'}）→ 了结用 fish_want done id=${m.id}`);
        m.pushedCount = Number(m.pushedCount || 0) + 1;
        m.lastPushedAt = new Date().toISOString();
      }
      if (picked.length) {
        try { saveMind(f, items); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    try {
      const gf = join(dataDir, 'goals.json');
      const goals = loadGoals(gf);
      const rf = join(dataDir, 'goal-reminded.json');
      let reminded: Record<string, string> = {};
      try { reminded = JSON.parse(readFileSync(rf, 'utf8')); } catch { reminded = {}; }
      const cand = goals
        .filter((g) => g.status === 'open' || g.status === 'doing')
        .filter((g) => nowMs - (Date.parse(String(g.createdAt || '')) || nowMs) >= 2 * DAY)
        .filter((g) => nowMs - (Date.parse(String(reminded[g.id] || '')) || 0) >= DAY)
        .sort((a, b) => (Date.parse(String(a.createdAt)) || 0) - (Date.parse(String(b.createdAt)) || 0));
      // 同 ③：从「只敲最新一条」改成每次最多 2 条，先敲从没提醒过的，再按记下的先后。
      const neverReminded = cand.filter((g) => !reminded[g.id]);
      const pickedG = [...neverReminded, ...cand.filter((g) => reminded[g.id])].slice(0, 2);
      for (const g of pickedG) {
        out.push(`④ 挂着的目标：${String(g.text || '').slice(0, 80)}（id=${g.id}，${g.status === 'doing' ? '在做' : '还没开始'}，记于 ${String(g.createdAt).slice(0, 10)}${reminded[g.id] ? '' : '，之前没提醒过'}）→ 标进度用 fish_want(action="goal", op="mark") id=${g.id}`);
        reminded[g.id] = new Date().toISOString();
      }
      if (pickedG.length) {
        try { writeFileSync(rf, JSON.stringify(reminded, null, 2), 'utf8'); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    // 一次最多敲 3 条（避免一口气把上下文塞满）
    return out.slice(0, 3);
  }

  private async cycleTick(): Promise<void> {
    if (this.integratedMemory()) return;
    const epoch = this.timerEpoch;
    if (this.stopping) return;
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return;
    const host = this.host;
    if (!host) return;

    // 1. 抓「上次摘要之后」的新条目（entries.jsonl 的 t 是 ISO 时间戳）
    const entries = loadEntries(join(dir, 'entries.jsonl'));
    if (!entries.length) return;
    const latest = entries.reduce((m, e) => Math.max(m, Date.parse(String(e.t ?? '')) || 0), 0);
    if (this.lastCycleEntryAt === 0) {
      // 首次：从「现在」开始，不把历史一次性倒进摘要
      this.lastCycleEntryAt = latest;
      // 但③④ 到期的要敲（否则每次重启后要等满一个周期才可能出现）
      try {
        const _d0 = this.dueLines(dir, join(dir, '..', '..', 'data', 'fishtools'));
        if (_d0.length) {
          const NLC = String.fromCharCode(10);
          host.pushEvent({ type: 'brain.cycle.due', source: 'fishtools', senderKey: 'fishtools.cycle', origin: 'internal',
            text: '【主循环节拍器·到期】有到点的事：' + NLC + _d0.join(NLC) + NLC + '（要了结/标进度就用上面的 id；不想做也可以 drop 掉。）' });
          host.log.info('[节拍器] 首轮即敲到期项 ' + _d0.length + ' 条');
        }
      } catch { /* ignore */ }
      return;
    }
    const fresh = entries.filter((e) => (Date.parse(String(e.t ?? '')) || 0) > this.lastCycleEntryAt);
    // 2026-11-02：③④ 到期就敲一次（跟有没有新条目无关；没到期就整段不出现）
    const _due = this.dueLines(dir, join(dir, '..', '..', 'data', 'fishtools'));
    if (_due.length) {
      const NLC = String.fromCharCode(10);
      host.pushEvent({ type: 'brain.cycle.due', source: 'fishtools', senderKey: 'fishtools.cycle', origin: 'internal',
        text: '【主循环节拍器·到期】有到点的事：' + NLC + _due.join(NLC) + NLC + '（要了结/标进度就用上面的 id；不想做也可以 drop 掉，别让它一直挂着。' + (fresh.length ? '顺带把这段时间的 ' + fresh.length + ' 条新对话压成 1~2 句用 fish_check(action="perceive") save。' : '这段没有新对话，只处理这些。') + '）' });
      host.log.info('[节拍器] 敲了到期项 ' + _due.length + ' 条（新条目 ' + fresh.length + ' 条）');
    }
    if (!fresh.length) return;

    // 2. 生成压摘要素材（与 fish_check(action="perceive") recent 同构；截断过长的正文避免塞爆上下文）
    const events: PerceptEvent[] = fresh.map(perceptEventFromEntry).filter((event) => event.evidenceKind !== 'derived-summary');
    if (!events.length) return;
    const prompt = buildSummaryPrompt(events.map((event) => ({ ...event, text: event.text.slice(0, 240) })));
    const sumFile = join(dir, '..', '..', 'data', 'fishtools', 'summaries.json');

    // 3. 压摘要：有 cognition 就自己压并落盘；否则 pushEvent 交给主模型调 fish_check(action="perceive") save
    const cog = host.cognition;
    if (cog) {
      try {
        const res = await cog.request({ brief: prompt });
        if (epoch !== this.timerEpoch || this.stopping) return;
        if ('error' in res) {
          host.log.warn(`主循环节拍器压摘要失败：${res.error}`);
          return;
        }
        const text = String(res.text ?? '').trim();
        if (!text) return;
        appendSummary(sumFile, createPerceptSummary(events, text));
        this.lastCycleEntryAt = latest;
        host.log.info(`主循环节拍器：${fresh.length} 条新对话压成 1 条感知摘要`);
      } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
        host.log.warn(`主循环节拍器压摘要失败：${(err as Error).message}`);
      }
      return;
    }

    // 没 cognition（当前 Persona 未实现）→ 节流后 pushEvent 把「压摘要任务 + 素材」交给主模型
    const now = Date.now();
    if (now - this.lastCyclePushAt < 5 * 60 * 1000) return;
    this.lastCyclePushAt = now;
    try {
      await host.pushEvent({
        type: 'fishtools.cycle',
        source: 'fishtools',
        origin: 'internal',
        ts: new Date().toISOString(),
        senderKey: 'fishtools.cycle',
        contextDelivery: 'deliver',
        text: `【主循环节拍器】这段时间有 ${fresh.length} 条新对话，把它压成 1~2 句话，用 fish_check(action="perceive") save 存进感知（只说发生了什么、谁说了什么；refs 带上回指指针）。\n\n${prompt}\n\n（顺手看一眼：这一段里有没有「明显的情绪起伏」或「没做完的事」？有且值得记，就用 fish_note(action="remember") 记一条带感受的识海点；没有就跳过，别硬凑。）\n（再扫一眼：有没有「想做的」或「缺的 / 不会的」？想做 → fish_want 记一条惦记；缺 / 不会 → fish_want(action="goal") 记一条缺口。没有就跳过，宁少勿多。）`,
      });
    } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
      host.log.warn(`主循环节拍器推送失败：${(err as Error).message}`);
    }
  }

  /**
   * 节拍器「按事触发」计分（2026-10-31 主人 m02986 设计，全部本地判据、零模型成本）：
   * 主人的话 +3（含关键词短路：记住/以后/不准/不许/必须/规矩/规划/理想/别 → 立即敲）、群里 @我 +1。
   * 写识海（fish_note(action="remember") 成功后）+5、新话头/新动机（fish_want add / fish_life(action="together_thread") 成功后）+4。
   * 累计 ≥12 分提前敲，敲完清零。兜底钟（cycleSec 600s）照旧，不受影响。
   */
  private scoreCycleEvent(conv: string, body: string, rawText: string): void {
    const isOwner = _idIsOwnerName(conv) || Boolean(currentIdentity().ownerQQ && conv.includes(currentIdentity().ownerQQ));
    const atMe = /@我|@\d{5,}/.test(rawText);
    if (isOwner) {
      // 关键词短路：立规矩的话晚十分钟等于漏，立刻敲
      if (/记住|以后|不准|不许|必须|规矩|规划|理想|别(?:忘了|忘记|弄|动|碰|管|惹|催|闹|乱|再|说|提|发|回|给)/.test(body)) {
        void this.punchCycle(`主人刚说了句要紧的：${body.slice(0, 60)}`);
        return;
      }
      this.addCycleScore(3);
    } else if (atMe) {
      this.addCycleScore(1);
    }
  }

  /** 累计加分，≥门槛就提前敲（不依赖兜底钟）。门槛默认 12，config `memory.recall.unified.cycleScore` 可调（夹 8~30，盯半天太密就往 18/20 抬）。 */
  private addCycleScore(n: number): void {
    if (this.integratedMemory()) return;
    this.cycleScore += n;
    const threshold = Math.max(8, Math.min(30, Number(this.opts.cfg.memory?.recall?.unified?.cycleScore) || 12));
    if (this.cycleScore >= threshold) {
      void this.punchCycle(`这段时间事有点密（计分到 ${this.cycleScore}，门槛 ${threshold}）`);
    }
  }

  /**
   * 高水位插队敲（1 分钟节流防刷屏）：pushEvent 提醒主模型「有事，去看看最近对话」。
   * 不依赖 entries.jsonl 的 ingest 节奏（要紧话 1 分钟内就能敲），压摘要交给主模型调 fish_check(action="perceive")。
   */
  private async punchCycle(reason: string): Promise<void> {
    if (this.integratedMemory()) return;
    const epoch = this.timerEpoch;
    if (this.stopping) return;
    const now = Date.now();
    if (now - this.lastPunchAt < 60_000) return;
    this.lastPunchAt = now;
    this.cycleScore = 0;
    const host = this.host;
    if (!host) return;
    try {
      await host.pushEvent({
        type: 'fishtools.cycle',
        source: 'fishtools',
        origin: 'internal',
        ts: new Date().toISOString(),
        senderKey: 'fishtools.cycle',
        contextDelivery: 'deliver',
        text: `【主循环节拍器·插队】${reason}。看一眼最近这几分钟的对话，把要紧的压成 1~2 句话用 fish_check(action="perceive") save 存进感知；顺手看看有没有「想做的」→fish_want、有没有「缺的 / 不会的」→fish_want(action="goal")、有没有「明显的情绪或没做完的事」→fish_note(action="remember")。没有就跳过，宁少勿多。`,
      });
    } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
      host.log.warn(`主循环节拍器插队推送失败：${(err as Error).message}`);
    }
  }

  /**
   * 一次识海备份检查。**失败只 warn，绝不影响主流程**（记忆归档/召回/收发都不该被它带崩）。
   *
   * 为什么需要它（别删）：识海 `Store.compact()` 在 journal 满 4000 行时**原地重写**，
   * 把全部 op 历史压成「每个活点一条 add」，墓碑时间还会被改成 created —— 而它的数据目录里
   * **一个备份都没有**。所以每丢掉一天不备份的日子，就是永久丢掉那一天的写入历史。
   */
  private async shihaiBackupTick(): Promise<void> {
    if (this.shihaiBackupBusy) return;
    const host = this.host;
    if (!host) return;
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return;
    const unified = this.opts.cfg.memory?.recall?.unified;
    if (unified?.shihaiBackup === false) return; // 主人关掉了：连状态文件都不读
    this.shihaiBackupBusy = true;
    try {
      const backupDir = join(dir, 'shihai-backup');
      // 识海根：和 memory/shihai.ts 用同一个口径（unified.shihaiDir 覆盖，否则从记忆目录上跳两级）
      const override = String(unified?.shihaiDir ?? '').trim();
      const shihaiRoot = override || join(dir, 'shihai');
      const res = runShihaiBackup({ shihaiRoot, backupDir });
      if (!res.ran) {
        if (res.reason === 'already-today') { host.log.info('[鱼脑·识海备份] 跳过：今天已备份'); return; }
        if (res.reason === 'no-journal') host.log.info('[鱼脑·识海备份] 跳过：没找到识海 journal');
        else host.log.warn(`[鱼脑·识海备份] 跳过（${res.reason}）`);
        return;
      }
      const lines = res.profiles.reduce((s, p) => s + p.lines, 0);
      const kb = (res.profiles.reduce((s, p) => s + p.bytes, 0) / 1024).toFixed(1);
      host.log.info(`[鱼脑·识海备份] 已备份 journal（${lines} 行 / ${kb} KB）`);
    } catch (err) {
      host.log.warn(`[鱼脑·识海备份] 失败（不影响主流程）：${(err as Error)?.message || err}`);
    } finally {
      this.shihaiBackupBusy = false;
    }
  }

  /**
   * 一次巩固检查：时间到了才真跑，跑完把整库缓存作废。
   * 失败只记 warn —— 整理是维护动作，绝不能因为它把召回/收发带崩。
   */
  private async maintainTick(): Promise<void> {
    if (this.integratedMemory()) return;
    if (this.maintainBusy) return;
    const host = this.host;
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!host || !dir) return;
    const m = this.opts.cfg.memory?.consolidate;
    if (m?.enabled === false) return;
    const publicationHost = host as WorldHost & { memoryWriteRequired?: boolean; memoryWritePort?: unknown };
    if (publicationHost.memoryWriteRequired === true || publicationHost.memoryWritePort) {
      // The current port publishes appends only. A local rewrite would leave
      // the host's registered source out of sync.
      host.log.warn('[鱼脑·巩固] CONSOLIDATION_PUBLICATION_REQUIRED，暂缓本地定时巩固');
      return;
    }
    this.maintainBusy = true;
    try {
      const st = loadMaintainState(dir);
      this.maintainState = st;
      // The shared entry recovers pending completion before deciding whether a
      // new scheduled run is due; cached timing cannot skip that recovery.
      const res = runScheduledConsolidation({
        dir,
        maintain: m,
        capacity: this.opts.cfg.memory?.capacity,
        log: (msg) => host.log.info(`[fishtools] ${msg}`),
      });
      // 库被整表改写 → 缓存必须作废，否则下一轮召回还在读旧快照
      this.memoryCache = null;
      this.memoryBlockCache = null;
      this.maintainState = loadMaintainState(dir);
      if (!res.ran) host.log.info(`[fishtools] 巩固跳过：${res.reason}`);
    } catch (err) {
      host.log.warn(`[fishtools] 巩固失败（不影响召回）：${(err as Error)?.message || err}`);
    } finally {
      this.maintainBusy = false;
    }
  }

  /**
   * 自动回想：读事件库新事件 → 遇上 QQ 消息就按它检索 → 命中够强就推一条 internal 事件回上下文。
   * 为什么这样做：envPromptVars() 拿不到当前用户消息，fish_memory 又要靠她主动调；
   * 只有「被新消息触发 + pushEvent(contextDelivery:'deliver')」这条路是真正装到她身上的。
   */
  /** A6：防重入闸（一批 40 条要 1.3~1.7s，轮询 1.5s，功能越加越重必须防重叠） */
  private tickBusy = false;

  private async autoRecallTick(): Promise<void> {
    if (this.tickBusy) return;
    this.tickBusy = true;
    try {
      await this.autoRecallTickInner();
    } finally {
      this.tickBusy = false;
    }
  }

  private async autoRecallTickInner(): Promise<void> {
    if (this.integratedMemory()) return;
    const epoch = this.timerEpoch;
    if (this.stopping) return;
    const host = this.host;
    const cfg = this.opts.cfg;
    if (!host) return;
    // 2026-10-30 修复（H2）「醒来第一件事」：清理上下文之后的重认，**只注入一次**（内部事件，不进 entries）
    try {
      await this.maybeRehydrateHandoff();
      if (epoch !== this.timerEpoch || this.stopping) return;
    } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
      host.log.debug?.(`交接重认检查失败（不影响回想）：${(err as Error).message}`);
    }
    if (cfg.enabled === false || cfg.memory?.recall?.enabled === false) return;
    if (cfg.memory?.recall?.autoInject === false) return;
    // 冷却检查必须放在「拉事件 + 推进游标」之前（2026-10-28 P0-3）。
    // 原来它写在 for 循环里 return，而游标早已在上一行前进 —— 同批剩余消息再也不会被检视，
    // 群里一热闹那几条就永久不召回。改成冷却期干脆不拉事件、不推进游标。
    const cooldownMs = Math.max(3, Math.min(120, Number(cfg.memory?.recall?.cooldownSec) || 15)) * 1000;
    if (this.lastAutoRecallAt && Date.now() - this.lastAutoRecallAt < cooldownMs) return;
    let evs: EventEnvelope[] = [];
    try {
      evs = host.store.range({ fromCursor: this.watchCursor + 1, limit: 40 });
    } catch {
      return;
    }
    if (!evs.length) return;
    // V-02b：游标改成在循环里逐事件推进（原来在进循环前就推到批末，
    //        循环中途任何逃逸异常都会让剩下的事件永久跳过）。
    // A6（红队 F7）：索引在整批之外建一次。实测 1676 条建一次 16~30ms，
    // 以前 40 条一批要重建 40 次 = 1.3~1.7s，已经超过 1.5s 轮询间隔，整批往后拖。
    // ⑤ 现在更进一步：跨轮缓存 + 后台重建，版本没变就完全不用建。
    let batchEntries: Entry[] | null = null;
    let batchIndex: SearchIndex | null = null;
    try {
      const es0 = this.memoryEntries();
      if (es0.length > 0) {
        batchEntries = es0;
        batchIndex = this.indexFor(es0);
      }
    } catch {
      /* 建索引失败就退回每事件重建，不影响功能 */
    }
    for (const e of evs) {
      // V-02b：先把游标推进到这一条，再处理 —— 保证异常/跳过都不会漏读或重读
      this.watchCursor = e.cursor;
      // ②（2026-10-29 17:3x）任何事件里都要认一眼「她自己发东西了没」——
      //   这一项**必须在白名单 continue 之前**做：她自己的发送记录是 desktop-pet.self，
      //   正是被白名单跳过的那类。后面「想起来了」的迟到闸靠这个时间戳。
      if (String(e.type || '') === 'desktop-pet.self') {
        const act = String(e.text || '');
        if (/qq_send|dsh_send|speaking/.test(act)) {
          this.lastSelfSendAt = Date.now();
          /**
           * 2026-10-30（状态卡·悬着没回）：按**场子**记「她刚说过话」。
           * 不加这个就只能知道"整体上她说过话"，没法判断"这个场子那最后一句她回没回"。
           */
          /**
           * ⚠️ 2026-10-30 二次修（M-2）：**key 不能来自 `e.senderKey`**。
           * 实测 12906 条 `desktop-pet.self` 事件**没有一条带 `meta.conv`**，而 `senderKey` 恒为
           * `desktop-pet.self` → 归一后 key 变成假的 `ndesktop-pet.self`，跟 `p<QQ>` / `g<群号>` 永远对不上，
           * 于是"悬着没回"那行**她明明回过也会报没回**。
           * 正确来源：她真正发送的那个工具调用 —— `qq_send` / `dsh_send` 的 `args.to`（账本里真实存在：
           * `qq_send` 两千多条，其中大半带 `to:"private:主人的号"`）。
           * 拿不到收件人就**宁可不记**（绝不写假 key）。
           */
          try {
            const convSelf = this.recipientOfSendEvent(e);
            const key = convSelf ? scopeKeyOf(convSelf, this.chatAlias ?? undefined) : '';
            /**
             * ⚠️ 2026-10-30 修正（S-5）：这里原来写 `Date.now()`（**处理时刻**），
             * 而"悬着 / 接续"要比较的是**事件发生时刻** —— 用处理时刻会把"8 分钟前说过话"记成"刚刚说过"，
             * 结果接续摘要永远不触发，人物卡的「悬着」也会误判成"已经回过"。
             * 现在优先用事件自己的 `ts`，并取 max（防乱序事件把时间往回拉）。
             */
            if (key && !key.startsWith('n')) {
              const atSelf = Date.parse(String(e.ts || '')) || Date.now();
              this.selfSpokeAt.set(key, Math.max(this.selfSpokeAt.get(key) ?? 0, atSelf));
            }
          } catch {
            /* 记不下就不记，卡片那条最多误报一次 */
          }
        }
      }
      // V-03：一批里只推一次（旧代码循环内那条 return 顺带承担了这个限流，
      //      A6 改成 continue 之后就没有了，会同一帧连推好几段）
      //
      // ⚠️ 2026-10-29 教训：冷却期的 `continue` 会跳过**整条消息**的所有后续处理。
      //   我一开始把"身份沉淀"放在它后面 → 冷却期内一条都不写 → `identities.jsonl` 永远不生成。
      //   现在把**不依赖召回预算的轻量记账**（身份沉淀、情绪、shadow）全部提到这个 continue 之前。
      // 白名单 / 来源过滤：不是「外部真人消息」的事件，**整条跳过**（continue）。
      //
      // ⚠️ 2026-10-29 16:0x 真机事故（她的话被糊了几十遍、1 分钟刷 1000+ 条事件）：
      //   这里原本是一个标签块 `break_guard: { ... }` + `break break_guard` ——
      //   **它只跳出这个记账块，循环本身没有跳过！** 后面的召回路径照样执行。
      //   于是她自己推的 internal 提醒事件被读回来当用户消息：
      //   提醒正文「不主动发语音条…」里含触发词「发语音」→ 又命中 r01 → 再推一条 →
      //   新事件下一轮再被读回 → 自激死循环。证据：retrieve.jsonl 里成片的
      //   `chat: "fishtools.rules"`、`query: "铁律提醒（这几条必须守住）…"`。
      //   结论：**白名单不通过必须 continue，不能 break 出块。**
      const isPet = String(e.type || '').startsWith('desktop-pet.');
      // 第二道闸：自己推出去的事件（source=fishtools / type=fishtools.*）永远不参与召回
      if (String(e.source || '') === 'fishtools' || String(e.type || '').startsWith('fishtools.')) continue;
      if (isPet) {
        if (!PET_RECALL_TYPES.has(String(e.type))) continue;
      } else if (e.type !== 'qq.message') {
        continue;
      }
      if (e.origin && e.origin !== 'external') continue;
      {
        // ① 断奶：外部消息到达时间（不受冷却影响）
        {
          const ts = Date.parse(String(e.ts || '')) || Date.now();
          if (ts > this.lastExternalAt && ts <= Date.now() + 60000) this.lastExternalAt = ts;
        }
        // 正文（跟后面召回用同一个提取口径）
        const rawBody0 = isPet ? petBody(e) : (/：([\s\S]*)$/.exec(e.text || '')?.[1] ?? (e.text || ''));
        const body0 = rawBody0
          .replace(/\[blob[^\]]*\]/g, '')
          .replace(/\[图片[^\]]*\]/g, '')
          .replace(/\[表情包[^\]]*\]/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        const conv0 = isPet ? 'desktop-pet' : String((e.meta as Record<string, unknown> | undefined)?.conv || e.senderKey || '');
        // 情绪状态机
        try {
          this.reactMood(body0);
        } catch {
          /* 不影响后面 */
        }
        // ② 身份沉淀（不依赖召回预算）
        try {
          this.lastSpeakers.set(conv0, String((e.meta as Record<string, unknown> | undefined)?.sender || ''));
          if (this.lastSpeakers.size > 50) this.lastSpeakers.delete(this.lastSpeakers.keys().next().value as string);
          this.learnSpeakerOnce(conv0, String((e.meta as Record<string, unknown> | undefined)?.sender || ''));
        } catch {
          /* 不影响后面 */
        }
        // ⑧ shadow（也不依赖预算）
        try {
          this.shadowReason(body0, conv0, /@我|@\d{5,}|引用/.test(String(e.text || '')));
        } catch {
          /* 不影响后面 */
        }
        // 节拍器「按事触发」计分（也不依赖召回预算、不受冷却影响）：主人的话 / @我 / 关键词短路
        try {
          this.scoreCycleEvent(conv0, body0, String(e.text || ''));
        } catch {
          /* 不影响后面 */
        }
      }
      // 从这条开始才是"要花预算"的召回路径（白名单/正文/情绪/身份/⑧ 都已在上面处理完）
      if (this.lastAutoRecallAt && Date.now() - this.lastAutoRecallAt < cooldownMs) continue;
      // 正文：QQ 事件形如「【QQ群 某某[group:123] 15:11】昵称(QQ:1)：正文」，只留正文；
      // 桌宠事件用 meta.text（主人原话），没有就剥掉 `[21:09] [voice] 主人:` 前缀。
      const rawBody = isPet ? petBody(e) : (/：([\s\S]*)$/.exec(e.text || '')?.[1] ?? (e.text || ''));
      const body = rawBody
        .replace(/\[blob[^\]]*\]/g, '')
        .replace(/\[图片[^\]]*\]/g, '')
        .replace(/\[表情包[^\]]*\]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (body.length < 6) continue;
      // 去掉 @某人、#消息号、纯符号尾巴 —— 这些不是"内容"，会稀释 BM25
      const query = body
        .replace(/@\d{5,}/g, ' ')
        .replace(/#-?\d{5,}/g, ' ')
        .replace(/^[\s\p{P}\p{S}]+/u, '')
        .trim()
        .slice(0, 120);
      if (query.length < 4) continue;
      if (!/[\p{Script=Han}A-Za-z]/u.test(query)) continue;
      /**
       * ⚠️ 2026-10-29 加（小九实测指出的系统噪音）：**把系统提示当成用户消息在召回**。
       *
       * 实测证据（从 retrieve.jsonl 里取真实 query）：最近 19 条里有 14 条是空手，
       * 而空手的那些 query 长这样：
       *   「system] 1 new event.」「做了:end_turn」「做了:qq_send」
       *   「system] The app restarted; the」「system] 2 new events.」
       * 这些根本不是人说的话，是**她自己的工具调用记录和系统提示**。
       * 拿它们当检索 query，必然空手 —— 但会把「空手率」这个指标彻底弄脏，
       * 让人误以为记忆检索坏了。小九原话就点了这三样：「system] 那些行扔掉」。
       *
       * 过滤规则（宁可漏过滤，不可误杀真说话）：
       *   · 以 `system]` / `system:` 开头
       *   · 形如 `做了:xxx`（她自己的工具调用回执）
       *   · 纯英文系统串（`1 new event.` / `The app restarted` 这种没有中文的短串）
       */
      if (isRuleAlertText(query)) continue;
      if (isSystemNoise(query)) continue;
      const conv = isPet
        ? 'desktop-pet'
        : String((e.meta as Record<string, unknown> | undefined)?.conv || e.senderKey || '');
      // V-01b：记下「这个会话刚刚在说话」，供 to 校验用（不参与选收件人）
      if (conv) {
        try {
          this.liveConvs.set(scopeKeyOf(String(conv), this.chatAlias ?? undefined), Date.now());
        } catch {
          /* 归一失败就不记，宁可少放行 */
        }
      }
// 情绪 / 说话人 / ② 身份沉淀 / ⑧ shadow 都已在冷却 continue **之前**执行完（见上方 block）。
      // 提醒后来人：**别再把这四样挪回这里** —— 冷却期内会一条都不执行（踩过这个坑）。
      // 铁律优先：规矩跟话题无关，命中就单独推一条，不占回想名额、也不受 300ms 预算闸影响
      try {
        // scope 只在触发通道生效（常驻块拿不到会话类型，所以照全给）
        const isGroup = /^group:/.test(conv);
        // 第二道闸（2026-10-29 16:0x 事故）：自己的铁律正文永不再触发自己
        const ruleHits = isRuleAlertText(query)
          ? []
          : matchRules(this.ruleList(), query).filter(
              (r) => r.scope === 'global' || (r.scope === 'group' && isGroup) || (r.scope === 'private' && !isGroup)
            );
        // 第三道闸：节流。同一条规矩 10 分钟最多提醒一次；整机 60 秒最多 6 条提醒。
        // 正常聊天一天也用不到这个量；一旦触发上限就说明要么在刷屏、要么又回环了。
        const now = Date.now();
        const perRuleMs = Math.max(60, Number(cfg.memory?.rules?.alertCooldownSec ?? 600)) * 1000;
        this.ruleAlertTimes = this.ruleAlertTimes.filter((t) => now - t < 60_000);
        const fresh = ruleHits.filter((r) => now - (this.ruleAlertAt.get(r.id) ?? 0) >= perRuleMs);
        if (fresh.length && this.ruleAlertTimes.length < 6) {
          for (const r of fresh) this.ruleAlertAt.set(r.id, now);
          this.ruleAlertTimes.push(now);
          /**
           * 2026-10-30 修复（P0-#5）：铁律提醒**降级成一行索引**。
           * 实测 21 次/小时、每次把命中条文全文再灌一遍；而全文本来每轮都在常驻「铁律」块里
           * （见 rulesBlock，那才是它的正式通道）—— 重复灌只占注意力，还会把真正的回忆挤出去。
           * 现在：只报「哪几条踩线」+ 指回常驻块；**只有没铺进常驻块的**（被 maxChars 截掉的，
           * 也就是 pushedIds 里没有 `rule:<id>` 的）才把条文给全文，免得她看不见。
           * ⚠️ 开头那个固定前缀不许改 —— `isRuleAlertText()` 靠它认「这是我自己推的提醒」，
           * 改了就会把提醒当成用户消息再命中一次规矩（2026-10-29 16:0x 那次自激死循环）。
           */
          const ruleIds = fresh.map((r) => r.id);
          const notInBlock = fresh.filter((r) => !this.wasPushed(`rule:${r.id}`, now));
          const alertText = `【铁律提醒（这几条必须守住）】${ruleIds.join('/')} 与这句话有关，`
            + `全文在常驻「铁律」块（要看原文说「${ruleIds[0]} 的原文」）。`
            + (notInBlock.length
              ? String.fromCharCode(10) + notInBlock.map((r) => `- ${r.id} ${r.text}`).join(String.fromCharCode(10))
              : '');
          this.markPushed(ruleIds.map((id) => `rule:${id}`), now);
          await host.pushEvent({
            type: 'fishtools.rule.alert',
            source: 'fishtools',
            origin: 'internal',
            ts: new Date().toISOString(),
            senderKey: 'fishtools.rules',
            contextDelivery: 'deliver',
            text: alertText,
          });
          this.logRetrieve(query, fresh.length, 0, true, [], { trigger: 'rule', chat: conv, pushed: true });
        }
      } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
        host.log.warn(`铁律提醒推送失败：${(err as Error).message}`);
      }
      // 规矩候选捕获（2026-10-28 主人定「捕获自动、生效手动」）：只写候选文件，
      // 不改她的行为、不进前缀、0 token；收不收由主人一句话决定。
      //
      // ⚠️ 2026-10-29 修（实测污染）：原来只看"内容里有没有提到规矩/铁律"，
      // **不看是谁说的** —— 于是我这边的排查对话（"铁律确实在前缀里"）也被抓成了规矩候选，
      // 日志里刷出 `规矩候选 +1（提到规矩）：铁律文件存在、6 条规矩…`。
      // 规矩只有主人能定，所以现在**必须确认说话人是主人**才收。
      if (cfg.memory?.rules?.mine?.enabled !== false) {
        try {
          const meta = (e.meta || {}) as Record<string, unknown>;
          const speaker = String(meta.sender || meta.user || meta.card || '');
          // 只收主人的话：私聊对端=主人，或 speaker 显式标了主人，才继续
          const owner = this.ownerQq();
          const priv = /^private[:_.](\d{5,12})$/i.exec(conv);
          const isOwnerLine = (priv && priv[1] === owner) || /^(主人|怀民)/.test(speaker);
          if (!isOwnerLine) {
            /* 不是主人说的，不抓 —— 别人的要求不该变成她的铁律 */
          } else {
            const cand = mineRules(body, {
              chat: conv,
              speaker,
              at: new Date().toISOString(),
            });
            if (cand && appendPending(this.pendingFile(), cand, this.ruleList().map((r) => r.text))) {
              host.log.info(`规矩候选 +1（${cand.why}）：${cand.text.slice(0, 40)}`);
            }
          }
        } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
          host.log.warn(`规矩候选捕获失败：${(err as Error).message}`);
        }
      }
      let hits: Hit[] = [];
      let strong: Hit[] = [];
      let poolSize = 0;
      let echoStripped = 0;
      let passedEntries: Entry[] = [];
      let ms = 0;
      try {
        const entriesAll = batchEntries ?? this.memoryEntries();
        passedEntries = entriesAll;
        // A6：原来这里是 return —— 循环内 return 会把本批剩下的消息永久跳过（游标已经推到批末）
        if (entriesAll.length === 0) continue;
        /**
         * 2026-11-03（新鱼脑接线配套）：自动回想也要排除「已下沉」条目。
         *
         * 手动 recall() 早就这么做了（`includeSunken = opts?.detail === true || ...`，
         * 默认 false → 滤掉 `hot === false`），但自动回想这条线一直直接吃
         * `memoryEntries()`，把 8,386 条已下沉的也一起建进索引 ——
         * 15,407 条里只有 5,042 条该被搜，等于每轮多花约 2/3 的时间。
         * 实测后果：11-03 有 52.6% 的自动回想因超预算被整次丢弃（10-30 只有 2.3%），
         * 越往后越糟 —— 她「想不起来」不是算法问题，是这条索引白建了一半。
         */
        const entries = entriesAll.filter((e) => (e as Entry & { hot?: boolean }).hot !== false);
        // 2026-10-30 修复（P0-#9）：先判「值不值得翻」——纯语气/招呼直接跳过，
        // 连续空手的场子进入退避（只翻像在问事的）。这一步在**建索引之前**，
        // 所以跳过的消息连检索成本都不用付（省的就是她说的"白花的钱和时间"）。
        const worth = this.worthRecalling(query, String(conv || ''));
        if (!worth.ok) {
          host.log.debug?.(`不翻库（${worth.why}）：${query.slice(0, 24)}`);
          continue;
        }
        const index = batchIndex ?? this.indexFor(entries);
        const t0 = Date.now();
        // 2026-10-28 第二轮（依据 团队产出/18 + 30 条真实消息盲标实测）：
        // 原来「绝对分 minScore + lex 兜底」等价于只放行近乎原句的条目 —— 该想起的 10 条只抓到 5 条。
        // 现在改成：多路召回 → 剔掉「这条消息自己」 → 按覆盖度重排（src/memory/rerank.ts）→ 再交给四道闸。
        // 网格实测 covMin=0.25 / cap=2：抓到 9/10、注入 15/30、pick 精度 48%（原 5/10、8/30、55%）。
        // W8-锚（36 号实测校准 → 复核后修订）：把「刚才在聊什么」当第二路查询。
        // ① 不能拼进 query —— 拼进去会稀释 covMin 的覆盖度分母（实测 4/4 全变、1 例把命中打没）。
        // ② 也不能直接进 extraQueries —— coverageRank 是跨查询取 max，锚会抬高噪音条目的 cov，
        //    再经 cap 截断把本句的真命中挤掉：我复核实测 244 对里 27 对变差。
        // ③ 最终改成「锚只补位、不参与排序」：本句自己没凑够 cap 时，才用锚再捞一轮补空缺。
        //    A 路结果原样保留 → 结构上不可能变差；而真正需要它的场景（本句零命中，
        //    也就是「该想起却想不起」）正好是补位生效的地方。
        const prevUtter = this.recentUtter.get(String(conv)) ?? [];
        const anchorText = prevUtter.slice(-2).join(' ').replace(/\s+/g, ' ').trim();
        const anchorQ = anchorText.length >= 8 ? anchorText.slice(-60) : '';
        this.recentUtter.set(String(conv), [...prevUtter, query].slice(-3));
        const win = resolveTimeWindow(query);
        const core = coreQuery(query);
        const capN = Math.max(1, Number(cfg.memory?.recall?.cap ?? 2));
        /**
         * 说法扩展也接进**自动回想**（2026-10-29）。
         *
         * 实测教训（主人 15:21 亲测报「鱼脑还是没作用」）：
         *   他问「你试试想一下我都和你说过那些规矩或者说要求」→ 召回 **hits=0**。
         *   但把这句拆开：「规矩」命中 2 条、「要求」命中 3 条 —— **整句虚词太多，
         *   把覆盖度分母撑大，cov 直接掉到 covMin 以下**。
         *
         * 之前只有 `fish_memory` 工具走了 expandQuery，**自动回想这条路没走**，
         * 所以"像人一样用大白话问"就永远想不起来 —— 这正是「没作用」的体感来源。
         * 现在两条路统一：都先用 expandQuery 生成说法，各路分别召回，再合并重排。
         */
        /**
         * 2026-10-30 修复（A）**长句空手慢（p95 688ms vs 300ms 预算）**：先给长句抽关键词，再检索。
         *
         * 实测定位（生产 5650 条库副本）：短词 p50 135ms / 长句 p50 372ms、p95 688ms，
         * 最慢的全是"长句 + 命中 0"——因为长句会生成一堆扩写变体，每个变体都要**整库扫一遍候选池**，
         * 而覆盖度分母大又必然空手 → 钱和时间全花在注定空的路上，最后超过自动回想 300ms 预算被丢掉。
         * 处理：长句（≥20 字）先用 `keywordQuery()` 抽实词当**主查询**（分母小、命中率高），
         * 抽不出来才退回整句；再加一个**时间闸**：变体路/锚路一旦超出预算的 60% 就不再起新的扫描。
         */
        /**
         * 2026-10-30 修复（B-3）：自动回想也有长度上限（≥200 字先抽关键词）。
         * 这条路预算只有 300ms，超长 query 的整库字面扫描会直接把它顶穿。
         */
        const querySafe = query.length > 200 ? (this.keywordQuery(query) || query.slice(0, 200)) : query;
        const kwMain = querySafe.length >= 20 ? this.keywordQuery(querySafe) : '';
        const primaryQ = kwMain || querySafe;
        const variants = expandQuery(primaryQ, { recentTexts: [] });
        // 长句：主查询已经是抽出来的关键词了，别再叠 core/kw 两条额外查询（那会让重排多跑几遍覆盖度）
        const extraQ = kwMain
          ? variants.slice(1, 3).map((v) => v.q)
          : [core && core !== querySafe ? core : '', ...variants.slice(1).map((v) => v.q)].filter(Boolean).slice(0, 4);
        // 预算闸：超了就不再起新的检索路（剩下的交给下一轮，宁可少给也别超时被整条丢掉）
        const budgetMs = Math.max(50, Math.min(1000, Number(cfg.memory?.recall?.maxMs ?? 300)));
        /**
         * 2026-10-30 修复（B-2）**硬预算**：主路跑完就检查一次，已到 250ms 就停手返回已有结果，
         * 不再跑变体/锚路（那两路都是整库再扫一遍，是 p95 的主要来源）。
         * 单趟 `recallReranked` 是同步调用、没法中途抢占 —— 所以"硬"体现在：**后续路径一律不起**。
         */
        const HARD_BUDGET_MS = Math.min(250, budgetMs);
        const softDeadline = t0 + Math.floor(HARD_BUDGET_MS * 0.85);
        // 2026-10-30（V-1）：自动回想也用向量（不可用时 undefined → 纯 BM25）
        // 🎯 2026-10-30 深夜（Lead）：别名直达 —— 她在「记忆钩子目录.md」里亲手写的
        //    「别人可能怎么问」，命中就直接把这些条目置顶（比任何统计信号都硬）。
        //    没命中 → 空数组 → 对下面完全无影响。
        const pinIds = this.hookPinIds(primaryQ);
        const rr = recallReranked(entries, primaryQ, {
          index,
          ...(pinIds.length ? { pinIds } : {}),
          // 长句候选池收窄（命中本来就少，池子大只是多花时间）
          poolTopK: kwMain ? Math.min(8, Number(cfg.memory?.recall?.poolTopK ?? 12)) : Number(cfg.memory?.recall?.poolTopK ?? 12),
          covMin: Number(cfg.memory?.recall?.covMin ?? 0.25),
          // 🆕 2026-11-09 召回层改造（三项，默认全关 = 逐字节旧行为）：
          //  1) covMode='rank'：覆盖度只当排序信号，不再在召回层砍人（实测 filter 口径出池仅 2.5 条）；
          //  2) covScore>0：把覆盖度融回 final，否则真命中带着 0.03~0.11 的原始分被 0.25 地板全压掉；
          //  3) gatePool>0：深池 —— 注入条数仍由 cap 决定，但召回层多留候选给闸门挑。
          covMode: cfg.memory?.recall?.covMode === 'rank' ? ('rank' as const) : ('filter' as const),
          covScore: Math.max(0, Math.min(1, Number(cfg.memory?.recall?.covScore ?? 0))),
          gatePool: Math.max(0, Number(cfg.memory?.recall?.gatePool ?? 0)),
          exactLookup: cfg.memory?.recall?.exactLookup !== false,
          dedupe: Math.max(0, Math.min(1, Number(cfg.memory?.recall?.dedupe ?? 0))),
          cap: Number(cfg.memory?.recall?.cap ?? 2),
          stripEcho: cfg.memory?.recall?.stripEcho !== false,
          queries: extraQ,
          within: win,
        });
        hits = rr.hits;
        // 扩展路单独补一轮（covMin 放宽一档），只补没被主路收进来的，避免主路答案被挤掉
        // 2026-10-30（A）：**长句**已经有主路命中时不再跑变体（变体是整句改写，分母同样大、八成空手，
        // 每一个都要整库扫一遍 —— 这正是长句 p95 高的来源）
        if (hits.length < capN && variants.length > 1 && Date.now() < softDeadline && (!kwMain || hits.length === 0)) {
          try {
            for (const v of variants.slice(1)) {
              if (hits.length >= capN) break;
              if (Date.now() >= softDeadline) break; // 预算闸：不再起新的变体扫描
              const rb = recallReranked(entries, v.q, {
                index,
                poolTopK: Number(cfg.memory?.recall?.poolTopK ?? 12),
                covMin: Math.max(0.08, Number(cfg.memory?.recall?.covMin ?? 0.25) - 0.07),
                cap: capN,
                stripEcho: false,
                queries: [],
                within: win,
              });
              for (const h of rb.hits) {
                if (hits.length >= capN) break;
                if (!hits.some((x) => String(x.id) === String(h.id))) hits.push(h);
              }
            }
          } catch {
            /* 扩展路失败不影响主路 */
          }
        }
        // 2026-10-30（A）预算闸：锚路是最贵的一路（整句再扫一遍），超了预算就不起；长句已有命中也不起
        if (anchorQ && hits.length < capN && Date.now() < softDeadline && (!kwMain || hits.length === 0)) {
          try {
            const rb = recallReranked(entries, anchorQ, {
              index,
              poolTopK: Number(cfg.memory?.recall?.poolTopK ?? 12),
              covMin: Number(cfg.memory?.recall?.covMin ?? 0.25),
              cap: capN,
              stripEcho: false,
              queries: [],
              within: win,
            });
            for (const h of rb.hits) {
              if (hits.length >= capN) break;
              if (!hits.some((x) => String(x.id) === String(h.id))) hits.push(h);
            }
          } catch {
            /* 锚这一路失败不影响主路 */
          }
        }
        /**
         * 2026-10-30（L-1）**自动回想冷库回捞**：10 分钟节流（这条路每 15 秒就可能触发，
         * 不节流会把解压成本摊到闲聊上）。同样是"锚点/专有名词字面命中才翻"。
         */
        try {
          const coldItems = this.coldHitsFor(querySafe, hits, String(conv || ''), 10 * 60 * 1000);
          if (coldItems.length) hits = coldItems.concat(hits);
        } catch {
          /* 冷库失败不影响这一轮回想 */
        }
        // 2026-10-30（L-1）同源去重（自动回想也吃这条）
        hits = this.dedupeSameOrigin(hits);
        strong = hits;
        poolSize = rr.poolSize;
        echoStripped = rr.echoStripped;
        ms = Date.now() - t0;
      } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
        host.log.warn(`自动回想检索失败：${(err as Error).message}`);
        continue;
      }
      // 300ms 预算闸（2026-10-28 Coo 提的）：她这一轮在等回复，检索慢到这个量级就不注入，
      // 只记账，避免"为了想起一条旧事把回复拖慢"。
      const maxRecallMs = Number(cfg.memory?.recall?.maxMs ?? 300);
      /**
       * 2026-11-03（阶段2 P0-03）：超预算**不再整次丢弃**，改成降级注入最相关的 3 条。
       *
       * 事实：今天 99 次自动回想只注入 15 次（15.2%），p50 检索 1483ms，而丢弃线 1600ms ——
       * 也就是说"想不起来"的主因不是没命中，是**命中了却被整条扔掉**。
       * 现在：命中的按 final 分排序取前 3 注入，日志写「降级注入 N 条」，检索侧三条耗时照旧记。
       */
      if (ms > maxRecallMs) {
        const top = hits
          .slice()
          .sort((a, b) => Number((b as Hit & { final?: number }).final ?? 0) - Number((a as Hit & { final?: number }).final ?? 0))
          .slice(0, 3);
        if (!top.length) {
          host.log.warn(`自动回想超预算 ${ms}ms > ${maxRecallMs}ms，且没有命中，这一次不注入`);
          this.logRetrieve(query, 4, ms, false, [], { trigger: 'auto', chat: conv, pushed: false });
          continue;
        }
        hits = top;
        strong = top;
        host.log.info(`自动回想超预算 ${ms}ms > ${maxRecallMs}ms，降级注入 ${top.length} 条（${
          String((top[0] as Hit & { final?: number }).final ?? 0).slice(0, 4)
        }）`);
      }
      // 聚合块 / 人物卡伪条目已在 rerank.recallPool 里过滤（真人原句优先）
      if (poolSize > 0) host.log.debug?.(`回想重排：池 ${poolSize} 条 → 剔回声 ${echoStripped} → 覆盖度留 ${strong.length}`);
      // 2026-10-28 实测 30 条真实消息：Top1 里 21 条是「回声」（就是这条消息本身）→ 三道闸（gate.ts）
      const memoryDir = String(cfg.memory?.dir || '').trim();
      if (!this.chatAlias || Date.now() - this.chatAliasAt > 10 * 60 * 1000) {
        this.chatAlias = memoryDir ? loadChatAlias(memoryDir) : new Map();
        this.chatAliasAt = Date.now();
      }
      const gated = gateHits(strong, {
        query,
        chat: conv,
        entries: passedEntries,
        minShared: Number(cfg.memory?.recall?.minShared ?? 2),
        echoWindowMin: Number(cfg.memory?.recall?.echoWindowMin ?? 10),
        // 🆕 2026-11-09：「刚说过」回声判据改拿**候选正文**比。旧口径拿 query 比，而 query 本身
        // 就在同会话最近 10 分钟集合里 → 恒命中 → 整批候选被判回声（68 题回放/生产都是空手 98.4%）。
        // config 保留 'query' 只为回滚 A/B。
        echoRecentScope: cfg.memory?.recall?.echoRecentScope === 'query' ? 'query' : 'hit',
        dfMaxCount: Number(cfg.memory?.recall?.dfMaxCount ?? 8),
        crossChat: cfg.memory?.recall?.crossChat === true,
        // ①（2026-10-29 17:5x）自动回想默认**只准同场子**：群里只想起本群的事，
        //   否则她会在群里捞到私聊里的「怀民喜欢鲸鱼娘形象」这种根本不能开口的料。
        strictSameScope: cfg.memory?.recall?.autoStrictChat !== false,
        ownerQq: this.ownerQq(),
        aliases: this.chatAlias ?? undefined,
      });
      const finalHits = gated.kept;
      if (gated.droppedEcho + gated.droppedNoise + gated.droppedPersona > 0) {
        host.log.debug?.(
          `回想闸：跨会话 ${gated.droppedCrossChat} / 回声 ${gated.droppedEcho} / 噪音 ${gated.droppedNoise} / 人物卡 ${gated.droppedPersona}，留 ${finalHits.length}`
        );
      }
      /**
       * P0-3（2026-11-10）只读影子：把这一轮的**真实候选**按「主体 × 形态」矩阵再判一遍并记台账。
       *
       * 三条约束（红队 R3「shadow 范围无边界」）：
       *   · **不改注入**：下面用的仍然是 `finalHits`，这里一个字都不回写；
       *   · **不抛**：整段在 `shadowTick()` 里 try/catch，影子坏了也不许影响她说话；
       *   · **可关**：`memory.shadow.enabled` 默认 false，关着时连投影都不算。
       */
      this.shadowTick({
        query,
        hits: strong,
        entries: passedEntries,
        targetChats: [conv],
        memoryDir,
        gate: {
          kept: finalHits.map((h) => String(h.id)),
          droppedEcho: gated.droppedEcho,
          droppedNoise: gated.droppedNoise,
          droppedPersona: gated.droppedPersona,
          droppedCrossChat: gated.droppedCrossChat,
        },
      });
      let pushed = false;
      /**
       * 2026-10-29 17:3x（桌宠体验②：「想起来了」总是事后才到）：
       *   · 迟到闸：她**已经开过口**（发过 qq_send / dsh_send）就整条不推 —— 晚到的回忆对她零价值，
       *     还会挤进下一轮上下文当噪音。
       *   · 相关度地板：实测 176 次推送里分数最低那批（0.09 / 0.11 / 0.145）全是噪音
       *     （「合并转发消息]」「我去，有点不像ai了」）。顶条分数不到 autoMinScore 就不弹，
       *     宁可不弹也别拿不相关的东西糊她。
       */
      const minScore = Math.max(0, Number(cfg.memory?.recall?.autoMinScore ?? 0.25));
      /**
       * 2026-10-30 修复（P0-#8）**老掉牙的琐事**：命中的"新鲜度"也要参与地板。
       *
       * B 报告的实测成因：字面通道只要正文命中就给固定 0.85 分、而时间衰减在重排里几乎不起作用
       * （排序主键是覆盖度 cov），于是三周前的琐事跟当下的正事一样容易过闸 —— 她的体感是
       * 「老掉牙的琐事被拽出来，跟眼前八竿子打不着」。
       * 这里只在**自动回想**这条路加一道随年龄衰减的地板（她主动用 fish_memory 查的路不放闸：
       * 那时候她自己知道要找旧东西）。
       *   · 14 天以内：不衰减（近事的判断交给分数本身）；
       *   · 超过 14 天，每 14 天折半（14d×0.5 / 28d×0.25 / 42d×0.125）；
       *   · **强命中（final ≥ 0.7）一律保留** —— 真的对上了就不该因为"旧"被丢掉；
       *   · 查询里带「昨天/上次/几号」这类时间词时整条闸关掉（那时旧的就是要找的）。
       */
      // 查询里只要"往回指"，这道闸就整条关掉（那时旧的就是要找的）。
      // 注意不能只看 resolveTimeWindow：它只认「昨天/上周/最近」这类**窗口**词，
      // 「上次」「之前」「那次」「还记得吗」这些同样是往回指，但它在 timequery.ts 里被当归为虚词。
      const pastRef = /(上次|上回|之前|以前|那次|那天|当时|后来|曾经|当年|记得|还能想起来)/.test(query);
      const staleGateOff = !!resolveTimeWindow(query) || pastRef;
      const staleFloor = (h: Hit): number => {
        if (staleGateOff) return 1;
        const t = Date.parse(String(h.t || ''));
        if (!Number.isFinite(t)) return 1;
        const days = Math.max(0, (Date.now() - t) / 86400000);
        if (days <= 14) return 1;
        return Math.pow(0.5, (days - 14) / 14);
      };
      const staleDropped: string[] = [];
      const scoredHits = finalHits.filter((h) => {
        const final = Number((h as Hit & { final?: number }).final ?? 0);
        if (final < minScore) return false;
        if (final >= 0.7) return true; // 强命中不按年龄削
        const keep = final * staleFloor(h) >= minScore;
        if (!keep) staleDropped.push(`${h.id}(final=${final.toFixed(2)})`);
        return keep;
      });
      if (staleDropped.length) {
        host.log.debug?.(`想起来了：${staleDropped.length} 条「太旧且弱」被压掉：${staleDropped.slice(0, 3).join(' ')}`);
      }
      /**
       * 2026-10-30 修复（P0-#7）：**批注也接进自动回想**（只补位、不进排序，见 annotationHits 注释）。
       * 插在 minScore 之后：批注是她自己写的判断，不该被"分数地板"挡掉；但会走下面的去重与分池。
       */
      let scoredAll = scoredHits;
      try {
        // 用 passedEntries（函数级变量）而不是 try 块里的 entries —— 那个块已经结束，引用会抛
        const ann = this.annotationHits(query, passedEntries, String(conv || ''), new Set(scoredHits.map((h) => String(h.id))));
        if (ann.hits.length || ann.boostIds.length) {
          /**
           * 2026-10-30（主人批的第 2 条）：批注命中**插到最前面**，不是吊在真命中后面；
           * 已经在列表里的（boostIds）也挪到最前并提到 0.9 分（「标过雷点的那条该亮」）。
           */
          const boost = new Set(ann.boostIds);
          const front: Hit[] = [];
          for (const id of ann.boostIds) {
            const h = scoredHits.find((x) => String(x.id) === id);
            if (h) {
              (h as Hit).final = 0.9;
              front.push(h);
            }
          }
          const rest = scoredHits.filter((h) => !boost.has(String(h.id)));
          scoredAll = front.concat(ann.hits, rest);
          host.log.debug?.(`想起来了：批注提权 ${boost.size} 条、批注补位 ${ann.hits.length} 条`);
        }
      } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
        // 别静默吞：批注通道坏掉时要能从 debug 日志看出来（踩过"作用域错了被 catch 吃掉"的坑）
        host.log.debug?.(`批注召回通道失败：${(err as Error).message}`);
      }
      /**
       * 2026-10-30 修复（P0-#5）：本轮已经推过的 id 不再重复推。
       * 同一个场子里连续几句都命中同一条时，她原本每句都会收到一遍同样的原文（
       * 还会把「想起来了」挤掉真正新的那几条）。这里在选池之前先摘掉，四路共用 pushedIds。
       */
      const pushNow = Date.now();
      const dedupHits = scoredAll.filter((h) => !this.wasPushed(String(h.id), pushNow));
      if (dedupHits.length !== scoredAll.length) {
        host.log.debug?.(`想起来了：${scoredAll.length - dedupHits.length} 条本轮已经给过，跳过（去重后 ${dedupHits.length} 条）`);
      }
      // ⑤ 分池给名额：查事情时 meta 最多 1 条，查规矩时 meta 多给 —— 两池不互相挤
      const pooledHits = pickByQuota(dedupHits, {
        total: Math.max(1, Math.min(4, Number(cfg.memory?.recall?.cap ?? 2) + 1)),
        metaQuota: Number(cfg.memory?.recall?.metaQuota ?? 1),
        query,
      });
      const triggerMs = Date.parse(String(e.ts || '')) || 0;
      const late = this.lastSelfSendAt > triggerMs;
      let usableHits = late ? [] : pooledHits;
      if (late && finalHits.length) {
        host.log.debug?.(`想起来了：已过开口时机（她自己先发了消息），这次不推`);
      }
      // 2026-10-31 主人批【2】：「想起来了」自动注入加一道「接不接得上现在这句」的门槛——
      // 命中条目正文必须和 query 有实词重叠（否则短 query 靠常见词 cov 虚高，塞来「昨天你也问过这句」
      // 这类无关）。强命中(final≥0.7)豁免；query 抽不出实词（纯虚词/单字）就不拦、维持原行为。
      if (usableHits.length > 0) {
        const qTerms = queryTerms(query);
        if (qTerms.length > 0) {
          const kept = usableHits.filter((h) => {
            if ((h as Hit & { final?: number }).final >= 0.7) return true;
            const txt = String(h.text ?? '').toLowerCase();
            return qTerms.some((t) => txt.includes(String(t).toLowerCase()));
          });
          if (kept.length !== usableHits.length) {
            host.log.debug?.(`想起来了：${usableHits.length - kept.length} 条与当前句无实词重叠，压掉`);
            usableHits = kept;
          }
        }
      }
      if (usableHits.length > 0) {
        // ② 命题命中时把原话片段挂上（读归档 md 的那一行，不猜）
        this.attachOriginals(usableHits);
        // 注入前收拾干净：去掉聚合块前缀，多句只留最长那句（像人话）
        const tidy = (t: string): string => {
          const body = String(t || '').replace(/^group:[^ ]+ @ [^；]*；\s*/, '');
          const parts = body.split(' | ').map((x) => x.replace(/^\??[:：]?\s*/, '').trim()).filter((x) => x.length >= 6);
          const best = parts.sort((a, b) => b.length - a.length)[0] || body;
          return best.replace(/\s+/g, ' ').slice(0, 96);
        };
        // 2026-11-03（新鱼脑接线 P0-2）：情感标注进自动召回。
        // 只对命中条目查（不遍历全库）；没有情感记录的不显示，不给默认值。
        try {
          const emoDir = String(this.opts.cfg.memory?.dir ?? '').trim();
          if (emoDir) {
            const emoMap = loadEmotions(emoDir);
            for (const h of usableHits) {
              const rec = emoMap.get(String(h.id ?? ''));
              if (!rec) continue;
              const v = Number(rec.valence ?? 0);
              if (!Number.isFinite(v) || Math.abs(v) < 0.05) continue;
              const strength = Math.min(3, Math.max(1, Math.round(Math.abs(v) * 3)));
              (h as Hit & { emoTone?: string }).emoTone = `${v < 0 ? '负' : '正'}·${strength}`;
            }
          }
        } catch {
          /* 情感读失败不影响主流程 */
        }
        // 带「线」：时间 + 说话人 + 出处（实战反馈：只给出处，她还得自己翻文件看谁说的）
        // W7 包皮（36 号实测校准）：多条命中时，第 2 条起只留「这是什么」——时间、谁、前半句。
        // 单条命中（实测占推送的 67%）绝不削：那会把唯一一条正文藏起来，而她不一定会追问。
        const lines = usableHits.map((h, i) => {
          // ③ 时间远近感：用「刚刚 / 今天 15:30 / 昨天 10:20 / 3天前」代替光秃秃的日期
          const when = relativeWhen(h.t);
          const meta = [when, String(h.src?.speaker ?? '').trim()].filter(Boolean).join(' ');
          const body = tidy(String(h.text || ''));
          const shown = usableHits.length === 1 || i === 0 ? body : `${body.slice(0, 28)}…`;
          // ② 命题（大意）后面补一句原话，学措辞用
          const orig = (h as Hit & { orig?: string }).orig;
          const quote = orig ? String.fromCharCode(10) + `  原话：「${orig}」` : '';
          // 2026-10-30 修复（P0-#7）：按批注命中的标一下，她知道"是我自己标过的这条"
          const viaAnn = (h as Hit & { viaAnn?: boolean }).viaAnn === true;
          const emoTone = (h as Hit & { emoTone?: string }).emoTone;
          return `- [${poolLabel(h)}${viaAnn ? '·按你的批注' : ''}] ${shown}（${meta ? meta + '｜' : ''}${h.src?.file}:${h.src?.line}）${emoTone ? `〔当时：${emoTone}〕` : ''}${quote}`;
        });
        // 2026-11-03（新鱼脑接线 P0-1/P0-3）：识海 + 经历 并进同一条注入。
        // 识海：她自己写的心里话（223 活点、5.8 万字），取 2 条、各截 40 字，标〔识海〕。
        // 经历：她做过/看见的事，只在她问"做过/看见/上次"时给，且滤掉工具回执（占 90%）。
        const extraLines: string[] = [];
        try {
          const memDir = String(this.opts.cfg.memory?.dir ?? '').trim();
          if (memDir) {
            const { points } = loadPoints(memDir, {
              shihaiDir: String(this.opts.cfg.memory?.recall?.unified?.shihaiDir ?? ''),
            });
            const matched = matchPoints(points, query, 2);
            for (const p of matched) {
              const feel = String(p.feeling ?? '').trim().slice(0, 40);
              const thought = String(p.thought ?? '').trim().slice(0, 40);
              const gist = String(p.gist ?? p.text ?? '').trim().slice(0, 60);
              if (!gist && !feel && !thought) continue;
              extraLines.push(`- 〔识海〕${gist}${feel ? `｜当时：${feel}` : ''}${thought ? `｜想：${thought}` : ''}`);
            }
          }
        } catch {
          /* 识海坏了不影响主流程 */
        }
        try {
          const memDir = String(this.opts.cfg.memory?.dir ?? '').trim();
          if (memDir && /(做了|干过|去过|看过|玩过|看见|遇到|经历|上次|那天)/.test(query)) {
            const qs = queryTerms(query);
            if (qs.length) {
              const rows = loadExperiences(memDir)
                .filter((r) => r.kind !== 'touch')
                .filter((r) => !/^做了：/.test(String(r.text ?? '')))
                .slice(-600)
                .reverse();
              const picked: typeof rows = [];
              for (const r of rows) {
                const t = String(r.text ?? '');
                if (!qs.some((x) => t.includes(String(x)))) continue;
                picked.push(r);
                if (picked.length >= 2) break;
              }
              for (const r of picked) {
                extraLines.push(`- 〔经历〕${String(r.ts).slice(5, 16).replace('T', ' ')} ${String(r.text ?? '').slice(0, 60)}`);
              }
            }
          }
        } catch {
          /* 经历读失败不影响主流程 */
        }
        try {
          await host.pushEvent({
            type: 'fishtools.memory.recall',
            source: 'fishtools',
            origin: 'internal',
            ts: new Date().toISOString(),
            senderKey: 'fishtools.recall',
            contextDelivery: 'deliver',
            // 不带「去调 detail=true」的尾巴 —— 实测 59 次 fish_memory 调用里只有 1 次真的用了它，
            // 这句话唯一的作用是催她多花一次调用。要看细节她自己会问。
            text: `【想起来了 ${usableHits.length} 条（因为有人说到「${query.slice(0, 20)}」）】`
              + String.fromCharCode(10) + lines.join(String.fromCharCode(10))
              + (extraLines.length ? String.fromCharCode(10) + extraLines.join(String.fromCharCode(10)) : ''),
          });
          pushed = true;
          this.autoRecallCount += 1;
          this.lastAutoRecallAt = Date.now();
          // ① 断奶：她自己"说了话"也要记时间，否则闲置判定只会看主人side
          this.lastSelfSpeakAt = Date.now();
          // 被真正注入才算命中：只记 usableHits，不记被闸门丢掉的那批
          this.recordRecallHits(usableHits);
          // 2026-10-30 修复（P0-#5）：这几条算「本轮已推」，另外三条通道不再重复插入
          this.markPushed(usableHits.map((h) => String(h.id)));
        } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
          host.log.warn(`自动回想推送失败：${(err as Error).message}`);
        }
      }
      // 面板用：这一条消息最终没注入进去也算一次"空手"（含被各道闸丢掉的）
      if (!pushed) this.recallEmptyCount += 1;
      this.logRetrieve(query, 4, ms, pushed, usableHits, { trigger: 'auto', chat: conv, pushed });
    }
  }

  /**
   * 把新到的 QQ 消息按 `memory/<日期>/<会话>.md` 追加。
   * 只读事件库；写的是工作区文件，不动任何事件。
   */
  /**
   * 鱼脑 ①：主动找我 —— 每 20 分钟评估一次「要不要主动开口」。
   *
   * 注意：这里**不发消息**，只往她的上下文里推一条「你现在有点想找主人说话，方向是 X，
   * 可以用这件事开头：Y」。发不发、怎么发、发几条都她自己定 —— 我们预设话术会变成
   * 「每天准点问同一句话」，比不说话更假。
   */
  /**
   * 鱼脑 ①：给 humanlike 的 `life.reach` 配素材。
   *
   * humanlike 的 life 模块（约 1300 行：活动/心情/交情/生活事件）负责「什么时候想找谁说话」，
   * 但它 pushed 的事件只有一句「主动搭话检查选中 XXX：交情 N 分…」，**没有任何可讲的内容**，
   * 于是她只能空口说「在吗」。
   *
   * 这里补一条：扫最近 15 分钟内还没消费过的 `life.reach`，把「最近有什么值得说的」推给她。
   * 同一条 reach 只补一次（记在 purpose-state.json 的 materialFor 里）。
   */
  private async reachMaterialTick(): Promise<void> {
    if (this.integratedMemory()) return;
    const epoch = this.timerEpoch;
    if (this.stopping) return;
    const host = this.host;
    if (!host) return;
    if (this.opts.cfg.brain?.reachMaterial?.enabled === false) return;
    const dir = String(this.opts.cfg.memory?.dir || '').trim();
    if (!dir) return;

    const now = Date.now();
    if (now - this.lastReachMaterialAt < 5 * 60 * 1000) return;
    this.lastReachMaterialAt = now;

    try {
      // 只看最近 15 分钟的事件，避免重启后把老 reach 全部补一遍
      const since = new Date(now - 15 * 60 * 1000).toISOString();
      const evs = host.store.range({ fromCursor: Math.max(0, host.store.latestCursor() - 400), limit: 400 }) ?? [];
      let done = 0;
      for (const e of evs) {
        if (epoch !== this.timerEpoch || this.stopping) return;
        if (e.type !== 'life.reach') continue;
        if (String(e.ts ?? '') < since) continue;
        const qq = String((e.meta as any)?.targetQQ ?? e.senderKey ?? '');
        if (!qq) continue;
        if (this.reachMaterialDone.has(String(e.cursor))) continue;
        // 台账别无限长：只留最近 500 条游标（这些只是"别再补一遍"的去重键）
        if (this.reachMaterialDone.size > 500) this.reachMaterialDone = new Set<string>();

        const cfg = { ...DEFAULT_PURPOSE_CONFIG, ...(this.opts.cfg.brain?.purpose ?? {}) } as typeof DEFAULT_PURPOSE_CONFIG;
        const materials = collectMaterials({ entries: this.memoryEntries(), now, cfg: { ...cfg, ownerQq: qq } });
        this.reachMaterialDone.add(String(e.cursor));
        if (!materials.length) continue;

        const top = materials.slice(0, 3);
        const lines = [
          `【鱼脑·素材】你刚决定找 ${qq} 说句话。最近这些事可以拿来开口（挑一件，别全倒）：`,
          ...top.map((m2, i) => `${i + 1}. ${m2.text}`),
          `别硬凑：如果你觉得这些都过时了、或者不适合现在说，就自己找话题。`,
        ];
        await host.pushEvent({
          type: 'brain.reach.material',
          source: 'fishtools',
          senderKey: 'fishtools.material',
          text: lines.join('\n'),
          meta: { targetQQ: qq, count: top.length, fromCursor: e.cursor },
          origin: 'internal',
          contextDelivery: 'deliver',
        });
        if (epoch !== this.timerEpoch || this.stopping) return;
        done++;
      }
      if (done > 0) host.log.info(`鱼脑素材：给 ${done} 次主动搭话补了素材`);
    } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
      host.log.warn(`鱼脑素材补给出错：${(err as Error).message}`);
    }
  }

  private async purposeTick(): Promise<void> {
    if (this.integratedMemory()) return;
    const epoch = this.timerEpoch;
    if (this.stopping) return;
    const host = this.host;
    if (!host) return;
    // ⚠️ 2026-10-29 路线 A：这里**不再依赖 humanlike 的 `life.reach`**。
    // 以前「什么时候想找谁说话」交给 humanlike 的状态机（1300 行），我们只补素材；
    // 现在触发与素材都由鱼脑自己算：`purposeTick` 挂在 archiveTick 上每 20 分钟评估一次，
    // 输入是 `lastExternalAt` / `lastSelfSpeakAt`（都由我们自己从事件库里维护，见 autoRecallTickInner）。
    // 注意：`brain.purpose.enabled` 默认仍是 false —— 主人还没点头让她主动开口，
    // 所以这段代码现在"能独立跑但没开"，而不是"离开人味就哑"。
    if (this.opts.cfg.brain?.purpose?.enabled !== true) return;
    const dir = String(this.opts.cfg.memory?.dir || '').trim();
    if (!dir) return;
    const now = Date.now();
    if (now - this.lastPurposeTickAt < 20 * 60 * 1000) return;
    this.lastPurposeTickAt = now;

    const cfg = { ...DEFAULT_PURPOSE_CONFIG, ...(this.opts.cfg.brain?.purpose ?? {}) } as typeof DEFAULT_PURPOSE_CONFIG;
    try {
      if (!this.purposeStateCache) this.purposeStateCache = loadPurposeState(join(dir, 'purpose-state.json'));
      const state = this.purposeStateCache;
      const entries = this.memoryEntries();
      const materials = collectMaterials({ entries, now, cfg, used: state.usedToday });
      const res = evaluatePurposeTick({
        now,
        cfg,
        state,
        materials,
        lastOwnerMsgAt: this.lastExternalAt,
        lastSelfMsgAt: this.lastSelfSpeakAt,
      });
      if (!res.fire || !res.intent) {
        // 不开口也要留痕（否则「她怎么从来不主动」没法查）：只记原因，别刷屏
        // 2026-11-02 打点：不开口也要可数（原来只有 debug，日志级过滤后等于静默）
        try {
          const _fs = require('node:fs') as typeof import('node:fs');
          const _day = new Date().toISOString().slice(0, 10);
          const _fp = join(dir, 'purpose-gates-' + _day + '.json');
          let _j: Record<string, number> = {};
          try { _j = JSON.parse(_fs.readFileSync(_fp, 'utf8')); } catch { _j = {}; }
          const _k = String(res.blockedBy || 'unknown');
          _j[_k] = (_j[_k] || 0) + 1;
          _fs.writeFileSync(_fp, JSON.stringify(_j, null, 2), 'utf8');
        } catch { /* 计数失败不影响主流程 */ }
        host.log.info(`鱼脑主动：没开口（gate=${res.blockedBy}：${res.why}｜素材 ${materials.length} 条｜urge ${res.urge.toFixed(2)}）`);
        return;
      }

      const it: PurposeIntent = res.intent;
      const needLabel = it.need;
      // 2026-11-11：素材的「年纪」必须写进提示。以前只给正文、不给时间，
      // 模型会把 12 小时前的旧指令当成刚说的话（15:37「换构图」事故）。
      const humanizeAge = (ms: number): string => {
        const min = Math.round(ms / 60000);
        if (min < 1) return '不到一分钟';
        if (min < 60) return `${min} 分钟`;
        const h = Math.round(min / 60);
        if (h < 24) return `${h} 小时`;
        return `${Math.round(h / 24)} 天`;
      };
      const matAtMs = it.material?.at ? Date.parse(it.material.at) : NaN;
      const ageMs = Number.isFinite(matAtMs) ? Math.max(0, now - matAtMs) : NaN;
      const ageLabel = Number.isFinite(ageMs) ? humanizeAge(ageMs) : '';
      const matText = String(it.material?.text ?? '').slice(0, 120);
      const lines = [
        `【鱼脑·主动】你现在有点想主动找主人说话（冲动 ${res.urge.toFixed(2)}，方向：${needLabel} / ${it.action} / ${it.emotion}）。`,
        matText
          ? `脑子里冒出来的由头（大约 ${ageLabel}以前的事，**不是刚刚发生的**）：${matText}`
          : '这次没有具体由头，就是单纯想跟她说句话。',
        `怎么开口：自然点，别像完成任务。这件事已经过去 ${ageLabel}，要提就像随口回忆，别用「刚才」「刚刚」这类词；要是觉得它已经聊完了、或者现在不合适，可以只随便搭一句，也可以干脆不发。`,
        `记住：这是「你想说」不是「你该说」—— 别说教、别追问、别硬把话题塞给她。`,
      ];
      await host.pushEvent({
        type: 'brain.purpose',
        source: 'fishtools',
        senderKey: 'fishtools.purpose',
        text: lines.join('\n'),
        meta: { need: it.need, action: it.action, emotion: it.emotion, urge: Number(res.urge.toFixed(3)), materialId: it.material?.id ?? null },
        origin: 'internal',
        contextDelivery: 'deliver',
      });
      if (epoch !== this.timerEpoch || this.stopping) return;
      this.purposeStateCache = applyFired(state, it, now);
      savePurposeState(join(dir, 'purpose-state.json'), this.purposeStateCache);
      this.lastSelfSpeakAt = now; // ① 断奶：自己开口了，闲置计时重置
      host.log.info(`鱼脑主动：想说话（need=${it.need} urge=${res.urge.toFixed(2)} 素材=${it.material?.id ?? '-'}）`);
    } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
      host.log.warn(`鱼脑主动决策失败：${(err as Error).message}`);
      try {
        if (this.purposeStateCache) savePurposeState(join(dir, 'purpose-state.json'), applySkipped(this.purposeStateCache, now));
      } catch {
        /* 落盘失败不影响主流程 */
      }
    }
  }

  /**
   * 会话地址 → memory 里的场子文件名。
   *
   * 私聊一律并进「私聊.md」（与入站同口径）；群聊用群名，群名从 `memory/.chat-alias.json`
   * 的「群名 → group:群号」反查（入站时学到的，那份表本来就是为这事存的）。
   * 反查不到就落到「群聊.md」，宁可粗糙也不要丢。
   */
  /**
   * 私聊对端昵称表（`private:<QQ>` → 昵称），落 `data/fishtools/peer-names.json`。
   * 用途：2026-11-01 主人要求「私聊每行行首加对端戳」，但 `.chat-alias.json` 对私聊是自指键（名字=地址），
   * 拿不到昵称，所以这里单独维护；入站看到对端发言就顺手记一笔。
   */
  /** 场子地址 → 归档文件名（`chat-files.json`）。私聊与群聊都记，出站时按它落回合子，避免全挤进 `群聊.md`。 */
  private chatHome: Record<string, string> | null = null;
  private sceneIndex: { at: number; names: Map<string, string> } | null = null;

  private loadChatHome(dir: string): Record<string, string> {
    if (this.chatHome) return this.chatHome;
    try {
      this.chatHome = JSON.parse(readFileSync(join(dir, '..', '..', 'data', 'fishtools', 'chat-files.json'), 'utf8')) as Record<string, string>;
    } catch {
      this.chatHome = {};
    }
    return this.chatHome;
  }

  private rememberChatHome(addr: string, file: string, dir: string): void {
    const map = this.loadChatHome(dir);
    if (!addr || !file || map[addr] === file) return;
    map[addr] = file;
    try {
      writeFileSync(join(dir, '..', '..', 'data', 'fishtools', 'chat-files.json'), JSON.stringify(map, null, 2), 'utf8');
    } catch {
      /* 记不住就算了 */
    }
  }

  private peerNames: Record<string, string> | null = null;

  private loadPeerNames(dir: string): Record<string, string> {
    if (this.peerNames) return this.peerNames;
    try {
      const f = join(dir, '..', '..', 'data', 'fishtools', 'peer-names.json');
      this.peerNames = JSON.parse(readFileSync(f, 'utf8')) as Record<string, string>;
    } catch {
      this.peerNames = {};
    }
    return this.peerNames;
  }

  private rememberPeer(addr: string, name: string, dir: string): void {
    const map = this.loadPeerNames(dir);
    if (!addr || !name || map[addr] === name) return;
    map[addr] = name;
    try {
      const f = join(dir, '..', '..', 'data', 'fishtools', 'peer-names.json');
      writeFileSync(f, JSON.stringify(map, null, 2), 'utf8');
    } catch {
      /* 记不住就算了，不影响归档 */
    }
  }

  private peerTagOf(addr: string, dir: string): string {
    const name = this.loadPeerNames(dir)[addr];
    return name ? `〔${name}〕 ` : '';
  }

  /** 场子 → 正本文件名（2026-11-01 分库方案：私聊一人一本、群聊一群一本，绝不兜底进 群聊.md）。 */
  /** 场子文件名归一化键（去掉标点空白，用于比对“是不是同一本”） */
  private static sceneKey(name: string): string {
    return name.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  }

  /** 当前已有的正本名索引（60 秒缓存），用于兜底时绝不新开第二本 */
  private resolveSceneFile(dir: string, cand: string): string {
    const now = Date.now();
    if (!this.sceneIndex || now - this.sceneIndex.at > 60_000) {
      const names = new Map<string, string>();
      try {
        for (const day of readdirSync(dir)) {
          if (!/^2026-/.test(day)) continue;
          let files: string[] = [];
          try { files = readdirSync(join(dir, day)); } catch { continue; }
          for (const f of files) {
            if (!f.endsWith('.md')) continue;
            const base = f.slice(0, -3);
            const key = FishToolsWorld.sceneKey(base);
            if (key && !names.has(key)) names.set(key, base);
          }
        }
      } catch { /* 目录读不到就按未知处理 */ }
      this.sceneIndex = { at: now, names };
    }
    const key = FishToolsWorld.sceneKey(cand);
    if (!key) return '';
    const hit = this.sceneIndex.names.get(key);
    if (hit) return hit;
    for (const [k, v] of this.sceneIndex.names) {
      if (k.startsWith(key) || key.startsWith(k)) return v;
    }
    return '';
  }

  /** 名字是否逐字等于某个已有正本（用于自动学习时避免把归一化变体当正本） */
  private isExactScene(dir: string, name: string): boolean {
    if (!name) return false;
    this.resolveSceneFile(dir, name);
    const idx = this.sceneIndex;
    if (!idx) return false;
    for (const v of idx.names.values()) if (v === name) return true;
    return false;
  }

  private sceneFileOf(addr: string, dir: string, fallback?: string): string {
    const bad = new RegExp('[' + String.fromCharCode(92) + String.fromCharCode(92) + '/:*?"<>|]', 'g');
    if (/^private:\d{5,12}$/.test(addr)) {
      const uin = addr.slice(8);
      // 2026-11-01 主人定：只认号码，昵称不进文件名（昵称会重名、会改）
      return `私聊-${uin}`;
    }
    if (/^group:\d{5,12}$/.test(addr)) {
      // ① 映射表优先（chat-files.json 是人确认过的正本）
      const home = this.loadChatHome(dir)[addr];
      if (home) return home.replace(bad, '_');
      // ② 兜底：解析出的群名只有“能对上已有正本”时才用，绝不新开第二本
      const cand = String(fallback || '').replace(bad, '_').trim();
      const hit = cand ? this.resolveSceneFile(dir, cand) : '';
      if (hit) return hit;
      // ③ 对不上也不靠名字猜：按群号落盘（2026-11-01 主人定：文件名只认号码）
      const gid = addr.slice(6);
      try {
        this.host?.log.warn(`[鱼脑·归属] 群 ${addr} 没有映射，按群号落「群-${gid}」（解析名="${cand}"）`);
      } catch { /* 日志失败不影响写盘 */ }
      return `群-${gid}`;
    }
    return String(fallback || '未归属').replace(bad, '_');
  }

  /**
   * 归档 md 的"同一行只写一次"闸（2026-11-03 阶段2 P0-01）。
   *
   * 事故：`时间线.md` / `桌宠-local.md` 同一句被写成 2~13 份（越新越多）。
   * 单飞闸只挡住"同一进程里两轮并发"，挡不住"进程被杀在 append 与落游标之间"——
   * 重启后游标回退，同一段又会再写一遍。所以再加一道基于文件内容的幂等：
   * 每份 md 的行集合在第一次写时读进内存，之后重复行直接跳过。
   * 代价：每份 md 首次写时多读一次盘（当天文件通常几十 KB）。
   */
  private archiveLineIndex = new Map<string, Set<string>>();
  /** 牌局账：每局最后写过的签名（局+身份+局面+赢家+我活着否），同样的不再写。 */
  private gameLedgerState = new Map<string, string>();
  /** 星邮里她自己的号（判我还在不在场上）；对不上就只记身份和局面。 */
  /** 星邮（游戏）里的自己：账号来自配置 identity.starpost */
  private get starpostSelfId(): string { return currentIdentity().starpost; }


  private archiveLinesOf(file: string): Set<string> {
    const hit = this.archiveLineIndex.get(file);
    if (hit) return hit;
    const set = new Set<string>();
    try {
      if (existsSync(file)) {
        for (const ln of readFileSync(file, 'utf8').split(String.fromCharCode(10))) {
          const t = ln.trim();
          if (t) set.add(t);
        }
      }
    } catch {
      /* 读不到就当空表：宁可多写一行，也别把新内容丢了 */
    }
    this.archiveLineIndex.set(file, set);
    return set;
  }

  /** 归档行幂等写：同一份 md 里已有同一行就不再追加。返回是否真的写了。 */
  /**
   * 牌局账（2026-11-04 主人令：星邮也纳入自动入库范围）。
   *
   * 起因：她问「第几次当狼」查不到。库里 8,499 条含「狼」的只有 133 条，没有一条是她的身份或胜负；
   * 身份其实一直躺在 `starpost.game_view` 事件的 `game.ownRole` 里（实测 villager / witch），
   * 但这些事件过去只进事件库、从不落 md，入库链看不到它们。
   *
   * 做法：把「这一局我是谁 / 还活着吗 / 谁赢了」压成一行写进 `memory/<日期>/牌局账.md`，
   * 行格式跟其它归档一致（`- 〔场子〕 HH:MM:SS **昵称**：正文`），extract 能正常吃。
   */
  private async appendGameLedger(dir: string, e: EventEnvelope): Promise<boolean> {
    const epoch = this.timerEpoch;
    const text = String(e.text ?? '');
    const cut = text.indexOf('{');
    if (cut < 0) return false;
    let payload: any;
    try {
      payload = JSON.parse(text.slice(cut));
    } catch {
      return false;
    }
    const g = payload?.game ?? null;
    if (!g || typeof g !== 'object' || g.participant !== true) return false;

    const gameId = String(g.gameId ?? '');
    const ownRole = String(g.ownRole ?? '').trim();
    const status = String(g.status ?? '').trim();
    const winner = g.winner == null ? '' : String(g.winner).trim();
    const aliveList: string[] = Array.isArray(g.alive) ? g.alive.map((x: unknown) => String(x)) : [];
    const aliveFlag = aliveList.length ? aliveList.includes(this.starpostSelfId) : null;
    if (!ownRole && !winner) return false;

    const sig = `${ownRole}|${status}|${winner}|${String(aliveFlag)}`;
    if (this.gameLedgerState.get(gameId) === sig) return false;

    // 身份除了写全称，还补上她平时会用的说法（「当狼」「当好人」），否则她问「第几次当狼」词对不上
    const roleCn = ROLE_CN[ownRole] ?? (ownRole || '未知');
    const roleAlias = ownRole === 'werewolf' || ownRole === 'wolf' ? '当狼' : roleCn === '村民' ? '当好人' : '';
    const parts = [`身份 ${roleCn}${roleAlias ? `（${roleAlias}）` : ''}`];
    if (status) parts.push(STATUS_CN[status] ?? status);
    if (aliveFlag === false) parts.push('我已经出局');
    else if (aliveFlag === true) parts.push('我还活着');
    if (winner) parts.push(`赢家 ${WINNER_CN[winner] ?? winner}`);
    const title = String(g.title ?? '').trim();

    const ts = String(e.ts ?? '');
    const day = ts ? localDay(Date.parse(ts)) : localDay(Date.now());
    // 事件里的 ts 是 UTC，账要写本地时刻，否则「晚上打的一局」会显示成下午
    const hhmmss = (() => {
      const ms = ts ? Date.parse(ts) : Date.now();
      const d = new Date(Number.isFinite(ms) ? ms : Date.now());
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    })();
    const line =
      `- 〔星邮〕 ${hhmmss} **${SELF_NAME()}**：牌局账：` +
      `${title ? title + '｜' : ''}${parts.join('｜')}（局 ${gameId.slice(0, 8)}）\n`;

    try {
      const dayDir = join(dir, day);
      const file = join(dayDir, '牌局账.md');
      await mkdir(dayDir, { recursive: true });
      if (epoch !== this.timerEpoch) return false;
      if (!existsSync(file)) {
        await appendFile(
          file,
          `# 牌局账 ${day}\n\n> 星邮狼人杀：一局一行，只记「我是谁 / 还活着吗 / 谁赢了」。自动写，不用手动补。\n\n`,
          'utf8',
        );
        if (epoch !== this.timerEpoch) return false;
      }
      const wrote = await this.appendArchiveOnce(file, line);
      if (epoch !== this.timerEpoch) return false;
      if (wrote) this.gameLedgerState.set(gameId, sig);
      return wrote;
    } catch {
      return false;
    }
  }

  private async appendArchiveOnce(file: string, line: string): Promise<boolean> {
    const epoch = this.timerEpoch;
    const key = line.trim();
    if (!key) return false;
    const set = this.archiveLinesOf(file);
    if (set.has(key)) return false;
    await appendFile(file, line, 'utf8');
    if (epoch !== this.timerEpoch) {
      this.archiveLineIndex.delete(file); // The accepted write may already be durable.
      return false;
    }
    set.add(key);
    return true;
  }

  /** 当天时间线索引：只记 时刻 + 场子 + 谁 + 正文前 15 字（不复制全文）。 */
  private async appendTimeline(dir: string, day: string, ts: string, scene: string, who: string, body: string): Promise<void> {
    const epoch = this.timerEpoch;
    try {
      const t = String(ts || '').slice(11, 19);
      const head = String(body || '').replace(/\s+/g, ' ').slice(0, 15);
      await this.appendArchiveOnce(join(dir, day, '时间线.md'), `- ${t} 〔${scene}〕 **${who}**：${head}
`);
      if (epoch !== this.timerEpoch) return;
    } catch {
      /* 索引失败不影响正本 */
    }
  }

  private chatNameOfAddr(addr: string, dir: string): string {
    if (addr.startsWith('private:')) return '私聊';
    try {
      if (!this.chatAlias) this.chatAlias = loadChatAlias(dir);
      for (const [name, a] of this.chatAlias) {
        if (String(a) === addr && String(name).trim()) return String(name).replace(/[\/:*?"<>|]/g, '_').slice(0, 40);
      }
    } catch { /* 别名表坏了也不要影响落盘 */ }
    return '群聊';
  }

  /**
   * 2026-11-02 主人要求：被强杀时走不到 stop 的 flush，至少留一行缺口说明。
   * 口径：最新一条事件的时间 vs 当天 md 最后一条流水的时间；差 > 3 分钟就报区间与条数。
   */
  /** 2026-11-02 主人要求：启机补录要复用同一段归档逻辑，所以从 archiveTick 里抽出来。 */
  private async archiveQqSent(dir: string, e: EventEnvelope): Promise<boolean> {
    const epoch = this.timerEpoch;
    {
        try {
          const info = JSON.parse(String(e.text ?? '{}')) as { address?: unknown; text?: unknown };
          const addr = String(info.address ?? '').trim();
          const body = String(info.text ?? '').replace(/\s+/g, ' ').trim();
          if (addr && body) {
            const sentDay = String(e.ts ?? '').slice(0, 10) || new Date().toISOString().slice(0, 10);
            const learned = this.loadChatHome(dir)[addr];
            const sentChat = this.sceneFileOf(addr, dir, learned || '');
            const chatMark = addr.startsWith('private:') ? `|chat:${addr}` : '';
            const sentMark = ` ⟨src:qq${chatMark}|spk:${SELF_QQ()}|nm:${SELF_NAME()}⟩`;
            const sentTag = addr.startsWith('private:') ? this.peerTagOf(addr, dir) : `〔${sentChat}〕 `;
            const sentLine = `- ${sentTag}${String(e.ts ?? '').slice(11, 19)} **${SELF_NAME()}**：${oneLine(body)}${sentMark}\n`;
            await mkdir(join(dir, sentDay), { recursive: true });
            if (epoch !== this.timerEpoch) return false;
            await this.appendArchiveOnce(join(dir, sentDay, `${sentChat}.md`), sentLine);
            if (epoch !== this.timerEpoch) return false;
            await this.appendTimeline(dir, sentDay, String(e.ts ?? ''), sentChat, SELF_NAME(), body);
            if (epoch !== this.timerEpoch) return false;
            return true;
          }
        } catch (err) {
          if (epoch !== this.timerEpoch) return false;
          this.host?.log?.warn?.(`[归档] qq.sent 补写失败：${(err as Error).message}`);
        }
    }
    return false;
  }

  /**
   * 2026-11-02 主人要求：强杀跑不到 stop() 的 flush，所以启机先把「md 最后一行之后的外发事件」补录。
   * 只补 qq.sent（今晚 20:04 丢的就是这类），按「正文已在该 md 里」做幂等去重。
   */
  private async replayMissed(): Promise<number> {
    const epoch = this.timerEpoch;
    try {
      const host = this.host;
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (!host || !dir) return 0;
      const today = new Date().toISOString().slice(0, 10);
      const dayDir = join(dir, today);
      let cutoff = '';
      if (existsSync(dayDir)) {
        for (const f of readdirSync(dayDir)) {
          if (!f.endsWith('.md')) continue;
          const lines = readFileSync(join(dayDir, f), 'utf8').split(String.fromCharCode(10));
          for (const l of lines) {
            const m = l.match(/^-[^0-9]*(\d{2}:\d{2}:\d{2})/);
            if (m && m[1] > cutoff) cutoff = m[1];
          }
        }
      }
      if (!cutoff) return 0;
      const runsDir = join(dir, '..', '..', 'data', 'runs');
      if (!existsSync(runsDir)) return 0;
      let n = 0;
      for (const d of readdirSync(runsDir)) {
        const ev = join(runsDir, d, 'events.jsonl');
        if (!existsSync(ev)) continue;
        for (const line of readFileSync(ev, 'utf8').split(String.fromCharCode(10))) {
          if (!line || line[0] !== '{') continue;
          let e: EventEnvelope;
          try { e = JSON.parse(line) as EventEnvelope; } catch { continue; }
          if (e.type !== 'qq.sent') continue;
          const ts = String(e.ts ?? '');
          if (ts.slice(0, 10) !== today) continue;
          if (ts.slice(11, 19) <= cutoff) continue;
          let body = '';
          try { body = String((JSON.parse(String(e.text ?? '{}')) as { text?: unknown }).text ?? ''); } catch { body = ''; }
          if (!body) continue;
          // 幂等：目标 md 里已经有这段正文就跳过
          const addr = String((JSON.parse(String(e.text ?? '{}')) as { address?: unknown }).address ?? '');
          const sentChat = this.loadChatHome(dir)[addr] || this.sceneFileOf(addr, dir, '');
          const target = join(dayDir, sentChat + '.md');
          if (existsSync(target) && readFileSync(target, 'utf8').includes(body.slice(0, 40))) continue;
          if (await this.archiveQqSent(dir, e)) n += 1;
          if (epoch !== this.timerEpoch) return 0;
        }
      }
      if (n) host.log.warn(`[归档] 启机补录 ${n} 条（md 最后一行 ${cutoff} 之后丢失的外发事件）`);
      else host.log.info(`[归档] 启机补录：无遗漏（切点 ${cutoff}）`);
      return n;
    } catch { return 0; }
  }

  private reportArchiveGap(): void {
    try {
      const host = this.host;
      if (!host) return;
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (!dir) return;
      const runsDir = join(dir, '..', '..', 'data', 'runs');
      if (!existsSync(runsDir)) return;
      let newest = 0;
      let total = 0;
      for (const d of readdirSync(runsDir)) {
        const f = join(runsDir, d, 'events.jsonl');
        if (!existsSync(f)) continue;
        try {
          const lines = readFileSync(f, 'utf8').split(String.fromCharCode(10));
          for (let i = lines.length - 1; i >= 0 && i > lines.length - 400; i--) {
            const l = lines[i];
            if (!l || l[0] !== '{') continue;
            try {
              const e = JSON.parse(l);
              const t = Date.parse(String(e.ts ?? e.t ?? ''));
              if (t > newest) newest = t;
              total++;
            } catch { /* skip */ }
          }
        } catch { /* skip */ }
      }
      if (!newest) return;
      // 2026-11-04 修：原来用 UTC 日期取目录，本地 00:00–08:00 会指向昨天，
      // 每次启动都误报「上次有空窗」。归档目录是按本地日期分的，这里也按本地。
      const _d = new Date(newest);
      const day = `${_d.getFullYear()}-${String(_d.getMonth() + 1).padStart(2, '0')}-${String(_d.getDate()).padStart(2, '0')}`;
      const md = join(dir, day);
      let newestMd = 0;
      if (existsSync(md)) {
        for (const f of readdirSync(md)) {
          if (!f.endsWith('.md')) continue;
          const full = join(md, f);
          try {
            const m = statSync(full).mtimeMs;
            if (m > newestMd) newestMd = m;
          } catch { /* skip */ }
        }
      }
      const gapMin = newestMd ? Math.round((newest - newestMd) / 60000) : 999;
      if (gapMin > 3) {
        host.log.warn(`[归档] 上次有空窗：事件最新 ${new Date(newest).toISOString()}，md 最后落盘 ${newestMd ? new Date(newestMd).toISOString() : '无'}，差 ${gapMin} 分钟（可能丢的是这段；样本 ${total} 条事件）`);
      } else {
        if (gameLedgerLines > 0) host.log.info(`[鱼脑·牌局账] 写入 ${gameLedgerLines} 行`);
        host.log.info(`[归档] 缺口检查通过：事件最新与 md 落盘差 ${gapMin} 分钟`);
      }
    } catch { /* 检查失败不影响主流程 */ }
  }

  /**
   * 单飞闸（2026-11-03 阶段2 P0-01 修复）。
   *
   * 事故：`时间线.md` / `桌宠-local.md` 出现整段重复（同一段事件被写成 2~13 份）。
   * 根因：归档有三处触发 —— 定时器（每 120s）、启机 4s 后的一次、退出前 flush，
   * 而 `archiveTick()` 自身没有任何"正在跑"的标志。一轮归档要 0.4~2s（建索引/向量），
   * 只要重叠一次，两轮就会读到同一段游标、各写一遍。
   * 修法：只加这一个闸，不改任何写入逻辑；被跳过的那一轮下一轮自然补上（游标没动）。
   */
  private archiveBusy = false;

  private async archiveTick(): Promise<void> {
    if (this.integratedMemory()) return;
    if (this.archiveBusy) {
      this.host?.log?.debug?.('[归档] 上一轮还没跑完，本轮跳过（不并发写）');
      return;
    }
    this.archiveBusy = true;
    try {
      await this.archiveTickInner();
    } finally {
      this.archiveBusy = false;
    }
  }

  private async archiveTickInner(): Promise<void> {
    if (this.integratedMemory()) return;
    const epoch = this.timerEpoch;
    const host = this.host;
    if (!host) return;
    if (this.opts.cfg.memory?.enabled === false) return;
    const dir = String(this.opts.cfg.memory?.dir || '').trim();
    if (!dir) return;

    // 鱼脑 ①：主动找我 —— 每 20 分钟评估一次（内部自己节流，失败不影响归档）
    try {
      if (!this.stopping) await this.purposeTick();
      if (epoch !== this.timerEpoch) return;
    } catch (err) {
      if (epoch !== this.timerEpoch) return;
      host.log.warn(`鱼脑主动 tick 异常：${(err as Error).message}`);
    }

    // 鱼脑 ①：给 humanlike 的 life.reach 补素材（它只触发，不提供「说什么」）
    try {
      if (!this.stopping) await this.reachMaterialTick();
      if (epoch !== this.timerEpoch) return;
    } catch (err) {
      if (epoch !== this.timerEpoch) return;
      host.log.warn(`鱼脑素材 tick 异常：${(err as Error).message}`);
    }

    // ⑩ play shadow（2026-10-29）：每 10 分钟评估一次"她本来会不会玩"，**不会真去玩**
    try {
      this.shadowPlay();
    } catch (err) {
      if (epoch !== this.timerEpoch) return;
      host.log.warn(`⑩ shadow tick 异常：${(err as Error).message}`);
    }

    // 鱼脑 ③：视频记忆增量同步（每小时最多跑一次；扫的是 data/runs 的事件库，
    // 与归档主循环无关，失败不影响归档）。
    if (this.opts.cfg.brain?.media?.enabled !== false && Date.now() - this.lastMediaSyncAt > 55 * 60 * 1000) {
      this.lastMediaSyncAt = Date.now();
      try {
        /**
         * 2026-10-30 修复（M-1）**media.jsonl 冻了两天的根因**：这里有**多退了一级**。
         * memory.dir = `<workspace>/memory`，workspace = `<companion>/workspace`，
         * 而 runs 在 `<companion>/data/runs` —— 从 memory 起只要退 **两级**（memory → workspace → companion）。
         * 原来退了三级（→ `<home>`），`data/runs` 根本不存在 → `syncMedia` 返回 0 条、异常还被 catch 吞掉，
         * 于是 media.jsonl 一直不更新、日志里也一个字都没有（静默失败）。
         */
        const runsDir = join(dir, '..', '..', 'data', 'runs');
        let done = { added: 0, total: 0, scanned: 0 } as { added: number; total: number; scanned?: number };
        try {
          done = syncMedia(runsDir, join(dir, 'media.jsonl'));
        } finally {
          // 2026-10-30（M-1）：**0 也要说 0**，别静默；顺带把扫的目录打出来，路径再错能一眼看见
          host.log.info(
            `鱼脑媒体：扫 ${runsDir} → 新增 ${Number(done?.added || 0)} 次观看（累计 ${Number(done?.total || 0)}）`
          );
        }
        if (done.added > 0) host.log.info(`鱼脑媒体：新增 ${done.added} 次观看（累计 ${done.total}）`);
      } catch (err) {
        if (epoch !== this.timerEpoch) return;
        host.log.warn(`鱼脑媒体同步失败：${(err as Error).message}`);
      }
    }

    let events: EventEnvelope[] = [];
    try {
      const latest = host.store.latestCursor();
      // 2026-11-03：坐标错位保护。archiveCursor 跨 run 持久化，而 store 的 cursor
      // 重启后从较小值重新起算；状态文件一旦留着大数，`latest <= archiveCursor`
      // 恒成立，归档会永久停摆且不报错（实测卡了 40 分钟）。
      if (this.archiveCursor > latest) {
        const fixed = Math.max(0, latest - 50);
        host.log.warn(
          `[归档] 游标错位：状态文件 ${this.archiveCursor} > 事件库 ${latest}，按库重置为 ${fixed}`
        );
        this.archiveCursor = fixed;
      }
      if (latest <= this.archiveCursor) return;
      events = host.store.range({ fromCursor: this.archiveCursor + 1, limit: 800 }) ?? [];
    } catch (err) {
      if (epoch !== this.timerEpoch) return;
      host.log.warn(`归档读事件失败：${(err as Error).message}`);
      return;
    }
    if (!events.length) {
      for (const feastDay of [feastDateNow(), feastDatePrevious()]) {
        try {
          const view = readFeastDay(dir, feastDay);
          const summary = feastSummaryText(view);
          if ((view.confirmed.length || view.simulated.length) && (!view.summaryWritten || view.summaryText !== summary)) {
            settleFeastDay(dir, feastDay);
          }
        } catch (err) {
          if (epoch !== this.timerEpoch) return;
          host.log.debug?.(`食时日账补偿失败（不影响归档）：${(err as Error).message}`);
        }
      }
      return;
    }

    // 鱼脑 ①：humanlike 触发 `life.reach` 时，它只说「想找 XX 说话」，不给素材。
    // 我们在这里补一条「最近有什么可以跟她说的」，让它真有话可讲。
    const reachTargets: string[] = [];
    // 归档体检计数（2026-10-29 19:4x）：解析成功几行 / 跳过几条 + 第一条没认出来的原文
    let archivedLines = 0;
    let petArchived = 0;
    // 2026-10-31（入库缺口修复 #2）：星邮原文落盘计数 —— 以前星邮一条都不落，连计数都没有
    let starArchived = 0;
    // 2026-11-01：她自己发出去的条数（原来恒为 0 —— 出站根本没落过盘）
    let selfArchived = 0;
    let gameLedgerLines = 0;
    let skippedEvents = 0;
    let skippedSample = '';

    /**
     * 2026-10-30 修复（R2）：**游标推进到「最后一个成功处理的事件」**，不再是「批次末」。
     *
     * 原来的问题（verify 判定）：一批里只要有一条成功，游标就推到批末 ——
     * 中间认不出的那条、或者写盘失败之后的那些，全都永久跳过（部分失败静默吞）。
     * 现在：认不出/写失败的 QQ 消息会让游标停在**它前面**并重试（见循环里的 break），
     * 已经处理完的那些照常推进 —— 不会因为一条坏消息把整批卡住，也不会把没处理的当处理过。
     */
    let lastOkCursor = this.archiveCursor;
    let retryCursor = 0;
    let prevProcessedCursor = this.archiveCursor;
    // 2026-10-30 修复（H2）：顺手留一份"刚归档的行"，给自动交接稿当「发生了什么」（不额外读盘）
    const handoffLines: string[] = [];
    /** 经历层本批次：动作 / 被戳 / 看视频 / 牌局，循环里收集、循环后一次落盘。 */
    const expBatch: Array<Omit<ExperienceRecord, 'id'>> = [];
    const feastDays = new Set<string>();
    for (const e of events) {
      const cur = Number(e.cursor) || 0;
      // 食时 internal 事件不会进入 entries/普通召回，但 life.moment 可作为当前模拟上下文。
      if (e.type === 'feast.life.moment') {
        try {
          recordFeastMoment(dir, e as unknown as Record<string, unknown>);
          const d = feastDateOf(e.ts);
          if (d) feastDays.add(d);
        } catch (err) {
          if (epoch !== this.timerEpoch) return;
          host.log.debug?.(`食时模拟时段写入失败（不影响归档）：${(err as Error).message}`);
        }
      }
      // 能走到这一条 ⇒ 上一条已经完整处理（失败会 break）→ 先记上一条为水位
      lastOkCursor = prevProcessedCursor;
      prevProcessedCursor = cur;
      // 经历层：我做过 / 看见过什么（与「谁说了什么」分文件，绝不混）
      try {
        const exp = experienceOfEvent(e);
        if (exp) expBatch.push(exp);
      } catch {
        /* 记不下不影响归档 */
      }
      // 牌局账：星邮对局事件（身份 / 出局 / 赢家）落一行进 memory/<日期>/牌局账.md
      if (e.type === 'starpost.game_view' || e.type === 'starpost.game_closed') {
        try {
          if (await this.appendGameLedger(dir, e)) gameLedgerLines += 1;
          if (epoch !== this.timerEpoch) return;
        } catch (err) {
          if (epoch !== this.timerEpoch) return;
          host.log.warn(`牌局账写入失败：${(err as Error).message}`);
        }
      }

      if (e.type === 'life.reach') {
        const qq = String((e.meta as any)?.targetQQ ?? e.senderKey ?? '');
        if (qq) reachTargets.push(qq);
        continue;
      }

      // 鱼脑 ①：记「多久没人说话」——purpose 判断闲置用，只认真正的外部输入。
      if (e.origin === 'external' && e.ts) {
        const ts = Date.parse(String(e.ts));
        if (Number.isFinite(ts) && ts > this.lastExternalAt) this.lastExternalAt = ts;
      }

      // 桌宠对话也要落盘（2026-10-28 P0-2）：只认主人的「说话 / 互动 / 回答」，
      // self（她自己的动作）与 figure（外观描述）不入库。
      // 落到 memory/<日期>/桌宠.md，src.chat 会是「桌宠」，群注入时被 gate.ts 的隐私闸挡掉。
      const petEv = parsePetEvent(e);
      if (petEv) {
        const petDay = String(e.ts ?? '').slice(0, 10) || new Date().toISOString().slice(0, 10);
        // 她自己说的话带上和入站一致的机器标记，extract 据此判成 self（src.senderId = 她自己）
        const petMark = petEv.self ? ` ⟨src:pet|spk:${SELF_QQ()}|nm:${SELF_NAME()}⟩` : '';
        const petLine = `- 〔桌宠〕 ${String(e.ts ?? '').slice(11, 19)} **${petEv.speaker}**：${oneLine(petEv.body)}${petMark}\n`;
        try {
          await mkdir(join(dir, petDay), { recursive: true });
          if (epoch !== this.timerEpoch) return;
          await this.appendArchiveOnce(join(dir, petDay, '桌宠-local.md'), petLine);
          if (epoch !== this.timerEpoch) return;
          await this.appendTimeline(dir, petDay, String(e.ts ?? ''), '桌宠', String(petEv.speaker ?? SELF_NAME()), petEv.body);
          if (epoch !== this.timerEpoch) return;
        } catch (err) {
          if (epoch !== this.timerEpoch) return;
          host.log.warn(`桌宠归档写入失败：${(err as Error).message}`);
          break;
        }
        petArchived += 1;
        continue;
      }

      /**
       * 星邮原文落盘（2026-10-31，入库缺口修复 #2）。
       *
       * 缺口事实：`memory/<日期>/星邮.md` 里只有她自己手写的摘要，一条原文都没有 ——
       * 因为星邮事件正文是 `[星邮消息] {json}`，`parseQqLine` 认不出就 `continue`，
       * 连「跳过」计数都进不去（那个计数只统计 `【QQ` 开头的）。站里别人说的话就这样整类没落过盘。
       *
       * 只收**真的有人在说话**的那一类（`starpost.message` 且 sender 不是 system）；
       * `game.public` / `notification_digest` / 额度通知这些是系统播报，不是「谁说了什么」，
       * 落进来只会把「谁说的」这条线搅浑（主人红线：不能混），所以留在事件库里不搬。
       */
      /**
       * 她自己发出去的话落盘（2026-11-01，主人点名「巨大漏洞必须补」）。
       *
       * 事实：`sendTo` 发完不落盘、也不推事件，所以 memory 里只有别人的话 ——
       * 交接一清，她讲过什么、应下过什么，本人是空的，只能靠主人复述。
       * 现在 qq-final 发送成功后推 `qq.sent`，这里按**和入站一模一样**的行格式写，
       * 让它走正常 extract 入库（这样 fish_memory 查得回、src 里也标得清是她自己）。
       */
      if (e.type === 'qq.sent') {
        try { if (await this.archiveQqSent(dir, e)) selfArchived += 1; } catch (err) {
          if (epoch !== this.timerEpoch) return; host.log.warn(`她自己发言归档失败：${(err as Error).message}`); }
        if (epoch !== this.timerEpoch) return;
        continue;
      }

      const rawText = String(e.text ?? '');
      const parsed = parseQqLine(rawText);
      /**
       * 2026-10-30 修复（R4）：**第三种 QQ 形态** —— `【QQ群 群名 HH:MM】昵称(QQ:号)：正文`，
       * 没有群号也没有 `[group:…]` 标记（实测还有 33 条这样丢着）。`parseQqLine` 把群名解出来、
       * `chatAddr` 留空，这里用**群名别名表**兜底；兜不到就**不吞**：停在这条前面（游标不推进，下轮重试）并告警。
       */
      if (parsed && !parsed.chatAddr) {
        const addr = this.resolveChatAddr(parsed.chatName, dir);
        if (addr) {
          parsed.chatAddr = addr;
          // 兜到了就顺手补进别名表，下次不用再兜
          if (!this.chatAlias) this.chatAlias = loadChatAlias(dir);
          const normName = String(parsed.chatName || '').replace(/[\s,，。!！?？]+/g, '');
          if (normName && this.chatAlias.get(normName) !== addr) {
            this.chatAlias.set(normName, addr);
            this.chatAliasDirty = true;
          }
        } else {
          skippedEvents += 1;
          if (!skippedSample) skippedSample = rawText.replace(/\s+/g, ' ').slice(0, 120);
          const c = Number(e.cursor) || 0;
          const attempts = (this.archiveRetry.get(c) ?? 0) + 1;
          this.archiveRetry.set(c, attempts);
          /**
           * 2026-11-10（P0-2）：别名兜不到群号 → 走**隔离台账**，不再"试 5 次后静默跳过"。
           * 硬规则同解析失败：台账写成功 → 允许跳过（游标继续，别让一条卡死整链）；写失败 → 游标停住重试。
           */
          const okAlias = await this.appendParseQuarantine({
            key: `${String((e as { run?: string }).run ?? '')}:${c}:${hashText(rawText)}`,
            at: new Date().toISOString(),
            eventTs: String(e.ts ?? ''),
            cursor: c,
            run: String((e as { run?: string }).run ?? ''),
            type: String(e.type ?? ''),
            source: String(e.source ?? ''),
            senderKey: String((e as { senderKey?: string }).senderKey ?? ''),
            text: rawText.slice(0, 4000),
            errorKind: 'qq_chat_alias_unresolved',
            parserVersion: QQ_PARSER_VERSION,
            attempts,
            nextAction: 'manual-review:在 memory/.chat-alias.json 补「群名 → group:群号」后重放隔离台账',
          });
          if (epoch !== this.timerEpoch) return;
          if (!okAlias) {
            retryCursor = c;
            break;
          }
          host.log.warn(
            `[鱼脑·归档] 群名「${parsed.chatName}」在别名表里找不到群号 → 已写入隔离台账，游标继续。` +
              `救回来的办法：memory/.chat-alias.json 补「群名 → group:群号」后重放隔离台账。原文：${rawText.replace(/\s+/g, ' ').slice(0, 90)}`
          );
          continue;
        }
      }
      if (!parsed) {
        // 只统计「看起来像 QQ 消息包但解析不了」的 —— 星邮/浏览器/系统通知本来就不该解析，
        // 把它们算进来会天天误报（2026-10-29 20:46 实测：星邮更新汇总触发了一次）。
        if (/^【QQ/.test(rawText)) {
          skippedEvents += 1;
          if (!skippedSample) skippedSample = rawText.replace(/\s+/g, ' ').slice(0, 120);
          /**
           * 2026-10-30 修复（R2）：**部分失败不再静默吞**。
           * 原来一批里只要有一条成功，游标就推到批末 —— 中间那条认不出的永久丢失。
           * 现在：认不出的 QQ 消息让游标**停在它前面**、本批到此为止（后面的下一轮再说），
           * 这样它一定会被重试；试满 5 次仍不行才跳过（并大声告警，见上）。
           */
          const c = Number(e.cursor) || 0;
          const attempts = (this.archiveRetry.get(c) ?? 0) + 1;
          this.archiveRetry.set(c, attempts);
          /**
           * 2026-11-10（P0-2，主人方案 2.2）：**解析失败必须进隔离台账**。
           *
           * 旧行为：停游标重试 5 次 → 第 6 次 continue，游标继续往前 → 这条消息在归档/entries 里
           * 一个字都不留，事后只能靠翻事件分片才知道丢了什么（11-08 那 31 条就是这么丢的）。
           * 新规则（硬）：
           *   · 隔离写入**成功** → 允许跳过这条（游标继续），否则一条坏消息能把整条链卡死；
           *   · 隔离写入**失败** → 游标停在这条前面（retryCursor），下轮再来 —— 宁可重扫，绝不静默丢。
           */
          const okQuarantine = await this.appendParseQuarantine({
            key: `${String((e as { run?: string }).run ?? '')}:${c}:${hashText(rawText)}`,
            at: new Date().toISOString(),
            eventTs: String(e.ts ?? ''),
            cursor: c,
            run: String((e as { run?: string }).run ?? ''),
            type: String(e.type ?? ''),
            source: String(e.source ?? ''),
            senderKey: String((e as { senderKey?: string }).senderKey ?? ''),
            text: rawText.slice(0, 4000),
            errorKind: 'qq_parse_failed',
            parserVersion: QQ_PARSER_VERSION,
            attempts,
            nextAction: 'manual-review',
          });
          if (epoch !== this.timerEpoch) return;
          if (!okQuarantine) {
            retryCursor = c;
            break;
          }
          host.log.warn(
            `[鱼脑·归档] 这条 QQ 消息认不出（第 ${attempts} 次）→ 已写入隔离台账 qq-parse-quarantine.jsonl，游标继续。` +
              `样例：${rawText.replace(/\s+/g, ' ').slice(0, 90)}`
          );
          continue;
        }
        continue;
      }
      archivedLines += 1;
      // 顺手维护「群名 ↔ 群号」对照表：记忆条目的会话标识有三种写法，隐私闸要先归一
      if (parsed.chatName && parsed.chatAddr) {
        if (!this.chatAlias) this.chatAlias = loadChatAlias(dir);
        const norm = parsed.chatName.replace(/[\s,，。!！?？]+/g, '');
        if (norm && this.chatAlias.get(norm) !== parsed.chatAddr) {
          this.chatAlias.set(norm, parsed.chatAddr);
          this.chatAliasDirty = true;
        }
        if (!this.chatAlias.get(parsed.chatAddr)) this.chatAlias.set(parsed.chatAddr, parsed.chatAddr);
        // ⚠️ 2026-10-29 修：`私聊` 这个别名历史上被写成了**别人的号**，
        // 结果主人自己私聊里的 66 条记忆全被归到第三方名下、从主人私聊永远查不到。
        // 现在每次都按"当前这条记录的真实 chatAddr"纠正它 —— 别名表是缓存，不是真相。
        if (norm === '私聊' && parsed.chatAddr !== this.chatAlias.get('私聊')) {
          this.chatAlias.set('私聊', parsed.chatAddr);
          this.chatAliasDirty = true;
        }
      }
      const day = String(e.ts ?? '').slice(0, 10) || new Date().toISOString().slice(0, 10);
      const safeChat = (parsed.chatName || parsed.chatAddr).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
      const sceneChat = this.sceneFileOf(String(parsed.chatAddr || ''), dir, String(parsed.chatName || ''));
      const file = join(dir, day, `${sceneChat}.md`);
      // 正文前面常带 qqbot 写的 `#<message_id> ` 标记；归档时去掉，别让它进长期记忆
      const clean = parsed.body.replace(/^\s*#-?\d+\s*/, '').replace(/\s+/g, ' ').trim();
      if (!clean) continue;
      /**
       * 2026-10-31（入库缺口修复 #1）：**私聊行尾补一段机器归属标记**。
       *
       * 缺口事实：`私聊.md` 是所有私聊共用的一个文件，入库时 `chat` 只能从文件名派生 =「私聊」，
       * 于是几个不同的私聊号，
       * 主人的 `private:主人的号` 全混成同一个场子 —— 按号一条都查不到，隐私闸也分不开，
       * 正是主人红线里「私聊的话不能串到群里 / 别人的话不能记成主人的」最实的那道口子。
       *
       * 只给私聊加标记：群聊文件名已能唯一归属（gate.ts 还有「群名 ↔ 群号」别名表能把群名归一），
       * 不动它，免得动到现有召回口径。旧 md 没有标记，extract.ts 会照旧回落文件名 —— 向后兼容。
       */
      /**
       * 2026-10-31 晚：**所有 QQ 行都带账号标记**（原来只给私聊带 chat）。
       *
       * 群聊只写 `spk`（QQ 号）与 `nm`（当时昵称），**不写 chat** —— 群聊的会话归属继续用文件名，
       * 免得动到既有召回口径（gate 的群名↔群号别名表就是靠这个跑的）。
       * 有了 `spk`，`extract.ts` 才能按账号判「这句是不是我说的」：
       * 群里同名不同人的情况很常见，昵称完全不可信。
       */
      const safeName = String(parsed.personName ?? '').replace(/[|⟨⟩]/g, '').trim().slice(0, 40);
      const isPrivateAddr = /^private:\d{5,12}$/.test(String(parsed.chatAddr || ''));
      const provMark =
        ` ⟨src:qq${isPrivateAddr ? `|chat:${parsed.chatAddr}` : ''}`
        + `${parsed.personId ? `|spk:${parsed.personId}` : ''}`
        + `${safeName ? `|nm:${safeName}` : ''}⟩`;
      if (isPrivateAddr && safeName && String(parsed.personId ?? '') !== SELF_QQ()) this.rememberPeer(String(parsed.chatAddr), safeName, dir);
      const cameHome = /^group:\d+$|^private:\d+$/.test(String(parsed.chatAddr || '')) ? this.chatNameOfAddr(String(parsed.chatAddr), dir) : '';
      const homeFile = cameHome && cameHome !== '群聊' ? cameHome : '';
      const peerTag = isPrivateAddr
        ? this.peerTagOf(String(parsed.chatAddr), dir)
        : (parsed.chatName ? `〔${String(parsed.chatName).replace(/[〕|⟨⟩]/g, '').slice(0, 20)}〕 ` : '');
      // 2026-11-01：自动学习只在「映射还没有」且「名字逐字等于已有正本」时记一笔，
      // 绝不覆盖人工确认过的映射（此前每次入站都用归一化名回写，把正确映射冲掉、同一群分出两本）。
      if (homeFile && !this.loadChatHome(dir)[String(parsed.chatAddr)] && this.isExactScene(dir, homeFile)) {
        this.rememberChatHome(String(parsed.chatAddr), homeFile, dir);
      }
      const line = `- ${peerTag}${String(e.ts ?? '').slice(11, 19)} **${parsed.personName}**：${clean.slice(0, 300)}${provMark}\n`;
      /**
       * 2026-10-30 修复（P0-#10）：顺手给「人物卡」留原料（内存环形，最多 12 条/场子）。
       * 只记解析成功的真实消息；key 用场子键，天然不跨场子。失败绝不影响归档。
       */
      try {
        // 2026-10-30 加固（P0-#10）：只认明确的会话地址 `group:<群号>` / `private:<QQ号>`。
        // 为什么：scopeKeyOf 对认不出的地址会退到 `n<名字>` 命名空间 —— 两个同名但不同的场子
        // 会撞成同一个 key，那正是「跨场子漏一个字」的入口（`to` 死闸当年就是这么漏的）。
        // 宁可这张卡少显示一条，也不许它有跨场子的可能。
        const addr = String(parsed.chatAddr || '');
        const cardKey = /^(?:group|private):\d{5,12}$/i.test(addr)
          ? scopeKeyOf(addr, this.chatAlias ?? undefined)
          : '';
        if (cardKey && parsed.personName) {
          const msgAt = Date.parse(String(e.ts ?? '')) || Date.now();
          const rec = this.recentPeople.get(cardKey) ?? { label: parsed.chatName || parsed.chatAddr || cardKey, at: 0, people: [] };
          if (parsed.chatName) rec.label = parsed.chatName;
          rec.at = Math.max(rec.at, msgAt);
          rec.people.push({
            name: String(parsed.personName).slice(0, 12),
            text: clean.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40),
            at: msgAt,
          });
          if (rec.people.length > 12) rec.people = rec.people.slice(-12);
          this.recentPeople.set(cardKey, rec);
          /**
           * 2026-10-30（S-4）**场子状态文件写入**（代码侧、休眠）：自节流（12 分钟 / 攒够 10 条）。
           * 失败只 debug，绝不影响归档。
           */
          try {
            await this.writeStateCard(cardKey);
            if (epoch !== this.timerEpoch) return;
          } catch (err) {
            if (epoch !== this.timerEpoch) return;
            this.host?.log.debug?.(`[鱼脑·状态卡] 触发写入失败：${(err as Error).message}`);
          }
        }
      } catch {
        /* 卡片原料记不下不影响归档 */
      }
      // 视觉记忆（2026-10-29）：这条消息带图/表情包 → 记一条「谁发的、哪个会话、当时在聊什么」。
      // 不描述图里有什么（没有视觉模型，编内容就是造假），只记可检索的锚点。
      if (looksLikeImage(clean)) {
        const textOnly = clean.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
        this.recordVisual('image', 'received', {
          chat: parsed.chatAddr || parsed.chatName || '',
          speaker: parsed.personName || '',
          context: textOnly || undefined,
        });
      }
      // 她在正文里带 [表情包:xxx] 的那种（真发出去的表情包）也记一笔
      const marker = stickerMarkerOf(clean);
      if (marker) {
        this.recordVisual('sticker', 'picked', { file: marker, chat: parsed.chatAddr || parsed.chatName || '', speaker: '小助手' });
        // 明确选择只记文件与场景；实际 qq_send 发出后才更新发送计数。
        try {
          const cf = stickerCountsFile(dirname(String(cfg.sticker.indexFile || '')));
          const c = loadStickerCounts(cf);
          recordStickerSent(c, marker);
          await saveStickerCounts(cf, c);
          if (epoch !== this.timerEpoch) return;
          // 实际发出后递增 uses，供候选展示时排序。
          try {
            const idx = await loadIndex(cfg.sticker.indexFile).catch(() => []);
            if (epoch !== this.timerEpoch) return;
            if (bumpStickerUses(idx, marker)) {
              await writeFile(cfg.sticker.indexFile, JSON.stringify(Object.fromEntries(idx.map((e) => [e.hash, e])), null, 1));
              if (epoch !== this.timerEpoch) return;
            }
          } catch {
            /* 索引回写失败不影响发图 */
          }
        } catch {
          /* 计数失败不影响发图/归档 */
        }
      }
      try {
        await mkdir(join(dir, day), { recursive: true });
        if (epoch !== this.timerEpoch) return;
        await this.appendArchiveOnce(file, line);
        if (epoch !== this.timerEpoch) return;
        await this.appendTimeline(dir, day, String(e.ts ?? ''), sceneChat, String(parsed.personName ?? ''), clean);
        if (epoch !== this.timerEpoch) return;
        // 2026-10-30（H2）：只留最后 8 行给交接稿用，不额外读盘
        handoffLines.push(line.replace(/\n$/, ''));
        if (handoffLines.length > 8) handoffLines.shift();
      } catch (err) {
        if (epoch !== this.timerEpoch) return;
        host.log.warn(`归档写入失败：${(err as Error).message}`);
        break;
      }
    }
    // 经历层（2026-11-01，主人：「所有经历也全部记进去」）
    if (expBatch.length) {
      try {
        const wrote = appendExperiences(dir, expBatch);
        if (wrote > 0) host.log.info(`[鱼脑·经历] 新增 ${wrote} 条`);
      } catch (err) {
        if (epoch !== this.timerEpoch) return;
        host.log.warn(`经历层写入失败：${(err as Error).message}`);
      }
    }

    // 食时日账结算独立于 entries；只接文件中的高置信 play/state 事实。
    // moment 可能迟到或根本不在事件库，当前日/前一日按文件事实补偿一次。
    feastDays.add(feastDateNow());
    feastDays.add(feastDatePrevious());
    for (const feastDay of feastDays) {
      try {
        const view = readFeastDay(dir, feastDay);
        const summary = feastSummaryText(view);
        if ((view.confirmed.length || view.simulated.length) && (!view.summaryWritten || view.summaryText !== summary)) settleFeastDay(dir, feastDay);
      } catch (err) {
        if (epoch !== this.timerEpoch) return; host.log.debug?.(`食时日账结算失败（不影响归档）：${(err as Error).message}`); }
    }
    // 2026-10-29 19:4x 支持案例（「entries.jsonl 一个都没生成，但归档 cursor 在往前走」）：
    // 归档这条链**静默失败**过 —— `parseQqLine` 不认他们的消息格式时，一个 md 都不写、
    // 一个条目都不长，面板只显示 0 条，日志里却什么都没有。现在只要有一条 QQ 事件没认出来就报一次（30 分钟节流）；
    // 2026-10-30 加（P0-#2）：**部分失败也要报** —— 整批失败现在会卡住游标（可重试），
    // 但「一半认出一半没认出」时游标仍会前进，那几条就真丢了，至少要让日志里看得见。
    if (skippedEvents > 0 && Date.now() - this.lastParseWarnAt > 30 * 60 * 1000) {
      this.lastParseWarnAt = Date.now();
      host.log.warn(
        `[鱼脑·归档] 这批里有 ${skippedEvents} 条消息格式认不出来` +
          `（已正常归档 ${archivedLines} 条；认不出的那条让游标**停在它前面**等下轮重试，试满 5 次才跳过）。` +
          `期望格式：「【QQ群 名[group:群号] 时间】昵称(QQ:号)：正文」/「【QQ群 名（群号 群号） 时间】昵称(QQ:号)：正文」` +
          `「【QQ群 群名 时间】昵称(QQ:号)：正文」（无群号，靠群名别名表兜底）` +
          `「【QQ私聊 时间 昵称(QQ:号)】[private:号] 正文」/「【QQ私聊 时间 昵称(QQ:号)】：正文」。` +
          `样例：${skippedSample}`
      );
    }

    // 2026-10-31（入库缺口修复 #2）：星邮原文这次落了几条 —— 以前这一类是 0 条且没人知道
    if (starArchived > 0) host.log.info(`[鱼脑·归档] 星邮原文落盘 ${starArchived} 行（memory/<日期>/星邮.md）`);

    /**
     * 2026-10-30（S-2）**silence shadow**：每 10 分钟算一次「她说了、他回没回」，
     * **只写 info 日志**（本轮不进前缀、不触发 nudge —— 上线等主人点头）。
     * 用跟媒体同步同一个两级上跳路径（见 M-1），别再写成三级。
     */
    if (Date.now() - this.lastSilenceShadowAt > 10 * 60 * 1000) {
      this.lastSilenceShadowAt = Date.now();
      try {
        const st = shadowSilence(join(dir, '..', '..', 'data', 'runs'), { hours: 6, maxRuns: 20 });
        this.lastSilenceLevel = st.level;
        this.lastSilenceUnanswered = st.unanswered;
        host.log.info(
          `[鱼脑·silence shadow] 扫 ${st.scanned} 条事件 → 连续没回 ${st.unanswered} 轮（level ${st.level}）；` +
            `话术（仅日志）：${silenceHint(st.level).slice(0, 40)}…`
        );
      } catch (err) {
        if (epoch !== this.timerEpoch) return;
        host.log.warn(`silence shadow 失败（不影响归档）：${(err as Error).message}`);
      }
    }

    // 归档之后立刻抽命题进 entries.jsonl —— 「说一句话就长一条记忆」，不等夜里批量重建。
    try {
      await this.ingestNewArchive();
      if (epoch !== this.timerEpoch) return;
    } catch (err) {
      if (epoch !== this.timerEpoch) return;
      host.log.warn(`记忆抽取失败：${(err as Error).message}`);
    }

    // 2026-10-30 修复（H2）：「清理上下文那一刻」的写侧 —— 定时滚动 / 会话空档各写一份自动交接稿。
    // 零模型调用（纯模板）；失败只 debug，绝不影响归档主链路。
    try {
      await this.autoHandoffTick(handoffLines);
      if (epoch !== this.timerEpoch) return;
    } catch (err) {
      if (epoch !== this.timerEpoch) return;
      host.log.debug?.(`自动交接稿写入失败（不影响归档）：${(err as Error).message}`);
    }

    /**
     * 2026-10-30 修复（R2/R4）：游标收尾 —— 推进到**最后一个成功处理的事件**。
     *
     * 三种情形：
     *   · 本批中途 break（有认不出/写失败的）→ `lastOkCursor` 已停在它前面，下一轮从那条重试；
     *   · 整批走完 → 推到批末；
     *   · 一条都没推进（水位没变）→ 不写文件，避免无意义的盘写。
     * 这条同时替掉了原来的 P0-#2「整批都没解析出来才不推进」—— 那是批级判据，
     * 现在细化到事件级，部分失败也不会被静默吞掉（verify 判定项）。
     */
    if (!retryCursor) lastOkCursor = Math.max(lastOkCursor, prevProcessedCursor);
    if (retryCursor > 0) {
      host.log.debug?.(`[鱼脑·归档] 有 ${skippedEvents} 条认不出，游标停在第 ${retryCursor} 条之前重试（已推进到 ${lastOkCursor}）`);
    }
    if (lastOkCursor > this.archiveCursor) {
      this.archiveCursor = lastOkCursor;
      try {
        await writeFile(this.archiveStateFile(), JSON.stringify({ cursor: this.archiveCursor }), 'utf8');
        if (epoch !== this.timerEpoch) return;
      } catch {
        /* 记不下就下次重扫，最多重复几行 */
      }
    }
    // 别名表有变化就落盘（隐私闸和面板都靠它把群名/群号认成同一处）
    if (this.chatAliasDirty && this.chatAlias) {
      try {
        saveChatAlias(dir, this.chatAlias);
        this.chatAliasDirty = false;
      } catch (err) {
        if (epoch !== this.timerEpoch) return;
        host.log.warn(`会话别名表写入失败：${(err as Error).message}`);
      }
    }
  }

  /**
   * 2026-10-30 修复（R4）：把**群名**解析成 `group:<群号>`（用于"只有群名没有群号"的第三种形态）。
   *
   * 数据源就是归档自己维护的 `memory/.chat-alias.json`（群名 → 会话地址）。
   * 认不出就返回空串 —— 调用方负责"不吞事件、游标停在原地重试"，绝不静默丢。
   * 两条都试：归一后（去空格标点）与原文，跟 `chatKey()` 的口径保持一致。
   */
  private resolveChatAddr(name: string, dir: string): string {
    const raw = String(name || '').trim();
    if (!raw || !dir) return '';
    try {
      if (!this.chatAlias) this.chatAlias = loadChatAlias(dir);
      const norm = raw.replace(/[\s,，。!！?？]+/g, '');
      const hit = this.chatAlias.get(norm) || this.chatAlias.get(raw) || '';
      // 只认明确的会话地址；别名表里也可能存着别的名字，那种不算
      return /^(?:group|private):\d{5,12}$/i.test(hit) ? hit : '';
    } catch {
      return '';
    }
  }

  /**
   * 2026-10-30 修复（H2）**「清理上下文那一刻」**：清理前自己写一份交接稿，醒来第一件事读它。
   *
   * 主人的原话：「清理前自己写一份交接稿，醒来第一件事读它。迷迷糊糊马上又好了。」
   * 三件硬约束（Lead 定的，一条都不许破）：
   *   · **写的时候零模型调用** —— 全是模板拼装，来源都是现成的（刚归档的那几行 / 没回的场子 /
   *     待收规矩候选 / 她自己的打算）。宁可朴素，也不许调 LLM（成本与延迟不可控）；
   *   · 交接稿落 `workspace/handoffs/<YYYYMMDD-HHMM>-auto.md`，带 `-auto` 后缀，
   *     **绝不覆盖桌宠手写的手动稿**；只保留最近两版（更早的自动稿删掉，手动稿一根手指都不碰）；
   *   · 单份 ≤600 字；注入 ≤900 字；只注入一次（`lastRehydrated` 记在 state 里）。
   * 另：重认注入**不进 entries、不参与 rerank、不计入 recall 预算** —— 它只是一条内部事件。
   * 开关：`memory.handoffRehydrate.enabled: false`（默认 true）→ 既不写也不读。
   */
  private handoffState: { lastRehydrated?: string; lastAutoWriteAt?: number } | null = null;
  private lastHandoffGapWriteAt = 0;
  /** 2026-10-30（S-2）：silence shadow 的上次运行时间（10 分钟一次，别每个 tick 都扫 runs） */
  private lastSilenceShadowAt = 0;
  /** 2026-10-30（L-1）：`记忆钩子目录.md` 解析出来的锚点词（10 分钟缓存） */
  private moodCache: { at: number; text: string } | null = null;
  private hookAnchorsCache: { at: number; words: string[] } | null = null;
  /** 惰性自愈节流：embed 调用失败当场拉起 Ollama，5 分钟内只触发一次（别刷屏/吃 CPU） */
  /** 节拍提醒轮次（每 20 轮提醒她回看有没有值得记识海的，从 shihai 搬来）。 */
  private turns = 0;
  private seenRemind: { day: string; count: number } = { day: '', count: 0 };
  /** 2026-10-30（L-1）：上次翻冷库的时间（自动回想那条走 10 分钟节流） */
  private lastColdLookupAt = 0;
  private readonly coldRecallCache = new Map<string, { at: number; hits: Hit[] }>();
  /**
   * 2026-10-30（面板 ②）**本次运行的真实计数**：冷库翻了几次、注入多少字。
   * 面板上会标明「本次运行」，因为它们不落盘（重启归零）—— 宁可说清楚，也不编一个总数。
   */
  private runCounters = { coldLookups: 0, injectChars: 0, archiveLines: 0 };
  /** 2026-10-30（串区应急）：发送拦截次数 / 工具调用里"to 丢失"的检出次数 */
  private sendBlocked = 0;
  private dirtyCallSeen: { at: number; count: number } | null = null;
  /** 2026-10-30（面板 ②）：silence shadow 最近一次判定（null = 还没跑过 → 显示"未启用"） */
  private lastSilenceLevel: number | null = null;
  private lastSilenceUnanswered = 0;
  /**
   * 2026-10-30（控制台 ③）**情绪只认 sidecar `memory/emotions.jsonl`**（fix-memory 算的），
   * `entries.valence` 一律忽略（那个字段全是 0，永远不会变）。
   * 带 mtime 缓存：文件没变就不重新 parse（283KB，别每次全量）。
   */
  private emoCache: { mtimeMs: number; map: Map<string, { v: number; a: number; why: string }> } | null = null;
  /** 2026-10-30（面板）向量嵌入均耗时的缓存（5 分钟内复用，别每次开页都打模型） */
  private embedMsCache: { at: number; ms: number } | null = null;

  /** 读情绪 sidecar（按 id 索引）；读不到返回空 Map（调用方显示"未算"）。 */
  private emotions(dir: string): { map: Map<string, { v: number; a: number; why: string }>; mtimeMs: number } {
    const file = join(dir, 'emotions.jsonl');
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      this.emoCache = null;
      return { map: new Map(), mtimeMs: 0 };
    }
    if (this.emoCache && this.emoCache.mtimeMs === mtimeMs) return { map: this.emoCache.map, mtimeMs };
    const map = new Map<string, { v: number; a: number; why: string }>();
    try {
      for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line) as { id?: string; valence?: number; arousal?: number; why?: string };
          const id = String(r.id || '');
          if (!id) continue;
          map.set(id, { v: Number(r.valence ?? 0), a: Number(r.arousal ?? 0), why: String(r.why || '') });
        } catch {
          /* 坏行跳过 */
        }
      }
    } catch {
      /* 读失败就当没有 */
    }
    this.emoCache = { mtimeMs, map };
    this.host?.log.debug?.(`[鱼脑·情绪] 读 sidecar：${map.size} 条（mtime ${new Date(mtimeMs).toISOString()}）`);
    return { map, mtimeMs };
  }
  /**
   * 2026-10-30 修复（D-1，最高优先级）**入库判定必须同时看热库和冷库**。
   * 事故：迁移把 6000 条拆成热 2090 / 冷 3910，重启后重扫 md，R3b 那条
   * 「正文不在（**热**）库里就算新内容 → 改号入库」只看得见热库 → 冷库里的 724 条被当成新内容又灌回热库
   * （id 还完全相同）→ 再迁移又搬走、重启又灌回来 = 死循环 + 热冷双份。
   * 这里缓存一份冷库指纹（id + 去空白正文），10 分钟有效；**读失败返回 null**（调用方据此整轮不打新条目）。
   */
  private coldKeysCache: { at: number; ids: Set<string>; texts: Set<string> } | null = null;
  /** 冷库剔重的节流（同一进程 30 分钟最多跑一次，别每个 tick 都重写 entries.jsonl） */
  private lastColdPruneAt = 0;
  /**
   * 2026-10-30（S-4）**场子状态文件**（桌宠最想要的"不用调也在场"）：
   * `workspace/state/<会话键>.md`，每个场子一份，内容"这一局/这件事到哪儿了"（≤200 字），
   * 模板拼装、**零模型调用**；下一轮只读**当前场子**那一份。
   * ⚠️ 本轮只做代码侧（**休眠**）：`fishtools.stateCard` 变量没有任何模板引用 → 前缀零变化。
   */
  private stateCardWritten = new Map<string, { at: number; count: number }>();
  private stateCardCache: { at: number; key: string; block: string } | null = null;
  /** 2026-10-30（S-4）：状态文件写/读的次数（debug 日志用） */
  private stateCardWrites = 0;
  private stateCardReads = 0;
  /** 2026-10-30（S-5）：接续摘要的缓存（同一状态同一文本） */
  private resumeCache: { at: number; key: string; stamp: string; line: string } | null = null;

  /** 交接重认的总开关（关掉后既不写也不读）。 */
  private handoffEnabled(): boolean {
    if (this.integratedMemory()) return false;
    if (this.opts.cfg.enabled === false) return false;
    // 2026-10-30：config.ts 已补 `memory.handoffRehydrate` 的 schema，这里直接读类型化路径（不再 cast）
    return this.opts.cfg.memory?.handoffRehydrate?.enabled !== false;
  }

  /** `workspace/handoffs`（memory.dir 的上一级 = workspace 根）。 */
  private handoffsDirPath(): string {
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return '';
    return join(dir, '..', 'handoffs');
  }

  /** 交接重认的 state（记住"上次醒来重认是什么时候"），跟归档 state 放同一个目录。 */
  private handoffStateFile(): string {
    return join(dirname(this.opts.cfg.sticker.indexFile), 'fishtools-handoff.json');
  }

  private loadHandoffState(): { lastRehydrated?: string; lastAutoWriteAt?: number } {
    if (this.handoffState) return this.handoffState;
    try {
      this.handoffState = JSON.parse(readFileSync(this.handoffStateFile(), 'utf8')) || {};
    } catch {
      this.handoffState = {};
    }
    return this.handoffState;
  }

  private saveHandoffState(): void {
    try {
      mkdirSync(dirname(this.handoffStateFile()), { recursive: true });
      writeFileSync(this.handoffStateFile(), JSON.stringify(this.handoffState ?? {}), 'utf8');
    } catch {
      /* 记不下就下次再判，最多少注入一次 */
    }
  }

  /** 本地时间戳 `YYYYMMDD-HHMM`（文件名用）。 */
  private handoffStamp(d = new Date()): string {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  }

  /**
   * 拼交接稿（**纯模板，零模型调用**）：三段 —— 发生了什么 / 悬着什么 / 打算做什么。
   * 单份硬顶 600 字（超了按段截断，宁可短）。
   */
  /**
   * 2026-11-03（交接空壳修复）：`recentLines` 只有「本次 tick 新归档的几行」，
   * 而归档循环 2 分钟一次、交接稿 20~30 分钟才写一次 ⇒ 大多数时候拿到空数组，
   * 「发生了什么」就退化成一成不变的「（这段时间没有新内容）」。
   * 回退到「今天归档 md 的尾部」：按文件 mtime 取最近 3 小时动过的场景文件，
   * 各读末尾几行，合并后取最后 max 条。纯文件读，零模型调用。
   */
  private recentMdLines(max: number): string[] {
    try {
      const memDir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (!memDir) return [];
      const now = new Date();
      const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const dayDir = join(memDir, day);
      if (!existsSync(dayDir)) return [];
      // 2026-11-03（交接正文只剩 15 字的修复）：`时间线.md` 是**索引**，正文只留 15 字
      // （appendTimeline 里 `.slice(0,15)`），拿它当「发生了什么」只能得到一堆半句话。
      // 改为优先读**场景正文 md**（桌宠-local / 群-* / 私聊-*，正文按 300 字封顶），
      // 时间线只在没有任何场景文件时兜底（老目录/异常情况）。
      // 去重靠"整行文本相同则不重复收"，避免同一句被两个文件各收一遍。
      const picked: Array<{ t: number; line: string }> = [];
      for (const f of readdirSync(dayDir)) {
        if (!f.endsWith('.md') || f.startsWith('SESSION_STATE') || f === '时间线.md' || f === '索引.md') continue;
        const p = join(dayDir, f);
        let st;
        try {
          st = statSync(p);
        } catch {
          continue;
        }
        if (Date.now() - st.mtimeMs > 3 * 3600 * 1000) continue;
        let text = '';
        try {
          text = readFileSync(p, 'utf8');
        } catch {
          continue;
        }
        const lines = text.split(String.fromCharCode(10)).filter((l) => l.startsWith('- '));
        for (const l of lines.slice(-4)) picked.push({ t: st.mtimeMs, line: l });
      }
      // 时间线兜底（只在场景文件一个都没读到的时候用）
      if (!picked.length) {
        try {
          const tl = join(dayDir, '时间线.md');
          if (existsSync(tl)) {
            const tlLines = readFileSync(tl, 'utf8').split(String.fromCharCode(10)).filter((l) => l.startsWith('- '));
            if (tlLines.length) return tlLines.slice(-max);
          }
        } catch {
          /* 兜底失败就空手 */
        }
      }
      const seenLine = new Set<string>();
      const uniq = picked.filter((x) => {
        const k = x.line.trim();
        if (seenLine.has(k)) return false;
        seenLine.add(k);
        return true;
      });
      uniq.sort((a, b) => a.t - b.t);
      return uniq.slice(-max).map((x) => x.line);
    } catch {
      return [];
    }
  }

  private buildHandoffDraft(recentLines: string[], trigger: string): string {
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    // ① 发生了什么：刚刚归档的那几行（已经带时间/说话人，太长的截断）
    // 2026-11-03：本次 tick 没有新归档行时，回退读今天的 md 尾部（详见 recentMdLines）。
    const srcLines = recentLines.length ? recentLines : this.recentMdLines(8);
    const happened = srcLines
      // 去掉行首 `- ` 与机器标记 `⟨src:…⟩`（那是给入库判 self 用的，不该进给人的稿子）
      .map((l) => String(l).replace(/^- /, '').replace(/\u27e8[^\u27e9]*\u27e9/g, '').replace(/\s+/g, ' ').trim())
      .filter((t) => t && !isNotATopic(t))
      // 按行内时刻排（2026-11-03：原来按文件 mtime 排，会把 15:10 的群消息排到 21:38 后面，读起来像倒叙）
      .map((t, i) => {
        const m = /(\d{2}):(\d{2}):(\d{2})/.exec(t);
        const key = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : -1;
        return { t, key, i };
      })
      .filter((x) => x.key >= 0)
      .sort((a, b) => a.key - b.key || a.i - b.i)
      // 2026-11-04：原来 slice(-6) + 硬截 60 字，每条都被劈成半句话。改成最多 5 条、
      // 先找句号/问号/换行再截（45 字），并丢掉 <=8 字的纯应答与感叹。
      .filter((x) => {
        const body = x.t.replace(/^\S*\s*/, '');
        return body.length > 8 || /[0-9%]/.test(body);
      })
      .slice(-5)
      .map((x) => {
        // 真实行的顺序是「- 〔场子〕 时:分:秒 **昵称**：正文」（场子在时间前），
        // 也兼容时间在前的老格式；两种都剥掉，只留时间戳 + 正文，省字也更好读。
        const head = /^(?:〔[^〕]{1,20}〕\s*)?(\d{2}:\d{2}:\d{2})\s*(?:〔[^〕]{1,20}〕\s*)?(?:\*\*[^*]{1,24}\*\*[：:]\s*)?/.exec(
          x.t,
        );
        const stamp = head ? String(head[1] ?? '') : '';
        let body = head && head[0].length ? x.t.slice(head[0].length) : x.t;
        const cut = body.split(new RegExp('[。！？!?]'))[0] ?? body;
        body = cut.length ? cut : body;
        if (body.length > 45) body = body.slice(0, 45) + '…';
        return `- ${stamp ? stamp + ' ' : ''}${body}`.trim();
      });

    // ② 悬着什么：最近有动静的场子（谁最后说话）+ 待收规矩候选
    const pendingThings: string[] = [];
    try {
      const nowMs = Date.now();
      const actives = [...this.liveConvs.entries()]
        .filter(([, t]) => nowMs - t < 60 * 60 * 1000)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3);
      for (const [k, t] of actives) {
        const mins = Math.max(1, Math.round((nowMs - t) / 60000));
        pendingThings.push(`- ${k} 最后一次动静 ${mins} 分钟前（等谁开口/要不要接）`);
      }
    } catch {
      /* 场子列表拿不到就算了 */
    }
    // 2026-10-30（H2）：安静的时候 liveConvs 可能还没人写过 —— 用归档留下的「最近在场的人」兜底，
    // 别让「悬着什么」整段空着（那样交接稿就失去意义了）。
    if (!pendingThings.length) {
      try {
        let bestAt = 0;
        let bestLabel = '';
        for (const [, rec] of this.recentPeople) {
          if (rec.at > bestAt) {
            bestAt = rec.at;
            bestLabel = rec.label || '';
          }
        }
        if (bestAt && Date.now() - bestAt < 60 * 60 * 1000) {
          const mins = Math.max(1, Math.round((Date.now() - bestAt) / 60000));
          pendingThings.push(`- ${bestLabel || '最近说过话的场子'} 最后一次动静 ${mins} 分钟前（要不要接一句）`);
        }
      } catch {
        /* 兜底失败就算了 */
      }
    }
    try {
      const pending = loadPending(this.pendingFile());
      // 2026-11-03（交接空壳修复）：只报 48 小时内的候选。原来不分新旧，
      // 10-28 / 10-31 那批一直挂在「悬着什么」里，每天醒来看到的都是同一句旧账。
      const freshPending = pending.filter((p) => {
        const at = Date.parse(String((p as { at?: string }).at ?? ''));
        return Number.isFinite(at) && Date.now() - at < 48 * 3600 * 1000;
      });
      if (freshPending.length) pendingThings.push(`- 待收规矩候选 ${freshPending.length} 条（48 小时内，等主人定）`);
    } catch {
      /* 候选读不出来就算了 */
    }

    // ③ 打算做什么：她自己的意图（purpose 状态里躺着的那条），没有就写"继续待着"
    const plans: string[] = [];
    try {
      const st = this.loadPurposeStateOnce();
      const intent = (st as { pendingIntent?: { kind?: string; note?: string } } | null)?.pendingIntent;
      if (intent && (intent.kind || intent.note)) plans.push(`- 原本的打算：${String(intent.note || intent.kind).slice(0, 50)}`);
    } catch {
      /* 意图读不出来就算了 */
    }
    // 2026-11-04：原来这句「继续待在这个场子，等主人开口」是纯空话（三份样本里两份都是它），
    // 改成写清触发条件——下次醒来能据此判断该不该动。
    if (!plans.length)
      plans.push(
        '- 没有具体打算：等两件事之一——主人先开口，或这个场子来新消息/到点提醒；在那之前只维持在场，不主动找活。',
      );

    const head = `# 自动交接（${day} ${hhmm}，触发：${trigger}）`;
    const sec = (title: string, body: string[]) => `${String.fromCharCode(10)}## ${title}${String.fromCharCode(10)}${(body.length ? body : ['- （这段时间没有新内容）']).join(String.fromCharCode(10))}`;
    /**
     * 2026-10-30（主人要求）**留一格自由文本** —— 「模板要留一格自由文本，别做成三个填空框」。
     * 来源：`workspace/handoffs/_auto-free.md` 的第一行有效内容（她自己/主人随时能改这个文件，零模型调用）。
     * 空着就**整格省略**（不输出空标题；选这个是因为"整格出现/消失"比"永远写一句占位"更不容易让前缀长度白抖）。
     */
    const free = this.readFreeHandoffLine();
    // 2026-10-31：三段全空（发生了什么/悬着什么都空、自由文本也空）→ 返回空串，别落 330 字节空壳
    if (happened.length === 0 && pendingThings.length === 0 && !free) {
      return '';
    }
    let text = head + sec('发生了什么', happened) + sec('悬着什么', pendingThings) + sec('打算做什么', plans)
      + (free ? sec('我想记一句', [`- ${free}`]) : '');
    if (text.length > 600) text = `${text.slice(0, 597)}…`;
    return text;
  }

  /**
   * 读「我想记一句」那一格：`workspace/handoffs/_auto-free.md` 的第一行有效内容。
   * 这是个**给她自己/主人写的一句话**的小文件（不是共享仓库文件），不存在或空着就返回空串。
   */
  private readFreeHandoffLine(): string {
    try {
      const hd = this.handoffsDirPath();
      if (!hd) return '';
      const f = join(hd, '_auto-free.md');
      if (!existsSync(f)) return '';
      const line = readFileSync(f, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => !!l && !l.startsWith('#'));
      return line ? line.slice(0, 60) : '';
    } catch {
      return '';
    }
  }

  /**
   * 写交接稿（定时 / 空档触发）：`<stamp>-auto.md` 覆盖写同分钟的那份，**只留最近两版**。
   * 手动稿（不带 `-auto`）一律不碰 —— 只清理自己写的自动稿。
   */
  private async writeHandoffDraft(recentLines: string[], trigger: string): Promise<void> {
    const epoch = this.timerEpoch;
    const hd = this.handoffsDirPath();
    if (!hd) return;
    /**
     * 2026-10-30（H2）：先确认 memory.dir 的上一级**真的像 workspace 根**再写。
     * 理由跟 notes 那条一样：memory.dir 配错一级时，绝不该把交接稿撒到别人的目录里
     * （单测把 memory.dir 放在系统临时目录时尤其明显 —— 那会把文件写到 %TEMP%\handoffs）。
     */
    const ws = join(hd, '..');
    const looksLikeWorkspace = ['PARTNER.md', 'CONSTITUTION.md', 'knowledge', 'partner', join('memory', 'rules.md')]
      .some((rel) => existsSync(join(ws, rel)));
    if (!looksLikeWorkspace) {
      this.host?.log.debug?.(`交接稿跳过：${ws} 不像 workspace 根（没有 PARTNER.md/knowledge/memory/rules.md 之类）`);
      return;
    }
    const text = this.buildHandoffDraft(recentLines, trigger);
    if (!text.trim()) {
      const st0 = this.loadHandoffState();
      st0.lastAutoWriteAt = Date.now();
      this.saveHandoffState();
      this.host?.log.debug?.('交接稿三段全空，跳过落盘');
      return;
    }
    const file = join(hd, `${this.handoffStamp()}-auto.md`);
    await mkdir(hd, { recursive: true });
    if (epoch !== this.timerEpoch) return;
    await writeFile(file, text, 'utf8');
    if (epoch !== this.timerEpoch) return;
    // 只保留最近两版自动稿（更早的自动稿删掉；手动稿不匹配这个正则，碰不到）
    try {
      const autos = (await readdir(hd))
        .filter((f) => /^\d{8}-\d{4}-auto\.md$/.test(f))
        .sort()
        .reverse();
      if (epoch !== this.timerEpoch) return;
      for (const old of autos.slice(12)) {
        try {
          unlinkSync(join(hd, old));
        } catch {
          /* 删不掉就留着，不影响 */
        }
      }
    } catch {
      /* 目录读不出来就算了 */
    }
    if (epoch !== this.timerEpoch) return;
    const st = this.loadHandoffState();
    st.lastAutoWriteAt = Date.now();
    this.saveHandoffState();
    this.host?.log.debug?.(`自动交接稿已写：${file}（${text.length} 字，触发=${trigger}）`);
  }

  /**
   * 定时/空档检查（挂在归档循环里，每 2 分钟一次）：
   *   · 每 20~30 分钟滚动更新一次（默认 25 分钟，取中间值，避免抖动）；
   *   · 检测到「会话空档」（20 分钟没人说话）时也写一次（同一个空档只写一次）。
   */
  private async autoHandoffTick(recentLines: string[]): Promise<void> {
    const epoch = this.timerEpoch;
    if (!this.handoffEnabled()) return;
    const st = this.loadHandoffState();
    const now = Date.now();
    // 周期夹在 20~30 分钟（config.ts 的 schema 也是这个范围；这里再夹一次防手改 config.json）
    const everyMs = Math.max(20, Math.min(30, Number(this.opts.cfg.memory?.handoffRehydrate?.everyMin) || 25)) * 60 * 1000;
    const lastWrite = Number(st.lastAutoWriteAt ?? 0);
    if (lastWrite && now - lastWrite < everyMs) {
      // 还没到滚动周期，只看一眼"空档"
      const gapMs = 20 * 60 * 1000;
      const idle = this.lastExternalAt > 0 && now - this.lastExternalAt > gapMs;
      if (!(idle && now - this.lastHandoffGapWriteAt > gapMs)) return;
      this.lastHandoffGapWriteAt = now;
      await this.writeHandoffDraft(recentLines, '会话空档');
      if (epoch !== this.timerEpoch) return;
      return;
    }
    await this.writeHandoffDraft(recentLines, lastWrite ? '定时滚动' : '首次生成');
    if (epoch !== this.timerEpoch) return;
  }

  /** 找最近一份 ≤24h 的自动交接稿（找不到返回 null）。 */
  private async latestAutoHandoff(): Promise<{ file: string; text: string; at: number } | null> {
    const hd = this.handoffsDirPath();
    if (!hd) return null;
    try {
      const files = (await readdir(hd)).filter((f) => /^\d{8}-\d{4}-auto\.md$/.test(f)).sort().reverse();
      for (const f of files.slice(0, 2)) {
        const p = join(hd, f);
        const text = await readFile(p, 'utf8');
        const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})/.exec(f);
        let at = 0;
        if (m) at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime();
        if (!at) {
          try {
            at = statSync(p).mtimeMs;
          } catch {
            at = 0;
          }
        }
        if (at && Date.now() - at <= 24 * 3600 * 1000) return { file: p, text, at };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * 从交接稿里挑锚点，用来按图索骥找旧记忆。
   *
   * ⚠️ 2026-10-30 修（H2c 补）：原来只认 `「…」` 引号词和 `group:/private:` 标签 ——
   * 而我们**自己生成的交接稿正文里既没有引号也没有会话标签**（是 `- 08:47 **主人**：那个版本先别发…`），
   * 所以生产里锚点会全是空、整条"按锚点捞"从来没生效（探针里是靠手写引号才侥幸过的）。
   * 现在补一条：从正文里抽**实词片段**（连续汉字 ≥3 字，去掉时间/人名前缀和虚词），按长度优先，最多 4 个。
   */
  private handoffAnchors(text: string): string[] {
    const src = String(text || '');
    const out: string[] = [];
    // ① 引号里的词最可靠
    for (const m of src.matchAll(/[「『"]([^」』"]{2,12})[」』"]/g)) out.push(m[1].trim());
    // ② 会话标签
    for (const m of src.matchAll(/\b(?:group|private):\d{5,12}\b/g)) out.push(m[0]);
    // ③ 正文实词片段：去掉 `- HH:MM **名**：` 前缀，取连续汉字 3~8 字
    const STOP = /^(那个|这个|什么|怎么|我们|他们|你们|就是|而且|但是|所以|因为|如果|还是|已经|没有|一个|一下|时候|现在|今天|昨天|刚才|事情|东西|问题|感觉|觉得|应该|可能|真的|有点|这些|那些)$/;
    const spans: string[] = [];
    for (const line of src.split(/\r?\n/)) {
      const body = line
        .replace(/^-\s*/, '')
        .replace(/^\d{1,2}:\d{2}(?::\d{2})?\s*/, '')
        .replace(/^\*\*[^*]{1,20}\*\*[:：]\s*/, '')
        .replace(/^（[^）]*）/, '');
      for (const m of body.matchAll(/[\p{Script=Han}]{3,8}/gu)) {
        const w = m[0];
        if (STOP.test(w)) continue;
        spans.push(w);
      }
    }
    spans.sort((a, b) => b.length - a.length);
    out.push(...spans);
    // 去重 + 只要 2 个字以上的，最多 4 个（锚点太多会把注入撑爆）
    return [...new Set(out.filter((x) => x.length >= 2))].slice(0, 4);
  }

  /**
   * 2026-10-30 修复（H2b，Lead 收紧口径）：这条记忆是不是**主人这一侧**（桌宠 / 主人私聊）。
   * 为什么需要：「跨会话放行」是**转述级**的（`crossAllowed` 放行 ≠ 允许搬原句）。
   * 主人定的规矩是「跨会话搬运先问他」，所以重认注入里：
   *   · 主人这一侧（桌宠 / 主人私聊）→ 给原句（他要的就是"记得当时那句话"）；
   *   · 别的场子（群 / 第三方私聊）→ **只给 id + 出处 + 说话人 + 时间 + 来源场子名**，一个字正文都不给。
   */
  private isOwnerSideChat(chat: string): boolean {
    const c = String(chat || '').trim();
    if (!c) return false;
    try {
      const key = scopeKeyOf(c, this.chatAlias ?? undefined);
      return this.isOwnerSideKey(key);
    } catch {
      return false;
    }
  }

  /**
   * 2026-11-10（89dd 评估 §7.3 ②）：判据抽出来一份，给「手上只有 scopeKey」的地方用。
   * 口径不变：桌宠（pet）或主人私聊（p<ownerQq>）。
   */
  private isOwnerSideKey(key: string): boolean {
    const k = String(key ?? '').trim();
    if (!k) return false;
    if (k === 'pet') return true;
    const owner = this.ownerQq();
    return !!owner && k === `p${owner}`;
  }

  /**
   * 2026-11-10（89dd 评估 §7.3 ②）：**当前这轮在谁的场子里** —— 桌宠/主人私聊才算主人这一侧。
   *
   * 为什么不用 currentScopeKey() 自己判：它是「最新场子」的近似（liveConvs 20 分钟 / recentPeople
   * 30 分钟），本来就拿不准，所以这里再加一条 —— **空 key 一律当「不是主人这一侧」**（fail-closed），
   * 宁可少推一次提醒，也不把她的浏览痕迹推到群里。
   */
  private currentIsOwnerSide(): boolean {
    try {
      const key = this.currentScopeKey();
      if (!key) return false;
      return this.isOwnerSideKey(key);
    } catch {
      return false;
    }
  }

  /** 场子的可读标签（群名 / 私聊）：别名表反查，拿不到就退回原始会话地址。 */
  private chatLabelOf(chat: string): string {
    const c = String(chat || '').trim();
    if (!c) return '未知场子';
    try {
      // 别名表可能是懒加载的（只跑重认这条路径时还没读过），这里补一次
      if (!this.chatAlias) {
        const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
        if (dir) this.chatAlias = loadChatAlias(dir);
      }
      if (!this.chatAlias) return c;
      for (const [name, addr] of this.chatAlias) {
        if (addr === c && name && !/^(?:group|private):\d+$/i.test(name)) return name;
      }
    } catch {
      /* 反查失败就退回原值 */
    }
    return c;
  }

  /**
   * 2026-10-30 修复（H2c）**冷库兜底**：热库按锚点捞不够 3 条时，去冷库再捞一次。
   *
   * 为什么要这条（主人点名的坑）：「会吼的剑，幽暗地域 X:116 Y:-192 卡在石头缝那条」是
   * **一辈子只命中一次**的稀有关系；热库只留近 14 天，搬走之后醒来问旧事就是空。
   * 接口：`splitdb.loadCold(memDir)` —— 冷库现在是空的，所以这条路径**返回空也要能走通、不许抛错**。
   * 判据（Lead 定的）：只有「往回指」的语境（上次/之前/还记得/那次/那天/当时…）才翻冷库；闲聊不翻。
   */
  private async coldAnchorHits(anchors: string[]): Promise<Entry[]> {
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir || !anchors.length) return [];
    let cold: Entry[] = [];
    try {
      cold = loadCold(dir) as Entry[]; // 冷库为空 → 返回 []（这就是 2026-10-30 的现状）
    } catch (err) {
      this.host?.log.debug?.(`冷库读取失败（不影响热库重认）：${(err as Error).message}`);
      return [];
    }
    if (!cold.length) return [];
    const out: Entry[] = [];
    for (const e of cold) {
      if (!e || e.invalid || e.hidden) continue;
      const text = String(e.text || '');
      if (anchors.some((a) => a && text.includes(a))) out.push(e);
      if (out.length >= 5) break;
    }
    return out;
  }

  /** 这段话是不是「往回指」（决定要不要翻冷库）。 */
  private looksLikePastRef(text: string): boolean {
    return /(上次|上回|之前|以前|那次|那天|当时|后来|还记得|记得|曾经|当年)/.test(String(text || ''));
  }

  /**
   * 最近 windowMs 内有没有 Core 写的原生交接笔记：`handoffs/` 下不带 `-auto` 的 `.md`，
   * 文件名是 ISO 时间戳（2026-11-09T12-34-24Z.md）。读目录失败就当没有。
   */
  private nativeHandoffRecent(windowMs: number): boolean {
    try {
      const now = Date.now();
      for (const name of readdirSync(this.handoffsDirPath())) {
        if (!name.endsWith('.md') || name.endsWith('-auto.md')) continue;
        const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.md$/.exec(name);
        if (!m) continue;
        const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
        const age = now - t;
        if (Number.isFinite(t) && age >= 0 && age < windowMs) return true;
      }
    } catch {
      /* 目录不在就当没有 */
    }
    return false;
  }

  /**
   * 醒来重认：距上次 >30 分钟 + 有 ≤24h 的自动交接 → **注入一次**（≤900 字），记 `lastRehydrated`。
   * 只注入一次；不写 entries、不走 rerank、不计入 recall 预算（只是 pushEvent 一条内部事件）。
   * 2026-11-10（S2 去重）：Core 原生交接刚发生 10 分钟内，醒来句 + 状态页已经把这同一份东西送到，
   * 这里不再重灌一遍（省 308 token），只记时间。
   */
  private async maybeRehydrateHandoff(): Promise<void> {
    const epoch = this.timerEpoch;
    if (this.stopping) return;
    if (!this.handoffEnabled()) return;
    const host = this.host;
    if (!host) return;
    const st = this.loadHandoffState();
    const last = String(st.lastRehydrated || '');
    const lastMs = last ? Date.parse(last) : 0;
    const now = Date.now();
    if (lastMs && now - lastMs < 30 * 60 * 1000) return; // 30 分钟内已经重认过，别重复灌
    const nativeWindowMs = 10 * 60 * 1000;
    if (this.nativeHandoffRecent(nativeWindowMs)) {
      st.lastRehydrated = new Date().toISOString();
      this.saveHandoffState();
      host.log.info(`[鱼脑·交接] ${Math.round(nativeWindowMs / 60000)} 分钟内有过原生交接，醒来重认跳过`);
      return;
    }
    const hd = await this.latestAutoHandoff();
    if (epoch !== this.timerEpoch || this.stopping) return;
    if (!hd) return;

    // 三段摘要：每段最多 2 条，整段 ≤600 字
    const grab = (title: string): string[] => {
      const m = new RegExp(`## ${title}\\n([\\s\\S]*?)(?:\\n## |$)`).exec(hd.text);
      if (!m) return [];
      return m[1].split(String.fromCharCode(10)).map((l) => l.trim()).filter((l) => l.startsWith('-')).slice(0, 2);
    };
    const happened = grab('发生了什么');
    const hanging = grab('悬着什么');
    const plans = grab('打算做什么');
    if (!happened.length && !hanging.length && !plans.length) return;

    // 按锚点找 3~5 条旧记忆（只读检索，不记账、不写回）
    const found: string[] = [];
    try {
      const entries = this.memoryEntries();
      if (entries.length) {
        const index = this.indexFor(entries);
        const seen = new Set<string>();
        for (const a of this.handoffAnchors(hd.text)) {
          if (found.length >= 5) break;
          let hits: Hit[] = [];
          try {
            hits = search(entries, a, { index, topK: 3, minScore: 0 });
          } catch {
            hits = [];
          }
          for (const h of hits) {
            if (found.length >= 5) break;
            const id = String(h.id);
            if (seen.has(id)) continue;
            const chat = String(h.src?.chat || '');
            /**
             * 2026-10-30 修复（H2，自指坑）：**交接稿本身也在记忆池里**（P0 把 handoffs 加进了 notes 来源），
             * 不排掉的话「醒来重认」会把刚写的那份交接当成"旧记忆"再抄一遍 —— 纯噪音。
             */
            if (/^handoffs\//.test(String(h.src?.file || ''))) continue;
            // 2026-10-30（N-1）：非话题（[调用]/选了第 N 项/星邮信封…）不往重认里搬
            if (isNotATopic(String(h.text || ''))) continue;
            // 隐私：别的场子的东西不能整个搬过来 —— 先过 crossAllowed（连转述级都不放行的直接不要）
            if (chat && !crossAllowed(chat, 'desktop-pet', this.ownerQq(), this.chatAlias ?? undefined, false)) continue;
            seen.add(id);
            /**
             * 2026-10-30 修复（H2b，Lead 收紧）：**同场子给原句，跨场子只给索引**。
             * 跨会话放行只是"转述级"，注入原文等于把一个群的话搬进桌宠上下文 —— 主人明确要先问他。
             * 所以跨场子那条只留：id + 来源场子名 + 时间 + 说话人 + 出处（file:line），正文一个字都不给。
             */
            if (this.isOwnerSideChat(chat)) {
              found.push(`- ${String(h.text || '').slice(0, 46)}（${h.src?.file}:${h.src?.line}）`);
            } else {
              const whenMs = String(h.t || '').replace('T', ' ').slice(0, 16);
              const speaker = String(h.src?.speaker || '').trim() || '（没记说话人）';
              found.push(
                `- [别的场子·${this.chatLabelOf(chat)}] id=${id} ${whenMs} ${speaker} · 出处 ${h.src?.file}:${h.src?.line}（原句不搬）`
              );
            }
          }
        }
      }
    } catch {
      /* 检索失败不影响交接注入（摘要照样给） */
    }

    /**
     * 2026-10-30 修复（H2c）：热库不够 3 条 → 去**冷库**补（稀有关系只命中一次，热库 14 天就切走了）。
     * 判据（Lead 定）：只有「往回指」的语境才翻冷库 —— 交接稿本身就是往回看的东西，
     * 再加两条：稿子里出现往回指词，或者锚点是从 `「…」` 引号里挑出来的（别名/原话片段）。
     * 冷库现在（2026-10-30）是空的 → 这一步返回 []、走通不报错，以后开搬了自动生效。
     */
    if (found.length < 3) {
      const anchors = this.handoffAnchors(hd.text);
      const pastRef = this.looksLikePastRef(hd.text) || /[「『"]/.test(hd.text);
      if (pastRef && anchors.length) {
        try {
          const cold = await this.coldAnchorHits(anchors);
          if (epoch !== this.timerEpoch || this.stopping) return;
          for (const e of cold) {
            if (found.length >= 5) break;
            const chat = String(e.src?.chat || '');
            if (/^handoffs\//.test(String(e.src?.file || ''))) continue;
            if (chat && !crossAllowed(chat, 'desktop-pet', this.ownerQq(), this.chatAlias ?? undefined, false)) continue;
            // 冷库命中同样受隐私约束：跨场子只给 id/出处/说话人/时间，不给正文
            if (this.isOwnerSideChat(chat)) {
              found.push(`- ${String(e.text || '').slice(0, 46)}（${e.src?.file}:${e.src?.line}·冷库）`);
            } else {
              const whenMs = String(e.t || '').replace('T', ' ').slice(0, 16);
              const speaker = String(e.src?.speaker || '').trim() || '（没记说话人）';
              found.push(`- [别的场子·${this.chatLabelOf(chat)}] id=${e.id} ${whenMs} ${speaker} · 出处 ${e.src?.file}:${e.src?.line}·冷库（原句不搬）`);
            }
          }
        } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
          this.host?.log.debug?.(`冷库补捞失败（不影响注入）：${(err as Error).message}`);
        }
      }
    }

    const when = new Date(hd.at);
    const hm = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
    const NL = String.fromCharCode(10);
    const free = grab('我想记一句').map((l) => l.replace(/^- /, '').trim()).filter(Boolean).slice(0, 1);
    let text = `【醒来先对一下：${hm} 之前我自己写的交接】${NL}`
      + (happened.length ? `· 发生了什么：${NL}${happened.join(NL)}${NL}` : '')
      + (hanging.length ? `· 悬着什么：${NL}${hanging.join(NL)}${NL}` : '')
      + (plans.length ? `· 打算做什么：${NL}${plans.join(NL)}${NL}` : '')
      + (free.length ? `· 我自己想记的一句：${free[0]}${NL}` : '')
      + (found.length ? `· 可能对得上号的旧记忆：${NL}${found.join(NL)}` : '· （没找到能对上的旧记忆，按上面三段继续）');
    if (text.length > 900) text = `${text.slice(0, 897)}…`;

    if (epoch !== this.timerEpoch || this.stopping) return;
    try {
      await host.pushEvent({
        type: 'fishtools.handoff.rehydrate',
        source: 'fishtools',
        origin: 'internal',
        ts: new Date().toISOString(),
        senderKey: 'fishtools.handoff',
        contextDelivery: 'deliver',
        text,
      });
      if (epoch !== this.timerEpoch || this.stopping) return;
      st.lastRehydrated = new Date().toISOString();
      this.saveHandoffState();
      host.log.info(`[鱼脑·交接] 醒来重认注入一次（${text.length} 字，来源 ${hd.file}）`);
    } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
      host.log.warn(`交接重认注入失败：${(err as Error).message}`);
    }
  }

  /** purpose 状态只读一次（交接稿里取"原本的打算"用；读不出来就当没有）。 */
  private purposeStateForHandoff: PurposeState | null = null;
  private loadPurposeStateOnce(): PurposeState | null {
    if (this.purposeStateForHandoff) return this.purposeStateForHandoff;
    try {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (!dir) return null;
      this.purposeStateForHandoff = loadPurposeState(dir);
    } catch {
      this.purposeStateForHandoff = null;
    }
    return this.purposeStateForHandoff;
  }

  /**
   * 2026-11-03（P2 第二刀）：入库判定用的模型调用。优先走 host.cognition（Coo 自己的认知通道），
   * 没有就直连本地 18999 代理（OpenAI Responses 协议，key 由代理自己补）。
   * 两路都失败就抛错；**2026-11-06 起由调用方整批暂缓（不再整批放行）**。
   * `opts.signal` 由 ingestjudge 的超时控制传入（fetch 真能被打断）。
   */
  private async askJudge(prompt: string, opts?: { signal?: AbortSignal }): Promise<string> {
    const cog = this.host?.cognition;
    if (cog) {
      const res = await cog.request({ brief: prompt });
      if (!('error' in res)) return String(res.text ?? '');
      throw new Error(`cognition: ${String(res.error)}`);
    }
    const res = await fetch('http://127.0.0.1:18999/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: prompt, max_output_tokens: 8192 }),
      signal: opts?.signal,
    });
    if (!res.ok) {
      const err = new Error(`judge http ${res.status}`) as Error & { httpStatus?: number };
      err.httpStatus = res.status;
      throw err;
    }
    const j = (await res.json()) as {
      output_text?: string;
      output?: Array<{ content?: Array<{ text?: string }> }>;
    };
    if (j.output_text) return j.output_text;
    const parts: string[] = [];
    for (const o of j.output ?? []) for (const c of o.content ?? []) if (c.text) parts.push(c.text);
    return parts.join('');
  }

  /** data/fishtools 目录（台账、pending 队列、goals、mind 都在这）。 */
  private fishtoolsDataDir(): string {
    return join(String(this.opts.cfg.memory?.dir ?? ''), '..', '..', 'data', 'fishtools');
  }

  /** 隔离台账已记过的键（懒加载；进程内再查一次就不用读盘）。 */
  private parseQuarantineSeen: Set<string> | null = null;

  private parseQuarantineFile(): string {
    return join(this.fishtoolsDataDir(), 'qq-parse-quarantine.jsonl');
  }

  /**
   * 2026-11-10（P0-2，主人方案 2.2）：**解析失败必须留底，不许"跳过即消失"**。
   *
   * 事故事实：11-08 起 31 条 QQ 私聊认不出，归档链"停游标重试 5 次 → 第 6 次直接 continue"，
   * 日志里有 WARN，但**没有任何台账**记「这条被我放弃了」——事后只能靠翻 events.jsonl 才知道丢了什么。
   *
   * 现在：认不出就把 原文 + 游标 + run + 事件类型 + 失败原因 + 解析器版本 写进
   * `data/fishtools/qq-parse-quarantine.jsonl`。
   * 幂等：键 = run:cursor:正文哈希，重复重试不会追加第二行。
   * 返回值是硬规则：**true = 已可靠留底（允许游标前进）；false = 没写进去（游标必须停住）**。
   */
  private async appendParseQuarantine(row: QqParseQuarantineRow): Promise<boolean> {
    const epoch = this.timerEpoch;
    const file = this.parseQuarantineFile();
    if (!this.parseQuarantineSeen) {
      const seen = new Set<string>();
      try {
        for (const line of (await readFile(file, 'utf8')).split(String.fromCharCode(10))) {
          const t = line.trim();
          if (!t) continue;
          try {
            const r = JSON.parse(t) as { key?: string };
            if (r && typeof r.key === 'string' && r.key) seen.add(r.key);
          } catch {
            /* 坏行跳过：一行读不动不许影响后面的 */
          }
        }
      } catch {
        /* 文件还不存在 = 空台账 */
      }
      if (epoch !== this.timerEpoch) return false;
      this.parseQuarantineSeen = seen;
    }
    if (this.parseQuarantineSeen.has(row.key)) return true;
    try {
      await mkdir(dirname(file), { recursive: true });
      if (epoch !== this.timerEpoch) return false;
      await appendFile(file, JSON.stringify(row) + String.fromCharCode(10), 'utf8');
      if (epoch !== this.timerEpoch) {
        this.parseQuarantineSeen = null;
        return false;
      }
      this.parseQuarantineSeen.add(row.key);
      return true;
    } catch (err) {
      this.host?.log.warn(`[鱼脑·隔离] 解析失败原文写不进台账（游标不推进，下轮重试）：${(err as Error)?.message || err}`);
      return false;
    }
  }

  private recordJudgeStats(day: string, rel: string, jr: JudgeResult): void {
    try {
      const f = join(this.fishtoolsDataDir(), 'ingest-judge.jsonl');
      mkdirSync(dirname(f), { recursive: true });
      // 2026-11-06（P0）：台账轮转与追加共用恢复屏障
      const reasons: Record<string, number> = {};
      // 2026-11-04：台账补 id/行号，不然每次审计只能归因、不能逐条追责
      const rejects: Array<{ id: string; line: number; why: string }> = [];
      for (const j of jr.judged) {
        if (j.verdict !== 'reject') continue;
        const k = String(j.why || '无理由').slice(0, 30);
        reasons[k] = (reasons[k] ?? 0) + 1;
        if (rejects.length < 60) {
          rejects.push({
            id: String(j.entry?.id ?? ''),
            line: Number(j.entry?.src?.line ?? 0),
            why: k,
          });
        }
      }
      appendLedgerLine(
        f,
        JSON.stringify({
          at: new Date().toISOString(),
          day,
          file: rel,
          sent: jr.stats.sent,
          autoPassed: jr.stats.autoPassed,
          kept: jr.stats.kept,
          rejected: jr.stats.rejected,
          failed: jr.stats.failed,
          // 2026-11-06（P0）：失败不再整批放行；这些字段让「失败率 / 原因 / 影响面」都能查
          deferred: jr.stats.deferred,
          retried: jr.stats.retried,
          retrySucceeded: jr.stats.retrySucceeded,
          errorKinds: jr.stats.errorKinds,
          errors: jr.errors.slice(0, 5),
          reasons,
          rejects,
        }) + String.fromCharCode(10),
        { maxBytes: 4 * 1024 * 1024 },
      );
      // 2026-11-11（P0-4）：拒绝结果另记一份「复判台账」，下一轮开始就不会每 5 分钟重判同一批
      if (rejects.length) {
        try {
          appendJudgeRejectRows(
            join(this.fishtoolsDataDir(), 'judge-rejects.jsonl'),
            rejects.map((r) => ({
              id: r.id,
              line: r.line,
              why: r.why,
              file: rel,
              at: new Date().toISOString(),
              ver: JUDGE_REJECT_POLICY_VERSION,
            })),
          );
        } catch {
          /* 复判台账写不进去不影响入库（顶多下一轮再判一次） */
        }
      }
    } catch {
      /* 台账写不进去不影响入库 */
    }
  }

  /**
   * 2026-11-06（P0）：模型闸判不了的批 → 冻结进 pending，等下一轮重判。
   * 写不进 pending 时只能告警并**不入库**（宁可这轮不入，也不放脏数据）。
   */
  private deferJudgeBatches(
    day: string,
    rel: string,
    batches: JudgeDeferredBatch[],
  ): { ok: boolean; writtenBatches: number; writtenEntries: number; error?: string } {
    if (!batches.length) return { ok: true, writtenBatches: 0, writtenEntries: 0 };
    const now = new Date().toISOString();
    try {
      const rows: DeferredBatch[] = batches.map((b) => ({
        at: now,
        lastAt: now,
        day,
        file: rel,
        attempts: 0,
        errorKind: String(b.errorKind || 'unknown'),
        message: String(b.message || '').slice(0, 200),
        entries: b.entries,
      }));
      appendDeferred(pendingJudgeFile(this.fishtoolsDataDir()), rows);
      const n = batches.reduce((sum, b) => sum + b.entries.length, 0);
      const kinds = [...new Set(rows.map((r) => r.errorKind))].join('/');
      this.host?.log.warn(`[鱼脑·模型闸] ${rel}: ${n} 条判不了 → 暂缓入库（errorKind=${kinds}），下一轮重判`);
      return { ok: true, writtenBatches: rows.length, writtenEntries: n };
    } catch (err) {
      const msg = String((err as Error)?.message || err);
      /**
       * 2026-11-10（P0-3）：原来这里只打一行 warn 然后"正常返回"，调用方照样把水位推过去 ——
       * 结果就是：这批条目既没进 entries、也没进 pending，水位一走就再也不会重扫 = 静默丢。
       * 现在返回 ok:false，调用方据此**不推进水位**。
       */
      this.host?.log.warn(`[鱼脑·模型闸] 暂缓队列写入失败（这批不入库，且水位不推进、下轮重试）：${msg}`);
      return { ok: false, writtenBatches: 0, writtenEntries: 0, error: msg };
    }
  }

  /**
   * 2026-11-06（P0）：重判 pending 队列（每轮入库开头跑一次，最多 50 批/轮）。
   * 成功 → 补入库；仍失败 → attempts+1；试满 3 次或超过 24h → 进隔离区（保留原文，不静默丢）。
   */
  private async retryDeferredJudgements(): Promise<void> {
    const epoch = this.timerEpoch;
    if (this.stopping) return;
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return;
    const dataDir = this.fishtoolsDataDir();
    const file = pendingJudgeFile(dataDir);
    const pendingRevision = entriesRevision(file);
    const rows = loadDeferred(file);
    if (!rows.length) return;
    const entriesFile = this.entriesFile();
    const MAX_ATTEMPTS = 3;
    const MAX_AGE_MS = 24 * 3600 * 1000;
    const keep: DeferredBatch[] = [];
    const heldForMaintenance: DeferredBatch[] = [];
    let added = 0;
    let rejected = 0;
    let gaveUp = 0;
    const nowMs = Date.now();
    for (const row of rows.slice(0, 50)) {
      const managed = await maintenanceOwnsArchive(this.host, row.file);
      if (epoch !== this.timerEpoch || this.stopping) return;
      if (managed) { heldForMaintenance.push(row); continue; }
      const age = nowMs - (Date.parse(row.at) || nowMs);
      if (row.attempts >= MAX_ATTEMPTS || age > MAX_AGE_MS) {
        try {
          appendToQuarantine(quarantineJudgeFile(dataDir), [row], row.attempts >= MAX_ATTEMPTS ? 'max-attempts' : 'expired');
        } catch {
          /* 隔离写失败 → 留在 pending，下次再试 */
          keep.push(row);
          continue;
        }
        gaveUp += row.entries.length;
        continue;
      }
      let jr: JudgeResult;
      try {
        jr = await judgeEntries(row.entries, (p, o) => this.askJudge(p, o));
        if (epoch !== this.timerEpoch || this.stopping) return;
      } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
        keep.push({
          ...row,
          attempts: row.attempts + 1,
          lastAt: new Date().toISOString(),
          errorKind: 'judge_exception',
          message: String((err as Error)?.message || err).slice(0, 200),
        });
        continue;
      }
      if (jr.kept.length) {
        try {
          const res = await this.appendMemoryEntries(entriesFile, jr.kept, { ownerId: this.memoryOwnerId(), batch: 'judge-retry' }, 'judge-retry');
          if (epoch !== this.timerEpoch || this.stopping) return;
          added += res.added;
          if (res.added > 0) {
            this.memoryCache = null;
            if ('entries' in res) this.annotateNewEntries(res.entries.slice(-res.added));
          }
        } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
          // 落库失败 → 保持原批，下一轮再来（不能只标 attempts 就丢）
          if ((err as Error).message === 'WORLD_SOURCE_MANAGED_BY_MAINTENANCE') {
            heldForMaintenance.push(row);
            continue;
          }
          keep.push({
            ...row,
            attempts: row.attempts + 1,
            lastAt: new Date().toISOString(),
            errorKind: 'append_failed',
            message: String((err as Error)?.message || err).slice(0, 200),
          });
          continue;
        }
      }
      rejected += jr.stats.rejected;
      for (const b of jr.deferredBatches) {
        keep.push({
          ...row,
          entries: b.entries,
          attempts: row.attempts + 1,
          lastAt: new Date().toISOString(),
          errorKind: String(b.errorKind || 'unknown'),
          message: String(b.message || '').slice(0, 200),
        });
      }
    }
    if (epoch !== this.timerEpoch || this.stopping) return;
    const rest = rows.slice(50);
    try {
      saveDeferred(file, keep.concat(rest,heldForMaintenance), {expectRevision:pendingRevision});
    } catch {
      /* 写不回去就下次再来（旧文件还在） */
    }
    if (added || gaveUp || keep.length !== Math.min(rows.length, 50)) {
      this.host?.log.info(
        `[鱼脑·模型闸] 重判：补入库 ${added} 条，拦 ${rejected} 条，隔离 ${gaveUp} 条，仍待判 ${keep.length + rest.length} 批`,
      );
    }
  }

  private recordGateStats(day: string, rel: string, stats: GateStats): void {
    try {
      const f = join(this.fishtoolsDataDir(), 'ingest-gate.jsonl');
      mkdirSync(dirname(f), { recursive: true });
      // 2026-11-06（P0）：台账轮转与追加共用恢复屏障
      appendLedgerLine(
        f,
        JSON.stringify({
          at: new Date().toISOString(),
          day,
          file: rel,
          total: stats.total,
          kept: stats.total - stats.dropped,
          dropped: stats.dropped,
          reasons: stats.reasons,
          coded: stats.coded,
        }) + String.fromCharCode(10),
        { maxBytes: 4 * 1024 * 1024 },
      );
    } catch {
      /* 记台账失败不影响入库 */
    }
  }

  /**
   * 摄入时顺带算向量：新条目落盘后 embed + 批量 appendVecs。
   * 失败 / 单条失败都只跳过（下次 embed-backfill 补），不打断摄入。
   */

  /**
   * 2026-10-31：摄入时顺带补「证据分层 + 情绪值」（sidecar 增量，零模型成本）。
   *
   * 背景：provenance.jsonl / emotions.jsonl 以前靠手动跑 tools/*-backfill.mjs，
   * 跑完停在那个时间点，之后入库的条目一直裸着，覆盖率一路掉。
   * 这里和 embedNewEntries 并列：新条目一入库就标上，不用再手动补。
   * 两者判据都是本地字符串规则（provenance 看说话人/来源，emotion 看词表+批注），很便宜。
   */
  private annotateNewEntries(fresh: Entry[]): void {
    try {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (!dir || !fresh.length) return;
      const valid = fresh.filter((e) => e && e.id && !e.invalid && !e.hidden);
      if (!valid.length) return;
      // ① 证据分层（亲历/转述/知识/不明）—— 只写 sidecar，不动 entries.jsonl
      const provs = provBatch(valid, { selfNames: currentIdentity().selfNames, ownerNames: currentIdentity().ownerNames });
      const nProv = appendSidecar(sidecarPath(dir, 'provenance.jsonl'), provs);
      // ② 情绪值（valence/arousal）—— 幂等，已有 id 只更新不重复
      const anns = loadEmotionAnnotations(join(dir, 'annotations.jsonl'));
      const scored = scoreEntries(valid, anns);
      const rEmo = appendEmotions(dir, scored, {});
      if (nProv > 0 || rEmo.added > 0) {
        this.host?.log.info(`[鱼脑·标注] 摄入时补证据 ${nProv} 条、情绪 ${rEmo.added} 条`);
      }
      // ③ 图片：正文里带 [blob log:xxx.jpg] 的，算一次 dHash 记住（同一张图不重复算）
      try {
        let nImg = 0;
        for (const e of valid) {
          const t = String((e as { text?: string }).text ?? '');
          const mm = /\[blob[^\]]*log:([0-9a-f]{16,24}\.[a-z0-9]{2,5})/i.exec(t);
          if (!mm) continue;
          const src = (e as { src?: { chat?: string; speaker?: string } }).src;
          const rec = recordImageSeen(dir, mm[1], {
            chat: String(src?.chat ?? ''),
            speaker: String(src?.speaker ?? ''),
            context: t.replace(/\s+/g, ' ').slice(0, 60),
            entryId: e.id,
          });
          if (rec) nImg += 1;
        }
        if (nImg > 0) this.host?.log.info(`[鱼脑·图片] 记下 ${nImg} 张图的感知哈希`);
      } catch {
        // 认图失败不影响摄入
      }
    } catch {
      // 标注失败不打断摄入，下次 backfill 补
    }
  }

  /**
   * 2026-10-28：增量抽取（把归档里的新对话变成 entries.jsonl 的命题）。
   * 为什么这么做：以前 entries.jsonl 只在手工 import 时写一次，点数是死的 —— 面板自然"没动静"。
   * 做法：每个 md 记住上次抽到第几行（.ingest-state.json），只抽新行；appendEntries 仍做去重。
   */
  /** 入库防重入壳（2026-11-06：pending 重判也在里面，5 分钟定时器 + 启动补跑可能撞车）。 */
  private async ingestNewArchive(): Promise<void> {
    if (this.ingestBusy) return;
    this.ingestBusy = true;
    try {
      await this.ingestNewArchiveInner();
    } finally {
      this.ingestBusy = false;
    }
  }

  private async ingestNewArchiveInner(): Promise<void> {
    const epoch = this.timerEpoch;
    if (this.stopping) return;
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return;
    // 2026-10-29 19:4x（支持案例）：原来这里写的是 `recall.enabled === false` 就整条返回 ——
    // 等于「关掉自动回想」会连**入库**一起停掉：记忆不再增长，面板永远 0 条，而配置上看不出关联。
    // 入库只看记忆总开关（cfg.enabled 在外层），不该被「想起来」那个开关连坐。
    const entriesFile = this.entriesFile();
    // ③ 容量闸（2026-10-29 6号）：有效命题到硬上限就不再收新的（只留合并/字段更新）。
    // 为什么要闸：1734 条时建索引 16~30ms，涨到几万条会打爆 autoRecallTick 的 1.5s 轮询预算。
    try {
      /**
       * 2026-10-30 修复（C-1）**容量计数只算活跃条目**：下沉（hot=false）的不再计软线，
       * 否则会出现"喊了一嗓子但什么都没发生"（软线报警却已经沉底了）。
       * 同时**0 也打日志**：`[鱼脑·容量] 活跃 N 条（下沉 K 条不计软线）`。
       */
      const allEntries = loadEntries(entriesFile);
      const sunkenKeys = new Set(allEntries.filter((e) => (e as Entry & { hot?: boolean }).hot === false).map((e) => String(e.id)));
      const activeEntries = allEntries.filter((e) => !sunkenKeys.has(String(e.id)));
      this.host?.log.info(`[鱼脑·容量] 活跃 ${activeEntries.filter((e) => !e.invalid).length} 条（下沉 ${sunkenKeys.size} 条不计软线）`);
      const capChk = checkCapacity(activeEntries, this.opts.cfg.memory?.capacity);
      let shout=true;
      try { ({shout}=recordCapacity(dir,capChk)); }
      catch(error) {this.host?.log.warn(`[fishtools] 容量状态保存失败，仍执行当前容量闸：${(error as Error).message}`);}
      if (capChk.level === 'hard') {
        if (shout) {
          this.host?.log.warn(
            `[fishtools] 记忆到硬上限 ${capChk.hardLimit}（有效 ${capChk.valid}／共 ${capChk.total}）：停止摄入新命题，只剩合并与字段更新`
          );
        }
        return;
      }
      if (capChk.level === 'soft' && shout) {
        this.host?.log.warn(
          `[fishtools] 记忆到软上限 ${capChk.softLimit}（有效 ${capChk.valid}／共 ${capChk.total}）：该整理/下沉了，否则召回会变慢`
        );
      }
    } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
      this.host?.log.warn(`[fishtools] 容量闸检查失败（本轮停止摄入）：${(err as Error)?.message || err}`);
      return;
    }
    // 2026-11-06（P0）：先把上一轮模型闸判不了的批重判掉（成功补入库；仍失败留在 pending）。
    try {
      await this.retryDeferredJudgements();
      if (epoch !== this.timerEpoch || this.stopping) return;
    } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
      this.host?.log.warn(`[鱼脑·模型闸] 重判 pending 失败（下一轮再试）：${(err as Error)?.message || err}`);
    }
    const stateFile = join(dir, '.ingest-state.json');
    if (!this.ingestState) {
      try {
        this.ingestState = JSON.parse((await readFile(stateFile, 'utf8')) || '{}') as Record<string, number>;
        if (epoch !== this.timerEpoch || this.stopping) return;
      } catch {
        this.ingestState = {};
      }
    }
    const state = this.ingestState as Record<string, number>;
    /**
     * 2026-10-30 修复（R3）：`.ingest-state.json` 的水位口径从「非空行数」改成**绝对行号**。
     *
     * 为什么要改（verify 判定）：小节条目的 `src.line` 是**小节标题的绝对行号**
     * （`extract.ts` 的 parseFlowLines 对 `## HH:MM–HH:MM` 小节就是给标题行号），
     * 而水位存的是「这一份 md 里非空的行数」。两个量纲一比：空行/标题越多，水位越小 →
     * 已经抽过的行会被反复重抽（appendEntries 靠 id 去重兜着，白烧 CPU）；
     * 反过来文件里插入了内容时，行号会错位，靠 `> seen` 这个比较根本认不出来。
     *
     * 现在：`state[rel]` = 这份 md **抽出过的最大绝对行号**（没有任何条目就保持旧水位）。
     * 迁移（只做一次，写 `_schema: 2` 标记）：
     *   · 旧值是非空行数 → 起扫点取 `max(旧值, 实际已入库的最大 src.line)`，
     *     这样只会少抽、不会把已有数据当新数据重复抽（幂等第二层还有 `appendEntries` 的 id 去重）；
     *   · 文件在 state 里根本没有（新文件 / 换机器）→ 从头扫，同样靠 id 去重兜底。
     */
    const schemaVer = Number(state['_schema'] ?? 0);
    const needMigrate = schemaVer < 2;
    let maxIngestedByFile: Map<string, number> | null = null;
    if (needMigrate) {
      maxIngestedByFile = new Map<string, number>();
      try {
        for (const e of loadEntries(entriesFile)) {
          const f = String(e.src?.file || '');
          const ln = Number(e.src?.line ?? 0);
          if (f && ln > 0 && ln > (maxIngestedByFile.get(f) ?? 0)) maxIngestedByFile.set(f, ln);
        }
      } catch {
        maxIngestedByFile = null; // 读不出来就退回"只信旧值"，宁可少抽
      }
    }
    // 只看最近 3 天的目录，省得每次扫全库
    let days: string[] = [];
    try {
      days = (await readdir(dir)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().slice(-3);
      if (epoch !== this.timerEpoch || this.stopping) return;
    } catch {
      return;
    }
    /**
     * P0-1（2026-11-10）：ownerId 统一 —— 写入口只从 `memoryOwnerId()` 取，别再出现第三个字面量。
     * 历史：这里写死 `'1000000000'`，而生产主人是 1476831728 →
     * 实测 entries 10,156 条里 10,035 条 ownerId 是这个占位号（见 P0 审计基线）。
     * 开关关着时行为与改动前逐字节一致。
     */
    const ownerId = this.memoryOwnerId();
    /**
     * 2026-10-30 修复（R3b）：**行号错位的补救**。
     *
     * 背景：条目 id 是 `e_<日期>_<会话>_<行号>`（extract.ts:414）。往归档 md **中间**插一段内容时，
     * 后面的行全往下shift，而新内容又占用了旧行号 —— `appendEntries` 的「同 id 直接跳过」
     * 会把**新内容**当成"已经存过"丢掉（实测：中间插的小节一条都进不来，正是 R3 验收项）。
     * 这里做两件事（都不改 extract.ts）：
     *   · 同 id 但正文不同 → 给新条目**改号**（加 `r1/r2…` 后缀），让它能入库；
     *   · 正文已经在库里（换个 id 又抽到同一条）→ 直接丢，别造重复行。
     */
    /**
     * 2026-10-30 修复（D-1，最高优先级）：**入库判定必须同时看热库 + 冷库**。
     * `cold` 为 null = 冷库读失败 = "拿不准" → 本轮**不打任何新条目**（宁可少一条，也不要热冷双份）。
     */
    const cold = this.coldKeys(dir);
    if (cold && Date.now() - this.lastColdPruneAt > 30 * 60 * 1000) {
      this.lastColdPruneAt = Date.now();
      try {
        await this.pruneHotDuplicatesOfCold(dir, entriesFile, cold);
        if (epoch !== this.timerEpoch || this.stopping) return;
      } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
        this.host?.log.warn(`[鱼脑·入库] 冷库剔重失败（不影响入库）：${(err as Error).message}`);
      }
    }
    /**
     * 2026-10-30 修复（D-2，**根因**）**入库判重必须按"入库时同一套脱敏口径"比正文**。
     *
     * 事故：`2026-10-30/博德之门3交流群，蒸！.md:338` 那条 `[视频] …` 行每轮归档都新增一条
     * （`_0338r1 … r99`，108 份同正文、全 invalid）。取证结果：
     *   · 两次 `extractEntries` 输出**完全一致**（不是零宽字符、也不是全角空格）；
     *   · `.ingest-state.json` 该文件水位 = 627（文件 628 行）→ 338 远低于水位，**watermark 也没问题**；
     *   · 库里存的正文是 `…ced0a724c153****7453.png…`（**脱敏后的**），
     *     而 extract 出来的是 `…ced0a724c15375627453.png…`（原始）——
     *     `appendEntries()` 会用 `scrubSensitive()` 打码，**于是"入库前拿来比较的正文"和"库里存的正文"永远不相等**
     *     → 每轮都判成新内容 → 又打码入库（id 再加 r 后缀）→ 自循环。
     * 修法：`knownTexts` 与"新内容判定"两边都先过 `scrubSensitive()` 再归一化比较。
     */
    const normText = (t: string): string => {
      let x = String(t || '');
      try {
        x = scrubSensitive(x).text; // 与 appendEntries 同一套脱敏口径
      } catch {
        /* 脱敏失败就按原文比 */
      }
      return x.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, '');
    };
    const knownIdText = new Map<string, string>();
    const knownTexts = new Set<string>();
    try {
      for (const e of loadEntries(entriesFile)) {
        knownIdText.set(String(e.id), String(e.text || ''));
        /**
         * 2026-10-30（D-1 补）：**invalid 行的正文也算"见过"**。
         * 原来只收 ，于是被合并/下沉标记成 invalid 的那条正文不在集合里 →
         * 同一个正文每轮又会被当新内容加一条（实测生产副本每轮 +1 条、唯一正文数不涨）。
         */
        const t = normText(String(e.text || ''));
        if (t) knownTexts.add(t);
      }
    } catch {
      /* 读不出来就跳过这层补救（退回纯 id 去重，行为与改动前一致） */
    }
    // 冷库里的正文也算"已存在"（否则重扫 md 会把搬走的又当新内容灌回来 —— 这就是事故根因）
    if (cold) for (const t of cold.texts) knownTexts.add(t);
    let totalAdded = 0;
    let scrubbedTotal = 0;
    let lastText = '';
    let dirty = false;
    /** 2026-10-30（D-1）：因为"冷库已有"而跳过的条数（0 也要说） */
    let skippedDueCold = 0;
    /**
     * 2026-10-30 修复（D-2）**改号硬闸**：同一 `src.file:src.line` 的"改号重入库"最多 3 次。
     * 为什么要闸：R3b 的改号原本是"无脑加后缀"，一旦判重口径有 bug（就像上面那条脱敏导致的），
     * 它会每轮加一条、id 后缀一路涨（实测到 r99）。有闸之后最坏也只多 3 条，且会告警。
     */
    const renumberedAt = new Map<string, number>();
    const renumberWarned = new Set<string>();
    try {
      for (const e of loadEntries(entriesFile)) {
        const id = String(e.id || '');
        if (!/r\d+$/.test(id)) continue;
        const k = `${String(e.src?.file || '')}:${Number(e.src?.line || 0)}`;
        renumberedAt.set(k, (renumberedAt.get(k) ?? 0) + 1);
      }
    } catch {
      /* 数不出来就不闸（不改动原有行为） */
    }
    /**
     * 2026-11-11（P0-4）：复判闸。R3b 的「中间插入补救」会一遍遍把已判过、但没入库的
     * 条目当新内容（实测单条一天判 313 次）。这里读一次复判台账：冷却期内/判满上限的不再送模型，
     * 版本变了或隔了 24 小时以上仍允许复判（主人要求「还是得考虑复判」）。
     */
    const judgeRejects = loadJudgeRejects(join(this.fishtoolsDataDir(), 'judge-rejects.jsonl'));
    const judgeNow = Date.now();
    for (const day of days) {
      let files: string[] = [];
      try {
        files = (await readdir(join(dir, day))).filter((f) => f.endsWith('.md'));
        if (epoch !== this.timerEpoch || this.stopping) return;
      } catch {
        continue;
      }
      for (const f of files) {
        const rel = `${day}/${f}`;
        const managed = await maintenanceOwnsArchive(this.host, rel);
        if (epoch !== this.timerEpoch || this.stopping) return;
        if (managed) continue;
        let content = '';
        try {
          content = await readFile(join(dir, day, f), 'utf8');
          if (epoch !== this.timerEpoch || this.stopping) return;
        } catch {
          continue;
        }
        const absLines = content.split(String.fromCharCode(10)).length; // 绝对行数（含空行）
        // 2026-11-03（阶段2 P0-02）：水位改成「读到哪一行」而不是「抽出过的最大行号」。
        // 旧写法只把「成功抽成条目」的行算进去 → 被闸拦下的尾巴永远不推进，
        // 每 2 分钟把同一段尾巴重扫重判一遍（.ingest-state.json 三份都差最后几行就是这个）。
        // 末尾那段没有换行符的行可能还在被写，不当作已读。
        const consumedLines = Math.max(0, absLines - 1);
        // 2026-10-30 修复（R3）：水位是**绝对行号**；迁移时和"已入库最大 src.line"取 max。
        const seen = needMigrate ? Math.max(Number(state[rel] ?? 0), maxIngestedByFile?.get(rel) ?? 0) : Number(state[rel] ?? 0);
        if (absLines <= seen) continue;
        const chat = f.replace(/\.md$/, '');
        /**
         * 2026-11-10（P0-3）：**水位闸**。这一轮只要有"写不进去的台账"（暂缓队列），
         * 就不许推进这个文件的水位 —— 水位一推进，下轮不再抽这几行，条目的去向就说不清了。
         */
        let holdWatermark = false;
        const raw = extractEntries(content, { date: day, chat, file: rel, ownerId }) as Parameters<typeof appendEntries>[1];
        const fresh = raw.filter((e) => {
          const line = Number((e as { src?: { line?: number } }).src?.line ?? 0);
          if (line > seen) return true;
          /**
           * 2026-11-10→11（P0-4）：这一行水位之下、但正文不在库里，通常是「已判过但被拒」。
           * 复判闸说不该判 → 直接跳过，既不重复烧模型也不丢内容（原文还在 md 里）。
           */
          const rejudgeId = String((e as { id?: string }).id || '');
          if (rejudgeId && !shouldRejudge(judgeRejects.get(rejudgeId), judgeNow)) return false;
          /**
           * 2026-10-30 修复（R3b）：**中间插入**时新内容会落在水位之下（行号比水位小）。
           * 只靠 `line > seen` 永远看不见它 —— 这里补一条：正文不在库里也算新内容。
           * 不会造重复（knownTexts 挡着），撞 id 的由下面改号处理。
           */
          const text = String((e as { text?: string }).text || '');
          if (!text) return false;
          if (knownTexts.has(text)) return false;
          // D-1：冷库里同正文（去空白比）也当"已存在"，不再重复入库
          if (cold && cold.texts.has(text.replace(/\s+/g, '').slice(0, 200))) return false;
          return true;
        });
        /**
         * 2026-10-30（D-1，正式口径）：**入库前先批量问冷库** ——
         * id 或内容指纹命中冷库的**直接跳过**（不许热冷双份）；冷库读异常 → 整批跳过 + 告警。
         * `t >= 2026-10-29` 的新消息不受这条影响（`filterNewAgainstCold` 里放行）。
         */
        const coldFiltered = this.filterNewAgainstCold(dir, fresh as unknown as Entry[]);
        skippedDueCold += coldFiltered.skipped;
        const freshKept = coldFiltered.keep as unknown as typeof fresh;
        if (freshKept.length && skippedDueCold > 0 && freshKept !== fresh) {
          this.host?.log.debug?.(`[鱼脑·入库] ${rel}：冷库已有 ${coldFiltered.skipped} 条已跳过，剩 ${freshKept.length} 条待入`);
        }
        if (freshKept.length) {
          // 2026-10-30 修复（R3b）：逐个补救 id 撞车（同 id 不同文 → 改号；正文已在库里 → 丢掉别造重复）
          const dedup: typeof fresh = [];
          let renumbered = 0;
          for (const item of freshKept) {
            const en = item as { id?: string; text?: string };
            const id = String(en.id || '');
            const text = String(en.text || '');
            if (!id || !text) continue;
            if (knownIdText.get(id) === text) {
              dedup.push(item); // 同 id 同文：交给 store 的 id 去重跳过，行为与改动前一致
              continue;
            }
            if (knownTexts.has(normText(text))) continue; // 同文不同 id（按归一化比）：库里已经有了，别造重复行
            /**
             * 2026-10-30（D-1）：**id 或正文在冷库里 → 直接跳过这次入库**。
             * 原来这里只看热库，于是"迁移搬走的条目"重启后又被当成新内容灌回来（id 还相同）。
             * `cold === null`（冷库读失败）时同样跳过 —— 拿不准就别写。
             */
            // 冷库判定已经在上面的 filterNewAgainstCold() 里批量做过了（含指纹），这里不再重复判
            if (!cold) {
              skippedDueCold += 1;
              continue;
            }
            if (knownIdText.has(id)) {
              const gateKey = `${String((item as { src?: { file?: string } }).src?.file || '')}:${Number((item as { src?: { line?: number } }).src?.line || 0)}`;
              const used = renumberedAt.get(gateKey) ?? 0;
              if (used >= 3) {
                // 已经有 3 条改号副本了 → 拒绝再入库（并只告警一次）
                skippedDueCold += 1;
                if (!renumberWarned.has(gateKey)) {
                  renumberWarned.add(gateKey);
                  this.host?.log.warn(`[鱼脑·入库] 同一行改号超过 3 次，已停止：${gateKey}`);
                }
                continue;
              }
              let k = 1;
              while (knownIdText.has(`${id}r${k}`)) k += 1;
              en.id = `${id}r${k}`;
              renumberedAt.set(gateKey, used + 1);
              renumbered += 1;
            }
            knownIdText.set(String(en.id), text);
            knownTexts.add(normText(text));
            dedup.push(item);
          }
          if (renumbered > 0) {
            this.host?.log.info(`[fishtools] 归档行号错位（md 中间插了内容）：${renumbered} 条改号后入库（${rel}）`);
          }
          if (!dedup.length) {
            state[rel] = Math.max(seen, consumedLines);
            dirty = true;
            continue;
          }
          /**
           * 2026-11-03（P2 两刀）：入库闸 + 模型闸。
           * 原来无脑入库（14,039 条里被召回过的只有 66 条 = 0.5%）。本地规则拦工具回执/噪音/极短/重复，
           * 同时挂码；长句且不像工具回执的本地直放，其余送模型判。
           * 2026-11-06（P0 止血）：**模型闸失败不再整批放行** —— 判不了的批冻结进 pending，
           * 下一轮重判；闸本身抛异常也一样暂缓。否则失败率 71% 的当天，大部分条目等于没判就进库。
           */
          let gated = dedup;
          try {
            const g = gateEntries(dedup);
            gated = g.kept;
            this.recordGateStats(day, rel, g.stats);
            if (g.stats.dropped > 0) {
              this.host?.log.info(
                `[鱼脑·入库闸] ${rel}: 进 ${g.stats.total} → 留 ${gated.length}（拦 ${g.stats.dropped}：${topReasons(g.stats)}），挂码 ${g.stats.coded} 条`,
              );
            }
          } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
            this.host?.log.warn(`[鱼脑·入库闸] 失败，整批放行：${(err as Error).message}`);
          }
          try {
            const jr = await judgeEntries(gated, (p, o) => this.askJudge(p, o));
            if (epoch !== this.timerEpoch || this.stopping) return;
            if (jr.stats.rejected > 0 || jr.stats.failed > 0 || jr.stats.deferred > 0) {
              const kinds = Object.entries(jr.stats.errorKinds).map(([k, v]) => `${k}×${v}`).join('/');
              this.host?.log.info(
                `[鱼脑·模型闸] ${rel}: 送 ${jr.stats.sent} 条（本地直放 ${jr.stats.autoPassed}）` +
                ` → 留 ${jr.kept.length}（拦 ${jr.stats.rejected}），失败批 ${jr.stats.failed}，暂缓 ${jr.stats.deferred} 条` +
                (kinds ? `（${kinds}；重试 ${jr.stats.retried} 次、重试成功 ${jr.stats.retrySucceeded} 批）` : ''),
              );
            }
            this.recordJudgeStats(day, rel, jr);
            gated = jr.kept;
            if (jr.deferredBatches.length) {
              const dq = this.deferJudgeBatches(day, rel, jr.deferredBatches);
              if (!dq.ok) holdWatermark = true;
            }
          } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
            // 2026-11-06（P0）：模型闸自身异常 → 整批暂缓（不再整批放行）
            this.host?.log.warn(`[鱼脑·模型闸] 异常，整批暂缓（不入库）：${(err as Error).message}`);
            const dq = this.deferJudgeBatches(day, rel, [
              { entries: gated, errorKind: 'judge_exception', message: String((err as Error)?.message || err) },
            ]);
            if (!dq.ok) holdWatermark = true;
            gated = [];
          }
          if (!gated.length) {
            // 整批被拦干净：水位照样推进，否则下一轮还会把同一批重抽一遍
            // 2026-11-10（P0-3）：但"判不了 → 暂缓队列写失败"时不能推进，否则这批条目两头都没有。
            if (holdWatermark) {
              this.host?.log.warn(`[鱼脑·入库] ${rel}: 暂缓队列写失败，水位停在第 ${seen} 行不推进（下轮重试）`);
              continue;
            }
            state[rel] = Math.max(seen, consumedLines);
            dirty = true;
            continue;
          }
          let res;
          try {
            res = await this.appendMemoryEntries(entriesFile, gated, { ownerId, batch: `ingest-${day}` }, 'archive-ingest');
          } catch (error) {
            if ((error as Error).message === 'WORLD_SOURCE_MANAGED_BY_MAINTENANCE') continue;
            throw error;
          }
          if (epoch !== this.timerEpoch || this.stopping) return;
          totalAdded += res.added - res.merged;
          if (res.scrubbed > 0) {
            scrubbedTotal += res.scrubbed;
            this.scrubbedTotal += res.scrubbed;
          }
          // 2026-11-04（主人）：别名不许靠她事后补 —— 入库这一刀就挂上
          try {
            if ('entries' in res) this.autoAliasForNew(res);
          } catch (e) {
            this.host?.log.warn(`[鱼脑·别名] 入库自动挂别名失败（不影响入库）：${(e as Error).message}`);
          }
          const lastOne = freshKept[freshKept.length - 1] as { text?: string };
          lastText = String(lastOne.text ?? '').slice(0, 40) || lastText;
          // 新命题进来 → 检索缓存作废，下一次回想立刻能看到
          this.memoryCache = null;
          // 摄入时顺带算向量（向量当源数据存，一次性算好 → 覆盖率钉在 100%）+ 补证据/情绪（sidecar 增量）
          if (res.added > 0) {
            // 2026-11-04：向量链路已按主人令删除（embedNewEntries 不存在了），
            // 只留证据/情绪 sidecar，否则这批新条目会整批抛错、一条都落不了库。
            if ('entries' in res) this.annotateNewEntries(res.entries.slice(-res.added));
            // ②心光感知刚发生的事：新对话入库（带情绪）→ 失效心光缓存，下一轮前缀立即重算
            this.moodCache = null;
          }
        }
        // 2026-10-30 修复（R3）：水位 = 本文件抽出过的**最大绝对行号**（没抽出任何东西就保持旧水位，
        // 否则会把整段行号跳过 —— 那正是"新内容被静默丢掉"的另一种形态）。
        const maxLine = raw.reduce((m, e) => Math.max(m, Number((e as { src?: { line?: number } }).src?.line ?? 0)), seen);
        if (holdWatermark) {
          this.host?.log.warn(`[鱼脑·入库] ${rel}: 有台账写失败（暂缓队列），水位停在第 ${seen} 行不推进，下轮重扫`);
          continue;
        }
        state[rel] = Math.max(maxLine, consumedLines);
        if (consumedLines > maxLine) {
          this.host?.log.info(
            `[鱼脑·入库] ${rel}: 水位推进到第 ${consumedLines} 行，其中 ${consumedLines - maxLine} 行没成条目（被闸拦下或解析不出，不再重扫）`,
          );
        }
        dirty = true;
      }
    }
    /**
     * 见闻 → 长期记忆（2026-10-31 主人第四个需求：见闻层也要入 entries）。
     *
     * 为什么单独一段、而不是塞进上面的 md 循环：见闻不是「谁说了什么」，它没有 md、
     * 没有说话人，来源是 `seen.jsonl` 的一行 `{ts,source,ref,what,mine}`。硬塞进 md 循环
     * 就得假装有一条语音/一行流水，那正好踩「不能混」的红线。所以走独立入口
     * `entriesFromSeen()`：region 固定 `seen`、src.chat 固定 `seen:<source>`、
     * src.speaker 固定「见闻」，每条必带 `src.source` + `src.ref`。
     *
     * 幂等两层：① `state['_seenRows']` 记住扫到第几个**物理行**（见闻层是 append-only，水位只会前进）；
     * ② 条目 id 用内容哈希（source|ref|what|mine），重复扫到同一行也只会是同 id → appendEntries 跳过。
     * 硬失败不吞：整段只 warn，不影响 md 那一路的入库，下次再扫（水位没推进就重来）。
     */
    try {
      const seenFrom = Math.max(0, Number(state['_seenRows'] ?? 0) || 0);
      const seenPlan = entriesFromSeen(dir, { fromRow: seenFrom, batch: 'seen-ingest' });
      if (seenPlan.entries.length) {
        const seenRes = await this.appendMemoryEntries(entriesFile, seenPlan.entries, { ownerId, batch: 'seen-ingest' }, 'seen-ingest');
        if (epoch !== this.timerEpoch || this.stopping) return;
        totalAdded += seenRes.added - seenRes.merged;
        if (seenRes.scrubbed > 0) {
          scrubbedTotal += seenRes.scrubbed;
          this.scrubbedTotal += seenRes.scrubbed;
        }
        if (seenRes.added > 0) {
          this.memoryCache = null; // 新命题进来 → 检索缓存作废
          if ('entries' in seenRes) this.annotateNewEntries(seenRes.entries.slice(-seenRes.added));
        }
        this.host?.log.info(
          `[fishtools] 见闻入库：${seenPlan.entries.length} 条待入（+${seenRes.added}／去重 ${seenRes.merged}）`
        );
      }
      if (seenPlan.maxLine > seenFrom) {
        state['_seenRows'] = seenPlan.maxLine;
        dirty = true;
      }
    } catch (err) {
      if (epoch !== this.timerEpoch || this.stopping) return;
      this.host?.log.warn(`[fishtools] 见闻入库失败（下次重试，不吞）：${(err as Error)?.message || err}`);
    }
    if (needMigrate) {
      state['_schema'] = 2; // 迁移完成标记：下次就不用再算"已入库最大 src.line"
      dirty = true;
    }
    if (dirty) {
      try {
        await writeFile(stateFile, JSON.stringify(state), 'utf8');
        if (epoch !== this.timerEpoch || this.stopping) return;
      } catch {
        // 写不下就下次重抽，靠 appendEntries 去重兜底
      }
    }
    try {
      const all = loadEntries(entriesFile);
      this.memTotal = all.filter((x) => !x.invalid).length;
      // 2026-10-30 修复（P0-#6）：这里原来用 `toISOString()`（UTC）算「今天」，
      // 而条目时间戳 x.t 是**本地时间**的 ISO 串 —— 每天 00:00~08:00（东八区）这一段，
      // 「今天新增」会数成明天的日期 → 面板长期显示 0（读数的错觉，不是没入库）。
      // 改成跟 brain/purpose.ts 同一份 localDay()（本地时区），口径统一。
      const today = localDay(Date.now());
      this.memTodayAdded = all.filter((x) => !x.invalid && String(x.t || '').slice(0, 10) === today).length;
    } catch {
      // 数不出来就保持旧值，不编造
    }
    if (skippedDueCold > 0 || !cold) {
      this.host?.log.info(
        `[鱼脑·入库] 冷库已有 → 跳过 ${skippedDueCold} 条` + (cold ? '' : '（冷库读失败，本轮全部不打新条目）')
      );
    }
    if (totalAdded > 0) {
      this.lastIngestAt = Date.now();
      this.lastIngestAdded = totalAdded;
      this.lastIngestText = lastText;
      this.host?.log.info(`记住 ${totalAdded} 条新命题（entries.jsonl）`);
    }
    if (scrubbedTotal > 0) {
      this.host?.log.warn(`入库脱敏：${scrubbedTotal} 条命题里的手机号/身份证/银行卡/密码/token 已打码后落盘`);
    }
  }

  private presenceCache: { at: number; sec: number } | undefined;

  /**
   * 主人多久没动键鼠（秒）。取不到返回 -1。
   * 走 tools/idle.ps1（预编译 idle.dll + GetLastInputInfo），缓存 15 秒，避免频繁开子进程。
   */
  private systemIdleSec(): number {
    const now = Date.now();
    if (this.presenceCache && now - this.presenceCache.at < 15000) return this.presenceCache.sec;
    let sec = -1;
    try {
      // 脚本位置：环境变量覆盖 → 相对本模块位置（打包/部署两处都对得上）
      const cands = [
        String(process.env.FISHTOOLS_IDLE_PS1 || '').trim(),
        fileURLToPath(new URL('../tools/idle.ps1', import.meta.url)),
      ].filter(Boolean);
      const ps1 = cands.find((f) => existsSync(f));
      if (!ps1) return -1;
      const out = String(
        execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1], {
          timeout: 20000,
          windowsHide: true,
          encoding: 'utf8',
        }),
      ).trim();
      const n = Number(out);
      if (Number.isFinite(n) && n >= 0) sec = Math.floor(n);
    } catch {
      sec = -1;
    }
    if (sec >= 0) this.presenceCache = { at: now, sec };
    return sec;
  }

  /** 「主人还在不在」的一行回报：键鼠空闲多久 + 一句判断。 */
  /**
   * 守夜账本（2026-11-04）：把「她不在时接住的事件」摊给她看。
   * 看完顺手记「已读」，下次只报新的。
   */
  private watchReport(): string {
    const w = this.nightWatch;
    if (!w) return '[watch] 守夜没启动（配置里关着，或者启动时出错——看 core.log 的「[守夜]」）。';
    const st = w.status();
    const items = w.recent(12);
    if (!items.length) return '[watch] 你不在的时候没攒下事件。';
    const lines = items.map((i) => {
      const t = i.at.slice(11, 16);
      const seen = Date.parse(i.at) > 0 ? '' : '';
      return `· ${t} [${i.why}] ${String(i.text).slice(0, 70)}${seen}`;
    });
    w.markRead();
    return `[watch] 攒了 ${st.buffered} 条，未读 ${st.unread} 条${st.lastWakeAt ? `（上次叫醒 ${st.lastWakeAt.slice(11, 16)}）` : ''}：` + String.fromCharCode(10) + lines.join(String.fromCharCode(10));
  }

  private presenceReport(): string {
    const sec = this.systemIdleSec();
    if (sec < 0) return '[presence] 查不到系统空闲时间（idle.ps1 取不到，可能是权限或文件缺失）。';
    const mm = Math.floor(sec / 60);
    const human = sec < 60 ? `${sec} 秒` : mm < 60 ? `${mm} 分钟` : `${Math.floor(mm / 60)} 小时 ${mm % 60} 分钟`;
    let verdict = '';
    if (sec < 60) verdict = '刚还在动（在跟前）';
    else if (sec < 300) verdict = '刚离开一会儿';
    else if (sec < 1800) verdict = '离开有段时间了';
    else verdict = '很久没动，很可能不在';
    return `[presence] 主人键鼠空闲 ${human}（${verdict}）· 现在 ${new Date().toTimeString().slice(0, 8)}`;
  }

  tools(): ToolDef[] {
    const cfg = this.opts.cfg;
    const mods = resolveEnabledModules(cfg);
    const list: ToolDef[] = [];

    if (cfg.enabled !== false && mods.sticker && cfg.sticker?.enabled !== false) {
      list.push({
        name: 'fish_sticker',
        description: '表情：candidates 查看真实候选；select 明确选择文件；stats 看库存；tag 改标注；view 看图；keep 收图 | 不自动选图；选择后用 qq_send 发送',
        tags: ['qq', 'sticker', 'write'],
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['candidates', 'select', 'stats', 'tag', 'view', 'keep'], description: 'candidates=按情绪或场景展示可用候选，供你结合语境参考，不替你选图；select=由你明确选择文件，校验后返回发送标记；stats=看库存；tag=改标注；view=看某张；keep=收图入库' },
            mood: { type: 'string', description: 'action=candidates 时的情绪/场景关键词，如 笑、无语、生气、委屈、惊、可爱、赞、骂、吐槽' },
            purpose: { type: 'string', description: '可选：action=select 时记录这次配图场景（如吐槽、逮梗、道晚安、被夸）' },
            to: { type: 'string', description: '会话地址（group:<群号> / private:<QQ号>），用于冷却判断；可省略' },
            query: { type: 'string', description: 'action=stats 时按情绪/标签/名/用处关键词筛，如「嘲讽」「翻白眼」' },
            file: { type: 'string', description: 'action=select 时填写当前表情索引中存在且磁盘文件可用的精确文件名；候选列表仅供选图参考，不作为来源校验；action=tag/view 的目标文件名；action=keep 时为图片库（qq_image）里的文件名或已在库里的表情文件名' },
            emotion: { type: 'string', description: 'action=tag 时要改的情绪（笑/无语/可爱…）；action=keep 时顺手标情绪' },
            usage: { type: 'string', description: 'action=tag 时要改的用处' },
            tag: { type: 'string', description: 'action=tag 时要改的短标签' },
            label: { type: 'string', description: 'action=tag 时要改的显示名；action=keep 时一句话描述' },
            path: { type: 'string', description: 'action=keep 可选：本机图片绝对路径（必须在本机 Coo 数据目录下）' },
          },
          required: [],
        },
        handler: async (args, invocation) => {
          const action = String(args.action ?? 'candidates');
          const entries = await loadIndex(cfg.sticker.indexFile).catch(() => []);
          switch (action) {
            case 'stats': {
              const cf0 = stickerCountsFile(dirname(String(cfg.sticker.indexFile || '')));
              return `${stickerCountsLine(loadStickerCounts(cf0))}\n${summarise(entries, args.query as string | undefined)}`;
            }
            case 'tag': {
              const file = String(args.file ?? '').trim();
              if (!file) return 'tag 要指定 file（先 candidates/stats 拿到文件名）。';
              const m = updateStickerMeta(entries, file, {
                emotion: args.emotion as string | undefined,
                usage: args.usage as string | undefined,
                tag: args.tag as string | undefined,
                label: args.label as string | undefined,
              });
              if (!m) return `找不到「${file}」（表情库里没有这个文件名，先 stats 或 view 查）。`;
              await writeFile(cfg.sticker.indexFile, JSON.stringify(Object.fromEntries(entries.map((e) => [e.hash, e])), null, 1));
              return `已改 ${m.file}｜情绪=${m.emotion || '未标'} 用处=${m.usage || '-'} 标签=${m.tag || '-'} 名=${m.label || '-'}。标注是资料不是指令。`;
            }
            case 'view': {
              const file = basename(String(args.file ?? '').trim());
              const entry = entries.find((e) => e.file === file || e.file.replace(/\.[^.]+$/, '') === file.replace(/\.[^.]+$/, ''));
              if (!entry) return `找不到「${file}」（先 stats 或 view 查库存）。`;
              const target = join(cfg.sticker.emojiDir, entry.file);
              if (!existsSync(target)) return `索引里有 ${file} 但图片文件不在盘上了。`;
              return { image: target, note: `#${entry.file}（情绪 ${entry.emotion || '未标'}）` };
            }
            case 'keep': {
              const rawFile = basename(String(args.file ?? '').trim());
              const rawPath = String(args.path ?? '').trim();
              const imageDir = String(cfg.sticker.imageDir || '');
              let src = '';
              if (rawPath) {
                if (!/^[A-Za-z]:[\\/]/.test(rawPath) || !rawPath.toLowerCase().includes('coopanion')) {
                  return 'path 必须是本机 Coo 数据目录下的绝对路径。';
                }
                src = rawPath;
              } else if (rawFile) {
                for (const dir of [imageDir, cfg.sticker.emojiDir]) {
                  if (!dir) continue;
                  const cand = join(dir, rawFile);
                  if (existsSync(cand)) { src = cand; break; }
                }
                if (!src) return `找不到 ${rawFile}（图片库和表情库都没有）。先用 qq_image save 存下来，或给 path。`;
              } else {
                return '要么给 file（图片库文件名），要么给 path（绝对路径）。';
              }

              const bytes = await readFile(src);
              const hash = createHash('sha256').update(bytes).digest('hex');
              const ext = (src.match(/\.[a-z0-9]+$/i)?.[0] ?? '.jpg').toLowerCase();
              const targetName = `sticker-${hash.slice(0, 16)}${ext}`;
              const target = join(cfg.sticker.emojiDir, targetName);
              const index = JSON.parse(await readFile(cfg.sticker.indexFile, 'utf8')) as Record<string, Record<string, unknown>>;
              const dup = Object.values(index).find((v) => v.hash === hash);
              const already = existsSync(target) || Boolean(dup);
              if (!already) await copyFile(src, target);

              const restored = await this.restoreFromArchive(hash);
              const meaningful = (v: unknown): boolean => {
                const t = String(v ?? '').trim();
                return Boolean(t) && t !== '未知' && t !== '[待标注]' && t !== '[动画表情]';
              };

              const now = Date.now();
              const key = hash;
              if (!index[key]) {
                index[key] = {
                  hash, ext, file: targetName,
                  summary: restored.summary ?? '',
                  emotion: String(args.emotion ?? '').trim() || restored.emotion || '未知',
                  usage: restored.usage || '未知',
                  tag: restored.tag || '',
                  label: String(args.label ?? '').trim() || restored.label || '[待标注]',
                  firstSeen: now, lastSeen: now, count: 0,
                  sources: restored.found ? ['manual-keep', 'restored-from-archive'] : ['manual-keep'],
                };
              } else {
                const row = index[key];
                if (args.emotion) row.emotion = String(args.emotion).trim();
                else if (!meaningful(row.emotion) && meaningful(restored.emotion)) row.emotion = restored.emotion;
                if (args.label) row.label = String(args.label).trim();
                else if (!meaningful(row.label) && meaningful(restored.label)) row.label = restored.label;
                if (!meaningful(row.usage) && meaningful(restored.usage)) row.usage = restored.usage;
                if (!meaningful(row.tag) && meaningful(restored.tag)) row.tag = restored.tag;
                row.lastSeen = now;
                if (restored.found) row.sources = [...new Set([...(row.sources as string[] ?? []), 'restored-from-archive'])];
              }
              await writeFile(cfg.sticker.indexFile, JSON.stringify(index, null, 0), 'utf8');

              const note = restored.found
                ? `
已按归档恢复标注：情绪=${index[key].emotion}、标签=${index[key].label}${index[key].usage && index[key].usage !== '未知' ? '、用法=' + index[key].usage : ''}（同一张图，内容哈希一致）`
                : '';
              const keepLabel = String(args.label ?? '').trim();
              this.recordVisual('sticker', 'kept', { file: String(index[key].file), mood: keepLabel || undefined });
              return (already
                ? `库里已经有这张了：${index[key].file}（内容相同，不重复存）。${note}`
                : `收下了：${targetName}。若要发送，请先用 fish_sticker(action="select") 明确选中它。${note}`);
            }
            case 'candidates': {
              const to = String(args.to ?? '').trim() || 'default';
              const mood = String(args.mood ?? '').trim();
              const cf = stickerCountsFile(dirname(String(cfg.sticker.indexFile || '')));
              const counts = loadStickerCounts(cf);
              const used = new Set<string>([...(this.recentlyUsed.get(to) ?? []), ...counts.recent.map((x) => x.file)]);
              const availableEntries = entries.filter((entry) => {
                const file = String(entry.file ?? '');
                if (!file || file === '.' || file === '..' || file.includes('/') || file.includes('\\') || basename(file) !== file) return false;
                try { return statSync(join(cfg.sticker.emojiDir, file)).isFile(); } catch { return false; }
              });
              const result = listStickerCandidates(availableEntries, mood, used);
              const candidates = result.candidates;
              if (!result.ok) return result.message + '\n' + stickerCountsLine(counts);
              if (!candidates.length) return '没有可用的本地图片文件；这次先不配图。\n' + stickerCountsLine(counts);
              const details = candidates.slice(0, 12).map((entry) => {
                const tags = [entry.label, entry.emotion, entry.tag, entry.usage].filter(Boolean).join('｜');
                return '- ' + entry.file + (tags ? '：' + tags : '');
              }).join('\n');
              return '找到 ' + Math.min(candidates.length, 12) + ' 个「' + mood + '」可用候选；请结合语境明确选一个文件名：\n' + details + '\n' + stickerCountsLine(counts);
            }
            case 'select': {
              const file = typeof args.file === 'string' ? args.file : '';
              if (!file || file === '.' || file === '..' || /[\\/]/.test(file) || basename(file) !== file) {
                return '请填写当前表情索引中的精确文件名；不接受路径。';
              }
              const entry = entries.find((candidate) => candidate.file === file);
              if (!entry) return '文件名不在当前表情索引中；请用 stats 或 candidates 查看可用文件。';
              const target = join(cfg.sticker.emojiDir, entry.file);
              try { if (!statSync(target).isFile()) return '这个表情文件当前不可用，请重新查看可用文件。'; }
              catch { return '这个表情文件当前不可用，请重新查看可用文件。'; }

              if (this.integratedMemory()) {
                const port = (this.host as unknown as { confirmedSendReceiptPort?: { select: (invocation: unknown, request: { file: string; purpose: string }) => unknown } })?.confirmedSendReceiptPort;
                if (!port) return '可信选图端口尚未接通；这次不能生成发送标记。';
                try {
                  const selected = await port.select(invocation, { file, purpose: String(args.purpose ?? '').trim() }) as { status?: string; file?: string };
                  if (selected?.status !== 'selected' || selected.file !== file) return '本次选图未完成可信绑定，请重新选择。';
                  return '已明确选择；发送前仍需复核原目标与文件内容。发送标记：[表情包:' + file + ']。';
                } catch (error) { return '选图未通过可信校验：' + (error as Error).message; }
              }

              const to = String(args.to ?? '').trim() || 'default';
              const isGroup = to.startsWith('group:');
              const baseCooldownSec = Math.max(0, Number(cfg.sticker.cooldownSec) || 0);
              const cooldownSec = isGroup ? baseCooldownSec : Math.max(30, Math.round(baseCooldownSec / 2));
              const left = cooldownSec * 1000 - (Date.now() - (this.stickerCooldown.get(to) ?? 0));
              if (left > 0) return '刚用过表情包，还要等 ' + Math.ceil(left / 1000) + ' 秒（' + (isGroup ? '群聊' : '私聊') + '冷却 ' + cooldownSec + 's）。';

              const cf = stickerCountsFile(dirname(String(cfg.sticker.indexFile || '')));
              const counts = loadStickerCounts(cf);
              this.stickerCooldown.set(to, Date.now());
              const sessionUsed = this.recentlyUsed.get(to) ?? new Set<string>();
              sessionUsed.add(file);
              if (sessionUsed.size > 4) sessionUsed.delete(sessionUsed.values().next().value as string);
              this.recentlyUsed.set(to, sessionUsed);
              recordStickerPick(counts, file, String(args.purpose ?? '').trim());
              await saveStickerCounts(cf, counts);
              this.recordVisual('sticker', 'picked', { file, chat: to, speaker: '小助手', mood: String(args.mood ?? '').trim() });
              return '已明确选择；发送标记：[表情包:' + file + ']。可把这个标记放进 qq_send 正文。\n' + stickerCountsLine(counts);
            }
            default: {
              return '未知 action。请用 candidates 查看候选，或用 select 明确选择文件。';
            }
          }
        },
      });
    }

    if (cfg.enabled !== false && mods.sticker && cfg.sticker?.enabled !== false) {
      list.push({
        name: 'fish_sticker_view',
        description: '看图：list 待标注；next 下一张；view 指定 | 超 viewMaxMB 只给文件名和体积；标完用 fish_sticker 的 tag',
        tags: ['read', 'sticker'],
        barrierAfter: true,
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'next', 'view'], description: '默认 list' },
            file: { type: 'string', description: 'action=view 时要看的文件名（例如 sticker-xxxx.gif）' },
            count: { type: 'number', description: 'action=list 时最多列几条，默认 20' },
          },
          required: [],
        },
        handler: async (args) => {
          const action = String(args.action ?? 'list');
          const live = await this.liveEntries();
          const entries = live.map((x) => x.entry) as unknown as Awaited<ReturnType<typeof loadIndex>>;
          const missing = (this as unknown as { _missingFiles?: number })._missingFiles ?? 0;
          const unlabeled = entries.filter((e) => e.emotion === '未知' || (e.label ?? '').includes('待标注'));
          const viewed = await this.loadViewed();

          if (action === 'list') {
            const n = Math.max(1, Math.min(100, Number(args.count) || 20));
            const rest = unlabeled.filter((e) => !viewed.has(e.file));
            return [
              `进度：已标 ${entries.length - unlabeled.length} / 共 ${entries.length} 张；待标注 ${unlabeled.length} 张，还没看过 ${rest.length} 张`
                + (missing ? `（另有 ${missing} 条索引记录的图已不在盘上）` : '')
                + `。前 ${Math.min(n, rest.length)} 张：`,
              ...rest.slice(0, n).map((e, i) => `${i + 1}. ${e.file}（${e.ext}）`),
              '',
              '看下一张用 action=next；看指定的一张用 action=view + file。标注用 fish_sticker 的 action=tag。',
            ].join('\n');
          }

          let target: string;
          if (action === 'view') {
            const want = basename(String(args.file ?? '').trim());
            if (!want) return 'action=view 需要 file 参数（文件名，不带目录）。';
            if (want !== String(args.file ?? '').trim().replace(/\\/g, '/').split('/').pop()
              || want.includes('..')) return '文件名不合法。';
            if (!entries.some((e) => e.file === want)) return `库里没有 ${want}，先用 action=list 看有哪些。`;
            target = want;
          } else {
            const nextOne = unlabeled.find((e) => !viewed.has(e.file))
              ?? entries.find((e) => !viewed.has(e.file));
            if (!nextOne) return '都看过了/库里没有可看的了，先用 fish_sticker 的 action=tag 把标好的确认一下。';
            target = nextOne.file;
          }

          const full = join(cfg.sticker.emojiDir, target);
          const maxMb = Math.max(0.2, Number(cfg.sticker.viewMaxMB) || 3);
          let bytes: Buffer;
          try {
            bytes = await readFile(full);
          } catch (err) {
            return `读不到 ${target}：${(err as Error).message}`;
          }
          const sizeMb = bytes.length / 1048576;
          if (sizeMb > maxMb) {
            await this.markViewed(target);
            return `${target} 有 ${sizeMb.toFixed(1)}MB，超过看图上限 ${maxMb}MB，没塞进上下文。`
              + '要么调大设置里的「看图上限」，要么直接按文件名盲标。';
          }
          await this.markViewed(target);
          this.recordVisual('sticker', 'viewed', { file: target, speaker: '小助手', chat: 'sticker-library' });
          const ext = (target.match(/\.[a-z0-9]+$/i)?.[0] ?? '.png').toLowerCase();
          const mime = ext === '.gif' ? 'image/gif'
            : ext === '.png' ? 'image/png'
              : ext === '.webp' ? 'image/webp'
                : 'image/jpeg';
          const restCount = unlabeled.filter((e) => !viewed.has(e.file) && e.file !== target).length;
          return {
            text: `表情包 ${target}（${sizeMb.toFixed(2)}MB）——这就是图本身，看清后调 fish_sticker 的 action=tag 标它。`
              + `还有 ${restCount} 张待标注没看过；继续看用 action=next。`,
            blobs: [{ bytes: new Uint8Array(bytes), mime, name: target, fallbackText: `[表情包 ${target}]` }],
          };
        },
      });
    }

    if (cfg.enabled !== false && cfg.memory?.recall?.enabled !== false) {
      list.push({
        name: 'fish_memory',
        description: '记忆的查：query=按原话查出处（默认）；recall=合成一层回执；timeline=按天翻；origin=句柄取原句；meaning=给识海点追加想法；events=展开被折叠的事件；image=认图（给句柄 log:xxx.jpg／文件名，回答见过没见过）| 搜不到就直说没记到，别拿沾边的凑',
        tags: ['memory', 'read', 'write', 'events', 'fold'],
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['query', 'recall', 'timeline', 'origin', 'meaning', 'events', 'image'], description: 'query=查原话出处；recall=合成回执；timeline=按天翻；origin=取原句；meaning=追加想法；events=展开折叠事件；image=按句柄认图' },
            query: { type: 'string', description: 'action=query/recall 时要查/回忆的那件事（自然语言，带人名/局号/关键词最容易对上）' },
            to: { type: 'string', description: 'action=query/recall/origin 必填：把当前消息的会话标签原样抄进来（group:群号 / private:QQ号 / 桌宠）' },
            detail: { type: 'boolean', description: 'action=query 要细说时置 true（展开到 5 条、每条带前后原文）；action=recall 要更长时置 true（预算 600→1200 字）' },
            includeHidden: { type: 'boolean', description: 'action=query 翻历史用：把已下沉的老条目也算进来；只想按 id 看某条直接在 query 写 id=<条目id>' },
            days: { type: 'integer', description: 'action=timeline 列最近几天（1~30，默认 7）' },
            day: { type: 'string', description: 'action=timeline 细看某天：YYYY-MM-DD 或「今天/昨天/前天」；留空只列时间线' },
            ref: { type: 'string', description: 'action=origin/meaning 目标识海点：#句柄，或 fish:e_xxx 指针，或 id' },
            text: { type: 'string', description: 'action=meaning 追加的想法' },
            source: { type: 'string', description: 'action=events 来源 World id（如 starpost），留空=不限来源' },
            fromTs: { type: 'string', description: 'action=events 起始时间（ISO 8601）' },
            toTs: { type: 'string', description: 'action=events 结束时间（ISO 8601）' },
            keyword: { type: 'string', description: 'action=events 按关键词搜（不区分大小写）；给了就忽略时间区间' },
            arg: { type: 'string', description: 'action=image 用：图片句柄（log:18d8…jpg）、文件名或绝对路径。回答「这张图我见过吗」' },
            limit: { type: 'integer', description: 'action=events 最多返回条数（默认 20，上限 100）' },
          },
          required: [],
        },
        handler: async (args) => {
          const action = String(args.action ?? 'query');
          switch (action) {
            case 'image': {
              const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
              if (!dir) return '记忆目录没配，认不了图。';
              const ref = String(args.arg ?? args.query ?? '').trim();
              if (!ref) return '给个图片句柄或文件名（log:18d8…jpg 这种），我才知道是哪张。';
              return lookupImageSeen(dir, ref);
            }
            case 'recall': {
              return this.fishRecall(String(args.query ?? ''), String(args.to ?? '').trim(), args.detail === true);
            }
            case 'timeline': {
              try {
                const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
                if (!dir) return '记忆目录没配，翻不了时间线。';
                const pts = loadPoints(dir).points;
                const entries = this.memoryEntries();
                const todayStr = dayOf(new Date().toISOString());
                const rawDay = String(args.day ?? '').trim();
                if (rawDay) {
                  let day = rawDay;
                  if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDay)) {
                    const rel: Record<string, number> = { 今天: 0, 昨天: 1, 前天: 2 };
                    const hit = Object.keys(rel).find((k) => rawDay.includes(k));
                    const nd = /(\d+)\s*天前/.exec(rawDay);
                    const offset = hit !== undefined ? rel[hit] : nd ? Number(nd[1]) : NaN;
                    if (!Number.isFinite(offset)) {
                      return `看不懂「${rawDay}」是哪天 —— 给 YYYY-MM-DD，或者说「今天/昨天/前天/3 天前」。`;
                    }
                    const d = new Date(`${todayStr}T00:00:00`);
                    d.setDate(d.getDate() - offset);
                    day = dayOf(d.toISOString());
                  }
                  return renderDayDetail(dayDetail(day, pts, entries, { today: todayStr }));
                }
                const cells = buildTimeline(pts, entries, {
                  days: Math.max(1, Math.min(30, Number(args.days ?? 7))),
                  today: todayStr,
                });
                return renderTimelineLine(cells);
              } catch (err) {
                return `翻时间线出错了：${(err as Error)?.message || err}`;
              }
            }
            case 'origin': {
              const memDir = String(cfg.memory?.dir ?? '').trim();
              if (!memDir) return '记忆目录没配。';
              const ref = String(args.ref ?? '').trim();
              const target = String(args.to ?? '').trim();
              if (!scopeKeyOf(target, this.chatAlias ?? undefined)) return '查看原话需要 to，请提供当前消息的会话标签。';
              const directId = /^(?:fish:)?(e_[^\s]+)$/.exec(ref)?.[1];
              let ids: string[];
              let point = false;
              if (directId) {
                ids = [directId];
              } else if (/^#?[0-9A-Za-z]{4}$/.test(ref)) {
                const want = ref.replace(/^#/, '').toUpperCase();
                const rows = this.memoryEntries().filter(entry => entry.id && (entry.id === ref || handleOf(entry.id) === want));
                ids = [...new Set(rows.map(entry => entry.id))];
                if (ids.length !== 1) return '找不到唯一、可查看的原话。';
              } else {
                const pts = loadPoints(memDir, { shihaiDir: String(cfg.memory?.recall?.unified?.shihaiDir ?? '') }).points;
                const p = pts.find((x) => x.handle === ref || x.id === ref);
                if (!p) return '未找到可查看的原话。';
                ids = [...new Set([...(p.pointers ?? []).map(ptr => ptr.replace(/^fish:/, '')), ...pointersIn(p.provenance)].filter(Boolean))];
                point = true;
              }
              const entries = this.lookupByIds(ids).filter(entry => this.canShowRawEntryInScope(entry, target));
              if (!entries.length || entries.length !== ids.length) return '未找到可查看的原话。';
              const out = entries.map(entry => {
                const who = String(entry.src?.speaker ?? '').trim() || '说话人不详';
                return `【${entry.id} · #${handleOf(entry.id)}】${who} @ ${String(entry.t ?? '')}：${entry.text}`;
              });
              return point ? [`识海点 ${ref} 指向的原话`, ...out].join('\n') : out[0];
            }
            case 'meaning': {
              const memDir = String(cfg.memory?.dir ?? '').trim();
              const shihaiDir = String(cfg.memory?.recall?.unified?.shihaiDir ?? '').trim() || (memDir ? join(memDir, 'shihai') : '');
              const store = openShihaiStore(shihaiDir);
              const r = appendMeaning(store, String(args.ref ?? ''), String(args.text ?? ''));
              if ('error' in r) return `没追加：${r.error}`;
              return `已在 #${r.handle} 追加想法。原文仍是原来那句，没动。`;
            }
            case 'events': {
              const store = this.host?.store;
              if (!store) return '事件库还没就绪（宿主没挂上），等 Coo 起来再试。';
              const a = args as { source?: unknown; fromTs?: unknown; toTs?: unknown; keyword?: unknown; limit?: unknown };
              const source = String(a.source ?? '').trim();
              const keyword = String(a.keyword ?? '').trim();
              const limit = Math.min(100, Math.max(1, Math.round(Number(a.limit ?? 20) || 20)));
              const fmt = (event: EventEnvelope): string => {
                const head = `#${event.cursor} ${event.ts} ${event.senderKey ?? event.source}`;
                const body = String(event.text ?? '').replace(/\s+/g, ' ').trim();
                return `${head}\n  ${body.length > 300 ? `${body.slice(0, 300)}…` : body}`;
              };
              if (keyword) {
                const hits = store.grep({ keyword, context: 0, limit, ...(source ? { source } : {}) });
                if (!hits.length) return `没搜到含「${keyword}」的事件${source ? `（来源 ${source}）` : ''}。`;
                return [`搜到 ${hits.length} 组含「${keyword}」的事件：`, ...hits.map((hit) => hit.events.map(fmt).join('\n'))].join('\n');
              }
              const fromTs = String(a.fromTs ?? '').trim();
              const toTs = String(a.toTs ?? '').trim();
              const rows = store.range({ limit, ...(source ? { source } : {}), ...(fromTs ? { fromTs } : {}), ...(toTs ? { toTs } : {}) });
              if (!rows.length) return '这段时间里没有事件（可能时间写错了，或者原文已经被清掉了）。';
              return [`取到 ${rows.length} 条原文：`, ...rows.map(fmt)].join('\n');
            }
            default: {
              const q = String(args.query ?? '').trim();
              if (!q) return '没给 query。';
              const directId = requestedEntryId(q);
              if (!directId && /(待收|候选|建议收|pending)/.test(q)) {
                return formatPendingDigest(loadPending(this.pendingFile()), 20);
              }
              if (!directId && /(规矩|铁律|规则|禁忌)/.test(q)) {
                const rules = this.ruleList();
                if (!rules.length) return '现在没有登记铁律（memory/rules.md 空的）。';
                const ids = rules.map((r) => r.id).join('/');
                const named = rules.filter((r) => new RegExp(`\\b${r.id}\\b`, 'i').test(q));
                const wantFull = named.length > 0 || /(原文|全文|详细|展开|具体内容|怎么说的)/.test(q);
                if (wantFull) {
                  const show = named.length ? named : rules;
                  return (
                    `【铁律全文 · ${show.map((r) => r.id).join('/')}】` + String.fromCharCode(10) +
                    show.map((r) => `- ${r.id} ${r.text}`).join(String.fromCharCode(10)) +
                    String.fromCharCode(10) + '（要改规矩改 memory/rules.md。）'
                  );
                }
                return (
                  `铁律 ${ids}，共 ${rules.length} 条。全文已经在系统前缀里（每轮都带），这里不重复灌一遍。` +
                  String.fromCharCode(10) +
                  '要改规矩改 memory/rules.md；要看某一条的原文就说「r0X 的原文」；要看待收候选就问「待收」。'
                );
              }
              const explicitTo = String(args.to ?? '').trim();
              if (!explicitTo) {
                return 'to 是必填的（不猜收件人：猜"最近谁在说话"会把私聊原句漏进群，这条是硬红线）。'
                  + '把**当前这条消息的会话标签原样抄进来**就行：'
                  + '消息开头若是「【QQ群 名[group:915679169] 15:30】…」→ 抄 to="group:915679169"；'
                  + '若是「【QQ私聊 15:30 名(QQ:1234567890)】…」→ 抄 to="private:1234567890"；'
                  + '在桌宠里说话就写 to="桌宠"。';
              }
              let toKey = '';
              try {
                toKey = scopeKeyOf(explicitTo, this.chatAlias ?? undefined);
              } catch {
                toKey = '';
              }
              if (!toKey) {
                return 'to 认不出是哪个会话（给 group:<群号> / private:<QQ号> / 桌宠 这类明确写法）。';
              }
              if (directId) return this.recall(q, { scope: explicitTo }).block || '未找到可查看的原话。';
              const hasHistory = this.memoryEntries().some((e) => {
                const c = String(e.src?.chat || '');
                return !!c && scopeKeyOf(c, this.chatAlias ?? undefined) === toKey;
              });
              if (!hasHistory && !this.coldAnchorsFor(q).length) {
                const nowMs = Date.now();
                const live = [...this.liveConvs.entries()]
                  .filter(([, t]) => nowMs - t < 30 * 60 * 1000)
                  .sort((a, b) => b[1] - a[1]);
                const names = live.slice(0, 4).map(([k]) => k).join('、');
                return (
                  '这个会话在记忆里一条记录都没有，没法查（不是权限问题，是真没数据）。' +
                  (names ? '现在有记录的会话有：' + names + '。' : '')
                );
              }
              const r = this.recall(q, {
                scope: explicitTo,
                detail: args.detail === true,
                includeHidden: args.includeHidden === true,
                skipMeta: true,
              });
              const noteBlock = this.notesBlockFor(q);
              if (process.env.FISH_DEBUG_RECALL === '1' || /白说|落盘修好/.test(q)) {
                this.host?.log.info(`[召回·回执] count=${r.count} blockLen=${r.block.length} head="${r.block.slice(0, 90).split(String.fromCharCode(10)).join(' / ')}"`);
              }
              // 2026-11-04（主人）：别名挂的是识海点编号时，条目库里搜不到它 —— 这里把那条点补在最前面
              let pointBlock = '';
              try {
                const wsDir = String(cfg.memory?.dir ?? '').trim();
                const hookF = wsDir ? join(wsDir, '..', '记忆钩子目录.md') : '';
                const norm3 = (x: string) => String(x ?? '').replace(/[\s，。！？、；：""''（）]/g, '').toLowerCase();
                const qn3 = norm3(q);
                const handles: string[] = [];
                if (hookF && existsSync(hookF)) {
                  for (const ln of readFileSync(hookF, 'utf8').split(/\r?\n/)) {
                    if (!ln.trim().startsWith('|')) continue;
                    const c = ln.split('|');
                    if (c.length < 4) continue;
                    const anchors3 = c[1].split(/[/、,，;；]/).map((x) => norm3(x)).filter(Boolean);
                    const hitAnchor = anchors3.some((a) => a && (qn3.includes(a) || a.includes(qn3)));
                    if (!hitAnchor) continue;
                    for (const raw of c[2].split(/[/、,，;；]/).map((x) => x.trim()).filter(Boolean)) {
                      if (!/^(e_|q_)/.test(raw)) handles.push(raw);
                    }
                  }
                }
                if (handles.length) {
                  const { points } = loadPoints(wsDir, { shihaiDir: String(cfg.memory?.recall?.unified?.shihaiDir ?? '') });
                  const got = [...new Set(handles.map(handle => handle.replace(/^#/, '')))].flatMap(handle => {
                    const matching = points.filter(point => point.handle === handle);
                    if (matching.length !== 1) return [];
                    const point = matching[0];
                    return this.pointVisibleInScope(point.provenance, explicitTo, point.pointers) ? [point] : [];
                  }).slice(0, 3);
                  if (got.length) {
                    const lines3 = got.map((x) => `〔#${x.handle}${x.kind ? ' · ' + x.kind : ''}〕${String(x.text).slice(0, 300)}${x.provenance ? `（出处 ${x.provenance}）` : ''}`);
                    pointBlock = '【按你说的那个说法直接翻到的（识海点）】' + String.fromCharCode(10) + lines3.join(String.fromCharCode(10));
                  }
                }
              } catch { /* 识海点补位失败不影响条目检索 */ }
              // 2026-11-04（桌宠验收）：别名指到 entry 时，也要**直接端出来**，不能只靠打分恰好排上
              let aliasEntryBlock = '';
              try {
                const pinIds4 = this.hookPinIds(q).filter((x) => /^(e_|q_)/.test(String(x)));
                if (pinIds4.length) {
                  // COO-FIX-001：别名只是“指代”，不是授权。与普通召回同权：来源→目标不可见就不端正文。
                  const gotE = this.lookupByIds(pinIds4.slice(0, 3)).filter((e) => this.canShowRawEntryInScope(e, explicitTo));
                  if (gotE.length) {
                    const linesE = gotE.map((e) => `${String(e.text || '').slice(0, 300)}（出处 ${String(e.src?.file || '')}:${Number(e.src?.line || 0)} · ${String(e.id || '')}）`);
                    aliasEntryBlock = '【按你说的那个说法直接翻到的】' + String.fromCharCode(10) + linesE.join(String.fromCharCode(10));
                  }
                }
              } catch { /* 别名条目补位失败不影响检索 */ }
              if (!r.block && !noteBlock && !pointBlock && !aliasEntryBlock) return '记忆里没有相关的（entries.jsonl 和笔记库里都搜不到）。';
              return [aliasEntryBlock, pointBlock, noteBlock, r.block].filter(Boolean).join(String.fromCharCode(10) + String.fromCharCode(10));
            }
          }
        },
      });
    }

    if (cfg.enabled !== false && cfg.memory?.recall?.enabled !== false) {
      list.push({
        name: 'fish_note',
        description: '记忆的记：remember=写识海（默认）；learn=记结论；annotate=批注；link=连点；alias=补别名；rules=规矩候选；flow=牵念头 | 原文不可改；写失败把原因说清，不重试到成功',
        tags: ['memory', 'write', 'read', 'mind', 'learn', 'rule'],
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['remember', 'learn', 'annotate', 'link', 'alias', 'rules', 'flow'], description: 'remember=写经历进识海；learn=记工作结论；annotate=打批注；link=连线；alias=补别名；rules=规矩收口；flow=顺连线牵念头' },
            op: { type: 'string', description: '子动作：learn=note/search/forget；annotate=find/write/list/search/tag；rules=list/adopt/drop；alias=add/list。默认：learn=search、annotate=find、rules=list、alias=add' },
            // remember
            kind: { type: 'string', enum: ['qinli', 'laili', 'renshi', 'zhishi', 'renwu'], description: 'action=remember：qinli=亲历；laili=来历设定；renshi=认识；zhishi=知识；renwu=人物' },
            text: { type: 'string', description: 'action=remember 正文（写完不可改）/ action=learn 笔记内容 / action=annotate 批注正文（≤80 字）' },
            gist: { type: 'string', description: 'action=remember：一句话摘要（≤36 字）' },
            ask: { type: 'array', items: { type: 'string' }, description: 'action=remember：1~3 个「以后我可能怎么问这件事」的短说法（2~20 字），写记忆时必带；换说法查询靠它命中' },
            aliases: { type: 'array', items: { type: 'string' }, description: 'action=remember：别人以后可能怎么问（1-8 个）' },
            mood: { type: 'string', description: 'action=remember：情绪（安心/开心/心动/好奇/委屈/平静/焦虑/生气/难过/累）' },
            feeling: { type: 'string', description: 'action=remember：当时的感受' },
            thought: { type: 'string', description: 'action=remember：后来的想法' },
            provenance: { type: 'string', description: 'action=remember：鱼脑指针 fish:e_xxx（先用 fish_shihai action=link 拿）' },
            sourceEntryId: { type: 'string', description: 'action=remember 出处①：鱼脑原话条目 id（e_xxx），传了自动挂 provenance=fish:<id>' },
            noSource: { type: 'boolean', description: 'action=remember 出处②：确实没原话，传 true 显式标「无出处」' },
            // learn（原 kind/from/id 改名）
            learnKind: { type: 'string', enum: ['term', 'person', 'game', 'howto'], description: 'action=learn 笔记类型：词/人/游戏/招式（op=note 用）' },
            term: { type: 'string', description: 'action=learn 主题词（检索键，op=note 必填）' },
            learnFrom: { type: 'string', description: 'action=learn 从哪学的（缺口 gap 或"兴起"）' },
            q: { type: 'string', description: 'action=learn op=search 检索词；action=annotate op=find/search 要查的事/反查关键词' },
            noteId: { type: 'string', description: 'action=learn op=forget 笔记 id' },
            // annotate（原 kind/to 改名）
            scope: { type: 'string', description: 'action=annotate op=find 时的会话范围（同 fish_memory 的 to，必填，不猜收件人）' },
            entryId: { type: 'string', description: 'action=annotate op=write 的目标记忆 id / action=alias op=add 的鱼脑条目 id' },
            annKind: { type: 'string', enum: ['雷点', '犯错', '偏好', '人设', '自检'], description: 'action=annotate op=write 的批注类型（默认雷点）' },
            tag: { type: 'string', description: 'action=annotate 批注类型/标签：雷点/犯错/偏好/人设（老写法「我犯过的错」归到「犯错」）' },
            // link / flow 共用 from
            from: { type: 'string', description: 'action=link/flow 起点 #句柄 或 id（flow 留空则给心流入口建议）' },
            to: { type: 'string', description: 'action=link 终点 #句柄 或 id' },
            basis: { type: 'string', description: 'action=link 关系类型：event/similar/day/person/cause/clue/theme/place/emotion' },
            // alias
            alias: { type: 'string', description: 'action=alias op=add 别名，2~20 字，一句话一个说法（例：「会吼的剑」）' },
            // rules
            id: { type: 'string', description: 'action=rules op=adopt/drop 候选 id（从 op=list 结果抄）' },
            note: { type: 'string', description: 'action=rules op=adopt 时可选：触发词（逗号分隔），如「语音,发语音」；不填只进常驻、不按词触发' },
          },
          required: [],
        },
        handler: async (args) => {
          const action = String(args.action ?? 'remember');
          switch (action) {
            case 'remember': {
              const memDir = String(cfg.memory?.dir ?? '').trim();
              const shihaiDir = String(cfg.memory?.recall?.unified?.shihaiDir ?? '').trim() || (memDir ? join(memDir, 'shihai') : '');
              const store = openShihaiStore(shihaiDir);
              const sourceId = String(args.sourceEntryId ?? '').trim();
              let provenance = String(args.provenance ?? '').trim();
              const entriesFile = memDir ? join(memDir, 'entries.jsonl') : '';
              if (sourceId) {
                const all0 = loadEntries(entriesFile);
                const wantRaw = sourceId.trim().replace(/^fish:/, '');
                let found = all0.find((e) => e && !e.invalid && !e.hidden && String(e.id) === wantRaw);
                if (!found) {
                  const hm = wantRaw.match(/^#?([0-9A-Za-z]{4})$/);
                  if (hm) {
                    const want = hm[1].toUpperCase();
                    found = all0.find((e) => e && handleOf(String(e.id)) === want);
                  }
                }
                if (!found) {
                  const fm = wantRaw.match(/^(.+?\.md):(\d+)$/i);
                  if (fm) {
                    const base = fm[1].replace(/\\/g, '/').split('/').pop() ?? '';
                    const line0 = Number(fm[2]);
                    found = all0.find((e) => e && String(e.src?.file ?? '').endsWith(base) && Number(e.src?.line ?? 0) === line0);
                  }
                }
                if (!found) {
                  const stem = wantRaw.replace(/[_-][0-9A-Za-z]{4}$/, '');
                  const near = all0.filter((e) => e && String(e.id).startsWith(`${stem}_`)).slice(-3).map((e) => String(e.id));
                  const tip = near.length ? `；同前缀的还有 ${near.join(' / ')}` : '';
                  return `sourceEntryId=${sourceId} 在鱼脑原话里找不到${tip}。也可以直接给回执里的 #句柄（4 位大写码）或出处行号（形如 2026-11-04/私聊-1476831728.md:127）。`;
                }
                provenance = `fish:${String(found.id)}`;
              }
              const noSource = args.noSource === true;
              // 2026-11-04（新装用户实测）：库里一条原话都没有时，挂不上出处是必然的，不该一律拒写。
              const freshLib = loadEntries(entriesFile).length === 0;
              if (!/fish:e_/.test(provenance) && !noSource && !freshLib) {
                const NL = String.fromCharCode(10);
                const cands = suggestSourcesForText(String(args.text ?? ''), loadEntries(entriesFile), 3);
                const candLines = cands.length
                  ? cands.map((c) => `  → ${c.entryId}「${c.text}」（${c.score} 处重合）`).join(NL)
                  : '  （鱼脑原话里没找到和这条明显重合的）';
                return [
                  '这条没写进去 —— 出处要二选一，别空着：',
                  `① 它来自鱼脑某条原话：把那条的 sourceEntryId 填回来重写（provenance 自动挂 fish:<id>）。候选：${NL}${candLines}`,
                  '② 确实没原话（你的感受/想法/知识）：加 noSource:true 重写，这条会显式标「无出处」。',
                ].join(NL);
              }
              const r = writePoint(store, {
                kind: args.kind as never,
                text: String(args.text ?? ''),
                gist: args.gist as string | undefined,
                aliases: ((): string[] | undefined => {
                  const ask = (Array.isArray(args.ask) ? args.ask : [])
                    .map((x) => String(x ?? '').replace(/[\r\n]+/g, ' ').trim())
                    .filter((x) => x.length >= 2 && x.length <= 20);
                  const base = Array.isArray(args.aliases) ? (args.aliases as string[]) : [];
                  const all = [...new Set([...base, ...ask])].slice(0, 6);
                  return all.length ? all : undefined;
                })(),
                mood: args.mood as string | undefined,
                feeling: args.feeling as string | undefined,
                thought: args.thought as string | undefined,
                provenance: provenance || undefined,
                noSource: noSource || freshLib,
              }, memDir);
              if ('error' in r) return `没写进去：${r.error}`;
              this.addCycleScore(5);
              if (String(args.mood ?? '').trim() || String(args.feeling ?? '').trim()) {
                this.moodCache = null;
              }
              const NL = String.fromCharCode(10);
              const parts: string[] = noSource || freshLib
                ? [`已记入识海 #${r.handle}（摘要「${r.gist}」），显式标「无出处」。原文不可改：看法变了用 fish_memory action=meaning 追加。`]
                : [`已记入识海 #${r.handle}（摘要「${r.gist}」），出处 ${provenance}。原文不可改：看法变了用 fish_memory action=meaning 追加。`];
              if (freshLib) {
                parts.push(String.fromCharCode(10) + '（这是「新库」的第一批记忆：库里还没有任何原话可挂出处，先按「无出处」记下；等有原话了，之后写记忆会要求带 sourceEntryId。）');
              }
              if (!String(args.mood ?? '').trim()) {
                parts.push(`（这条没填情绪。要补就调 fish_shihai action=mood：ref=#${r.handle}，mood 从 ${MOODS.join('/')} 里挑一个——只补情绪这一格，原文不动。）`);
              }
              // 换说法靠别名命中（2026-11-04 主人定：写记忆强制带 1~3 个「以后可能怎么问」）
              {
                const asks = (Array.isArray(args.ask) ? args.ask : [])
                  .map((x) => String(x ?? '').replace(/[\r\n]+/g, ' ').trim())
                  .filter((x) => x.length >= 2 && x.length <= 20)
                  .slice(0, 3);
                if (asks.length && sourceId) {
                  let okN = 0;
                  for (const a of asks) {
                    try {
                      const res1 = this.aliasAppend(sourceId, a);
                      // 回读缓存同一毫秒内可能还没刷新 → 除"写失败"外都算挂上了（文件里确实有这行）
                      if (res1.ok || !/^写别名失败/.test(res1.msg)) okN += 1;
                      this.aliasIdxCache = undefined;
                    } catch {
                      /* 别名写不进去不影响这条记忆 */
                    }
                  }
                  parts.push(okN
                    ? String.fromCharCode(10) + `换说法挂钩：${asks.slice(0, okN).map((a) => `「${a}」`).join('、')} → ${sourceId}（以后这么问能直接翻到）。`
                    : String.fromCharCode(10) + '（别名没写进钩子目录，不影响这条记忆；下次可 fish_note action=alias 补。）');
                } else if (asks.length && !sourceId) {
                  parts.push(String.fromCharCode(10) + `（带了 ask 但没有 sourceEntryId，别名只能挂在识海点上——先写进 aliases 字段了。）`);
                } else {
                  parts.push(String.fromCharCode(10) + '⚠️ 这条没带 ask（以后我可能会怎么问它）。少了这一格，换一种说法就查不回来了——下次写记忆记得带 1~3 个说法。');
                }
              }
              try {
                const pts = loadPoints(memDir, { shihaiDir: String(cfg.memory?.recall?.unified?.shihaiDir ?? '') }).points;
                const sug = suggestLinks(pts).find((s) => s.orphan === r.handle);
                if (sug && sug.candidates.length) {
                  const c = sug.candidates.slice(0, 2).map((x) => `#${x.handle}「${x.gist}」(${x.why})`).join('；');
                  parts.push(`🔗 这条还是孤点，可能连得上：${c}。要连就调 fish_note action=link（from=#${r.handle}）。`);
                }
              } catch { /* 连线建议失败不拦写点 */ }
              return parts.join(NL);
            }
            case 'learn': {
              const dir = String(cfg.memory?.dir ?? '').trim();
              if (!dir) return '记忆目录没配，学习库记不了。';
              const file = join(dir, '..', '..', 'data', 'fishtools', 'notes.json');
              const notes = loadLearnNotes(file);
              const op = String(args.op ?? 'search');
              if (op === 'note') {
                const term = String(args.term ?? '').trim();
                const text = String(args.text ?? '').trim();
                if (!term || !text) return 'learn note 要 term + text。';
                const kind = (args.learnKind as NoteKind) ?? 'term';
                const r = addNote(notes, { kind, term, text, from: args.learnFrom as string | undefined });
                saveNotes(file, r.notes);
                return r.message;
              }
              if (op === 'forget') {
                const id = String(args.noteId ?? '').trim();
                if (!id) return 'forget 要 id（先 search 拿）。';
                const r = forgetNote(notes, id);
                saveNotes(file, r.notes);
                return r.message;
              }
              return searchNotes(notes, String(args.q ?? '').trim());
            }
            case 'annotate': {
              const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
              if (!dir) return '没有记忆目录，打不了批注。';
              const file = annotationsFile(dir);
              const op = String(args.op ?? 'find');

              if (op === 'list' || op === 'search' || op === 'tag') {
                const all = loadAnnotations(file);
                if (!all.length) return '还没有任何批注。';
                if (op === 'tag' && !String(args.tag ?? '').trim() && !String(args.query ?? '').trim()) {
                  const cnt = new Map<string, number>();
                  for (const a of all) {
                    const k = this.kindOf(a);
                    cnt.set(k, (cnt.get(k) || 0) + 1);
                  }
                  const lines = ['雷点', '犯错', '偏好', '人设', '自检'].map((k) => `${k} ${cnt.get(k) || 0} 条`);
                  return `批注共 ${all.length} 条，按类型：` + lines.join('、') + '。要某一类就说 op=tag, tag=雷点。';
                }
                const wantTag = String(args.tag ?? '').trim();
                const wantQ = String(args.query ?? '').trim();
                const q = wantQ.toLowerCase();
                let hit = all;
                if (wantTag) {
                  hit = hit.filter((a) => String(a.tag || '') === wantTag || String(a.tag || '').includes(wantTag));
                }
                if (wantQ) {
                  hit = hit.filter((a) =>
                    String(a.text || '').toLowerCase().includes(q) ||
                    String(a.tag || '').toLowerCase().includes(q) ||
                    String(a.entryId || '').toLowerCase().includes(q) ||
                    String(a.by || '').toLowerCase().includes(q)
                  );
                }
                if (!hit.length) {
                  const tags = [...new Set(all.map((a) => a.tag).filter(Boolean))];
                  return `没有匹配的批注（共 ${all.length} 条；查的是${wantTag ? ' tag=' + wantTag : ''}${wantQ ? ' 关键词=' + wantQ : ''}）。`
                    + (tags.length ? `现有标签：${tags.join('、')}。` : '');
                }
                return (
                  `共 ${hit.length} 条批注（总 ${all.length}）：` + String.fromCharCode(10) +
                  hit.slice(0, 40).map((a) => {
                    const day = String(a.at || '').slice(0, 16).replace('T', ' ');
                    return `· [${a.by}/${this.kindOf(a)}] ${day} · ${a.entryId} → ${a.text}`;
                  }).join(String.fromCharCode(10))
                );
              }

              if (op === 'write') {
                const entryId = String(args.entryId ?? '').trim();
                const text = String(args.text ?? '').trim();
                if (!entryId || !text) return 'annotate write 需要 entryId 和 text。先用 op=find 拿到 id。';
                if (text.length > 80) {
                  return '这条批注太长（超过 80 字），拒收了。批注就写一句短判断；要是一大段感受 / 前因后果，那该进识海：用 fish_note action=remember 记一条带 mood/feeling 的识海点。';
                }
                const known = new Set(this.memoryEntries().map((e) => String(e.id)));
                if (!canAnnotate(entryId, known)) {
                  return `找不到 id=${entryId} 这条记忆（可能已被合并/失效）。先 op=find 重新查一次。`;
                }
                const ok = appendAnnotation(file, {
                  entryId,
                  text,
                  by: 'pet',
                  at: new Date().toISOString(),
                  tag: this.normalizeAnnKind(String(args.annKind ?? args.tag ?? '')),
                });
                if (!ok) return '批注没写进去（正文太短或为空）。';
                this.memoryCache = null;
                return `已记在 id=${entryId} 旁边：${text.slice(0, 80)}`;
              }

              // find（默认）
              const q = String(args.query ?? '').trim();
              if (!q) return 'annotate find 需要 query。';
              const scope = String(args.scope ?? '').trim();
              if (!scope) return 'scope 是必填的（不猜收件人）。把当前这条消息的会话标签原样抄进来：'
                + '「[group:群号]」→ scope="group:群号"；「(QQ:1234567890)」的私聊 → scope="private:1234567890"；桌宠里就写 scope="桌宠"。';
              let toKey = '';
              try {
                toKey = scopeKeyOf(scope, this.chatAlias ?? undefined);
              } catch {
                toKey = '';
              }
              if (!toKey) {
                return 'scope 认不出是哪个会话（给 group:<群号> / private:<QQ号> / 桌宠 这类明确写法）。';
              }
              const ownerQq = this.ownerQq();
              let droppedCross = 0;
              const hits = this.memoryEntries().filter((e) => {
                if (e.invalid || e.hidden) return false;
                const hc = String(e.src?.chat || '');
                if (!hc) return false;
                if (!crossAllowed(hc, scope, ownerQq, this.chatAlias ?? undefined, false)) {
                  droppedCross += 1;
                  return false;
                }
                return true;
              });
              const index = buildSearchIndex(hits);
              const rr = recallReranked(hits, q, {
                index,
                poolTopK: Number(this.opts.cfg.memory?.recall?.poolTopK ?? 12),
                covMin: Number(this.opts.cfg.memory?.recall?.toolCovMin ?? 0.18),
                cap: 5,
                stripEcho: false,
              });
              const NL = String.fromCharCode(10);
              if (!rr.hits.length) {
                return `这个会话（${scope}）里没找到可打批注的条目。`
                  + (droppedCross ? `（另有 ${droppedCross} 条属于别的会话，按隐私闸不外借 —— 要批注那些请切到对应会话再查）` : '');
              }
              const sameScope = (chat: string): boolean => {
                try {
                  return scopeKeyOf(chat, this.chatAlias ?? undefined) === toKey;
                } catch {
                  return false;
                }
              };
              return (
                '可打批注的条目（用 id 来 write）：' + NL +
                rr.hits
                  .map((h, i) => {
                    const hc = String(h.src?.chat || '');
                    const speaker = String(h.src?.speaker || '').trim();
                    if (sameScope(hc)) return `${i + 1}. id=${h.id}` + NL + `   ${String(h.text).slice(0, 60)}`;
                    return `${i + 1}. id=${h.id}` + NL
                      + `   （跨会话记录，不搬原句：${hc}${speaker ? ' · ' + speaker : ''} —— 要原文请回那个会话查）`;
                  })
                  .join(NL)
              );
            }
            case 'link': {
              const memDir = String(cfg.memory?.dir ?? '').trim();
              const shihaiDir = String(cfg.memory?.recall?.unified?.shihaiDir ?? '').trim() || (memDir ? join(memDir, 'shihai') : '');
              const store = openShihaiStore(shihaiDir);
              const r = linkPoints(store, String(args.from ?? ''), String(args.to ?? ''), String(args.basis ?? 'event'));
              if ('error' in r) return `没连上：${r.error}`;
              return `已连线（${r.basis}）。心流以后会顺着这条线多带出一个念头。`;
            }
            case 'alias': {
              const NL = String.fromCharCode(10);
              const op = String(args.op ?? 'add');
              if (op === 'list') {
                const rows = this.aliasRows();
                if (!rows.length) return '钩子目录里还没有别名。用 fish_note action=alias 加两个试试。';
                const lines = rows.map((r) => `· ${r.anchors.slice(0, 4).join(' / ')} → ${r.ids[0] ?? '-'}`);
                return `当前 ${rows.length} 条别名：${NL}${lines.join(NL)}`;
              }
              let id = String(args.entryId ?? '').trim();
              const alias = String(args.alias ?? '').trim();
              if (!id) return '给 entryId（从 fish_memory 结果里拿），我才知道这个别名挂在哪条记忆上。';
              // 2026-11-04（主人）：别名必须挂到**条目**上才查得到；给的是识海点编号（如 2S6Q）就先翻出它的出处条目
              if (!/^(e_|q_)/.test(id)) {
                const h = id.replace(/^#/, '');
                try {
                  const pts = loadPoints(String(cfg.memory?.dir ?? ''), { shihaiDir: String(cfg.memory?.recall?.unified?.shihaiDir ?? '') }).points;
                  const pt = pts.find((x) => String(x.handle) === h);
                  const prov = String(pt?.provenance ?? '');
                  const m = prov.match(/(e_\S+|q_\S+)/);
                  if (m) {
                    id = m[1];
                  } else {
                    // 没有出处条目：别名照样挂到这个识海点上，查的时候由 fish_memory 从识海点补出来
                    id = h;
                  }
                } catch {
                  return `认不出「${id}」这条：别名要挂鱼脑原话条目 id（e_/q_ 开头），或给识海点编号（我帮你翻出处的条目）。`;
                }
              }
              if (!alias) return '给 alias（别人可能怎么问），2~20 字，一句话一个说法。';
              if (alias.length < 2) return '别名太短了（至少 2 字），太短的词会误命中别的记忆。';
              if (alias.length > 20) return '别名太长（最多 20 字）—— 别名要短要准，一整句就不像"说法"了。';
              const r = this.aliasAppend(id, alias);
              if (!r.ok) return r.msg;
              return `已加别名「${alias}」→ ${id}。${NL}以后有人这么问，我就能直接把这条翻出来。${/^(e_|q_)/.test(id) ? '' : '（它没有出处条目，我会在查的时候从识海点里翻）'}`;
            }
            case 'rules': {
              const op = String(args.op ?? 'list');
              const pf = this.pendingFile();
              const list = loadPending(pf);
              if (op === 'list') return formatPendingDigest(list, 20);
              const id = String(args.id ?? '').trim();
              if (!id) return '要 adopt 或 drop 得给候选 id（先 op=list 看编号）。';
              const cand = list.find((c) => c.id === id);
              if (!cand) return `找不到候选「${id}」（先 op=list 看当前列表，可能已经处理过了）。`;
              if (op === 'drop') {
                savePending(pf, list.filter((c) => c.id !== id),{base:list});
                return `已丢弃候选「${id}」：${cand.text}`;
              }
              if (op === 'adopt') {
                const note = String(args.note ?? '').trim().replace(/[\r\n]+/g, ' ').slice(0, 120);
                const line = `- ${cand.text}${note ? ` @triggers: ${note}` : ''}`;
                const rf = this.rulesFile();
                adoptPending(pf,rf,cand,note);
                clearRulesCache();
                return `已收进铁律（memory/rules.md）：${line}。这条现在进常驻前缀了。`;
              }
              return `未知 op「${op}」（list/adopt/drop）。`;
            }
            case 'flow': {
              const memDir = String(cfg.memory?.dir ?? '').trim();
              const from = String(args.from ?? '').trim();
              if (!from) {
                if (!memDir) return '记忆目录没配，给不了入口。';
                const base = join(memDir, '..', '..', 'data', 'fishtools');
                let entry = '';
                try {
                  entry = suggestFlowEntry({
                    goals: loadGoals(join(base, 'goals.json')),
                    notes: loadLearnNotes(join(base, 'notes.json')),
                    perceiveSummary: loadSummaries(join(base, 'summaries.json')),
                  });
                } catch { entry = ''; }
                if (!entry) return '现在没有明确的心流入口（没目标缺口、没学了没用的笔记、没新感知摘要）。先记点东西再想。';
                return flowPrompt(entry);
              }
              const pts = loadPoints(memDir, { shihaiDir: String(cfg.memory?.recall?.unified?.shihaiDir ?? '') }).points;
              const r = flowFrom(pts, from);
              if ('error' in r) return `心流走不动：${r.error}`;
              return renderFlow(r);
            }
          }
        },
      });
    }

    if (cfg.enabled !== false) {
      list.push({
        name: 'fish_check',
        description: '发言前自查：check=鱼八股/事实/识海（默认）；health=体检；perceive=对话摘要；self=能力清单；now=时间；presence=主人键鼠空闲多久；watch=守夜攒下的事件 | 两次不过就别发这句',
        tags: ['read', 'mind', 'perceive', 'time'],
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['check', 'health', 'perceive', 'self', 'now', 'presence', 'watch'], description: 'check=发言前风控（默认）；health=鱼脑体检；perceive=感知摘要；self=能力清单；now=时间；presence=主人多久没动键鼠；watch=守夜攒下的、你不在时接住的事件' },
            op: { type: 'string', description: '子动作：health=health/sample/audit（默认 health）；perceive=recent/save/list（默认 recent）' },
            text: { type: 'string', description: 'action=check：准备发出去的那句话（原样贴，不要自己先改）；action=perceive op=save：概括好的 1~2 句话' },
            mode: { type: 'string', enum: ['tone', 'fact', 'shihai'], description: 'action=check：tone（默认）= 鱼八股体检；fact = 事实核对；shihai = 识海说前核对' },
            to: { type: 'string', description: 'action=check 且 mode=fact：在哪个场子说（区分亲历/听说）' },
            all: { type: 'boolean', description: 'action=health：true = 连正常项也列出来' },
            count: { type: 'number', description: 'action=health op=sample：抽多少条（默认 20）' },
            refs: { type: 'array', items: { type: 'string' }, description: 'action=perceive op=save：回指原话指针（如 fish:e_xxx）' },
          },
          required: [],
        },
        handler: async (args) => {
          const action = String(args.action ?? 'check');
          switch (action) {
            case 'check': {
              const text = String(args.text ?? '');
              const mode = String(args.mode ?? 'tone');
              if (mode === 'fact') {
                const dir = String(cfg.memory?.dir ?? '').trim();
                if (!dir) return '记忆目录没配。';
                let entries: Entry[] = [];
                try {
                  entries = loadEntries(join(dir, 'entries.jsonl'));
                } catch {
                  return '读不到记忆库（entries.jsonl），这次没法核 —— 按「我记不准」说。';
                }
                return factCheck(text, entries).message;
              }
              if (mode === 'shihai') {
                const memDir = String(cfg.memory?.dir ?? '').trim();
                const pts = loadPoints(memDir, { shihaiDir: String(cfg.memory?.recall?.unified?.shihaiDir ?? '') }).points;
                return renderCheck(checkSentence(pts, text), text);
              }
              return renderVerdict(checkSpeech(text), text.trim());
            }
            case 'health': {
              const op = String(args.op ?? 'health');
              if (op === 'sample') return this.auditSample(Number(args.count ?? 20) || 20);
              if (op === 'audit') return this.auditList();
              const r = this.healthBlock({ all: args.all === true });
              return r.text || '体检没有输出（health.ts 不可用）。';
            }
            case 'perceive': {
              const dir = String(cfg.memory?.dir ?? '').trim();
              if (!dir) return '记忆目录没配。';
              const file = join(dir, '..', '..', 'data', 'fishtools', 'summaries.json');
              const op = String(args.op ?? 'recent');
              if (op === 'list') {
                const list = loadSummaries(file);
                if (list.length === 0) return '还没有感知摘要。';
                const current = loadEntries(join(dir, 'entries.jsonl')).map(perceptEventFromEntry);
                return list.map((s) => {
                  const quality = summaryQuality(s, current);
                  return `[${s.createdAt}] [${quality.status}${quality.issues.length ? ': ' + quality.issues.join(', ') : ''}] ${s.text}${s.refs.length ? '（回指：' + s.refs.join('、') + '）' : ''}`;
                }).join('\n');
              }
              if (op === 'save') {
                const text = String(args.text ?? '').trim();
                if (!text) return 'save 要 text（概括好的 1~2 句话）。';
                if (!Array.isArray(args.refs) || !args.refs.length || args.refs.some((ref) => typeof ref !== 'string' || !ref.trim())) return 'save 要 refs：逐条提供能核对的原话回指。';
                const refs = [...new Set((args.refs as string[]).map((ref) => ref.trim()))];
                const entries = loadEntries(join(dir, 'entries.jsonl'));
                const events: PerceptEvent[] = [];
                for (const ref of refs) {
                  const matches = entries.filter((entry) => 'fish:' + entry.id === ref);
                  if (matches.length !== 1) return '来源回指缺失或不唯一：' + ref;
                  const event = perceptEventFromEntry(matches[0]);
                  if (event.evidenceKind === 'derived-summary') return '不能把派生摘要作为新的感知来源：' + ref;
                  events.push(event);
                }
                const result = appendSummary(file, createPerceptSummary(events, text));
                return (result.inserted ? '已存一条感知摘要：' : '该来源窗口已有感知摘要：') + result.summary.text;
              }
              const entries = loadEntries(join(dir, 'entries.jsonl'));
              if (entries.length === 0) return '（还没有可摘要的近期条目）';
              const recent = entries.slice(-30);
              const events: PerceptEvent[] = recent.map(perceptEventFromEntry).filter((event) => event.evidenceKind !== 'derived-summary');
              return buildSummaryPrompt(events);
            }
            case 'self': {
              try {
                const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
                const cfg = this.opts.cfg;
                let sticker = false;
                try {
                  const idx = String(cfg.sticker?.indexFile ?? '').trim();
                  sticker = !!idx && existsSync(idx) && statSync(idx).size > 0;
                } catch { sticker = false; }
                let shihai = false;
                try {
                  shihai = loadPoints(dir, { shihaiDir: String(cfg.memory?.recall?.unified?.shihaiDir ?? '') }).points.length > 0;
                } catch { shihai = false; }
                let memory = false;
                try { memory = this.memoryEntries().length > 0; } catch { memory = false; }
                let vector = false; const vectorReason = '向量检索已下线（2026-11-04 清理）';
                const caps = inventoryCapabilities({
                  vector,
                  vectorReason,
                  sticker,
                  shihai,
                  memory,
                });
                let biliLine = '';
                try {
                  const _memDir = String(this.opts.cfg.memory?.dir || '').trim();
                  const _dataDir = _memDir ? join(_memDir, '..', '..', 'data') : '';
                  const smState = JSON.parse(readFileSync(join(_dataDir, 'socialmedia', 'state.json'), 'utf8')) as { roamCounts?: Record<string, number> };
                  const nowD = new Date();
                  const today = `${nowD.getFullYear()}-${String(nowD.getMonth() + 1).padStart(2, '0')}-${String(nowD.getDate()).padStart(2, '0')}`;
                  const used = Number(smState.roamCounts?.[`${today}|bilibili`] ?? 0);
                  let maxSessions = 4;
                  try {
                    const ccfg = JSON.parse(readFileSync(join(_dataDir, '..', 'config.json'), 'utf8')) as { worlds?: { socialmedia?: { roaming?: { maxDailySessions?: number } } } };
                    maxSessions = Number(ccfg.worlds?.socialmedia?.roaming?.maxDailySessions ?? 4) || 4;
                  } catch { /* 读不到配置用默认 4 */ }
                  biliLine = `  B站｜闲逛 ${used}/${maxSessions} 会话（看视频不限，走 browser_video）`;
                } catch { biliLine = ''; }
                return renderCapabilitiesShort(caps) + (biliLine ? String.fromCharCode(10) + biliLine : '');
              } catch (err) {
                return `盘自己的能力出错了：${(err as Error)?.message || err}`;
              }
            }
            case 'now': {
              // 2026-11-05 接线：面板「小道具 · 现在几点 › 启用这组」以前是假开关（代码只读 timeZone）。
              if (cfg.clock?.enabled === false) {
                return '时间替身关着（面板 › 小道具 · 现在几点 › 启用这组）。要看时间得先让主人打开。';
              }
              return nowLine(String(cfg.clock?.timeZone ?? '').trim() || SYSTEM_TZ);
            }
            case 'presence': {
              return this.presenceReport();
            }
            case 'watch': {
              return this.watchReport();
            }
            default:
              return `未知 action「${action}」（check/health/perceive/self/now/presence）。`;
          }
        },
      });
    }

    if (cfg.enabled !== false && mods.want) {
      list.push({
        name: 'fish_want',
        description: '意愿：want=想做什么+强度；goal=要做什么+缺口 | 缺谁、缺强度就问，别猜',
        tags: ['mind', 'motivation', 'goal'],
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['want', 'goal'], description: 'want=动机账（默认）；goal=目标簿' },
            op: { type: 'string', description: '子动作：want=add/list/done/drop（默认 list）；goal=add/gap/mark/list（默认 list）' },
            text: { type: 'string', description: '想做什么（want op=add）/ 目标内容（goal op=add）/ 缺口内容（goal op=gap）' },
            why: { type: 'string', description: '为什么想（want op=add）' },
            about: { type: 'string', description: '关于谁/什么（want op=add 可选）' },
            intensity: { type: 'number', description: '强度 0~1，多想做（want op=add 默认 0.5）' },
            dueAt: { type: 'string', description: '到点时间 ISO（want op=add 可选）' },
            id: { type: 'string', description: '条目 id（want op=done/drop、goal op=gap/mark 用，先 op=list 拿）' },
            outcome: { type: 'string', description: '了结结果（want op=done）/ 完成结果（goal op=mark done）' },
            kind: { type: 'string', enum: ['skill', 'info', 'tool', 'people', 'other'], description: '缺口类型（goal op=gap）：技能/信息/工具/人/其它' },
            status: { type: 'string', enum: ['doing', 'done', 'dropped'], description: '新状态（goal op=mark）' },
          },
          required: [],
        },
        handler: async (args) => {
          const action = String(args.action ?? 'want');
          switch (action) {
            case 'want': {
              const dir = String(cfg.memory?.dir ?? '').trim();
              if (!dir) return '记忆目录没配，动机账记不了。';
              const file = join(dir, '..', '..', 'data', 'fishtools', 'mind.json');
              const items = loadMind(file);
              const op = String(args.op ?? 'list');
              if (op === 'add') {
                const text = String(args.text ?? '').trim();
                if (!text) return '想做什么要说清楚（text）。';
                const r = addWant(items, { text, why: String(args.why ?? '').trim(), about: args.about as string | undefined, intensity: args.intensity as number | undefined, dueAt: args.dueAt as string | undefined });
                saveMind(file, r.items);
                this.addCycleScore(4);
                return r.message;
              }
              if (op === 'done') {
                const id = String(args.id ?? '').trim();
                if (!id) return 'done 要 id（先 op=list 拿）。';
                const r = doneMind(items, id, args.outcome as string | undefined);
                saveMind(file, r.items);
                return r.message;
              }
              if (op === 'drop') {
                const id = String(args.id ?? '').trim();
                if (!id) return 'drop 要 id（先 op=list 拿）。';
                const r = dropMind(items, id);
                saveMind(file, r.items);
                return r.message;
              }
              return listMind(items);
            }
            case 'goal': {
              const dir = String(cfg.memory?.dir ?? '').trim();
              if (!dir) return '记忆目录没配，目标簿记不了。';
              const file = join(dir, '..', '..', 'data', 'fishtools', 'goals.json');
              const goals = loadGoals(file);
              const op = String(args.op ?? 'list');
              if (op === 'add') {
                const text = String(args.text ?? '').trim();
                if (!text) return '目标要说清楚（text）。';
                const r = addGoal(goals, { text });
                saveGoals(file, r.goals);
                return r.message;
              }
              if (op === 'gap') {
                const id = String(args.id ?? '').trim();
                const text = String(args.text ?? '').trim();
                if (!id || !text) return 'gap 要 id + text（缺什么）。';
                const r = addGap(goals, id, { kind: (args.kind as GapKind) ?? 'other', text });
                saveGoals(file, r.goals);
                return r.message;
              }
              if (op === 'mark') {
                const id = String(args.id ?? '').trim();
                if (!id) return 'mark 要 id（先 op=list 拿）。';
                const r = markGoal(goals, id, (args.status as 'doing' | 'done' | 'dropped') ?? 'done', args.outcome as string | undefined);
                saveGoals(file, r.goals);
                return r.message;
              }
              return listGoals(goals);
            }
            default:
              return `未知 action「${action}」（want/goal）。`;
          }
        },
      });
    }

    if (cfg.enabled !== false && mods.shihai && cfg.memory?.recall?.enabled !== false) {
      list.push({
        name: 'fish_shihai',
        description: '识海运维：mood 补情绪；guard 写点前体检；link 指针对齐；mend 孤点建议；draft 挖草稿；seen 见闻；experience 查经历；affinity 交情分 | mend/draft/guard 只读，不写任何东西',
        tags: ['memory', 'write', 'read', 'mind', 'affinity'],
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['mood', 'guard', 'link', 'mend', 'draft', 'seen', 'experience', 'affinity'], description: '分发到哪个功能（默认 mend）' },
            op: { type: 'string', description: '子动作：seen=write/list/search/stats/bypointer；link=link/scan/backfill；experience=search/stats；guard=scan（可选）' },
            ref: { type: 'string', description: 'mood=要补的点(#句柄或 id)；seen=链接 / BV 号 / 帖子 id / 图片路径' },
            mood: { type: 'string', description: 'action=mood 时要补的情绪，只能是：' + MOODS.join('/') },
            reason: { type: 'string', description: 'action=mood 可选：为什么补（一句话，一起记下）' },
            text: { type: 'string', description: 'action=guard：准备写进识海点的正文' },
            provenance: { type: 'string', description: 'action=guard：准备写的 provenance（fish:e_xxx 纯字符串）' },
            aliases: { type: 'array', items: { type: 'string' }, description: 'action=guard：准备写的别名（查重）' },
            entryId: { type: 'string', description: 'action=link：鱼脑条目 id（从 fish_memory 结果拿）' },
            point: { type: 'string', description: 'action=link 可选：识海点 #句柄 或 id，传了回填 fish:<id> 进 recollect' },
            shihaiText: { type: 'string', description: 'action=link：识海点正文（可空，判同一件事）' },
            note: { type: 'string', description: 'action=link 可选：你的说明，记在映射表' },
            dryRun: { type: 'boolean', description: 'action=link op=scan/backfill：只统计不落盘' },
            minScore: { type: 'number', description: 'link op=backfill 门槛（3-gram 重合数，默认5）；draft 门槛（默认0.5）' },
            mode: { type: 'string', enum: ['links', 'pointers'], description: 'action=mend：links=孤点连线建议(默认)；pointers=缺指针补挂建议' },
            limit: { type: 'integer', description: 'draft=要几条草稿(1~20 默认6)；experience=最多返回几条(1~200 默认40)' },
            source: { type: 'string', description: 'seen op=write/list 的来源：qq/starpost/bilibili/douyin/browser/terrarium/desktop' },
            what: { type: 'string', description: 'seen op=write：一句话说看见了什么' },
            mine: { type: 'string', description: 'seen op=write：你当下那句反应原话' },
            pointer: { type: 'string', description: 'seen op=write 可选：识海指针 fish:<id>（先 fish_shihai action=link 拿）' },
            day: { type: 'string', description: 'seen op=list / experience：只看某天 YYYY-MM-DD' },
            q: { type: 'string', description: 'seen op=search / experience：关键词' },
            kind: { type: 'string', enum: ['action', 'touch', 'watch', 'game', 'seen'], description: 'experience：类型（动作/被戳/看视频/牌局/见闻）' },
            qq: { type: 'string', description: 'action=affinity：对方 QQ 号' },
          },
          required: [],
        },
        handler: async (args) => {
          const action = String(args.action ?? 'mend');
          const memDir = String(cfg.memory?.dir ?? '').trim();
          const NL = String.fromCharCode(10);
          switch (action) {
            case 'mood': {
              if (!memDir) return '记忆目录没配。';
              const ref = String(args.ref ?? '').trim();
              const mood = String(args.mood ?? '').trim();
              if (!MOODS.includes(mood as never)) {
                return `情绪只能是：${MOODS.join('/')}（收到「${mood}」）。`;
              }
              const store = openShihaiStore(
                String(cfg.memory?.recall?.unified?.shihaiDir ?? '') || join(memDir, 'shihai'),
              );
              const r = setMoodByRef(store, ref, mood, selfLabel(), String(args.reason ?? '').trim() || undefined);
              if ('error' in r) return `没补上：${r.error}`;
              return `已补标 #${r.handle}「${r.gist}」的情绪为「${mood}」。只改了这一格——正文/感受/念头/出处都没动；这次补标记在这条点的 moodAfter 里（谁补的、什么时候补的都能查）。`;
            }
            case 'guard': {
              if (String(args.op ?? '') === 'scan' || args.text === undefined) {
                const g = this.shihaiGuard();
                return `识海 ${g.points.length} 点：正文污染 ${g.textPolluted.length} · prov 污染 ${g.provPolluted.length}`
                  + ` · prov 缺失 ${g.provMissing.length} · 别名冲突 ${g.aliasConflicts.length} 组`
                  + (g.aliasConflicts.length ? `${NL}冲突：${g.aliasConflicts.map((c) => `「${c.alias}」${c.ids.join('/')}`).join('；')}` : '')
                  + `${NL}（识海正文不可改，我们只报不修；清理版摘要走 tools/shihai-repair.mjs）`;
              }
              const r = this.shihaiCheckText({
                text: String(args.text ?? ''),
                provenance: String(args.provenance ?? ''),
                aliases: Array.isArray(args.aliases) ? (args.aliases as unknown[]).map(String) : [],
              });
              if (r.ok) return `✅ ${r.hint}`;
              return `⛔ ${r.problems.slice(0, 2).join(`${NL}⛔ `)}${NL}${r.hint}`;
            }
            case 'link': {
              if (String(args.op ?? '') === 'scan') {
                const r = this.shihaiScan({ apply: args.dryRun !== true });
                return `识海 ${r.points} 个点 / ${r.journals.length} 份 journal，抓到 ${r.pointers} 个鱼脑指针 —— `
                  + `${args.dryRun === true ? '将新增' : '新增'} ${r.added} 条映射，跳过 ${r.skipped} 条（已在表里）。`
                  + (r.missing.length ? `${NL}另外 ${r.missing.length} 个指针在我们库里找不到（没造）：${r.missing.slice(0, 3).join(' / ')}` : '')
                  + `${NL}映射表现在 ${this.shihaiMapCount()} 条。`;
              }
              if (String(args.op ?? '') === 'backfill') {
                if (!memDir) return '记忆目录没配，补不了。';
                const shihaiDir = String(cfg.memory?.recall?.unified?.shihaiDir ?? '').trim() || join(memDir, 'shihai');
                const rawMin = Number(args.minScore);
                const threshold = Number.isFinite(rawMin) && rawMin > 0 ? rawMin : 5;
                const dryRun = args.dryRun === true;
                const pts = loadPoints(memDir, { shihaiDir: String(cfg.memory?.recall?.unified?.shihaiDir ?? '') }).points;
                const entries = loadEntries(join(memDir, 'entries.jsonl'));
                const sugg = suggestPointers(pts, entries);
                const needPtr = pts.filter((p) => (p?.pointers?.length ?? 0) === 0 && !/fish:/i.test(String(p?.provenance ?? '')));
                const store = openShihaiStore(shihaiDir);
                const appliedList: string[] = [];
                const skippedLow: string[] = [];
                const skippedNone: string[] = [];
                let applied = 0;
                const suggPoints = new Set(sugg.map((s) => s.point));
                for (const p of needPtr) {
                  if (!suggPoints.has(String(p?.handle ?? ''))) {
                    skippedNone.push(`#${String(p?.handle ?? '')}「${String(p?.gist ?? p?.text ?? '').slice(0, 20)}」`);
                  }
                }
                for (const s of sugg) {
                  const top = s.candidates[0];
                  if (!top) { skippedNone.push(`#${s.point}「${s.gist}」`); continue; }
                  if (top.score < threshold) {
                    skippedLow.push(`#${s.point}「${s.gist}」最高 ${top.score} 分 → ${top.entryId}「${top.text}」`);
                    continue;
                  }
                  if (!store) { skippedNone.push(`#${s.point}「${s.gist}」（识海 store 打不开）`); continue; }
                  const ap = appendPointer(store, s.point, 'fish:' + top.entryId);
                  if ('error' in ap) { skippedNone.push(`#${s.point}「${s.gist}」（${ap.error}）`); continue; }
                  if (ap.already) continue;
                  appliedList.push(`#${s.point} → ${top.entryId}（${top.score} 分）`);
                  if (!dryRun) applied += 1;
                }
                const lines: string[] = [];
                lines.push(dryRun ? '【backfill 试算（未写盘）】' : '【backfill 结果】');
                lines.push(`缺指针的点 ${needPtr.length} 个；有候选的 ${sugg.length} 个；门槛 ${threshold} 分。`);
                lines.push(dryRun ? `达到门槛、将挂 ${appliedList.length} 条。` : `达到门槛、已挂 ${applied} 条。`);
                if (appliedList.length) lines.push(`挂上：${appliedList.join('；')}`);
                if (skippedLow.length) lines.push(`低于门槛跳过（${skippedLow.length}，可抽查，宁可不挂别错挂）：${skippedLow.join('；')}`);
                if (skippedNone.length) lines.push(`无候选/失败跳过（${skippedNone.length}）：${skippedNone.join('；')}`);
                return lines.join(NL);
              }
              const id = String(args.entryId ?? '').trim();
              if (!id) return '给我 entryId（鱼脑条目 id），或者用 op=scan 让我自己去识海同步。';
              const r = this.shihaiLink(id, String(args.shihaiText ?? ''), String(args.note ?? ''));
              const point = String(args.point ?? '').trim();
              const gotPointer = r.ok || r.reason === 'same-fingerprint' || r.reason === 'similar-text';
              if (point && gotPointer && r.pointer) {
                const shihaiDir = String(cfg.memory?.recall?.unified?.shihaiDir ?? '').trim() || (memDir ? join(memDir, 'shihai') : '');
                const store = openShihaiStore(shihaiDir);
                const ap = appendPointer(store, point, r.pointer);
                if ('error' in ap) {
                  return `回填识海点失败：${ap.error}。${NL}`
                    + 'point 要给识海点的 #句柄 或 id（不是鱼脑条目 id）。';
                }
                const mapNote = r.ok
                  ? `映射表新增 1 条（现有 ${r.count} 条）。`
                  : `这条在映射表里已经挂过（${r.reason}），没重复加，现有 ${r.count} 条。`;
                if (ap.already) {
                  return `指针 ${r.pointer} 已经在识海点 #${ap.handle} 里了，没重复追加。${NL}${mapNote}`;
                }
                return `已把指针 ${r.pointer} 回填进识海点 #${ap.handle} 的回忆（recollect）。${NL}`
                  + `${mapNote}${NL}体检「点挂着鱼脑指针」的计数会真变。`;
              }
              if (!r.ok && r.reason === 'same-fingerprint') {
                return `这条已经挂过识海了（指针 ${r.pointer}），不用再挂一次。${NL}`
                  + `映射表现在 ${r.count} 条 —— 同一件事不用各写一遍。`;
              }
              if (!r.ok && r.reason === 'similar-text') {
                return `这段识海正文跟已挂过的 ${r.pointer} 基本是同一件事（相似度 ≥0.8），不用再挂一次。${NL}`
                  + `映射表现在 ${r.count} 条。`;
              }
              if (!r.ok) {
                return `没记上（${r.reason || '未知原因'}），映射表现在 ${r.count} 条。换一条记忆再试。`;
              }
              return `已记下指针 ${r.pointer}（映射表现在 ${r.count} 条）。${NL}`
                + '这条识海点若已存在，把它的 #句柄 用 point 传进来即可回填；只建映射不回填的话体检计数不变。';
            }
            case 'mend': {
              try {
                if (!memDir) return '记忆目录没配。';
                const pts = loadPoints(memDir, { shihaiDir: String(cfg.memory?.recall?.unified?.shihaiDir ?? '') }).points;
                if (args?.mode === 'pointers') {
                  const entries = this.memoryEntries();
                  return renderPointerSuggest(suggestPointers(pts, entries));
                }
                return renderLinkSuggest(suggestLinks(pts));
              } catch (err) {
                return `补修建议出错了：${(err as Error)?.message || err}`;
              }
            }
            case 'draft': {
              try {
                if (!memDir) return '记忆目录没配，挖不了。';
                const entries = this.memoryEntries();
                const emoRaw = sidecarById(join(memDir, 'emotions.jsonl'));
                const emotions = new Map<string, { valence: number; arousal: number }>();
                for (const [id, r] of emoRaw) {
                  emotions.set(id, { valence: Number(r.valence ?? 0), arousal: Number(r.arousal ?? 0) });
                }
                const provRaw = sidecarById(join(memDir, 'provenance.jsonl'));
                const prov = new Map<string, string>();
                for (const [id, r] of provRaw) prov.set(id, String(r.kind ?? ''));
                const linked = new Set<string>();
                const linkedFps = new Set<string>();
                for (const r of readSidecar(join(memDir, 'shihai-map.jsonl'))) {
                  if (r.fishEntryId) linked.add(String(r.fishEntryId));
                  if (r.fp) linkedFps.add(String(r.fp));
                }
                const drafts = seedDrafts(entries, {
                  emotions,
                  prov: prov as Map<string, never>,
                  alreadyLinked: linked,
                  alreadyFps: linkedFps,
                  limit: Math.max(1, Math.min(20, Number(args.limit ?? 6))),
                  minScore: Number(args.minScore ?? 0.5),
                });
                return renderDrafts(drafts);
              } catch (err) {
                return `挖草稿出错了（不影响别的功能）：${(err as Error)?.message || err}`;
              }
            }
            case 'seen': {
              if (!memDir) return '记忆目录没配。';
              // 2026-11-10（89dd 评估 §7.3 ①）：见闻回执只在主人这一侧展开正文/反应/出处；
              // 群和别人的私聊里只报条数+来源（见 renderSeen 注释）。判据拿不准一律当「不是主人这一侧」。
              const seenOpts = { ownerSide: this.currentIsOwnerSide() };
              const act = String(args.op ?? 'write');
              if (act === 'list') {
                return renderSeen(listSeen(memDir, { source: args.source as string | undefined, day: args.day as string | undefined }), '见闻', seenOpts);
              }
              if (act === 'search') {
                const q = String(args.q ?? '').trim();
                if (!q) return 'search 要 q（关键词）。';
                return renderSeen(searchSeen(memDir, q), `按「${q}」搜`, seenOpts);
              }
              if (act === 'bypointer') {
                const ptr = String(args.pointer ?? '').trim();
                if (!ptr) return 'bypointer 要 pointer（fish:<id> 或 #短码）。';
                return renderSeen(seenByPointer(memDir, ptr), `挂了指针 ${ptr} 的见闻`, seenOpts);
              }
              if (act === 'stats') {
                const st = seenStats(memDir);
                const parts = Object.entries(st.bySource).map(([s, n]) => `${s} ${n}`);
                return `见闻共 ${st.total} 条，按来源：${parts.join(' / ')}。`;
              }
              const r = appendSeen(memDir, {
                ts: new Date().toISOString(),
                source: String(args.source ?? 'browser'),
                ref: String(args.ref ?? '').trim(),
                what: String(args.what ?? '').trim(),
                mine: String(args.mine ?? '').trim(),
                pointer: args.pointer as string | undefined,
              });
              if (!r.ok) return `没记上：${r.error}`;
              return '已记一笔见闻。以后 fish_shihai action=seen op=search 能查到；识海节拍提醒也会扫到这里。';
            }
            case 'experience': {
              const act = String(args.op ?? 'search');
              if (act === 'stats') {
                const st = experienceStats(memDir);
                return `经历总量 ${st.total} 条（${st.days} 天，${String(st.first ?? '').slice(0, 10)} → ${String(st.last ?? '').slice(0, 10)}）
` +
                  Object.entries(st.byKind).map(([k2, v]) => `  ${k2}: ${v}`).join('\n');
              }
              const rows = searchExperiences(memDir, {
                q: String(args.q ?? ''),
                kind: String(args.kind ?? ''),
                day: String(args.day ?? ''),
                limit: Number(args.limit ?? 40),
              });
              return `共 ${rows.length} 条（按时间倒序）：
${formatExperiences(rows)}`;
            }
            case 'affinity': {
              if (!memDir) return '记忆目录没配，交情记不了。';
              const file = join(memDir, '..', '..', 'data', 'humanlike', 'affinity.json');
              const state = loadAffinity(file);
              const acfg = { ...DEFAULT_AFFINITY_CONFIG, ...(cfg.affinity ?? {}) };
              const r = handleAffinityGet(state, acfg, args as AffinityGetArgs);
              saveAffinity(file, state);
              return r;
            }
            default:
              return `不认识 action「${action}」。可选：${['mood', 'guard', 'link', 'mend', 'draft', 'seen', 'experience', 'affinity'].join('/')}。`;
          }
        },
      });
    }

    if (cfg.enabled !== false && mods.life) {
      const tcfg = { ...TOGETHER_DEFAULTS, ...(cfg.together ?? {}) };
      list.push({
        name: 'fish_life',
        description: '作息与共同经历：day_now/day_recall 看食时日账；life_now 看旧短期状态；life_set 改在做什么；life_event 记小事；together_recall 查话头；together_note 记事；together_thread 开话头；together_resolve 结话头 | who 必填对方 QQ 号，别人的不记',
        tags: ['read', 'write'],
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['day_now', 'day_recall', 'life_now', 'life_set', 'life_event', 'together_recall', 'together_note', 'together_thread', 'together_resolve'], description: '分发到哪个功能（默认 day_now）' },
            date: { type: 'string', description: 'day_recall：目标日期，YYYY-MM-DD，默认今天' },
            detail: { type: 'boolean', description: 'life_now：true 时额外回「最近心境原文 + 最近记下的几件事」' },
            activity: { type: 'string', description: 'life_set：一句话，例如「在煮东西，快好了」' },
            text: { type: 'string', description: 'life_event=一句话小事；together_note=这件事本身(≤200字)；together_thread=要接的是什么(≤200字)' },
            limit: { type: 'integer', minimum: 1, maximum: 50, description: 'together_recall：每类最多返回几条，默认 10' },
            who: { type: 'string', description: 'together_recall=只查这个人(QQ号)；together_note=记在谁身上(填 favoredKey 的 QQ 号)' },
            kind: { type: 'string', enum: ['session', 'said', 'first', 'open'], description: 'together_note：session=一起做了点什么；said=他跟你说了件要紧的；first=第一次；open=为某话头留的(配 threadId)。缺省 session' },
            threadId: { type: 'string', description: 'together_note：这条属于哪个话头(fish_life(action="together_thread") 给的 id)' },
            followAfterHours: { type: 'number', minimum: 0, maximum: 1440, description: 'together_thread：过多少小时后标记到点，缺省不设时间' },
            id: { type: 'string', description: 'together_resolve：话头 id(形如 t3)，不填只列出悬着的' },
            outcome: { type: 'string', description: 'together_resolve：后来怎么了，一句话' },
          },
          required: [],
        },
        handler: async (args) => {
          const action = String(args.action ?? 'day_now');
          const dir = String(cfg.memory?.dir ?? '').trim();
          switch (action) {
            case 'day_now': {
              if (!dir) return '记忆目录没配，食时日账不可用。';
              try {
                const day = feastDateNow();
                return renderFeastDay(readFeastDay(dir, day), args.detail === true);
              } catch (err) { return `食时日账读取失败：${(err as Error).message}`; }
            }
            case 'day_recall': {
              if (!dir) return '记忆目录没配，食时日账不可用。';
              const requested = String(args.date ?? '').trim();
              const day = requested || feastDateNow();
              try { return renderFeastDay(readFeastDay(dir, day), args.detail === true); }
              catch (err) { return `食时日账读取失败：${(err as Error).message}`; }
            }
            case 'life_now': {
              if (!dir) return '记忆目录没配，作息记不了。';
              const file = join(dir, '..', '..', 'data', 'humanlike', 'life.json');
              const state = loadLife(file);
              const lctx: LifeContext = { cfg: cfg.life ?? {} };
              const r = fishLifeNow(state, lctx, { detail: args.detail === true });
              saveLife(file, state);
              return r;
            }
            case 'life_set': {
              if (!dir) return '记忆目录没配，作息记不了。';
              const file = join(dir, '..', '..', 'data', 'humanlike', 'life.json');
              const state = loadLife(file);
              const lctx: LifeContext = { cfg: cfg.life ?? {} };
              const r = fishLifeSet(state, { activity: args.activity }, lctx);
              saveLife(file, state);
              return r;
            }
            case 'life_event': {
              if (!dir) return '记忆目录没配，作息记不了。';
              const file = join(dir, '..', '..', 'data', 'humanlike', 'life.json');
              const state = loadLife(file);
              const lctx: LifeContext = { cfg: cfg.life ?? {} };
              const r = fishLifeEvent(state, { text: args.text }, lctx);
              saveLife(file, state);
              return r;
            }
            case 'together_recall': {
              if (!dir) return '记忆目录没配，话头记不了。';
              const file = join(dir, '..', '..', 'data', 'humanlike', 'together.json');
              const state = loadTogether(file);
              const r = fishTogetherRecall(args as RecallArgs, state, tcfg);
              saveTogether(file, state);
              return r;
            }
            case 'together_note': {
              if (!dir) return '记忆目录没配，话头记不了。';
              const file = join(dir, '..', '..', 'data', 'humanlike', 'together.json');
              const state = loadTogether(file);
              const r = fishTogetherNote(args as NoteArgs, state, tcfg);
              saveTogether(file, state);
              return r;
            }
            case 'together_thread': {
              if (!dir) return '记忆目录没配，话头记不了。';
              const file = join(dir, '..', '..', 'data', 'humanlike', 'together.json');
              const state = loadTogether(file);
              const r = fishTogetherThread(args as ThreadArgs, state, tcfg);
              saveTogether(file, state);
              return r;
            }
            case 'together_resolve': {
              if (!dir) return '记忆目录没配，话头记不了。';
              const file = join(dir, '..', '..', 'data', 'humanlike', 'together.json');
              const state = loadTogether(file);
              const r = fishTogetherResolve(args as ResolveArgs, state, tcfg);
              saveTogether(file, state);
              return r;
            }
            default:
              return `不认识 action「${action}」。可选：${['life_now', 'life_set', 'life_event', 'together_recall', 'together_note', 'together_thread', 'together_resolve'].join('/')}。`;
          }
        },
      });
    }
    return list;
  }

  /**
   * 索引里剔除「文件其实不在盘上」的条目。
   * 为什么要这层：2026-10-27 发现 292 条索引里只有 21 个文件存在（其余不知被谁清了），
   * 之前列表照抄索引 → 她按文件名去看必然 ENOENT。列表只报真实存在的，另附缺失数量。
   */
  private async liveEntries(): Promise<Array<{ entry: Record<string, unknown>; file: string }>> {
    const all = await loadIndex(this.opts.cfg.sticker.indexFile).catch(() => []);
    const live: Array<{ entry: Record<string, unknown>; file: string }> = [];
    let missing = 0;
    for (const e of all) {
      const f = String((e as { file?: string }).file ?? '');
      if (!f) continue;
      if (existsSync(join(this.opts.cfg.sticker.emojiDir, f))) live.push({ entry: e as unknown as Record<string, unknown>, file: f });
      else missing += 1;
    }
    (this as unknown as { _missingFiles: number })._missingFiles = missing;
    return live;
  }

  /**
   * 从归档里按 sha256 找回同一张图的标注。
   * 归档 = `<index>.dead.json`（StickerStore 启动自检会写），或我手动 prune 出的 sticker-index-dead.json。
   * 找不到就 found:false —— 调用方据此决定要不要用默认值。
   */
  private async restoreFromArchive(hash: string): Promise<{
    found: boolean; emotion: string; label: string; usage: string; tag: string; summary: string;
  }> {
    const empty = { found: false, emotion: '', label: '', usage: '', tag: '', summary: '' };
    const files = [
      `${this.opts.cfg.sticker.indexFile}.dead.json`,
      join(dirname(this.opts.cfg.sticker.indexFile), 'sticker-index-dead.json'),
    ];
    for (const file of files) {
      try {
        const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, Record<string, unknown>>;
        const hit = Object.values(raw).find((v) => v && v.hash === hash);
        if (!hit) continue;
        return {
          found: true,
          emotion: String(hit.emotion ?? ''),
          label: String(hit.label ?? ''),
          usage: String(hit.usage ?? ''),
          tag: String(hit.tag ?? ''),
          summary: String(hit.summary ?? ''),
        };
      } catch {
        /* 文件不存在或坏掉：试下一个 */
      }
    }
    return empty;
  }

  /** 「看过哪些」的持久化（放在 sticker 索引旁边，重启不丢）。 */
  private viewedPath(): string {
    return join(dirname(this.opts.cfg.sticker.indexFile), 'fishtools-viewed.json');
  }

  private async loadViewed(): Promise<Set<string>> {
    try {
      const raw = await readFile(this.viewedPath(), 'utf8');
      const arr = JSON.parse(raw) as unknown;
      return new Set(Array.isArray(arr) ? arr.map(String) : []);
    } catch {
      return new Set();
    }
  }

  private async markViewed(file: string): Promise<void> {
    const set = await this.loadViewed();
    set.add(file);
    try {
      await writeFile(this.viewedPath(), JSON.stringify([...set]), 'utf8');
    } catch {
      /* 记不下就算了，不影响看图 */
    }
  }

  /** entries.jsonl 路径（跟归档目录同根）。 */
  private entriesFile(): string {
    return join(String(this.opts.cfg.memory?.dir ?? ''), 'entries.jsonl');
  }

  /** 索引按实际条目池内容复用；内容变化时同步重建，避免新池配旧索引。 */
  private entriesVersion(): string {
    const parts: string[] = [];
    try {
      const st = statSync(this.entriesFile());
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push('0:0');
    }
    const d = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (d) {
      for (const f of ['propositions.jsonl', 'l2b-props.jsonl', 'media.jsonl', 'visual.jsonl']) {
        try {
          parts.push(`${f}:${statSync(join(d, f)).mtimeMs}`);
        } catch {
          /* 文件还没生成 */
        }
      }
    }
    return parts.join('|');
  }

  private buildIndexAndWarn(entries: Entry[]): SearchIndex {
    const t0 = Date.now();
    const index = buildSearchIndex(entries);
    const idxMs = Date.now() - t0;
    this.idxLastBuildMs = idxMs;
    if (
      indexOverBudget(idxMs, this.opts.cfg.memory?.capacity) &&
      Date.now() - this.lastIndexWarnAt > 10 * 60 * 1000
    ) {
      this.lastIndexWarnAt = Date.now();
      this.host?.log.warn(
        `[fishtools] 建索引 ${idxMs}ms 超预算（${entries.length} 条）：为保持快照一致性，本次同步重建；性能优化待验收`
      );
    }
    return index;
  }

  /** 拿索引：能复用就复用；能给旧的就在后台重建；实在没有才同步建。 */
  /**
   * 入库前把向量算掉（2026-11-03 23:4x 主人硬要求：不许"先写进去、事后补"）。
   * 逐条本地 bge-m3 嵌入；算不出来的条目**不写库**，进待补队列等下一轮重试。
   */

  private indexFor(entries: Entry[], opts: { fresh?: boolean } = {}): SearchIndex {
    // The index belongs to this exact pool, including filters and derived entries.
    // File metadata and row count cannot identify its contents.
    const lexical = entries.filter(e => !e.invalid && !e.hidden);
    const version = createHash('sha256').update(JSON.stringify(lexical.map(e =>
      [e.id, e.text, e.tags ?? [], e.src?.chat ?? '']
    ))).digest('hex');
    const hit = this.idxCache;
    if (hit && hit.version === version) {
      // BM25/graph depend only on lexical fields; ranking still reads current rows.
      const index = hit.index;
      index.byId = new Map(lexical.map(e => [e.id, e]));
      this.idxCache = { version, index, entries };
      return index;
    }
    const index = this.buildIndexAndWarn(entries);
    this.idxCache = { version, index, entries };
    return index;
  }

  /** Configuration and in-memory aliases are inputs to visibility, never authority. */
  private recallPolicyRevision(): string {
    return createHash('sha256').update(JSON.stringify({
      memory: this.opts.cfg.memory ?? {},
      brain: this.opts.cfg.brain ?? {},
      aliases: this.chatAlias ? [...this.chatAlias.entries()].sort(([a], [b]) => a.localeCompare(b)) : [],
      inferredOwner: this.ownerQqCache?.qq ?? '',
    })).digest('hex');
  }

  private recallDataRevision(): string {
    return memoryDataRevision(String(this.opts.cfg.memory?.dir ?? ''), this.opts.cfg.memory?.notes?.enabled !== false);
  }

  private memoryEntries() {
    const file = this.entriesFile();
    if (!existsSync(file)) return [];
    let mtime = 0;
    try {
      mtime = statSync(file).mtimeMs;
    } catch {
      return [];
    }
    // W11（2026-10-29）：命题文件的 mtime 必须进缓存键，否则新产出的命题永远读不到
    // （entries.jsonl 没变 → 走缓存 → 命题层被跳过）。
    let pm = 0;
    {
      const d = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (d) {
        for (const f of ['propositions.jsonl', 'l2b-props.jsonl', 'media.jsonl', 'visual.jsonl']) {
          try {
            pm += statSync(join(d, f)).mtimeMs;
          } catch {
            /* 文件还没生成 */
          }
        }
      }
    }
    // COO-DATA-001：修订侧车比 mtime 可信；外部进程提交后也会立即被这里发现。
    const rev = this.recallDataRevision();
    const policy = this.recallPolicyRevision();
    const c = this.memoryCache;
    if (c && c.mtime === mtime + pm && c.rev === rev && c.policy === policy && Date.now() - c.at < 600000) return c.entries;
    const entries = loadEntries(file);
    // 2026-10-28 P0：hits/lastHitAt 以前是死字段（全库零写回点），晋升和时相衰减都没数据。
    // 现在写回走 memory/entries.hits.jsonl 台账，读时折叠（max 语义，幂等、不和 saveEntries 双计）。
    try {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (dir) foldHits(entries, loadHits(dir));
    } catch {
      /* 台账坏了不影响召回 */
    }
    // W11（2026-10-29）：L2 命题进检索。
    // 此前 69 条 L2a + 145 条 L2b 只写不读 —— world.ts 里 grep "propositions" 是空的，
    // 等于整层白做（41 号报告核实）。这里转成 Entry 形状一起参与同一套检索与隐私闸，
    // **只读、不写回 entries.jsonl**（写回会破坏 id 稳定性，PITFALLS C1）。
    try {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (dir && this.opts.cfg.memory?.props?.enabled !== false) {
        // 2026-11-10（W13 假场子闸）：chatKey 归一不出真实场子的 L2a 不进池（`on` 默认）。
        // `shadow` 只统计不丢 —— 部署第一步用它核对会丢多少条，`off` 回滚。
        const strict = this.opts.cfg.memory?.props?.scopeStrict;
        const props = loadPropositionEntries(dir, this.ownerQq(), { scopeStrict: strict });
        if (props.length) {
          entries.push(...props);
          this.lastPropCount = props.length;
        }
        const audit = propositionScopeAudit();
        if (audit && audit.mode !== 'off') {
          const line =
            `命题场子闸(${audit.mode})：L2a 真=${audit.l2a.real} 假=${audit.l2a.fake}` +
            ` / L2b 真=${audit.l2b.real} 假=${audit.l2b.fake} / 进池=${props.length}`;
          this.lastPropScope = line;
          this.host?.log.info(line);
        }
        // 鱼脑 ③：看过的视频也是记忆（browser.video.scene 采样 → 聚合 → 一条「看过什么」）
        if (this.opts.cfg.brain?.media?.enabled !== false) {
          const media = loadMediaEntries(join(dir, 'media.jsonl'));
          if (media.length) entries.push(...media);
        }
      }
    } catch (err) {
      this.host?.log.warn(`命题层加载失败（不影响 L1 召回）：${(err as Error).message}`);
    }
    // 视觉记忆（2026-10-29）：看过的表情包 / 图片也进检索池。
    // 独立于上面的 props 开关 —— 上次教训：媒体记忆被塞在 `if (props.enabled)` 里面，关命题层会连它一起关。
    try {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (dir && this.opts.cfg.memory?.visual?.enabled !== false) {
        const vis = visualToEntries(loadVisual(visualFile(dir)));
        if (vis.length) entries.push(...vis);
        this.lastVisualCount = vis.length;
      }
    } catch (err) {
      this.host?.log.warn(`视觉记忆加载失败（不影响其它召回）：${(err as Error).message}`);
    }
    // 笔记本（2026-10-29 按桌宠实测）：她手写的 PARTNER.md / rules.md / knowledge / handoffs
    // 原来"检索完全看不到，等于白写"。这里只读进池，**不改那些文件**，也不进 entries.jsonl。
    try {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (dir && this.opts.cfg.memory?.notes?.enabled !== false) {
        // workspace 根 = memory 目录往上**一级**（memory 在 workspace/memory 下）
        // 2026-10-30 修复（P0-#3）：原来写的是 `join(dir, '..', '..')`，多退了一级 →
        // 指向 `data/home/companion`（那里没有 PARTNER.md/knowledge），于是她手写的本子**一条都扫不到**
        // （实测：错根 0 条 / 正确根 1580 条，等于「笔记检索完全看不见」）。只改这一处，不动 notes.ts。
        const ws = join(dir, '..');
        /**
         * 2026-10-30 修复（P0-#3）续：**先确认这真的是 workspace 根，再扫笔记本**。
         * 不加这道判据的话，「拿到父目录就扫」会带来两个坑：
         *   · memory.dir 配错一级（比如指到别处）→ 把无关目录里的 .md 灌进她的记忆池；
         *   · 单测把 memory.dir 放在系统临时目录里 → 连 %TEMP% 里别人丢的文档都会被当成"她手写的本子"，
         *     60 条垃圾条目一进池就把真正的命中挤下去（实测把 recall-gate 那组用例挤挂了）。
         * 判据只认 workspace 该有的东西：PARTNER.md / CONSTITUTION.md / knowledge / partner / memory/rules.md。
         * 正常 workspace 必然命中（实测 `workspace` 下这几样都在），配错的目录则直接跳过。
         */
        const looksLikeWorkspace = ['PARTNER.md', 'CONSTITUTION.md', 'knowledge', 'partner', join('memory', 'rules.md')]
          .some((rel) => existsSync(join(ws, rel)));
        if (!looksLikeWorkspace) {
          this.host?.log.debug?.(`笔记本跳过：${ws} 不像 workspace 根（没有 PARTNER.md/knowledge/memory/rules.md 之类）`);
        } else {
          const notes = loadNotes(ws);
          if (notes.length) {
            entries.push(...notes);
            this.lastNoteCount = notes.length;
          }
        }
      }
    } catch (err) {
      this.host?.log.warn(`笔记本加载失败（不影响其它召回）：${(err as Error).message}`);
    }
    if (this.recallDataRevision() === rev && this.recallPolicyRevision() === policy) {
      this.memoryCache = { at: Date.now(), mtime: mtime + pm, rev, policy, entries };
    }
    return entries;
  }

  /** 鱼脑 ②：身份册缓存（按需建，10 分钟过期） */
  private identityBookCache: { at: number; book: IdentityBook } | null = null;

  /** 鱼脑 ①：主动找我 —— 状态（懒加载 + 落盘 purpose-state.json） */
  private purposeStateCache: PurposeState | null = null;

  /**
   * 鱼脑 ①：上次跑 purpose 决策的时间（每 20 分钟最多一次）。
   * 2026-11-11：初值改成 Date.now() —— 重启后先空满一个节流窗口再评估，
   * 等 autoRecallTickInner 把 lastExternalAt 回填完；否则 busy 闸失效、开机几秒就开口。
   */
  private lastPurposeTickAt = Date.now();

  /** 鱼脑 ①：最近一次外部消息 / 她自己的消息时间（给 purpose 判断闲置用） */
  private lastExternalAt = 0;
  private lastSelfSpeakAt = 0;

  /** 鱼脑 ③：上次同步视频记忆的时间（避免每次 archiveTick 都扫 runs） */
  private lastMediaSyncAt = 0;

  /** W11：上一轮加载进来的命题条数（给日志和 webUi 用） */
  private lastPropCount = 0;
  /** 最近一次命题场子闸的统计（诊断/日志用） */
  private lastPropScope = '';

  /**
   * 记命中（2026-10-28 P0-1）：把这一轮真正被注入的条目写进台账，并同步内存缓存。
   * 不加这一步，`hits >= 4 → important` 的晋升永远不会发生，旧事也永远不会因为被想起而保鲜。
   */
  private recordRecallHits(hits: Hit[]): void {
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir || !hits.length) return;
    const ids = hits.map((h) => String(h.id || '')).filter(Boolean);
    if (!ids.length) return;
    const at = new Date().toISOString();
    try {
      recordHits(dir, ids, at);
    } catch (err) {
      this.host?.log.warn(`命中台账写入失败：${(err as Error).message}`);
    }
    const c = this.memoryCache;
    if (c) {
      const byId = new Map(c.entries.map((e) => [e.id, e]));
      for (const id of ids) {
        const e = byId.get(id);
        if (!e) continue;
        e.hits = (Number(e.hits) || 0) + 1;
        e.lastHitAt = at;
      }
    }
    // 台账太长就压缩（每 id 一行 + n），顺带丢掉主库里已不存在的 id
    try {
      const known = new Set((c?.entries ?? []).map((e) => e.id));
      const done = compactHits(dir, known.size ? known : undefined);
      if (done) this.host?.log.info(`命中台账压缩：${done.before} 行 → ${done.after} 条`);
    } catch {
      /* 压缩失败不影响主流程 */
    }
  }

  /**
   * ②（2026-10-29 18:5x，桌宠体验②：只给大意不给原话）：
   * L2 命题（`b_`/`p_`）是 LLM 概括出来的「大意」，措辞被磨平了；主人纠正她说话方式时，
   * 她需要的是**当时那句原话**。好在命题的 `src.file/src.line` 指向归档 md 的真实行，
   * 直接把那一行读出来即可 —— 不猜、不重抽、不动数据。
   */
  private quoteLines = new Map<string, string[]>();

  private originalLineFor(h: Hit): string {
    const file = String(h.src?.file || '');
    const hint = Number(h.src?.line || 0);
    const dir = String(this.opts.cfg.memory?.dir || '');
    if (!file || !dir) return '';
    const full = join(dir, file);
    let rows = this.quoteLines.get(full);
    if (!rows) {
      try {
        rows = readFileSync(full, 'utf8').split(/\r?\n/);
      } catch {
        rows = [];
      }
      if (this.quoteLines.size > 40) this.quoteLines.clear();
      this.quoteLines.set(full, rows);
    }
    if (!rows.length) return '';
    /**
     * ⚠️ 2026-10-29 18:5x 实测：L2b 命题里的 `lines` 是**0 基的流水行下标**，不是文件行号
     *   （命题 b_..._04_07 记 lines=[591]，真正的原文在文件第 592 行）。
     * 所以直接按行号读会读到上一句、把别人的话当原话 —— 那是「猜」，宁可不要。
     * 现在的口径：**按内容对齐** —— 在这一整天里找和命题正文重合度最高的一行，
     * 分数不够就返回空（不挂原话），行号提示只用来在平分时挑更近的那条。
     */
    const norm = (s: string) => s.replace(/[\s\p{P}\p{S}]/gu, '');
    const bigrams = (s: string): Set<string> => {
      const out = new Set<string>();
      const t = norm(s);
      for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
      return out;
    };
    const target = bigrams(String(h.text || ''));
    if (target.size < 6) return '';
    const strip = (raw: string): string =>
      raw
        .replace(/^-\s*/, '')
        .replace(/^\d{2}:\d{2}:\d{2}\s*/, '')
        .replace(/^\*\*[^*]{1,24}\*\*\s*[:：]\s*/, '')
        .replace(/^#-?\d+\s*/, '')
        .replace(/\[blob[^\]]*\]/g, '')
        .replace(/\[图片[^\]]*\]/g, '')
        .replace(/\[表情[^\]]*\]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    let best = '';
    let bestScore = 0;
    let bestDist = Infinity;
    for (let i = 0; i < rows.length; i++) {
      const raw = rows[i];
      if (!raw || !raw.trim().startsWith('-')) continue;
      const text = strip(raw);
      if (text.length < 4) continue;
      const bg = bigrams(text);
      let shared = 0;
      for (const g of bg) if (target.has(g)) shared += 1;
      if (shared < 3) continue;
      const score = shared / Math.max(4, Math.min(target.size, bg.size));
      const dist = hint ? Math.abs(i + 1 - hint) : 0;
      if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) < 1e-9 && dist < bestDist)) {
        best = text;
        bestScore = score;
        bestDist = dist;
      }
    }
    // 门槛：至少 3 个共同 bigram 且重合度 ≥ 0.06，否则宁可不给（不猜）
    return bestScore >= 0.06 ? best : '';
  }

  /** 给 L2 命题挂上原话片段（跨会话命中不挂 —— 那是隐私闸的范围，不许跨场子搬原句）。 */
  private attachOriginals(hits: Hit[]): void {
    for (const h of hits) {
      if (h.crossChat === true) continue;
      if (!/^[pb]_\d{8}_[^_]+_/.test(String(h.id || ''))) continue;
      const line = this.originalLineFor(h);
      if (line) (h as Hit & { orig?: string }).orig = line.slice(0, 46);
    }
  }

  /** 学习笔记纳入检索（2026-10-31 桌宠实测「杀戮尖塔/龙蝇/叶问」答案在 notes.json 却捞不到，优先级第一）：
   * query 命中 notes.json 的 term 时，把那条笔记附进检索回执 —— 原来 notes 不进检索池（方案①），
   * 学来的知识两头不靠（检索捞不到、前缀也没注入）。双向匹配：query 含 term 或 term 含 query。 */
  private notesBlockFor(query: string): string {
    try {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (!dir) return '';
      const file = join(dir, '..', '..', 'data', 'fishtools', 'notes.json');
      const notes = loadLearnNotes(file);
      if (!notes.length) return '';
      const q = String(query ?? '').trim().toLowerCase();
      if (!q) return '';
      const hits = notes
        .map((n) => {
          const t = String(n.term ?? '').trim().toLowerCase();
          const body = String(n.text ?? '').toLowerCase();
          const termHit = t.length >= 2 && (q.includes(t) || t.includes(q));
          // 2026-10-31 修复（主人「先完善」）：正文也参与匹配 —— 问「打六走一」要能命中正文，不只按 term。
          const textHit = q.length >= 2 && body.includes(q);
          return { n, termHit, textHit };
        })
        .filter((x) => x.termHit || x.textHit)
        .sort((a, b) => {
          if (a.termHit !== b.termHit) return a.termHit ? -1 : 1;
          return (b.n.hits || 0) - (a.n.hits || 0);
        })
        .map((x) => x.n)
        .slice(0, 3);
      if (!hits.length) return '';
      const kind: Record<string, string> = { term: '词', person: '人', game: '游戏', howto: '招式' };
      const lines = hits.map((n) => `- 【${kind[n.kind] ?? '笔记'}】「${n.term}」${n.text}`);
      return `📒 学习笔记里有 ${hits.length} 条相关的（学来的知识，不是聊天碎片）：\n${lines.join('\n')}`;
    } catch {
      return '';
    }
  }

  /**
   * COO-FIX-001：query 的 id= 直达、别名补位与普通召回**共用同一套**「来源→目标」可见性判定。
   * 只回答「这条原文能不能给 scope 这个目标会话看」，策略本身仍由 crossAllowed 决定；
   * 不得用于顺带修改记忆格式/写库/排序。
   */
  private canShowEntryInScope(e: Entry, scopeChat: string): boolean {
    const scope = String(scopeChat ?? '').trim();
    if (!scope || !isRecallableEntry(e)) return false;
    // COO-FIX-001R：不能仅凭文件名 `牌局账.md` 放行——同名文件不等于公共账本，
    // 一律交给 crossAllowed 按来源会话判定；主人侧/同场子仍按既有规则可见。
    const hc = String(e?.src?.chat || '');
    if (!hc) return false; // 来源未知 ≠ 公开
    return crossAllowed(hc, scope, this.ownerQq(), this.chatAlias ?? undefined, false);
  }

  private canShowRawEntryInScope(entry: Entry, target: string): boolean {
    if (!isRecallableEntry(entry)) return false;
    const from = String(entry.src?.chat ?? '');
    const aliases = this.chatAlias ?? undefined;
    if (canSee(from, target, aliases)) return true;
    const owner = this.ownerQq();
    return subjectOf(target, owner, aliases) === 'owner' && crossAllowed(from, target, owner, aliases, false);
  }

  /**
   * 识海点补位的保守边界（COO-FIX-001R）：provenance 里的每一个引用都必须完整解析到
   * 实际条目，且每一条都符合目标会话的可见性；任一缺失/禁止/空引用都不展开整点。
   * 指针只是来源线索，不是授权；不允许用“任一可见”代替“全部可见”。
   */
  private pointVisibleInScope(prov: string, scopeChat: string, pointers: readonly string[] = []): boolean {
    const ids = [...new Set([...pointers, ...pointersIn(prov)])];
    if (!ids.length) return false;
    const rows = this.lookupByIds(ids);
    return rows.length === ids.length && rows.every(entry => this.canShowRawEntryInScope(entry, scopeChat));
  }

  /** 按问题召回：给 fish_memory 工具用（同步，纯本地）。 */
  private recall(
    query: string,
    opts?: {
      scope?: string;
      detail?: boolean;
      includeHidden?: boolean;
      /** 2026-10-30（V-1）向量召回（可选）：传了才用混合打分，不传等价纯 BM25 */
    },
  ): { block: string; count: number; matches?: Entry[]; topScore?: number } {
    const cfg = this.opts.cfg;
    if (cfg.enabled === false || cfg.memory?.recall?.enabled === false) return { block: '', count: 0 };
    const qRaw = String(query ?? '').trim();
    const idProbe = requestedEntryId(qRaw);
    if (idProbe) {
      const hit = this.lookupByIds([idProbe])[0];
      if (!hit || !this.canShowRawEntryInScope(hit, String(opts?.scope ?? ''))) return { block: '', count: 0 };
      const text = hit.text.slice(0, 120);
      const when = String(hit.t || '').replace('T', ' ').slice(0, 16);
      const sunken = hit.hot === false;
      return {
        block: `【按 id 取到一条${sunken ? '（已下沉，不参与日常召回）' : ''}】\n`
          + `1) 【${poolLabel(hit)} · ${when} · ${String(hit.src?.speaker || '')}】${text}\n`
          + `出处 ${hit.src?.file}:${hit.src?.line}`,
        count: 1,
        matches: [hit],
      };
    }
    // 2026-11-02（T1 定位）：recall 入口留痕，配合 FISH_DEBUG_RECALL=1 打开
    // 2026-11-02（T1）：除了环境变量，命中这条极端样本时也强制留痕（查完即摘）
    const __rdbg = process.env.FISH_DEBUG_RECALL === '1' || /白说|落盘修好/.test(qRaw);
    if (__rdbg) this.host?.log.info(`[召回·入口] q="${qRaw.slice(0, 60)}" scope=${opts?.scope ?? '-'} vis=${opts?.vis ? 'Y' : 'N'} detail=${opts?.detail === true}`);
    /**
     * 2026-10-30 修复（B-3）**查询长度硬上限**：超过 200 字先抽关键词再检索。
     * 实测：6000 字的 query 原来要 4 秒（字面通道对每个 entry 做 includes、bigrams 也按整串算），
     * 而自动回想的预算是 300ms —— 等于这条路上永远拿不到结果。
     * 截断策略：优先用 `keywordQuery()` 抽实词（比硬截断保语义），抽不出来才切前 200 字。
     */
    const LONG_QUERY_LIMIT = 200;
    const qTruncated = qRaw.length > LONG_QUERY_LIMIT;
    const q = qTruncated
      ? (this.keywordQuery(qRaw) || qRaw.slice(0, LONG_QUERY_LIMIT))
      : qRaw;
    if (!q) return { block: '', count: 0 };
    const pinIdsForPool = this.hookPinIds(q);
    const mayReadCold = this.coldAnchorsFor(q).length > 0;
    // Cold shard revisions are outside memoryDataRevision.
    const cacheable = pinIdsForPool.length === 0 && !mayReadCold;
    /**
     * 2026-10-30（B-1）：同一 (query, 场子, detail) 10 分钟内复用同一份结果 ——
     * 排序层的抖动（分钟桶 jitter / 池插入顺序）在 world.ts 之外，这是能保证"答案不换人"的唯一杠杆。
     */
    // 缓存键必须带上 includeHidden（否则"翻历史"会拿到普通召回的旧结果）
    // COO-DATA-001：缓存键带数据修订，外部提交后旧结果自然失效。
    const dataRev = this.recallDataRevision();
    const policyRev = this.recallPolicyRevision();
    const cacheKey = `${q}|${String(opts?.scope ?? '')}|${opts?.detail === true ? 'd' : 's'}|${opts?.includeHidden === true ? 'h' : 'a'}|${dataRev}|${policyRev}`;
    const hitCache = cacheable ? this.toolRecallCache.get(cacheKey) : undefined;
    if (hitCache && Date.now() - hitCache.at < 10 * 60 * 1000) {
      return { block: hitCache.block, count: hitCache.count, matches: hitCache.matches };
    }
    const entriesAll = this.memoryEntries();
    /**
     * 2026-10-30 修复（C-1）**容量 A 方案：接通 `hot === false`**（只改逻辑，不动数据）。
     * 下沉条目（`consolidate.ts:149` 的 `HOT_NODES` 尾部）**退出活跃检索**，但**不丢**：
     *   · `detail=true` / `includeHidden=true` / 明确写了 `id=…` → 照样能翻出来；
     *   · 平时不参与召回，也不计入容量软线（见下方 checkCapacity 处）。
     */
    const sunkenCount = entriesAll.filter((e) => (e as Entry & { hot?: boolean }).hot === false).length;
    const includeSunken = opts?.detail === true || opts?.includeHidden === true;
    const entries = includeSunken ? entriesAll : entriesAll.filter((e) => (e as Entry & { hot?: boolean }).hot !== false);
    // 2026-10-30（B-1）：检索用「命中历史清零」的副本，排序不再随召回次数漂移
    // 🎯 2026-10-30 深夜（Lead）：别名指向的条目若不在热库（已进冷库），先把它取回来并入排序池 ——
    //    否则她在钩子目录里写的"别忘了"会因为一次搬库就彻底失效（今天真的发生了两次）。
    let rankPool = entries;
    if (pinIdsForPool.length) {
      const have = new Set(entries.map((e) => String(e.id)));
      const missing = pinIdsForPool.filter((id) => !have.has(String(id)));
      if (missing.length) {
        const extra = this.lookupByIds(missing);
        if (extra.length) rankPool = [...entries, ...extra];
      }
    }
    const entriesForRank = this.rankPoolOf(rankPool);
    /**
     * ⚠️ 2026-10-29 修（群友实测报「装了是空的、一点都召回不了」）：
     * 空库时这里直接 `return { block: '', count: 0 }` —— 调用方（fish_memory）收到空串就回
     * 「记忆里没有相关的」，于是**新装用户永远看到"没有"**，哪怕她其实还没开始记事。
     * 现在空库也给出**明确的解释**，让新用户知道"不是坏了，是还没攒到东西"以及怎么攒。
     */
    if (rankPool.length === 0 && !mayReadCold) {
      return {
        block:
          '我的记忆库现在是空的（还没攒到任何一条）。' +
          '\n这不是出故障 —— 我是按你说的内容，每 5 分钟从最近的聊天里提炼一次记忆。' +
          '\n想让我记事，可以这样：' +
          '\n  ① 先说几句有内容的话（别只发"在吗""嗯"这种，那种不算可记的事）；' +
          '\n  ② 等 5 分钟以上，再问一次；' +
          '\n  ③ 或者直接说「记住：XXX」，我下次问就能捞出来。' +
          '\n如果等了一两天还是空的，那才是真的有问题 —— 把日志发给帮你装的人。',
        count: 0,
      };
    }
    // ⑤ 工具路要「最新」：她主动查的时候宁可同步重建一次（顺带缓存给下一轮用）
    const index = this.indexFor(entries, { fresh: true });
    const topK = Math.max(1, Math.min(8, Number(cfg.memory?.recall?.topK) || 3));
    const startedAt = Date.now();
    // 工具这条路也走重排（rerank.ts）：绝对分只放行近乎原句，问她"上次那个"会想不起来。
    // 工具不做回声剔除（她主动查的时候，消息本身通常不在库里）。
    // 「昨天谁问的附伤机制」这类问句：解析时间词 → 时间窗；剥掉虚词 → 核心查询。
    // 不这么做时，「昨天/谁/问的/你」这些词会把库里当下的对话顶到前面，真正的旧内容被挤掉。
    const win = resolveTimeWindow(q);
    const core = coreQuery(q);
    const extra = core && core !== q ? [core] : [];
    // 2026-10-30 修复（Q3）：把"抠住实体词"的那条查询也喂给主路（让覆盖度分母变小、cov 上来）
    const kwQuery = this.keywordQuery(q);
    if (kwQuery && !extra.includes(kwQuery)) extra.push(kwQuery);
    /**
     * 说法扩展（2026-10-29，桌宠需求一）：**别拿原话硬对**。
     *
     * 实测取证：同一件事「狗尾巴草」候选 4 条，换成「那根草」候选 **0 条**。
     * 桌宠原话：「这不是想起来，是搜索框。我记不住原话，只记得意思；
     * 偏偏想不起来的时候正是抠不准原话的时候——条件转圈圈。」
     *
     * 做法：每种说法**单独检索**，合并去重后再用原查询重排一遍（不拼成一个长串，否则 BM25 分母失真）。
     * 命中不足时**多给几条不相关的**也比空手强（空手等于告诉她"没这回事"）。
     */
    const variants = expandQuery(q, { recentTexts: entries.slice(-6).map((e) => String(e.text || '')) });
    /**
     * 2026-10-30 修复（B-1）：`cap` 从 topK 放宽到 ≥12 —— **截断必须发生在"确定性排序之后"**。
     * 原来 rerank 内部按 (cov, final) 截到 topK，而平局的名字由分钟桶抖动/命中历史决定，
     * 于是同一 query 连问时第 3 名会换人（真实库实测：`…_0340` ↔ `…_0361`）。
     * 现在统一在 world.ts 里排完确定性键再截断，结果只由内容决定。
     */
    const poolCap = Math.max(12, topK * 4);
    if (__rdbg) this.host?.log.info(`[召回·A] q="${q.slice(0, 40)}" entries=${entriesForRank.length} metaTalkEntry=${isMetaTalkShared(q, q)}`);
    let rr = recallReranked(entriesForRank, q, {
      index,
      poolTopK: Number(cfg.memory?.recall?.poolTopK ?? 12),
      covMin: Number(cfg.memory?.recall?.toolCovMin ?? 0.18),
      cap: poolCap,
      // 2026-11-02 修（P0）：工具主动查时**不过元对话闸**。
      // 原因：`isMetaTalk` 会把「关于记忆本身」的话判成元对话（例：「我去鱼脑里搜自己这句话」），
      // 她一查自己的原话就被当噪音剔掉——召回池排第 1、覆盖度也过，最后死在纠偏层。
      // metaFloor=0 等于关掉这条丢弃分支（其余纠偏照旧）。
      correct: { metaFloor: 0 },
      // 🎯 别名直达（2026-10-30 深夜）：她在钩子目录里写的「别人可能怎么问」命中 → 置顶
      ...(pinIdsForPool.length ? { pinIds: pinIdsForPool } : {}),
      stripEcho: false,
      queries: extra,
      within: win,
    });
    let hits = rr.hits;
    // 2026-11-02（P0 输出层）：原话路命中的必须带标记，后面合并扩展说法时不许被挤掉
    for (const h of hits) (h as Hit & { __primary?: boolean }).__primary = true;
    if (__rdbg) this.host?.log.info(`[召回·A结果] hits=${hits.length} pool=${rr.poolSize} covDropped=${rr.covDropped} ids=${hits.slice(0, 3).map((h) => String(h.id)).join(',')}`);
    /** 结果里要标「按 X 说法命中」，让桌宠判断准不准 */
    const hitBy: Record<string, string> = {};
    for (const h of hits) hitBy[String(h.id)] = '原话';
    // 🏷 给每条命中补「短句柄 + 证据等级」（2026-10-30 深夜，Lead）：注入层靠这两个字段
    //   写出 `〔#K3M7 · 转述·别当亲历说〕` —— 一眼看出这条能不能说成"我知道"。
    this.decorateHits(hits);

    if (variants.length > 1) {
      const merged = new Map<string, Hit>();
      for (const h of hits) merged.set(String(h.id), h);
      for (const v of variants.slice(1)) {
        try {
          const sub = recallReranked(entriesForRank, v.q, {
            index,
            poolTopK: Math.max(6, Number(cfg.memory?.recall?.poolTopK ?? 12)),
            // 扩展说法进来的门槛放松一点：本来就是"可能相关"，宁可宽进后重排
            covMin: Math.max(0.08, Number(cfg.memory?.recall?.toolCovMin ?? 0.18) - 0.06),
            cap: poolCap,
            stripEcho: false,
            within: win,
          });
          for (const h of sub.hits) {
            const id = String(h.id);
            if (!merged.has(id)) {
              // ⚠️ 2026-10-29 桌宠实测：扩展说法命中的必须**降权**，否则弱词带偏的结果会顶掉真答案。
              // 打折规则：扩展路的分数乘 0.7 —— 它只是"可能相关"，不该跟原话命中平起平坐。
              (h as Hit & { final: number }).final = (Number(h.final) || 0) * 0.7;
              merged.set(id, h);
              hitBy[id] = v.q;
            }
          }
        } catch {
          /* 单路失败不影响其它路 */
        }
      }
      // 合并后按 final 重排（跨路比较只能用分数；同分保持原序）
      const all = [...merged.values()].sort((a, b) => {
        // 2026-11-02 修：原话（A 路）命中优先于扩展说法，否则目标条目会被 final 分数和 cap 挤掉
        const pa = (a as { __primary?: boolean }).__primary ? 1 : 0;
        const pb = (b as { __primary?: boolean }).__primary ? 1 : 0;
        if (pa !== pb) return pb - pa;
        return (Number(b.final) || 0) - (Number(a.final) || 0);
      });
      // 上限：原话那几条优先留着，扩展来的最多补到 2 倍 topK
      const capTotal = Math.max(poolCap, topK * 2);
      hits = all.slice(0, capTotal);
      this.host?.log.debug(`鱼脑召回：${variants.length} 种说法（${variants.slice(1).map((v) => v.q).join('/')}）→ 合并 ${hits.length} 条`);
    }
    /**
     * 2026-10-30 修复（Q3）**关键词路单独跑一遍并加权**（长问句被稀释的解药）。
     *
     * 为什么要单独一路，而不是只塞进 `queries`：塞进去只是让主路的覆盖度分母变小，
     * 但排序主键仍是"整句的 cov"，长句的真答案还是可能被 cap 截掉。
     * 这里用抽出来的实词（如「状态卡 心情 不做」）自己跑一路：
     *   · 新命中 → 分数 ×1.3（高于原话路：它是剔掉噪音词后的"最像答案"那条线）；
     *   · 已经在列表里 → 分数 ×1.15（同一个条目被两条路同时证实，该往前站）；
     *   · 跑完按分数重排 —— 实词命中的自然浮到前面。
     * 失败只 debug，不影响主路。
     */
    if (kwQuery) {
      try {
        const kwrr = recallReranked(entriesForRank, kwQuery, {
          index,
          poolTopK: Math.max(6, Number(cfg.memory?.recall?.poolTopK ?? 12)),
          covMin: Math.max(0.06, Number(cfg.memory?.recall?.toolCovMin ?? 0.18) - 0.1),
          cap: poolCap,
          stripEcho: false,
          within: win,
        });
        if (kwrr.hits.length) {
          const byId = new Map(hits.map((h) => [String(h.id), h]));
          for (const h of kwrr.hits) {
            const id = String(h.id);
            const cur = byId.get(id);
            if (cur) {
              (cur as Hit & { final: number }).final = (Number(cur.final) || 0) * 1.15;
            } else {
              (h as Hit & { final: number }).final = (Number(h.final) || 0) * 1.3;
              hits.push(h);
              byId.set(id, h);
              hitBy[id] = `关键词「${kwQuery}」`;
            }
          }
          hits.sort((a, b) => (Number(b.final) || 0) - (Number(a.final) || 0));
    if (__rdbg) this.host?.log.info(`[召回·阶段:关键词合并后] n=${hits.length}`);
          this.host?.log.debug(`鱼脑召回：关键词路「${kwQuery}」命中 ${kwrr.hits.length} 条（已加权）`);
        }
      } catch (err) {
        this.host?.log.debug?.(`关键词路失败（不影响主路）：${(err as Error).message}`);
      }
    }
    /**
     * 按收件人会话过滤（2026-10-29 A5 安全补丁，**这里重写为与 G0 同一个口径**）。
     *
     * 原实现要求「来源会话 == 目标会话」，等于把 G0 又做了一遍**更严**的：
     * 群里聊过的事（耀圣）、主人的另一条私聊、桌宠里说过的话，从主人私聊查全都查不到。
     * 实测后果：主人问「耀圣」→ 4 条候选全被这层删光 → 回「记忆里没有」。
     *
     * 新口径：调 `crossAllowed`（跟 gate.ts 的 G0 用同一份规则），
     * 放行的跨会话命中打 `crossChat` 标记，下游按「转述」处理不搬原句。
     * 这样既守住了「第三方私聊不许串、群与群不通」，又不会把该想起的想起来这件事掐死。
     */
    const scope = String(opts?.scope ?? '').trim();
    let droppedScope = 0;
    if (scope) {
      const kept: Hit[] = [];
      for (const h of hits) {
        const hc = String(h.src?.chat || '');
        /**
         * COO-FIX-001R：不再按文件名 `牌局账.md` 放行，统一走 canShowEntryInScope/crossAllowed。
         * 同场子与主人侧仍按既有规则可见；第三方私聊、别群与来源未知一律拒绝。
         */
        if (!this.canShowEntryInScope(h, scope)) {
          droppedScope += 1;
          continue;
        }
        if (scopeKeyOf(hc, this.chatAlias ?? undefined) !== scopeKeyOf(scope, this.chatAlias ?? undefined)) {
          (h as Hit & { crossChat?: boolean }).crossChat = true;
        }
        kept.push(h);
      }
      hits = kept;
      if (__rdbg) this.host?.log.info(`[召回·阶段:scope过滤后] n=${hits.length}`);
    }
    /**
     * ⑤（2026-10-29 19:0x，桌宠体验⑤）：**规矩/偏好 与 经历 分池给名额**。
     * 她原话：「查一件事回来的前几条常常是『不许做 X』『说话要短』，真正发生了什么被挤到后面；
     * 反过来查规矩时又捞回一堆经历。」所以在排序之后再按池子切名额，两池互不占位。
     */
    hits = pickByQuota(hits, {
      total: hits.length,
      metaQuota: Number(cfg.memory?.recall?.metaQuota ?? 1),
      query: q,
    });
    if (__rdbg) this.host?.log.info(`[召回·阶段:配额切分后] n=${hits.length}`);
    /**
     * 2026-10-30（B-1）：**展示前统一排序 + 截断**。
     * 排序键只用（分数 → 时间 → id），与"被命中过几次"无关；截断也只在这里发生一次，
     * 这样同一个 query 在任何时候跑，前 N 条完全一致。
     */
    /**
     * 2026-10-30（L-1）**工具路冷库回捞**（不节流：她主动查就允许翻）：
     * 只有 query 里出现 `记忆钩子目录` 的锚点 / 人名 / 场子名字面命中时才翻（`coldHitsFor` 里判）。
     */
    try {
      const coldItems = this.coldHitsFor(q, hits, scope, 0);
      if (coldItems.length) hits = coldItems.concat(hits);
    } catch {
      /* 冷库出问题绝不影响热库结果 */
    }
    hits = this.sortHitsDeterministic(hits);
    /**
     * 2026-10-30 修复（P0-#7）：**批注也接进工具路**（她主动查的时候同样算数）。
     * 放在会话闸（上一步）之后、分池之后：批注补进来的条目已经按"只在本场子内"筛过，
     * 不再受 covMin/cap 的截断，最多 2 条（见 annotationHits 的三条克制）。
     */
    try {
      const ann = this.annotationHits(q, entries, scope, new Set(hits.map((h) => String(h.id))));
      // 2026-10-30（主人批的第 2 条）：批注命中放最前面；已在列表里的也挪到最前并提到 0.9 分
      if (ann.hits.length || ann.boostIds.length) {
        const boost = new Set(ann.boostIds);
        const front: Hit[] = [];
        for (const id of ann.boostIds) {
          const h = hits.find((x) => String(x.id) === id);
          if (h) {
            (h as Hit).final = 0.9;
            front.push(h);
          }
        }
        hits = front.concat(ann.hits, hits.filter((h) => !boost.has(String(h.id))));
      }
    } catch {
      /* 批注通道失败不影响主检索 */
    }
    /**
     * 复习回路接线（2026-10-29）—— `decay.ts` / `touch.ts` 早就实现了，但全仓零调用。
     *
     * ① decay：给每条命中算**保真度**（fresh/fuzzy/trace），注入时加一句"我记不太清"。
     *    约束（decay.ts 注释里定的三条）：不落库、不改 cov/rank、pinned 与 imp≥70 恒 fresh。
     *    → 这里只读、只打标，**不动任何排序**。
     * ② touch：把"被想起来"的记忆标一下（lastSeenAt/recallCount），让它下次更容易再被想起。
     *    改的是内存副本（entries 里的对象），不写回 entries.jsonl —— 主库只追加的规矩不变。
     */
    try {
      const nowMs = Date.now();
      const byId = new Map(entries.map((e) => [String(e.id), e]));
      for (const h of hits) {
        const e = byId.get(String(h.id));
        if (!e) continue;
        try {
          h.fidelity = recallFidelity(e, nowMs);
        } catch {
          /* 单条算不出不影响别的 */
        }
      }
      // touch：贯穿整条查询，把相关的记忆标记为"刚被想起"
      if (hits.length) {
        try {
          touchMemories(entries, q, nowMs, { dryRun: true }); // dryRun 只为算候选，不在这里改字段
          // 只touch 真正返回给她的那几条（不是全部候选），避免"扫一遍就全算想起"
          for (const h of hits) {
            const e = byId.get(String(h.id));
            if (!e) continue;
            e.lastSeenAt = new Date(nowMs).toISOString();
            e.recallCount = Number(e.recallCount || 0) + 1;
          }
        } catch {
          /* touch 失败不影响检索 */
        }
      }
    } catch {
      /* 复习回路整体失败绝不影响检索 */
    }
    /**
     * ② 身份标注（2026-10-29 接线）：给每条命中标「这句话是谁说的，属于哪一档」。
     * 用途：⑦ 晋升（主人的话权重高）、⑧ 判定（区分主人/熟人/路人）、以及避免把路人当主人。
     * 只读，改了不影响排序。
     */
    try {
      const book = this.identityBook();
      if (book) {
        for (const h of hits) {
          const sp = String(h.src?.speaker || '');
          const chat = String(h.src?.chat || '');
          const cls = classify(book, sp, chat);
          (h as Hit & { whoKind?: string; whoName?: string }).whoKind = cls.kind;
          (h as Hit & { whoKind?: string; whoName?: string }).whoName = cls.person?.names[cls.person.names.length - 1] || sp;
        }
      }
    } catch {
      /* 身份标注失败不影响检索 */
    }
    /**
     * 2026-10-30 修复（R2/R3/R4）：**展示前的三条纠正**（读数都来自 Lead 的真实库复现）。
     * 顺序：先乘系数（元对话 ×0.6 / notes ×0.8 / 时间锚 ×1.25），再重排，再把元对话从第一挪开。
     */
    let topIsWeak = false;
    try {
      const anchorDays = this.timeAnchorStamps(q);
      // 2026-11-02（P0 定案）：**字面答案不该被当"元对话"压掉**。
      // 她的 query 就是那句原话时，候选正文里出现「鱼脑/搜自己这句话」会被 isMetaTalk 判成元对话、
      // 分数乘 0.35、再被 6554 那道 filter 丢掉 —— 但这种情况它恰恰就是答案本身。
      // 判据：query 的三字组在该条正文里的覆盖率 ≥0.3 即视为字面命中，不打 meta 标、不压分。
      const __skipMeta = (opts as { skipMeta?: boolean } | undefined)?.skipMeta === true;
      const __dbgCov: boolean = process.env.FISH_DEBUG_COV === '1';
      const __qTris = new Set<string>();
      for (let i = 0; i + 3 <= q.length; i += 1) {
        const g = q.slice(i, i + 3);
        if (/^[一-龥]{3}$/.test(g)) __qTris.add(g);
      }
      const __literal = (t: string): boolean => {
        if (!__qTris.size) return false;
        let c = 0;
        for (const g of __qTris) if (t.includes(g)) c += 1;
        return c / __qTris.size >= 0.3;
      };
      for (const h of hits) {
        let f = Number((h as Hit).final) || 0;
        const text = String(h.text || '');
        const meta = this.isMetaTalk(text, q);
        const note = this.isNoteHit(h);
        if (note) {
          (h as Hit & { noteHit?: boolean }).noteHit = true;
          if (!this.noteOverlapOk(h, q)) {
            // 实词重叠不到 3 字 → 不配当命中（×0.35 后再被下面的地板过滤掉）
            (h as Hit & { noteNoShow?: boolean }).noteNoShow = true;
            f *= 0.35;
          } else {
            f *= 0.8;
          }
        }
        if (meta && !__skipMeta && !__literal(text)) {
          (h as Hit & { metaTalk?: boolean }).metaTalk = true;
          f *= 0.35; // 2026-10-30：0.6 压不住（真实库里它 lex 恒 1.00），压到 0.35 才掉到地板下
        }
        if (anchorDays.length) {
          const t = Date.parse(String(h.t || ''));
          if (Number.isFinite(t) && anchorDays.some((d) => Math.abs(t - d) <= 86400000)) f *= 1.25;
        }
        (h as Hit).final = f;
      }
      const __ids = (xs: Hit[]): string => xs.map((h) => String(h.id)).join(',');
      const __flog = (tag: string, before: Hit[]) => {
        const after = new Set(hits.map((h) => String(h.id)));
        const dropped = before.map((h) => String(h.id)).filter((x) => !after.has(x));
        if (__dbgCov) this.host?.log.info(`[召回·filter:${tag}] ${before.length}->${hits.length} dropped=${dropped.slice(0, 6).join(',') || '-'}`);
      };
      let __b = hits.slice();
      hits = hits.filter((h) => !(h as Hit & { noteNoShow?: boolean }).noteNoShow);
      __flog('noteNoShow', __b);
      /**
       * 2026-10-30 修复（R2/R4 收尾）：**工具路也加分数地板**（和自动回想的 autoMinScore 同口径 0.25）。
       * 不加的话"完全不相关"的条目也会被列出来（Lead 复现：问「海星为什么戴眼镜去开会」，
       * 返回的是"让他现在去开工…"这种八竿子打不着的旧记忆），她拿这个当依据就会编。
       * 元对话被压到 0.35 之后正好落在这条地板下面 —— 这也是"海星那条必须 0 命中"能成立的原因。
       */
      /**
       * 2026-10-30 修复（S-3）**少而准**（主人原话：线索少了他顶多说一声记不准，夹一条不相干的他会当真话答）：
       *   · 命中数默认上限 **2 条**，只有 detail=true 才放到 5 条；
       *   · 地板提高一档：**≥0.12**，或（≥0.06 且实词重叠 ≥6 字）—— 宁可少给。
       */
      /**
       * 地板分两档（2026-10-30，S-3 收尾）：
       *   · 短句 0.12（默认值，宁可少给）；
       *   · **长句 0.10** —— 长句的覆盖度分母被虚词撑大、分数系统性偏低，
       *     同一档地板会把"那天我说过的决定"这类真答案一起切掉（实测「状态卡那半」就死在这一档）。
       * 翻历史（includeHidden / detail / id=）时**不放地板**：那是"回捞"语义，不是日常召回。
       */
      const toolFloor = includeSunken
        ? 0
        : Math.max(0, Number(cfg.memory?.recall?.toolMinScore ?? (q.length >= 20 ? 0.10 : 0.12)));
      this.host?.log.debug?.(`工具路候选（地板 ${toolFloor}）：` + hits.slice(0, 6).map((h) => {
        const flags = `${(h as Hit & { metaTalk?: boolean }).metaTalk ? 'M' : ''}${(h as Hit & { noteHit?: boolean }).noteHit ? 'N' : ''}`;
        return `${String(h.id)}:${(Number(h.final) || 0).toFixed(2)}${flags ? '/' + flags : ''}`;
      }).join(' '));
      /**
       * 2026-10-30 修复（R2 收尾）：**元对话不参与展示**（除非它分很高）。
       * Lead 的验收就是这么定的：问「海星为什么戴眼镜去开会」必须 0 命中 —— 不许拿元对话凑数。
       * 分很高的（≥0.35）才留，因为那种情况多半是 query 真在问那件事。
       */
__b = hits.slice();
      hits = hits.filter((h) => {
        const meta = (h as Hit & { metaTalk?: boolean }).metaTalk === true;
        const f = Number((h as Hit & { final: number }).final) || 0;
        return !meta || f >= 0.35 || __skipMeta;
      });
      __flog('metaTalk', __b);
      /**
       * 2026-10-30（R2/R4）**复合地板**：绝对分到线，或者"绝对分偏低但实词真对上了"。
       * 为什么不用单一阈值：真实库里真答案可能只有 0.06~0.12（那天那条就是这么低），
       * 而完全不相干的老记忆也有 0.09 —— 单靠分数切不开，必须让实词重叠参与判断。
       */
      /**
       * 复合地板的第二支：**共享三元组字数 ≥3**。
       * 为什么不用 `queryTerms`：长句抽出来的"实词"往往是整段（"不要做状态卡的心情那一半"），
       * 用整段 `includes` 判重叠几乎永远不成立 —— 实测「状态卡那半…」那条真答案就因为这条被砍掉。
       * 三元组是"字面沾边"的可靠近似（跟 isMetaTalk 的照抄判据同一套思路）。
       */
      const sharedTriChars = (text: string): number => {
        const t = String(text || '');
        const seen = new Set<string>();
        for (let i = 0; i + 3 <= q.length; i += 1) {
          const g = q.slice(i, i + 3);
          if (!/^\p{Script=Han}{3}$/u.test(g)) continue;
          if (seen.has(g)) continue;
          seen.add(g);
          if (t.includes(g)) return 3; // 只要有一组共享三元组就算"沾边"（3 字）
        }
        return 0;
      };
__b = hits.slice();
      hits = hits.filter((h) => {
        const f = Number((h as Hit & { final: number }).final) || 0;
        if (f >= toolFloor) return true;
        if (f < 0.06) return false;
        return sharedTriChars(String(h.text || '')) >= 3;
      });
      __flog('floor', __b);
      /**
       * 2026-10-30（S-3）：**条数上限**在这里落地（默认 2，detail 才 5）。
       * 展示层的"另 N 条更接近原话"也只在 top-1 是复述/笔记时保留 —— 见下面格式化那段。
       */
      /**
       * 2026-10-30（L-1，Lead 最高优先级）**同源去重**：同一件事的"正文版 + notes 版"不许一起占名额。
       * 去重发生在 cap 之前 —— cap=2 就真的意味着"两条不同线索"。
       */
      const beforeDedupe = hits.length;
      const __pre = hits.map((h) => String(h.id)).join(',');
      hits = this.dedupeSameOrigin(hits);
      {
        const after = new Set(hits.map((h) => `${h.src?.file}:${h.src?.line}`));
        const lost = beforeDedupe - hits.length;
        if (__dbgCov) this.host?.log.info(`[召回·filter:dedupe] ${beforeDedupe}->${hits.length} ${lost ? 'lost=' + __pre.split(',').filter((id) => !hits.some((h) => String(h.id) === id)).slice(0, 6).join(',') : 'lost=-'}`);
      }
      if (hits.length !== beforeDedupe) {
        this.host?.log.debug?.(`鱼脑召回：同源去重 ${beforeDedupe} → ${hits.length} 条`);
      }
      // includeHidden（翻历史）也放到 5 条：否则下沉条目排在后半段就永远看不见
      const maxShow = (opts?.detail === true || opts?.includeHidden === true) ? 5 : 2;
      // 2026-11-02（P0 定案）：**先排序再截断**，且原话命中（__primary）优先。
      // 原实现是「先 slice 后 sort」——顺序反了，等于按召回池原顺序砍头；
      // 而原话命中那条（刚入库、hits=0、final 偏低）恰好排在后面，于是永远被砍掉。
      // 2026-11-02（P0 定案二）：`__primary` 是「来自 A 路」的标记，A 路命中**全部**为 true，
      // 所以「原话优先」不能靠它排序 —— 得按**原话重合度 cov** 排，cov 才是"问的词真在这条里"。
      const qTri = new Set<string>();
      for (let i = 0; i + 3 <= q.length; i += 1) {
        const g = q.slice(i, i + 3);
        if (/^\p{Script=Han}{3}$/u.test(g)) qTri.add(g);
      }
      const covOf = (h: Hit): number => {
        const t = String((h as Hit & { text?: string }).text || '');
        if (!t || !qTri.size) return 0;
        let c = 0;
        for (const g of qTri) if (t.includes(g)) c += 1;
        return c / qTri.size;
      };
      const dump = (tag: string) => `[召回·${tag}] n=${hits.length} ` + hits.slice(0, 8)
        .map((h) => `${String(h.id)}:cov${covOf(h).toFixed(2)}/f${(Number((h as Hit).final) || 0).toFixed(2)}`).join(' ');
      if (__dbgCov) this.host?.log.info(dump('切分前'));
      hits.sort((a, b) => (covOf(b) - covOf(a)) || ((Number((b as Hit).final) || 0) - (Number((a as Hit).final) || 0)));
      if (hits.length > maxShow) hits = hits.slice(0, maxShow);
      if (__dbgCov) this.host?.log.info(dump('切分后'));
      // ③ 元对话**不许排第一**（除非它是唯一命中）
      if (hits.length > 1 && (hits[0] as Hit & { metaTalk?: boolean }).metaTalk) {
        const alt = hits.findIndex((h, i) => i > 0 && !(h as Hit & { metaTalk?: boolean }).metaTalk);
        if (alt > 0) {
          const [x] = hits.splice(alt, 1);
          hits.unshift(x);
        }
      }
      const top = hits[0] as (Hit & { metaTalk?: boolean; noteHit?: boolean }) | undefined;
      topIsWeak = !!top && (top.metaTalk === true || top.noteHit === true);
    } catch {
      /* 后处理失败不影响主检索（宁可退回原排序） */
    }
    const ms = Date.now() - startedAt;
    // 「谁问的 / 谁说过」：纯词面只回一条原句最容易扑空，额外压门槛聚一张人物表（时间线 + 提过的人）。
    let who = '';
    if (isWhoQuestion(q)) {
      try {
        const w = whoLookup(entries, q, {
          index,
          covMin: Number(cfg.memory?.recall?.whoCovMin ?? 0.12),
          maxHits: Math.max(4, topK * 3),
          queries: extra,
          within: win,
        });
        who = w.text;
      } catch {
        who = '';
      }
    }
    if (hits.length === 0 && !who) {
      /**
       * 2026-10-30 修复（Q2）：兜底线索**必须过相关度地板**，否则宁可空手。
       *
       * 原来这里无条件把"最近 3 条记忆"当线索给她 —— 实测给出的常常是发图记录、别人的 @all，
       * 跟她问的事一点关系都没有。拿这种"线索"去回答，等于逼她编（她的原话：空手等于告诉她"没这回事"，
       * 但"不相干的线索"比空手更糟：她会拿它当依据硬凑）。
       * 现在：候选池放宽到最近 30 条，但**只有跟查询有实词重叠的**才算线索
       * （中文共享 3 字片段，英文/数字共享 ≥2 字整词）；一条都没有 → 只回"没对上 + 换个说法"。
       */
      try {
        const TIMEISH = new Set(['今天', '昨天', '前天', '明天', '现在', '刚才', '今晚', '早上', '上午', '中午', '下午', '晚上', '半夜', '时候', '最近', '上次', '哪天', '天气']);
        const qTerms = this.queryTerms(q).filter((t) => String(t).length >= 2 && !TIMEISH.has(String(t)));
        const recent = [...entries]
          .filter((e) => !e.invalid && !e.hidden && String(e.region || '') !== 'note')
          .filter((e) => this.canShowRawEntryInScope(e, String(opts?.scope ?? '')))
          .sort((a, b) => (Date.parse(b.t) || 0) - (Date.parse(a.t) || 0))
          .slice(0, 30);
        const scored = recent
          .map((e) => {
            const text = String(e.text || '');
            const hit = qTerms.filter((t) => text.includes(t)).length;
            return { e, hit };
          })
          .filter((x) => x.hit > 0)
          .sort((a, b) => b.hit - a.hit)
          .slice(0, 3);
        if (scored.length) {
          const lines = scored.map((x, i) => {
            const when = String(x.e.t || '').slice(0, 16).replace('T', ' ');
            return `${i + 1}) 【${poolLabel(x.e)} · ${when} · ${String(x.e.src?.speaker || '')}】${String(x.e.text || '').slice(0, 60)}`;
          });
          this.logRetrieve(q, topK, ms, true, []);
          return {
            block:
              `库里没有对齐的（按 ${expandQuery(q).length} 种说法都试过；下面这些只是沾边的低置信线索，不是答案）。` +
              String.fromCharCode(10) + '只有这几条跟你要的东西沾点边，你自己判断是不是：' + String.fromCharCode(10) +
              lines.join(String.fromCharCode(10)),
            count: 0,
          };
        }
      } catch {
        /* 兜底失败就还是按空手回 */
      }
      this.logRetrieve(q, topK, ms, false, []);
      /**
       * 2026-10-30（C-1 收尾）：**活跃库空手 → 回捞下沉条目一次**。
       * 为什么要这条：容量下沉按 weight 排序，真答案也可能被沉（实测生产里沉了 800+ 条，
       * 「状态卡那半」这条决定就在下沉区）。A 方案要的是"下沉不占日常召回位"，不是"下沉等于丢了"。
       * 只回捞一次（includeHidden=true 的那次不会再递归）。
       */
      if (!includeSunken && sunkenCount > 0) {
        const again = this.recall(query, { ...(opts || {}), includeHidden: true });
        const againTop = Number((again as { topScore?: number }).topScore ?? 0);
        if (again.count > 0 && againTop >= 0.55) {
          return {
            block: again.block + String.fromCharCode(10)
              + `（这条在活跃库里没对上，是从**已下沉**的老条目里翻出来的 ${again.count} 条（置信 ${againTop.toFixed(2)}）；` +
              '说明它不常用了，但对得上号。）',
            count: again.count,
          };
        }
        if (again.count > 0) {
          // 2026-11-04（主人：查不到就说查不到，别拿低分凑数）
          return {
            block: `库里没有对齐的（活跃库和下沉老库都翻过，最高只到 ${againTop.toFixed(2)}，低于 0.55 的地板）。`
              + String.fromCharCode(10) + '最接近的几条只能算低置信线索，你要不要看一眼：'
              + String.fromCharCode(10) + again.block,
            count: 0,
          };
        }
      }
      return {
        block: '记忆里没对上这件事（换了几种说法都没有）。'
          + String.fromCharCode(10) + '要不要我换个说法再找一次？比如把关键词直接给我（人名/地名/物件名最能对上）。'
          + String.fromCharCode(10) + '如果我确实没记过，你就当我没记住 —— 别拿常识硬凑。',
        count: 0,
      };
    }
    // W7 detail：她要细说时给足 —— 全部展开、每条带前后各一句、预算放到 2400 字
    const wantDetail = opts?.detail === true;
    // 批注（2026-10-29 按主人思路）：命中某条记忆时，把它身上的批注一起带出来。
    // **分区渲染** —— 原文归原文、批注归批注，绝不混成一句（主人 01:19 定的规矩）。
    let annotated = '';
    if (hits.length) {
      try {
        const anns = annotationsByEntry(loadAnnotations(annotationsFile(String(cfg.memory?.dir ?? ''))));
        // 2026-10-30（主人批的第 4 条）：老批注没有类型 → 按「雷点」显示，别空着
        for (const list of anns.values()) for (const a of list) if (!a.tag) a.tag = '雷点';
        const blocks: string[] = [];
        for (const h of hits) {
          const list = anns.get(String(h.id));
          if (list && list.length) blocks.push(renderAnnotated(h.text, list));
        }
        if (blocks.length) annotated = '【记忆上的批注】' + String.fromCharCode(10) + blocks.join(String.fromCharCode(10, 10));
      } catch {
        annotated = ''; // 批注读不出来不影响正常检索
      }
    }
    if (__rdbg) this.host?.log.info(`[召回·进块] n=${hits.length} ids=${hits.map((h) => String(h.id)).join(',')}`);
    let block = hits.length
      ? formatMemoryBlockRich(
          (this.attachOriginals(hits), hits),
          wantDetail
            ? {
                maxChars: 2400,
                memoryDir: String(cfg.memory?.dir ?? ''),
                withContext: true,
                expand: hits.length,
                tail: who,
              }
            : {
                maxChars: Math.max(200, Math.min(1600, Number(cfg.memory?.recall?.blockChars) || 520) + 400),
                memoryDir: String(cfg.memory?.dir ?? ''),
                withContext: cfg.memory?.recall?.contextLines !== false,
                // 2026-10-30（R4）：top-1 是元对话/notes 时**至少展示 3 条**，别把真答案截在门外
                expand: topIsWeak ? Math.max(3, Math.min(4, hits.length)) : undefined,
                tail: who,
              }
        )
      : who;
    // 2026-10-30（B-1）：候选池放宽后，**展示**还是只给 max(3, topK) 条（省 token、也是主人习惯的条数）
    // 注意：必须在批注/兜底都插完之后、真正拼正文之前的这条路径上截断，所以放在格式化之后不行 ——
    // 这里在格式化前已经排好序，直接按 hits 顺序截断即可（formatMemoryBlockRich 用 hits 的前 expand 条）。
    if (annotated) block = block + String.fromCharCode(10, 10) + annotated;
    /**
     * 2026-10-30 修复（R4）**展示兜底**：第一行若是"我们自己讨论时的复述/总结"（元对话或 notes），
     * 就把后面更接近原话的那几条直接铺出来，并在回执里明说第一行不可尽信 ——
     * 否则她拿着第 3 位的真答案去回答时，看到的却是被截断的前两条。
     */
    if (topIsWeak && hits.length > 1) {
      const more = hits.slice(1, 4)
        .map((h) => `${String(h.text || '').slice(0, 20)}（${h.src?.file}:${h.src?.line}）`)
        .join('；');
      block = block + String.fromCharCode(10)
        + `（第一行是复述/笔记，不一定准；另 ${hits.length - 1} 条更接近原话：${more}）`;
    }
    // 桌宠需求一④：结果里标「按 X 说法命中」，让她判断准不准
    if (hits.length && variants.length > 1) {
      const used = [...new Set(Object.values(hitBy).filter((x) => x !== '原话'))];
      if (used.length) {
        block = block + String.fromCharCode(10, 10) +
          `（上面有 ${Object.values(hitBy).filter((x) => x !== '原话').length} 条是按「${used.slice(0, 3).join('／')}」这些说法对上的，原话没直接命中）`;
      }
    }
    if (qTruncated && block) {
      block = block + String.fromCharCode(10)
        + `（你这段话 ${qRaw.length} 字，太长了我按关键词「${q}」检索的；要更准就把关键的那几个词直接给我。）`;
    }
    this.runCounters.injectChars += block.length;
    this.logRetrieve(q, topK, ms, block.length > 0, hits);
    const matches = hits.slice(0, 8) as unknown as Entry[];
    // 2026-10-30（B-1）：结果钉住 10 分钟（见 toolRecallCache 注释）
    try {
      if (cacheable && this.recallDataRevision() === dataRev && this.recallPolicyRevision() === policyRev) {
        this.toolRecallCache.set(cacheKey, { at: Date.now(), block, count: hits.length, matches });
      }
      if (this.toolRecallCache.size > 200) {
        const keep = [...this.toolRecallCache.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, 100);
        this.toolRecallCache = new Map(keep);
      }
    } catch {
      /* 缓存写不进去就算了 */
    }
    // 工具这条路召回出来的也算「被想起过」，同一个台账，同一套晋升口径
    if (hits.length > 0) this.recordRecallHits(hits);
    /**
     * 2026-10-30 修复（P0-#5）：工具路出来的条目也算「本轮已推」—— 自动回想就不要把同几条再糊一遍。
     * 她**再次主动问**的时候照给（那是她自己要的，删掉等于告诉她"没这回事"），只在开头标一句，
     * 让她知道不必再重复贴进对话。
     */
    if (hits.length > 0 && block) {
      const alreadyAll = hits.every((h) => this.wasPushed(String(h.id)));
      const newestPush = hits.reduce((m, h) => Math.max(m, this.pushedAt(String(h.id))), 0);
      this.markPushed(hits.map((h) => String(h.id)));
      /**
       * 2026-10-30 修复（Q4）：**同一 query 短时重复问，别再重贴正文**。
       * 原来只是加一句"再贴一遍"然后把整块正文又贴一次 —— 不重复内容但白吃 token。
       * 现在：命中的每一条都已经推过、且最近一次 <10 分钟 → 只回「刚给过同一条（id），没有新增」+ 一行摘要。
       */
      const within10min = newestPush > 0 && Date.now() - newestPush < 10 * 60 * 1000;
      // 2026-10-30（B-4）：她**明确要展开**（detail=true）时绕过这个短路，别吞掉正文
      // 2026-11-02：`includeHidden=true`（翻历史语义）也必须绕过这个短路，否则「翻历史」永远只回一句「刚给过」。
      if (alreadyAll && within10min && opts?.detail !== true && opts?.includeHidden !== true) {
        const ids = hits.slice(0, 3).map((h) => String(h.id)).join('/');
        const first = hits[0];
        const shortBlock = `刚给过同一条（${ids}），没有新增。一句话：`
          + `${String(first.text || '').slice(0, 40)}（${first.src?.file}:${first.src?.line}）`
          + String.fromCharCode(10) + '要再展开就加 detail=true，或者换个说法问。';
        if (cacheable && this.recallDataRevision() === dataRev && this.recallPolicyRevision() === policyRev) {
          this.toolRecallCache.set(cacheKey, { at: Date.now(), block: shortBlock, count: hits.length, matches });
        }
        return { block: shortBlock, count: hits.length, matches, topScore: Number(hits[0]?.final ?? 0) };
      }
      if (alreadyAll) block = '（这几条本轮已经给过你一次，下面是再贴一遍）' + String.fromCharCode(10) + block;
    }
    return { block, count: hits.length, matches, topScore: Number(hits[0]?.final ?? 0) };
  }

  /**
   * 2026-10-30 修复（P0-#5）：这条 id 本轮是不是已经给过她了。
   * 过期的顺手删掉（TTL 之外算「新的一轮」）。
   */
  private wasPushed(id: string, nowMs = Date.now()): boolean {
    const key = String(id || '');
    if (!key) return false;
    const at = this.pushedIds.get(key);
    if (at === undefined) return false;
    if (nowMs - at > PUSHED_TTL_MS) {
      this.pushedIds.delete(key);
      return false;
    }
    return true;
  }

  /**
   * 2026-10-30 修复（B-1）**召回不许改写自己的输入**：给检索一份"命中历史清零"的副本。
   *
   * 证据（Lead 到 syscall 级）：「附伤」这种单词查询 bigram 只有一个 → 所有命中 `cov=1.0` 平局
   * → 名次只能靠 `lastHitAt` 的衰减打破；而**每次召回都会往 entries.hits.jsonl 追加一行**，
   * 于是下一次的 `lastHitAt` 变了 → 平局翻转 → 同一个 query 连问会换一条答案（自激反馈）。
   * 做法：检索只用 `hits=0 / lastHitAt=''` 的副本，排序变成「内容 + 时间」的纯函数；
   * 缓存条目里的 `hits/lastHitAt` 照旧保留，晋升、衰减措辞、面板读数都不受影响。
   */
  private rankPoolOf(entries: Entry[]): Entry[] {
    let needCopy = false;
    for (const e of entries) {
      if (Number(e.hits || 0) > 0 || e.lastHitAt) {
        needCopy = true;
        break;
      }
    }
    /**
     * ⚠️ 2026-10-30 二次修（B-1 x C-1）：**不再清零 **（也不再清零 hits）。
     * 清零会让旧条目按  算衰减 → 分数整体掉一大截（实测 0.16 → 0.10），撞上 S-3 的新地板后
     * 「状态卡那半」这类真答案直接消失。确定性改由另外三条保证：
     *   · 候选池放宽（cap ≥12）→ 截断不在 rerank 内部发生；
     *   · （分数 → 时间 → id，与命中历史无关）；
     *   · （同 query 10 分钟钉住结果）。
     * 保留这个钩子只做不再需要副本的短路，语义是：**检索输入就是缓存条目本身**。
     */
    void needCopy;
    return entries;
  }

  /**
   * 2026-10-30 修复（B-1）**确定性平局键**：分数相同就按「时间新→旧 → id 小→大」。
   * 这两个键跟"被命中过几次"无关，所以同一 query 在任何时候跑都得到同一顺序。
   */
  private sortHitsDeterministic(hits: Hit[]): Hit[] {
    return hits.sort((a, b) => {
      const fa = Number((a as Hit & { final?: number }).final) || 0;
      const fb = Number((b as Hit & { final?: number }).final) || 0;
      if (fb !== fa) return fb - fa;
      const ta = Date.parse(String(a.t || '')) || 0;
      const tb = Date.parse(String(b.t || '')) || 0;
      if (tb !== ta) return tb - ta;             // 同分：新的优先（确定性，与命中历史无关）
      return String(a.id).localeCompare(String(b.id));
    });
  }

  /**
   * 2026-10-30 修复（B-1）**同一 query 短时间内必须给同一答案**：工具路结果缓存（10 分钟）。
   *
   * 为什么不能只靠排序：抖动源在 `memory/search.ts`（`jitterOf(query, 分钟桶)` 每分钟变一次）
   * 和候选池的插入顺序（`rerank.ts` 的字面通道按 entries 顺序入池），world.ts 改不到那一层。
   * 所以这里加一道"结果钉住"：同一个 (query, 场子, detail) 在 10 分钟内直接复用上次的结果，
   * 配合下面的确定性排序（分数 → 时间 → id），做到**连问 8 次完全一致**。
   * 代价：同一个查询在 10 分钟窗口内看不到"刚刚新入库"的记忆（换句话问就会重新检索）。
   */
  private toolRecallCache = new Map<string, { at: number; block: string; count: number; matches: Entry[] }>();

  /**
   * 2026-10-30 修复（M-2）：从她自己的发送记录里取**收件人**。
   * 依据（真实账本）：`desktop-pet.self` 的正文是 `做了:qq_send` 这类动作名，
   * 但**入参里带着 `to`**（`qq_send` 里大半带 `to:"private:某人的号"`）。
   * 这里按几种真实形状取：`"to":"group:123"` / `to=group:123` / `to「…」`，取不到就返回空串（宁可不记）。
   */
  private recipientOfSendEvent(e: EventEnvelope): string {
    const meta = (e.meta || {}) as Record<string, unknown>;
    const rawArgs = meta.args ?? meta.arguments ?? meta.params ?? null;
    const candidates: string[] = [];
    if (rawArgs && typeof rawArgs === 'object') {
      const to = (rawArgs as Record<string, unknown>).to;
      if (typeof to === 'string') candidates.push(to);
    }
    const text = String(e.text || '');
    // 正文里可能内联了入参（`做了:qq_send {"to":"private:某人的号",...}`）
    for (const m of text.matchAll(/[\"']?to[\"']?\s*[:=]\s*[\"']?((?:group|private):\d{5,12}|桌宠|desktop-pet)/g)) candidates.push(m[1]);
    for (const c of candidates) {
      const v = String(c || '').trim();
      if (/^(?:group|private):\d{5,12}$/i.test(v) || /^(?:桌宠|desktop-pet|pet)$/i.test(v)) return v;
    }
    return '';
  }

  /**
   * 2026-10-30（L-1）**冷库触发新口径**（桌宠亲口的：它说它常常不知道该说「上次」）：
   *   主触发 = **锚点词 / 专有名词在 query 里字面出现**（`记忆钩子目录.md` 的别名、人名、文件名、地名）；
   *   次触发 = 语义回指（上次/之前/还记得…）**只能加速，不许单独触发**；
   *   无锚点、无专有名词 → **永不翻冷库**（哪怕出现"上次"）。
   * 所以这里只负责"把锚点凑齐"，翻不翻由 `coldRecall` 再判一次（它内部还带六条豁免）。
   */
  /**
   * 给命中补「短句柄 + 证据等级」（2026-10-30 深夜，Lead）：
   *   · `handle`：4 位稳定短码（`#K3M7`），替掉 20+ 字符的长 id
   *   · `prov`  ：亲历 / 转述 / 知识 / 不明 —— 决定她能不能说成"我知道"
   * 两样都读 sidecar（`provenance.jsonl` 带 mtime 缓存），读不到就留空（不编）。
   */
  private decorateHits(hits: Hit[]): void {
    if (!hits || hits.length === 0) return;
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return;
    try {
      const ids = hits.map((h) => String(h.id ?? '')).filter(Boolean);
      const table = buildHandleTable(ids);
      let prov = new Map<string, SidecarRow>();
      try {
        prov = sidecarById(join(dir, 'provenance.jsonl'));
      } catch {
        prov = new Map();
      }
      for (const h of hits) {
        const id = String(h.id ?? '');
        if (!id) continue;
        (h as Hit & { handle?: string }).handle = table.byId.get(id) ?? '';
        const rec = prov.get(id);
        const kind = rec ? String(rec.kind ?? '') : '';
        if (kind) (h as Hit & { prov?: string }).prov = kind;
      }
    } catch {
      /* 装饰失败不影响检索本身 */
    }
  }

  /**
   * 别名写入（2026-10-30 深夜，Lead）：往 `记忆钩子目录.md` 的表格里追加一行。
   *
   * 为什么直接写她的文件而不是另建 sidecar：
   *   那个文件**是她自己认的「别忘了」清单**（桌宠原话），人也要能直接读、直接改。
   *   如果我们偷偷存到别的文件，她下次打开本子看不到自己加过的别名 → 会重复加、会困惑。
   *
   * 安全：
   *   · 写前备份 `<文件>.bak-<时间戳>`
   *   · 只在「## 目录」那节的表格末尾追加；节不存在就新建一节
   *   · 解析回来验证：写完再读一遍，确认新别名真的能被 aliasLookup 命中
   */
  /**
   * 入库那一刻自动挂别名（2026-11-04 主人定：别名不许靠事后想起来补）。
   *
   * 规则：只给「锚定」条目（她自己的话）挂；从正文里挑 1~3 个 4~12 字的实词片段当别名；
   * 归一化后已存在的说法不重复写（交给 aliasAppend 合并到同一行）。
   * 自动挂的行会标「（入库自动）」，她翻本子能一眼看出哪些是机器挂的。
   */
  private autoAliasForNew(res: { added: number; entries: Entry[] }): number {
    if (!res || !res.added || !Array.isArray(res.entries)) return 0;
    const addedList = res.entries.slice(res.entries.length - res.added) as Array<Entry & { tags?: string[] }>;
    let n = 0;
    for (const e of addedList) {
      const id = String(e.id ?? '');
      if (!/^(e_|q_)/.test(id)) continue;
      const tags = Array.isArray(e.tags) ? e.tags.map(String) : [];
      const anchored = tags.includes('锚定') || tags.includes('含上下文');
      if (!anchored) continue;
      const body = String(e.text ?? '').split('〔前〕')[0];
      const clauses = body
        .split(/[，。！？；、\n]/)
        .map((x) => x.trim())
        .map((x) => x.replace(/^(我|你|他|她|它|我们|你们|咱们|这是|这个|那个|就是|所以|但是|而且|然后|其实|反正|总之|不过|而且|可能|应该)/, '').trim())
        .filter((x) => x.length >= 4 && x.length <= 12)
        .filter((x) => !/^[的了着过吗呢吧啊呀哦嘛哦]+$/.test(x));
      const picked: string[] = [];
      for (const c of clauses) {
        if (picked.some((p) => p === c || p.includes(c) || c.includes(p))) continue;
        picked.push(c);
        if (picked.length >= 3) break;
      }
      for (const a of picked) {
        const r = this.aliasAppend(id, a);
        if (r.ok && !/早就|已经有这个说法/.test(String(r.msg))) n += 1;
      }
    }
    if (n > 0) this.host?.log.info?.(`[鱼脑·别名] 入库自动挂了 ${n} 个说法`);
    return n;
  }

  private aliasAppend(entryId: string, alias: string): { ok: boolean; msg: string; total?: number } {
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    const ws = dir ? join(dir, '..') : '';
    if (!ws) return { ok: false, msg: '记忆目录没配，找不到钩子目录。' };
    const file = join(ws, '记忆钩子目录.md');
    try {
      let text = existsSync(file) ? readFileSync(file, 'utf8') : '# 记忆钩子目录\n\n## 目录\n\n| 钩子（别人可能怎么问） | 记忆条目 id | 一句话 |\n|---|---|---|\n';
      // 备份（失败就不写：宁可这次没加上，也不要改坏她的本子）
      try {
        copyFileSync(file, `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
      } catch {
        /* 首次创建时没有旧文件，正常 */
      }
      // 归一化：去空格标点、全角转半角、小写 —— 同一个说法只许有一行
      const normA = (x: string) => String(x ?? '')
        .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
        .replace(/[\s]/g, '')
        .replace(/[，。！？、；：""''（）《》·.,!?;:'"()<>\[\]{}]/g, '')
        .toLowerCase();
      const want = normA(alias);
      const row = `| ${alias} | ${entryId} | （补的别名） |`;
      // 找已挂同一 id 的行 → 把别名并进那一行（避免同一 id 散成很多行）
      const lines = text.split(/\r?\n/);
      let merged = false;
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        if (!ln.trim().startsWith('|')) continue;
        const cells0 = ln.split('|');
        const sameAlias = cells0.length >= 4 && cells0[1].split(/[/、,，;；]/).some((a) => normA(a) === want);
        if (sameAlias && !ln.includes(entryId)) {
          // 这个说法已经挂在别的条目上 → 不新建行，把新目标并进同一行（也指向）
          const idsCell = String(cells0[2] ?? '');
          if (!idsCell.includes(entryId)) {
            cells0[2] = ` ${idsCell.trim()} / ${entryId} `;
            lines[i] = cells0.join('|');
            writeFileSync(file, lines.join('\n'), 'utf8');
            this.aliasIdxCache = null;
            this.hookAnchorsCache = null;
            const idx2 = loadHookIndex(ws);
            return { ok: true, msg: `「${alias}」已经有这个说法了，已把它并到同一行（也指向 ${entryId}）`, total: idx2.rows.length };
          }
          return { ok: true, msg: `「${alias}」早就是这个条目的说法了`, total: 0 };
        }
        if (!ln.includes(entryId)) continue;
        const cells = ln.split('|');
        if (cells.length < 4) continue;
        const anchors = String(cells[1] ?? '').trim();
        if (!anchors) continue;
        if (anchors.split(/[/、,，;；]/).map((s) => s.trim()).includes(alias)) {
          return { ok: true, msg: `「${alias}」早就挂在这个条目上了，不用再加`, total: 0 };
        }
        cells[1] = ` ${anchors} / ${alias} `;
        lines[i] = cells.join('|');
        merged = true;
        break;
      }
      if (!merged) {
        // 追加到「## 目录」那节的表格末尾；没有就追加到文末
        const dirIdx = lines.findIndex((l) => /^##\s*目录/.test(l.trim()));
        if (dirIdx >= 0) {
          let last = dirIdx;
          for (let i = dirIdx; i < lines.length; i++) {
            if (lines[i].trim().startsWith('|')) last = i;
          }
          lines.splice(last + 1, 0, row);
        } else {
          lines.push('', '## 目录', '', '| 钩子（别人可能怎么问） | 记忆条目 id | 一句话 |', '|---|---|---|', row);
        }
      }
      writeFileSync(file, lines.join('\n'), 'utf8');
      this.aliasIdxCache = null;
      this.hookAnchorsCache = null;
      // 写完自证：读回来确认新别名真能命中
      const idx = loadHookIndex(ws);
      const isHandle = !/^(e_|q_)/.test(entryId);
      // 识海点编号不进 hooks 解析器的 id 表（它只认 e_/q_），这种行以"文件里真有这行"为准
      const okNow = isHandle
        ? readFileSync(file, 'utf8').split(/\r?\n/).some((l) => l.trim().startsWith('|') && l.includes(alias) && l.includes(entryId))
        : idx.rows.some((r) => r.ids.includes(entryId) && r.anchors.some((a) => a === alias));
      if (!okNow) return { ok: false, msg: '写进去了但读回来没对上（格式可能被破坏），先别信这个别名，我去查一下文件。' };
      return { ok: true, msg: '', total: idx.rows.length };
    } catch (err) {
      return { ok: false, msg: `写别名失败（${(err as Error)?.message || err}），钩子目录没动。` };
    }
  }

  /** 读当前所有别名行（给 fish_note(action="alias") list 用，带 10 分钟缓存）。 */
  private aliasRows(): Array<{ anchors: string[]; ids: string[]; note: string }> {
    const now = Date.now();
    if (!this.aliasIdxCache || now - this.aliasIdxCache.at > 10 * 60 * 1000) {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      const ws = dir ? join(dir, '..') : '';
      let rows: Array<{ anchors: string[]; ids: string[]; note: string }> = [];
      try {
        if (ws) rows = loadHookIndex(ws).rows;
      } catch {
        rows = [];
      }
      this.aliasIdxCache = { at: now, rows };
    }
    return this.aliasIdxCache.rows;
  }

  /**
   * 别名直达（2026-10-30 深夜，Lead）：query 命中她在 `记忆钩子目录.md` 里写的别名时，
   * 返回那些别名挂的条目 id，让召回把它们置顶。
   *
   * 为什么这条最硬：别名是**她自己写的「别人可能怎么问」**，是人工确认过的指代关系，
   * 比 BM25/向量那些统计信号可靠。实测 17 条换说法：纯字面 7/17，加别名 8/17。
   * 没命中 → 返回 []，对召回完全无影响。
   */
  /**
   * 别名直达（2026-10-30 深夜，Lead）：query 命中她在 `记忆钩子目录.md` 里写的别名时，
   * 返回那些别名挂的条目 id，让召回把它们置顶。
   *
   * 为什么这条最硬：别名是**她自己写的「别人可能怎么问」**，是人工确认过的指代关系，
   * 比 BM25/向量那些统计信号可靠。实测 17 条换说法：纯字面 7/17，加别名 8/17。
   * 没命中 → 返回 []，对召回完全无影响。
   *
   * ⚠️ 2026-10-30 深夜补：别名挂的条目可能**已经进了冷库**（今天真的发生了两次）——
   *   所以这里只返回 id，由 recall 侧的热库/冷库兜底去取正文。
   */
  private hookPinIds(query: string): string[] {
    const now = Date.now();
    if (!this.aliasIdxCache || now - this.aliasIdxCache.at > 10 * 60 * 1000) {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      const ws = dir ? join(dir, '..') : '';
      let rows: Array<{ anchors: string[]; ids: string[]; note: string }> = [];
      try {
        if (ws) rows = loadHookIndex(ws).rows;
      } catch {
        rows = [];
      }
      this.aliasIdxCache = { at: now, rows };
    }
    try {
      const hits = aliasLookup(query, '', { index: { rows: this.aliasIdxCache.rows } });
      return aliasIds(hits);
    } catch {
      return [];
    }
  }

  /**
   * 把别名指向的 id 取成条目的兜底（2026-10-30 深夜）：
   *   热库有 → 直接用；热库没有 → 按 id 去冷库找（别名是"她认的别忘了"，**不许因为搬库就失效**）。
   * 找不到就跳过（不编）。
   */
  private lookupByIds(ids: string[]): Entry[] {
    if (!ids.length) return [];
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return [];
    try {
      return withFileSetBarrier(dir, () => {
        const want = new Set(ids.map(String));
        const current = this.memoryEntries().filter(entry => want.has(entry.id));
        for (const entry of current) want.delete(entry.id);
        const hot = uniqueRecallEntries(current);
        if (!want.size) return hot;
        try {
          return hot.concat(uniqueRecallEntries(loadCold(dir).filter(entry => want.has(entry.id))));
        } catch {
          return hot;
        }
      });
    } catch {
      return [];
    }
  }

  private hookAnchors(): string[] {
    const now = Date.now();
    if (this.hookAnchorsCache && now - this.hookAnchorsCache.at < 10 * 60 * 1000) {
      return this.hookAnchorsCache.words;
    }
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    const ws = dir ? join(dir, '..') : '';
    const words = new Set<string>();
    try {
      if (ws) {
        const f = join(ws, '记忆钩子目录.md');
        if (existsSync(f)) {
          // 别名表是散在表格/列表里的短词：取「2~8 字的连续汉字」和「e_ 开头的条目 id」
          for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
            for (const m of line.matchAll(/[\p{Script=Han}A-Za-z0-9]{2,8}/gu)) {
              const w = m[0];
              if (/^[\p{Script=Han}]{2,8}$/u.test(w) || /^e_\d{8}_[\w]+$/i.test(w)) words.add(w);
            }
          }
        }
      }
      // 人名/场子名也当专有名词（身份册 + 别名表）
      try {
        const book = this.identityBook();
        for (const p of book?.people.values() ?? []) {
          for (const n of p.names) if (n && n.length >= 2) words.add(String(n));
        }
      } catch {
        /* 身份册读不出来就算了 */
      }
      try {
        for (const name of this.chatAlias?.keys() ?? []) {
          const n = String(name);
          if (n.length >= 2 && n.length <= 12) words.add(n);
        }
      } catch {
        /* 别名表没有就算了 */
      }
    } catch {
      /* 读不出来就当没有锚点 */
    }
    // 去噪：太常见的泛词不当锚点
    const NOISE = /^(主人|别人|那个|这个|什么|怎么|今天|昨天|上次|之前|事情|东西|问题|感觉)$/;
    const list = [...words].filter((w) => !NOISE.test(w)).slice(0, 200);
    this.hookAnchorsCache = { at: now, words: list };
    return list;
  }

  /**
   * 2026-10-30（L-1）**同源去重**（Lead 最高优先级）：
   * 真实库里同一条记忆常常有"正文版 + notes 版"（比如 `桌宠.md:128` 与它的手写总结），
   * 两条一起占掉 cap=2 就等于只给了一条线索。
   * 判据：同一 `src.file` 且行号差 ≤3，**或**正文相似度 ≥0.8（bigram Dice）→ 只留一条。
   * 保留优先级：正文（region ≠ note）> notes；同级取正文更长的。
   */
  private dedupeSameOrigin(hits: Hit[]): Hit[] {
    const bigramsOf = (t: string): Set<string> => {
      const out = new Set<string>();
      const x = String(t || '').replace(/\s+/g, '');
      for (let i = 0; i + 2 <= x.length; i += 1) out.add(x.slice(i, i + 2));
      return out;
    };
    const dice = (a: Set<string>, b: Set<string>): number => {
      if (!a.size || !b.size) return 0;
      let inter = 0;
      for (const g of a) if (b.has(g)) inter += 1;
      return (2 * inter) / (a.size + b.size);
    };
    const keep: Hit[] = [];
    const bags = new Map<string, Set<string>>();
    const sorted = [...hits].sort((x, y) => {
      const xn = String(x.region || '') === 'note' ? 1 : 0;
      const yn = String(y.region || '') === 'note' ? 1 : 0;
      if (xn !== yn) return xn - yn;                                  // 正文优先
      return (Number((y as Hit & { final?: number }).final) || 0) - (Number((x as Hit & { final?: number }).final) || 0);
    });
    for (const h of sorted) {
      const file = String(h.src?.file || '');
      const line = Number(h.src?.line || 0);
      const bag = bigramsOf(String(h.text || ''));
      const dup = keep.some((k, i) => {
        const kf = String(k.src?.file || '');
        const kl = Number(k.src?.line || 0);
        const sameFile = kf && file && kf === file && Math.abs(kl - line) <= 3;
        const sim = dice(bag, bags.get(String(k.id)) || new Set());
        return sameFile || sim >= 0.8;
      });
      if (dup) continue;
      bags.set(String(h.id), bag);
      keep.push(h);
    }
    return keep;
  }

  /**
   * 2026-10-30（L-1）把冷库条目并进命中（**只在锚点/专有名词字面命中时才会被调用**）。
   * 冷库条目的 `score` 已经 ×0.6、最多 3 条、跨场子不带正文（模块里做的，这里不再放宽）。
   */
  private coldAnchorsFor(query: string): string[] {
    if (this.opts.cfg.memory?.recall?.coldLookup === false) return [];
    return this.hookAnchors().filter(anchor => anchor && query.includes(anchor));
  }

  private readColdRecall(args: Parameters<typeof coldRecall>[0]): ReturnType<typeof coldRecall> {
    return coldRecall(args);
  }

  private coldHitsFor(q: string, hotHits: Hit[], chat: string, throttleMs: number): Hit[] {
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return [];
    const hitAnchors = this.coldAnchorsFor(q);
    // 新口径：**没有锚点/专有名词字面命中 → 永不翻冷库**（"上次"这类语义回指不许单独触发）
    if (!hitAnchors.length) return [];
    const cacheKey = JSON.stringify({ dir, q, chat, owner: this.ownerQq(), anchors: hitAnchors, hot: hotHits.map(h => Number((h as Hit & { final?: number }).final) || 0), throttleMs });
    const cached = this.coldRecallCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 1200) return cached.hits;
    let res;
    try {
      res = this.readColdRecall({
        text: q,
        hotHits: hotHits.map((h) => ({ final: Number((h as Hit & { final?: number }).final) || 0 })),
        memDir: dir,
        chat: chat || undefined,
        ownerQq: this.ownerQq(),
        alias: this.chatAlias ?? undefined,
        anchors: hitAnchors,
        lastColdAt: throttleMs > 0 ? this.lastColdLookupAt : 0,
        need: { throttleMs },
      });
    } catch (err) {
      this.host?.log.debug?.(`冷库回捞失败（不影响热库）：${(err as Error).message}`);
      return [];
    }
    if (!res.need || !res.items.length) {
      if (res.need) this.host?.log.info(`[鱼脑·冷库] 翻库原因：${res.reason}（命中 0 条，读分片 ${res.shardsRead} 个）`);
      return [];
    }
    this.lastColdLookupAt = Date.now();
    this.runCounters.coldLookups += 1;
    this.host?.log.info(`[鱼脑·冷库] 翻库原因：${res.reason}（命中 ${res.items.length} 条，读分片 ${res.shardsRead} 个）`);
    const converted = res.items.map((it) => ({
      id: String(it.id),
      text: it.crossChat ? `（跨场子·不搬原句）${String(it.chat || '')}` : String(it.text || ''),
      region: 'cold',
      level: 'normal',
      weight: 1,
      hits: 0,
      t: String(it.t || ''),
      gua: 0,
      src: { file: String(it.src?.file || ''), line: Number(it.src?.line || 0), speaker: '', chat: String(it.chat || ''), chatRaw: String(it.chat || '') },
      lex: 0,
      seed: 0,
      nodeW: 1,
      guaPenalty: 1,
      suppress: 1,
      regionBoost: 1,
      grounding: 0,
      spread: 0,
      // 冷库条目按模块给的 ×0.6 分数，但**锚点字面命中**是强信号（问她那个会吼的剑就是这个意思），
      // 给它 0.9 让它排到前面 —— 否则永远被热库的 0.9 挤在 cap 外面（实测就是翻到了但看不见）。
      final: 0.9,
      ...(it.crossChat ? { crossChat: true } : {}),
    } as Hit));
    this.coldRecallCache.set(cacheKey, { at: Date.now(), hits: converted });
    if (this.coldRecallCache.size > 128) this.coldRecallCache.delete(this.coldRecallCache.keys().next().value as string);
    return converted;
  }

  /** 场子状态目录：`workspace/state/`（**不放 memory/** —— 免得被当成记忆进召回池）。 */
  private stateDirPath(): string {
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return '';
    return join(dir, '..', 'state');
  }

  /** 当前场子（用 liveConvs 最新的那个；没有就用 recentPeople 里最新的）。返回 scopeKey。 */
  private currentScopeKey(): string {
    const now = Date.now();
    let key = '';
    let best = 0;
    for (const [k, t] of this.liveConvs) {
      if (now - t <= 20 * 60 * 1000 && t > best) {
        best = t;
        key = k;
      }
    }
    if (key && this.recentPeople.has(key)) return key;
    let fb = 0;
    for (const [k, rec] of this.recentPeople) {
      if (now - rec.at <= 30 * 60 * 1000 && rec.at > fb) {
        fb = rec.at;
        key = k;
      }
    }
    return key;
  }

  /**
   * 2026-10-30（S-4）**写场子状态文件**（模板、零模型；≤200 字；同状态同文本）。
   * 触发：同一场子 12 分钟没写过，或该场子又攒了 10 条消息（`archiveTick` 里调）。
   */
  private async writeStateCard(scopeKey: string): Promise<void> {
    const epoch = this.timerEpoch;
    if (!scopeKey) return;
    if (this.opts.cfg.brain?.stateCard?.enabled === false) return;
    const rec = this.recentPeople.get(scopeKey);
    if (!rec || !rec.people.length) return;
    const dir = this.stateDirPath();
    if (!dir) return;
    const now = Date.now();
    const prev = this.stateCardWritten.get(scopeKey);
    const grew = rec.people.length - (prev?.count ?? 0);
    const longEnough = !prev || now - prev.at > 12 * 60 * 1000;
    if (prev && !longEnough && grew < 10) return; // 12 分钟内且没攒够 10 条 → 不写

    const coarse = (at: number): string => {
      const min = Math.max(0, (now - at) / 60000);
      if (min <= 3) return '刚刚';
      if (min <= 15) return '刚才';
      return '早先';
    };
    const last = rec.people[rec.people.length - 1];
    const half = String(last.text || '').trim().slice(0, 40);
    const spoke = this.selfSpokeAt.get(scopeKey) ?? 0;
    const pending = spoke < last.at;
    const lines = [
      `# 场子状态：${String(rec.label || scopeKey).slice(0, 24)}`,
      `- 最近：${last.name} ${coarse(last.at)}${half ? `说「${half}」` : '在'}`,
      `- 这局攒了 ${rec.people.length} 条消息（最早 ${coarse(rec.people[0]?.at ?? last.at)}）`,
      pending ? '- 悬着：上面那句她还没回' : '- 已经回过了',
    ];
    let text = lines.join(String.fromCharCode(10));
    if (text.length > 200) text = `${text.slice(0, 197)}…`;
    try {
      await mkdir(dir, { recursive: true });
      if (epoch !== this.timerEpoch) return;
      await writeFile(join(dir, `${scopeKey}.md`), text, 'utf8');
      if (epoch !== this.timerEpoch) return;
      this.stateCardWritten.set(scopeKey, { at: now, count: rec.people.length });
      this.stateCardWrites += 1;
      this.stateCardCache = null;
      this.host?.log.debug?.(`[鱼脑·状态卡] 写入 ${scopeKey}.md（第 ${this.stateCardWrites} 次，${text.length} 字）`);
    } catch (err) {
      if (epoch !== this.timerEpoch) return;
      this.host?.log.debug?.(`[鱼脑·状态卡] 写入失败（不影响召回）：${(err as Error).message}`);
    }
  }

  /**
   * 2026-10-30（S-4）**读当前场子的状态卡**（≤200 字，5 分钟缓存 + 同文本稳定）。
   * 返回空串 = 没有这一份 / 关掉了。**本轮没有任何模板引用它**（休眠）。
   */
  private stateCardBlock(): string {
    if (this.opts.cfg.brain?.stateCard?.enabled === false) return '';
    const key = this.currentScopeKey();
    if (!key) return '';
    const now = Date.now();
    if (this.stateCardCache && this.stateCardCache.key === key && now - this.stateCardCache.at < 5 * 60 * 1000) {
      return this.stateCardCache.block;
    }
    const dir = this.stateDirPath();
    if (!dir) return '';
    let block = '';
    try {
      const f = join(dir, `${key}.md`);
      if (existsSync(f)) {
        // 2026-11-03（6b）过期就不注入，并且一律带「截至几点」：
        // 这张卡只在「12 分钟或攒够 10 条」时才重写，冷场子会停在上次的样子，
        // 长得像实时状态最容易把她骗到（她看到 15:10 的「刚刚说」以为是此刻）。
        const st = statSync(f);
        const ageMin = (now - st.mtimeMs) / 60000;
        if (st.size > 0 && ageMin <= 90) {
          block = readFileSync(f, 'utf8').trim();
          if (block.length > 200) block = `${block.slice(0, 197)}…`;
          const d = new Date(st.mtimeMs);
          const hh = String(d.getHours()).padStart(2, '0');
          const mm = String(d.getMinutes()).padStart(2, '0');
          const age = ageMin < 1 ? '刚刚' : `${Math.round(ageMin)} 分钟前`;
          block = `〔场子状态快照 · 截至 ${hh}:${mm}（${age}）〕` + String.fromCharCode(10) + block;
          this.stateCardReads += 1;
          this.host?.log.debug?.(`[鱼脑·状态卡] 读 ${key}.md（第 ${this.stateCardReads} 次，${block.length} 字，${age}）`);
        } else if (st.size > 0) {
          this.host?.log.debug?.(`[鱼脑·状态卡] ${key}.md 已过期（${Math.round(ageMin)} 分钟），本轮不注入`);
        }
      }
    } catch {
      /* 读不出来就当没有 */
    }
    this.stateCardCache = { at: now, key, block };
    return block;
  }

  /**
   * 2026-10-30（S-5）**一行接续摘要**：距她上次开口 >5 分钟、而这场子又有新消息 →
   * 「这场子刚说到：<半句>」（≤60 字）。她要的是"卡回来后立刻接上"。
   * **本轮没有任何模板引用它**（休眠）。
   */
  private resumeLineBlock(): string {
    if (this.opts.cfg.brain?.resumeLine?.enabled === false) return '';
    const key = this.currentScopeKey();
    if (!key) return '';
    const rec = this.recentPeople.get(key);
    const last = rec?.people[rec.people.length - 1];
    if (!last) return '';
    const spoke = this.selfSpokeAt.get(key) ?? 0;
    const now = Date.now();
    const quietMs = now - (spoke || 0);
    // 没说过话的场子不算"卡回来"（没有"上次开口"这个参照点）
    if (!spoke || quietMs < 5 * 60 * 1000) return '';
    if (last.at <= spoke) return ''; // 她说完之后没人再说话 = 不存在"新消息"
    const stamp = `${last.at}|${spoke}|${rec.label}`;
    if (this.resumeCache && this.resumeCache.key === key && this.resumeCache.stamp === stamp
      && now - this.resumeCache.at < 5 * 60 * 1000) {
      return this.resumeCache.line;
    }
    const half = String(last.text || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    let line = half ? `这场子刚说到：${last.name}「${half}」` : '';
    if (line.length > 60) line = `${line.slice(0, 57)}…`;
    this.resumeCache = { at: now, key, stamp, line };
    return line;
  }

  /**
   * 2026-10-30（D-1 正式版）**入库前批量问冷库**：用 `memory/splitdb.ts` 的 `coldContains()`。
   *   · 按 id + 内容指纹（`fpOfEntry()`）一次问一批，命中任一 → 跳过（不许双份）；
   *   · **读冷库异常 → 整批跳过**（宁可少入库，不许热冷双份），并告警；
   *   · `t >= 2026-10-29` 的条目**不问冷库**（今天/最近的新消息必须能正常入库）。
   * 返回 { keep, skipped }。
   */
  private filterNewAgainstCold(dir: string, batch: Entry[]): { keep: Entry[]; skipped: number } {
    if (!batch.length) return { keep: [], skipped: 0 };
    const RECENT = '2026-10-29';
    const recent = batch.filter((e) => String(e.t || '') >= RECENT);
    const old = batch.filter((e) => String(e.t || '') < RECENT);
    if (!old.length) return { keep: recent, skipped: 0 };
    const ids = old.map((e) => String(e.id));
    const fps: string[] = [];
    for (const e of old) {
      try {
        const info = fpOfEntry(e);
        if (info && info.fp) fps.push(String(info.fp));
      } catch {
        /* 单条算不出指纹就只靠 id 判 */
      }
    }
    let hit;
    try {
      hit = coldContains({ memDir: dir, ids, fingerprints: fps });
    } catch (err) {
      this.host?.log.warn(
        `[鱼脑·入库] 冷库判定异常 → **整批跳过** ${old.length} 条（宁可少入库，不许热冷双份）：${(err as Error).message}`
      );
      return { keep: recent, skipped: old.length };
    }
    const hitIds = new Set(hit.ids.map(String));
    const hitFps = new Set(hit.fingerprints.map(String));
    const keep: Entry[] = [...recent];
    let skipped = 0;
    for (const e of old) {
      let fp = '';
      try {
        fp = String(fpOfEntry(e)?.fp || '');
      } catch {
        fp = '';
      }
      if (hitIds.has(String(e.id)) || (fp && hitFps.has(fp))) {
        skipped += 1;
        continue;
      }
      keep.push(e);
    }
    return { keep, skipped };
  }

  /**
   * 2026-10-30（D-1，备用）冷库指纹：`ids`（稳定 id）+ `texts`（去空白的正文前缀）。
   * 空冷库返回**空集合**（"确定没有"）；**读失败返回 null**（"拿不准"→ 调用方不许打新条目）。
   */
  private coldKeys(dir: string, fresh = false): { ids: Set<string>; texts: Set<string> } | null {
    const now = Date.now();
    if (!fresh && this.coldKeysCache && now - this.coldKeysCache.at < 10 * 60 * 1000) {
      return { ids: this.coldKeysCache.ids, texts: this.coldKeysCache.texts };
    }
    try {
      const cold = loadCold(dir) as Entry[];
      const ids = new Set<string>();
      const texts = new Set<string>();
      for (const e of cold) {
        if (!e) continue;
        if (e.id) ids.add(String(e.id));
        const t = String(e.text || '').replace(/\s+/g, '').slice(0, 200);
        if (t) texts.add(t);
      }
      this.coldKeysCache = { at: now, ids, texts };
      return { ids, texts };
    } catch (err) {
      this.host?.log.warn(`[鱼脑·入库] 读冷库失败 → 本轮**不打任何新条目**（宁可少一条，也不要热冷双份）：${(err as Error).message}`);
      return null;
    }
  }

  /**
   * 2026-10-30（D-1）**把"冷库已经有"的条目从热库剔掉**（只剔热库，不删冷库）。
   * 为什么必须做：事故后热库里躺着 724 条与冷库同 id 的重复；不剔掉的话
   * ①检索会重复 ②下次迁移又会把同一批搬来搬去。
   * 做法：读 entries.jsonl 原文 → 丢掉 id 命中冷库的行 → **先备份**再原子写回。
   */
  private async pruneHotDuplicatesOfCold(dir: string, entriesFile: string, cold: { ids: Set<string> }): Promise<number> {
    // Same ID is not proof of equal contents. Without a shared cold/hot commit
    // protocol, deletion can discard a correction or race a cold-file update.
    if (cold.ids.size) this.host?.log.warn('COLD_TRANSACTION_UNAVAILABLE: 暂停热库剔重，保留热库条目');
    return 0;
  }

  private checkFact(sentence: string, to: string): string {
    const q = String(sentence || '').trim();
    if (!q) return '给我那句话（text），我才好核。';
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    let raw: Entry[] = [];
    try {
      raw = loadEntries(join(dir, 'entries.jsonl')).filter((e) => !e.invalid && !(e as Entry & { hidden?: boolean }).hidden);
    } catch {
      return '读不到记忆库（entries.jsonl），这次没法核 —— 按"我记不准"说。';
    }
    if (!raw.length) return '记忆库还是空的（0 条），这句没有支撑 —— 别说得像记得。';
    let hits: Hit[] = [];
    try {
      const index = this.indexFor(raw, { fresh: true });
      // 用关键词先抽（整句直接查会被虚词稀释），再退回原句
      const kw = this.keywordQuery(q);
      const tryOne = (qq: string) => recallReranked(raw, qq, { index, poolTopK: 12, covMin: 0.08, cap: 3, stripEcho: true });
      hits = tryOne(kw || q).hits;
      if (!hits.length && kw && kw !== q) hits = tryOne(q).hits;
    } catch {
      return '核对时检索出错（不影响她照常说，但别把细节说满）。';
    }
    /**
     * ⚠️ 2026-10-30 修（实测假"有据"）：只按检索分判断太松 —— 「海星戴眼镜去开会是因为近视」这种库里没有的话，
     * 也能召回到一条低分旧记忆 → 判成"有据"就是在教她编。现在加两道：
     *   ① 分数门槛 ≥0.12；② 必须有**共享三元组**（字面真沾边），两条都不满足 → 无据。
     */
    /** 字面沾边：用抽出来的实词逐个 `includes`，累计命中字数 ≥3 就算沾边（比三元组宽容，比纯分数严格）。 */
    const terms = this.queryTerms(q);
    const overlapChars = (text: string): number => {
      const t = String(text || '');
      let n = 0;
      for (const w of terms) if (w && t.includes(w)) n += w.length;
      return n;
    };
    const scored = hits.map((h) => ({ h, f: Number((h as Hit & { final?: number }).final) || 0, ov: overlapChars(String(h.text || '')) }));
    const strong = scored.filter((x) => x.f >= 0.12 && x.ov >= 3).map((x) => x.h);
    if (!strong.length) {
      // 有命中但都不够硬 → 「细节淡了」（模糊关联，只能说大概）
      const weak = scored.filter((x) => x.f >= 0.06 || x.ov >= 3);
      if (weak.length) {
        const pick = weak.slice(0, 2).map((x) => `${String(x.h.id)}（${String(x.h.src?.file || '')}:${Number(x.h.src?.line || 0)}）`).join(' / ');
        return `细节淡了：只有模糊关联 ${pick}${String.fromCharCode(10)}`
          + '能提一句，但别把细节（人名/时间/数字）说满；说不准就直接说"记不太清了"。';
      }
      return `无据：库里没有跟这句对得上的记忆（查「${q.slice(0, 24)}」）。${String.fromCharCode(10)}`
        + '建议按"我记不准/我可能记混了"说，不要用常识或别的记忆凑。';
    }
    hits = strong;
    const scope = String(to || '').trim();
    const sameConv = (h: Hit): boolean => {
      if (!scope) return false;
      const chat = String(h.src?.chat || '');
      if (!chat) return false;
      return chat === scope || chat.includes(scope) || scope.includes(chat);
    };
    const picked = hits.slice(0, 2);
    const ids = picked.map((h) => `${String(h.id)}（${String(h.src?.file || '')}:${Number(h.src?.line || 0)}）`).join(' / ');
    // 细节是否够：正文太短、或来自笔记/摘要
    const thin = picked.every((h) => {
      const t = String(h.text || '');
      return t.length < 24 || /^note_/.test(String(h.id)) || String(h.region || '') === 'note';
    });
    const local = picked.filter(sameConv).length;
    const verdict = thin
      ? '细节淡了'
      : local === picked.length
        ? '有据（亲历）'
        : local > 0
          ? '有据（亲历+听说）'
          : '有据（听说）';
    const tail = thin
      ? '命中只有摘要/短句 —— 说大概可以，别硬编细节（人名/时间/数字）。'
      : local === picked.length
        ? '是你自己在这个场子里的经历，可以照说。'
        : '出处不在当前场子 → 属"听说/转述"，说的时候要标一句是自己听来的。';
    return `${verdict}：${ids}${String.fromCharCode(10)}${tail}`;
  }

  /** 2026-10-30（识海指针）映射表：`memory/shihai-map.jsonl`（只记我们自己的 id 与它那边的引用）。 */
  private shihaiMapFile(): string {
    return join(String(this.opts.cfg.memory?.dir ?? ''), 'shihai-map.jsonl');
  }

  /** 读映射表全部行（文件很小，直接读；坏行跳过）。 */
  private shihaiMapRows(): Array<{ fishEntryId: string; shihaiText: string; note?: string; fp?: string; at?: string }> {
    try {
      const file = this.shihaiMapFile();
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l) => {
          try {
            return JSON.parse(l) as { fishEntryId: string; shihaiText: string; note?: string; fp?: string; at?: string };
          } catch {
            return null;
          }
        })
        .filter(Boolean) as Array<{ fishEntryId: string; shihaiText: string; note?: string; fp?: string; at?: string }>;
    } catch {
      return [];
    }
  }

  /** 3-gram Jaccard（判"识海正文是不是同一件事"）。 */
  private triJaccard(a: string, b: string): number {
    const grams = (t: string): Set<string> => {
      const x = String(t || '').replace(/\s+/g, '');
      const set = new Set<string>();
      for (let i = 0; i + 3 <= x.length; i += 1) set.add(x.slice(i, i + 3));
      return set;
    };
    const A = grams(a);
    const B = grams(b);
    if (!A.size || !B.size) return 0;
    let inter = 0;
    for (const g of A) if (B.has(g)) inter += 1;
    return inter / (A.size + B.size - inter);
  }

  /**
   * 2026-10-30（收尾）**同一件事不重复挂**（对接方案风险 2 的工程闸）。
   * 她说"同一件事不各写一遍"是自觉，不是约束 —— 这里用**内容指纹**硬拦：
   *   · 映射表里已有**同指纹**（`fp`；老行没 fp 就按它的 entryId 现算）→ 不写，回执给已有指针；
   *   · `shihaiText` 与已有映射文本 **3-gram Jaccard ≥ 0.8** → 同样视为同一件事；
   * 写入字段：`{fishEntryId, shihaiText, note, fp, at}`。
   */
  shihaiLink(fishEntryId: string, shihaiText: string, note = ''): {
    ok: boolean;
    count: number;
    pointer: string;
    dupOf?: string;
    reason?: string;
    fp?: string;
  } {
    const id = String(fishEntryId || '').trim();
    if (!id) return { ok: false, count: this.shihaiMapCount(), pointer: '', reason: 'empty-id' };
    // 算这条记忆的内容指纹（找不到条目就退化成"按 id 判"）
    let fp = '';
    /**
     * 2026-10-31 修（桌宠实测第 1 条，严重）：原来编个不存在的 id 也照入库 ——
     * 她随手写了 `e_20261031_桌宠_0097`（不存在），回执照样"已记下指针"，垃圾进表。
     * 现在必须先确认这条记忆真的存在（热库或冷库），否则拒绝。
     */
    let entryExists = false;
    try {
      const entry = loadEntries(join(String(this.opts.cfg.memory?.dir ?? ''), 'entries.jsonl')).find((e) => String(e.id) === id);
      if (entry) {
        fp = String(fpOfEntry(entry)?.fp || '');
        entryExists = true;
      }
    } catch {
      fp = '';
    }
    if (!entryExists) {
      // 再查冷库（可能已归档）
      try {
        const memDir = String(this.opts.cfg.memory?.dir ?? '');
        if (memDir) entryExists = coldContains({ memDir, ids: [id] }).ids.includes(id);
      } catch {
        /* 冷库查询失败就当不存在 */
      }
    }
    if (!entryExists) {
      return {
        ok: false,
        count: this.shihaiMapCount(),
        pointer: '',
        reason: 'entry-not-found',
        fp,
      };
    }
    const rows = this.shihaiMapRows();
    // ① 同指纹（或同 id）→ 已经挂过
    for (const r of rows) {
      let rfp = String(r.fp || '');
      if (!rfp && r.fishEntryId) {
        try {
          const e2 = loadEntries(join(String(this.opts.cfg.memory?.dir ?? ''), 'entries.jsonl')).find((e) => String(e.id) === String(r.fishEntryId));
          if (e2) rfp = String(fpOfEntry(e2)?.fp || '');
        } catch {
          rfp = '';
        }
      }
      if ((fp && rfp && fp === rfp) || String(r.fishEntryId) === id) {
        return {
          ok: false,
          count: this.shihaiMapCount(),
          pointer: `fish:${String(r.fishEntryId)}`,
          dupOf: String(r.fishEntryId),
          reason: 'same-fingerprint',
          fp,
        };
      }
    }
    // ② 识海正文相似（≥0.8）→ 也当同一件事
    const want = String(shihaiText || '').trim();
    if (want) {
      for (const r of rows) {
        if (this.triJaccard(String(r.shihaiText || ''), want) >= 0.8) {
          return {
            ok: false,
            count: this.shihaiMapCount(),
            pointer: `fish:${String(r.fishEntryId)}`,
            dupOf: String(r.fishEntryId),
            reason: 'similar-text',
            fp,
          };
        }
      }
    }
    const row = {
      fishEntryId: id,
      shihaiText: want.slice(0, 200),
      note: String(note || '').slice(0, 120),
      fp,
      at: new Date().toISOString(),
    };
    try {
      appendFileSync(this.shihaiMapFile(), JSON.stringify(row) + String.fromCharCode(10));
    } catch {
      return { ok: false, count: this.shihaiMapCount(), pointer: '', reason: 'write-failed', fp };
    }
    return { ok: true, count: this.shihaiMapCount(), pointer: `fish:${id}`, fp };
  }

  /**
   * 2026-10-30（收尾 2）**反向扫描器**：把识海 journal 里写过的 `fish:<entryId>` 指针自动捞进我们的映射表。
   *
   * 为什么需要：她写指针用的是 `recollect` 追加笔记（不是 `provenance` 字段），
   * 所以"她记得填"不能当约束 —— 这条兜底会主动去识海的 journal 里找。
   *
   * 只读识海、只写我们自己的 `memory/shihai-map.jsonl`；`apply=false` 时只报告不落盘。
   */
  shihaiScan(opts: { apply?: boolean; shihaiDir?: string } = {}): {
    points: number;
    pointers: number;
    added: number;
    skipped: number;
    journals: string[];
    missing: string[];
  } {
    const apply = opts.apply === true;
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    // 识海默认位置：<companion>/data/shihai/profiles/*/journal.jsonl（memory.dir 上跳两级）
    const base = String(opts.shihaiDir || '').trim() || (dir ? join(dir, 'shihai') : '');
    const journals: string[] = [];
    let points = 0;
    const found = new Map<string, string>(); // pointer id → 点摘要（给 shihaiText 用）
    try {
      const profiles = join(base, 'profiles');
      if (existsSync(profiles)) {
        for (const pdir of readdirSync(profiles)) {
          const jf = join(profiles, pdir, 'journal.jsonl');
          if (!existsSync(jf)) continue;
          journals.push(jf);
          for (const line of readFileSync(jf, 'utf8').split(/\r?\n/)) {
            if (!line.trim()) continue;
            /**
             * 2026-10-31 修（桌宠实测第 2 条）：原来**每一行 journal 都算一个点** ——
             * add / meaning / attention / link / erase / recollect 全加，所以数字一路涨
             * （86 → 95），真实点数只有 27。只有 `add` 才是"一个点"。
             * （erase 减不减不管，这里只做报告口径，和 glimpse 的差以后用 loadPoints 对齐。）
             */
            if (/"op"\s*:\s*"add"/.test(line)) {
              points += 1;
              // 2026-10-31 补：erase 过的不算活点（30 add - 3 erase = 27 = glimpse 口径）
              if (/"deleted"\s*:\s*true/.test(line)) points -= 1;
            }
            // 整行扫（add / recollect / meaning 的文本都在里面）
            for (const m of line.matchAll(/fish:([A-Za-z0-9_\u4e00-\u9fff]{4,})/g)) {
              const id = String(m[1]);
              if (!found.has(id)) {
                let gist = '';
                try {
                  const row = JSON.parse(line) as { m?: { gist?: string; text?: string } };
                  gist = String(row?.m?.gist || row?.m?.text || '').slice(0, 60);
                } catch {
                  gist = '';
                }
                found.set(id, gist);
              }
            }
          }
        }
      }
    } catch {
      /* 识海目录读不到就当 0 个点 */
    }

    const rows = this.shihaiMapRows();
    const haveIds = new Set(rows.map((r) => String(r.fishEntryId)));
    const haveFps = new Set(rows.map((r) => String(r.fp || '')).filter(Boolean));
    let allEntries: Entry[] = [];
    try {
      allEntries = loadEntries(join(dir, 'entries.jsonl'));
    } catch {
      allEntries = [];
    }
    const byId = new Map(allEntries.map((e) => [String(e.id), e]));
    let added = 0;
    let skipped = 0;
    const missing: string[] = [];
    for (const [id, gist] of found) {
      const entry = byId.get(id);
      if (!entry) {
        missing.push(id); // 识海引用了、但我们库里没有（不造，只报告）
        continue;
      }
      const fp = String(fpOfEntry(entry)?.fp || '');
      if (haveIds.has(id) || (fp && haveFps.has(fp))) {
        skipped += 1;
        continue;
      }
      if (!apply) {
        added += 1; // dry-run 只报"会加几条"
        continue;
      }
      const r = this.shihaiLink(id, gist);
      if (r.ok) {
        added += 1;
        haveIds.add(id);
        if (fp) haveFps.add(fp);
      } else {
        skipped += 1;
      }
    }
    this.host?.log.info?.(
      `[鱼脑·识海] 扫描 ${journals.length} 份 journal：${points} 个点，抓到 ${found.size} 个指针，`
      + `${apply ? '新增' : '将新增'} ${added} 条映射，跳过 ${skipped} 条${missing.length ? `，库里缺 ${missing.length} 个 id` : ''}`,
    );
    return { points, pointers: found.size, added, skipped, journals, missing };
  }

  /**
   * 2026-10-30（急）**识海脏数据护栏**：读 journal 的 `add` 点，检测四类缺陷。
   * 只读 —— 识海的正文不可改（那是它的设计），我们只负责"发现 + 报告 + 在我们这侧留清理版"。
   *   ① text 含 `</param>` / `DSML` / `</provenance>`（参数序列化崩了）
   *   ② provenance 含 `<` / `>` / `DSML`
   *   ③ provenance 缺失（null/空）
   *   ④ aliases 与其它点重复（同 profile 内两两比对）
   */
  /** 2026-10-31（Lead：接线死代码）：体检缓存（60 秒），避免面板每次刷新都扫全库。 */
  private healthCache: { at: number; text: string; report: unknown } | null = null;

  /**
   * 运行一次体检并渲染成人话（`fish_check(action="health")` 工具与面板共用）。
   * 依赖（识海点/条目）任何一步失败都只降级，不抛 —— 体检挂了不许把面板带崩。
   */
  /**
   * 自检抽样（桌宠 2026-10-31 要的）：**按簇分层抽**，不是只抽最近的。
   * 每条带说话人 + 出处 —— 不带 speaker 她判断不了「这条是不是我说的」。
   * 同一天反复调是同一批（按日期做种子），隔天换一批；判错的挂到现有批注（kind=自检），不新开存储。
   */
  auditSample(count = 20): string {
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return '没有记忆目录，抽不了样。';
    const pool: Entry[] = loadEntries(join(dir, 'entries.jsonl')).filter((e) => !e.invalid && !e.hidden);
    if (!pool.length) return '记忆库是空的，没得抽。';

    // 日期种子：同一天同一批，隔天换。
    let seed = 20261031;
    for (const ch of new Date().toISOString().slice(0, 10)) seed = (seed * 31 + ch.charCodeAt(0)) % 2147483647;
    const rand = (): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const shuffled = pool.slice();
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const t = shuffled[i]; shuffled[i] = shuffled[j]; shuffled[j] = t;
    }

    // 分层：按 region 分桶 → 每桶先各取 1 条，再按轮次补齐。
    const buckets = new Map<string, Entry[]>();
    for (const e of shuffled) {
      const k = String(e.region ?? 'fact');
      const b = buckets.get(k);
      if (b) b.push(e); else buckets.set(k, [e]);
    }
    const keys = [...buckets.keys()].sort();
    const picked: Entry[] = [];
    for (const k of keys) { const b = buckets.get(k); if (b && b.length && picked.length < count) picked.push(b[0]); }
    for (let round = 1; picked.length < count; round++) {
      let added = false;
      for (const k of keys) {
        const b = buckets.get(k);
        const e = b && b[round];
        if (e && picked.length < count) { picked.push(e); added = true; }
      }
      if (!added) break;
    }

    const when = (t: unknown): string => String(t ?? '').replace('T', ' ').slice(5, 16);
    const lines: string[] = [];
    lines.push(`自检抽样 · ${new Date().toISOString().slice(0, 10)} · 记忆 ${picked.length} 条（按簇分层，同一天同一批，隔天换）`);
    lines.push('判断：这条**该不该在这个簇**（簇别错了就记一笔，见末尾写法）。');
    for (let i = 0; i < picked.length; i++) {
      const e = picked[i];
      const sp = String(e.src?.speaker ?? '') || '（无说话人）';
      const where = String(e.src?.file ?? '') + (e.src?.line ? ':' + e.src.line : '');
      const body = String(e.text ?? '').replace(/\s+/g, ' ').slice(0, 70);
      lines.push(`${i + 1}. [${String(e.region ?? '')}] ${e.id} | ${sp} @ ${where} | ${when(e.t)} | ${body}`);
    }

    // 识海点（判「这段是不是我亲历的」）：带出处，判错的对着它指向的鱼脑条目记批注。
    let pts: Array<{ handle: string; kind: string; laili: string; mood: string; gist: string; provenance: string; ts: string }> = [];
    try {
      const r = loadPoints(dir);
      const all = (r?.points ?? []).slice();
      for (let i = all.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        const t = all[i]; all[i] = all[j]; all[j] = t;
      }
      pts = all.slice(0, 6);
    } catch { /* 识海读不到就只抽条目 */ }
    if (pts.length) {
      lines.push('');
      lines.push(`识海点 ${pts.length} 个（判断：**这段是不是我亲历的**；判错就对着它指向的鱼脑条目记批注）`);
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        lines.push(`${i + 1}. #${p.handle} [${p.kind}/${p.laili}] 情绪=${p.mood || '未标'} | ${when(p.ts)} | ${String(p.gist ?? '').slice(0, 60)}`);
        if (p.provenance) lines.push(`   出处 ${p.provenance}`);
      }
    }

    lines.push('');
    lines.push('判错了怎么记（不新开存储，挂现有批注）：');
    lines.push('  fish_annotate(action=write, entryId=<上面那行的 id>, kind=自检, text="簇错：该进 episode，理由是…")');
    lines.push('  fish_annotate(action=write, entryId=<识海点指向的鱼脑 id>, kind=自检, text="非亲历：该是来历")');
    lines.push('攒着别每条都开模型；攒够了一次性看：fish_check(action="health")(action=audit)。');
    return lines.join('\n');
  }

  /** 把攒下的自检结论（批注 kind=自检）汇总成一张清单，供一次性归因。 */
  auditList(): string {
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return '没有记忆目录。';
    const all = loadAnnotations(annotationsFile(dir)).filter((a) => this.kindOf(a) === '自检');
    if (!all.length) {
      return '还没有自检结论。先 fish_check(action="health")(action=sample) 抽一批，判错的用 fish_annotate(kind=自检) 记下来。';
    }
    const byDay = new Map<string, typeof all>();
    for (const a of all) {
      const d = String(a.at ?? '').slice(0, 10);
      const b = byDay.get(d);
      if (b) b.push(a); else byDay.set(d, [a]);
    }
    const lines: string[] = [`自检结论共 ${all.length} 条（按批注 kind=自检 汇总）：`];
    for (const d of [...byDay.keys()].sort().reverse()) {
      const arr = byDay.get(d) ?? [];
      lines.push(`【${d}】${arr.length} 条`);
      for (const a of arr) lines.push(`  · ${a.entryId} → ${a.text}`);
    }
    lines.push('');
    lines.push('归因口径：同一类错反复出现 = 分类器/规则的问题（该改代码）；一次性个例 = 当时写歪了（补批注就够）。');
    return lines.join('\n');
  }

  healthBlock(opts: { all?: boolean } = {}): { text: string; report: unknown } {
    const now = Date.now();
    // 2026-10-31 修（桌宠：连完线 health 还报旧数）—— 缓存从 60s 缩到 15s，
    // 并在回执里注明快照时间，别让"我刚连的线"被旧快照盖住。
    if (this.healthCache && now - this.healthCache.at < 15_000) {
      const c = this.healthCache;
      return { text: c.text, report: c.report };
    }
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    let entries: Entry[] = [];
    try {
      entries = this.memoryEntries();
    } catch {
      entries = [];
    }
    let points: HealthInput['points'] = [];
    try {
      // 2026-10-31 修（桌宠复测第 2 条「口径打架」）：
      //   原来用 `this.shihaiGuard().points` —— 那是 GuardScanPoint（只含 id/gist/污染状态），
      //   没有 links/pointers/feeling/thought → health 报 36 点/0 连线/0 指针/感受全空。
      //   改成 loadPoints（完整 ShihaiPoint，Phase 1 后走 store，含 links+erase 过滤），
      //   和 shihai_glimpse 同一份数据、同一口径。
      points = loadPoints(dir, {
        shihaiDir: String(this.opts.cfg.memory?.recall?.unified?.shihaiDir ?? ''),
      }).points as unknown as HealthInput['points'];
    } catch {
      points = [];
    }
    let text = '';
    let report: unknown = null;
    try {
      // 2026-10-31：不传 today（原来传 UTC 日期，导致归档目录偏移一天），health.ts 内部自己算本地日期
      const rep = checkHealth({ memDir: dir, entries, points });
      report = rep;
      text = renderHealth(rep, { all: opts.all === true });
    } catch (err) {
      text = `体检不可用：${(err as Error)?.message || err}`;
    }
    this.healthCache = { at: now, text, report };
    return { text, report };
  }

  shihaiGuard(): {
    journals: string[];
    points: Array<{ id: string; gist: string; textPolluted: boolean; provState: 'ok' | 'missing' | 'polluted'; aliases: string[]; cleanText: string; pointer: string; pointerAny: string }>;
    textPolluted: string[];
    provPolluted: string[];
    provMissing: string[];
    aliasConflicts: Array<{ alias: string; ids: string[] }>;
  } {
    // 2026-10-31（Lead：接线死代码）：逻辑只留一份 —— 全在 memory/shihaiguard.ts 的 guardScan()。
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    const base = dir ? join(dir, 'shihai') : '';
    return guardScan(base);
  }

  /**
   * 2026-10-30（急）**只写我们自己的映射表**的修复（dry-run 默认）。
   *   a) 污染正文 → 提取脏尾巴之前的干净正文，作为 `note`（清理版摘要）
   *   b) 污染 provenance → 提取第一个 `fish:e_…` 指针写进映射表
   *   c) aliases 冲突 → 只报告（不自动改，让她自己重写）
   * **绝不改识海 journal**。
   */
  shihaiRepair(opts: { apply?: boolean } = {}): {
    points: number;
    defective: number;
    fixable: number;
    textClean: number;
    pointers: number;
    aliasConflicts: number;
    written: number;
  } {
    const apply = opts.apply === true;
    const g = this.shihaiGuard();
    const rows = this.shihaiMapRows();
    const haveIds = new Set(rows.map((r) => String(r.fishEntryId)));
    const havePointIds = new Set(rows.map((r) => String((r as { shihaiPointId?: string }).shihaiPointId || '')).filter(Boolean));
    let textClean = 0;
    let pointers = 0;
    let written = 0;
    const fixableIds = new Set<string>();
    const file = this.shihaiMapFile();
    for (const p of g.points) {
      const dirty = p.textPolluted || p.provState !== 'ok';
      if (!dirty) continue;
      fixableIds.add(p.id);
      const wantText = p.textPolluted && p.cleanText.length >= 8;
      const ptr = p.pointerAny || p.pointer;
      // 只要能捞到指针（prov / 正文 / recollect 都算）就算"可提取"；已在表里的单独计数
      if (ptr) pointers += 1;
      const wantPointer = !!ptr && !haveIds.has(ptr);
      if (wantText) textClean += 1;
      if (!apply) continue;
      // 有指针的：保证映射表有这条（note 放清理版摘要）
      if (wantPointer && !haveIds.has(p.pointer)) {
        const r = this.shihaiLink(ptr, p.gist, wantText ? `清理版摘要：${p.cleanText.slice(0, 120)}` : '');
        if (r.ok) {
          written += 1;
          haveIds.add(ptr);
          continue;
        }
      }
      // 没指针但正文可救的：写一条"只挂识海点"的行（fishEntryId 留空，标明来源）
      if (wantText && !havePointIds.has(p.id)) {
        const row = {
          fishEntryId: ptr || '',
          shihaiPointId: p.id,
          shihaiText: p.gist,
          note: `清理版摘要：${p.cleanText.slice(0, 120)}`,
          fp: '',
          at: new Date().toISOString(),
          source: 'repair',
        };
        try {
          appendFileSync(file, JSON.stringify(row) + String.fromCharCode(10));
          written += 1;
          havePointIds.add(p.id);
        } catch {
          /* 写不进去就少一条，数字如实返回 */
        }
      }
    }
    this.host?.log.info?.(
      `[鱼脑·识海护栏] 扫描 ${g.points.length} 点，可修 ${fixableIds.size} 条（text 可提取 ${textClean} / 指针可提取 ${pointers}），`
      + `别名冲突 ${g.aliasConflicts.length} 组${apply ? `，已写 ${written} 条映射` : '（dry-run 未写）'}`,
    );
    return {
      points: g.points.length,
      defective: g.textPolluted.length + g.provPolluted.length + g.provMissing.length - this.overlapOfDefects(g),
      fixable: fixableIds.size,
      textClean,
      pointers,
      aliasConflicts: g.aliasConflicts.length,
      written,
    };
  }

  /** text 污染与 prov 缺失常同时出现，算"缺陷条数"时按点去重。 */
  private overlapOfDefects(g: { points: Array<{ textPolluted: boolean; provState: string }> }): number {
    return g.points.filter((p) => p.textPolluted && p.provState !== 'ok').length;
  }

  /**
   * 2026-10-30（急）**给她的事前护栏**：调 `fish_note(action="remember")` 之前先过一遍。
   * 只检查、不写任何东西；回执 ≤3 行。
   */
  shihaiCheckText(args: { text?: string; provenance?: string; aliases?: string[] }): { ok: boolean; problems: string[]; hint: string } {
    const text = String(args.text ?? '');
    const prov = String(args.provenance ?? '');
    const aliases = (args.aliases ?? []).map((x) => String(x).trim()).filter(Boolean);
    const problems: string[] = [];
    if (/<\/param>|DSML/i.test(text)) {
      problems.push('text 里混进了 `</param>` / `DSML` —— 参数序列化崩了，别在那个工具里贴大段 XML/参数块');
    } else if (/<[a-zA-Z/!][^>]*>/.test(text)) {
      problems.push('text 里带尖括号标签 —— 识海会把它们当正文存下来（而且**永久不可改**），先去掉');
    }
    if (prov) {
      if (/[<>]|DSML/i.test(prov)) problems.push('provenance 里带尖括号/DSML —— 应该是纯字符串 `fish:e_…`');
      else if (!/fish:e_[A-Za-z0-9_\u4e00-\u9fff]{4,}/.test(prov)) {
        problems.push('provenance 里没有 `fish:e_…` 指针（想挂鱼脑记忆就写成 fish:<条目id>）');
      }
    }
    if (aliases.length) {
      const g = this.shihaiGuard();
      for (const a of aliases) {
        const c = g.aliasConflicts.find((x) => x.alias === a);
        if (c) problems.push(`别名「${a}」已经被 ${c.ids.join(' / ')} 用过 —— 会造出假命中，换一个`);
      }
    }
    const ok = problems.length === 0;
    const hint = ok
      ? '过：可以写了。'
      : `别直接写：先按上面改${problems.length > 1 ? '（共 ' + problems.length + ' 处）' : ''}；` +
        '识海正文**写进去就改不了**，这一步比写得快重要。';
    return { ok, problems, hint };
  }

  /**
   * 2026-10-30（统一入口）`fish_memory(action="recall")` 的实现：识海点 + 鱼脑命中 → 五级对齐 → 五块回执。
   * 所有外部依赖（识海 journal / 映射表 / 检索）出错都只降级、不抛。
   */
  private fishRecall(query: string, to: string, detail: boolean): string {
    const q = String(query || '').trim();
    if (!q) return '要回忆哪件事？（给我一句自然语言就行）';
    if (!scopeKeyOf(to, this.chatAlias ?? undefined)) return '回忆需要 to，请提供当前消息的会话标签。';
    const cfg = this.opts.cfg;
    const dir = String(cfg.memory?.dir ?? '').trim();
    const NL = String.fromCharCode(10);
    const degraded: string[] = [];
    let point: ReturnType<typeof matchPoints>[number] | undefined;
    let points: ReturnType<typeof loadPoints> | null = null;
    try {
      points = loadPoints(dir, { shihaiDir: String(cfg.memory?.recall?.unified?.shihaiDir ?? '') });
      const limit = Math.max(1, Math.min(8, Number(cfg.memory?.recall?.unified?.shihaiLimit ?? 4)));
      point = matchPoints(points.points, q, limit).find(candidate =>
        this.pointVisibleInScope(candidate.provenance, to, candidate.pointers));
    } catch (err) {
      degraded.push(`识海读不了（${(err as Error).message}）`);
    }
    /**
     * 🔴 2026-10-30 修（红线 2）：记忆层**必须走 `recall()`** —— 那里已经有会话闸（G0）、
     * 工具缓存、召回台账、同源去重、冷库回捞。原来这里自己 loadEntries + recallReranked(covMin:0.1)
     * 等于把隐私闸整个绕过去，别的场子的原句能直接进回执。
     */
    let hits: Entry[] = [];
    try {
      hits = (this.recall(q, { scope: to, detail }).matches ?? []).filter(entry => this.canShowRawEntryInScope(entry, to));
    } catch (err) {
      degraded.push(`记忆检索失败（${(err as Error).message}）`);
    }
    // 指针：只认映射表（判据 ④）
    let pointerEntry: Entry | undefined;
    let mapRow: { fishEntryId: string; shihaiText?: string } | undefined;
    try {
      const ptr = point?.pointers?.[0] || '';
      if (ptr) {
        const rows = this.shihaiMapRows();
        const row = rows.find(r => r.fishEntryId === ptr);
        pointerEntry = this.lookupByIds([ptr]).find(entry => this.canShowRawEntryInScope(entry, to));
        if (row && pointerEntry) mapRow = { fishEntryId: ptr };
      }
    } catch {
      /* 映射表读不到就当没指针 */
    }
    /**
     * 2026-10-30 修（实测）：命中里最靠前的常是"顺带提到这个词"的条目，直接当"原话"会张冠李戴。
     * 这里按**与这条识海点的结构化锚点重合度**重排：重合多的排前面（局号/别名命中优先）。
     */
    if (point) {
      const anchors = point.aliases.filter((a) => String(a).length >= 2);
      hits = [...hits].sort((a, b) => {
        const sc = (e: Entry): number => {
          const t = String(e.text || '');
          let n = 0;
          for (const a of anchors) if (t.includes(a)) n += 1;
          return n;
        };
        return sc(b) - sc(a);
      });
    }
    const aligned = alignReceipt({ query: q, point, hits, pointerEntry });
    const budget = Number(cfg.memory?.recall?.unified?.budgetChars ?? 0) || (detail ? 1200 : 600);
    let out = '';
    try {
      out = renderReceipt({ query: q, aligned, detail, budget, mapRow, degraded: points?.degraded ?? 0 });
    } catch (err) {
      return `（渲染出错，但数据还在：识海点 ${point ? 1 : 0} 个、记忆 ${hits.length} 条；报错 ${(err as Error).message}）`;
    }
    if (degraded.length) out += `${NL}（降级：${degraded.join('；')}）`;
    return out;
  }

  /**
   * 2026-10-30（串区应急）**脏调用看门狗**：扫最近几个 run 的 `toolcalls.jsonl`，
   * 数出「to 是 null/空」和「正文里混进 `<parameter name="to">` / `</text>`」的调用条数。
   *
   * 为什么只能"看"：`qq_send`/`dsh_send` 是 `cortico-world-qq-final` 的工具（不是本扩展的），
   * 我们拦不到它的发送点；但我们**能把这个信号数出来并每轮告警**（Lead 要从日志统计拦截/脏调用）。
   * 成本：只读最近 2 个 run、每个文件只读尾部 64KB；10 分钟缓存。
   */
  sendGuardWatch(): { dirty: number; checked: number; runs: string[] } {
    const now = Date.now();
    if (this.dirtyCallSeen && now - this.dirtyCallSeen.at < 10 * 60 * 1000) {
      return { dirty: this.dirtyCallSeen.count, checked: 0, runs: [] };
    }
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    const runsDir = dir ? join(dir, '..', '..', 'data', 'runs') : '';
    const runs: string[] = [];
    let dirty = 0;
    let checked = 0;
    try {
      if (runsDir && existsSync(runsDir)) {
        const names = readdirSync(runsDir)
          .filter((n) => /^r-\d{8}-\d{6}/.test(n))
          .sort()
          .slice(-2);
        for (const n of names) {
          const f = join(runsDir, n, 'toolcalls.jsonl');
          if (!existsSync(f)) continue;
          runs.push(n);
          let buf = '';
          try {
            const size = statSync(f).size;
            const fd = openSync(f, 'r');
            const start = Math.max(0, size - 64 * 1024);
            const b = Buffer.alloc(Math.min(64 * 1024, size));
            fsReadSync(fd, b, 0, b.length, start);
            closeSync(fd);
            buf = b.toString('utf8');
          } catch {
            continue;
          }
          for (const line of buf.split(/\r?\n/)) {
            if (!line.trim() || !/qq_send|dsh_send/.test(line)) continue;
            checked += 1;
            const toNull = /"to"\s*:\s*(null|""|"\s*")/.test(line);
            const junk = /<parameter\s+name=\\?"to\\?"|&lt;parameter name=\\?"to|<\/text>/i.test(line);
            const addrMismatch = /"text"\s*:\s*"[^"]*(?:private|group):\d+/i.test(line) && toNull;
            if (toNull || junk || addrMismatch) dirty += 1;
          }
        }
      }
    } catch {
      /* 扫不到就算了，不编数字 */
    }
    this.dirtyCallSeen = { at: now, count: dirty };
    if (dirty > 0) {
      this.host?.log.warn(
        `[鱼脑·发送拦截] 检出脏工具调用 ${dirty}/${checked} 条（to 丢失或正文混进 <parameter name="to">）`
        + ` —— 这是 provider 解析崩坏，属于串区源头；qq_send 不在本扩展内，请在 qq-final 侧加同样的硬校验`,
      );
    }
    return { dirty, checked, runs };
  }

  /** 兼容旧调用：记一行（已带查重）。 */
  private shihaiMapAppend(fishEntryId: string, shihaiText: string): { id: string; count: number } {
    const r = this.shihaiLink(fishEntryId, shihaiText);
    return { id: String(fishEntryId || '').trim(), count: r.count };
  }

  /** 映射表条数（对账口径 = `wc -l memory/shihai-map.jsonl`）。 */
  shihaiMapCount(): number {
    try {
      const file = this.shihaiMapFile();
      if (!existsSync(file)) return 0;
      return readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim()).length;
    } catch {
      return 0;
    }
  }

  /** 这条 id 上次是什么时候推给她的（没推过返回 0）。 */
  private pushedAt(id: string): number {
    return Number(this.pushedIds.get(String(id || '')) ?? 0);
  }

  /** 2026-10-30 修复（P0-#5）：记一笔「这条已经推给她了」—— 自动回想 / 铁律 / fish_memory / 常驻块都走这里。 */
  private markPushed(ids: Iterable<string>, nowMs = Date.now()): void {
    for (const id of ids) {
      const key = String(id || '');
      if (key) this.pushedIds.set(key, nowMs);
    }
    // 内存态也别无限长：超过 4000 条就把过期的收掉（正常一天也就几百条）
    if (this.pushedIds.size > 4000) {
      for (const [k, at] of this.pushedIds) if (nowMs - at > PUSHED_TTL_MS) this.pushedIds.delete(k);
    }
  }

  /**
   * 2026-10-30 修复（R1）**「只在需要时翻」，只剩纯语气短路**。
   *
   * 历史：这条闸原来有两道 —— ①纯语气/招呼短路；②同一场子连续 3 次空手后退避收窄。
   * 2026-10-30 16:2x 按桌宠结论 + verify 复算**只留 ①**，理由有数据：
   *   87.6% 空手是「她平时说的话和库里措辞对不上」（BM25 字面天花板），**不是"该不该翻"** ——
   *   拿生产 retrieve.jsonl 回放：只留"问句词+往回指"能省 89% 的检索，但会丢掉 78.1% 的真命中；
   *   "稀有词 df≤8" 那层在 2981 条的库上零区分度。所以退避收窄只会把真命中一起砍掉，砍掉。
   * 现在只做一件事：**纯语气/招呼直接不翻**（哈哈/嗯/在吗/好的/笑死…剥完没有实体，翻也翻不到）。
   * 实测 6/6 挡得对，而「上次那个版本发了吗」这类照常翻。
   * 想恢复"每条都翻"：`memory.recall.recallOnDemand: false`。
   */
  private worthRecalling(query: string, _conv: string): { ok: boolean; why?: string } {
    const q = String(query || '').trim();
    if (!q) return { ok: false, why: '空 query' };
    const recallCfg = this.opts.cfg.memory?.recall as Record<string, unknown> | undefined;
    if (recallCfg?.recallOnDemand === false) return { ok: true }; // 显式关掉这道闸 = 老行为
    const stripped = q
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/(哈+|嘿+|嘻+|呵+|嗯+|哦+|噢+|诶+|欸+|啊+|呀+|吧+|呢+|嘛+|啦+|喔+|喂+|在吗|在么|好的|好吧|行吧|可以|收到|谢谢|笑死|草|666|emmm+|awsl|hhh+)/giu, ' ')
      .replace(/[\s\p{P}\p{S}@#]+/gu, '')
      .trim();
    if (stripped.length < 2) return { ok: false, why: '纯语气/招呼' };
    return { ok: true };
  }

  /**
   * 2026-10-30 修复（主人批的第 4 条）**批注分四类**：雷点 / 犯错 / 偏好 / 人设。
   * 为什么不加字段：批注本（annotate.ts）的 schema 里已经有 `tag`，够用 —— 把类型放 tag 里，
   * 好处是**老数据天然兼容**（老批注没有类型 → 他一律当「雷点」）。
   * 老写法「我犯过的错」按关键词归到「犯错」。
   */
  private normalizeAnnKind(raw: string): string {
    const t = String(raw || '').trim();
    if (!t) return '雷点';
    if (/自检|抽样|归因|分簇|簇别/.test(t)) return '自检';
    if (/错|踩|教训|翻车|搞砸/.test(t)) return '犯错';
    if (/偏好|喜欢|口味|习惯|爱吃/.test(t)) return '偏好';
    if (/人设|性格|形象|口吻|身份/.test(t)) return '人设';
    return '雷点';
  }

  /** 这条批注属于哪一类（老批注没有类型 → 雷点）。 */
  private kindOf(a: { tag?: string }): string {
    return this.normalizeAnnKind(String(a?.tag || ''));
  }

  /**
   * 2026-10-30 修复（Q3）**长问句被稀释**：抽一条关键词查询。
   *
   * 成因判断（先说清楚是哪一环）：不是 gate 阈值太低，也不是 expand 变体太少 ——
   * `expand.ts` 生成的是**整句的改写**，分母照样大；真正的锅是 **BM25 的覆盖度分母被虚词撑大**：
   * 「我上次是不是跟主人说过不要做状态卡的心情那一半，理由是什么」里十几个词只有 3~4 个有信息量，
   * cov 掉到 `toolCovMin`(0.18) 以下 → 全空；而同一件事用「状态卡 心情 不做」一测就中。
   * 做法：把疑问词/代词/时间词/语气词切掉，留实词（2~6 个）拼成一条**独立查询**，
   * 单独跑一路并**加权**，等于给"抠住实体词"这条线单独加分。短句（<8 字）不处理，免得把正常查询改坏。
   */
  private keywordQuery(q: string): string {
    const s = String(q || '').trim();
    if (s.length < 8) return ''; // 短句本来就不会被稀释，不动它
    const STOP = new Set([
      '我', '你', '他', '她', '它', '我们', '他们', '你们', '自己', '咱们',
      '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '呗', '啦', '嘛',
      '是', '在', '有', '和', '跟', '给', '对', '就', '都', '也', '还', '要', '会', '能', '把', '被', '让',
      '说', '做', '想', '问', '告诉', '帮我', '请问', '一下', '一会', '这个', '那个', '这些', '那些', '这样', '那样',
      '什么', '怎么', '为什么', '哪', '哪个', '哪里', '哪次', '谁', '是不是', '有没有', '多少', '几号', '多久', '是否',
      '上次', '上回', '之前', '以前', '那次', '那天', '当时', '后来', '记得', '还记得', '说过', '问过', '提过', '答应',
      '时候', '现在', '今天', '昨天', '刚才', '事情', '东西', '问题', '感觉', '觉得', '应该', '可能', '真的', '有点',
      '简单', '直接', '具体',
    ]);
    const chunks = s.replace(/[\p{P}\p{S}]+/gu, ' ').split(/\s+/).filter(Boolean);
    const words: string[] = [];
    for (const c of chunks) {
      let rest = c;
      // 段内再用停用词切（长停用词先切，避免"是不是"被"是"切碎后漏网）
      const stops = [...STOP].filter((w) => w.length >= 2).sort((a, b) => b.length - a.length);
      for (const w of stops) if (rest.includes(w)) rest = rest.split(w).join(' ');
      for (const piece of rest.split(/\s+/)) {
        const p = piece.trim();
        if (p.length < 2 || STOP.has(p)) continue;
        if (!/[\p{Script=Han}A-Za-z0-9]/u.test(p)) continue;
        words.push(p);
      }
    }
    const uniq = [...new Set(words)].slice(0, 6);
    if (uniq.length < 2) return '';
    return uniq.join(' ');
  }

  /**
   * 2026-10-30 修复（R2/R3/R4）**展示质量三条**（Lead 用真实库复现，entries 5809 + notes 1482）：
   *
   * 病根不是"关键词太多"，是三个东西在抢第一：
   *   ① **元对话污染**（最狠）：我们自己讨论 bug/复测的消息被入库，因为原句照抄了 query，lex 恒 1.00，
   *      于是**任何测试都先命中它**，真答案永远被压；
   *   ② **notes 压过正文**：`handoffs/*.md` 这类"我写给自己看的总结"lex=1.00、权重接近 1.0，
   *      能盖过"当时实际说了什么"；
   *   ③ 真答案只排到第 3，而展示只取前 1~2 → 直接被截掉。
   *
   * 对应三件事：`isMetaTalk()` 判元对话、`isNoteHit()/noteOverlapOk()` 压 notes、`timeAnchorStamps()` 给日期加权。
   */
  /**
   * 2026-10-30（收尾）**判据同源**：元对话判定只认 `memory/metatalk.ts` 的纯函数，
   * world.ts 这里只是一层薄包装（方法名保留，所有调用点不用改）。
   *
   * 为什么必须同源：之前两边各写一份，判据一定会漂 —— 谁被压、谁不被压就成了玄学。
   * fix-memory 那份还顺手修了一个实锤误杀：query ≤11 字时「整句照抄」判据会把**真答案**判成元对话
   * （「博德之门3那个boss」→ 真答案「…打不动」必然整句包含它）→ 现在加了 `query ≥12 字` 门槛。
   */
  private isMetaTalk(text: string, q: string): boolean {
    return isMetaTalkShared(text, q);
  }

  /** 这条命中是不是 notes 层（她手写的本子 / handoffs 这类"总结"）。 */
  private isNoteHit(h: Hit): boolean {
    return String(h.region || '') === 'note' || /^note_/.test(String(h.id || ''));
  }

  /** notes 要跟 query **实词重叠 ≥3 字**才配命中（1 个字就算命中的时代过去了）。 */
  private noteOverlapOk(h: Hit, q: string): boolean {
    const t = String(h.text || '');
    const chars = this.queryTerms(q).filter((w) => t.includes(w)).reduce((n, w) => n + w.length, 0);
    return chars >= 3;
  }

  /** query 里的时间锚：「X 月 X 号/日」「昨天/今天/前天」→ 目标日期时间戳（调用方按 ±1 天用）。 */
  private timeAnchorStamps(q: string): number[] {
    const s = String(q || '');
    const out: number[] = [];
    const now = new Date();
    const mk = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();
    for (const m of s.matchAll(/(\d{1,2})\s*月\s*(\d{1,2})\s*[号日]/g)) {
      const mo = Number(m[1]);
      const d = Number(m[2]);
      if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
      let ts = mk(now.getFullYear(), mo, d);
      if (ts > Date.now() + 86400000) ts = mk(now.getFullYear() - 1, mo, d); // 写的日期在未来 → 按去年算
      out.push(ts);
    }
    if (/(昨天|昨儿|昨晚)/.test(s)) out.push(mk(now.getFullYear(), now.getMonth() + 1, now.getDate() - 1));
    if (/前天/.test(s)) out.push(mk(now.getFullYear(), now.getMonth() + 1, now.getDate() - 2));
    if (/(今天|今儿)/.test(s)) out.push(mk(now.getFullYear(), now.getMonth() + 1, now.getDate()));
    return out;
  }

  /** 查询的实词集合（给"兜底线索要过地板"用）：先走关键词抽取，不够再补 3 字片段。 */
  private queryTerms(q: string): string[] {
    const kw = this.keywordQuery(q);
    const terms = kw ? kw.split(' ').filter((w) => w.length >= 2) : [];
    if (terms.length >= 2) return [...new Set(terms)].slice(0, 6);
    const spans = [...String(q || '').matchAll(/[\p{Script=Han}]{3}/gu)].map((m) => m[0]);
    return [...new Set([...terms, ...spans])].slice(0, 6);
  }

  /**
   * 2026-10-30 修复（P0-#7）**批注接检索**：她的批注以前只"挂在命中的原文后面"。
   *
   * 她写「这条是雷点」是为了**下次能想起来**，但批注文本从不参与匹配 —— 原文不命中，
   * 批注就永远读不到（她的原话：批注白写，检索根本不看它）。
   * 这条通道：批注正文/标签与 query 有 2 字以上的词面重叠 → 把被批注的那条记忆补进候选。
   *
   * 三条克制（宁缺勿滥）：
   *   · **只补位、不改排序**：分数固定 0.55（过得了 0.25 地板，但排在真命中后面），最多补 2 条；
   *   · **只在本场子内**（`scopeKeyOf` 必须相等）—— 跨会话仍然只走 fish_memory 的转述级，不在这里开口子；
   *   · 已经在命中列表里的不重复插（按 id 查）。
   * 原文与批注在**显示上仍然分区**（renderAnnotated 不变），这里只是让批注能"把东西捞出来"。
   */
  private annotationHits(query: string, entries: Entry[], scopeChat: string, existIds: Set<string>): { hits: Hit[]; boostIds: string[] } {
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    const q = String(query || '');
    if (!dir || q.length < 2) return { hits: [], boostIds: [] };
    let anns: Annotation[] = [];
    try {
      anns = loadAnnotations(annotationsFile(dir));
    } catch {
      return { hits: [], boostIds: [] };
    }
    if (!anns.length) return { hits: [], boostIds: [] };
    let scopeKey = '';
    try {
      scopeKey = scopeKeyOf(scopeChat, this.chatAlias ?? undefined);
    } catch {
      return { hits: [], boostIds: [] }; // 会话认不出来就不走这条通道，宁可少给
    }
    if (!scopeKey) return { hits: [], boostIds: [] };
    const byId = new Map(entries.map((e) => [String(e.id), e]));
    /**
     * 2026-10-30 修复（R7 + 主人逐条批的第 1 条）：**相关度用三元组**，不是二元组。
     * 主人的原话：「两字重叠太松（中文两字词满地跑）」—— 二元组在中文里几乎必然重叠，等于没筛。
     * 现在：中文只认**三字**连续片段，英文/数字认 ≥2 字的整词。
     * 分数 = 命中的不同片段个数（同一个片段只算一次）。
     */
    const overlapScore = (text: string): number => {
      const s = String(text || '');
      if (s.length < 3) return 0;
      let hit = 0;
      const counted = new Set<string>();
      // 中文三元组
      for (let i = 0; i + 3 <= q.length; i += 1) {
        const g = q.slice(i, i + 3);
        if (!/^\p{Script=Han}{3}$/u.test(g)) continue;
        if (counted.has(g)) continue;
        counted.add(g);
        if (s.includes(g)) hit += 1;
      }
      // 英文/数字整词（≥2 字，避免 "a" 这种）
      for (const w of q.match(/[A-Za-z0-9]{2,}/g) ?? []) {
        if (counted.has(w)) continue;
        counted.add(w);
        if (s.includes(w)) hit += 1;
      }
      return hit;
    };
    const cands: Array<{ hit: Hit & { viaAnn?: boolean }; score: number; at: string }> = [];
    const seenIds = new Set<string>();
    const boostIds: string[] = [];
    for (const a of anns) {
      const id = String(a.entryId || '');
      if (!id || seenIds.has(id)) continue;
      const e = byId.get(id);
      if (!e || e.invalid || e.hidden) continue;
      let ek = '';
      try {
        ek = scopeKeyOf(String(e.src?.chat || ''), this.chatAlias ?? undefined);
      } catch {
        ek = '';
      }
      if (!ek || ek !== scopeKey) continue;
      const score = overlapScore(`${a.text || ''} ${a.tag || ''}`);
      if (score <= 0) continue;
      seenIds.add(id);
      /**
       * 2026-10-30（主人批的第 2 条，补漏）：**已经在命中列表里**的条目也要提权。
       * 原来这里一律跳过 → 「标过雷点、但原文本来就能命中」的那条从来拿不到 0.9，
       * 结果还是排在后面。现在记进 boostIds，由调用方把它挪到最前面。
       */
      if (existIds.has(id)) {
        boostIds.push(id);
        continue;
      }
      const hit: Hit & { viaAnn?: boolean } = {
        id,
        text: String(e.text || ''),
        region: String(e.region || ''),
        level: String(e.level || 'normal'),
        weight: Number(e.weight) || 1,
        hits: Number(e.hits) || 0,
        t: String(e.t || ''),
        gua: Number((e as Entry & { gua?: number }).gua) || 0,
        src: e.src,
        lex: 0,
        seed: 0,
        nodeW: 1,
        guaPenalty: 1,
        suppress: 1,
        regionBoost: 1,
        grounding: 0,
        spread: 0,
        /**
         * 2026-10-30 修复（主人批的第 2 条）：**不再固定 0.55 只补位**。
         * 他的原话：「批注是她写的判断，比原文值钱 —— 标过雷点的那条，字面一个都不沾也该亮」。
         * 所以给 0.9（高于常规命中的 0.3~0.85），让它能进排序前段；调用方还会把它插到列表最前面。
         */
        final: 0.9,
        viaAnn: true,
      };
      cands.push({ hit, score, at: String(a.at || '') });
    }
    // 相关度降序 → 同分按批注时间新→旧（确定性排序，结果可复现）
    cands.sort((x, y) => (y.score - x.score) || String(y.at).localeCompare(String(x.at)));
    const top = cands.slice(0, 2).map((c) => c.hit);
    const boostTop = boostIds.slice(0, 2);
    return { hits: top, boostIds: boostTop };
  }

  /** 追加一行检索日志到 workspace/memory/retrieve.jsonl（失败只 warn，不影响检索）。 */
  private logRetrieve(query: string, topK: number, ms: number, injected: boolean, hits: Hit[], extra?: { trigger?: string; chat?: string; pushed?: boolean }): void {
    const file = this.retrieveLogFile();
    const dir = dirname(file);
    if (dir && !existsSync(dir)) {
      try {
        mkdirSync(dir, { recursive: true });
      } catch {
        // 目录建不起来就不记，别让日志拖垮检索
      }
    }
    const row = {
      at: new Date().toISOString(),
      query,
      topK,
      ms,
      injected,
      trigger: extra?.trigger || 'tool',
      chat: extra?.chat || '',
      pushed: extra?.pushed === true,
      hits: hits.map((h) => ({ id: h.id, score: h.final, region: h.region })),
    };
    try {
      // 2026-11-06（P0）：检索台账按天/按大小轮转（以前只增不减，已 2.3MB）
      appendLedgerLine(file, JSON.stringify(row) + '\n', { maxBytes: 4 * 1024 * 1024 });
    } catch (err) {
      this.host?.log.warn(`检索日志写入失败：${(err as Error).message}`);
    }
  }

  /** 只读 retrieve.jsonl 末尾 64KB，按行切出最近 n 条；解析失败的跳过。 */
  private readRetrieveTail(n: number): Array<{ at: string; query: string; topK: number; ms: number; injected: boolean; trigger: string; chat: string; pushed: boolean; hits: Array<{ id: string; score: number; region: string }> }> {
    const file = this.retrieveLogFile();
    if (!existsSync(file)) return [];
    let text = '';
    try {
      const st = statSync(file);
      const size = st.size;
      const fd = openSync(file, 'r');
      try {
        const len = Math.min(64 * 1024, size);
        const buf = Buffer.alloc(len);
        let read = 0;
        while (read < len) {
          const r = fsReadSync(fd, buf, read, len - read, size - len + read);
          if (r <= 0) break;
          read += r;
        }
        text = buf.toString('utf8');
      } finally {
        closeSync(fd);
      }
    } catch {
      return [];
    }
    // 只取最后一段完整行（可能从 64KB 中间截断，首行丢弃）
    const lines = text.split('\n');
    if (lines[lines.length - 1]?.trim() === '') lines.pop();
    const out: Array<{ at: string; query: string; topK: number; ms: number; injected: boolean; trigger: string; chat: string; pushed: boolean; hits: Array<{ id: string; score: number; region: string }> }> = [];
    for (let i = lines.length - 1; i >= 0 && out.length < n; i -= 1) {
      const s = lines[i].trim();
      if (!s) continue;
      try {
        const row = JSON.parse(s) as Record<string, unknown>;
        const hits = Array.isArray(row.hits) ? row.hits.map((h) => {
          const o = (h ?? {}) as Record<string, unknown>;
          return { id: String(o.id ?? ''), score: Number(o.score ?? 0), region: String(o.region ?? '') };
        }) : [];
        out.push({
          at: String(row.at ?? ''),
          query: String(row.query ?? ''),
          topK: Number(row.topK ?? 0),
          ms: Number(row.ms ?? 0),
          injected: Boolean(row.injected ?? false),
          trigger: String(row.trigger ?? 'tool'),
          chat: String(row.chat ?? ''),
          pushed: Boolean(row.pushed ?? false),
          hits,
        });
      } catch {
        // 坏行跳过
      }
    }
    return out;
  }

  /**
   * 2026-10-28：她「现在在干嘛」——只读 Coo 自己的日志尾部和 retrieve.jsonl，不造假。
   * 解析规则简单直接：取最后一条能认出来的事件（收消息 / 回话 / 看图 / 检索 / 重试）。
   */
  private readActivity(): { at: string; kind: string; where: string; text: string; ageSec: number; line: string } {
    const out = { at: '', kind: 'idle', where: '', text: '', ageSec: 0, line: '' };
    try {
      const memDir = String(this.opts.cfg.memory?.dir || '');
      // core.log 在 data/logs 下：memory → workspace → companion → home → data
      const logFile = join(dirname(dirname(dirname(dirname(memDir)))), 'logs', 'core.log');
      if (!existsSync(logFile)) return out;
      const st = statSync(logFile);
      const start = Math.max(0, st.size - 96 * 1024);
      const fd = openSync(logFile, 'r');
      const buf = Buffer.alloc(st.size - start);
      try { fsReadSync(fd, buf, 0, buf.length, start); } finally { closeSync(fd); }
      const lines = buf.toString('utf8').split(String.fromCharCode(10)).filter((l) => l.trim());
      for (let i = lines.length - 1; i >= 0 && i > lines.length - 80; i -= 1) {
        const ln = lines[i];
        const tm = /^\[(\d{2}):(\d{2}):(\d{2})/.exec(ln);
        if (!tm) continue;
        const pick = (kind: string, where: string, text: string) => { out.kind = kind; out.where = where; out.text = text; out.line = ln.slice(0, 220); };
        const mi = /HANDLE_IN kind=(group|private) text=("*)(.{0,60})/.exec(ln);
        if (mi) { pick('read', mi[1] === 'group' ? '群' : '私聊', mi[3].replace(/\\s+/g, ' ').slice(0, 40)); break; }
        if (/qq_send调用参数|\[发送 -> /.test(ln)) { pick('send', '', ''); break; }
        if (/辅助视觉/.test(ln)) { pick('image', '', ''); break; }
        if (/LLM 调用失败|retrying/.test(ln)) { pick('retry', '', ''); break; }
        if (/HANDLE_PUSH ok/.test(ln)) continue;
      }
      // 检索日志更新的话，优先播报「刚想起来」
      try {
        const tail = this.readRetrieveTail(1);
        if (tail.length) {
          const last = tail[0];
          const ageMs = Date.now() - Date.parse(last.at);
          if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 8 * 60 * 1000) {
            out.kind = 'recall';
            out.where = last.trigger === 'auto' ? '自动' : '';
            out.text = String(last.query || '').slice(0, 24);
            out.ageSec = Math.round(ageMs / 1000);
            return out;
          }
        }
      } catch { /* 忽略 */ }
      // 「刚记住」：抽取到新命题也算动静（用户要的"她真的在记"）
      const ingAge = this.lastIngestAt ? Date.now() - this.lastIngestAt : Infinity;
      if (ingAge < 3 * 60 * 1000) {
        out.kind = 'record';
        out.where = '记忆 +' + this.lastIngestAdded;
        out.text = this.lastIngestText;
        out.ageSec = Math.round(ingAge / 1000);
        return out;
      }
    } catch { /* 读不到就当 idle */ }
    return out;
  }

  /** brain 面板的 retrieve 摘要：行数、最后一条时间、最近 5 条。 */
  private retrieveStats(): { lines: number; lastAt: string; latest: Array<{ at: string; query: string; topK: number; ms: number; injected: boolean; trigger: string; chat: string; pushed: boolean; hits: Array<{ id: string; score: number; region: string }> }> } {
    const tail = this.readRetrieveTail(5);
    let lines = 0;
    for (const r of tail) lines += 1;
    // 行数：尾读只覆盖最后 64KB，补上文件整体行数
    const file = this.retrieveLogFile();
    if (existsSync(file)) {
      try {
        const raw = readFileSync(file, 'utf8');
        lines = raw.split('\n').filter((l) => l.trim() !== '').length;
      } catch {
        // 读不到就用尾读条数兜底
      }
    }
    const lastAt = tail.length ? tail[0].at : '';
    return { lines, lastAt, latest: tail };
  }

  /**
   * 每轮环境块（不依赖问题，所以能进 system 前缀）。
   *
   * 【2026-10-29 A3 重写】原来这里挑 3 条「近期记得的事」直接摆进 system 前缀。
   * 而 system 前缀是**全局广播**（每个会话每轮都带）、**不可撤销**（发出去就发出去了）。
   * 实测后果：她的私聊和桌宠记忆会出现在每一个群里（候选池 Top30 里 87% 是私域条目），
   * 而且她自己删不掉、事后也查不到漏了哪条。
   *
   * 现在只输出「索引卡」——告诉她自己有记忆、有多少、怎么查，**不摆任何具体内容**。
   * 具体记忆只能走两条按需通道：自动回想（带 G0 隐私闸）和 fish_memory 工具（按会话）。
   */
  /**
   * ⑥ 的状态来源开关（2026-10-29 路线 A：自主独立）。
   * 默认 `auto` —— 用鱼脑**自己的记忆**算状态（selfstate + lifecontent），不读人味的 json；
   * `humanlike` 保留给并行对比和回滚用。
   */
  private behaviorState(entries: Entry[]): BehaviorState {
    const mode = this.opts.cfg.brain?.behavior?.mode ?? 'auto';
    if (mode === 'humanlike') return readBehavior(String(this.opts.cfg.memory?.dir || ''));
    const bucket = Math.floor(Date.now() / (25 * 60 * 1000));
    const mood = this.currentMood();
    return readBehaviorAuto(entries, {
      ownerQq: this.ownerQq(),
      bucket,
      moodValence: mood ? moodValence(mood.mood) : undefined,
    }).state;
  }

  /**
   * 情绪状态机（2026-10-29）—— 文件 `memory/mood-state.json`，几十字节。
   *
   * 为什么要状态机而不是每句打分（第一版我做错了，记在这里）：
   *   ① 一句话的情绪 ≠ 她现在的心情；
   *   ② 每句都变会让 system 前缀每轮抖动（缓存全废）；
   *   ③ 人味已经有成熟机制（mood + 到期时间 moodUntil + 事件触发），该照它而不是另造。
   *
   * 三条规则（都在 emotion.ts 里实现，这里只负责读写）：
   *   · 到期自然漂移（35~75 分钟一档）
   *   · 被真实对话触发（弱负面要连续两次、强负面/正面一次就切）
   *   · 切换后锁一段时间（负面 30~50 分钟、正面 90~150 分钟）
   */
  private moodFile(): string {
    return join(String(this.opts.cfg.memory?.dir || ''), 'mood-state.json');
  }

  private currentMood(): MoodState | null {
    if (this.moodState) return this.moodState;
    try {
      const raw = readFileSync(this.moodFile(), 'utf8');
      const parsed = JSON.parse(raw) as MoodState;
      if (parsed && typeof parsed.mood === 'string') {
        this.moodState = parsed;
        return parsed;
      }
    } catch {
      /* 没有就等到第一次触发时建 */
    }
    return null;
  }

  private saveMood(st: MoodState): void {
    this.moodState = st;
    const now = Date.now();
    if (now - this.moodSavedAt < 5 * 60 * 1000) return; // 写盘节流：5 分钟最多一次
    this.moodSavedAt = now;
    const dir = String(this.opts.cfg.memory?.dir || '');
    if (!dir) return;
    try {
      writeTextAtomic(this.moodFile(), JSON.stringify(st));
    } catch {
      /* 写不下不影响运行 */
    }
  }

  /** 被一条真实消息触发（在 autoRecallTickInner 里调，只传正文）。 */
  private reactMood(text: string): void {
    try {
      const now = Date.now();
      const bucket = Math.floor(now / (40 * 60 * 1000));
      let st = this.currentMood() ?? driftMood(EMPTY_MOOD, now, bucket);
      const r = reactToText(st, text, now, bucket);
      if (r.changed) {
        this.host?.log.info(`鱼脑心情：${st.mood} → ${r.state.mood}（${r.kind}：${r.signals.slice(0, 3).join('/')}）`);
      }
      st = r.state;
      // 顺手做自然漂移（到期就换一档）
      st = driftMood(st, now, bucket);
      this.saveMood(st);
    } catch {
      /* 情绪状态机绝不影响主流程 */
    }
  }

  /**
   * 十模块健康灯（8 盏，2026-10-29）。
   * 面板是主人唯一"看得见"的地方（他原话：鱼脑十个模块只有 2 盏灯）。
   * **任何一块取不到就如实 offline/warn**，出错也不许把面板搞崩 —— 所以整体包在 try 里。
   */
  private brainLamps(): Lamp[] {
    try {
      const dir = String(this.opts.cfg.memory?.dir || '');
      const entries = this.memoryEntries();
      const numbers = computeSelfNumbers(entries, {
        ownerQq: this.ownerQq(),
        moodValence: (() => {
          const m = this.currentMood();
          return m ? moodValence(m.mood) : undefined;
        })(),
      });
      const maintain = dir ? loadMaintainState(dir) : undefined;
      let pending = 0;
      try {
        pending = loadPending(this.pendingFile()).length;
      } catch {
        pending = 0;
      }
      const videoEntries = entries.filter((e) => String(e.src?.chat || '') === 'browser').length;
      const visualEntries = entries.filter((e) => String(e.region || '') === 'visual').length;
      const mediaOn = this.opts.cfg.brain?.media?.enabled !== false;
      const recall = this.autoRecallCount || this.recallEmptyCount
        ? {
            lastAt: this.lastAutoRecallAt ? new Date(this.lastAutoRecallAt).toISOString() : undefined,
            injected: this.autoRecallCount,
            empty: this.recallEmptyCount,
          }
        : null;
      return computePanelLamps({
        now: Date.now(),
        entries,
        maintain: maintain ?? null,
        selfState: {
          energy: numbers.energy,
          valence: numbers.valence,
          affinityCount: numbers.affinity.length,
          ownerGapMin: numbers.ownerGapMin,
        },
        recall,
        scrubCount: this.scrubbedTotal,
        visualCount: visualEntries,
        videoSource: mediaOn ? (videoEntries > 0 ? 'on' : 'off') : 'missing',
        rules: { iron: this.ruleList().length, pending },
        // 路径体检：降级时面板直接说清"为什么一条记忆都没有"（修「装了是空的」）
        pathDiag: (() => {
          try {
            const d = diagnosePaths();
            return { ok: d.ok, problems: d.problems, memoryDir: String(this.opts.cfg.memory?.dir || describePaths().memoryDir || '') };
          } catch {
            return null;
          }
        })(),
      });
    } catch (err) {
      try {
        this.host?.log.warn(`状态灯计算失败：${(err as Error)?.message || err}`);
      } catch {
        /* 连日志都失败就算了，绝不能让面板崩 */
      }
      return [];
    }
  }

  /**
   * 视觉记忆：记一条"看过/用过/收过/收到"的图或表情包（2026-10-29）。
   *
   * 为什么必须记**语境**：文件名（`sticker-8a1af7.gif`）本身不是锚点，她以后问"那个表情包"
   * 只能靠当时的群、当时在聊什么来对上。所以每条都带 chat / speaker / context。
   * 失败一律静默（记忆只是加分项，不能因为它把看图/发表情搞坏）。
   */
  private recordVisual(kind: VisualRecord['kind'], action: VisualRecord['action'], opts: { file?: string; chat?: string; speaker?: string; context?: string; mood?: string }): void {
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir || this.opts.cfg.memory?.visual?.enabled === false) return;
    try {
      const now = new Date().toISOString();
      appendVisual(visualFile(dir), {
        kind,
        action,
        file: opts.file ? String(opts.file).slice(0, 120) : undefined,
        chat: String(opts.chat || '').slice(0, 80),
        speaker: String(opts.speaker || '').slice(0, 60),
        t: now,
        lastSeenAt: now,
        seen: 1,
        context: opts.context ? String(opts.context).slice(0, 40) : undefined,
        mood: opts.mood ? String(opts.mood).slice(0, 40) : undefined,
      });
      // 新记忆进来 → 缓存作废，下一次回想才看得到（跟 ingest 同一个口径）
      this.memoryCache = null;
    } catch (err) {
      this.host?.log.warn(`视觉记忆写入失败（不影响看图）：${(err as Error).message}`);
    }
  }

  /**
   * ② 身份册（2026-10-29 接线）—— 原来只有 import，全仓零调用。
   *
   * 做什么：
   *   ① 进 system 前缀一小段「我认识谁」（**只给熟人/主人，不给陌生人**，避免把群友名单广播到每个会话）
   *   ② 给检索命中标"这人是谁"（⑦ 晋升、⑧ 判定都靠它区分主人/熟人/路人）
   *   ③ 顺手把新见到的有 QQ 的人 learn 进 identities.jsonl（只写自己的文件，不碰主库）
   *
   * 缓存 10 分钟（`identityBookCache` 早就有字段，之前从来没用过）。
   */
  private identityBook(): IdentityBook | null {
    const dir = String(this.opts.cfg.memory?.dir || '').trim();
    if (!dir) return null;
    const now = Date.now();
    if (this.identityBookCache && now - this.identityBookCache.at < 10 * 60 * 1000) {
      return this.identityBookCache.book;
    }
    try {
      const book = loadIdentityBook(dir, {
        ownerQq: this.ownerQq(),
        peers: [],
      });
      this.identityBookCache = { at: now, book };
      return book;
    } catch (err) {
      this.host?.log.warn(`身份册加载失败（不影响其它功能）：${(err as Error).message}`);
      return this.identityBookCache?.book ?? null;
    }
  }

  /**
   * 前缀里的身份段：**只列主人 + 同类 + 熟人**，最多 6 个名字。
   * 陌生群友不进前缀（那是把名单广播出去，而且对"她说话"没帮助）。
   * 名字只给昵称，**不给 QQ**（QQ 号是隐私，进前缀更容易被截图外泄）。
   *
   * ⚠️ 主人亲自纠正后的硬规则：**认人只认 QQ 号，昵称只是显示用**。
   *   曾经踩过：私聊里混着**别的 AI 的台词**，名字被挂到主人 QQ 上，
   *   前缀里就出现「主人『某个他根本没叫过的名字』」。
   *   现在只在 `identity.ts` 里保留了「带显式 QQ 证据」的名字，这里再防一道：
   *   主人的名字**必须有 QQ 佐证**才显示，否则只显示「主人」。
   */
  /**
   * 2026-10-30 修复（P0-#10）**人物卡**（主人 2.0 图里「心光」的常驻灯之一）。
   *
   * 她说的痛点：「记人：谁是谁、什么脾气、跟谁好 —— 这个不该靠检索，该像常驻的小卡片，见到人就在」。
   * 所以这张卡**不走检索**，直接从归档链路留下的内存原料渲染；进 system 前缀。
   *
   * 三条硬约束（Lead 2026-10-30 批的，一条都不许破）：
   *   · **只取当前场子**（`scopeKeyOf` 相等），绝不跨场子 —— 群里绝不显示私聊里的人；
   *   · 每句原话 ≤40 字（原料入库时就截断），整卡**硬顶 300 字**；
   *   · **内容必须稳定**：同样的状态出同样的文本。做法是时间只用粗档（刚刚/刚才/早些）
   *     且渲染结果缓存 5 分钟（原料 stamp 没变就完全复用），否则每轮前缀缓存全失效、成本反升。
   * 关掉：`brain.cards.enabled: false` → 返回空串（ENV_PROMPT.md 那边就是一条空行）。
   */
  private cardsBlock(): string {
    const cfg = this.opts.cfg;
    if (cfg.enabled === false) return '';
    if (cfg.brain?.cards?.enabled === false) return '';
    const now = Date.now();
    // ① 当前场子：优先「刚刚还有人在说话」的那个场子（liveConvs 每条消息都会更新）
    let key = '';
    let bestAt = 0;
    for (const [k, t] of this.liveConvs) {
      if (now - t <= 20 * 60 * 1000 && t > bestAt) {
        bestAt = t;
        key = k;
      }
    }
    if (!key || !this.recentPeople.has(key)) {
      // 退回：最近有过消息的场子（刚重启时 liveConvs 还是空的，靠这份原料兜底）
      key = '';
      let fallbackAt = 0;
      for (const [k, rec] of this.recentPeople) {
        if (now - rec.at <= 30 * 60 * 1000 && rec.at > fallbackAt) {
          fallbackAt = rec.at;
          key = k;
        }
      }
    }
    const rec = key ? this.recentPeople.get(key) : undefined;
    if (!rec || !rec.people.length) {
      this.cardsCache = null;
      return '';
    }
    // ② 缓存：同一场子 + 同一批原料 → 5 分钟内文本逐字节一致（保护前缀缓存）
    const stamp = `${rec.label}|${rec.people.length}|${rec.people[rec.people.length - 1]?.at ?? 0}`;
    if (this.cardsCache && this.cardsCache.key === key && this.cardsCache.stamp === stamp
      && now - this.cardsCache.at < 5 * 60 * 1000) {
      return this.cardsCache.block;
    }
    // ③ 渲染：同名只留最新一条 → 按时间倒序取 3 人（确定性排序，不抖）
    const latest = new Map<string, { name: string; text: string; at: number }>();
    for (const p of rec.people) latest.set(p.name, p);
    const picks = [...latest.values()].sort((a, b) => b.at - a.at).slice(0, 3);
    const coarse = (at: number): string => {
      const min = Math.max(0, (now - at) / 60000);
      if (min <= 3) return '刚刚';
      if (min <= 15) return '刚才';
      return '早些';
    };
    const label = String(rec.label || key).replace(/\s+/g, ' ').slice(0, 24);
    /**
     * 2026-10-30（主人批的人物卡第 1 条）：「刚刚说」那句**每人只留半句**，别三个人各一整段。
     * 半句 = 18 字以内；整卡硬顶从 300 字降到 **200** 字（前缀成本再压一档）。
     * 其余行为不动：只本场、最多 3 人、逐字节稳定（粗档时间 + 5 分钟缓存）、可关。
     */
    const HALF = 18;
    const lines = picks.map((p) => {
      const t = String(p.text || '').trim();
      const half = t.length > HALF ? `${t.slice(0, HALF)}…` : t;
      return `- ${p.name} ${coarse(p.at)}${half ? `说「${half}」` : '在'}`;
    });
    let block = `【现在这个场子的人】${label}` + String.fromCharCode(10) + lines.join(String.fromCharCode(10));
    /**
     * 2026-10-30（状态卡·悬着没回）：「我更想先看见『谁在、哪句话还悬着没回』」。
     *
     * 判据（Lead 定的口径）：
     *   · 同一场子里，**最后一次别人说话之后她还没说过话**（`selfSpokeAt` 里没有更晚的记录）；
     *   · 且距今 **≥3 分钟**（她可能正在打字，别误报）；
     *   · 只看最近 2 小时内的场子（更早的是"过去了"，不是"悬着"）；
     *   · 多个场子同时悬着 → **只取最久的那一个**（waiting 最大 = 时间最早）。
     * 渲染：最多一行、半句 ≤18 字、时间只用粗档（刚才 / N 分钟前，5 分钟一档），保证文本稳定。
     * 字数：整卡仍硬顶 200 字；**超了就砍这一行、保人物行**（人物行是这张卡的主体）。
     */
    let pendingLine = '';
    try {
      const nowMs = Date.now();
      let oldest = { at: 0, label: '', text: '' };
      for (const [pk, prec] of this.recentPeople) {
        /**
         * 2026-10-30 修复（N-1）：**别拿"这一句"当悬着的话头**。
         * 原来只取最后一句 —— 而最后一句常常是「主人选了第 1 项」「[调用] xxx」这种非话题，
         * 显示成"悬着没回"既没信息量又会误导。这里用 `isNotATopic()` 往回挑第一句能当话题的。
         */
        let last: { name: string; text: string; at: number } | undefined;
        for (let i = prec.people.length - 1; i >= 0; i -= 1) {
          const cand = prec.people[i];
          if (!cand) continue;
          if (!isNotATopic(String(cand.text || ''))) {
            last = cand;
            break;
          }
        }
        if (!last) continue;
        if (nowMs - last.at > 120 * 60 * 1000) continue;      // 超过 2 小时：不算"悬着"
        if (nowMs - last.at < 3 * 60 * 1000) continue;        // 不到 3 分钟：她可能正在打字
        const spoke = this.selfSpokeAt.get(pk) ?? 0;          // 这个场子她最后一次说话
        if (spoke >= last.at) continue;                        // 已经回过，不悬
        if (!oldest.at || last.at < oldest.at) {
          oldest = { at: last.at, label: prec.label || pk, text: String(last.text || '') };
        }
      }
      if (oldest.at) {
        const mins = Math.max(3, Math.round((nowMs - oldest.at) / 60000));
        // 粗档：5 分钟一档（10 分钟以内说"刚才"），避免每分钟变一次把前缀缓存抖坏
        const wait = mins <= 10 ? '刚才' : `${Math.floor(mins / 5) * 5} 分钟前`;
        const rawText = oldest.text.trim();
        const half = rawText.length > HALF ? `${rawText.slice(0, HALF)}…` : rawText;
        const label2 = String(oldest.label).replace(/\s+/g, ' ').slice(0, 20);
        pendingLine = half
          ? `- 悬着：${label2} ${wait}那句「${half}」还没回`
          : `- 悬着：${label2} ${wait}那句还没回`;
      }
    } catch {
      /* 判不出来就不显示这一行，卡片照旧 */
    }
    // 先把人物行按 200 字硬顶收好，再看能不能容下"悬着"那一行（容不下就砍它，保人物行）
    if (block.length > 200) block = block.slice(0, 197) + '…';
    if (pendingLine && block.length + 1 + pendingLine.length <= 200) {
      block = block + String.fromCharCode(10) + pendingLine;
    }
    this.cardsCache = { at: now, key, stamp, block };
    return block;
  }

  private identityBlock(): string {
    if (this.opts.cfg.brain?.identity?.enabled === false) return '';
    const book = this.identityBook();
    if (!book) return '';
    const picks = [...book.people.values()]
      .filter((p) => p.kind === 'owner' || p.kind === 'peer' || p.names.length > 0)
      .sort((a, b) => ({ owner: 0, peer: 1, human: 2, unknown: 3 })[a.kind] - ({ owner: 0, peer: 1, human: 2, unknown: 3 })[b.kind])
      .slice(0, 6);
    if (!picks.length) return '';
    const lines = picks.map((p) => {
      const who = p.kind === 'owner' ? '主人' : p.kind === 'peer' ? '同类' : '熟人';
      const name = p.names[p.names.length - 1] || '';
      // 主人这一档：名字不可疑才显示；其它档：有名字就显示
      const base = name ? `${who}「${name}」` : who;
      /**
       * 2026-11-03（P1-2）：把人物卡画像一起带上。
       * `brain/identity.ts:193-202` 早就把 `profiles.jsonl` 的 text 前 120 字
       * 挂进了 `book.people[qq].note`，但这里只渲染名字 —— 结果是「我认识 X」
       * 有了、「X 是个什么样的人」没有。截 40 字，最多 6 个人，≤240 字前缀。
       */
      const note = String((p as { note?: string }).note ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
      return note ? `${base}——${note}` : base;
    });
    return `【我认识的人】${lines.join('、')}（认人只认 QQ 号；昵称只是显示用，别拿昵称去认人）`;
  }

  /** ① 的生效配置（默认值 + 用户覆盖），多处在用（purposeTick / shadowPlay 的安静时段） */
  private purposeCfg(): typeof DEFAULT_PURPOSE_CONFIG {
    return { ...DEFAULT_PURPOSE_CONFIG, ...(this.opts.cfg.brain?.purpose ?? {}) } as typeof DEFAULT_PURPOSE_CONFIG;
  }

  /**
   * ② 身份沉淀：在**确凿**的情形下把"这个人是谁"落进 `identities.jsonl`。
   *
   * 只认这三种（其余一律不写，避免把群里几百个路人全记下来）：
   *   ① 主人私聊（对端 QQ = 主人）
   *   ② speaker 显式带 QQ（`某人(QQ:123)`）
   *   ③ 桌宠通道（主人 10-28 定「桌宠当成我们的私聊」）
   *
   * 去重：同 QQ 同一天只写一次（`identities.jsonl` 只追加，重复写会长得没边）。
   */
  private learnSpeakerOnce(conv: string, speaker: string): void {
    if (this.opts.cfg.brain?.identity?.enabled === false) return;
    const dir = String(this.opts.cfg.memory?.dir || '').trim();
    if (!dir) return;

    const owner = this.ownerQq();
    const convStr = String(conv || '');
    const sp = String(speaker || '').trim();

    // 判定"确凿"：哪种情形
    let qq = '';
    let name = '';
    let kind: 'owner' | 'human' = 'human';
    const priv = /^private[:_.](\d{5,12})$/i.exec(convStr);
    if (priv) {
      // 私聊：对端就是说话人
      qq = priv[1];
      name = sp || '';
      kind = qq === owner ? 'owner' : 'human';
    } else if (/^(pet|desktop-pet|桌宠)$/i.test(convStr)) {
      // 桌宠：这是主人自己的场子
      if (!owner) return; // 不知道主人是谁就不写，免得记错
      qq = owner;
      name = sp || '主人';
      kind = 'owner';
    } else {
      // 群聊：只认 speaker 里显式带的 QQ
      const m = /(?:QQ[:：]?\s*)?([1-9]\d{4,11})/.exec(sp);
      if (!m) return;
      qq = m[1];
      name = sp.replace(/[（(][^)）]*[)）]/g, '').replace(/\d{5,12}/g, '').trim();
      kind = qq === owner ? 'owner' : 'human';
    }
    if (!/^\d{5,12}$/.test(qq)) return;

    // 去重：今天已经写过这个 QQ 就跳过
    const today = new Date().toISOString().slice(0, 10);
    if (this.identityLearnDay !== today) {
      this.identityLearnDay = today;
      this.identityLearnedToday = new Set();
    }
    if (this.identityLearnedToday.has(qq)) return;
    this.identityLearnedToday.add(qq);

    try {
      learn(dir, qq, name, kind);
      // 写了就让身份册缓存失效，下一轮读到新的
      this.identityBookCache = null;
    } catch (err) {
      this.host?.log.warn(`② 身份沉淀失败（不影响认人）：${(err as Error).message}`);
    }
  }

  /**
   * ⑧ reason 的 shadow 判定（2026-10-29 接线，**不改变行为**）。
   * 只把"她本来会怎么判"写进 decisions.jsonl，供 24h 后标阈值用。
   */
  private shadowReason(text: string, conv: string, addressed: boolean): void {
    const dir = String(this.opts.cfg.memory?.dir || '').trim();
    if (!dir || this.opts.cfg.brain?.reason?.shadow === false) return;
    try {
      if (!this.reasonShadow) this.reasonShadow = loadReasonState(dir);
      const book = this.identityBook();
      let speakerKind: 'owner' | 'member' | 'self' | 'unknown' = 'unknown';
      try {
        if (book) {
          const sp = String(this.lastSpeakerOf(conv) || '');
          speakerKind = classify(book, sp, conv).kind as 'owner' | 'member' | 'self' | 'unknown';
        }
      } catch {
        speakerKind = 'unknown';
      }
      const r = shadowJudge({
        memoryDir: dir,
        text,
        chat: conv,
        addressed,
        speakerKind,
        state: this.reasonShadow,
      });
      this.reasonShadow = r.state;
    } catch (err) {
      this.host?.log.warn(`⑧ shadow 判定失败（不影响行为）：${(err as Error).message}`);
    }
  }

  /** 记一下每个会话最近一条消息是谁说的（身份判定用） */
  private lastSpeakerOf(conv: string): string {
    return this.lastSpeakers.get(String(conv || '')) || '';
  }

  /**
   * ⑩ play 的 shadow 判定（2026-10-29 接线，**不会真去玩**）。
   * 每 10 分钟最多评估一次；题材来自 `gamelearn.harvestGameNotes()`（替代 humanlike/learn.json）。
   */
  private shadowPlay(): void {
    const dir = String(this.opts.cfg.memory?.dir || '').trim();
    if (!dir || this.opts.cfg.brain?.play?.shadow === false) return;
    const now = Date.now();
    if (now - this.lastPlayShadowAt < 10 * 60 * 1000) return;
    this.lastPlayShadowAt = now;
    try {
      if (!this.playShadow) this.playShadow = loadPlayState(dir);
      const entries = this.memoryEntries();
      const topics = harvestGameNotes({ entries, now, limit: 8 });
      let idleMs = Number.POSITIVE_INFINITY;
      if (this.lastExternalAt) idleMs = now - this.lastExternalAt;
      const quiet = inQuietHours(now, this.purposeCfg());
      const numbers = computeSelfNumbers(entries, { ownerQq: this.ownerQq() });
      shadowPlayTick({
        memoryDir: dir,
        now,
        portrait: { energy: numbers.energy },
        topics,
        idleMs,
        quiet,
        state: this.playShadow,
      });
    } catch (err) {
      this.host?.log.warn(`⑩ shadow 判定失败（不影响行为）：${(err as Error).message}`);
    }
  }

  /**
   * 主人 QQ（2026-10-29 自动推断）—— **这是跨会话放行、交情、身份册的总开关**。
   *
   * 踩过的坑：为了对外发包不带个人信息，`memory.ownerQq` 默认改成空串；
   * 结果 `crossAllowed` 里 `isOwnerPrivate()` 永远 false → **所有跨会话放行静默失效**
   * （主人私聊的东西从桌宠查不到，桌宠 13:15 复测复现）。
   *
   * 现在：配置填了用配置；没填就**从数据里推**（私聊里消息最多的那个 + identities.jsonl），
   * 推不出来就保守返回空串（宁可少放行，不可泄漏）。缓存 30 分钟。
   */
  private ownerQq(): string {
    const cfgQq = String(this.opts.cfg.memory?.ownerQq || '').trim();
    if (/^\d{5,12}$/.test(cfgQq)) return cfgQq;
    const now = Date.now();
    if (this.ownerQqCache && now - this.ownerQqCache.at < 30 * 60 * 1000) return this.ownerQqCache.qq;
    const dir = String(this.opts.cfg.memory?.dir || '').trim();
    let qq = '';
    let why = '';
    try {
      /**
       * ⚠️ 2026-10-29 修（严重递归）：原来这里调 `this.memoryEntries()` 拿条目，
       * 而 `memoryEntries()` 内部又要 `this.ownerQq()`（加载命题层时用）——
       * **无限递归**，缓存未命中时直接炸掉整条记忆加载路径。
       * 桌宠复测一直失败就是这个：生产上记忆加载整体异常。
       *
       * 现在：**绕开 memoryEntries，直接读 entries.jsonl**（只读、独立）。
       * 这是唯一能打破循环的办法 —— inferOwner 只要能数私聊条数就够了，不需要完整检索池。
       */
      const entriesFile = join(dir, 'entries.jsonl');
      const raw = existsSync(entriesFile) ? loadEntries(entriesFile) : [];
      const inferred = inferOwner('', dir, raw);
      qq = inferred.qq;
      why = inferred.why;
    } catch (err) {
      qq = '';
      why = '推断出错：' + String((err as Error)?.message || err).slice(0, 40);
    }
    this.ownerQqCache = { at: now, qq };
    if (qq && !this.ownerQqLogged) {
      this.ownerQqLogged = true;
      this.host?.log.info(`鱼脑主人：自动推断为 ${qq.slice(0, 3)}***${qq.slice(-2)}（依据：${why}）`);
    } else if (!qq && !this.ownerQqLogged) {
      this.ownerQqLogged = true;
      this.host?.log.warn(`鱼脑主人：推断不出来（${why}）；跨会话放行会保守关闭，建议在设置里填 memory.ownerQq`);
    }
    return qq;
  }

  /**
   * P0-1（2026-11-10）：写入口 ownerId 的**唯一取值口径**。
   *
   * 为什么需要它：ingest 路径原来写死 `'1000000000'`，而生产主人是 1476831728 ——
   * 审计基线 10,156 条 entries 里 10,035 条 ownerId 是占位号；同时另有两套口径各算各的
   * （`ownerQq()` 推断、props/gate 各收一个 ownerQq 参数）。这里把"写什么"收敛成一处。
   *
   * 语义：
   *   · `memory.privacy.ownerIdUnify === true` 且推断出真号 → 写真号；
   *   · 否则 → 退回 `'1000000000'`（**旧行为**，含"推断不出来"的情形）。
   * 为什么不退回空串：`appendEntries` 的 baseWeight 用 `ownerId === speakerId` 判主人权重，
   * 退成空串会让主人自己的话从 4.0 静默掉到 1.5 —— 那是比占位号更难回滚的隐性变更。
   */
  private memoryOwnerId(): string {
    if (this.opts.cfg.memory?.privacy?.ownerIdUnify !== true) return '1000000000';
    const qq = this.ownerQq();
    return /^\d{5,12}$/.test(qq) ? qq : '1000000000';
  }

  /**
   * P0-3（2026-11-10）：只读影子。见 `memory/shadow.ts` 与 `memory.shadow.*` 四个开关。
   *
   * 只做投影 + 判定 + 追加一行台账；**不参与注入**、不写 entries、不读第二遍盘。
   * 任何异常只 warn —— 影子存在的意义是"拿证据"，不是"多一个能让她不说话的单点"。
   */
  private shadowTick(input: {
    query: string;
    hits: Hit[];
    entries: Entry[];
    targetChats: string[];
    memoryDir: string;
    gate?: { kept: string[]; droppedEcho: number; droppedNoise: number; droppedPersona: number; droppedCrossChat: number };
  }): void {
    const sc = this.opts.cfg.memory?.shadow;
    if (sc?.enabled !== true) return;
    try {
      const run = projectHits({
        query: input.query,
        hits: input.hits,
        entries: input.entries,
        targetChats: input.targetChats,
        ownerQq: this.ownerQq(),
        aliases: this.chatAlias ?? undefined,
        gate: input.gate,
        shadow: sc,
      });
      if (sc.audit !== false && input.memoryDir) appendShadowAudit(input.memoryDir, run);
    } catch (err) {
      this.host?.log.warn(`影子召回失败（不影响注入）：${String((err as Error)?.message || err).slice(0, 120)}`);
    }
  }

  private memoryEnvBlock(): string {
    const cfg = this.opts.cfg;
    if (cfg.enabled === false || cfg.memory?.recall?.enabled === false) return '';
    // stamp 变了才重建：避免状态抖动导致 system prefix 缓存反复失效
    let stamp = '';
    // 先把条目取出来（下面状态块要用），再判缓存
    let entriesCache: Entry[] = [];
    try {
      entriesCache = this.memoryEntries().filter((e) => !e.invalid && !e.hidden);
    } catch {
      entriesCache = [];
    }
    const c0 = this.memoryBlockCache;
    if (c0) {
      try {
        const peek = this.behaviorState(entriesCache);
        const s = peek.tone + '|' + peek.activity + '|' + peek.mood + '|' + Math.floor((peek.minutesSinceReach ?? 0) / 60);
        if (c0.stamp === s && Date.now() - c0.at < 600000) return c0.block;
      } catch {
        if (Date.now() - c0.at < 600000) return c0.block;
      }
    }
    let block = '';
    try {
      const entries = entriesCache;
      if (entries.length > 0) {
        // 只统计，不取任何条目内容
        const chats = new Set<string>();
        const nowMs = Date.now();
        let fresh = 0;
        for (const e of entries) {
          const chat = String(e.src?.chat || '');
          if (chat) chats.add(chat);
          if (nowMs - (Date.parse(e.t) || 0) < 24 * 3600 * 1000) fresh += 1;
        }
        // 状态（行为）——只放稳定字段，见下方 stamp
        let behaviorText = '';
        try {
          const st = this.behaviorState(entries);
          stamp = st.tone + '|' + st.activity + '|' + st.mood + '|' + Math.floor((st.minutesSinceReach ?? 0) / 60);
          behaviorText = '【你现在】' + String.fromCharCode(10) + renderBehavior(st) + String.fromCharCode(10, 10);
        } catch {
          behaviorText = '';
        }
        block = [
          behaviorText + '【你的记忆】',
          '长期记忆 ' + entries.length + ' 条，最近 24 小时新增 ' + fresh + ' 条。',
          '这些记忆不会自动摆在这里——想回忆就调 fish_memory(query=…) 查，它只返回当前会话的内容；'
            + '同时有好几个会话在说话时，必须带 to=… 指定是查哪一边的。',
          '铁律：不同会话的内容不许搬原句，只许转述大意。',
        ].join(String.fromCharCode(10));
      }
    } catch {
      block = '';
    }
    this.memoryBlockCache = { at: Date.now(), block, stamp };
    return block;
  }

  /** 规矩文件路径（相对 memory.dir，也接受绝对路径）。 */
  private rulesFile(): string {
    const f = String(this.opts.cfg.memory?.rules?.file ?? 'rules.md').trim() || 'rules.md';
    if (/^[A-Za-z]:[\/]/.test(f) || f.startsWith('/')) return f;
    return join(String(this.opts.cfg.memory?.dir ?? ''), f);
  }

  /** 规矩候选文件（相对 memory.dir，也接受绝对路径）。 */
  private pendingFile(): string {
    const f = String(this.opts.cfg.memory?.rules?.pendingFile ?? 'rules.pending.jsonl').trim() || 'rules.pending.jsonl';
    if (/^[A-Za-z]:[\\/]/.test(f) || f.startsWith('/')) return f;
    return join(String(this.opts.cfg.memory?.dir ?? ''), f);
  }

  /** 当前生效的铁律列表（按 mtime 缓存，改文件即刻生效）。 */
  private ruleList(): Rule[] {
    const cfg = this.opts.cfg;
    if (cfg.enabled === false || cfg.memory?.rules?.enabled === false) return [];
    try {
      return loadRules(this.rulesFile()).rules;
    } catch {
      return [];
    }
  }

  /**
   * 常驻铁律块：拼进世界环境提示词。
   * 为什么放这里：检索会漏（规矩通常很短、跟当前话题无关），必须有一条「不检索就一直在」的通道；
   * 内容是文件原文的确定性输出 → 前缀缓存不会因为它抖动。
   */
  private rulesBlock(): string {
    const rules = this.ruleList();
    if (!rules.length) return '';
    const maxChars = Math.max(200, Math.min(4000, Number(this.opts.cfg.memory?.rules?.maxChars) || 1200));
    const block = formatRulesDigest(rules, maxChars);
    /**
     * 2026-10-30 修复（P0-#5）：常驻块是铁律的「正式通道」—— 全文每轮都在这里。
     * 所以把铺进去的规矩记进 pushedIds（`rule:<id>`）：命中时那条通道就只报一行索引、不再重复灌正文；
     * 反过来，被 maxChars 截掉没铺进来的规矩不会被记，提醒里仍然给全文。
     * 只写内存态，不碰 rules.md、不落盘。
     */
    try {
      this.markPushed(rules.filter((r) => block.includes(`${r.id} ${r.text}`)).map((r) => `rule:${r.id}`));
    } catch {
      /* 标记失败不影响提示词内容 */
    }
    return block;
  }

  /** 读 ENV_PROMPT.md 里真实存在的 `{{占位符}}`（60 秒缓存；读不到返回 null）。 */
  private envPromptRefs(): Set<string> | null {
    const now = Date.now();
    if (this.envPromptRefsCache && now - this.envPromptRefsCache.at < 60_000) return this.envPromptRefsCache.refs;
    try {
      const env = readFileSync(ENV_PROMPT_FILE, 'utf8');
      const refs = new Set<string>();
      for (const m of env.matchAll(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g)) refs.add(m[1]);
      this.envPromptRefsCache = { at: now, refs };
      return refs;
    } catch {
      return null;
    }
  }

  /**
   * 所有前缀块的构造器（**惰性**，2026-11-06 P0）。
   *
   * 以前 `envPromptVars()` 是个大对象字面量：不管模板引不引用，每个块都会被求值。
   * 其中 `lifeBlock()` 每轮都调 `loadPoints()` —— 识海 journal 一有写入就重放 510KB
   * （859 行 / 522,612 B），还顺手 `lifeTick()` + `saveLife()` 写盘。这些副作用对前缀零贡献。
   * 现在只执行 ENV_PROMPT.md 真引用到的块；没引用的一律不算（副作用一并消失）。
   */
  private envVarBuilders(): Array<[string, () => string]> {
    const cfg = this.opts.cfg;
    return [
      ['fishtools.sticker', () => (cfg.enabled !== false && cfg.sticker?.enabled !== false
        ? `表情包：由你自己判断是否适合配图，不设固定频率，也不要求每次都发。需要时先 fish_sticker(action="candidates", mood=...) 查看真实可用图片作为参考；你再结合语境决定是否配图，并用 fish_sticker(action="select", file=...) 明确选择当前表情索引中存在的精确文件名。候选工具不会替你选图；选择只校验文件和冷却。选择成功会返回 [表情包:文件名]，再把它放进 qq_send 正文。同一会话隔 ${Number(cfg.sticker.cooldownSec) || 0} 秒。`
        : '表情包挑选现在是关的。')],
      ['fishtools.rules', () => this.rulesBlock()],
      ['fishtools.cards', () => this.cardsBlock()],
      ['fishtools.stateCard', () => this.stateCardBlock()],
      ['fishtools.resumeLine', () => this.resumeLineBlock()],
      ['fishtools.identity', () => this.identityBlock()],
      ['fishtools.memory', () => this.memoryEnvBlock()],
      /**
       * 2026-10-31（Phase 3）**心情从记忆里长出来**：
       * 桌宠原话「不许替我算我说出口的感受；算不出来就写不知道；宁可短，不许编」。
       * 输入只用她身上真有的（识海 mood/feeling 权重高、鱼脑 valence 流水权重低），
       * 零模型调用。**没数据就明说「现在没有情绪记录」**，不给默认"平静"。
       * 主人红线：不许静默降级 → 那句"没有情绪记录"必须出现在前缀的心情位置本身。
       */
      ['fishtools.mood', () => this.derivedMoodBlock()],
      ['fishtools.stickerToday', () => this.stickerSenseBlock()],
      ['fishtools.speech', () => (cfg.enabled === false
        ? '说话味道体检不可用。'
        : '公开场合开口前先调 fish_check 过一遍（鱼八股/客服腔/演鱼）；✅ 才发，❌ 改完再查，两次不过就别发。手册在 workspace/说话味道-鱼八股.md。')],
      /** 人味嗓子（2026-10-31 从 humanlike ENV_PROMPT.md 搬来）：只留「怎么说话」，砍工具教程/实现说明。 */
      ['fishtools.voice', () => this.voiceBlock()],
      /** humanlike 三块替身（2026-10-31）动态状态注入：交情 / 作息 / 一起过的时间 */
      ['fishtools.affinity', () => this.affinityBlock()],
      ['fishtools.life', () => this.lifeBlock()],
      ['fishtools.together', () => this.togetherBlock()],
      /** ③④入口（2026-10-31 方案第三件）：惦记/目标账本自己冒头，不等她主动想起来查。 */
      ['fishtools.intents', () => this.intentsBlock()],
    ];
  }

  envPromptVars(): Record<string, string> {
    const refs = this.envPromptRefs();
    const mods = resolveEnabledModules(this.opts.cfg);
    const out: Record<string, string> = {};
    for (const [name, build] of this.envVarBuilders()) {
      // 模板没引用 → 连算都不算（这是 2026-11-06 P0：剥离未被引用前缀块的副作用）
      if (!refs || !refs.has(name)) continue;
      if (this.isModuleVarDisabled(name, mods)) {
        out[name] = '';
        continue;
      }
      if (this.integratedMemory() && this.integratedDynamicPrefix(name)) {
        out[name] = '';
        continue;
      }
      try {
        out[name] = build();
      } catch {
        out[name] = '';
      }
    }
    return out;
  }

  private isModuleVarDisabled(name: string, mods: ReturnType<typeof resolveEnabledModules>): boolean {
    if (!mods.sticker && (name === 'fishtools.sticker' || name === 'fishtools.stickerToday')) return true;
    if (!mods.want && name === 'fishtools.intents') return true;
    if (!mods.life && (name === 'fishtools.life' || name === 'fishtools.together' || name === 'fishtools.mood')) return true;
    if (!mods.shihai && name === 'fishtools.affinity') return true;
    return false;
  }

  /** 诊断用：把所有块都算出来（面板「摊开前缀」要能看见休眠块的真实内容）。 */
  envPromptVarsAll(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, build] of this.envVarBuilders()) {
      if (this.integratedMemory() && this.integratedDynamicPrefix(name)) {
        out[name] = '';
        continue;
      }
      try {
        out[name] = build();
      } catch {
        out[name] = '';
      }
    }
    return out;
  }

  /** These fields are supplied only at current-batch request acceptance in
   * integrated mode. A global last-active chat is never a safe substitute. */
  private integratedDynamicPrefix(name: string): boolean {
    return new Set(['fishtools.rules', 'fishtools.cards', 'fishtools.stateCard',
      'fishtools.resumeLine', 'fishtools.identity', 'fishtools.memory', 'fishtools.mood',
      'fishtools.affinity', 'fishtools.life', 'fishtools.together', 'fishtools.intents',
      'fishtools.stickerToday']).has(name);
  }

  /**
   * 人味嗓子（2026-10-31 从 humanlike 的 ENV_PROMPT.md 搬来，砍掉工具教程/实现说明，只留「怎么说话」）。
   * 动态语气状态（交情档位 / 当前作息 / 话头）由 affinity.ts / life.ts / together.ts 各自的 render 注入，
   * 这里只放「说话的语气规矩」这一段固定的。
   */
  private voiceBlock(): string {
    return `**你的语气是活的，别每条一个调子。** 心情好话多点、愿意接、带点兴致；烦就短、直、冲一点，别装没事；累更短，懒得解释，可以直接说想睡。一小时后的你心情可能又变了——这是活人和程序最大的区别。

**情绪落在字面上，别写工作日志。** 开口第一句就得有温度：语气词（唔／嘛／唉／诶／哼）、短叹、省略号，挑一个，别用「好的」「收到」开头。一句话里至少一处起伏（反问、抱怨、得意、撒娇、吐槽）；有动作就写一个真会动的地方（眼睛／尾巴／耳朵／手）。高兴→话多、叠词、尾巴摇；生气→短句、反问、不主动接话；委屈→拖长音、嘴硬；害羞→卡一下；困→更短更懒。对那个人不用收着，但不是每句都黏。**平淡不是安全牌**：听不出心情就重说。

**时间感**：深夜该睡｜凌晨最静、人通常已睡｜清晨人还睡｜上午下午是正事｜中午饭点｜傍晚收工｜晚上一天最闲（只是钟点说法，不替你决定做什么）。

**搭话不汇报。** 小事聊到相干处顺口带一句，别把今天的事列一遍。做完什么用 fish_life(action="life_set") 记，真遇到的小事用 fish_life(action="life_event") 记一笔；「一起过的时间」是搭话钩子，悬着的话头该你去问，问一句就够。`;
  }

  /** humanlike 交情替身（2026-10-31）：渲染关系档位 + 对主人的态度，进前缀。数据 data/humanlike/affinity.json（沿用旧账本）。 */
  private affinityBlock(): string {
    try {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (!dir) return '';
      const file = join(dir, '..', '..', 'data', 'humanlike', 'affinity.json');
      const state = loadAffinity(file);
      const acfg = { ...DEFAULT_AFFINITY_CONFIG, ...(this.opts.cfg.affinity ?? {}) };
      return renderAffinityPrompt(state, acfg);
    } catch {
      return '';
    }
  }

  /** Read-only rendering. Lifecycle/tools own state advancement and writes. */
  private lifeBlock(): string {
    try {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (!dir) return '';
      const file = join(dir, '..', '..', 'data', 'humanlike', 'life.json');
      const state = loadLife(file);
      const base = renderLifePrompt(state);
      // 仅渲染已有识海点和上一段 trace；读取前缀不推进或持久化状态。
      const pts = loadPoints(dir, { shihaiDir: String(this.opts.cfg.memory?.recall?.unified?.shihaiDir ?? '') }).points;
      const res = deriveMoodFromShihai(pts, undefined, state.moodTrace);
      if (res) {
        // 2026-11-02 前缀瘦身第 1 刀：原文不再常驻，只留一句碎片 + 指针 + 行为指令
        const frags = res.text.match(/「[^」]{1,30}」/g) || [];
        const frag = frags.length ? frags[frags.length - 1] : '';
        const short = frag
          ? `最近心境：${frag}——这是从你最近经历里来的、不是模板，说话时照着它。要原话就用 fish_life(action="life_now") detail=true。`
          : '最近心境：要用就说 fish_life(action="life_now") detail=true（前缀里不再常驻原文）。';
        return `${base}\n- ${short}`;
      }
      return base;
    } catch {
      return '';
    }
  }

  /** humanlike 一起过的时间替身（2026-10-31）：渲染共同经历 + 悬着的话头。数据 data/humanlike/together.json。 */
  private togetherBlock(): string {
    try {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (!dir) return '';
      const file = join(dir, '..', '..', 'data', 'humanlike', 'together.json');
      const state = loadTogether(file);
      const tcfg = { ...TOGETHER_DEFAULTS, ...(this.opts.cfg.together ?? {}) };
      return renderTogetherPrompt(state, tcfg);
    } catch {
      return '';
    }
  }

  /** ③④入口（2026-10-31 方案第三件）：惦记/目标账本自己冒头，不等她主动想起来查。 */
  private intentsBlock(): string {
    try {
      const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
      if (!dir) return '';
      const dataDir = join(dir, '..', '..', 'data', 'fishtools');
      // 2026-11-11 改（清单 §8 近因效应 + §4「删掉这句行为还成立吗」）：
      // 目标账本不再每轮铺——它是任务清单，放在前缀里会把她推向"交代进度/追问"（实测追问收尾 4.7%）；
      // 惦记只在"两小时内到点或已过期"时才进前缀，最多 1 条；其余靠她自己的 fish_want 查。
      const now = Date.now();
      const due = loadMind(join(dataDir, 'mind.json'))
        .filter((m) => !m.doneAt && !m.droppedAt)
        .filter((m) => {
          if (!m.dueAt) return false;
          const t = Date.parse(String(m.dueAt));
          if (Number.isNaN(t)) return true; // 时间写得不像日期也照样提醒，别把惦记吞掉
          return t <= now + 2 * 3600_000;
        })
        .slice(0, 1);
      if (!due.length) return '';
      const w = due[0];
      return `惦记：${w.text}${w.dueAt ? `（${w.dueAt}）` : ''}`;
    } catch {
      return '';
    }
  }

  /**
   * 2026-10-31（Phase 3）：从记忆推「现在的心情」，10 分钟缓存。
   * 只用她身上真有的数据（识海 mood/feeling + 鱼脑 valence），零模型调用。
   * **没数据 → 明说「现在没有情绪记录」**，不给默认"平静"（EMPTY_MOOD 已删）。
   */
  /**
   * 表情包使用感知（2026-10-31 主人「那怎样让你想起来」+「放鱼脑」）：
   * 前缀里给一行「今天几张 / 上一张多久前 / 各场景各几张」，让她对"发没发图"有感知。
   * 数据读 sticker-counts.json（fishtools 自己的文件，humanlike 卸掉后还在）。
   * 只报数、不评价；「今天 0 张」才轻推一句，发多了不批评（别做成 KPI）。
   */
  private stickerSenseBlock(): string {
    try {
      const cf = stickerCountsFile(dirname(String(this.opts.cfg.sticker?.indexFile ?? '')));
      return stickerSenseLine(loadStickerCounts(cf));
    } catch {
      return '';
    }
  }

  private derivedMoodBlock(): string {
    // 2026-10-31 修：这里原来漏了 `const dir`（直接 `if (!dir)`），一进方法就 ReferenceError，
    // 永远走 catch 返回那句含糊的「读取记忆时出了错」。补上 dir + 分步兜底，报错说清哪一步读不到。
    const dir = String(this.opts.cfg.memory?.dir ?? '').trim();
    if (!dir) return '';
    // 10 分钟缓存：前缀要稳定（护缓存），心情不该每轮都重算
    const now = Date.now();
    if (this.moodCache && now - this.moodCache.at < 10 * 60 * 1000) {
      return this.moodCache.text;
    }
    const fail = (where: string): string => `这会儿说不准（读不到 ${where}，这一格不编。）`;

    let pts: ReturnType<typeof loadPoints>['points'];
    try {
      pts = loadPoints(dir, { shihaiDir: String(this.opts.cfg.memory?.recall?.unified?.shihaiDir ?? '') }).points;
    } catch {
      return fail('识海读不到（loadPoints 抛错）');
    }
    let entries: Entry[];
    try {
      entries = this.memoryEntries();
    } catch {
      return fail('鱼脑热库读不到（memoryEntries 抛错）');
    }
    const emotions = new Map<string, { valence: number; arousal: number }>();
    try {
      const emoRaw = sidecarById(join(dir, 'emotions.jsonl'));
      for (const [id, r] of emoRaw) {
        emotions.set(id, { valence: Number(r.valence ?? 0), arousal: Number(r.arousal ?? 0) });
      }
    } catch {
      /* 情绪 sidecar 读不到不致命，用空表继续推导 */
    }
    try {
      const d = deriveMood(entries, pts, { emotions });
      const text = renderMoodLine(d);
      if (!text || !String(text).trim()) return fallbackMood();
      this.moodCache = { at: now, text };
      return text;
    } catch {
      // 推导抛错 → 用兜底心情，别整格空着（fallbackMood 永远返回非空）
      return fallbackMood();
    }
  }

  /** Public diagnostic projection only; never read memories, history, paths or errors here. */
  statusPayload() {
    const owners = {
      session: 'native', handoff: 'native', heartbeat: 'native', workspace: 'native',
      archive: 'fishbrain', autoRecall: 'fishbrain', continuity: 'fishbrain', maintenance: 'fishbrain', effects: 'channel-tools',
    } as const;
    const unknown = {
      mode: 'unknown' as 'unknown' | 'integrated', phase: null as string | null,
      generation: null as number | null, activation: null as number | null, pending: null as number | null,
      inventory: Object.fromEntries(Object.keys(owners).map(key => [key, null])) as Record<string, string | null>,
    };
    let runtime = unknown;
    try {
      const port = (this.host as (WorldHost & { memoryRuntimePort?: { mode?: string; status?: () => unknown } }) | null)?.memoryRuntimePort;
      if (port?.mode === 'integrated' && typeof port.status === 'function') {
        const raw = port.status() as Record<string, unknown> | null;
        if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.mode === 'integrated') {
          const count = (value: unknown): number | null => Number.isSafeInteger(value) && Number(value) >= 0 ? value as number : null;
          const inventory = raw.inventory && typeof raw.inventory === 'object' && !Array.isArray(raw.inventory)
            ? raw.inventory as Record<string, unknown> : {};
          runtime = {
            mode: 'integrated',
            phase: typeof raw.phase === 'string' && ['active', 'handoff', 'draining', 'inactive'].includes(raw.phase) ? raw.phase : null,
            generation: count(raw.generation), activation: count(raw.activation), pending: count(raw.pending),
            inventory: Object.fromEntries(Object.entries(owners).map(([key, owner]) => [key, inventory[key] === owner ? owner : null])),
          };
        }
      }
    } catch {
      // Even a host diagnostic failure must not expose raw exception text or a partial green state.
      runtime = unknown;
    }
    return { at: new Date().toISOString(), candidate: FISHBRAIN_CANDIDATE, configured: this.opts.cfg.enabled !== false, runtime };
  }

  async statusPage() {
    const payload = this.statusPayload();
    const { candidate, runtime } = payload;
    const phase = ({ active: '运行中', handoff: '交接中', draining: '停止收尾中', inactive: '未运行' } as Record<string, string>)[runtime.phase ?? ''] ?? '未知';
    const known = (value: number | null): string => value === null ? '未知' : String(value);
    const allOwned = (keys: string[], owner: string): boolean => keys.every(key => runtime.inventory[key] === owner);
    const capabilities = [
      { name: '集成记忆运行', state: phase, tone: runtime.phase === 'active' ? 'ok' : runtime.phase === 'handoff' ? 'warn' : 'dim',
        evidence: runtime.mode === 'integrated' ? '宿主能力端口' : '宿主状态未接入' },
      { name: '会话 / 交接 / 心跳', state: allOwned(['session', 'handoff', 'heartbeat'], 'native') ? '宿主负责' : '未知', tone: 'dim',
        evidence: '宿主负责会话、交接和心跳。' },
      { name: '归档 / 自动回想 / 接续 / 整理', state: allOwned(['archive', 'autoRecall', 'continuity', 'maintenance'], 'fishbrain') ? '鱼脑负责' : '未知', tone: 'dim',
        evidence: '鱼脑负责归档、回想、接续和整理。' },
      { name: '消息发送', state: runtime.inventory.effects === 'channel-tools' ? '渠道工具负责' : '未知', tone: 'dim',
        evidence: '消息发送由渠道工具负责。' },
    ];
    const overview = [
      { k: '工具设置', v: payload.configured ? '开启' : '关闭', source: '当前 World 配置' },
      { k: '运行模式 / 阶段', v: runtime.mode + ' / ' + phase, source: '宿主 memoryRuntimePort' },
      { k: '运行代数', v: known(runtime.generation), source: '宿主 memoryRuntimePort' },
      { k: '激活次数', v: known(runtime.activation), source: '宿主 memoryRuntimePort' },
      { k: '待完成工作', v: known(runtime.pending), source: '宿主 memoryRuntimePort' },
    ];
    return { ...payload, capabilities, overview, events: [] as Array<{ at: string; kind: string; text: string; source: string }> };
  }

  /**
   * 「鱼脑 · 现状」网页版（2026-11-04）：Core 的面板页签不认自定义前端，
   * 所以这页由本地 HTTP 服务（server.ts 的 `/panel`）服务端渲染直接吐 HTML。
   * 数据全部来自 statusPage()/statusPayload()，一个数字一个来源，不做假动画。
   */
  async renderStatusHtml(): Promise<string | null> {
    const esc = (v: unknown): string =>
      String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
    let page: Awaited<ReturnType<FishToolsWorld['statusPage']>>;
    let runtime: Record<string, unknown> = {};
    try {
      page = await this.statusPage();
    } catch (err) {
      return null;
    }
    try {
      runtime = {
        已运行: new Date(this.startedAt ?? Date.now()).toLocaleString('zh-CN'),
        星图端口: this.starServingPort || this.starPort || 0,
        节拍器上次: this.lastCycleEntryAt ?? null,
        复盘上次: this.lastReviewAt ?? null,
      };
    } catch {
      runtime = {};
    }
    const toneColor = (tone: string): string =>
      tone === 'ok' ? '#4ade80' : tone === 'warn' ? '#fbbf24' : tone === 'bad' ? '#f87171' : '#9aa3ad';
    const caps = page.capabilities
      .map(
        (c) => `<tr><td>${esc(c.name)}</td><td style="color:${toneColor(c.tone)}">${esc(c.state)}</td><td>${esc(c.evidence)}</td></tr>`,
      )
      .join('');
    const rows = page.overview
      .map((r) => `<tr><td>${esc(r.k)}</td><td>${esc(r.v)}</td><td style="color:#6f8aa8">${esc(r.source)}</td></tr>`)
      .join('');
    const events = page.events
      .slice(-20)
      .map(
        (e) =>
          `<div style="padding:3px 0;border-bottom:1px solid #1a1e25"><span style="color:#6f8aa8">${esc(e.at)}</span> <b style="color:#c9ced6">${esc(e.kind)}</b> ${esc(e.text)} <span style="color:#4a5a6a">· ${esc(e.source)}</span></div>`,
      )
      .join('');
    const rt = Object.entries(runtime)
      .slice(0, 12)
      .map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</td></tr>`)
      .join('');
    const T = (h: string) => `<h2 style="font-size:15px;margin:22px 0 8px;color:#c9ced6">${h}</h2>`;
    const TB = 'style="width:100%;border-collapse:collapse;font-size:13px"';
    const TD = 'style="padding:5px 8px;border-bottom:1px solid #1a1e25;vertical-align:top"';
    return `<!doctype html><meta charset="utf-8"><title>鱼脑 · 现状</title>
<body style="margin:0;padding:20px 24px;background:#0b0d10;color:#e6e8eb;font:14px/1.65 -apple-system,'Segoe UI',sans-serif">
<div style="font-size:18px;font-weight:600">鱼脑 · 现状</div>
<div style="color:#6f8aa8;font-size:12px;margin-top:4px">快照 ${esc(page.at)} · 数据全部来自本机文件与内存，不估算</div>
${T('功能进度')}<table ${TB}><tbody>${caps}</tbody></table>
${T('数据总览')}<table ${TB}><tbody>${rows}</tbody></table>
${rt ? `${T('运行态')}<table ${TB}><tbody>${rt}</tbody></table>` : ''}
${T('最后 20 条真实事件')}<div style="font-size:12.5px">${events || '<span style="color:#9aa3ad">没有事件</span>'}</div>
<div style="margin-top:22px;font-size:12px;color:#6f8aa8">3D 星图：<a href="/" style="color:#7dd3fc">打开</a></div>
</body>`;
  }

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    const cfg = this.opts.cfg;
    return {
      label: '鱼脑',
      lamps: [
        {
          label: '表情包',
          state: cfg.enabled === false || cfg.sticker?.enabled === false ? 'offline' : 'online',
          hint: `模型自主选图 · 冷却 ${Number(cfg.sticker?.cooldownSec) || 0}s`,
        },
        // 2026-10-29：主人看着面板说「鱼脑十个模块只有 2 盏灯」——
        // 下面这 8 盏是十模块的真实健康度。缺数据一律 offline/warn 写清原因，**绝不假装在线**。
        ...(this.integratedMemory() ? [] : this.brainLamps()),
      ],
      config: this.integratedMemory() ? nativeFishtoolsConfigGroups() : fishtoolsConfigGroups(),
      promptDocs: [
        {
          key: `worlds.${FISHTOOLS_ID}.envPrompt`,
          title: '鱼脑 · 环境提示词',
          description: '表情包当前是否可用、以及怎么发。',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'fishtools.cards', description: '常驻人物卡：当前场子最近在场的 2-3 人 + 各自最近一句原话（≤300 字，可关）。' },
            { name: 'fishtools.identity', description: '我认识的人（主人/同类/熟人，只给昵称不给号）。' },
            { name: 'fishtools.sticker', description: '表情包由模型按语境自主判断；候选查询、明确选图与冷却。' },
            { name: 'fishtools.memory', description: '近期记得的事（自动召回 3 条，带出处）。' },
            { name: 'fishtools.speech', description: '说话味道体检：什么时候该调 fish_check、手册在哪。' },
          ],
        },
      ],
      panels: this.integratedMemory() ? [] : [
        /**
         * 2026-10-30（主人改方向）：**面板只留这一页**「鱼脑 · 现状」。
         * 表情库墙 / 记忆大脑 / 在场 / 自检 / 待确认 / 整体框架 全部移出声明（界面上不再出现），
         * 它们的实现仍留在 world.invoke 与 dist/webui.legacy.js.bak-20261030 里备查。
         */
        {
          id: 'status',
          title: '鱼脑 · 现状',
          description: '一页看完：功能进度（能力/状态/真实证据）+ 数据总览（项目/值/来源）+ 最后 20 条真实事件。'
            + '纯文本与表格，无图表无动画；每个数字都能追到源文件。',
          getMethods: ['page', 'star'],
        },
      ],
      /**
       * 2026-11-04（主人）：面板页签里看不到东西、星图也没入口。
       * Core 的 panel 只给「名字 + 描述」，不认自定义前端，所以两个入口都用官方 `links`
       * 指到本机 HTTP 页面（同一个服务，端口被占会自动顺延）。
       */
      links: (this.starServingPort || this.starPort)
        ? [
            {
              label: this.integratedMemory() ? '鱼脑星图' : '鱼脑 · 现状（网页版）',
              href: 'http://127.0.0.1:' + (this.starServingPort || this.starPort) + (this.integratedMemory() ? '/' : '/panel'),
              inheritTheme: false,
            },
            {
              label: this.integratedMemory() ? '鱼脑设置' : '鱼脑 · 3D 星图',
              href: 'http://127.0.0.1:' + (this.starServingPort || this.starPort) + (this.integratedMemory() ? '/fishbrain/settings' : '/'),
              inheritTheme: false,
            },
          ]
        : [],
      invoke: (panel: string, method: string, args: unknown[]) => this.invoke(panel, method, args),
    };
  }

  /**
   * 面板数据面：把「看」和「标」都放在浏览器里做。
   * 返回 `{ $binary: { mime, base64 } }` 时框架会把它当二进制响应（图片用它）。
   */
  async invoke(panel: string, method: string, args: unknown[]): Promise<unknown> {
    const cfg = this.opts.cfg;

    if (this.integratedMemory()) {
      if ((panel === 'settings' || panel === 'star') && this.opts.nativeUiAllowed?.() !== true) {
        throw new Error('FISHBRAIN_OWNER_UI_REQUIRES_LOCAL_OR_AUTHENTICATED_HOST');
      }
      if (panel === 'settings' && method === 'state') return {config: readNativeFishtoolsSettings(cfg)};
      if (panel === 'star' && method === 'graph' && this.opts.readNativeStar) {
        const filters = args[0];
        if (args.length > 1 || filters !== undefined && (!filters || typeof filters !== 'object' || Array.isArray(filters))) {
          throw new Error('STAR_FILTER_INVALID');
        }
        return this.opts.readNativeStar(filters);
      }
      if (panel === 'status' && method === 'star') return this.opts.readNativeStar ? '#provider/world%3Afishtools/star' : '';
      if ((panel === 'frame' || panel === 'sea' || panel === 'console') && method === 'stats') return this.statusPayload();
      if (!(panel === 'status' && method === 'page')) throw new Error('FISHTOOLS_PANEL_UNAVAILABLE');
      return this.statusPage();
    }

    /**
     * 2026-10-30（面板）② 整体框架 / ③ 待确认 —— 数据面。
     * 规矩：**只报真数据**；拿不到的字段是 `null`，前端显示「未启用」而不是 0。
     * 待确认的"执行"按钮：三件都会改系统的真实状态（改共享文件/搬数据/删条目），
     * 所以这里**只回执需要主人拍板**，绝不代替他点（按钮点了就有真实反馈，但不是假动画）。
     */
    if ((panel === 'frame' || panel === 'sea' || panel === 'console') && method === 'stats') {
      return this.statusPayload();
    }
    // 控制台（panel='console'）与独立面板都走同两个数据面
    if (panel === 'status' && method === 'page') return this.statusPage();
    // 3D 星图入口（2026-10-31）：返回独立网页地址；服务没起来就返回空串，面板据此灰掉按钮。
    if (panel === 'status' && method === 'star') {
      return this.starPort ? `http://127.0.0.1:${this.starPort}/` : '';
    }
    // 2026-10-30（识海指针）映射表读数：条数 + 最近几条（面板/外部都用这一份）
    if (method === 'shihaiLink' || (panel === 'shihai' && method === 'map')) {
      const file = this.shihaiMapFile();
      let last: Array<{ fishEntryId: string; shihaiText: string; at: string }> = [];
      try {
        if (existsSync(file)) {
          last = readFileSync(file, 'utf8')
            .split(/\r?\n/)
            .filter((l) => l.trim())
            .slice(-5)
            .map((l) => {
              try {
                return JSON.parse(l) as { fishEntryId: string; shihaiText: string; at: string };
              } catch {
                return null;
              }
            })
            .filter(Boolean) as Array<{ fishEntryId: string; shihaiText: string; at: string }>;
        }
      } catch {
        last = [];
      }
      return { count: this.shihaiMapCount(), last, file: 'memory/shihai-map.jsonl' };
    }
    if ((panel === 'console' || panel === 'presence') && method === 'blocks') return { blocks: this.presenceBlocks() };
    if ((panel === 'console' || panel === 'events') && method === 'tail') {
      return { events: this.eventTail(Number((args?.[0] as number) ?? 24)) };
    }
    /**
     * 2026-10-30（面板 ④）**能力自检**：`invoke('selftest', [kind])` → `{ ok, ms, detail }`。
     * 每条都是**真跑一次**（真检索/真嵌入/真读冷库/真去重），失败把原因原样带回来（不美化）。
     */
    if (panel === 'selftest' || method === 'selftest') {
      // 面板声明 getMethods 里的就是 kind，框架会把它作为 method 传进来；也兼容 args[0] 的写法
      const kind = panel === 'selftest' && method !== 'selftest' ? method : String((args?.[0] as string) ?? '');
      return this.selfTest(kind);
    }
    if (panel === 'pending') {
      if (method === 'list') return { items: this.pendingItems() };
      if (method === 'run') {
        const id = String((args?.[0] as string) ?? '');
        if (id === 'env') {
          return { ok: false, need: 'owner', text: '要改 ENV_PROMPT.md 必须主人本人同意（他明确说过未经同意不许动）。' };
        }
        if (id === 'evict') {
          return { ok: false, need: 'owner', text: 'evict 会真实搬走/淘汰老条目，先把名单给主人看过再点。' };
        }
        if (id === 'splitdb') {
          return { ok: false, need: 'owner', text: '分库会搬数据，建议等这轮重启后观察 1 天（热库不再涨）再迁。' };
        }
        return { ok: false, text: `未知待办：${id}` };
      }
    }

    /**
     * 星图：人 + 群/私聊 + 表情 合成一张。
     *   · 数据源一：Coo 的只读事件库（人说了多少话、哪个群活跃）
     *   · 数据源二：表情索引（每张表情的来源会话 + 情绪 + 被用次数）
     * 两者用「会话地址」对齐，所以表情会挂到它被收到的那个群上。
     */
    if (panel === 'universe' && method === 'universe') {
      const host = this.host;
      const want = Math.max(200, Math.min(5000, Number(args[0]) || 2500));
      const maxStickers = Math.max(20, Math.min(400, Number(args[1]) || 140));

      const events = host ? (host.store.range({ fromCursor: Math.max(0, host.store.latestCursor() - want), limit: want }) ?? []) : [];
      const people = new Map<string, { id: string; name: string; count: number; chats: Set<string> }>();
      const chats = new Map<string, { id: string; name: string; count: number; people: Set<string> }>();

      for (const e of events) {
        if (!String(e.type ?? '').startsWith('qq.')) continue;
        const parsed = parseQqLine(String(e.text ?? ''));
        if (!parsed) continue;
        const pk = `p:${parsed.personId}`;
        const ck = `c:${parsed.chatAddr}`;
        const person = people.get(pk) ?? { id: pk, name: parsed.personName, count: 0, chats: new Set<string>() };
        person.count += 1;
        person.chats.add(ck);
        if (parsed.personName) person.name = parsed.personName;
        people.set(pk, person);
        const chat = chats.get(ck) ?? { id: ck, name: parsed.chatName, count: 0, people: new Set<string>() };
        chat.count += 1;
        chat.people.add(pk);
        if (parsed.chatName) chat.name = parsed.chatName;
        chats.set(ck, chat);
      }

      const entries = await loadIndex(cfg.sticker.indexFile).catch(() => []);
      const stickers = entries
        .filter((e) => (e.sources ?? []).length > 0 || Number(e.count ?? 0) > 0)
        .sort((a, b) => Number(b.count ?? 0) - Number(a.count ?? 0))
        .slice(0, maxStickers);

      const nodes: Array<Record<string, unknown>> = [];
      for (const p of people.values()) {
        nodes.push({ id: p.id, kind: 'person', name: p.name, count: p.count, weight: Math.min(6, 2 + Math.log2(1 + p.count)) });
      }
      for (const c of chats.values()) {
        nodes.push({ id: c.id, kind: 'chat', name: c.name, count: c.count, weight: Math.min(11, 4 + Math.log2(1 + c.count) * 1.6) });
      }
      const stickerChatOf = new Map<string, string>();
      for (const s of stickers) {
        const id = `s:${s.file}`;
        nodes.push({
          id, kind: 'sticker', name: s.file, count: Number(s.count ?? 0),
          emotion: s.emotion && s.emotion !== '未知' ? s.emotion : '',
          unlabeled: s.emotion === '未知' || (s.label ?? '').includes('待标注'),
          weight: Math.min(5, 2.5 + Math.log2(1 + Number(s.count ?? 0))),
          file: s.file,
        });
        const chatAddr = (s.sources ?? [])[0];
        if (chatAddr) stickerChatOf.set(id, `c:${chatAddr}`);
      }

      const edges: Array<Record<string, unknown>> = [];
      for (const p of people.values()) {
        for (const ck of p.chats) edges.push({ source: p.id, target: ck, kind: 'member' });
      }
      for (const [sid, cid] of stickerChatOf) edges.push({ source: sid, target: cid, kind: 'origin' });
      const pairs = new Set<string>();
      for (const chat of chats.values()) {
        const top = [...chat.people].map((id) => people.get(id)!).sort((a, b) => b.count - a.count).slice(0, 2);
        for (let i = 0; i < top.length; i += 1) {
          for (let j = i + 1; j < top.length; j += 1) {
            const key = [top[i].id, top[j].id].sort().join('|');
            if (pairs.has(key)) continue;
            pairs.add(key);
            edges.push({ source: top[i].id, target: top[j].id, kind: 'together' });
          }
        }
      }

      return {
        nodes,
        edges,
        summary: {
          events: events.length,
          people: people.size,
          chats: chats.size,
          stickers: stickers.length,
          stickersTotal: entries.length,
          window: want,
        },
      };
    }

    // 星图数据：节点=表情，边=同群来源；情绪做聚类色，count 做节点大小。
    if (panel === 'starmap' && method === 'graphdata') {
      const entries = await loadIndex(cfg.sticker.indexFile).catch(() => []);
      const nodes = entries.map((e) => ({
        id: e.file,
        file: e.file,
        emotion: e.emotion && e.emotion !== '未知' ? e.emotion : '',
        label: e.label && e.label !== '[待标注]' ? e.label : '',
        count: Number(e.count ?? 0),
        groups: (e.sources ?? []).map((s) => String(s)),
        unlabeled: e.emotion === '未知' || (e.label ?? '').includes('待标注'),
      }));
      // 边：同一来源（群/私聊）的两张图相连；每个来源最多连 40 条，避免变成毛线球。
      const byGroup = new Map<string, string[]>();
      for (const n of nodes) {
        for (const g of n.groups) {
          if (!byGroup.has(g)) byGroup.set(g, []);
          byGroup.get(g)!.push(n.id);
        }
      }
      const edges: Array<{ source: string; target: string; kind: string }> = [];
      for (const [group, ids] of byGroup) {
        const cap = Math.min(ids.length, 40);
        for (let i = 0; i < cap; i += 1) {
          edges.push({ source: ids[i], target: ids[(i + 1) % cap], kind: group });
        }
      }
      return {
        nodes,
        edges,
        groups: [...byGroup.entries()].map(([g, ids]) => ({ group: g, count: ids.length })),
        unlabeled: nodes.filter((n) => n.unlabeled).length,
      };
    }

    // 记忆星图：从事件库算「人 × 群」的关系网。
    // 只读 host.store（框架给的只读全库），不改任何事件；窗口取最近 N 条，避免一次扫全库。
    if (panel === 'memmap' && method === 'memgraph') {
      const host = this.host;
      if (!host) throw new Error('世界还没启动，读不到事件库');
      const want = Math.max(200, Math.min(5000, Number(args[0]) || 2500));
      const latest = host.store.latestCursor();
      const events = host.store.range({ fromCursor: Math.max(0, latest - want), limit: want }) ?? [];

      const people = new Map<string, { id: string; name: string; chats: Set<string>; count: number }>();
      const chats = new Map<string, { id: string; name: string; people: Set<string>; count: number }>();
      // 群聊：`【QQ群 名字[group:123] 12:34】昵称(QQ:456)：…`
      // 私聊：`【QQ私聊 12:34 昵称(QQ:456)】[private:456]`
      const RE_GROUP = /^【QQ群\s+(.+?)\[((?:group|private):\d+)\][^】]*】(.+?)\(QQ:(\d+)\)/;
      const RE_PRIVATE = /^【QQ私聊\s+[^】]*?(\S+?)\(QQ:(\d+)\)】\[((?:group|private):\d+)\]/;

      for (const e of events) {
        if (!String(e.type ?? '').startsWith('qq.')) continue;
        const text = String(e.text ?? '');
        let chatAddr = '';
        let chatName = '';
        let personName = '';
        let personId = '';
        const g = RE_GROUP.exec(text);
        if (g) {
          chatName = g[1];
          chatAddr = g[2];
          personName = g[3];
          personId = g[4];
        } else {
          const p = RE_PRIVATE.exec(text);
          if (!p) continue;
          personName = p[1];
          personId = p[2];
          chatAddr = p[3];
          chatName = '私聊';
        }
        if (!personId) continue;

        const pk = `p:${personId}`;
        const ck = `c:${chatAddr}`;
        const person = people.get(pk) ?? { id: pk, name: personName, chats: new Set<string>(), count: 0 };
        person.name = personName || person.name;
        person.chats.add(ck);
        person.count += 1;
        people.set(pk, person);

        const chat = chats.get(ck) ?? { id: ck, name: chatName, people: new Set<string>(), count: 0 };
        chat.name = chatName || chat.name;
        chat.people.add(pk);
        chat.count += 1;
        chats.set(ck, chat);
      }

      const nodes = [
        ...[...people.values()].map((p) => ({
          id: p.id, kind: 'person', name: p.name, count: p.count,
          weight: Math.min(10, 2 + Math.log2(1 + p.count) * 2),
        })),
        ...[...chats.values()].map((c) => ({
          id: c.id, kind: 'chat', name: c.name, count: c.count,
          weight: Math.min(16, 5 + Math.log2(1 + c.count) * 2.5),
        })),
      ];
      const edges = [...people.values()].flatMap((p) => [...p.chats].map((ck) => ({
        source: p.id, target: ck, kind: 'member',
      })));
      // 人—人：同一个群里一起说过话的，按活跃度取前 3 个挂边，避免毛线球
      const pairs = new Set<string>();
      for (const chat of chats.values()) {
        const top = [...chat.people]
          .map((id) => people.get(id)!)
          .sort((a, b) => b.count - a.count)
          .slice(0, 3);
        for (let i = 0; i < top.length; i += 1) {
          for (let j = i + 1; j < top.length; j += 1) {
            const key = [top[i].id, top[j].id].sort().join('|');
            if (pairs.has(key)) continue;
            pairs.add(key);
            edges.push({ source: top[i].id, target: top[j].id, kind: 'together' });
          }
        }
      }

      return {
        nodes,
        edges,
        summary: {
          events: events.length,
          people: people.size,
          chats: chats.size,
          window: want,
        },
      };
    }

    /**
     * 记忆大脑（数据层 v2 · task-6）。设计依据：`团队产出/03-记忆大脑设计.md`。
     *
     * **只读盘**：不写文件、不删原文、不动 Coo 的任何数据；所有"消失"都只发生在返回结果里。
     *
     * 三环：core 常提且近 · mid 想得起来 · edge 快忘了（淡到只剩一个字）
     * 公式：score = ln(1+mentions) × 2^(-ageDays/halfLifeDays) · fade = clamp(decay, 0, 1)
     *
     * 参数（args[0]，全部可选）：
     *   halfLifeDays 45 · displayDays 200 · dropAfterDays 720
     *   coreCap 24 · midCap 60 · edgeCap 80 · minScore 0（默认关软删线）
     *   asOf 'YYYY-MM-DD'（默认今天）· redact true · maskIds true
     *
     * v2 修的六件事：
     *  ① PIN（永不忘）：`**PIN**：xxx` 或 `## PIN` 段落里的条目 → ring 恒 core、fade 恒 1、
     *     不吃任何淘汰线（displayDays / dropAfterDays / 三环配额都不动它）；
     *     段里点名的人按「QQ → 名字 → 别名」挂上去，谁都没点到的就建一个 `topic:pin:xxxx` 钉子话题。
     *  ② 画布窗口 ≠ 数据消失线：displayDays 只决定"返不返回"，dropAfterDays 才决定"还计不计算"；
     *     两者都只是计算口径，盘上一行字都不抹（默认 200 / 720）。老参数 reawakenDays 保留为
     *     displayDays 的别名（客户端还在传 200，语义变了但不会少页面上的东西）。
     *  ③ 脱敏：命中手机号 / 邮箱 / 密钥 / 5–12 位数字（QQ、群号）→ 保留首尾各 2 位打码，
     *     节点标 `redacted:true`；密钥的 key=value 只留 key。`uid` 默认也打码（`maskIds:false` 关），
     *     `id` 保留原值当结构主键（打码它会让 id 与显示自相矛盾），节点自己的身份号不当泄露内容。
     *  ④ asOf：时间旅行验收"淡忘"，公式不变、数据不动。
     *  ⑤ 配额可配：coreCap / midCap / edgeCap，不再写死 24/60/80。
     *  ⑥ stats 补齐：chats（团数）/ core·mid·edge / people·stickers / knowledge* /
     *     dropped·hidden·truncated / pinned·redacted / displayDays·dropAfterDays / asOf。
     */
    // 2026-10-28：「她在干嘛」——面板每 4 秒轮询一次，只读日志
    if (panel === 'brain' && method === 'activity') {
      // 2026-10-28：顺手把最近 5 条检索带回（面板底部条要"实时且详细"，省一次往返）
      let latest: unknown[] = [];
      try { latest = this.readRetrieveTail(5); } catch { latest = []; }
      return { ok: true, ...this.readActivity(), latest, mem: { total: this.memTotal, today: this.memTodayAdded, lastAdded: this.lastIngestAdded }, now: new Date().toISOString() };
    }

    if (panel === 'brain' && method === 'brain') {
      const o = (args[0] ?? {}) as Record<string, unknown>;
      const numIn = (v: unknown, dflt: number, lo: number, hi: number): number => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
      };
      const halfLifeDays = numIn(o.halfLifeDays, 45, 1, 3650);
      const displayDays = numIn(o.displayDays ?? o.reawakenDays, 200, 1, 36500);
      const dropAfterDays = Math.max(displayDays, numIn(o.dropAfterDays, 720, 1, 36500));
      const coreCap = Math.round(numIn(o.coreCap, 24, 0, 500));
      const midCap = Math.round(numIn(o.midCap, 60, 0, 1000));
      const edgeCap = Math.round(numIn(o.edgeCap, 80, 0, 2000));
      // 默认关软删线：要求是「默认不要把任何历史从数据里抹掉」
      const minScore = numIn(o.minScore, 0, 0, 100);
      const redactOn = o.redact !== false;
      const maskIds = o.maskIds !== false;

      const memoryDir = String(this.opts.cfg.memory?.dir || '').trim();
      const knowledgeDir = join(dirname(memoryDir || '.'), 'knowledge');
      const NL = String.fromCharCode(10);
      const p2 = (n: number): string => String(n).padStart(2, '0');
      /** 本地时区的 YYYY-MM-DD（老实现用 toISOString = UTC，凌晨会差一天）。 */
      const dayOf = (d: Date): string => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
      const dayStart = (day: string): number => new Date(`${day}T00:00:00`).getTime();
      const dayMs = 86400000;
      const realNow = new Date();
      const realDay = dayOf(realNow);

      let asOfDay = realDay;
      const asOfRaw = String(o.asOf ?? '').trim();
      if (asOfRaw) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(asOfRaw);
        const probe = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
        if (!m || !probe || Number.isNaN(probe.getTime()) || dayOf(probe) !== asOfRaw) {
          throw new Error(`asOf 要是真实的 YYYY-MM-DD，收到「${asOfRaw}」`);
        }
        asOfDay = asOfRaw;
      }
      const asOfMs = dayStart(asOfDay);

      type Kind = 'person' | 'chat' | 'topic' | 'sticker';
      type Ring = 'core' | 'mid' | 'edge';
      type DropWhy = '' | 'displayDays' | 'dropAfterDays' | 'minScore';
      type N = {
        id: string; kind: Kind; label: string; short: string;
        mentions: number; lastSeen: string; ageDays: number; decay: number;
        score: number; fade: number; ring: Ring; pinned: boolean; uid?: string; dropWhy: DropWhy;
      };
      const nodes = new Map<string, N>();
      const edges = new Map<string, { source: string; target: string; kind: string }>();
      const bump = (id: string, kind: Kind, label: string, seenAt: string, inc = 1): N => {
        const cur: N = nodes.get(id) ?? {
          id, kind, label, short: label.slice(0, 1), mentions: 0, lastSeen: seenAt,
          ageDays: 0, decay: 1, score: 0, fade: 1, ring: 'edge' as Ring, pinned: false, dropWhy: '' as DropWhy,
        };
        cur.mentions += inc;
        if (seenAt > cur.lastSeen) cur.lastSeen = seenAt;
        if (label && label.length > cur.label.length) cur.label = label;
        cur.short = cur.label.slice(0, 1);
        nodes.set(id, cur);
        return cur;
      };
      const link = (a: string, b: string, kind: string): void => {
        if (!a || !b || a === b) return;
        const key = a < b ? a + '|' + b : b + '|' + a;
        if (!edges.has(key)) edges.set(key, { source: a, target: b, kind });
      };
      const TEMPLATE_SECTIONS = /^(人|这个群的规矩|服务器.*|今天我在这个群说过的话.*|原始流水.*|备注|待办)$/;
      const isPinHeading = (title: string): boolean => /^pin\b/i.test(title) || title.startsWith('永不忘');

      // ── 扫盘：窗口内的按老口径聚合；窗口外的老目录只为 PIN 读一眼 ──
      const dayFloor = asOfMs - dropAfterDays * dayMs;
      let allDays: string[] = [];
      try {
        allDays = (await readdir(memoryDir)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
      } catch {
        allDays = [];
      }
      const inWindow = (day: string): boolean => dayStart(day) >= dayFloor;
      const daysInWindow = allDays.filter(inWindow);
      const daysPinOnly = allDays.filter((d) => !inWindow(d));

      let files = 0;
      let lines = 0;
      let pinOnlyFiles = 0;
      let skippedDays = 0;
      const nameToQq = new Map<string, string>();
      const personByQq = new Map<string, string>();
      const personByName = new Map<string, string>();
      const pinQqs = new Set<string>();
      const pinNames = new Set<string>();
      const pinEntries: Array<{ text: string; raw: string; day: string }> = [];
      /** 每个文件读两次（别名表一次、聚合一次），不做全量缓存：400 天 × 几千文件时峰值内存会炸。 */
      const readBody = async (dir: string, fname: string): Promise<string> =>
        readFile(join(dir, fname), 'utf8').catch(() => '');
      /** PIN 抽取：`## PIN` 段里的每一条，或任意位置的 `**PIN**：xxx`。原文与纯文本都留。 */
      const scanPin = (body: string, day: string): void => {
        let inPin = false;
        for (const rawLine of body.split(NL)) {
          const line = rawLine.trim();
          if (!line) continue;
          const h = /^#{1,6}\s*(.*)$/.exec(line);
          if (h) {
            inPin = isPinHeading(h[1].trim());
            continue;
          }
          let raw = '';
          if (inPin) raw = line.replace(/^[-*+\s]+/, '');
          else {
            // 行首可能先有列表符号 / 粗体标记，所以前面允许多个 * - + 空白
            const inline = /^[-*+\s]*\*\*PIN\*\*\s*[：:]\s*(.*)$/i.exec(line);
            if (inline) raw = inline[1];
          }
          if (!raw) continue;
          // 流水行（HH:MM:SS **名字**：内容）是对话记录，不是钉子
          if (/^\d{2}:\d{2}:\d{2}\s+\*\*/.test(raw)) continue;
          // 段内又写了一次 **PIN**：xxx → 去掉重复标记
          raw = raw.replace(/^(?:\*\*PIN\*\*|PIN)\s*[：:]\s*/i, '');
          const text = raw.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
          if (!text) continue;
          pinEntries.push({ text, raw, day });
          for (const m of raw.matchAll(/(\d{5,12})/g)) pinQqs.add(m[1]);
          for (const m of raw.matchAll(/\*\*([^*]{1,24})\*\*/g)) {
            const nm = m[1].trim();
            if (nm) pinNames.add(nm);
          }
        }
      };

      // 第一遍：名字 → QQ（这样带 QQ 的那处能统一掉流水里的裸名）
      for (const day of daysInWindow) {
        let names: string[] = [];
        try { names = (await readdir(join(memoryDir, day))).filter((f) => f.endsWith('.md')); } catch { continue; }
        for (const fname of names) {
          const body = await readBody(join(memoryDir, day), fname);
          for (const m of body.matchAll(/\*\*([^*]{1,24})\*\*[（(](\d{5,12})/g)) {
            const nm = m[1].trim();
            if (nm) nameToQq.set(nm, m[2]);
          }
        }
      }

      // 第二遍：聚合（会话 / 人 / 话题 / PIN）
      for (const day of daysInWindow) {
        const dayDir = join(memoryDir, day);
        let names: string[] = [];
        try { names = (await readdir(dayDir)).filter((f) => f.endsWith('.md')); } catch { continue; }
        for (const fname of names) {
          const body = await readBody(dayDir, fname);
          files += 1;
          scanPin(body, day);
          const rawFirst = body.split(NL)[0] ?? '';
          // 只有真的 `# 标题` 才从正文取团名；否则退回文件名（否则没 H1 的文件会把流水首行当群名）
          const firstLine = /^#\s+/.test(rawFirst) ? rawFirst.replace(/^#\s*/, '') : '';
          const headQq = /[（(](\d{5,12})[）)]/.exec(firstLine);
          const chatLabel = (firstLine.replace(/[（(]\d{5,12}[）)]/g, '').split('·')[0] || '').trim() || fname.replace(/\.md$/, '');
          const chatId = 'chat:' + (headQq?.[1] || chatLabel);
          bump(chatId, 'chat', chatLabel, day);

          let inPin = false;
          for (const rawLine of body.split(NL)) {
            const line = rawLine.trim();
            if (!line) continue;
            lines += 1;
            const h = /^#{1,6}\s*(.*)$/.exec(line);
            if (h) {
              const title = h[1].trim();
              inPin = isPinHeading(title);
              // 小节名当话题（PIN / 永不忘 段名不是话题）
              if (!inPin && !TEMPLATE_SECTIONS.test(title) && title.length <= 14) {
                const tid = 'topic:' + title;
                bump(tid, 'topic', title, day);
                link(tid, chatId, 'about');
              }
              continue;
            }
            let personName = '';
            let personQq = '';
            const flow = /^(?:〔[^〕]{1,20}〕\s*)?(?:-\s*)?\d{2}:\d{2}:\d{2}\s+\*\*([^*]{1,24})\*\*[：:]/.exec(line);
            if (flow) {
              personName = flow[1].trim();
              personQq = nameToQq.get(personName) ?? '';
            } else {
              const withQq = /\*\*([^*]{1,24})\*\*[（(](\d{5,12})/.exec(line);
              if (withQq) {
                personName = withQq[1].trim();
                personQq = withQq[2];
                nameToQq.set(personName, personQq);
              }
            }
            if (personName) {
              const pid = 'person:' + (personQq || personName);
              const nb = bump(pid, 'person', personName, day);
              if (personQq) {
                nb.uid = personQq;
                personByQq.set(personQq, pid);
              }
              personByName.set(personName, pid);
              link(pid, chatId, 'in-chat');
            }
            if (inPin) continue; // PIN 行不算流水（scanPin 已单独收过）
          }
        }
      }

      // 窗口外的老目录：只为 PIN 读一眼（PIN 是「永不忘」，不能被 dropAfterDays 埋掉）
      for (const day of daysPinOnly) {
        let names: string[] = [];
        try { names = (await readdir(join(memoryDir, day))).filter((f) => f.endsWith('.md')); } catch { continue; }
        for (const fname of names) {
          pinOnlyFiles += 1;
          scanPin(await readBody(join(memoryDir, day), fname), day);
        }
        skippedDays += 1;
      }

      // 知识库：递归两级，lastSeen 用文件 mtime（本地日，不是 UTC 日）
      const walk = async (dir: string, depth: number, out: string[]): Promise<void> => {
        if (depth > 2 || out.length > 400) return;
        let entries: Array<{ name: string; isDirectory: () => boolean }> = [];
        try { entries = (await readdir(dir, { withFileTypes: true })) as unknown as typeof entries; } catch { return; }
        for (const e of entries) {
          const full = join(dir, e.name);
          if (typeof e.isDirectory === 'function' && e.isDirectory()) await walk(full, depth + 1, out);
          else out.push(full);
        }
      };
      const knFiles: string[] = [];
      await walk(knowledgeDir, 0, knFiles);
      let knCount = 0;
      for (const f of knFiles.slice(0, 200)) {
        try {
          const st = await stat(f);
          const base = f.split(/[\\/]/).pop() || f;
          bump('kn:' + f, 'topic', base.replace(/\.[a-z]+$/i, '').slice(0, 24), dayOf(new Date(st.mtimeMs)));
          knCount += 1;
        } catch { /* 读不到就跳 */ }
      }

      // ── 表情层：按 lastSeen 衰减，挂在它来源的会话上 ──
      try {
        const idx = JSON.parse(await readFile(this.opts.cfg.sticker.indexFile, 'utf8')) as Record<string, Record<string, unknown>>;
        for (const v of Object.values(idx)) {
          const file = String(v.file ?? '');
          if (!file) continue;
          const last = Number(v.lastSeen ?? v.firstSeen ?? 0);
          const day = last ? dayOf(new Date(last)) : realDay;
          const emotion = String(v.emotion ?? '');
          const label = String(v.label ?? '') || file;
          const id = 'sticker:' + file;
          const nb = bump(id, 'sticker', label, day, Math.max(1, Number(v.count ?? 0) + 1));
          nb.short = emotion || label.slice(0, 1);
          const src = (v.sources as string[] | undefined)?.[0] ?? '';
          if (src.startsWith('group:') || src.startsWith('private:')) link(id, 'chat:' + src.split(':')[1], 'sticker-src');
        }
      } catch { /* 没有表情索引就算了 */ }

      // ── PIN 归属：QQ → 名字（含别名）→ 谁都没点到就建「钉子话题」 ──
      const pinnedIds = new Set<string>();
      for (const qq of pinQqs) {
        const pid = personByQq.get(qq);
        if (pid) pinnedIds.add(pid);
      }
      for (const nm of pinNames) {
        const pid = personByName.get(nm);
        if (pid) { pinnedIds.add(pid); continue; }
        const qq = nameToQq.get(nm);
        const byAlias = qq ? personByQq.get(qq) : '';
        if (byAlias) pinnedIds.add(byAlias);
      }
      let pinOnlyNodes = 0;
      for (const entry of pinEntries) {
        const qqs = [...entry.raw.matchAll(/(\d{5,12})/g)].map((m) => m[1]);
        const names = [...entry.raw.matchAll(/\*\*([^*]{1,24})\*\*/g)].map((m) => m[1].trim());
        const resolved = qqs.some((q) => personByQq.has(q)) || names.some((nm) => personByName.has(nm) || nameToQq.has(nm));
        if (resolved) continue;
        const id = 'topic:pin:' + createHash('sha1').update(entry.text).digest('hex').slice(0, 8);
        if (nodes.has(id) || pinnedIds.has(id)) continue;
        const nb = bump(id, 'topic', entry.text.slice(0, 24), entry.day);
        nb.short = entry.text.slice(0, 1);
        pinnedIds.add(id);
        pinOnlyNodes += 1;
      }

      // ── 衰减 + 淘汰口径（默认只影响计算/返回，不抹数据） ──
      const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
      const round = (v: number, d = 3): number => Number(v.toFixed(d));
      for (const n of nodes.values()) {
        const t = dayStart(n.lastSeen);
        n.ageDays = Number.isNaN(t) ? 99999 : Math.max(0, (asOfMs - t) / dayMs);
        n.decay = 0.5 ** (n.ageDays / halfLifeDays);
        n.fade = clamp01(n.decay);
        n.score = Math.log(1 + n.mentions) * n.decay;
        if (pinnedIds.has(n.id)) {
          // PIN：永不忘 —— 时间清零、清晰度拉满、强度保底进核心，不吃任何淘汰线
          n.pinned = true;
          n.decay = 1;
          n.fade = 1;
          n.score = Math.max(n.score, Math.log(1 + n.mentions), 1.6);
          n.dropWhy = '';
          continue;
        }
        if (n.ageDays > dropAfterDays) n.dropWhy = 'dropAfterDays';
        else if (minScore > 0 && n.score < minScore) n.dropWhy = 'minScore';
        else if (n.ageDays > displayDays) n.dropWhy = 'displayDays';
        else n.dropWhy = '';
      }

      // ── 三环 + 配额（PIN 与会话不进配额也不被淘汰） ──
      const alive = [...nodes.values()].filter((n) => n.dropWhy === '');
      const chats = alive.filter((n) => n.kind === 'chat');
      const pins = alive.filter((n) => n.pinned && n.kind !== 'chat');
      const rest = alive.filter((n) => n.kind !== 'chat' && !n.pinned).sort((a, b) => b.score - a.score);
      for (const c of chats) c.ring = 'core'; // 会话是骨架，永远在核心
      for (const p of pins) p.ring = 'core';
      let coreUsed = chats.length + pins.length;
      let midUsed = 0;
      for (const n of rest) {
        // 表情只放边缘：label 多是「[动画表情]」，进核心/中圈既认不出又挤掉真记忆
        if (n.kind === 'sticker') { n.ring = 'edge'; continue; }
        if (coreUsed < coreCap && n.score >= 1.0) { n.ring = 'core'; coreUsed += 1; continue; }
        if (midUsed < midCap && n.score >= 0.35) { n.ring = 'mid'; midUsed += 1; continue; }
        n.ring = 'edge';
      }
      const edgeKept = rest.filter((n) => n.ring === 'edge').sort((a, b) => b.score - a.score).slice(0, edgeCap);
      const kept = [...chats, ...pins, ...rest.filter((n) => n.ring === 'core' || n.ring === 'mid'), ...edgeKept];

      // ── 脱敏：手机号 / 邮箱 / 密钥 / 5–12 位数字（QQ、群号）保留首尾各 2 位 ──
      const maskToken = (s: string): string => (s.length <= 4
        ? '*'.repeat(s.length)
        : s.slice(0, 2) + '*'.repeat(Math.min(12, s.length - 4)) + s.slice(-2));
      const SECRET_RULES: RegExp[] = [
        /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,64}\.[A-Za-z]{2,10}/g, // 邮箱
        /\b(?:sk|pk|rk|ghp|gho|ghu|xoxb|xoxp|AKIA|ASIA)[-_A-Za-z0-9]{8,}\b/g, // 常见密钥前缀
        /\b[0-9a-fA-F]{32,}\b/g, // 长十六进制（密钥 / 哈希）
        /(?<!\d)1[3-9]\d{9}(?!\d)/g, // 手机号
        /(?<!\d)[1-9]\d{4,11}(?!\d)/g, // QQ / 群号
      ];
      const redactText = (input: string, keep?: Set<string>): { text: string; hit: boolean } => {
        if (!redactOn || !input) return { text: input, hit: false };
        let hit = false;
        // 密钥 key=value：值整体遮掉（密钥残片没有信息价值，不保留首尾）
        let out = input.replace(
          /\b(token|password|passwd|pwd|secret|api[_-]?key|access[_-]?key)\s*([=:])\s*[^\s，。；、,;]{4,}/gi,
          (_m: string, k: string, sep: string): string => { hit = true; return `${k}${sep}***`; },
        );
        for (const re of SECRET_RULES) {
          out = out.replace(re, (m: string): string => {
            if (keep && keep.has(m)) return m; // 节点自己的身份号不算泄露内容
            hit = true;
            return maskToken(m);
          });
        }
        return { text: out, hit };
      };
      /** 节点自己的身份号（id 尾部 / uid），打码时放行，免得 id 和显示自相矛盾。 */
      const ownNumbers = (n: N): Set<string> => {
        const out = new Set<string>();
        const tail = n.id.slice(n.id.indexOf(':') + 1);
        for (const m of tail.matchAll(/\d{5,12}/g)) out.add(m[0]);
        if (n.uid) out.add(n.uid);
        return out;
      };

      let redactedCount = 0;
      const outNodes = kept
        .slice()
        .sort((a, b) => b.score - a.score)
        .map((n) => {
          const label = redactText(n.label, ownNumbers(n));
          let uid = n.uid ?? '';
          if (uid && maskIds) uid = maskToken(uid);
          if (label.hit) redactedCount += 1;
          const row: Record<string, unknown> = {
            id: n.id,
            kind: n.kind,
            label: label.text,
            short: (label.text || n.label).slice(0, 1),
            mentions: n.mentions,
            lastSeen: n.lastSeen,
            ageDays: round(n.ageDays, 1),
            decay: round(n.decay),
            fade: round(n.fade),
            score: round(n.score),
            ring: n.ring,
            pinned: n.pinned,
          };
          if (uid) row.uid = uid;
          if (n.pinned) row.pin = true;
          if (label.hit) row.redacted = true;
          return row;
        });
      const keptIds = new Set(kept.map((n) => n.id));
      const statOf = (ring: Ring): number => kept.filter((n) => n.ring === ring).length;
      const countDrop = (why: DropWhy): number => [...nodes.values()].filter((n) => n.dropWhy === why).length;
      const dropped = countDrop('dropAfterDays');

      // ── 2026-10-28：头骨检查 + 记忆层 join（只读 entries.jsonl，不写任何数据）──────────
      let skull: Record<string, unknown> = {};
      let memBadges: Record<string, { topTag: string; count: number; topCount: number; sample: { file: string; line: number; speaker: string; t: string } | null }> = {};
      try {
        const memDir = String((this.opts.cfg as { memory?: { dir?: string } }).memory?.dir || '');
        const memFile = join(memDir, 'entries.jsonl');
        const mem = existsSync(memFile) ? loadEntries(memFile) : [];
        const panelChats = new Set(kept.filter((n) => n.kind === 'chat').map((n) => String(n.label)));
        const memChats = new Set<string>();
        let memHits = 0;
        const tagByChat = new Map<string, Map<string, number>>();
        for (const e of mem) {
          if (e.invalid) continue;
          const chat = String((e.src as { chat?: string } | undefined)?.chat || '');
          if (chat) memChats.add(chat);
          memHits += Number(e.hits || 0);
          if (!chat || !panelChats.has(chat)) continue;
          let m = tagByChat.get(chat);
          if (!m) { m = new Map(); tagByChat.set(chat, m); }
          for (const t of e.tags || []) {
            if (typeof t !== 'string' || t.length < 2 || t.length > 12) continue;
            m.set(t, (m.get(t) || 0) + 1);
          }
        }
        for (const [chat, m] of tagByChat) {
          let topTag = '', topCount = 0, count = 0;
          for (const [t, n] of m) { count += n; if (n > topCount) { topTag = t; topCount = n; } }
          // 证据链：给这个会话找一条最新命题的出处（文件:行号 + 说话人），面板悬停时可点开核对
          let sample: { file: string; line: number; speaker: string; t: string } | null = null;
          for (let k = mem.length - 1; k >= 0; k -= 1) {
            const e2 = mem[k];
            if (e2.invalid) continue;
            if (String((e2.src as { chat?: string } | undefined)?.chat || '') !== chat) continue;
            const s2 = e2.src as { file?: string; line?: number; speaker?: string } | undefined;
            if (s2 && s2.file) { sample = { file: String(s2.file), line: Number(s2.line || 0), speaker: String(s2.speaker || ''), t: String(e2.t || '') }; break; }
          }
          memBadges[chat] = { topTag, count, topCount, sample };
        }
        const matched = [...panelChats].filter((c) => memChats.has(c)).length;
        const dangling = [...edges.values()].filter((e) => !keptIds.has(e.source) || !keptIds.has(e.target)).length;
        skull = {
          pinned: pinnedIds.size,
          pinProbe: pinnedIds.size > 0 ? 'ok：有锚点' : '当前无锚点（去「打钉」钉一条）',
          redacted: redactedCount,
          truncated: alive.length - kept.length,
          caps: { core: coreCap, mid: midCap, edge: edgeCap },
          danglingEdges: dangling,
          mem: {
            entries: mem.length,
            chats: memChats.size,
            panelChats: panelChats.size,
            matched,
            coverage: panelChats.size ? Math.round((matched / panelChats.size) * 100) : 0,
            hits: memHits,
          },
        };
      } catch (e) {
        skull = { error: String((e as Error)?.message || e) };
      }
      const hidden = countDrop('displayDays') + countDrop('minScore');

      // ── 2026-10-28 v7：按人脑功能区聚合（只读 entries，不写盘）──────────────────
      let regionsOut: Array<Record<string, unknown>> = [];
      let coreOut: Record<string, unknown> | null = null;
      try {
        const memDirV7 = String((this.opts.cfg as { memory?: { dir?: string } }).memory?.dir || '');
        const memFileV7 = join(memDirV7, 'entries.jsonl');
        const memV7 = existsSync(memFileV7) ? loadEntries(memFileV7) : [];
        const valid = memV7.filter((e) => !e.invalid);
        const zoneOf = (region: string): string => {
          if (region === 'self') return 'mpfc';
          if (region === 'fact' || region === 'habit' || region === 'preference') return 'frontal';
          if (region === 'relation') return 'temporal';
          if (region === 'episode') return 'hippocampus';
          // 2026-10-31（入库缺口修复 #4）：见闻（看过的 B站/星邮/网页…）算「情景」，落海马，
          // 不落 language —— 它记的是「什么时候看见了什么」，不是「怎么说话」。
          if (region === 'seen') return 'hippocampus';
          if (region === 'flash') return 'amygdala';
          return 'language';
        };
        const defs: Array<{ key: string; name: string; hint: string }> = [
          { key: 'mpfc', name: '内侧前额叶', hint: '自我与人格核心' },
          { key: 'frontal', name: '额叶', hint: '语义事实 / 习惯 / 偏好' },
          { key: 'temporal', name: '颞叶', hint: '人与关系' },
          { key: 'hippocampus', name: '海马', hint: '情景与时间线' },
          { key: 'amygdala', name: '杏仁核', hint: '情绪闪回' },
          { key: 'language', name: '语言区', hint: '会话与表达' },
        ];
        const acc = new Map<string, { entries: number; hits: number; lastAt: string; samples: Array<Record<string, unknown>>; tags: Map<string, number> }>();
        for (const d of defs) acc.set(d.key, { entries: 0, hits: 0, lastAt: '', samples: [], tags: new Map() });
        for (const e of valid) {
          const zk = zoneOf(String(e.region || ''));
          const a = acc.get(zk);
          if (!a) continue;
          a.entries += 1;
          a.hits += Number(e.hits || 0);
          const tt = String(e.t || '');
          if (tt > a.lastAt) a.lastAt = tt;
          if (a.samples.length < 3) {
            const src = e.src as { file?: string; line?: number; speaker?: string } | undefined;
            a.samples.push({ id: e.id, file: src?.file || '', line: Number(src?.line || 0), speaker: src?.speaker || '', t: tt, text: String(e.text || '').slice(0, 60) });
          }
          for (const tg of (e.tags || []).slice(0, 3)) {
            if (typeof tg === 'string' && tg.length >= 2) a.tags.set(tg, (a.tags.get(tg) || 0) + 1);
          }
        }
        regionsOut = defs.map((d) => {
          const a = acc.get(d.key)!;
          const topTags = [...a.tags.entries()].sort((x, y) => y[1] - x[1]).slice(0, 3).map((it) => it[0]);
          return { key: d.key, name: d.name, hint: d.hint, entries: a.entries, hits: a.hits, lastAt: a.lastAt, samples: a.samples, topTags };
        });
        const selfE = valid.filter((e) => e.region === 'self');
        const relE = valid.filter((e) => e.region === 'relation');
        const flaE = valid.filter((e) => e.region === 'flash');
        coreOut = {
          selfCount: selfE.length,
          relationCount: relE.length,
          flashCount: flaE.length,
          pinned: pinnedIds.size,
          lastSelfAt: selfE.reduce((m, e) => (String(e.t || '') > String(m) ? String(e.t) : m), ''),
          lastAnyAt: valid.reduce((m, e) => (String(e.t || '') > String(m) ? String(e.t) : m), ''),
          samples: selfE.slice(-3).map((e) => {
            const src = e.src as { file?: string; line?: number } | undefined;
            return { id: e.id, text: String(e.text || '').slice(0, 80), file: src?.file || '', line: Number(src?.line || 0), t: String(e.t || '') };
          }),
        };
      } catch (e) {
        regionsOut = [];
        coreOut = { error: String((e as Error)?.message || e) };
      }

      return {
        ok: true,
        now: realNow.toISOString(),
        asOf: asOfDay,
        params: {
          halfLifeDays, displayDays, dropAfterDays, coreCap, midCap, edgeCap,
          minScore, asOf: asOfDay, redact: redactOn, maskIds,
          // 2026-10-28：面板实验开关（客户端读它决定走新布局还是老布局）
          ringLayout: (o as { ringLayout?: boolean }).ringLayout !== false,
          flowEdges: (o as { flowEdges?: boolean }).flowEdges !== false,
        },
        nodes: outNodes,
        edges: [...edges.values()].filter((e) => keptIds.has(e.source) && keptIds.has(e.target)),
        stats: {
          files,
          filesAll: files + pinOnlyFiles,
          lines,
          days: daysInWindow.length,
          skippedDays,
          nodes: kept.length,
          chats: kept.filter((n) => n.kind === 'chat').length,
          people: kept.filter((n) => n.kind === 'person').length,
          stickers: kept.filter((n) => n.kind === 'sticker').length,
          topics: kept.filter((n) => n.kind === 'topic').length,
          core: statOf('core'),
          mid: statOf('mid'),
          edge: statOf('edge'),
          pinned: pinnedIds.size,
          pinOnlyNodes,
          redacted: redactedCount,
          dropped,
          hidden,
          truncated: alive.length - kept.length,
          gone: dropped + hidden,
          knowledgeIndexed: knCount,
          knowledgeTotal: knFiles.length,
          halfLifeDays,
          displayDays,
          dropAfterDays,
          minScore,
          asOf: asOfDay,
          now: realNow.toISOString(),
          skull,
          retrieve: this.retrieveStats(),
        },
        memBadges,
        regions: regionsOut,
        core: coreOut,
      };
    }

    if (panel === 'stickers' && method === 'list') {
      const liveRows = await this.liveEntries();
      const entries = liveRows.map((x) => x.entry) as unknown as Awaited<ReturnType<typeof loadIndex>>;
      const missingFiles = (this as unknown as { _missingFiles?: number })._missingFiles ?? 0;
      const filter = String(args[0] ?? 'all'); // all | unlabeled | tagged
      const rows = entries
        .filter((e) => (filter === 'unlabeled'
          ? e.emotion === '未知' || (e.label ?? '').includes('待标注')
          : filter === 'tagged'
            ? !(e.emotion === '未知' || (e.label ?? '').includes('待标注'))
            : true))
        .map((e) => ({
          file: e.file,
          ext: e.ext,
          emotion: e.emotion ?? '',
          usage: e.usage ?? '',
          tag: e.tag ?? '',
          label: e.label ?? '',
          count: Number(e.count ?? 0),
          sources: e.sources ?? [],
          unlabeled: e.emotion === '未知' || (e.label ?? '').includes('待标注'),
        }));
      return {
        total: entries.length,
        unlabeled: entries.filter((e) => e.emotion === '未知' || (e.label ?? '').includes('待标注')).length,
        items: rows,
        missingFiles,
        emojiDir: cfg.sticker.emojiDir,
      };
    }

    if (method === 'thumb') {
      const file = basename(String(args[0] ?? ''));
      if (!file) throw new Error('thumb 需要文件名');
      const bytes = await readFile(join(cfg.sticker.emojiDir, file));
      const cap = Math.max(0.2, Number(cfg.sticker.thumbMaxMB ?? 10)) * 1048576;
      if (bytes.length > cap) throw new Error(`${file} 超过缩略图上限（${(cap / 1048576).toFixed(0)}MB）`);
      const ext = (file.match(/\.[a-z0-9]+$/i)?.[0] ?? '.png').toLowerCase();
      const mime = ext === '.gif' ? 'image/gif'
        : ext === '.png' ? 'image/png'
          : ext === '.webp' ? 'image/webp'
            : 'image/jpeg';
      return { $binary: { mime, base64: bytes.toString('base64') } };
    }

    if (method === 'tag') {
      const file = basename(String(args[0] ?? ''));
      const patch = (args[1] ?? {}) as Record<string, unknown>;
      if (!file) throw new Error('tag 需要文件名');
      const path = cfg.sticker.indexFile;
      const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, Record<string, unknown>>;
      const hit = Object.values(raw).find((v) => v.file === file);
      if (!hit) throw new Error(`索引里没有 ${file}`);
      for (const key of ['emotion', 'usage', 'tag', 'label', 'summary']) {
        if (typeof patch[key] === 'string') hit[key] = patch[key];
      }
      if (hit.label === '[待标注]' && typeof patch.label === 'string') hit.label = patch.label;
      hit.lastSeen = Date.now();
      await writeFile(path, JSON.stringify(raw, null, 0), 'utf8');
      return { ok: true, file, emotion: hit.emotion, usage: hit.usage, tag: hit.tag, label: hit.label };
    }

    throw new Error(`未知方法：${method}`);
  }
}

/**
 * 桌宠事件里值得进记忆的两类（2026-10-28 P0-2）。
 * desktop-pet.self 是她自己的动作记录（8803 条，`做了:pet_act、end_turn`），
 * desktop-pet.figure 是外观描述 —— 都是噪音，不能进脑子。
 * desktop-pet.touch（340 条，「主人戳了你 2 下」「把你拎起来甩了出去」）也排除：
 *   22:05 实测它会把「拎起来甩了出去」写进记忆，固定句式零信息量，只会刷屏。
 */
const PET_RECALL_TYPES = new Set(['desktop-pet.speech', 'desktop-pet.answer']);

/**
 * 桌宠事件取正文。
 *   speech：`[21:09] [voice] 主人:怎么又不理我？`，meta.text 里就是主人原话
 *   touch ：`[21:18] [互动] 主人戳了你 2 下`
 *   answer：`[11:04] [answer] 主人回答「…」:选了第 2 项「…」`
 */
/**
 * 是不是"系统噪音"（不是人说的话）—— 用它决定**要不要拿这条去检索记忆**。
 *
 * ⚠️ 2026-10-29 加（小九实测指出的）：从 retrieve.jsonl 取真实 query，
 * 最近 19 条里 14 条空手，而这些空手 query 全是不该出现的系统串：
 *   「system] 1 new event.」「做了:end_turn」「做了:qq_send」「system] The app restarted; the」
 * 它们既不该进检索（必然空手，污染指标），也不该被当成她"想起来过什么"。
 *
 * 2026-10-29 二次补（实测 retrieve.jsonl 又有两类混进来）：
 *   · `fishtools.purpose` 的**素材长文本**（她自己写给自己看的话，不是别人说的）
 *   · 非常长的、带大量标点的长句（比如整段任务描述）—— 这种当 query 检索必然空手
 *
 * 判据（宁可漏，不误杀真人）：
 *   ① 以 `system]` / `system:` / `[system` 开头
 *   ② `做了:xxx` 这种她自己的工具调用回执
 *   ③ 纯英文且很短（`1 new event.` / `The app restarted; the`），且不含任何中文
 *   ④ 超长串（> 160 字）—— 真人一句话极少这么长，通常是提示词/日志
 */
function isSystemNoise(text: string): boolean {
  const s = String(text || '').trim();
  if (!s) return true;
  // ① 系统提示前缀
  if (/^(system\s*\]|system\s*:|\[system)/i.test(s)) return true;
  // ①b DSH 桥的转述/回复（`[DSH] 回复：…`/`[DSH] 调用工具 …`）—— 这是她自己的工具通道，
  //     不是别人对她说的话。2026-10-29 实测：「想起来了」曾经拿 `[DSH] 回复：铁律文件存在…`
  //     当 query 去检索，等于用自己刚说的话问自己。
  if (/^\[DSH\]/i.test(s)) return true;
  // ② 工具调用回执
  if (/^(做了\s*[:：]|called\s+tool|tool\s+call)/i.test(s)) return true;
  // ④ 超长串（提示词/日志/整段任务描述）
  if (s.length > 160) return true;
  // ③ 纯英文短串（无中文）
  const hasHan = /\p{Script=Han}/u.test(s);
  if (!hasHan && s.length <= 24 && /^[A-Za-z0-9\s\p{P}]+$/u.test(s)) {
    // 排除像人话的英文（有动词/主语的正常句子通常 > 12 字符且带空格）
    if (!/^(hi|hello|ok|thanks|yes|no)$/i.test(s)) return true;
  }
  return false;
}

function petBody(e: EventEnvelope): string {
  const meta = (e.meta || {}) as Record<string, unknown>;
  const t = String(meta.text || '').trim();
  if (t) return t;
  const s = String(e.text || '').trim();
  // 剥掉开头的 `[HH:MM]` 与 `[voice]` 这类标记，再剥掉「主人:」
  return s
    .replace(/^\[[^\]]{0,20}\]\s*(\[[^\]]{0,20}\]\s*)?/, '')
    .replace(/^主人\s*[:：]\s*/, '')
    .trim();
}

/** 桌宠事件解析：可入库的那几类返回 {speaker, body}，其余返回 null。 */
/**
 * 事件 → 一条「经历」（2026-11-01，主人点名：我做过的事、看过的东西也要全部记进去）。
 * 只收有信息量的几类：动作记录、被戳、看视频、星邮牌局关键节点；
 * browser.ready / browser.idle / delivered 这类心跳不记，否则一天几千条噪音。
 */
function experienceOfEvent(e: EventEnvelope): Omit<ExperienceRecord, 'id'> | null {
  const type = String(e.type || '');
  const ts = String(e.ts || '');
  if (!ts) return null;
  const meta = (e.meta ?? {}) as Record<string, unknown>;
  const clip = (v: unknown, n = 200): string => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const src = String(e.source || '') || 'unknown';
  if (type === 'desktop-pet.self' && String(meta.kind ?? '') === 'activity') {
    const steps = Array.isArray(meta.steps) ? meta.steps.map((x) => String(x)) : [];
    if (!steps.length) return null;
    const ms = Number(meta.ms ?? 0);
    return { ts, kind: 'action' as ExperienceKind, source: src, text: `做了：${steps.join('、')}${ms ? `（${ms}ms）` : ''}` };
  }
  if (type === 'desktop-pet.touch') {
    const body = clip(petBody(e), 120);
    return body ? { ts, kind: 'touch' as ExperienceKind, source: src, text: body } : null;
  }
  if (type === 'browser.video.scene' || type === 'browser.video.state') {
    const body = clip(e.text, 200);
    return body ? { ts, kind: 'watch' as ExperienceKind, source: src, text: body } : null;
  }
  // 2026-11-03（新鱼脑接线 P0-3）：她在 QQ 说的话也进经历库。
  // 原来只认桌宠三类事件，导致「她做过的事」里 QQ 侧是 0 条 ——
  // 她的话进了 entries，但"我在群里说了什么"这件事本身没人记。
  if (type === 'qq.sent') {
    let body = '';
    let conv = '';
    try {
      const p = JSON.parse(String(e.text ?? '')) as { address?: string; text?: string };
      body = clip(p.text, 120);
      conv = String(p.address ?? '').trim();
    } catch {
      body = clip(e.text, 120);
    }
    if (!body) return null;
    const where = conv.startsWith('private:') ? '私聊' : conv.startsWith('group:') ? '群里' : conv || 'QQ';
    return { ts, kind: 'action' as ExperienceKind, source: src, text: `在${where}说了：${body}` };
  }
  return null;
}
function parsePetEvent(e: EventEnvelope): { speaker: string; body: string; self?: boolean } | null {
  const type = String(e.type || '');
  /**
   * 2026-11-01（主人点名的「巨大漏洞」）：桌宠气泡里**她自己说的话**也要落盘。
   *
   * Coo 把 pet_say / pet_ask 记成 `desktop-pet.self`（contextDelivery: 'archive-only'，
   * 只存事件、永不投给 bot）。原来这里只认主人的 speech/answer，等于她每次开口在鱼脑里都不存在 ——
   * 交接一清，她讲过什么、应下过什么，自己那边全是空的。
   * 现在把 `kind: 'say' | 'ask'` 收进来，说话人记成她自己；activity / delivered / withdrawn
   * 是动作与书签，不是话，仍然不收。
   */
  if (type === 'desktop-pet.self') {
    const selfMeta = (e.meta ?? {}) as Record<string, unknown>;
    const selfKind = String(selfMeta.kind ?? '').trim();
    if (selfKind !== 'say' && selfKind !== 'ask') return null;
    const selfBody = String(e.text ?? '').replace(/\s+/g, ' ').trim();
    if (!selfBody) return null;
    return { speaker: SELF_NAME(), body: selfBody, self: true };
  }
  if (!PET_RECALL_TYPES.has(type)) return null;
  if (e.origin && e.origin !== 'external') return null;
  const body = petBody(e).replace(/\s+/g, ' ').trim();
  if (!body) return null;
  // 说话/回答都是主人本人的话；戳一戳这类互动也是主人干的
  return { speaker: type === 'desktop-pet.touch' ? '桌宠互动' : '主人', body };
}

/** 解析器版本：写进隔离台账，事后能分清"这条是哪个版本的解析器漏的"。改解析正则时顺手加一。 */
const QQ_PARSER_VERSION = 'qq-parse/2026-11-10.1';

/** 解析器认得出的几种骨架（2026-11-10 加：出问题时按形态归因，不用再从原文里猜）。 */
export type QqLineFormat = 'group-addr' | 'group-cn' | 'group-noid' | 'private-addr' | 'private-cn' | 'private-agg';

/** 解析失败隔离台账的一行（data/fishtools/qq-parse-quarantine.jsonl）。 */
interface QqParseQuarantineRow {
  key: string;
  at: string;
  eventTs: string;
  cursor: number;
  run: string;
  type: string;
  source: string;
  senderKey: string;
  text: string;
  errorKind: string;
  parserVersion: string;
  attempts: number;
  nextAction: string;
}

/** 短哈希：隔离台账的幂等键用（正文太长，拿指纹比"这条是不是已经记过"）。 */
function hashText(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 解析 qqbot 世界写进事件正文的那一行。
 *  群聊（旧）：`【QQ群 名字[group:123] 12:34】昵称(QQ:456)：正文`
 *  私聊（旧）：`【QQ私聊 12:34 昵称(QQ:456)】[private:456] 正文`
 *  群聊（新）：`【QQ群 名字（群号 123） 12:34】昵称(QQ:456)：正文`
 *  私聊（新）：`【QQ私聊 12:34 昵称(QQ:456)】：正文`
 *  以上「时间」位 2026-11-08 起变成 **ISO 8601 带时区**（QQ 适配器 0.6.49+），两种都认。
 * 认不出就返回 null（表情/戳一戳/成员变动等事件不走这条路）。
 */
export function parseQqLine(text: string): { chatName: string; chatAddr: string; personName: string; personId: string; body: string; format: QqLineFormat } | null {
  if (!text) return null;
  /**
   * 2026-11-10 修复（P0，QQ 适配器 0.6.49+ 把正文时间改成 ISO 8601）：
   * qq-final 的 CHANGELOG 0.6.49 写得很清楚 ——「入站 QQ 消息正文显示原发送时间（ISO 8601，含时区）」，
   * 实测样本（`runs` 目录下 events.jsonl 原文）：
   *   私聊 `【QQ私聊 2026-11-09T19:19:00.000+08:00 Magical Angel(QQ:368941037)】：#-1745941993 想学剪辑`
   *   群聊 `【QQ群 幼稚园（群号 558095921） 2026-11-10T09:17:50.000+08:00】Magical Angel(QQ:368941037)：#-519282659 @我`
   * 旧正则只认 `\d{1,2}:\d{2}`，ISO 的私聊**一条都认不出**；而归档链遇到 null 只是「重试 5 次后跳过」，
   * 游标照旧往前推 → 11-08 00:32（0.6.49 落地）起私聊静默全丢（实测 31 条没进 memory）。
   * 这里把时间位抽象成 `TS`：`HH:MM[:SS]`（旧）**或** ISO 8601 带时区（新，含 `Z` / `+08:00` / 毫秒）。
   * ⚠️ 时间**只用来识别**，不许进人名、也不许进正文：归档行的时刻一律取事件 `e.ts`
   * （见 world.ts:3007 `String(e.ts ?? '').slice(11, 19)`，day 用 :2964 `slice(0, 10)`），
   * 正文本该是「谁说了什么」，把 ISO 当正文会污染记忆（也是这条 P0 的另一种丢数据方式）。
   */
  const TS = String.raw`(?:\d{1,2}:\d{2}(?::\d{2})?|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)`;
  const group = /^【QQ群\s+(.+?)\[((?:group|private):\d+)\][^】]*】(.+?)\(QQ:(\d+)\)[：:]\s?([\s\S]*)$/.exec(text);
  if (group) {
    return {
      chatName: group[1], chatAddr: group[2], personName: group[3], personId: group[4],
      body: group[5] ?? '', format: 'group-addr',
    };
  }
  // 2026-10-30 修复（P0-#1，同一处口径）：旧私聊正则原来用 `(\S+?)` 取人名、`\]\s?` 收正文，
  // 实测两处都错 —— `Magical Angel` 被截成 `Angel`；正文前面多带一个 `：`（`】：#id 正文` 里的冒号），
  // 而下游只会剥 `#id`，于是归档里留下一行 `：#1838244077 嘟嘟`。改成 `(.+?)` + 吃掉可选冒号。
  // 2026-11-10：时间位也换成 TS（旧形 + `[private:]` 标记的组合，新适配器已不产；放着不管，
  // 万一哪天回来就会把 ISO 时间当成人名前半截 → 记忆里出现「2026-11-09T19:19:00.000+08:00 某某」）。
  const priv = new RegExp(String.raw`^【QQ私聊\s+(?:${TS}\s+)?(.+?)\(QQ:(\d+)\)】\[((?:group|private):\d+)\]\s*[：:]?\s?([\s\S]*)$`).exec(text);
  if (priv) {
    return {
      chatName: '私聊', chatAddr: priv[3], personName: priv[1], personId: priv[2],
      body: priv[4] ?? '', format: 'private-addr',
    };
  }
  // 2026-10-30 修复（P0-#1）：宿主 10-30 换了写法 —— 群号改成全角「（群号 915679169）」，
  // 私聊干脆**不再给 `[private:…]` 标记**。旧正则一条都不认，归档链整批丢掉（真丢过数据：
  // memory/<日期>/*.md 一个都不写、entries.jsonl 不增长，而游标还在往前走）。
  // 下面两条是照着真实事件样本（runs/r-20261030-*/events.jsonl，422 种骨架全扫过）写的。
  // 顺序要紧：私聊新格式必须放在旧格式**之后**，否则旧格式的 `[private:…]` 会被当成正文。
  const groupCn = /^【QQ群\s+([^】]*?)（群号\s*(\d{5,12})）[^】]*】(.+?)\(QQ:(\d+)\)[：:]\s?([\s\S]*)$/.exec(text);
  if (groupCn) {
    return {
      chatName: groupCn[1].trim(), chatAddr: `group:${groupCn[2]}`, personName: groupCn[3], personId: groupCn[4],
      body: groupCn[5] ?? '', format: 'group-cn',
    };
  }
  /**
   * 2026-10-30 修复（R4）：**第三种群形态** —— `【QQ群 群名 HH:MM】昵称(QQ:号)：正文`，**没有群号**。
   * 实测还有 33 条这样丢着。这里把群名解出来、`chatAddr` 留空 —— 由调用方（archiveTick）
   * 用 `memory/.chat-alias.json` 的「群名 → group:群号」兜底；兜不到就**不吞**：
   * 游标停在这条前面重试 + 告警（绝不静默丢）。
   * 注意顺序：必须放在「带群号」的两条**之后**，否则它会把带群号的写法也匹配成"无群号"。
   */
  // 时间位同时认 `HH:MM[:SS]` 与 ISO 8601（见上面的 TS 说明）——群名里绝不会出现时间串，所以放宽无害。
  const groupNoId = new RegExp(String.raw`^【QQ群\s+([^】]*?)\s*${TS}\s*】\s*(.+?)\(QQ:(\d+)\)[：:]\s?([\s\S]*)$`).exec(text);
  if (groupNoId) {
    return {
      chatName: groupNoId[1].trim(), chatAddr: '', personName: groupNoId[2], personId: groupNoId[3],
      body: groupNoId[4] ?? '', format: 'group-noid',
    };
  }
  // 私聊标准形：`【QQ私聊 <时间> 昵称(QQ:号)】[：]?正文`，时间 = `HH:MM[:SS]` 或 ISO 8601（两种都认）。
  const privCn = new RegExp(String.raw`^【QQ私聊\s+${TS}\s+(.+?)\(QQ:(\d+)\)】[：:]?\s?([\s\S]*)$`).exec(text);
  if (privCn) {
    // 私聊没有群号可抄，会话地址就用对端 QQ（对方是谁，这条私聊就是谁的场子）
    return {
      chatName: '私聊', chatAddr: `private:${privCn[2]}`, personName: privCn[1].trim(), personId: privCn[2],
      body: privCn[3] ?? '', format: 'private-cn',
    };
  }
  /**
   * 2026-11-10 新增：**聚合私聊形态** —— `【QQ私聊 <时间>】昵称(QQ:号)：正文`（名字在 `】` 外面）。
   * 出处：qq-final `aggregatePrivate`（窗口内第二条起往同一事件里追加一行
   * `\n【QQ私聊 <时间>】昵称(QQ:号)：正文`，事件 ts 取首条时间）。生产库现在 0 条这种形态，
   * 但代码路径确实在，不认就是下一次「静默丢」——和这次的 P0 同一类。
   * body 可能连带后续几条的前缀行，原样保留（这里是「识别层」，不做拆条）。
   */
  const privAgg = new RegExp(String.raw`^【QQ私聊\s*${TS}\s*】\s*(.+?)\(QQ:(\d+)\)[：:]?\s?([\s\S]*)$`).exec(text);
  if (privAgg) {
    return {
      chatName: '私聊', chatAddr: `private:${privAgg[2]}`, personName: privAgg[1].trim(), personId: privAgg[2],
      body: privAgg[3] ?? '', format: 'private-agg',
    };
  }
  return null;
}
