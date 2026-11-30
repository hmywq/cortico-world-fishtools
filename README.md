<div align="center">

# 🐟 鱼脑记忆 · FishBrain (`cortico-world-fishtools`)

**纯本地、零向量模型的 Coo（Coopanion）长期记忆与 3D 星图世界**

*她说过的话，按她自己的说法存起来；以后用她自己的说法就能翻回来。*

[![Version](https://img.shields.io/badge/version-0.4.1-6C5CE7?style=flat-square)](./CHANGELOG.md)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Embedding](https://img.shields.io/badge/embedding-0%20models-00B894?style=flat-square)](#设计取舍为什么不用向量)
[![Local First](https://img.shields.io/badge/privacy-100%25%20local-0984E3?style=flat-square)](#数据存储与隐私)
[![License: MIT](https://img.shields.io/badge/license-MIT-FDCB6E?style=flat-square)](./LICENSE)

[核心亮点](#-核心亮点) · [工作原理](#-工作原理) · [快速安装](#-三步快速安装) · [工具清单](#-工具与动作一览) · [Token 实测](#-token-与性能实测) · [常见问题](#-常见问题) · [English](#-english)

</div>

---

## ✨ 核心亮点

| 维度 | 鱼脑的做法 | 带来的直接体验 |
| :--- | :--- | :--- |
| 🪶 **零模型 · 零依赖** | 不需要向量模型、不需要 Ollama、不联网 | 只要 `Node >= 22`，装上即用，查记忆 **0 额外 Token** |
| 🎯 **原话为锚 · 不瞎凑数** | 以「她自己说的话」为锚点，前后各带 3 句上下文（≤600 字） | 原话直查命中率 **10/10**，查不到就明说没记过，绝不胡编 |
| 🧩 **8 工具 · 43 动作** | 刻意把 46 个碎片工具压缩合并为 8 个动作化工具 | 每次请求直接省 **4,011 tokens（−42.8%）** |
| 🛡️ **事务写盘 · 永不丢记忆** | `v0.4.0` 新增事务账本、失败队列、冷归档与自动备份恢复 | 重启前自动冲刷待写队列，不怕断电、重启丢最后几句话 |
| 🌌 **实时面板 + 3D 星图** | 内置现状面板 `/panel`、独立设置面板与 3D 记忆星图 | 记忆条数、运行状态、守夜/身份配置全部可视化管理 |

> [!TIP]
> **v0.4.1 重点升级**：新增 **`preset: "lean"` 纯记忆精简模式**（按模块动态下发工具与前缀，只留核心 3 工具即可再省 **52.9%** 工具定义 Token，老用户默认全开零破坏）、原子写补齐 `fsync` + 损坏文件自动留存 `.corrupt-*` 现场、显式注入预算报告，以及固定中文口语召回回归评测门禁（`test/`）。

---

## 🧠 工作原理

```mermaid
flowchart LR
    A["💬 对话发生"] --> B["📝 记忆打包<br/>她的话 + 前后各3句 ≤600字"]
    B --> C["🔒 事务落盘 & 账本<br/>entries.jsonl + 别名钩子(ask)"]
    C --> D["❄️ 14天热窗自动下沉<br/>冷归档压缩存储"]

    Q["🔍 触发回忆 / 查询"] --> R1["1️⃣ 别名钩子 & 原话直查"]
    R1 -->|命中| HIT["✅ 直接端出原话与出处"]
    R1 -->|未命中| R2["2️⃣ 关键词 + 场子隔离检索"]
    R2 -->|仍需深挖 & 非停用词| R3["3️⃣ 冷库按需解压回捞"]
    R2 -->|命中| HIT
    R3 -->|命中| HIT
    R3 -->|无匹配| MISS["🚫 明说没记过（绝不凑数）"]
```

### 为什么写记忆要带 `ask`？
`ask` = **「以后我会怎么问这件事」**（1～3 个口语说法，每个 2～20 字）。  
光把话存下来不够，还得记住未来会用什么说法去找它。写入时 `ask` 会同步登记进「记忆钩子目录」；查询时先查钩子，命中直接端出正文——不靠向量打分碰运气。

---

## ⚡ 三步快速安装

> **前提**：已安装 Coo（Coopanion）且 WebUI 可正常打开，本机 `Node >= 22`。无需 Ollama、无需任何 Embedding 模型或额外 API Key。

### 第 1 步：安装扩展包
打开 Coo WebUI → **「扩展」**页 → 按包名安装：

```text
cortico-world-fishtools
```

<details>
<summary>或者使用本地目录安装</summary>

在 `data/extensions/package.json` 的 `dependencies` 中添加：

```json
"cortico-world-fishtools": "file:<你的解压路径>"
```

</details>

### 第 2 步：配置身份表（`identity`）——支持可视化填表，30 秒搞定

装完重启一次 Coo 后，直接打开 **WebUI → 扩展 → 鱼脑记忆 → 设置面板**，在「身份（identity）」卡片里填入机器人 QQ/昵称和主人 QQ/昵称并保存即可，**无需手敲 JSON**！

<details>
<summary>进阶方式：手动编辑 <code>data/home/companion/config.json</code></summary>

```json
{
  "worlds": {
    "fishtools": {
      "enabled": true,
      "memory": {
        "dir": "<可选：自定义记忆目录，不填默认使用 workspace/memory>"
      },
      "identity": {
        "selfQQ": "机器人自己的 QQ 号",
        "selfNames": ["她在各平台可能出现的昵称/群名片"],
        "ownerQQ": "主人的 QQ 号",
        "ownerNames": ["主人在各平台的昵称"],
        "starpost": "（可选）星邮账号 id",
        "bilibili": "（可选）B 站账号 id"
      }
    }
  }
}
```

</details>

> [!IMPORTANT]
> **身份表（`identity`）是最关键的一步！**  
> 鱼脑按「谁说的」来切分记忆归属：**宁可不认，也不乱认**。`selfQQ` / `selfNames` 漏填会导致她自己的话被当成路人；`ownerQQ` / `ownerNames` 漏填会导致主人的话无法正确归属。

### 第 3 步：重启 Coo 并确认启动

重启后在 `core.log` 中看到以下日志即代表运行成功：

```text
[鱼脑·星图] http://127.0.0.1:17789/ 已起
World 已启动: fishtools
```

---

## 🧪 第一次自检（4 条命令验真）

按顺序调用以下 4 个工具动作，全部通过即安装无误：

```jsonc
// 1. 体检并核对已识别的身份表
{"name": "fish_check", "args": {"action": "health"}}

// 2. 写入一条带 ask 钩子的测试记忆
{"name": "fish_note", "args": {
  "action": "remember",
  "gist": "这是一条测试记忆",
  "ask": ["测试", "这条还在吗"]
}}

// 3. 用口语别名翻回刚才的记忆
{"name": "fish_memory", "args": {"action": "query", "query": "这条还在吗"}}

// 4. 读取时间线
{"name": "fish_memory", "args": {"action": "timeline"}}
```

---

## 🛠️ 工具与动作一览

全世界刻意收口为 **8 个工具、43 个动作**，全部经真实入口逐条验证通过：

| 工具 | 包含动作 | 核心职责 |
| :--- | :--- | :--- |
| `fish_memory` | `query` `recall` `timeline` `origin` `meaning` `events` `image` | 查记忆、翻时间线、追出处、以图认图 |
| `fish_note` | `remember` `learn` `annotate` `link` `alias` `rules` `flow` | 写识海、记学习、挂指针、挂别名、收规矩 |
| `fish_check` | `check` `health` `perceive` `self` `now` `presence` `watch` | 发言前自查、体检、感知、看钟、看主人在不在、守夜 |
| `fish_want` | `want` `goal` | 意愿与长期目标 |
| `fish_sticker` | `pick` `stats` `tag` `view` `keep` | 表情包挑选、打标与统计 |
| `fish_sticker_view` | `list` `next` `view` | 查看表情包原图（独立保留以返回图片） |
| `fish_shihai` | `mood` `guard` `link` `mend` `draft` `seen` `experience` `affinity` | 识海管理、心情状态与好感度 |
| `fish_life` | `life_now` `life_set` `life_event` `together_recall` `together_note` `together_thread` `together_resolve` | 作息节律、共同经历与未完话头 |

---

## 🌌 可视化面板与 3D 星图

装好后在 WebUI 世界卡片中可直接进入（端口由 `worlds.fishtools.starPort` 控制，默认 `17789`）：

- **鱼脑现状面板** `http://127.0.0.1:17789/panel`：实时读取本机文件，展示功能进度、数据总览与最近事件，零估算；
- **3D 记忆星图** `http://127.0.0.1:17789/`：交互式 3D 记忆库可视化，切后台标签页自动休眠刷新，不白占显卡；
- **独立设置面板**：`v0.4.0` 新增可视化配置页，支持直接配置守夜（`watch`）、身份（`identity`）与召回参数。

---

## 📊 Token 与性能实测

| 指标项 | 实测数值 | 说明 |
| :--- | :--- | :--- |
| 8 个动作化工具定义 | **5,358 tokens** | 相比 46 个独立工具（9,369 tokens）**每轮省 4,011 tokens（−42.8%）** |
| 每轮自动注入上限 | **≤ 1,200 字符** | 约 560～750 tokens，与 v0.3.1 持平，绝不无限膨胀 |
| 每次主动查询记忆 | **0 tokens** | 纯本地检索，不调任何大模型或 Embedding API |
| 后台入库审查并发 | **1（批大小 20）** | `v0.4.0` 由并发 3 降为 1，失败进暂存队列，避免触发 API 限流 |

---

## 📚 进阶指南与设计取舍

<details>
<summary><b>📥 如何导入旧聊天记录 / 历史记忆？</b></summary>

鱼脑直接兼容 Coo 官方的按日 `.md` 目录结构（`workspace/memory/<YYYY-MM-DD>/*.md`，如 `时间线.md`、`桌宠-local.md`、`群-xxx.md`、`私聊-xxx.md`）。

- **最近 3 天**：把整个日期目录放进 `workspace/memory/`，重启自动扫描；
- **更早的历史记录**：用内置命令行一键导入（自动去重、写库前自动备份、不改原 `.md` 文件）：

```bash
# 先试跑看统计，不写库
npx cortico-world-fishtools import-memory --dir "<你的 workspace/memory 路径>" --dry-run

# 确认无误后正式导入
npx cortico-world-fishtools import-memory --dir "<你的 workspace/memory 路径>"
```

*实测吞吐：14 天 / 103 个 Markdown / 45,083 非空行 → 解析入库 19,736 条，自动生成 `导入报告-<日期>.md`。*

</details>

<details>
<summary id="设计取舍为什么不用向量"><b>🧭 设计取舍：为什么不用向量检索？</b></summary>

我们在真实中文口语对话上完整实测过向量方案：
1. **换个说法一样捞不准**：10 道口语改写题，纯向量 Top-3 仅命中 **1/5**；
2. **区分度倒挂**：随机 780 对样本里，无关噪音余弦相似度高达 `0.60～0.74`，真正目标却只有 `0.45～0.61`；
3. **重型依赖成本高**：几百 MB～1 GB 模型常驻内存，对轻量化桌宠负担太重。

因此鱼脑坚定选择 **原话直查（10/10）→ 别名钩子 → 关键词 + 场子隔离 → 查不到直接明说**，轻快、可控、可追溯。

</details>

<details>
<summary id="常见问题"><b>❓ 常见问题（FAQ）</b></summary>

- **Q：装完工具没出现？**  
  在 Coo 的 `core.log` 中搜索 `World 已启动: fishtools`；若未出现，往前翻看 `Cannot find module`（常见于目录只读或依赖未完整安装）。
- **Q：刚记的东西查不到？**  
  写入时务必带上 `ask` 口语别名，或用 `fish_memory({"action":"timeline"})` 按时间直接翻查。
- **Q：macOS / Linux 能用吗？**  
  核心逻辑为纯 TypeScript / Node.js，跨平台可用。仅 `presence`（键鼠空闲）和 `image`（图片感知哈希）依赖 Windows 小工具；在非 Windows 系统上这两个动作会优雅降级提示，其余全部功能不受影响。
- **Q：记忆库会越来越大吗？**  
  支持 14 天热窗口与冷归档压缩，老条目自动下沉；`fish_check({"action":"health"})` 可随时查看活跃与冷归档体量。

</details>

---

## 🔒 数据存储与隐私

- **纯文本本地存储**：所有数据全部落在你本机的 `memory/` 目录（`entries.jsonl`、`shihai/`、`phash.jsonl` 等），可随时备份、迁移或 diff；
- **零遥测 · 不外传**：除 Coo 自身配置的模型接口外，本扩展不发起任何外部网络请求；
- **发版隐私门禁**：发版前强制执行隐私扫描，源码中绝不包含任何真实姓名、QQ 号、API Key 或本机绝对路径。

---

## 🌐 English

**FishTools (`cortico-world-fishtools`)** is a local-first long-term memory and recall world for [Coo (Coopanion)](https://coopanion.app).

- **Zero Embedding Models**: Requires only `Node >= 22`. No Ollama, no model downloads, no extra network calls, and zero extra tokens per memory query.
- **Anchored on Her Own Words**: Packs each of the agent's utterances with ±3 lines of context (≤600 chars) and supports spoken alias hooks (`ask`) for verbatim-first retrieval.
- **8 Tools, 43 Actions**: Deliberately consolidated from 46 tools down to 8, cutting **4,011 tokens (−42.8%)** per request.
- **v0.4.0 Reliability Upgrades**: Transactional writes with ledger/backup/restore, cold-archive stopword filtering to eliminate redundant gzip reads, strict scope filtering, deferred judge queue (`concurrency: 1`), and a standalone settings panel.
- **100% Local & Auditable**: Plain-text JSONL/JSON storage on disk with zero telemetry.

Install `cortico-world-fishtools` from Coo's Extensions page, configure `worlds.fishtools.identity`, and restart Coo.

---

## 📄 许可证

[MIT](./LICENSE) © fish-brain contributors
