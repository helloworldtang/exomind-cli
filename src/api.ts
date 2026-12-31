/** HTTP 客户端: 基于 Node 18+ 全局 fetch,统一 Bearer 认证 + 错误归一。 */
import pkg from '../package.json' assert { type: 'json' };
import type { Config } from './config';

/** 长操作超时(ingest/query/synthesize): 优先 EXOMIND_TIMEOUT_MS 环境变量,否则用默认值。 */
export function opTimeout(defaultMs: number): number {
  const n = Number(process.env.EXOMIND_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : defaultMs;
}

export class ApiError extends Error {
  status: number;
  detail: string;
  headers: Record<string, string>;
  body: any;
  /** true = 客户端主动超时中止(AbortError),非网络故障;重试只会再等一个满超时,不重试。 */
  timedOut?: boolean;
  constructor(
    status: number,
    detail: string,
    headers: Record<string, string> = {},
    body: any = null,
    timedOut = false,
  ) {
    super(`HTTP ${status}: ${detail}`);
    this.status = status;
    this.detail = detail;
    this.headers = headers;
    this.body = body;
    this.timedOut = timedOut;
  }
}

/** 把服务端错误体压成一句人话,作为 ApiError.detail。
 *
 * FastAPI 的 `detail` 有三形:字符串(HTTPException)、pydantic 单错对象 `{msg, loc}`
 * (model_validator)、请求校验错误数组 `[{msg, loc, type}]`。后两形此前直接
 * `String(detail)` 成 "[object Object]"——服务端"内容太长请拆分"的提示到不了用户,
 * 排查只能靠翻服务端代码(2026-12-31 实锤)。
 *
 * 规则:数组逐项取 msg 去重后用"；"连接;对象取 msg 并剥掉 pydantic 的
 * "Value error, " 前缀;loc 去掉 'body' 前缀后作"字段: 消息";都没有则回落
 * `message` / 整个 JSON。 */
export function describeErrorBody(body: any): string {
  const one = (x: any): string | null => {
    if (x == null) return null;
    if (typeof x === 'string') return x;
    if (Array.isArray(x)) {
      const parts = [...new Set(x.map(one).filter((s): s is string => !!s))];
      return parts.length ? parts.join('；') : null;
    }
    if (typeof x === 'object') {
      if (typeof x.msg !== 'string') return null;
      const msg = x.msg.replace(/^Value error,\s*/, '');
      const loc = Array.isArray(x.loc) ? x.loc.filter((p: unknown) => typeof p === 'string' && p !== 'body') : [];
      return loc.length ? `${loc.join('.')}: ${msg}` : msg;
    }
    return String(x);
  };
  if (!body || typeof body !== 'object') return String(body ?? '');
  return one(body.detail) ?? (typeof body.message === 'string' ? body.message : null) ?? JSON.stringify(body);
}

/** 瞬时错误(502/503/504/网络故障,不含超时与 429):值得退避重试。
 *  429 不在此列——限流是"稍等再来",由调用方按 Retry-After 处理(retryWith429)。 */
export function isTransientError(e: unknown): boolean {
  return (
    e instanceof ApiError &&
    ([502, 503, 504].includes(e.status) || (e.status === 0 && !e.timedOut))
  );
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 瞬时错误(502/503/504/网络/超时)指数退避重试(1s/2s…,默认 3 次)。
 *  注:此函数把超时(status 0 含 AbortError)也当瞬时——供显式控制超时的调用方用;
 *  ApiClient.get 的内置重试用 isTransientError(不含超时),避免把满超时翻倍。 */
export async function retryTransient<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (e: any) {
      lastErr = e;
      const transient = e instanceof ApiError && ([502, 503, 504].includes(e.status) || e.status === 0);
      if (transient && attempt < maxAttempts) {
        await sleep(Math.pow(2, attempt - 1) * 1000);
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  timeoutMs?: number;
  text?: boolean; // 返回原始文本而非 JSON
  /** GET 瞬时错误(502/503/504/网络)重试次数,仅 get() 生效。
   *  默认 2(query/search/entity 等读命令幂等,安全可重试);
   *  hook 等自带绝对 deadline 的场景传 0,保证 R10 的 3s 上限不被重试撑破。 */
  retries?: number;
}

type QueryValue = string | number | boolean | undefined | null;

export class ApiClient {
  /**
   * @param origin 请求来源身份（`X-Exo-Origin`，2026-11-27）。省略 = 用户本人在用 CLI；
   *   MCP 服务传 `mcp`——它是 Agent 替用户干活，服务端据此把「Agent 替他问了/存了什么」
   *   与「用户本人问了/存了什么」分开记（简报找回卡只认本人查询，MCP 会话笔记不进简报）。
   *   UA 说「哪个程序」（MCP 与 CLI 同为 exomind-cli/<版本>），origin 说「替谁干活」。
   */
  constructor(
    private cfg: Config,
    private origin = '',
  ) {}

  /** 请求头里的客户端名：UA 说「哪个客户端」，origin 说「替谁干活」（UA 标准：线上日志按 ua= 分清
   *  每条流量来自哪个客户端/版本）。MCP 是与命令行不同的客户端——Agent 的工具调用，不是人/脚本
   *  敲的命令——即便同在一个包里也发自己的 UA：exomind-mcp/<版本>；命令行与 hook 仍是
   *  exomind-cli/<版本>。服务端访问日志只记 ua=，共用 UA 就分不开这两路流量。 */
  private uaName(): string {
    return `exomind-${this.origin || 'cli'}`;
  }

  private ensureKey(): void {
    if (!this.cfg.api_key) {
      throw new ApiError(401, '未登录。请先运行 `exomind login`,或设置环境变量 EXOMIND_API_KEY。');
    }
  }

  private buildUrl(p: string, query?: Record<string, QueryValue>): string {
    const base = this.cfg.base_url.replace(/\/+$/, '');
    const path_ = p.startsWith('/') ? p : `/${p}`;
    let u = `${base}${path_}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') params.append(k, String(v));
      }
      const qs = params.toString();
      if (qs) u += `?${qs}`;
    }
    return u;
  }

  async request(method: string, p: string, opts: RequestOptions = {}): Promise<any> {
    this.ensureKey();
    const controller = new AbortController();
    const timeout = opts.timeoutMs ?? 30000;
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(this.buildUrl(p, opts.query), {
        method,
        headers: {
          Authorization: `Bearer ${this.cfg.api_key}`,
          // 显式 UA 替代 undici 默认的 "node"(2026-11-09):服务端日志按此分桶
          // CLI 流量,版本随发版自动携带——老版本机器继续发 "node",天然分桶过渡。
          'User-Agent': `${this.uaName()}/${pkg.version}`,
          ...(this.origin ? { 'X-Exo-Origin': this.origin } : {}),
          ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        const headers: Record<string, string> = {};
        res.headers?.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        let detail = text || res.statusText;
        let body: any = null;
        try {
          body = JSON.parse(text);
          detail = describeErrorBody(body) || text || res.statusText; // 字面量 null 等压不出东西时保留原文
        } catch {
          /* 保留原始文本 */
        }
        throw new ApiError(res.status, String(detail).slice(0, 800), headers, body);
      }
      if (opts.text) return text;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    } catch (e: any) {
      if (e instanceof ApiError) throw e;
      if (e?.name === 'AbortError') {
        throw new ApiError(0, `请求超时 (${timeout}ms): ${method} ${p}`, {}, null, true);
      }
      throw new ApiError(0, `网络错误: ${e?.message || String(e)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async get(p: string, query?: Record<string, QueryValue>, opts?: Omit<RequestOptions, 'query' | 'body'>): Promise<any> {
    const retries = opts?.retries ?? 2;
    let attempt = 0;
    for (;;) {
      try {
        return await this.request('GET', p, { ...opts, query });
      } catch (e) {
        // 读命令的瞬时错误统一在此重试(此前只有 ingest 链路有重试,query/search
        // 撞 502-504 直接失败)。退避短(0.5s/1s)且静默——不给每条命令加噪声。
        if (!isTransientError(e) || attempt >= retries) throw e;
        await sleep(500 * Math.pow(2, attempt));
        attempt++;
      }
    }
  }

  post(p: string, body?: unknown, opts?: Omit<RequestOptions, 'body' | 'query'>): Promise<any> {
    return this.request('POST', p, { ...opts, body });
  }

  put(p: string, body?: unknown, opts?: Omit<RequestOptions, 'body' | 'query'>): Promise<any> {
    return this.request('PUT', p, { ...opts, body });
  }

  del(p: string, opts?: Omit<RequestOptions, 'query' | 'body'>): Promise<any> {
    return this.request('DELETE', p, opts);
  }
}
