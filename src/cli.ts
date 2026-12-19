/**
 * exomind — ExoMind 知识飞轮跨平台命令行客户端。
 * 经 REST 让信息收集更容易:存档(ingest)/检索(query/search)/复习召回(review),知识流闭环——记忆是对未来的预测,用于指导未来决策。
 */
import { Command } from 'commander';
import pkg from '../package.json' assert { type: 'json' };
import { ApiClient, ApiError } from './api';
import { resolveConfig } from './config';
import { setJsonMode, isJsonMode, red } from './format';
import { runHook } from './hook';
import { IncompleteIngestError } from './ingest_async';
import { runSessionEndHook } from './hook_session_end';
import { runSessionStartStandalone } from './hook_session_start';
import { MCP_ORIGIN, runMcpServer } from './mcp';
import { maybeNotifyUpdate } from './update-check';

import ingest from './commands/ingest';
import decision from './commands/decision';
import query from './commands/query';
import search from './commands/search';
import entity from './commands/entity';
import relations from './commands/relations';
import stats from './commands/stats';
import { list as reviewList, mark as reviewMark } from './commands/review';
import synthesize from './commands/synthesize';
import topics from './commands/topics';
import draft from './commands/draft';
import gaps from './commands/gaps';
import feedback from './commands/feedback';
import daily from './commands/daily';
import login from './commands/login';
import update from './commands/update';
import logout from './commands/logout';
import whoami from './commands/whoami';
import deletePage from './commands/delete';
import getPage from './commands/get';
import trash from './commands/trash';
import backfill from './commands/backfill';
import drain from './commands/drain';
import handoff from './commands/handoff';
import sessionCompile from './commands/session_compile';
import project from './commands/project';
import installCmd from './commands/install';
import doctor from './commands/doctor';

const VERSION = pkg.version;

type AnyOpts = Record<string, unknown>;

function collect(value: string, previous: string[]): string[] {
  return [...(previous ?? []), value];
}

function toInt(v: unknown): number {
  const n = parseInt(String(v), 10);
  if (Number.isNaN(n)) throw new Error(`期望整数,得到: ${v}`);
  return n;
}

/** 走到根 program 读取全局选项(--json/--base-url/--api-key)。 */
function rootOptions(cmd: Command): AnyOpts {
  let c: Command = cmd;
  while (c.parent) c = c.parent;
  return c.opts();
}

function handleError(e: unknown): never {
  // 「未完成」≠「失败」(2026-10-29 异步回执设计):任务已提交、后台仍在跑,
  // 重跑同命令经幂等复用续查——独立退出码 3,让 AI/脚本区分「该重跑续查」
  // 与「重投也没用」。
  if (e instanceof IncompleteIngestError) {
    if (isJsonMode()) {
      console.log(JSON.stringify({ error: e.message, incomplete: true, job_id: e.jobId }));
    } else {
      console.error(red(`⚠ ${e.message}`));
    }
    process.exit(3);
  }
  const msg = e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e);
  if (isJsonMode()) {
    console.log(JSON.stringify({ error: msg }));
  } else {
    console.error(red(`✗ ${msg}`));
  }
  process.exit(1);
}

/** 包装命令 action: 构建客户端 + 设置 json 模式 + 统一错误处理。 */
function run<T = AnyOpts>(fn: (client: ApiClient, opts: T, args: string[]) => Promise<void>) {
  return async (...a: unknown[]): Promise<void> => {
    const command = a[a.length - 1] as Command;
    const root = rootOptions(command);
    setJsonMode(!!root.json);
    const cfg = resolveConfig({ baseUrl: root.baseUrl as string | undefined, apiKey: root.apiKey as string | undefined });
    const client = new ApiClient(cfg);
    // commander 12: root 与子命令同名旗标(--api-key/--base-url)时,子命令位置上的值会被 root 截走、
    // command.opts() 拿不到——合并 root 选项进子命令 opts(login --api-key 脚本化登录曾因此被吞)。
    // 子命令已定义的同名项优先。
    const merged = { ...root, ...(command.opts() as AnyOpts) };
    try {
      await fn(client, merged as T, command.args);
      if (!root.json) await maybeNotifyUpdate(VERSION); // json 模式不打扰机器输出
    } catch (e) {
      handleError(e);
    }
  };
}

