# 简采本机归档桥接（jiancai-bridge v0.8.2）

`bridge` 是简采 0.8.2 的本机归档组件，提供 **CLI 命令行**、**本机后台服务** 与 **MCP 工具接口**，用于将小红书与抖音作品、视频和评论归档为结构化目录与报告。评论采集默认保存 JSON 和 CSV，Markdown 只在用户明确调用导出接口时生成。

---

## 1. 环境要求

- **Node.js**：`>= 22.14.0`
- **FFmpeg / FFprobe**：已加入系统 `PATH`，或在配置文件中显式指定可执行文件路径（缺失时成片会被标记为 `unverified`）
- **简采浏览器扩展**：0.8.2 及以上版本（用于配对后的受控补链、页面解析、主页/合集发现和评论读取）

---

## 2. 安装与构建

Release 中的 `jiancai-bridge-*.zip` 是已编译的运行包，包含 `dist` 和依赖清单。解压后直接安装运行依赖即可，不需要在运行包内重新编译。

```bash
cd jiancai-bridge-0.8.2
npm ci
node dist/cli/index.js --help
```

如果你打开的是 GitHub 源码或源码仓库，则进入源码中的 `bridge` 目录执行编译：

```bash
cd bridge
npm ci && npm run build
node dist/cli/index.js --help
```

也可以在源码的 `bridge` 目录下通过 `npm link` 注册全局命令 `jiancai`：

```bash
npm link
jiancai --help
```

---

## 3. 目录授权配置（默认拒绝）

本机归档服务采用**默认拒绝（Default Deny）**策略，所有可读取的输入清单目录和可写入的归档批次目录必须在配置文件中显式授权。

- 配置目录由环境变量 `JIANCAI_HOME` 指定，默认为 `~/.jiancai`
- 配置文件路径：`~/.jiancai/config.json`

示例 `~/.jiancai/config.json`：

```json
{
  "inputs": [
    "/path/to/jiancai-inputs"
  ],
  "outputs": {
    "default": "/path/to/jiancai-archive/batch-01",
    "batch02": "/path/to/jiancai-archive/batch-02",
    "single": "/path/to/jiancai-archive/single"
  },
  "sources": {
    "sample-dy": "https://www.douyin.com/video/1234567890123456789"
  },
  "ffmpeg": "ffmpeg",
  "ffprobe": "ffprobe",
  "port": 41736
}
```

字段说明：
- `inputs`（必填）：允许读取 Excel 清单的绝对路径根目录列表。传入相对路径时，基于第一个授权输入目录解析。
- `outputs`（必填）：输出批次目录别名映射，每个别名指向具体的批次归档目录（一次只操作一个批次，禁止隐式追加旧批次）。默认使用 `default`。
- `sources`（可选）：本机已登记的来源引用别名，供 `download --source-ref` 使用。
- `ffmpeg` / `ffprobe`（可选）：自定义工具路径；省略时从系统 `PATH` 查找。
- `port`（可选）：回环监听端口，默认 `41736`（仅监听 `127.0.0.1`）。

---

## 4. 启动服务与浏览器配对

每个 Excel 批次独占一个目录。单条视频请用独立的 `single` 别名，服务为每个作品建立子目录。首次接管批次目录会备份同名索引和清单，旧视频保留原位。只用专用子目录作为 JIANCAI_HOME，服务会将目录权限设为 0700。

### 启动本机服务（前台运行）

```bash
jiancai start
```

### 与简采扩展配对

在另一个本地终端执行：

```bash
jiancai pair
```

终端会输出本机监听的 **端口（port）** 与 **配对密钥（secret）**（仅显示在本地终端，不会写入日志或发送给 AI）。

操作步骤：
1. 打开 Chrome 中的简采扩展弹窗，切换到 **「本机归档」** 面板。
2. 复制终端输出的 `port` 和 `secret`，分别粘贴到弹窗中对应的输入框。
3. 点击 **连接本机服务**。首次认证通过的 Chrome 扩展来源（`chrome-extension://...`）会被本机服务固定绑定，直至解除配对。

### 解除配对与停止服务

先在简采弹窗的「本机归档」中点击「断开并清除配对」，再在终端执行以下命令。

```bash
# 解除当前绑定的扩展（之后可重新 pair）
jiancai unpair

# 停止本机归档服务
jiancai stop
```

---

## 5. CLI 命令说明

所有命令均支持附加 `--json` 输出机器可读 JSON。

| 命令 | 说明 | 示例 |
|---|---|---|
| `jiancai status` | 查看服务、扩展、版本、FFmpeg/FFprobe、可用空间、平台状态及最近任务 | `jiancai status --json` |
| `jiancai download` | 下载单条小红书/抖音视频（与批量共用验收与落盘规则） | `jiancai download "https://www.douyin.com/video/1234567890123456789" --output single` |
| `jiancai archive` | 提交 Excel 批量归档任务；加 `--dry-run` 只读预检不下载 | `jiancai archive --input "示例.xlsx" --dry-run` |
| `jiancai task <ID>` | 查看任务进度、状态计数、待处理原因与下一步建议 | `jiancai task demo-01 --json` |
| `jiancai resume <ID>` | 恢复未完成任务（可选 `--filter unfinished\|unverified\|failed`） | `jiancai resume demo-01 --filter unverified` |
| `jiancai retry <ID>` | 仅重试可恢复失败项（已有成功项先验文件与哈希） | `jiancai retry demo-01` |
| `jiancai report <ID>` | 查看统计、索引与失败清单路径，支持 `--offset` / `--limit` 分页 | `jiancai report demo-01 --offset 0 --limit 20` |
| `jiancai tasks` | 列出任务，可按状态、Agent 和数量过滤 | `jiancai tasks --state running --json` |
| `jiancai queue` | 查看活动任务、队列和浏览器租约 | `jiancai queue --json` |
| `jiancai cancel <ID>` | 安全取消排队、运行中或暂停任务 | `jiancai cancel demo-01 --reason "用户停止"` |

