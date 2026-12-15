# 删除对话并清理文件（dsh-session-delete）

在侧栏会话右键菜单的末尾增加一个红色的 **删除**。**点击后立即删除**，不再弹出确认窗口；删除成功后用一条 toast 告知清理了多少生成文件，失败或部分失败也会通过 toast 说明。

> English summary: adds a danger **Delete** item to the conversation context menu. Clicking it deletes immediately — there is no confirmation dialog. It removes the conversation's log, caches, search-index rows, unreferenced attachments, spill files, workspace accounting, and the workspace files newly created by that conversation. Running work is stopped first. Files that already existed and were only edited are kept.

## 下载与安装

1. 打开 [Releases](https://github.com/mingwei6530/dsh-session-delete/releases/latest)，下载 `dsh-session-delete-1.0.0.zip` 并解压，得到 `dsh-session-delete` 文件夹。
2. 在 DeepSeek Harness 中打开 **插件 → 添加插件**（Plugins → Add plugin），选择解压后的 `dsh-session-delete` 文件夹并安装，确认该插件已启用。
3. 安装后，在侧栏任意对话上右键，菜单最底部会出现红色 **删除**。

也可以直接克隆或下载本仓库，然后在 **插件 → 添加插件** 中选择 `dsh-session-delete` 文件夹。

## 使用

在侧栏的某个会话上右键（或按菜单键 / Shift+F10），点击最底部的 **删除**：

1. 客户端立即调用 Host 的 `delete`（`stopActivity: true`）；不再出现二级窗口。
2. 如果该对话仍有回合、后台任务、子智能体或定时提醒在运行，Host 会先通过既有的 `workspace/session-stop` 通道停止它们，再执行拆除与清理。
3. 完成后显示 toast：`已删除对话“…”并清理 N 个生成文件`；部分文件清理失败时会提示失败项数量，并附带日志路径。
4. 如果删的是当前正在查看的对话，会自动切到同一工作区的下一个会话；没有剩余会话时打开一个新会话。

## 删除范围

- **对话记录**：该会话的持久化日志目录（当前与历史代际），以及沿 `parentSession` 级联的 `subagent` / `side` 子会话；普通分叉仍是独立会话，不会随父会话删除。
- **会话状态**：会话投影缓存（`session_projcache`）、工作区归属（`workspace.json` 的 `sessionIds` / 置顶 / 归档集合）。搜索 SQLite 索引在下一次搜索时按持久化列表自动对账删除。
- **附件**：该对话引用、且**没有其他会话引用**的附件对象；文件附件按「摘要 + 文件名」别名与摘要对象分别判断是否还有引用。
- **临时文件**：`dsh-spill-*` 根目录下的 `session-<hash>` 溢出文件目录。
- **对话生成的 workspace 文件**：
  - 本插件启用后：通过文件工具的 `fs/write-intent`（新建时）以及每轮开始/结束的工作区快照（捕获 shell、脚本等所有途径新建的文件）。
  - 旧对话（插件启用前）：从会话日志重放 `write` / `edit` / `apply_patch` / `str_replace_editor` / `present` 提到的路径，按文件创建时间是否落在该会话的时间窗口内筛选；并扫描会话工作目录，把创建时间落在「会话创建 → 最后一条事件」窗口内的文件作为候选。
  - 只删除**新建**的文件，不删除仅被修改的已有文件。空目录会随文件删除向上清理（不会删除会话根目录本身）。
  - 始终排除：DSH 主目录 `~/.dsh`、本插件目录、`.git`、`node_modules`、符号链接。

## 安全与限制

- **没有二次确认或预览**：点击即永久删除，无法恢复。旧对话（本插件启用之前创建）的生成文件按创建时间窗口推断，可能把同一时间窗口内由其他来源创建的文件算进去，或者漏掉无法从日志/时间窗口确认的文件；请留意 toast 中的清理数量。
- Host 端只接受设备所有者（owner principal）的调用，非所有者会收到明确的拒绝。
- 运行中的工作会先被停止；真实 `会话` 正在运行或正在删除时的并发点击由 Host 的 `session-delete/busy` 拒绝。
- 若某个文件无法删除（被占用、权限不足等），会话仍会被删除，失败项数通过 toast 报告，并附带 `~/.dsh/session-delete/debug.log` 路径与失败详情，便于手动处理。
- 本插件只识别本地执行的文件变更；绑定到远程执行主的工具调用不会被跟踪。
- 会话工作目录之外、由 shell 命令生成的文件无法从旧日志中可靠推断；只有被文件工具或 `present` 明确记录、或位于当前工作目录内才会被识别。
- 附件的请求渲染缓存（`~/.dsh/cache/attachments/request-images`）是按模型路由与尺寸派生的可重建缓存，删除对话时不会逐个清理，后续按需重建。
- 插件状态：`~/.dsh/session-delete/attribution/<sessionId>.json`（每个会话新建文件的归属副表）与 `~/.dsh/session-delete/debug.log`（诊断日志）。

## 实现

- Host（`index.js` + `host/`）：注册 `/session-delete` 的私有 RPC 通道（`plan` / `delete`，UI 直接调用 `delete`），在 `session/event`、`fs/*-intent`、`tools/pre-execute` 上记录归属；通过 Agent Loop 在 Cordis fiber 上注册的 `agentLoop.lifecycle(<id>)` effect 拆除实时 Agent，再清理日志、缓存、附件、溢出文件与生成文件。
- Client（`client.js`）：注册 `contextMenu` 的 `session` 目标动作（`order: 700`，在「归档会话」之后，`danger: true`）与 `contextMenu.icon` 图标；点击直接发起删除，成功后调用 `ctx.sessions.refresh()` 并导航。窗口重新获得焦点时会刷新一次会话列表。
- 不依赖打包步骤；Client 只从共享模块表 `require('react')`。