const program = new Command();

// bin 双名(exomind/emcli 同一入口): help/usage 跟随实际调用名,其余场合一律 exomind
const binName = (process.argv[1] ?? '').endsWith('/emcli') ? 'emcli' : 'exomind';

program
  .name(binName)
  .description('ExoMind 知识飞轮客户端 — 存档(ingest)、检索(query/search)、复习召回(review),让记忆指导未来决策。')
  .version(VERSION)
  .option('--json', '输出原始 JSON(机器可读)')
  .option('--base-url <url>', '覆盖服务器地址')
  .option('--api-key <key>', '覆盖 API Key / 凭证');

// ── 登录 / 状态 ──
program
  .command('login')
  .description('配置服务器地址与凭证,写入 ~/.exomind/config.json')
  .option('--base-url <url>', '服务器地址')
  .option('--api-key <key>', 'API Key 或登录 token(不填则交互输入)')
  .option('--force', '跳过「凭证仍有效」检查,无条件重新登录(换账号用)')
  .action(run(login));

program
  .command('update')
  .description('替换 API Key(新 key 从管理端复制;获取凭据用 login)')
  .option('--api-key <key>', '新 API Key 或登录 token(不填则交互粘贴)')
  .action(run(update));

program
  .command('logout')
  .description('清除本地凭据(保留服务器地址;earshot/fireCut 共用该配置,会一并失效)')
  .action(run(logout));

program
  .command('me')
  .description('显示当前登录态与服务器')
  .action(run(whoami));
// 向后兼容:旧名 whoami 保留为隐藏别名(不在 help 显示,旧脚本不破)
program
  .command('whoami', { hidden: true })
  .description('显示当前登录态与服务器(me 的旧名)')
  .action(run(whoami));

// ── 写入 ──
// archive = ingest 别名: 外部 Agent(workbuddy/qclaw 等)收到"存档"指令时第一反应是
// archive,别名让它们直达,不走"猜错→报错→推理改口"的弯路(与 bin 双名 emcli 同一
// 哲学: 词汇跟随调用方)。
program
  .command('ingest [content...]')
  .alias('archive')
  .description('导入/存档知识: 参数文本 / --file / stdin / --dir 目录批量(增量)')
  .option('-t, --title <title>', '标题(单文件模式)')
  .option('--tag <tag>', '标签(可重复)', collect, [])
  .option('--file <path>', '从文件读取内容')
  .option('--fast', '快速模式: 原文秒存并可立即被检索,实体/关系抽取转后台(适合 Agent 自动存档)')
  .option('--no-wait', '提交即回 job_id,不等回执(等价 --fast;需要结果时重跑同命令续查)')
  .option('--origin <tag>', '来源打标(服务端记入 ingest_log.source;hook 自动摄入传 hook-auto)')
  .option('--session <key>', '会话引用(挂到会话时间线;hook 指令自动带 claude:<会话id>)')
  .option('--dir [path]', '目录批量摄入(增量: 内容哈希跳过未变文件;目录可写在前: ingest <目录> --dir)')
  .option('-r, --recursive', '递归子目录(配合 --dir)')
  .option('--pattern <glob>', '文件名匹配,默认 *.md', '*.md')
  .option('--force', '忽略 manifest,强制全量重摄(配合 --dir)')
  .option(
    '-c, --concurrency <n>',
    '并发摄入数(配合 --dir,默认 3,弱服务器友好)',
    (v: string) => parseInt(v, 10) || 3,
    3,
  )
  .option(
    '--no-project',
    '不带项目锚点信号(默认带上:服务端把本次知识挂到「当前项目」节点,可按项目看知识结构与时间线)',
  )
  .action(run(ingest));

