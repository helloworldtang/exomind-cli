# ExoMind CLI 命令指南

`exomind` 是 ExoMind 知识飞轮的跨平台命令行客户端,通过 REST 与服务器交互。
让信息收集更容易:存档、检索、复习召回一条命令;macOS / Windows / Linux 同样适用。

- 包名:`exomind`(npm)
- 运行时:Node.js 18+
- 配置:`~/.exomind/config.json`(权限 0600)
- 全局选项:`--json`(机器可读)、`--base-url <url>`、`--api-key <key>`、`-V/--version`、`-h/--help`

## 安装

```bash
npm install -g exomind
exomind login            # 粘贴 exomind-api.ai-as.cn/ui/account 的 API Key
exomind install          # 装 skill + hook + MCP（默认全装，无 --with-hook 选项）
```

三平台一致。Windows 无需 Git Bash。完整接入步骤见服务端仓库的 `docs/new-machine-setup.md`。

## 命令参考

### 登录与配置

| 命令 | 说明 |
|------|------|
| `exomind login [--base-url <url>] [--api-key <key>]` | 配置服务器地址与凭证;不传 `--api-key` 则交互输入 |
| `exomind me` | 显示当前登录态与服务器 |
| `exomind whoami` | 显示当前登录态与服务器 |

凭证也支持环境变量 `EXOMIND_API_KEY` / `EXOMIND_BASE_URL`(便于 CI)。
向后兼容:若未配置,会回落读取旧 install 的 `~/.claude/scripts/.exomind-api-key`。

### 导入知识(写)

```bash
exomind ingest "内容文本" -t "描述性标题" --tag cli --tag exomind
exomind archive "内容文本" -t "标题"      # archive = ingest 别名("存档"直达)
echo "管道内容" | exomind ingest -t "标题"
exomind ingest --file ./notes.md -t "标题"
```

| 选项 | 说明 |
|------|------|
| `-t, --title <title>` | 标题 |
| `--tag <tag>` | 标签(可重复) |
| `--file <path>` | 从文件读取内容 |
| `--fast` / `--no-wait` | 提交即回 job_id,不等回执(不需要结果时的 fire-and-forget) |
| `--no-project` | 不带项目锚点信号(默认带上,见下) |

#### 项目锚点(每次摄入挂到「当前项目」,2026-12-19)

coding agent 场景里,每条摄入默认带上**当前项目的身份**,服务端把这次的知识挂到「当前项目」节点,之后可按项目维度看知识结构、按时间线看推进过程中的思考与决策。身份由四路信号凑成,服务端按 **uid > 平台仓库 id > 项目键 > 名字** 解析:

| 信号 | 来源 | 什么时候有用 |
|------|------|------|
| 项目键 `project_key` | git remote 归一化(`host/owner/repo`)> 目录绝对路径 | 换文件夹、换 clone 不裂节点 |
| 工作目录 `cwd` | 当前目录 | 服务端改名检测:同一目录换过键 → 自动连接新旧项目节点 |
| 平台仓库 id `project_repo_id` | `github.com/<owner>/<repo>` 经 `gh api` 解析一次,缓存在 `~/.exomind/projects.json` | 仓库改名、转移后仍认成同一项目(需 gh 已登录;失败隔天再试) |
| 仓内 uid `project_uid` | 仓库根 `.exomind/project.json`,由 `exomind project init` 创建 | 最强信号:改名、搬家、换托管平台后都不变 |

```bash
exomind project            # 看本次摄入会带上的四路信号(排查「为什么没挂到项目上」先看它)
exomind project --init     # 在仓库根创建 .exomind/project.json(幂等;建议提交进仓,exomind 不自动 git add)
```

全部 best-effort:没装 gh、没建 uid 文件都只是少带一个信号,摄入照常。存的不是当前项目的东西(在项目目录里存一篇无关笔记)时加 `--no-project`。

单条 ingest 默认是「异步提交 + CLI 内建轮询」:命令秒级提交后自己轮询到回执(实体/概念数、新建/更新页面、降级标志)才退出——调用方/AI 无需自己轮询。退出码语义:**0=成功拿到回执,1=失败(读错误信息),3=未完成**(任务已提交、后台仍在处理;**重跑同一条命令即续查**,client_key 幂等保证绝不重复入队)。回执出现 `⚠ 降级` 表示原文已存但实体抽取走了降级路径,稍后 `exomind backfill` 补齐。

#### 记一条决策(`decision`,2026-11-29)

把「拍板」记成结构化决策页——服务端自动抽取,含**否决项与重审条件**;之后任何提问问到它,带否决理由直接引用,不再重新论证已决定的事:

```bash
exomind decision "下载源选型" \
  -d "主源取 ModelScope,缺档时回退 hf-mirror" \
  -c "国内带宽差异显著" \
  -a "ModelScope" -a "hf-mirror" \
  -r "hf-mirror: 带宽实测仅 1MB/s" \
  -v "缺档频繁或带宽优势消失时重审"
```

| 选项 | 说明 |
|------|------|
| `-d, --decision <text>` | 结论+为什么(**必需**——决策没有结论不成页) |
| `-c, --context <text>` | 决策背景/问题 |
| `-a, --candidate <text>` | 当时考虑过的候选(可重复) |
| `-r, --rejected <text>` | 否决项+理由(可重复;理由是最高价值字段,推荐带) |
| `-v, --revisit <text>` | 重审条件(什么证据出现时该重审) |
| `--tag <tag>` | 附加标签(可重复;自动带「决策」) |

