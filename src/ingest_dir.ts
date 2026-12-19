/** exomind ingest --dir: 目录批量 + 增量(内容哈希 manifest 去重)。
 *  异步模式:并发提交 /ingest/async(秒回 job_id)→ 轮询 /ingest/status 直到全 done/failed → 汇总。
 *  根治大文件同步 ingest 超 nginx 300s 的 504;并发提交受 --concurrency 控制。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ApiClient } from './api';
import { opTimeout, ApiError, isTransientError } from './api';
import { sha256, deriveClientKey, loadManifest, saveManifest, cleanupStale, recordFile, acquireManifestLock, type Manifest } from './manifest';
import { invalidateKeywordCache } from './config';
import { readFileText } from './io';
import { spoolEntry } from './spool';
import { output, green, red, dim } from './format';
import { projectSignals } from './project_anchor';

export interface DirOpts {
  tag?: string[];
  recursive?: boolean;
  pattern?: string;
  force?: boolean;
  concurrency?: number;
}

/** 简单 glob → RegExp,仅用于文件名匹配(* → .*, ? → .)。 */
export function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

/** 遍历目录,返回匹配的文件绝对路径(已排序)。跳过隐藏文件/目录(.开头)。 */
export function walkDir(dir: string, recursive: boolean, pattern: string): string[] {
  const rx = globToRegex(pattern);
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (recursive) walk(full);
      } else if (e.isFile() && rx.test(e.name)) {
        out.push(full);
      }
    }
  };
  walk(path.resolve(dir));
  return out.sort();
}

/** 从首个 H1 或文件名推导标题。 */
export function deriveTitle(file: string, content: string): string {
  for (const line of content.split('\n')) {
    const m = line.match(/^#\s+(.+?)\s*$/);
    if (m) return m[1].trim();
  }
  return path.basename(file).replace(/\.[^.]+$/, '');
}

export interface DirPlan {
  toIngest: { path: string; content: string; title: string; hash: string; tags?: string[] }[];
  toSkip: string[];
}

/** 读取文件并分类: hash 变了/新增/--force → 摄入;否则跳过。 */
export function planIngestest(files: string[], manifest: Manifest, force: boolean): DirPlan {
  const toIngest: DirPlan['toIngest'] = [];
  const toSkip: string[] = [];
  for (const f of files) {
    let content: string;
    try {
      content = readFileText(f);
    } catch {
      continue; // 读不了的文件跳过
    }
    const hash = sha256(content);
    const prev = manifest[f];
    if (!force && prev && prev.hash === hash) {
      toSkip.push(f);
    } else {
      toIngest.push({ path: f, content, title: deriveTitle(f, content), hash });
    }
  }
  return { toIngest, toSkip };
}

/** 并发执行 worker,限制同时在途数量(共享游标模式:N 个 worker 争抢递增游标取任务)。 */
export async function mapWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const size = items.length;
  const n = Math.max(1, Math.min(concurrency, size));
  let next = 0;
  const runners: Promise<void>[] = [];
  for (let w = 0; w < n; w++) {
    runners.push(
      (async () => {
        while (true) {
          const idx = next++;
          if (idx >= size) break;
          await worker(items[idx], idx);
        }
      })(),
    );
  }
  await Promise.all(runners);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 是否处于"挂起到次日"状态(供 SIGINT handler 判断是否保存进度)。 */
let suspended = false;

/** 友好错误文案:502/503/504/网络 → 人话;其它截断 message(避免吐裸 nginx HTML)。 */
export function friendlyMsg(e: Error): string {
  if (e instanceof ApiError) {
    if (e.status === 504) return '服务器处理超时';
    if (e.status === 502) return '网关异常';
    if (e.status === 503) return '服务暂不可用';
    if (e.status === 0) return '网络错误';
  }
  return (e.message || String(e)).slice(0, 200);
}

/** 提交 + 限流/瞬时错误重试(POST /ingest 或 /ingest/async):
 *  - 429 rate_limit 与无 type 的 429(中间件频率窗/nginx 限流):Retry-After 秒级退避(上限 60s),最多 5 次。
 *  - 429 daily_quota:挂起到次日 0 点续跑,最多 3 个自然日。
 *  - 502/503/504/网络:指数退避(1s/2s/4s),最多 3 次。
 *  - 其它:原样抛出。 */
export async function ingestWithRetry(
  client: ApiClient,
  payload: unknown,
  timeoutMs: number,
  url: string = '/ingest',
): Promise<any> {
  let rateAttempts = 0;
  let quotaWaits = 0;
  let transientAttempts = 0;
  while (true) {
    try {
      const res = await client.post(url, payload, { timeoutMs });
      invalidateKeywordCache(); // 摄入成功 → hook 的关键词缓存失效,新实体/别名立即可匹配(单条/--fast/--dir 共用此路径)
      return res;
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.status === 429) {
        const type = e.body?.type;
        if (type === 'daily_quota') {
          if (++quotaWaits > 3) throw new ApiError(429, '配额连续 3 个自然日未恢复,放弃');
          await suspendUntilMidnight(Number(e.body?.reset ?? 0));
          continue;
        }
        // rate_limit(并发闸/频率窗)与无 type 的 429(如 nginx 限流)一律退避重试,等待上限 60s
        if (type === 'rate_limit' || type === undefined) {
          if (++rateAttempts >= 5) throw new ApiError(429, '限流,重试 5 次仍失败');
          const retry = Math.min(Number(e.headers['retry-after'] ?? e.body?.retry_after ?? 5), 60);
          const label = type === undefined ? '请求频率超限' : '并发限流';
          process.stderr.write(dim(`  ⏸ ${label},${retry}s 后重试\n`));
          await sleep(retry * 1000);
          continue;
        }
        throw e;
      }
      // 502/503/504/网络:瞬时错误,指数退避,最多 3 次
      if ([502, 503, 504].includes(e.status) || e.status === 0) {
        if (++transientAttempts > 3) throw e;
        const backoff = Math.pow(2, transientAttempts - 1) * 1000;
        process.stderr.write(dim(`  ⏸ ${friendlyMsg(e)},${backoff / 1000}s 后重试 (${transientAttempts}/3)\n`));
        await sleep(backoff);
        continue;
      }
      throw e;
    }
  }
}