// decision = 手动记决策的快捷入口(承诺本体切片②,2026-11-29):六字段组稿后走
// ingest 管线,服务端抽取自动生成 decisions/ 决策页(含否决项与重审条件)。
// 与 ingest 的分工:ingest 收一切知识;decision 只管「拍板」这一种,结构化选项
// 让否决项/重审条件不靠用户措辞自律。
program
  .command('decision <title...>')
  .description('记一条决策: 服务端自动生成决策页(含否决项与重审条件)')
  .requiredOption('-d, --decision <text>', '结论+为什么(必需)')
  .option('-c, --context <text>', '决策背景/问题')
  .option('-a, --candidate <text>', '当时考虑过的候选(可重复)', collect, [])
  .option('-r, --rejected <text>', '否决项+理由(可重复,如 "hf-mirror: 带宽仅1MB/s")', collect, [])
  .option('-v, --revisit <text>', '重审条件(什么证据出现时该重审)')
  .option('--tag <tag>', '附加标签(可重复;自动带「决策」)', collect, [])
  .action(run(decision));

// ── 补跑 / 补投 ──
// backfill: 服务端降级任务(原文已入库、实体抽取未完成)的重抽;数据源=manifest 的
// degraded 标记,不需要服务端新端点。drain: 本地 spool 队列(断网/网关失败未提交)的补投。
program
  .command('backfill [dir]')
  .description('补跑降级摄入: 原文已入库但实体抽取未完成的文件(可选目录限定)')
  .option(
    '-c, --concurrency <n>',
    '并发数(默认 3)',
    (v: string) => parseInt(v, 10) || 3,
    3,
  )
  .action(run(backfill));

program
  .command('drain')
  .description('补投本地队列: 上次 ingest 因网络/网关失败未提交的文件(~/.exomind/spool)')
  .option(
    '-c, --concurrency <n>',
    '并发数(默认 3)',
    (v: string) => parseInt(v, 10) || 3,
    3,
  )
  .action(run(drain));

// ── 项目锚点(coding agent 场景,2026-12-19)──
// 每次 ingest 默认带上当前项目的身份(键 / 仓内 uid / 平台仓库 id / cwd),服务端把知识挂到
// 「当前项目」节点。project 子命令:查看会带上什么信号;--init 在仓内创建 uid(改名搬家后
// 仍认成同一项目的最强信号)。
program
  .command('project')
  .description('查看当前项目的锚点信号;--init 在仓库根创建 .exomind/project.json 的 uid')
  .option('--init', '创建项目 uid(幂等;建议提交进仓,改名、搬家后仍认成同一项目)')
  .action(run(project));

// ── 会话接力(P3)──
// L2 消费入口(薄版):会话要点精炼归档,自动挂当前项目最近会话
program
  .command('session-compile [text...]')
  .description('L2 会话精炼: 把会话要点经 ingest 管线入库,挂到当前项目最近会话(项目时间线)')
  .option('-t, --title <title>', '标题(可选)')
  .option('--session <key>', '显式 session_key(缺省自动挂最近会话)')
  .option('--cwd <path>', '项目目录(缺省当前目录)')
  .action(run(sessionCompile));

program
  .command('handoff [project...]')
  .description('接力: 不带参数=认领当前项目的接力包;指定项目名=跨项目显式认领;--note=手动创建')
  .option('--note <text>', '手动创建接力包(挂到当前项目,下次会话优先送达)')
  .option('--cwd <path>', '项目目录(缺省当前目录)')
  .action(run(handoff));

// ── 删除 / 回收站 ──
program
  .command('get <page...>')
  .description('获取指定记忆(页面详情):路径(entities/Redis.md)或裸实体名(Redis)')
  .action(run((client, opts: AnyOpts, args) => getPage(client, opts, args)));

program
  .command('delete <page...>')
  .description(
    '删除知识页(软删除:入服务端回收站,可恢复)。支持路径(entities/Redis.md)或裸实体名(Redis)',
  )
  .option('-y, --yes', '跳过确认')
  .action(run((client, opts: AnyOpts, args) => deletePage(client, opts, args)));