回执里会给出决策页路径(`decisions/…`);若提示「未抽出决策页」= 措辞不像显式拍板(如只写了倾向),原文已入库但不成页——改用「选 X 不选 Y,因为…」重试。

#### 目录批量 + 增量(`--dir`)

同步整个目录,按内容 SHA-256 去重——**未变文件直接跳过**(不调 LLM),隔几天重跑同目录只摄新增/改动文件:

```bash
exomind ingest --dir ~/workspace/notes --recursive      # 增量(默认只 *.md)
exomind ingest --dir ~/workspace/notes --force          # 强制全量重摄
exomind ingest --dir ... --pattern "*.{md,txt}"         # 自定义匹配
```

- 标题按文件首个 H1 推导,否则用文件名。
- 清单存 `~/.exomind/manifest.json`(绝对路径为 key);某目录下被删的文件下次扫描自动清记录。
- 清单写入带锁 + 原子写:两个 `ingest --dir` 并发跑不会互相覆盖(锁被占时降级告警运行)。
- 提交遭遇网络/网关(502-504)失败 → 自动入本地队列 `~/.exomind/spool/`,网络恢复后 `exomind drain` 补投(或重跑同目录命令)。

#### 补跑 / 补投

```bash
exomind backfill            # 补跑降级任务:原文已入库、实体抽取未完成的文件
exomind backfill ~/notes    # 只补该目录
exomind drain               # 补投本地队列(上次断网/网关失败未提交的文件)
```

- `backfill` 数据源是 manifest 里的降级标记(本地可见,无需服务端配合);成功后标记回写,仍降级可再跑。
- `drain` 按内容哈希校验:文件内容已变或已消失的条目直接出队(新内容随下次 `--dir` 正常摄入)。

### 查询与搜索(读)

```bash
exomind query "如何做 X?"             # LLM 问答,引用 KB 页面
exomind search "关键词"               # 全文搜索
exomind search "关键词" --hybrid --rerank  # 混合 + LLM 精排(更准更慢)
exomind search "关键词" -l 20         # 限制返回数
```

| 命令 / 选项 | 说明 |
|------|------|
| `query [question...]` `--tag` `--model` | LLM 问答 |
| `search [keyword...]` `-l,--limit` `--rerank` `--hybrid` | 全文/混合/精排 |
| `entity [name...]` | 实体详情 + 关系 |
| `relations [name...]` `-d,--depth 1-3` | 关联实体(可达性) |
| `stats` | 知识飞轮统计(节点/关系/类型分布) |

### 复习与反馈(飞轮)

```bash
exomind review                       # 待复习列表(FSRS-5)
exomind review mark "Redis" -r 3     # 标记复习(1=忘记 2=吃力 3=顺利 4=轻松)
exomind feedback "entities/Redis.md" positive   # 质量反馈
```

### 洞察

```bash
exomind synthesize "主题" --depth 2   # 主题综合报告
exomind topics                       # 选题推荐
exomind gaps                         # 知识缺口(驱动摄入)
exomind daily                        # 每日活动摘要
```

### 自动化(hook / install)

| 命令 | 说明 |
|------|------|
| `exomind hook` | UserPromptSubmit 钩子,由 Claude Code 自动调用(非手动)。读 stdin `{prompt}`,输出 additionalContext |
| `exomind hook-session-end` | SessionEnd 采集探针(install 自动配置):会话结束事件落 `~/.exomind/sessions/events.jsonl`(含 project_key=git remote 归一化键,纯本地零 token) |
| `exomind hook-session-start` | 会话首帧接力注入(install 自动配置):拉 handoff 接力包进上下文;服务端 /handoff/next 上线前静默空输出,上线即生效无需再发版 |
| `exomind install [--host <h>] [--no-skill] [--no-hook] [--no-mcp]` | 装 skill + hook + MCP;默认全装(OpenClaw 按 ~/.openclaw 存在自动检测),`--host <claude\|codex\|opencode\|openclaw>` 选单宿主 |

`exomind hook` 复刻旧 `exomind-context.sh` 的全部行为:存档/jdit 暗号、经验/调研自动摄入、关键词上下文注入(本地缓存,弱服务器友好)、会话去重。零 bash/python/curl/本地 wiki 依赖。

## 输出模式

- 默认:人类可读(上色,非 TTY 自动不上色)。
- `--json`:原始 JSON,适合脚本/管道。例:`exomind --json stats | jq .total_nodes`。

## 与服务器的对应关系

CLI 命令与服务端 REST 端点 1:1(见 `src/exo/api/query.py`):`ingest`(默认)→`POST /ingest/async` + 轮询 `GET /ingest/status`(2026-10-29 起;`--fast`/`--no-wait` 只提交不轮询)、`query`→`POST /query`、`search`→`GET /search`、`entity`→`GET /entities/{name}`……认证统一走 `Authorization: Bearer <key>`,与 MCP 共用同一套 `auth_middleware`。**服务器端零改动**(同步端点 `POST /ingest` 保留,供 MCP/其它客户端直调)。

## 故障排查

| 现象 | 处理 |
|------|------|
| `未登录。请先运行 exomind login` | 登录,或设 `EXOMIND_API_KEY` |
| `HTTP 401: ...` | API Key 错误或失效,重新登录获取 |
| `请求超时` | query/synthesize 走 LLM 较慢;或网络问题,重试 |
| `exomind: command not found` | 确认 npm 全局 bin 在 PATH;或用 `npx exomind ...` |
| hook 不注入上下文 | 先登录;首次会拉 `/keywords` 建缓存(1h TTL),稍候 |
| 颜色/乱码 | 非 TTY 自动关闭颜色;强制关设 `NO_COLOR=1` |