/** 预估摄入后的服务端标题(与 exo/sources/text.py pick_default_title 同源):
 *  --title 优先;否则前 5 行内首个非空行,剥行首 markdown 噪声,截 80 字符。
 *  供超时回查 /ingest/recent 时按标题对账。 */
export function expectedTitles(title: string | undefined, content: string): string[] {
  const out = new Set<string>();
  if (title?.trim()) return [title.trim()]; // 带 title 时服务端只记 title,多候选反会误命中
  for (const line of content.split('\n').slice(0, 5)) {
    const cleaned = line.replace(/^[#>*\-–—`=|~\s]+/u, '').trim();
    if (cleaned) {
      out.add(cleaned.slice(0, 80));
      break;
    }
  }
  return [...out];
}

/** 超时后回查「最近存入」:响应在路上丢失时摄入可能早已成功(2026-10-16 事故:
 *  服务端 52s 返回 200,客户端没收到,干等满超时误报失败)。
 *  命中(标题吻合 + 时间晚于提交 - 60s 钟差容忍 + 非消化中/失败)返回该条目,
 *  未命中/回查自身失败返回 null——回查失败不放大错误,按原超时抛出。 */
export async function verifyIngestRecent(
  client: ApiClient,
  expected: string[],
  startedAtMs: number,
): Promise<any | null> {
  try {
    const r = await client.get('/ingest/recent', { limit: 20 });
    for (const it of r?.items ?? []) {
      if (!it?.title || it.status === 'digesting' || it.status === 'failed') continue;
      const ts = Date.parse(it.timestamp ?? '');
      if (!Number.isFinite(ts) || ts < startedAtMs - 60_000) continue;
      if (expected.includes(String(it.title).trim())) return it;
    }
  } catch {
    /* 回查失败不放大:调用方按原超时错误抛出 */
  }
  return null;
}

/** fallback(无服务端 Retry-After)退避在 [base, 2×base) 均匀抖动。
 *  雷群破解:12-01 线上实证,--dir 大批量多任务齐步走(同相位固定 5s 重试)
 *  持续撞 nginx 严格漏桶,单日单客户端 1062 次 429(与 200 几乎五五开);
 *  相位错开后首轮即散开,后续轮询不再同步撞墙。
 *  服务端显式 Retry-After 是精确指示,不抖、原样遵守。 */
export function jitteredFallbackWait(baseSec: number, rand: number = Math.random()): number {
  return baseSec * (1 + rand);
}

/** 429 限流退避重试(Retry-After 秒级,上限 60s,默认 3 次)。
 *  与 retryTransient(502/503/504/网络)互补:限流是"稍等再来"不是瞬时故障。
 *  曾经 poll/query/search 撞 429 直接抛,--dir 轮询循环吞错后 2s 一轮
 *  42 并发 ≈760/min 自锁成风暴(2026-09-02 线上事故),此函数即根治。 */
export async function retryWith429<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 429 || attempt >= maxAttempts) throw e;
      const raw = Number(e.headers['retry-after'] ?? e.body?.retry_after ?? NaN);
      const hasExplicit = Number.isFinite(raw) && raw > 0;
      const wait = Math.min(hasExplicit ? raw : jitteredFallbackWait(5), 60);
      process.stderr.write(dim(`  ⏸ 请求频率超限,${wait.toFixed(1)}s 后重试 (${attempt}/${maxAttempts})\n`));
      await sleep(wait * 1000);
    }
  }
}