常用选项示例：

```bash
# 只读预检（检查表头、行数、唯一数、可复用候选、权限、空间与工具）
jiancai archive --input "示例.xlsx" --dry-run --json

# 仅归档指定工作表与行号
jiancai archive --input "示例.xlsx" --sheets "小红书视频,抖音视频" --rows 2,3-5 --output default

# 按已登记来源引用下载单条视频并校验预期 ID
jiancai download --output single --source-ref sample-dy --expected-id 1234567890123456789
```

---

批次保留 `manifest.jsonl`、`归档索引.xlsx`（写入失败时为 BOM CSV）和 `失败清单.csv`。任务重启后用原编号执行 `jiancai resume ID`。如果输入指纹已变化，请新建输出别名重新提交。只重试失败项用 `jiancai retry ID`。单条签名入口请通过本机配置的 `sources` 登记，避免写进终端历史或提供给模型。仅通过 URL 提交的单条任务在服务重启后可能提示 `need_source`。重新提交同一作品的有效链接，保持原输出别名和预期 ID 参数，即可沿用原任务编号继续。默认报告只含计数和路径，查看失败详情用 `jiancai report ID --offset 0 --limit 20`。等待进度更新的 `--wait` 上限为 60000 毫秒。

## 6. MCP 工具与自然语言入口

`bridge` 提供 23 个受控 MCP 工具。原有视频、Excel、评论和任务工具继续保留，并新增：
- `jiancai_status`
- `download_video`
- `archive_excel`
- `extract_comments`
- `resume_comments`
- `filter_comments`
- `parse_archive_intent`
- `get_task`
- `resume_task`
- `retry_failed`
- `get_report`
- `list_tasks`
- `get_queue`
- `cancel_task`
- `task_console`
- `inspect_comment_links`
- `save_archive_rule`
- `list_archive_rules`
- `preview_archive_rule`
- `export_obsidian`
- `create_archive_manifest`
- `discover_archive_manifest`
- `sync_comments_feishu`

评论提取成功后会在同一评论目录生成 `*-元数据.json`。评论区链接识别只保存去掉查询参数的结构化链接，不自动下载评论媒体。普通评论采集不会生成 Markdown，只有显式调用 `export_obsidian` 才会生成 Markdown。Obsidian 输出要求使用已在 `config.json` 中授权的输出别名，服务不会扫描整个知识库。

通过 MCP 可以直接使用中文自然语言完成以下动作：

- “把这个抖音作品的评论区扒下来，包含回复，保存到 direct。”
- “读取这个评论 JSON，识别其中的链接和话题，不要下载评论媒体。”
- “用 `{platform}/{author}/{date}-{workId}` 保存默认归档规则，并预览结果。”
- “把这个评论 JSON 导出到 Obsidian 输出目录。”
- “打开这个抖音主页，发现最近 20 条作品，按标题筛选后做成可续跑清单，不要下载。”
- “把这个评论 JSON 的摘要和评论文件同步到指定飞书目标表。”

`create_archive_manifest` 只处理明确传入的 URL 列表。`discover_archive_manifest` 会通过已配对浏览器打开创作者主页、抖音合集或系列页面，按数量、日期、关键词和内容类型筛选并生成清单，但不会自动下载，也不会执行历史 323 条下载任务。

在支持 stdio MCP 的客户端（如 Claude Desktop、Codex 等）中添加如下临时配置（将路径替换为本机实际路径）：

```json
{
  "mcpServers": {
    "jiancai": {
      "command": "node",
      "args": [
        "/ABS/PATH/TO/repo/bridge/dist/cli/index.js",
        "mcp"
      ],
      "env": {
        "JIANCAI_HOME": "/path/to/.jiancai"
      }
    }
  }
}
```

> 提示：使用 MCP 前请先确保本机服务已通过 `jiancai start` 启动，并已在 `~/.jiancai/config.json` 中配置好授权目录。

---

## 7. 安全边界

- 服务仅监听回环地址 `127.0.0.1`（默认端口 `41736`），不对外网暴露。
- 严格校验 Chrome 扩展来源与 HMAC-SHA256 双向挑战认证，不传输明文密钥。
- 仅允许小红书/抖音作品页及受控媒体域名（`xhscdn.com`、`douyinvod.com` 及其子域名），禁止任意 URL 代理、执行网页脚本、读取 Cookie 或通用文件读写。
- 签名直链与入口参数仅在任务执行期内按需使用，不写入 `manifest.jsonl`、SQLite 明文、CLI 日志、AI 回执及归档报告。
- 成片经 FFprobe 元数据核验（时长容差取 2 秒与来源时长 5% 中的较大值，默认拒收无声或全静音文件）与 FFmpeg 完整解码后，计算 SHA-256 并以不覆盖方式原子落盘至 `视频/<平台>/<标题>.<扩展名>`（优先使用帖子标题，标题缺失时回退为 `视频/<平台>/<平台>-<作品ID>.<扩展名>`，重名时追加 `_2`、`_3` 等序号后缀）。

---

## 8. 卸载与清理

1. 解除扩展配对并停止服务：
   ```bash
   jiancai unpair
   jiancai stop
   ```
2. 如果之前执行过 `npm link`，取消全局链接：
   ```bash
   cd bridge && npm unlink -g jiancai-bridge
   ```
3. 从 MCP 客户端配置中移除 `jiancai` 条目。
4. 在扩展弹窗断开连接。退出服务后，核对 JIANCAI_HOME 的实际位置，再按需备份或移除配置目录。删除数据库会丢失任务记录。
