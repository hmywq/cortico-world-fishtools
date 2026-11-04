# 鱼脑 · FishTools（cortico-world-fishtools）

> 给 **Coo（Coopanion）** 用的长期记忆与召回世界。
> 以「她自己说过的话」为锚点把对话压成记忆单元；纯本地检索，**不需要向量模型、不需要下载任何模型、不联网**。

一句话版本：**她说过的话，按她自己的说法存起来，以后用她自己的说法就能翻回来。**

---

## 这个包解决什么问题

大多数 Agent 的记忆做法是「聊天记录切碎 → 算向量 → 相似度检索」。真用起来会撞三堵墙：

1. **要下模型**：嵌入模型几百 MB 到 1 GB，还得常驻一个服务；
2. **换个说法就查不到**：口语里「一个字一个意思」和「别写太长」是同一件事，字面相似度算不出来；
3. **查得到但不该说**：群里问到私聊里的事，要么全说、要么全不说。

鱼脑换了个方向：

- **记忆以「她自己那句话」为中心编号**，前后各带三句上下文打包成一个单元（≤600 字）；
- 检索走「原话直查 → 关键词 → 别名钩子」，**不猜、不凑数**，查不到就明说没记过；
- 检索零模型调用、零网络、零额外上下文。

只需要 `node >= 22`。

---

## 它长什么样

一个世界，**8 个工具、43 个动作**（括号里是动作）：

| 工具 | 动作 | 干什么 |
|---|---|---|
| `fish_memory` | `query` `recall` `timeline` `origin` `meaning` `events` `image` | 查记忆、翻时间线、追出处、认图 |
| `fish_note` | `remember` `learn` `annotate` `link` `alias` `rules` `flow` | 记识海、记学习、挂指针、挂别名、收规矩 |
| `fish_check` | `check` `health` `perceive` `self` `now` `presence` `watch` | 发言前自查、体检、感知、看钟、看主人在不在、守夜 |
| `fish_want` | `want` `goal` | 意愿与目标 |
| `fish_sticker` | `pick` `stats` `tag` `view` `keep` | 表情包 |
| `fish_sticker_view` | `list` `next` `view` | 看表情包本体（返回图片，故单独保留） |
| `fish_shihai` | `mood` `guard` `link` `mend` `draft` `seen` `experience` `affinity` | 识海、心情、好感度 |
| `fish_life` | `life_now` `life_set` `life_event` `together_recall` `together_note` `together_thread` `together_resolve` | 作息、一起做过的事、话头 |

> 工具面是**故意压到 8 个**的：动作多、工具少。46 个独立工具时，光工具定义就吃掉 9,369 token/次；压成 8 个动作化工具后是 5,358 —— **省 4,011 token/次（−42.8%）**。43 个动作全部逐条真入口验过，0 失败。

---

## 安装（三步）

前提：已装 Coo（Coopanion），WebUI 能打开。

**1. 装包** —— WebUI →「扩展」页 → 按包名安装：

```
cortico-world-fishtools
```

（也可以本地装：在 `data/extensions/package.json` 的 `dependencies` 里加
`"cortico-world-fishtools": "file:<解压路径>"`。）

**2. 打开世界并填身份** —— 编辑 `data/home/companion/config.json`：

```json
{
  "worlds": {
    "fishtools": {
      "enabled": true,
      "memory": { "dir": "<你的记忆目录，不填则用 workspace/memory>" },
      "identity": {
        "selfQQ": "机器人自己的 QQ 号",
        "selfNames": ["她在各平台可能出现的显示名"],
        "ownerQQ": "主人的 QQ 号",
        "ownerNames": ["主人在各平台的昵称"],
        "starpost": "（可选）星邮里的账号 id",
        "bilibili": "（可选）B 站账号 id"
      }
    }
  }
}
```

**3. 重启 Coo** —— 日志里出现这一行就算起来了：

```
World 已启动: fishtools
```

> **不需要** Ollama、不需要 bge-m3、不需要任何 API key、不需要联网。

