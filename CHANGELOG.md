# 更新记录

## 0.4.1 — 2026-11-30

结合 Coo 记忆插件生态横向评测，推出**模块化省 Token、防损坏加固与自动化召回评测门禁**：

**按模块动态下发工具与前缀（最高再省 52.9% 工具定义 Token）**
- 新增 `preset: "full" | "lean" | "custom"` 与 `modules.{sticker, want, shihai, life}` 配置开关（`src/config.ts`、`src/world.ts`），并同步挂入 WebUI 可视化设置面板。
- 老配置缺省时保持完整 8 工具全开（100% 向后兼容）；切换 `preset: "lean"` 时仅下发核心 3 工具（`fish_memory`、`fish_note`、`fish_check`），实测工具 Schema 字符数从 `12,709` 降至 `5,942`（每轮再省约 `2,192` tokens / −52.9%），同时已关闭模块的 Prompt 前缀自动置空。

**数据安全与可观测性加固**
- `src/memory/store.ts`：`writeTextAtomic` 补齐 `fsyncSync` 落盘刷新；`loadEntries` 遇到损坏截断行时自动按版本去重另存 `entries.jsonl.corrupt-<timestamp>` 保留故障现场。
- `src/memory/inject.ts`：新增只读预算报告函数 `formatMemoryBlockRichWithBudget`，返回 `{ text, chars, tokens, kept, dropped, maxChars }` 供面板与诊断展示，不改变原有注入正文。

**固定中文口语召回评测门禁**
- 补齐 `test/` 测试目录：新增 `test/fixtures/recall-eval.json`（合成中文口语评测集，零私人数据）、`test/recall-eval.test.mjs`（双阈值回归门禁）与 `test/v050-upgrades.test.mjs`。

**Coo 商店门面完善**
- 新增由真源码自动提取的 `describe.json`、定制星空游鱼图标 `icon.svg` 与中英双语 `cortico.locales`，展示名升级为「鱼脑记忆 · 本地长期记忆与 3D 星图」。

## 0.4.0 — 2026-11-30

这是一次面向**数据可靠性、召回精度、运行稳健性与可视化配置**的全面升级，整体 Token 与后台 API 消耗与 `0.3.1` 持平（部分后台并发更克制）：

**防丢失与事务存储**
- 新增写入事务与端口（`txn.ts`、`write-port.ts`）、账本（`ledger.ts`）以及完整的备份与恢复包体系（`backup.ts`、`restore.ts`、`recovery-package.ts`、`mirror.ts`、`file-set.ts`）。
- 退出/重启前强制冲刷待写归档队列，不再因重启丢失最后 2 分钟对话。
- 新增冷归档管理模块（`cold-archive.ts`）与 L2A/L2B 维护及回执校验（`l2a-maintenance.ts`、`l2b-maintenance.ts`）。

**召回精度与延迟优化**
- 新增冷召回高频停用词过滤（`coldrecall.ts`），拦截常见口语泛词误触发冷库 gzip 解压，显著降低无效磁盘 I/O 与回想超时。
- 新增 `props.scopeStrict` 假场子严格过滤与 `privacy` 单一真源开关，防止日结/模板脏数据挤占有效召回预算。
- 新增默认关闭的只读影子召回框架（`shadow.ts`，默认 `enabled: false`，0 额外消耗）。

**后台审查与生命周期稳健性**
- 新增入库审查失败暂存队列与隔离区（`judgequeue.ts`、`judge-reject.ts`），默认审查并发由 `3` 降为 `1`（批大小保持 `20`），避免瞬时限流。
- 统一收口 `world.ts` 内部定时器至 `ownedInterval` / `ownedTimeout` 并引入 `timerEpoch`，退出时一键清零无泄漏。

**面板与配置体验**
- 补齐守夜（`watch`）与身份（`identity`）面板配置项，新增独立可视化设置面板（`dist/fishbrain-settings.js` / `.css`）与状态面板。
- 3D 星图新增后台标签页自动暂停刷新（`!document.hidden`），更省本机 CPU/GPU。

## 0.3.1 — 2026-11-04

修两处「新装用户」必踩的坑（有人在 0.3.0 上装完发现记不进东西）：

- **识海 journal 不存在时直接拒写**：`openShihaiStore()` 见不到 `shihai/profiles/default/journal.jsonl` 就返回 null，
  于是所有 `fish_note action=remember` 都回「store 为空」。现在缺目录就建、缺 journal 就建空文件。
- **新库没有原话可挂出处 → 一律拒写**：空库时挂不上 `sourceEntryId` 是必然的，
  现在空库（entries 为 0）自动按「无出处」记下，并在回执里说明原因；库里有原话后仍按原规矩要求带出处。
- 体检误报：空库不再报「归档在动 = 坏了」「冷库完整 = 要看一眼」，文案也不再让人去找没随包发布的脚本。
- `kind` 非法时的报错改成列出五个合法值（qinli/laili/renshi/zhishi/renwu）。

## 0.3.0 —— 2026-11-04

第一条公开发布。相对本机早期内部版本（0.2.x）的变化：

**记忆**
- 记忆单元改为「以她自己那句话为锚」：锚点 + 前后各 3 句上下文，≤600 字打包成一条。
- 新增别名钩子：写记忆时带 `ask`（1~3 个说法），查询先查钩子，命中直接端出正文。
- 新增「原话直查」：整句包含即置顶命中（10/10）；2~3 字短词单独走一遍子串直查。
- 修掉「查询原文被当成回声整条丢弃」的老问题（`stripEchoHits` 现在只在往上下文注入时启用）。
- 查不到时明说「库里没有对齐的」，不再返回凑数条目（下沉老库回捞要求 ≥0.55 才认）。

**工具面**
- 46 个独立工具 → 8 个动作化工具（43 个动作）：省 4,011 token/次（−42.8%），43 个动作逐个真入口验过，0 失败。
- 新增 `fish_check.presence`（主人键鼠空闲）、`fish_check.watch`（守夜：她不在时攒高价值事件，够了才叫醒）、`fish_memory.image`（图片指纹，认得出发过的同一张图）。

**数据与可移植性**
- 身份表 `identity`：QQ 号、昵称、星邮/B 站 id 全部走配置，源码里不再写死任何人。
- 本机绝对路径全部改成模块相对 / 环境变量 / 现算，包可以装在任何目录。
- 新增 `import-memory`：把旧记忆目录按行解析、去重、备份后导入，`--dry-run` 可先看统计。
- 发版脚本内置隐私扫描：命中真实姓名 / QQ 号 / 本机路径就拒绝出包。

**面板**
- 新增 `/panel` 现状页（功能进度、数据总览、最近事件，全部实时读本机文件）与 3D 星图入口。