program
  .command('trash <action> [target...]')
  .description('回收站: list 列表 / restore <回收站路径> 恢复')
  .option('-p, --page <n>', '页码(list)', '1')
  .action(run((client, opts: AnyOpts, args) => trash(client, opts, args)));

// ── 查询 ──
program
  .command('query [question...]')
  .description('LLM 问答')
  .option('--tag <tag>', '标签过滤(可重复)', collect, [])
  .option('--model <name>', '模型')
  .action(run(query));

program
  .command('search [keyword...]')
  .description('全文/混合/精排搜索')
  .option('-l, --limit <n>', '返回数量', '10')
  .option('--rerank', 'LLM 精排(更准但更慢)')
  .option('--hybrid', '混合搜索(BM25+语义)')
  .action(run(search));

program
  .command('entity [name...]')
  .description('实体详情 + 关系')
  .action(run(entity));

program
  .command('relations [name...]')
  .description('关联实体(可达性)')
  .option('-d, --depth <n>', '搜索深度 1-3', '1')
  .action(run(relations));

program
  .command('stats')
  .description('知识飞轮统计')
  .action(run(stats));

// ── 复习 ──
const reviewCmd = program
  .command('review')
  .description('FSRS-5 复习队列')
  .option('-l, --limit <n>', '数量', '12');
reviewCmd.action(run((client, opts: AnyOpts) => reviewList(client, { limit: toInt(opts.limit) })));
reviewCmd
  .command('mark [name...]')
  .description('标记复习 (rating: 1=忘记 2=吃力 3=顺利 4=轻松)')
  .option('-r, --rating <n>', '1-4', '3')
  .action(run((client, opts: AnyOpts, args) => reviewMark(client, { rating: toInt(opts.rating) }, args)));

// ── 洞察 ──
program
  .command('synthesize [topic...]')
  .description('主题综合报告')
  .option('-d, --depth <n>', '深度 1-5', '2')
  .action(run(synthesize));

program
  .command('topics')
  .description('选题推荐')
  .option('-c, --count <n>', '数量', '5')
  .action(run((client, opts: AnyOpts) => topics(client, { count: toInt(opts.count) })));

program
  .command('draft <action> [target...]')
  .description(
    '草稿: new <选题> 生成 / list / show <id> / update <id> 改标题或正文 / delete <id> 删除 / publish <id> 入库 / wechat <id> 投公众号。' +
      'new 的选题串格式: 第一行=选题行,可附「## 原文」段(H2 标题+正文)作为写作素材',
  )
  .option('--account <name>', '目标公众号(new/wechat)')
  .option('--file <path>', 'new: 选题文件(可含 ## 原文 段,绕 argv 长度限制) / update: 新正文路径("-"=stdin)')
  .option('--title <t>', 'update: 新标题')
  .option('-y, --yes', 'delete: 跳过确认')
  .option('--status <s>', '状态过滤(list)')
  .option('-p, --page <n>', '页码(list)', '1')
  .option('-s, --size <n>', '每页(list)', '20')
  .option('--digest <text>', '摘要(wechat,可选)')
  .option('--author <name>', '笔名(wechat,可选)')
  .option('--cover <mode>', '封面策略(wechat): ai=AI后台出图(默认) / auto=服务端兜底 / provided=用号配置封面 / none', 'ai')
  .option('--cover-prompt <text>', 'AI封面画面提示(cover=ai可选,直传yyps;不填则读全文提炼)')
  .action(run((client, opts: AnyOpts, args) => draft(client, opts, args)));

program
  .command('gaps')
  .description('知识缺口(被多次搜索但无结果)')
  .option('-d, --days <n>', '回溯天数', '30')
  .action(run((client, opts: AnyOpts) => gaps(client, { days: toInt(opts.days) })));

program
  .command('feedback [page...]')
  .description('对页面/实体打反馈 (positive|negative)')
  .action(run(feedback));

program
  .command('daily')
  .description('每日活动摘要')
  .option('-d, --days <n>', '回溯天数', '1')
  .action(run((client, opts: AnyOpts) => daily(client, { days: toInt(opts.days) })));