/** 瞬时错误指数退避重试(实现在 api.ts,与 ApiClient 共用一套瞬时判定)。 */
export { retryTransient } from './api';

/** 挂起到次日 0 点(由 reset epoch 指定),期间打印剩余分钟倒计时。 */
async function suspendUntilMidnight(resetEpoch: number): Promise<void> {
  suspended = true;
  const now = Date.now();
  const waitMs = resetEpoch > 0 ? Math.max(1000, resetEpoch * 1000 - now) : 60 * 1000;
  process.stderr.write(
    dim(`  ⏸ 今日配额已满,挂起到次日 0 点续跑(约 ${Math.ceil(waitMs / 60000)} 分钟)\n`),
  );
  process.stderr.write(dim('  Ctrl+C 可安全退出(已保存进度),次日重跑同命令即可续跑\n'));
  const start = Date.now();
  while (Date.now() - start < waitMs) {
    const remaining = waitMs - (Date.now() - start);
    await sleep(Math.min(60000, remaining));
    const remainMin = Math.ceil((waitMs - (Date.now() - start)) / 60000);
    if (remainMin > 0) process.stderr.write(`\r  ${dim(`剩余约 ${remainMin} 分钟`)}        `);
  }
  process.stderr.write(`\n  ${dim('到达 0 点,继续摄入…')}\n`);
  suspended = false;
}

interface PendingJob {
  file: DirPlan['toIngest'][number];
  jobId: number;
}

export interface TrackOpts {
  tag?: string[];
  concurrency?: number;
  /** 首轮轮询间隔(ms)与连续失败轮上限——测试注入用,生产走默认(5s,后续轮次按 nextRoundDelay 退避)。 */
  pollIntervalMs?: number;
  maxFailedRounds?: number;
  /** --no-project:false = 不带项目锚点信号(ingest 命令的 opts 透传进来)。 */
  project?: boolean;
}

/** 下一轮询轮间隔:prev × 2,封顶 30s(与单条轮询同一条曲线)。
 *  --dir 曾固定 2s 一轮:并发 3 × LLM 1-3min,一次目录跑轻松打上百次
 *  /ingest/status(2026-11-08 线上实测轮询放大 9.6×/任务)。退避后 2min
 *  目录跑约 7 轮 × N 任务,调用次数降一个数量级。 */
export function nextRoundDelay(prevMs: number): number {
  return Math.min(Math.round(prevMs * 2), 30000);
}

export interface TrackResult {
  added: number;
  updated: number;
  degraded: number;
  failed: number;
  /** 瞬时/网络提交失败且已入本地 spool 的条数(等待 exomind drain 补投)。 */
  spooled: number;
}

/** 提交 + 轮询 + 记账(--dir 与 drain/backfill 共用):
 *  阶段 1 并发提交 /ingest/async(瞬时/网络失败 → 入 spool,断网可补投);
 *  阶段 2 轮询 /ingest/status 直到全 done/failed——连续多轮全军覆没时显式报错退出,
 *  不再静默吞到 10min 总超时(此前 catch{} 只靠 deadline 兜底)。
 *  每 job 完成立即 recordFile/saveManifest(崩溃安全)。 */