---

## 身份表（identity）——最重要的一步

鱼脑靠「谁说的」来分记忆。**不填就谁都不认**（宁可不认，也不乱认）。

| 字段 | 说明 | 填错的后果 |
|---|---|---|
| `selfQQ` | 机器人自己的 QQ 号 | 她自己的话被当成别人 → 以后查不到 |
| `selfNames` | 她的名字/昵称，**包括群里显示的名字** | 同上（早期没存 QQ 号的旧数据尤其依赖这个） |
| `ownerQQ` | 主人的 QQ 号 | 主人的话被算进别人的记忆 |
| `ownerNames` | 主人的名字/昵称 | 同上 |

想确认它认到的是谁：`fish_check({"action":"health"})` 的体检输出会打印当前身份。

---

## 第一次自检（复制粘贴就能跑）

1. 工具在不在：

```jsonc
{"name":"fish_check","args":{"action":"health"}}
```

2. 能不能写（注意 `ask` 是必带项，见下节）：

```jsonc
{"name":"fish_note","args":{
  "action":"remember",
  "gist":"这是一条测试记忆",
  "ask":["测试","这条还在吗"]
}}
```

3. 按别名能不能翻回来（第 2 步会回一个句柄，形如 `#1u4`）：

```jsonc
{"name":"fish_memory","args":{"action":"query","query":"这条还在吗"}}
```

4. 时间线读不读得到：

```jsonc
{"name":"fish_memory","args":{"action":"timeline"}}
```

四条都对，就算装好了。

---

## 为什么写记忆必须带 `ask`

`ask` = **「以后我会怎么问这件事」**，1~3 个说法，每个 2~20 字。

这是本包跟别的记忆世界最不一样的地方：光把话存下来不够，还得知道**以后会用什么说法去找它**。写入时把 `ask` 一起记进「记忆钩子目录」，查询时先查钩子，命中就直接把正文端出来——不靠打分碰运气。

没带 `ask` 不会被拒（只回一条红字提醒），但下次大概率查不回来。

---

## 旧记忆怎么导入

鱼脑吃的是「每天一个 `.md` 流水」的结构（跟官方 Coo 的 `workspace/memory/<YYYY-MM-DD>/*.md` 一致：`时间线.md`、`桌宠-local.md`、`群-xxx.md`、`私聊-xxx.md`）。

**最省事的接法**：把日期目录整个复制进 `workspace/memory/`（要整个目录，别只拷单个文件），重启后它会自动扫最近 3 天。

更早的历史用命令导一次：

```bash
# 先干跑，只看统计，不写库
npx cortico-world-fishtools import-memory --dir "D:/coo/data/home/companion/workspace/memory" --dry-run

# 确认没错再真导（写库前自动备份 entries.jsonl）
npx cortico-world-fishtools import-memory --dir "D:/coo/data/home/companion/workspace/memory"
```

它会：

- 认 5 种常见的流水行写法（`- HH:MM:SS 〔场子〕 **说话人**：正文` 等）；
- 产出 `{id, t, text, region:"episode", tags:["导入"], src:{file,line,speaker,chat}}`；
- 按 id 去重（重复跑不会写两遍）；
- 写库前自动备份，跑完出一份 `导入报告-<日期>.md`；
- **不动你原来的 md 文件**。

实测口径：14 天 / 103 个 md / 45,083 非空行 → 解析出 19,736 条（太短的跳过 161）。

---

## 面板与星图

装好后 WebUI 的世界卡片上会多两条链接：

- `http://127.0.0.1:<端口>/panel` —— **鱼脑现状**：功能进度 12 项 / 数据总览 10 项 / 最近 20 条事件，全部从本机文件实时读，不做估算；
- `http://127.0.0.1:<端口>/` —— **3D 星图**：记忆库可视化。

端口在 `worlds.fishtools.starPort`（默认 `17789`）。

---

## 它占多少上下文（实测）

