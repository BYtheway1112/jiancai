<div align="center">

<img src="./logo.svg" width="96" height="96" alt="简采 Logo">

<h1>简采</h1>

**刷小红书、抖音看到好内容，顺手收好，以后随时找得到**

面向创作者、策划、研究人员与内容团队的 Chrome 扩展。<br>
不用一张张截图、也不用手动复制链接和文案——在原帖点一下，图片、图集、视频、完整出处和评论区干货一起留下来，想用的时候直接翻出来。

**当前源码与本机 Bridge `v0.9.0`** · 最新公开发行包 `v0.8.3` · 桌面版 Chrome 扩展 · 本地保存 · 无需注册 · GPL-3.0 免费开源

**[下载最新公开发行版 · v0.8.3](https://github.com/BYtheway1112/jiancai/releases/download/v0.8.3/jiancai-chrome-0.8.3.zip)**　·　[查看 v0.8.3 发行版](https://github.com/BYtheway1112/jiancai/releases/tag/v0.8.3)　·　[从源码体验 v0.9.0](#4-从源码构建)

[为什么用简采](#为什么用简采) · [用简采能做什么](#用简采能做什么) · [新版升级亮点](#新版升级亮点) · [怎么使用](#怎么使用) · [产品亮点](#产品亮点) · [快速安装](#快速安装) · [进阶能力](#进阶能力与开发者文档)

</div>

## 为什么用简采

<table>
  <tr>
    <td width="33%" valign="top">
      <strong>看到好内容，顺手就能留住</strong><br><br>
      刷到喜欢的配图、参考图集或好视频，不用再一张张右键另存，也不用截满屏图后手动裁剪。只勾你真正想要的那几张，点一下直接收好。
    </td>
    <td width="33%" valign="top">
      <strong>素材和出处都在，以后找得到</strong><br><br>
      最怕存了一堆图，过几天却忘了来自哪条帖子、作者当时写了什么。简采会按帖子标题帮你命名，并把正文、话题、发布时间、作者主页、合集与原帖链接一起留下来。
    </td>
    <td width="33%" valign="top">
      <strong>减少重复整理，省出时间做创作</strong><br><br>
      做选题、建灵感库或追更博主合集时，不用在网页、文件夹和表格之间反复复制粘贴。单条收藏或批量收集，都能一次整理进你常用的工具里。
    </td>
  </tr>
</table>

## 用简采能做什么

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>1. 按需挑图、保存图集与视频</strong><br><br>
      在小红书或抖音原帖直接单选、多选或整组保存图集，也能顺手存下视频。图集会自动校验每张图片的真实格式，并默认将 WebP 转为通用的 PNG；视频默认拒绝无音轨或静音异常文件，确认素材本身无声时才由你显式开启 <code>allowSilent</code> 放行。
    </td>
    <td width="50%" valign="top">
      <strong>2. 把完整作品信息与出处一起留好</strong><br><br>
      收素材的同时，支持直接读取并保留作品完整公开信息——包括标题、原始正文、话题标签、发布时间、作者主页、抖音 <code>secUid</code>、所属合集信息与原帖链接。先核对再决定是否下载，回头写方案随时一键回到原帖。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>3. 从作品直达主页或合集，精准发现与追更</strong><br><br>
      刷到一条好内容，可以直接从该作品进入创作者主页或所属抖音合集批量发现和追更。支持按关键词、时间范围、内容类型筛选，也支持按锚点（<code>afterWorkId</code> 追新、<code>beforeWorkId</code> 补旧）和已存在作品过滤，避免反复全量重扫。
    </td>
    <td width="50%" valign="top">
      <strong>4. 把评论区里的干货一起带走</strong><br><br>
      实用经验、避坑提醒和观众反馈常藏在评论区。支持读取并保存可见评论与回复，方便你离线筛选重点，需要时再导出为 Markdown 或同步飞书（仅做只读整理，不会自动评论、回复或点赞）。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>5. 整理进常用工具，批量归档更稳妥</strong><br><br>
      可以把素材收进本机 Eagle、同步到飞书多维表格，或一键导出分表整理好的 Excel。批量与图集任务支持中断恢复、仅重试失败项（保留已成功文件），跨任务遇到同一作品时会自动检查本地缓存完整性，完好就直接复用、不重复下载。
    </td>
    <td width="50%" valign="top">
      <strong>6. 按需开启本机 Bridge、CLI 与 26 个 MCP 工具</strong><br><br>
      日常浏览与收藏只需安装 Chrome 扩展即可完成。当你需要命令行批处理、可续跑归档清单，或希望让 AI 客户端安全调用整理能力时，可按需启用本机 Bridge 与 <strong>26 个受控 MCP 工具</strong>。
    </td>
  </tr>
</table>

## 新版升级亮点

当前仓库源码与本机 Bridge 已更新至 **`v0.9.0`**（GitHub Releases 最新公开发行包仍为 `v0.8.3`，如需抢先使用以下新能力可按下方步骤[从源码构建](#4-从源码构建)）：

- **先看清再下载的作品元数据读取**：直接读取小红书与抖音作品的正文、话题、发布时间、作者主页、抖音 `secUid` 和合集信息，先确认内容与出处再归档。
- **小红书与抖音图集可靠归档**：下载图集时逐张校验真实图片格式，防止错存损坏文件或网页，并默认将 WebP 转为常见软件都能直接打开的 PNG。
- **从单条作品出发追更主页与合集**：不需要手工翻找主页链接，直接从任意作品跳到创作者主页或抖音合集发现内容；结合 `afterWorkId`、`beforeWorkId`、关键词、时间、内容类型与已存在作品过滤，精准补齐增量内容。
- **断点恢复、失败项重试与跨任务缓存复用**：任务中断可原地恢复；图集或批量任务局部失败时只重跑失败项并保留已成功文件；不同任务遇到同一作品会先检查本地缓存完整性，完整则直接复用。
- **无音轨视频默认拦截保护**：下载视频时默认拒绝无音轨或全静音异常文件，避免收下无声成片；如果作品本身就是无声画面，可由用户显式开启 `allowSilent` 放行。
- **进阶自动化升级至 26 个受控 MCP 工具**：本机 Bridge 与 CLI 同步升级到 `v0.9.0`，覆盖作品查询、图集/视频归档、清单发现与执行、评论整理及任务管理。

## 怎么使用

只需三步，直接在浏览器里完成：

<table>
  <tr>
    <td width="33%" valign="top">
      <strong>第一步：打开小红书或抖音原帖</strong><br><br>
      像平时一样浏览作品、图集、合集或博主主页，遇到想留下的内容停在当前页面即可。
    </td>
    <td width="33%" valign="top">
      <strong>第二步：点击页面上的简采按钮</strong><br><br>
      挑出需要的图片或视频，或按需读取作品信息与评论区、收藏进 Eagle、同步飞书、导出表格。
    </td>
    <td width="33%" valign="top">
      <strong>第三步：得到整理好的素材和出处</strong><br><br>
      直接拿到按帖子标题命名、格式校验过的素材，连同正文、作者、话题与原帖链接，随时翻找复用。
    </td>
  </tr>
</table>

<p align="center">
  <img src="./docs/images/selection.webp" width="90%" alt="在原帖中勾选需要的图片并保存到本地文件夹的实际界面">
</p>
<p align="center"><sub>在原帖中直接勾选想要的几张图，按帖子标题命名并存进同一个文件夹。</sub></p>

## 产品亮点

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/images/jiancai-feature-collect.svg" width="100%" alt="看到好内容，顺手收好"><br>
      <strong>看到好内容，顺手收好</strong><br>
      只选真正需要的图片或顺手存下原视频，图集校验真实格式并默认 WebP 转 PNG，视频默认拦截无音轨异常文件，按帖子标题命名、自动标出已存项。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/images/jiancai-feature-organize.svg" width="100%" alt="素材和出处一起留下"><br>
      <strong>素材和出处一起留下</strong><br>
      图片、视频与标题、正文、话题、发布时间、作者主页、抖音 <code>secUid</code>、合集信息及原帖链接一起保存，过再久也能一眼认出并回到原帖。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/images/jiancai-feature-comments.svg" width="100%" alt="评论区里的干货也能带走"><br>
      <strong>评论区里的干货也能带走</strong><br>
      读取并保留帖子下的可见评论与回复，方便筛选高价值观点，需要时整理成表格、同步飞书或按需导出 Markdown。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/images/jiancai-feature-bridge.svg" width="100%" alt="以后找得到，随时用得上"><br>
      <strong>以后找得到，随时用得上</strong><br>
      按需整理进 Eagle、飞书多维表格或 Excel，支持主页/合集追更筛选、任务恢复、跨任务缓存复用与 26 个 MCP 工具自动化协作。
    </td>
  </tr>
</table>

## 快速安装

> **版本说明**：当前仓库源码与本机 Bridge 版本为 **`v0.9.0`**；GitHub Releases 上最新公开发行包仍为 **`v0.8.3`**（暂未发布 `v0.9.0` 预构建压缩包）。
> - 想**开箱即用**：直接下载下方 `v0.8.3` 公开发行包即可。
> - 想**立即体验 `v0.9.0` 全部新能力**：请按下方 [从源码构建](#4-从源码构建) 在本地编译并加载。

### 安装最新公开发行版（`v0.8.3`）

1. 下载当前稳定公开发行包 **[jiancai-chrome-0.8.3.zip](https://github.com/BYtheway1112/jiancai/releases/download/v0.8.3/jiancai-chrome-0.8.3.zip)**（[查看 v0.8.3 发行版](https://github.com/BYtheway1112/jiancai/releases/tag/v0.8.3)），解压到本地固定文件夹（例如 `简采-Chrome`）。
2. 在桌面版 Chrome 打开 `chrome://extensions/`，开启右上角 **开发者模式**，点击 **加载已解压的扩展程序**，选中刚才解压的文件夹。
3. 刷新小红书或抖音作品页，页面左上角出现简采按钮即可开始使用。

> **说明**：简采本地运行、无需注册账号，也没有广告或自建中转服务器；Eagle 与飞书均为按需主动配置的可选功能。简采只做**小红书**和**抖音**作品、图集、视频、可见评论和只读整理，**不**自动评论/回复/点赞，**不**做字幕提取、OCR、语音转写、视频抽帧、接触表或视觉分类。后续更新时直接用新版覆盖原文件夹并在扩展页点击 **重新加载**，即可保留本地设置。

---

## 进阶能力与开发者文档

### 1. 可选本机 Bridge、CLI 与 26 个 MCP 工具（进阶批量与自动化）

日常选图、下视频、收藏 Eagle、同步飞书、导出 Excel 与单帖评论导出仅需安装 Chrome 扩展即可完成。如果需要通过命令行、Excel 或追更清单批量归档、读取完整作品元数据、进行图集真图校验与 WebP 转 PNG、断网恢复与失败项重试、跨任务缓存复用、深度评论离线筛选，或让 AI 客户端调用 **26 个受控 MCP 工具**，可按需启用本机 **Jiancai Bridge**：

- **源码版（`v0.9.0`，含 26 个 MCP 工具与全部新能力）**：请见下方 [从源码构建](#4-从源码构建)（需 Node.js `>= 22.14.0`，建议安装 FFmpeg / FFprobe）。
- **最新公开发行运行包（`v0.8.3`）**：[jiancai-bridge-0.8.3.zip](https://github.com/BYtheway1112/jiancai/releases/download/v0.8.3/jiancai-bridge-0.8.3.zip)（需 Node.js `>= 22.14.0`，建议安装 FFmpeg / FFprobe）
- **最新公开发行源码包（`v0.8.3`）**：[jiancai-source-0.8.3.zip](https://github.com/BYtheway1112/jiancai/releases/download/v0.8.3/jiancai-source-0.8.3.zip)
- **进阶亮点与可靠性**：
  - 支持任务中断恢复、图集与批量任务局部失败项重试（保留已成功文件），以及按作品跨任务复用已通过完整性检查的本地缓存。
  - 支持从单条作品直达创作者主页或抖音合集发现内容，并按 `afterWorkId`、`beforeWorkId`、关键词、时间、内容类型与已存在作品过滤。
  - 视频校验默认拒绝无音轨或全静音文件，只有在用户显式开启 `allowSilent` 时才放行。
- **本地可控的安全设计**：Bridge 默认关闭，仅在本机地址运行，需要与你的 Chrome 扩展完成本机配对后才能工作；不向 Bridge 导出浏览器 Cookie，可读写文件夹需在 `~/.jiancai/config.json` 中手动授权。
- **详细文档**：完整配置、CLI 命令、目录规则与 **26 个 MCP 工具** 清单见 [Bridge 与 MCP 使用指南](./bridge/README.md)。

### 2. 扩展常用设置、快捷键与飞书说明

- **命名与重名策略**：在扩展弹窗 **下载任务与偏好** 中可自定义图片命名模板（默认 `{title}_{index}`，支持跨帖流水号）及重名策略（自动重命名 / 跳过已存在 / 每次询问），也可开启快捷保存。
- **默认快捷键**（macOS 使用 `Option` 代替 `Alt`，可在设置中修改或留空禁用）：
  - `Alt + Shift + J`：保存当前图片或下载视频
  - `Alt + Shift + M`：打开选图面板
  - `Alt + Shift + E`：导入当前素材到 Eagle（本机地址 `http://127.0.0.1:41595`）
  - `Alt + Shift + S`：同步当前作品到飞书多维表格
- **飞书多维表格**：在简采 **飞书设置** 填写自建应用 `App ID` 与 `App Secret`（仅保存在本机扩展存储，仅发往 `https://open.feishu.cn`）并绑定目标表即可按平台与图文/视频分表同步；单个附件超过 20 MB 时自动跳过上传并保留链接，未映射的人工列不会被覆盖。

### 3. 使用范围与产品边界

- **平台与登录说明**：采集、元数据读取、评论读取与主页/合集整理均受当前浏览器登录状态、平台风控、人机验证及作品公开可访问性影响；简采不绕过登录验证或平台风控，遇到验证提示请在浏览器中按平台指引处理。
- **明确边界**：简采只做**小红书**和**抖音**作品、图集、视频、可见评论和只读整理，不提供云端批量下载，**不**自动评论/回复/点赞，也**不**做字幕提取、OCR、语音转写、视频抽帧、接触表或视觉分类。请仅保存和整理你有权使用的内容。

### 4. 从源码构建

直接从本仓库构建即可获得当前 **`v0.9.0`** 版本的 Chrome 扩展与本机 Bridge。

- **Chrome 扩展**（需 Node.js `>= 18` 与 `pnpm`）：

```bash
pnpm install
pnpm build
```

构建完成后在 `chrome://extensions/` 加载生成的 `output/chrome-mv3` 目录（确认目录内包含 `manifest.json`）。

- **本机 Bridge**（需 Node.js `>= 22.14.0`）：

```bash
cd bridge
npm ci
npm run build
npm test
```

### 5. 相关文档与反馈

- [Bridge 与 MCP 使用指南](./bridge/README.md) · [更新记录](./CHANGELOG.md)
- [简体中文隐私政策](./PRIVACY.CN.md) · [English Privacy Summary](./PRIVACY.md)
- [开源说明](./NOTICE.md) · [GNU GPL-3.0 许可证](./LICENSE)
- [问题反馈（GitHub Issues）](https://github.com/BYtheway1112/jiancai/issues) · [全部发行版（Releases）](https://github.com/BYtheway1112/jiancai/releases)

<details>
<summary>展开查看进阶技术文档与架构细节入口</summary>

- **Bridge 运行架构、认证边界、目录授权与 26 个 MCP 工具完整说明**：[bridge/README.md](./bridge/README.md)
- **v0.9.0 及各历史版本完整变更详情**：[CHANGELOG.md](./CHANGELOG.md)
- **本机服务与扩展通信协议速览**：[bridge/contracts/protocol.md](./bridge/contracts/protocol.md)

</details>
