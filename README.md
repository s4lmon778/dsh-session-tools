# dsh-session-tools

给 DeepSeek Harness 补三项原生没有的整理操作，全部落在会话/项目的右键菜单里：

| 菜单项 | 做什么 |
|---|---|
| **移动到项目 ▸**（folder 图标） | 把会话挪到另一个 Workspace：改写会话日志头部的 `cwd`、把会话目录搬到目标项目的存储目录、更新 Workspace 注册表归属。会话 ID、标题、全部历史都保留。 |
| **删除会话**（trash 图标，红色） | 二次确认后**真正删除**：停掉这一轮运行、摘除内存中的活会话、删掉 `~/.dsh/sessions/**` 下的会话目录、清掉 Workspace 归属／置顶／归档记录；该会话派生的子智能体会话一并删除。 |
| **重命名工作区**（原生对话框扩展） | 现在同时能改**项目路径**：填新目录后，该项目下的所有会话（含子代理）一起迁移过去，`cwd`、存储目录、注册表账本同步更新，不会掉进「未分组」。 |

## 为什么不是"归档"

Harness 自带的是 `归档会话`——只把会话从侧栏挪进归档筛选，日志与归属都还在。
这两项补的是不可逆的整理操作，所以删除带确认弹窗，移动带项目子菜单（不可能误点）。

## 结构

```
lib/paths.js                 会话日志路径规则（projectKey / encodeSegment）、多帧 zstd 解码、日志头改写
lib/ops.js                   deleteSession / moveSession / retargetWorkspace / listWorkspaces（纯 Host 逻辑，可单测）
lib/index.js                 Cordis Host 插件：/dsh-session-tools/{workspaces,delete,move,workspace-path}
lib/workspace-rename-patch.js 对原生「重命名工作区」对话框的源码补丁（幂等 + 备份 + 开机自愈）
client.js                    浏览器侧：两条会话菜单项、folder/trash 图标、删除确认弹窗
cordis.patch.yml             profile bundle 层，插入 Host 插件行
scripts/patch-workspace-rename.mjs  手动打补丁 / --dry-run 校验
test/                        node --test，覆盖日志改写、多帧 zstd、删除/移动/改路径、菜单与图标注册、补丁锚点
```

## 实现要点

- **归属由会话头部 `cwd` 决定**：Harness 的 Project = 工作目录，Workspace 的
  `sessionIds` 只是账本，读取时还要通过 `candidateMatches`（`session.cwd === workspace.path`）校验。
  所以"移动到项目"必须同时改 `cwd`、搬目录、改账本，只改账本会被下一次校验过滤掉；
  "改项目路径"同理——**先把全体会话搬过去，再写项目路径**，否则 `mutate` 会把成员全部剪掉。
- **日志是多帧 zstd 拼接，且第一帧只能是头部一行**：`session.v<N>.jsonl.zstd` 里每个 append 批次是一帧，
  后端 `readGenerationHeader` 会**单独解压第一帧**并用 `assertZstdHeaderFrame` 要求它「恰好一行」；
  不满足就当损坏文件，`listArtifacts` 直接跳过 → 会话从所有列表里消失（注册表归属还在）。
  所以写回时必须压成 **两帧**：第一帧 = 头部行，第二帧 = 正文。`paths.js` 的 `encodeLog` 负责这件事，
  `hasHeaderFrame` / `repairLogFraming` 用来体检与修复历史文件。
  多帧解码同样要自己扫帧（`node:zlib` 一次性解压只出第一帧）。
- **移动/删除前必须先停下这一轮**：`agents.get(id).cancel()` 后轮询到 idle，再摘除 `sessions.store` 里的活会话、
  关闭持久化写句柄（`sessionPersistence.openHandles`），否则旧句柄会把日志写回去。
- **图标**：通过 `contextMenu.icon` 槽位注册 `session-tools.folder` / `session-tools.trash`，
  组件取自 `@deepseek-ai/dsh-client-ui-primitives`；该包不可用时菜单退化为纯文字。
- **改完让浏览器整页重载**：会话列表、Workspace 树、搜索索引都从磁盘重算，没有增量刷新 API。

## 「重命名」改路径的补丁

原生的重命名对话框只改标题。`lib/workspace-rename-patch.js` 对已安装的
`@deepseek-ai/dsh-client-ui-workspace/lib/client.js` 做四处精确字符串替换：

1. 增加 `renamePathDraft` 状态（初值 = 当前项目路径）；
2. 允许「只改路径、不改名」也能提交；
3. `confirmRename` 在改名前先 `POST /dsh-session-tools/workspace-path`，成功后整页重载；
4. 对话框里插入「项目路径」输入框与迁移提示。

补丁**幂等**（命中标记即跳过）、**先备份**（`client.js.bak-session-tools`）、
**锚点缺失就整体失败**（绝不半途打补丁）。每次 Host 启动会自检一次：官方更新覆盖了
`client.js` 就自动重打（本次启动写入、下次启动生效）。

```bash
npm run patch:workspace          # 手动打补丁
npm run patch:workspace:dry      # 只打印结果并做语法校验，不落盘
```

## 日志帧修复（重要）

早期版本的移动/改路径把整份日志压成**一帧**，后端不接受（第一帧必须是单独一行头部），
结果会话文件在、注册表归属也在，但侧栏里彻底看不见。现已改为两帧写入，并附带体检/修复脚本：

```bash
npm run repair:logs       # 扫描 DSH_HOME/sessions，把不合格的日志重新分帧
npm run repair:logs:dry   # 只报告
```

修复不动内容：解帧 → 原样重压为「头部帧 + 正文帧」，行数与历史完全一致。

## 安装

profile 已接好（`~/.dsh/profiles/desktop`：`package.json` 的 `dsh.profile.bundles` 与 `dependencies` 都加了
`dsh-session-tools`，`node_modules/dsh-session-tools` 指向本目录）。**重启桌面应用后生效**。

手工安装等价于：

```bash
ln -sfn ~/Documents/dsh-session-tools ~/.dsh/profiles/desktop/node_modules/dsh-session-tools
# 再把 "dsh-session-tools" 加进 package.json 的 dsh.profile.bundles 与 dependencies
```

## 验证

```bash
npm test    # 会话日志格式 / 删除 / 移动 / 改项目路径 / 菜单与图标 / 补丁锚点
```

Host 路由可直接探活（App 启动后）：

```bash
curl -s http://127.0.0.1:<端口>/dsh-session-tools/workspaces
```