| 项 | token |
|---|---|
| 8 个工具的定义 | 5,358 |
| 宿主前缀里属于它的那一段 | ≈1,468 |
| 每次问记忆额外消耗 | **0**（纯本地，不调模型） |

对照 46 个独立工具时的 9,369 token，**省 42.8%**。

---

## 设计取舍（为什么这么干）

**1. 为什么不用向量？** 我们真做过，也真测过：

- 线上从未真正执行过（召回路径要 `queryVec`，全仓只有两处传，传的还是写死的固定串）；
- 强行接进去：10 道「换个说法问同一件事」的题，**纯向量 top3 只中 1/5**；
- 随机 780 对相似度里，乱入条目 cos 0.60～0.74、真目标 0.45～0.61，**区分度是反的**；
- 语义补位、句子级索引、IDF、稀有字、小模型改写查询，全试过，最好 1/10。

所以现在走三条硬路：**原话直查（10/10）→ 关键词直查 → 查不到就换问法**。

**2. 为什么以「她的话」为锚？** 因为那才是「她的记忆」。别人的碎话只作为上下文附在她那句话旁边（`〔前〕…〔后〕…`，≤600 字），不单独占一条。

**3. 为什么只有 8 个工具？** 工具数量直接变成每次请求的固定成本；动作合并后模型一次仍调得对。

**4. 为什么查不到就明说？** 宁可说「库里没有对齐的」，也不返回几条不相干的凑数——凑数会让下一轮判断建立在错误前提上。

---

## 数据在哪 / 隐私

- 数据全在你自己的 `memory/` 目录：`entries.jsonl`（记忆单元）、`shihai/`（识海）、`phash.jsonl`（图片指纹）等，都是纯文本，可备份、可删除、可 diff；
- **不联网**：除了 Coo 自己的模型调用，本包不发起任何外部请求；
- 不采集遥测；
- 发版脚本带隐私扫描：包里出现真实姓名 / QQ 号 / 本机绝对路径就**拒绝出包**。

---

## 常见问题

**Q：装完工具没出现？**
在 Coo 的 `core.log` 里搜 `World 已启动: fishtools`；没有就往前翻 `Cannot find module`（常见于把包放在只读位置，或依赖没装全）。

**Q：查不到刚记的东西？**
写的时候带 `ask`；或者用 `fish_memory({"action":"timeline"})` 按时间翻。

**Q：非 Windows 能用吗？**
核心逻辑是纯 JS。只有两个小件用了 Windows 原生调用：`presence`（`tools/idle.ps1` + `tools/idle.dll`，读键鼠空闲）和 `image`（`tools/imghash.ps1`，算图片指纹）。这两件不可用时，对应动作返回一句说明，其它功能不受影响。

**Q：记忆会不会越滚越大？**
会。`fish_memory` 的 `health` 动作会报「活跃 / 下沉」条数；超过软线后老条目自动下沉（默认 14 天热窗口），冷存档可再压缩。

---

## English

**Fish-brain** (`cortico-world-fishtools`) is a long-term memory + recall world for [Coo](https://coopanion.app).

- **Zero embedding model.** No Ollama, no model download, no network. Retrieval is lexical + frequency + time-decay, plus a per-memory "alias hooks" table.
- **Anchored on the agent's own words.** Each memory unit is one of her utterances plus up to three lines of context on each side, packed into ≤600 chars.
- **8 tools, 43 actions.** Merged on purpose: 4,011 fewer tokens per request (−42.8%) than 46 separate tools.
- **Verbatim-first retrieval.** Asking with her exact words hits by construction; paraphrases fall back to keyword search; when nothing matches it says so instead of returning noise.
- **Everything local.** Plain-text JSONL/JSON on disk; no telemetry; a privacy scanner blocks accidental PII in releases.

Install: add `cortico-world-fishtools` in Coo's extension page, set `worlds.fishtools.identity`, restart Coo.

---

## 许可证

MIT。见 [LICENSE](./LICENSE)。