export async function submitAndTrack(
  client: ApiClient,
  items: { path: string; content: string; title: string; hash: string; tags?: string[] }[],
  opts: TrackOpts,
  manifest: Manifest,
): Promise<TrackResult> {
  const concurrency = Math.max(1, opts.concurrency ?? 3);
  let pollDelay = opts.pollIntervalMs ?? 5000; // 首轮即查(快任务/续查秒回),后续按 nextRoundDelay 退避
  const maxFailedRounds = opts.maxFailedRounds ?? 5;
  let added = 0;
  let updated = 0;
  let failed = 0;
  let degraded = 0;
  let spooled = 0;

  // 阶段 1:并发提交 /ingest/async,收 job_id
  const pending: PendingJob[] = [];
  // 项目锚点信号(2026-12-19):整批同一项目,只解析一次(平台仓库 id 可能要调 gh),逐文件带上
  const project = opts.project !== false ? projectSignals(process.cwd()) : undefined;
  await mapWithConcurrency(items, concurrency, async (f) => {
    try {
      const res = await ingestWithRetry(
        client,
        // client_key=内容哈希派生:drain 补投/重试同 key,吃服务端第一跳复用(b85e5cf)
        {
          content: f.content,
          title: f.title,
          tags: f.tags ?? opts.tag,
          client_key: deriveClientKey(f.hash),
          ...(project ?? {}),
        },
        30000,
        '/ingest/async',
      );
      pending.push({ file: f, jobId: res.job_id });
    } catch (e) {
      // 瞬时/网络失败(重试耗尽)→ 入本地 spool,`exomind drain` 或下次重跑补投;
      // 429 配额/限流耗尽、4xx 等确定性失败不 spool(重投也一样失败)。
      if (isTransientError(e)) {
        spooled++;
        spoolEntry({ path: f.path, hash: f.hash, title: f.title, tags: f.tags ?? opts.tag, queued_at: new Date().toISOString() });
        process.stderr.write(
          `  ${red('⏸')} ${path.basename(f.path)} 提交失败(网络/网关) — 已入本地队列,稍后 \`exomind drain\` 补投\n`,
        );
      } else {
        failed++;
        process.stderr.write(`  ${red('✗')} ${path.basename(f.path)} 提交失败 — ${friendlyMsg(e as Error)}\n`);
      }
    }
  });

  // 阶段 2:轮询直到全 done/failed
  const totalJobs = pending.length;
  let done = 0;
  let failedRounds = 0; // 连续「整轮全失败」计数(单次轮询失败下轮重试,不计 failed)
  const pollDeadline = Date.now() + opTimeout(600000); // 轮询总超时 10min(EXOMIND_TIMEOUT_MS 可覆盖)
  const inFlight = new Map<number, DirPlan['toIngest'][number]>(
    pending.map((p) => [p.jobId, p.file]),
  );
  while (inFlight.size > 0) {
    if (Date.now() > pollDeadline) {
      for (const [, f] of inFlight) {
        failed++;
        process.stderr.write(`  ${red('✗')} ${path.basename(f.path)} 轮询超时\n`);
      }
      inFlight.clear();
      break;
    }
    let roundOk = 0;
    let roundErr = 0;
    await Promise.all(
      [...inFlight.entries()].map(async ([jobId, f]) => {
        try {
          const s = await retryWith429(() => client.get('/ingest/status', { job_id: jobId }));
          roundOk++; // 状态查询成功(即便 job 还在跑) = 网络通
          if (s.status !== 'done' && s.status !== 'failed') return;
          inFlight.delete(jobId);
          done++;
          if (s.status === 'failed') {
            failed++;
            process.stderr.write(`  ${red('✗')} ${path.basename(f.path)} 处理失败 — ${s.error || '未知错误'}\n`);
            return;
          }
          const prev = manifest[f.path];
          recordFile(manifest, f.path, f.content, f.title, s.extracted === false ? 'degraded' : 'ok');
          saveManifest(manifest);
          if (s.extracted === false) {
            degraded++;
            process.stderr.write(`  ⚠ ${path.basename(f.path)} 降级 — 原文已存,实体抽取待补跑(exomind backfill)\n`);
          } else if (prev) {
            updated++;
            process.stderr.write(`  ${green('✓')} 更新 — 实体 ${s.entities ?? 0}/概念 ${s.concepts ?? 0}\n`);
          } else {
            added++;
            process.stderr.write(`  ${green('✓')} 新增 — 实体 ${s.entities ?? 0}/概念 ${s.concepts ?? 0}\n`);
          }
        } catch {
          roundErr++;
        }
      }),
    );
    // 整轮全失败 → 计数;连续多轮说明服务器不可达,显式报错退出而非干等 10min
    if (roundErr > 0 && roundOk === 0) {
      failedRounds++;
      if (failedRounds >= maxFailedRounds) {
        for (const [, f] of inFlight) {
          failed++;
          process.stderr.write(
            `  ${red('✗')} ${path.basename(f.path)} 轮询连续 ${failedRounds} 轮失败(服务器不可达) — 任务已提交,可能仍在后台处理;网络恢复后重跑核对\n`,
          );
        }
        inFlight.clear();
        break;
      }
    } else {
      failedRounds = 0;
    }
    if (inFlight.size > 0) {
      process.stderr.write(`${dim('⏳')} [完成 ${done}/${totalJobs}] 轮询中…\n`);
      await sleep(pollDelay);
      pollDelay = nextRoundDelay(pollDelay);
    }
  }
  return { added, updated, degraded, failed, spooled };
}