// ── 钩子(跨平台,替代 exomind-context.sh)──
program
  .command('hook')
  .description('UserPromptSubmit 钩子(由 Claude Code 调用,非手动)')
  .action(async (...a: unknown[]) => {
    const command = a[a.length - 1] as Command;
    const root = rootOptions(command);
    setJsonMode(false);
    const cfg = resolveConfig({ baseUrl: root.baseUrl as string | undefined, apiKey: root.apiKey as string | undefined });
    const client = new ApiClient(cfg);
    try {
      await runHook(client);
    } catch (e) {
      // 钩子失败绝不阻塞用户的 prompt
      process.stderr.write(`[exomind hook] ${e instanceof Error ? e.message : String(e)}\n`);
    }
    // 不 process.exit(0) 硬退:Windows 上退出瞬间若有 libuv async 句柄(stdio 管道等)
    // 尚在关闭流程,强退命中 src\win\async.c:94 断言崩溃(0.38.1 Windows 实报)。
    // 异步收尾后句柄均已清理(api.ts 定时器 finally 清、detached child unref),
    // 事件循环自然排空退出,退出码默认 0。
  });

// ── SessionStart 接力注入(R32-1,P3 handoff 读出侧;服务端未上线时静默)──
program
  .command('hook-session-start')
  .description('会话首帧接力注入(由 install 配置的 hook 调用,非手动):拉 handoff 包进上下文')
  .action(async () => {
    await runSessionStartStandalone(); // 内部全程静默,绝不阻塞会话启动
    // 同 hook:不 process.exit(0),自然退出(Windows libuv async.c:94 断言)
  });

// ── SessionEnd 采集探针(P3 会话编译前置,纯本地零 token)──
program
  .command('hook-session-end')
  .description('SessionEnd 事件采集(由 install 配置的 hook 调用,非手动):落 ~/.exomind/sessions/events.jsonl')
  .action(async () => {
    // 与 hook 同哲学:任何失败绝不阻塞会话结束路径
    try {
      await runSessionEndHook();
    } catch {
      /* ignore */
    }
    // 同 hook:不 process.exit(0),自然退出(Windows libuv async.c:94 断言)
  });

// ── MCP server(把核心命令暴露为 typed tool,补"能力层")──
program
  .command('mcp')
  .description('启动 stdio MCP server(供 Claude Code/OpenCode/Cursor 作为 MCP 工具接入)')
  .action(async (...a: unknown[]) => {
    const command = a[a.length - 1] as Command;
    const root = rootOptions(command);
    setJsonMode(false);
    const cfg = resolveConfig({
      baseUrl: root.baseUrl as string | undefined,
      apiKey: root.apiKey as string | undefined,
    });
    const client = new ApiClient(cfg, MCP_ORIGIN); // MCP = Agent 替用户干活，请求自报身份（X-Exo-Origin）
    await runMcpServer(client);
  });

// ── 安装 skill + hook ──
program
  .command('install')
  .description('安装 skill + hook + MCP(各宿主);默认全装(OpenClaw 按存在自动检测),--host 选单宿主')
  .option('--host <h>', '只装某个宿主: claude | codex | opencode | openclaw(缺省全装)')
  .option('--no-skill', '不刷新 skill(不删已有)')
  .option('--no-hook', '不写 UserPromptSubmit hook(仅 Claude)')
  .option('--no-mcp', '不写 MCP server 配置')
  .action(run(installCmd));

program
  .command('doctor')
  .description('诊断各宿主 skill/hook/MCP/鉴权 状态(install 后排查)')
  .action(run(doctor));

async function main(): Promise<void> {
  // 版本标志(第一个参数):-v / --version → 直接出版本(与 exomind 小写短选项风格一致)。
  // -V 由 commander 默认提供。放首位才生效,避免误吞命令参数。
  const first = process.argv[2];
  if (first && /^(-v|--version)$/.test(first)) {
    console.log(VERSION);
    process.exit(0);
  }
  await program.parseAsync(process.argv);
}

main().catch((e) => handleError(e));
