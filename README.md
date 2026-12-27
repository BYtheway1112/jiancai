<div align="center">

<img src="./logo.svg" width="96" height="96" alt="简采 Logo">

<h1>简采</h1>

**面向小红书和抖音的本地素材采集 Chrome 扩展**

在原帖按需选图下载、连同正文与出处收藏进 Eagle、同步飞书多维表格或导出 Excel；<br>
需要批量归档与自然语言 / AI 客户端控制时，可选配本机 Jiancai Bridge 与 MCP。

**稳定版 `v0.8.2`** · 桌面版 Chrome 扩展 · 本地优先 · 无需注册 · GPL-3.0 开源

**[下载 Chrome 扩展 · v0.8.2](https://github.com/BYtheway1112/jiancai/releases/download/v0.8.2/jiancai-chrome-0.8.2.zip)**　·　**[下载本机 Bridge · v0.8.2](https://github.com/BYtheway1112/jiancai/releases/download/v0.8.2/jiancai-bridge-0.8.2.zip)**　·　[源码压缩包 · v0.8.2](https://github.com/BYtheway1112/jiancai/releases/download/v0.8.2/jiancai-source-0.8.2.zip)

[产品导览](#产品导览) · [快速开始](#快速开始) · [核心能力](#核心能力) · [输出与命名](#输出与命名) · [隐私与安全](#隐私与安全) · [v0.8.2 发行版](https://github.com/BYtheway1112/jiancai/releases/tag/v0.8.2)

</div>

![简采选图实演，原帖停在第 3 张，右侧勾选第 1、3、5 张，直接保存到同一目录](./docs/images/selection.webp)

<p align="center"><sub>在原帖中勾选第 1、3、5 张直接保存到同一目录。示例插画来自模拟帖子，工具栏与选图面板为简采实际界面。</sub></p>

## 产品导览

面向小红书与抖音的创作者、策划、研究人员与内容团队：日常在浏览器原帖页即可完成选图下载与多端整理；需要批量视频校验、深度评论归档或 CLI / MCP 控制时，再按需启用本机 **Jiancai Bridge**。

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/images/jiancai-feature-collect.svg" width="100%" alt="原帖选图、下载视频与标题命名示意"><br>
      <strong>原帖选图、下载视频与标题命名</strong><br>
      在作品页单张改名、多选或按「仅未存」筛图，保存原视频并按模板命名入本地目录。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/images/jiancai-feature-organize.svg" width="100%" alt="Eagle、飞书与 Excel 的本地整理工作流示意"><br>
      <strong>Eagle、飞书与 Excel 本地整理</strong><br>
      连同正文与出处收藏进本机 Eagle、按类型分表同步飞书，或直接导出分工作表 Excel。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/images/jiancai-feature-comments.svg" width="100%" alt="评论区提取、默认 JSON/CSV 输出与按需 Markdown 导出示意"><br>
      <strong>评论区提取与按需导出 Markdown</strong><br>
      提取可见评论与回复，默认输出 JSON、CSV 与元数据；Markdown 仅在显式导出时生成。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/images/jiancai-feature-bridge.svg" width="100%" alt="可选本机 Bridge、MCP、任务控制台与失败重试示意"><br>
      <strong>可选本机 Bridge、MCP 与任务控制台</strong><br>
      默认关闭、仅监听 <code>127.0.0.1</code>；配对后支持 23 个 MCP 工具、批量校验与失败重试。
    </td>
  </tr>
</table>

## 两种使用方式

| 维度 | 仅使用 Chrome 扩展（默认） | Chrome 扩展 + 本机 Bridge / MCP（可选） |
| --- | --- | --- |
| **适用场景** | 日常挑图存图、下视频、收藏 Eagle、同步飞书、导出主页/合集 Excel | Excel 视频批量验收、深度评论归档与离线筛选、主页/合集清单发现、按需导出 Obsidian 或 AI 客户端调用 |
| **运行环境** | 仅需桌面版 Chrome | 需 Node.js `>= 22.14.0`（推荐安装 FFmpeg / FFprobe） |
| **使用入口** | 作品页工具栏、图片悬停按钮、快捷键、扩展弹窗 | 本地终端 CLI、stdio MCP 客户端（自然语言或工具调用） |
| **启用状态** | 安装扩展后即可使用 | 默认关闭，需主动启动服务、授权目录并在弹窗中完成本机配对 |

> 完整配置项、23 个 MCP 工具清单与目录授权说明见 [Bridge 与 MCP 使用指南](./bridge/README.md)。

## 核心能力

| 能力 | 触发方式 | 输出结果 |
| --- | --- | --- |
| **图片选择下载** | 作品页 **下载**、图片悬停按钮，或 `Alt+Shift+J` / `Alt+Shift+M` | 单张改名、缩略图多选、**仅未存**筛选或整组保存为 JPG/PNG；支持选定本机目录与后台队列 |
| **视频下载与校验** | 作品页 **下载**；或 Bridge `jiancai download` / MCP `download_video` | 扩展直接经 Chrome 下载视频；Bridge 支持单条与 Excel 批量下载、失败回退已配对浏览器补链、FFprobe/FFmpeg 校验与 SHA-256 落盘 |
| **标题命名与重名处理** | 扩展 **下载任务与偏好**；或 Bridge `save_archive_rule` / `preview_archive_rule` | 扩展图片默认 `{title}_{index}`，支持跨帖流水号与多种重名策略；Bridge 视频优先以帖子标题命名，缺失回退 `<平台>-<作品ID>` |
| **导入 Eagle（可选）** | 弹窗连接本机 Eagle 后，点 **Eagle** 或 `Alt+Shift+E` | 将选中的图片或视频连同标题、原始正文、作者、话题标签与原帖链接导入指定文件夹；已存默认复用，支持 **再收藏一份** |
| **同步飞书（可选）** | 配置飞书应用与目标表后，点 **飞书** / `Alt+Shift+S`，或 MCP `sync_comments_feishu` | 按平台与图文/视频分表写入作品信息、互动数据与可选附件（单文件 ≤ 20 MB，超限保留链接）；评论同步仅显式触发 |
| **本地采集库与 Excel** | 弹窗 **我的采集库 → 导出 Excel**，或抖音合集 **导出合集 Excel** | 按「小红书视频 / 小红书图文 / 抖音视频 / 抖音图文」分工作表导出 `.xlsx`，保留正文、来源链接与采集时间 |
| **评论区提取与筛选** | 作品页 **更多 → 导出评论**；或 Bridge `jiancai comments` / MCP `extract_comments`、`resume_comments`、`filter_comments`、`inspect_comment_links` | Bridge 端提取可见评论与可选回复，默认输出 JSON、CSV 与 `*-元数据.json`（不自动生成 Markdown）；支持离线筛选、验证后续抓及去参链接与话题识别（不下评论媒体） |
| **主页与合集发现** | 主页 **采集主页作品**、抖音合集 **更多 → 采集合集到飞书 / 导出合集 Excel**；或 MCP `discover_archive_manifest` / `create_archive_manifest` | 扩展端支持按数量、已加载或公开范围采集主页与抖音合集；Bridge 端按数量、日期、关键词、类型生成可续跑 JSON/JSONL 清单（仅发现，不自动下载） |
| **本机任务与 MCP** | Bridge CLI（`status` / `tasks` / `queue` / `task` / `resume` / `retry` / `report` / `cancel`）或 MCP（23 个受控工具） | 任务持久化在本机数据库，支持只读预检、断点续跑、失败重试、统一任务台（`task_console`）与中文意图解析（`parse_archive_intent`） |

## 快速开始

### 1. 安装 Chrome 扩展（v0.8.2）

1. 下载稳定版安装包 **[jiancai-chrome-0.8.2.zip](https://github.com/BYtheway1112/jiancai/releases/download/v0.8.2/jiancai-chrome-0.8.2.zip)**（GitHub 自动生成的 `Source code` 压缩包需要先构建，普通用户请直接下载此扩展包）。
2. 将压缩包解压到本地固定文件夹（例如 `简采-Chrome`），确认根目录内包含 `manifest.json`。
3. 在 Chrome 打开 `chrome://extensions/`，开启右上角 **开发者模式**，点击 **加载已解压的扩展程序**，选中刚才解压的文件夹。
4. 刷新已打开的小红书或抖音作品页。页面左上角出现 **下载、飞书、Eagle、更多** 即可开始使用。点击浏览器工具栏的简采图标，可按需开关各个入口。

**更新扩展**：等待下载队列完成后，用新版文件覆盖原加载目录，在 `chrome://extensions/` 点击 **重新加载** 并刷新作品页。请保留原扩展直接覆盖，避免卸载导致本机配置与采集列表丢失。

### 2. 按需启用本机 Bridge 与 MCP（可选）

仅在需要 CLI、MCP、Excel 批量视频归档或评论区本地结构化归档时安装。

1. 确认本机已安装 **Node.js `>= 22.14.0`**；建议同时安装 **FFmpeg / FFprobe** 并加入系统 `PATH`（缺失时归档视频会被标记为 `unverified`）。
2. 下载已编译运行包 **[jiancai-bridge-0.8.2.zip](https://github.com/BYtheway1112/jiancai/releases/download/v0.8.2/jiancai-bridge-0.8.2.zip)** 并解压，安装运行依赖（无需重新编译）：

```bash
cd jiancai-bridge-0.8.2
npm ci
node dist/cli/index.js --help
```

> 若在源码仓库的 `bridge` 目录使用，可运行 `npm ci && npm run build`，并按需运行 `npm link` 注册全局 `jiancai` 命令。

3. 在 `~/.jiancai/config.json`（或环境变量 `JIANCAI_HOME` 指定的专用配置目录）中显式授权可读取的 `inputs` 目录与可写入的 `outputs` 别名（采用默认拒绝策略，配置模板见 [./bridge/README.md](./bridge/README.md)）。
4. 启动本机服务并与扩展配对：

```bash
# 终端 1：前台启动本机服务（默认监听 127.0.0.1:41736）
jiancai start

# 终端 2：生成配对端口与密钥（仅在本地终端显示）
jiancai pair
```

打开浏览器中的简采弹窗，展开 **本机归档**，填入终端输出的端口与密钥并点击 **连接本机服务**。需要接入支持 stdio MCP 的客户端时，按 [Bridge 与 MCP 使用指南](./bridge/README.md) 配置 `node <bridge-dir>/dist/cli/index.js mcp`。

## 典型工作流

### 单条作品：选图、收藏或单条视频归档

- **扩展内操作**：在作品页翻到目标图片点 **下载**，改名回车直接保存到所选目录；切换到 **多选** 勾选多张，或点 **仅未存** 选中本机尚未下载的图片。点击 **Eagle** 连同正文和出处入库；点击 **飞书** 同步到默认表。
- **Bridge CLI 下载并校验单条视频**：

```bash
jiancai download "<小红书或抖音作品链接>" --output single
```

### 评论区：提取、筛选与按需导出

- **扩展内操作**：在作品页点击 **更多 → 导出评论**。
- **Bridge CLI 提取评论**（默认保存 JSON、CSV 与 `*-元数据.json`）：

```bash
jiancai comments "<小红书或抖音作品链接>" --limit 200 --output default
```

- **MCP 进阶处理**：可在客户端用自然语言或工具依次执行 `extract_comments`（提取）、`resume_comments`（人工完成平台验证后合并去重续抓）、`filter_comments`（离线筛选）、`inspect_comment_links`（提取去参链接与话题），并在确有需要时显式调用 `export_obsidian` 或 `sync_comments_feishu`。

### 主页、合集与 Excel 批量归档

- **扩展内操作**：在博主主页点击 **采集主页作品**（默认 20 条，可指定数量、仅采集当前已加载或采集全部公开可访问作品，支持保存到本地列表或同时同步飞书）；在抖音合集作品页点 **更多 → 采集合集到飞书**（自动写入「所属合集」）或 **导出合集 Excel**。
- **Bridge 批量归档 Excel 视频表**（只读取 `小红书视频` 和 `抖音视频` 工作表，先预检再执行）：

```bash
# 只读预检：检查表头、行数、唯一作品数、可复用文件、目录权限与空间
jiancai archive --input "示例.xlsx" --dry-run

# 提交批量归档任务
jiancai archive --input "示例.xlsx" --sheets "小红书视频,抖音视频" --output default
```

- **MCP 发现清单**：调用 `discover_archive_manifest` 打开创作者主页、抖音合集或系列页，按数量、时间、关键词或内容类型筛选并生成可续跑 JSON/JSONL 清单；发现阶段不会自动触发下载。

### 本地任务控制台与断点续跑

Bridge 任务状态保存在本机，关闭终端或 MCP 客户端后仍可随时查看进度、恢复或重试：

```bash
# 查看服务、扩展连接、依赖工具与最近任务
jiancai status --json

# 查看运行中任务与当前队列
jiancai tasks --state running --json
jiancai queue --json

# 查看单个任务进度、恢复未验收项、重试可恢复失败项或查看分页报告
jiancai task <任务ID> --json
jiancai resume <任务ID> --filter unverified
jiancai retry <任务ID>
jiancai report <任务ID> --offset 0 --limit 20

# 安全取消未完成任务
jiancai cancel <任务ID> --reason "用户停止"
```

在 MCP 客户端中，也可通过 `task_console` 集中检索和查看本机任务状态。

<details>
<summary><strong>扩展常用设置：命名模板、快捷键、飞书分表与常见问题</strong></summary>

#### 命名模板与快捷保存

在扩展弹窗进入 **下载任务与偏好**：
- 图片默认模板为 `{title}_{index}`（`{index}` 为原帖三位序号），可组合 `{author}`、`{platform}`、`{date}`、`{time}`、`{id}`、`{prefix}`、`{seq}`。选择 **前缀_流水号** 并设置前缀（如 `海报`），即使跨帖收集也会连续排为 `海报_0001.png`、`海报_0002.png`。
- 选定保存目录后，重名策略除默认 **自动重命名**（追加 ` (1)`、` (2)`）外，还可切换为 **跳过已存在** 或 **每次询问**；多选与整组保存是否创建作品子目录可分别开关。
- 开启 **快捷保存** 后，点击 **下载** 直接保存当前图；需要临时改名可从 **更多 → 打开下载面板** 进入。

#### 默认快捷键（可在下载任务与偏好中修改或留空禁用）

| 默认快捷键（macOS 用 `Option` 代替 `Alt`） | 对应操作 |
| --- | --- |
| `Alt + Shift + J` | 保存当前图片或下载视频 |
| `Alt + Shift + M` | 打开选图面板 |
| `Alt + Shift + E` | 导入当前素材到 Eagle |
| `Alt + Shift + S` | 同步当前作品到飞书 |

#### 连接飞书多维表格（可选）

1. 在 [飞书开放平台](https://open.feishu.cn/app) 创建自建应用，开通多维表格读写权限，按需开通素材上传权限，并授予应用目标多维表格的编辑权限。
2. 在简采 **飞书设置** 保存 `App ID` 与 `App Secret`，选择平台及作品类型，粘贴多维表格链接并点击 **读取数据表**。
3. 简采会自动补齐缺失字段并匹配同名列；需要保留给人工填写的列请设为 **不写入**。每个平台的图文与视频分别对应不同数据表，混合采集主页时请放在同一多维表格中。重复同步会更新采集字段，保留未映射的人工列。
4. 单个附件超过 **20 MB** 或无法确认大小时会跳过上传并保留链接；仅需文本与链接时可在弹窗关闭 **同时保存图片与视频**。

#### 常见使用问答

- **图片保存中可以关闭作品页吗？** 图片加入后台队列后即可关闭作品页，但请保持 Chrome 运行（退出浏览器或重载扩展会清空队列）。采集主页和同步抖音合集期间需保留原页面。
- **为什么会保留一个后台设置标签页？** 选择固定图片保存目录后，扩展会保留一个设置标签页以维持目录的临时写入授权。
- **删掉本地文件后为什么还显示已下载？** 扩展仅在本机记录最近更新的最多 1,000 个作品的操作状态，不监控后续的移动或删除。

</details>

## 输出与命名

### 保存位置与目录结构

- **扩展图片下载**：写入你选定的本地目录（未选定时使用 Chrome 默认下载目录）。单张下载直接写入目录；多选默认直接写入、整组默认建立作品子目录，均可在偏好中调整。
- **扩展视频下载**：由 Chrome 保存至浏览器默认下载位置。
- **Bridge 视频归档**：严格写入 `config.json` 中显式授权的 `outputs` 别名目录。Excel 批次独占一个输出目录；单条视频在所选别名下的 `单条任务/` 中为每个作品建立独立子目录。每个归档目录内包含 `视频/<平台>/`、`manifest.jsonl`、`归档索引.xlsx`（写入失败时回退 UTF-8 BOM `归档索引.csv`）与 `失败清单.csv`。
- **Bridge 评论与清单**：评论文件保存在所选输出别名的 `评论区/` 子目录；发现清单保存在 `归档清单/` 子目录。

### 文件命名规则

- **扩展图片**：遵循你设置的模板（默认 `{title}_{index}`），保存为 JPG 或 PNG，自动清理非法路径字符，重名默认追加 ` (1)`、` (2)`。
- **Bridge 视频**：文件保存在 `视频/<平台>/<标题>.<扩展名>`，优先使用帖子标题；标题缺失时回退为 `<平台>-<作品ID>.<扩展名>`；重名时自动追加 `_2`、`_3`，采用原子落盘且不覆盖已有文件。

### JSON / CSV / Markdown 的生成边界

| 操作 | 默认生成文件 | 是否自动生成 Markdown / 写 Obsidian | 是否自动同步飞书 |
| --- | --- | --- | --- |
| 扩展视频 / 图片下载 | 本地视频或 JPG/PNG 图片 | 否 | 否 |
| Bridge 视频下载（`download_video` / `archive_excel`） | 视频文件、`manifest.jsonl`、`归档索引.xlsx`（或 `.csv`）、`失败清单.csv` | **否** | **否** |
| Bridge 评论提取 / 离线筛选（`extract_comments` / `resume_comments` / `filter_comments`） | JSON、CSV（提取时附 `*-元数据.json`） | **否** | **否** |
| 显式导出 Obsidian（`export_obsidian`） | 单个 `.md` 笔记 | **是**（仅写入 `config.json` 显式授权的输出别名，不扫描整个知识库） | 否 |
| 显式识别评论链接（`inspect_comment_links`） | 评论目录内 `*-链接.json` / `.csv` / `.md`（去查询参数，不下载评论媒体） | 仅生成本地链接报告，不写入 Obsidian | 否 |
| 显式同步评论到飞书（`sync_comments_feishu`） | 写入已配置的飞书目标表 | 否 | **是** |

## 隐私与安全

简采采用本地优先设计，没有开发者自建中转服务器、广告、统计 SDK 或账号系统。

- **本机回环与不交 Cookie**：Bridge 默认关闭，仅监听本机回环地址 `127.0.0.1`（默认端口 `41736`），本机命令通信走本地 IPC（macOS/Linux 使用 Unix Socket，Windows 使用按配置目录派生的命名管道）。配对后通过双向 HMAC-SHA256 挑战认证并固定绑定首个通过校验的 Chrome 扩展来源。扩展仅在任务需要时通过后台标签页返回媒体候选、元数据和视频字节，**不会向 Bridge 导出浏览器 Cookie**。
- **默认拒绝与敏感信息脱敏**：Bridge 仅允许读写 `config.json` 中显式授权的目录，并拒绝符号链接逃逸。签名直链与入口参数仅在任务执行期内按需使用，不写入 `manifest.jsonl`、SQLite 明文、日志或归档报告。
- **飞书与 Eagle 均为主动配置的可选能力**：
  - 飞书 `App ID` 与 `App Secret` 仅保存在本机扩展存储中，不会注入小红书或抖音网页；请求仅发往 `https://open.feishu.cn` 并拒绝重定向。
  - Eagle 仅连接固定本机地址 `http://127.0.0.1:41595` 并拒绝 API 重定向。由于 Eagle 当前不提供扩展侧认证握手，且视频由 Eagle 桌面端拉取，请只在可信的本机环境中使用。
- **随时可停用与撤销**：可在扩展弹窗关闭任意入口、停止批量任务、断开本机归档，并在本地终端执行 `jiancai unpair` 撤销配对密钥、`jiancai stop` 停止服务。

详见 [简体中文隐私政策](./PRIVACY.CN.md) 与 [English Privacy Summary](./PRIVACY.md)。

## 限制与平台行为

- **支持范围**：当前仅支持**小红书**与**抖音**，不支持其他平台，不提供云端批量下载，也不包含字幕提取、OCR、语音转写或视觉内容理解。
- **登录、验证与可访问性**：采集、补链、评论提取与主页/合集发现均受当前浏览器登录状态、人机验证、账号权限及作品是否仍公开可访问的影响。简采不绕过登录验证或平台风控；遇到验证码或风控暂停时，请在浏览器按平台提示处理后再恢复任务。
- **媒体候选与画质**：可获取的图片和视频取决于平台当前返回结果。小红书视频会优先避开已知分离式音视频轨道和疑似水印版本，但不会裁剪画面或处理创作者自行添加的水印；若仅找到疑似水印版本会先提示再由你决定。
- **合规边界**：第三方平台的服务条款与隐私政策仍然适用，请仅采集和归档你有权保存的内容。

## 开发者构建与反馈

### 从源码构建 Chrome 扩展

需要 Node.js `>= 18` 与 `pnpm`：

```bash
pnpm install
pnpm build
```

构建完成后，在 `chrome://extensions/` 开启 **开发者模式**，点击 **加载已解压的扩展程序**，选择生成的 `output/chrome-mv3` 目录。

### 从源码构建与测试 Bridge

需要 Node.js `>= 22.14.0`：

```bash
cd bridge
npm ci
npm run build
npm test
```

### 文档与反馈入口

- [Bridge 与 MCP 使用指南](./bridge/README.md) · [更新记录](./CHANGELOG.md)
- [简体中文隐私政策](./PRIVACY.CN.md) · [English Privacy Summary](./PRIVACY.md)
- [开源说明](./NOTICE.md) · [GNU GPL-3.0 许可证](./LICENSE)
- [问题反馈（GitHub Issues）](https://github.com/BYtheway1112/jiancai/issues) · [全部发行版（Releases）](https://github.com/BYtheway1112/jiancai/releases)