/** 执行目录增量摄入(异步):并发提交 /ingest/async → 轮询 /ingest/status → 汇总。
 *  异步秒回避免大文件 504;manifest 加锁防并发 --dir 互覆(尽力而为,拿不到锁降级告警)。 */
export async function runDirIngestest(client: ApiClient, opts: DirOpts, dir: string): Promise<void> {
  const files = walkDir(dir, !!opts.recursive, opts.pattern || '*.md');
  if (!files.length) {
    console.log(dim(`目录 ${dir} 下无匹配文件。`));
    return;
  }

  const release = acquireManifestLock();
  if (!release) {
    process.stderr.write(
      dim('  ⚠ 另一个 ingest 正在运行(manifest 锁被占),本次无锁运行,结束状态可能被覆盖\n'),
    );
  }
  try {
    const manifest = loadManifest();
    const plan = planIngestest(files, manifest, !!opts.force);
    const total = files.length;
    const concurrency = Math.max(1, opts.concurrency ?? 3);
    process.stderr.write(
      `目录 ${dir}: ${total} 文件 — 待摄入 ${plan.toIngest.length},跳过 ${plan.toSkip.length}(异步,并发提交 ${concurrency})\n`,
    );

    // 挂起期间 Ctrl+C:保存已摄入进度
    const onSigInt = (): void => {
      if (suspended) {
        saveManifest(manifest);
        process.stderr.write('\n已保存进度,退出。次日重跑同命令即可续跑。\n');
      }
      process.exit(130);
    };
    process.on('SIGINT', onSigInt);

    let r: TrackResult;
    try {
      r = await submitAndTrack(client, plan.toIngest, opts, manifest);
      cleanupStale(manifest, dir);
      saveManifest(manifest);
    } finally {
      process.removeListener('SIGINT', onSigInt);
    }

    const { added, updated, degraded, failed, spooled } = r;
    // spooled>0 说明有文件没投出去,不能宣称「全部已是最新」
    const allUpToDate =
      added + updated + degraded === 0 && plan.toSkip.length > 0 && failed === 0 && spooled === 0;
    output(
      { added, updated, degraded, skipped: plan.toSkip.length, failed, spooled, total, dir, allUpToDate },
      () => {
        console.log(
          green('✓ 目录摄入完成') +
            dim(
              `: 新增 ${added} / 更新 ${updated} / 降级 ${degraded} / 跳过 ${plan.toSkip.length} / 失败 ${failed} (共 ${total})`,
            ),
        );
        if (degraded > 0) {
          console.log(
            dim(`（${degraded} 条降级:原文已入库,实体抽取待补——可稍后运行 exomind backfill 补跑）`),
          );
        }
        if (spooled > 0) {
          console.log(dim(`（${spooled} 条因网络/网关失败已入本地队列:exomind drain 补投,或网络恢复后重跑同命令）`));
        }
        if (allUpToDate) {
          console.log(dim('（全部已是最新,无需重摄;除非用户明确要求强制刷新,否则不要加 --force）'));
        }
      },
    );
  } finally {
    release?.();
  }
}
