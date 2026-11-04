# 鱼脑（FishTools）· 安装与配置

这是给 Coo 用的「鱼脑」世界扩展：把对话写进记忆、按需翻出来、记识海、管表情包。
**默认空身份** —— 装完必须先填 `identity`，否则它不会把任何话认成「你」或「她」。

## 一、装

1. 解压到任意目录，例如 `D:\coo-ext\cortico-world-fishtools`
2. 编辑 Coo 的 `data/extensions/package.json`，在 `dependencies` 里加一行：
   ```json
   "cortico-world-fishtools": "file:D:\\coo-ext\\cortico-world-fishtools"
   ```
3. 在 `data/home/companion/config.json` 的 `worlds` 里加：
   ```json
   "fishtools": { "enabled": true }
   ```
4. 重启 Coo。

## 二、必填：身份表

`worlds.fishtools.identity` —— 谁是她、谁是主人。**不填就谁都不认**（宁可不认也不乱认）：

```json
"identity": {
  "selfQQ":     "机器人自己的 QQ 号",
  "selfNames":  ["她在各平台可能出现的显示名"],
  "ownerQQ":    "主人的 QQ 号",
  "ownerNames": ["主人在各平台的昵称"],
  "starpost":   "星邮（游戏）里的账号 id",
  "bilibili":   "B 站账号 id"
}
```

## 三、可选：记忆目录

默认 `worlds.fishtools.memory.dir` 不填时用 Coo 自己的 `workspace/memory`。
想接自己已有的记忆目录就填绝对路径；目录格式见第四节。

## 四、导入旧记忆（从官方 Coo 搬过来）

官方 Coo 会把每天的事写进 `workspace/memory/<YYYY-MM-DD>/*.md`（`时间线.md`、`桌宠-local.md`、`群-xxx.md`、`私聊-xxx.md`）。
本扩展的入库器**就是这个格式**，所以最省事的做法是：

1. 把那天的日期目录整个复制到 `workspace/memory/` 下（不要只拷单个文件，日期目录要完整）；
2. 启动 Coo，鱼脑会在下一轮自动扫描最近 3 天；
3. 更早的历史用命令导入一次（可先干跑看统计）：
   ```
   node scripts/import-memory.mjs --dir "D:\coo\data\home\companion\workspace\memory" --dry-run
   node scripts/import-memory.mjs --dir "D:\coo\data\home\companion\workspace\memory"
   ```

导入会：按行解析 → 判 region → 去重（同文件同行号只进一次）→ 追加进 `entries.jsonl`（先备份）。
**不会**动你原来的 md 文件。

## 五、检查装好了没

- 面板：Coo 的「World 工具」里应出现 8 个 `fish_*` 工具
- 让她说一句 `fish_check({"action":"health"})`，应回体检结果
- `fish_memory({"action":"query","query":"今天"})` 应能翻到今天的记录

## 六、不需要的东西

- **不需要向量模型**（不需要 Ollama、不需要 bge-m3）：检索走字面 + 别名 + 时间。
- 需要 Windows 自带的 PowerShell（`presence` 用到 `tools/idle.ps1` + `tools/idle.dll`，`image` 用到 `tools/imghash.ps1`）。
  非 Windows 环境这两个动作会被跳过，其余功能不受影响。
