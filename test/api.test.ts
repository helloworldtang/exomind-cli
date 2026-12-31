import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient, ApiError, describeErrorBody, isTransientError } from '../src/api';

const origFetch = global.fetch;

function mockFetch(impl: (url: string, init?: RequestInit) => { ok: boolean; status: number; statusText?: string; headers?: Record<string, string>; text: () => Promise<string> }): void {
  global.fetch = ((url: string, init?: RequestInit) => {
    const r = impl(url, init);
    return Promise.resolve({ ...r, headers: new Headers(r.headers || {}) });
  }) as typeof fetch;
}

afterEach(() => {
  global.fetch = origFetch;
});

describe('ApiClient', () => {
  test('无 key 抛 401', async () => {
    const c = new ApiClient({ base_url: 'https://x', api_key: '' });
    await assert.rejects(
      () => c.get('/stats'),
      (e: unknown) => e instanceof ApiError && (e as ApiError).status === 401,
    );
  });

  test('非 2xx 抛 ApiError 且归一 detail', async () => {
    mockFetch(() => ({ ok: false, status: 401, statusText: 'Unauthorized', text: async () => JSON.stringify({ detail: '无效的 API Key' }) }));
    const c = new ApiClient({ base_url: 'https://x', api_key: 'k' });
    await assert.rejects(
      () => c.get('/stats'),
      (e: unknown) => e instanceof ApiError && (e as ApiError).status === 401 && /无效/.test((e as ApiError).detail),
    );
  });

  test('422 detail 为 FastAPI 校验数组(pydantic value_error)时压成"字段: 人话",不再 [object Object]', async () => {
    // 服务端 IngestRequest._check_size_limits 对超 3 万字符 raise ValueError → FastAPI 422,detail 是数组
    mockFetch(() => ({
      ok: false, status: 422, statusText: 'Unprocessable Entity',
      text: async () => JSON.stringify({
        detail: [{
          type: 'value_error', loc: ['body', 'content'],
          msg: 'Value error, 内容太长（32912 字符），单次最多 30000 字符——超长内容请拆成几次存入，每次都会被 AI 完整解析',
          input: { content: 'x'.repeat(50) }, ctx: { error: {} },
        }],
      }),
    }));
    const c = new ApiClient({ base_url: 'https://x', api_key: 'k' });
    const e = await c.post('/ingest', { content: 'x' }).catch((err: unknown) => err);
    assert.ok(e instanceof ApiError && e.status === 422);
    const msg = (e as ApiError).message;
    assert.ok(!/\[object Object\]/.test(msg), `仍有 [object Object]: ${msg}`);
    assert.ok(/内容太长.*拆成几次存入/.test(msg), `服务端提示没带出来: ${msg}`);
    assert.ok(!/Value error/.test(msg), 'pydantic "Value error, " 前缀应剥掉');
    assert.ok(/^HTTP 422: content: /.test(msg), `loc 应作字段前缀: ${msg}`);
  });

  test('describeErrorBody: 字符串直通;单错对象取 msg;数组多条去重"；"连接;都没有回落 message / JSON', () => {
    assert.equal(describeErrorBody({ detail: '无效的 API Key' }), '无效的 API Key');
    assert.equal(describeErrorBody({ detail: { msg: 'Value error, 标题太长（最多 200 字符）', loc: ['body', 'title'] } }), 'title: 标题太长（最多 200 字符）');
    assert.equal(
      describeErrorBody({ detail: [
        { type: 'missing', loc: ['body', 'content'], msg: 'Field required' },
        { type: 'missing', loc: ['body', 'content'], msg: 'Field required' },
        { type: 'value_error', loc: ['body', 'tags'], msg: 'Value error, 标签最多 20 个' },
      ] }),
      'content: Field required；tags: 标签最多 20 个',
    );
    assert.equal(describeErrorBody({ message: 'oops' }), 'oops');
    assert.equal(describeErrorBody({ detail: 42 }), '42');
    assert.equal(describeErrorBody({ foo: 1 }), '{"foo":1}');
    assert.equal(describeErrorBody(null), ''); // 字面量 null:交调用方回落原文,不抛
  });

  test('错误体是字面量 null 时保留原始文本,不变成空 detail', async () => {
    mockFetch(() => ({ ok: false, status: 500, statusText: 'Internal Server Error', text: async () => 'null' }));
    const c = new ApiClient({ base_url: 'https://x', api_key: 'k' });
    const e = await c.get('/stats').catch((err: unknown) => err);
    assert.ok(e instanceof ApiError && (e as ApiError).message === 'HTTP 500: null');
  });

  test('200 解析 JSON', async () => {
    mockFetch(() => ({ ok: true, status: 200, text: async () => JSON.stringify({ a: 1 }) }));
    const c = new ApiClient({ base_url: 'https://x', api_key: 'k' });
    const r = await c.get('/x');
    assert.equal(r.a, 1);
  });

  test('GET 拼接 query string', async () => {
    let called = '';
    mockFetch((url) => {
      called = url;
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const c = new ApiClient({ base_url: 'https://x.test', api_key: 'k' });
    await c.get('/search', { q: 'redis', limit: 5, hybrid: false });
    assert.match(called, /^https:\/\/x\.test\/search\?/);
    assert.match(called, /q=redis/);
    assert.match(called, /limit=5/);
  });

  test('POST 带 Bearer + JSON body', async () => {
    let headers: HeadersInit | undefined;
    let body: BodyInit | undefined;
    mockFetch((_url, init) => {
      headers = init?.headers;
      body = init?.body;
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const c = new ApiClient({ base_url: 'https://x', api_key: 'sk_test' });
    await c.post('/ingest', { content: 'hello' });
    const h = headers as Record<string, string>;
    assert.equal(h.Authorization, 'Bearer sk_test');
    assert.equal(h['Content-Type'], 'application/json');
    assert.equal(JSON.parse(body as string).content, 'hello');
  });

  test('origin 自报身份：传了才发 X-Exo-Origin，省略不发（本人用 CLI 不自报）', async () => {
    let seen: Record<string, string> | undefined;
    mockFetch((_url, init) => {
      seen = init?.headers as Record<string, string>;
      return { ok: true, status: 200, text: async () => '{}' };
    });
    await new ApiClient({ base_url: 'https://x', api_key: 'k' }).get('/stats');
    assert.equal(seen!['X-Exo-Origin'], undefined);
    assert.equal(seen!['User-Agent'].startsWith('exomind-cli/'), true, 'UA 家族不变（服务端按它分桶）');
    await new ApiClient({ base_url: 'https://x', api_key: 'k' }, 'mcp').get('/stats');
    assert.equal(seen!['X-Exo-Origin'], 'mcp');
    // MCP 是另一个客户端：UA 也自成一家（访问日志只记 ua=，共用 UA 分不开这两路流量）
    assert.match(seen!['User-Agent'], /^exomind-mcp\/\d+\.\d+\.\d+/);
  });

  test('非 2xx 收集响应头(小写)+ 解析 body', async () => {
    mockFetch(() => ({
      ok: false, status: 429, statusText: 'Too Many Requests',
      headers: { 'Retry-After': '5', 'RateLimit-Reset': '999' },
      text: async () => JSON.stringify({ detail: '配额满', type: 'daily_quota', reset: 999 }),
    }));
    const c = new ApiClient({ base_url: 'https://x', api_key: 'k' });
    await assert.rejects(
      () => c.get('/ingest'),
      (e: unknown) => {
        if (!(e instanceof ApiError) || e.status !== 429) return false;
        const ae = e as ApiError;
        return ae.headers['retry-after'] === '5'
          && ae.headers['ratelimit-reset'] === '999'
          && ae.body?.type === 'daily_quota';
      },
    );
  });

  test('GET 瞬时错误(503)自动重试后成功——query/search 等读命令不再一撞 5xx 即败', async () => {
    let calls = 0;
    mockFetch(() => {
      calls++;
      if (calls === 1) return { ok: false, status: 503, statusText: 'unavailable', text: async () => 'Service Unavailable' };
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: 1 }) };
    });
    const c = new ApiClient({ base_url: 'https://x', api_key: 'k' });
    const r = await c.get('/search', { q: 'x' });
    assert.equal(r.ok, 1);
    assert.equal(calls, 2);
  });

  test('GET retries:0 → 瞬时错误直接抛(hook 等绝对 deadline 场景)', async () => {
    let calls = 0;
    mockFetch(() => {
      calls++;
      return { ok: false, status: 502, statusText: 'bad gw', text: async () => 'x' };
    });
    const c = new ApiClient({ base_url: 'https://x', api_key: 'k' });
    await assert.rejects(() => c.get('/keywords', undefined, { retries: 0 }));
    assert.equal(calls, 1, '不重试');
  });

  test('GET 超时不重试(重试只会再等一个满超时);网络错误重试', async () => {
    let calls = 0;
    global.fetch = (async () => {
      calls++;
      throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    }) as typeof fetch;
    const c = new ApiClient({ base_url: 'https://x', api_key: 'k' });
    await assert.rejects(
      () => c.get('/x', undefined, { timeoutMs: 50 }),
      (e: unknown) => e instanceof ApiError && e.status === 0 && (e as ApiError).timedOut === true,
    );
    assert.equal(calls, 1, '超时(AbortError)不进重试');

    let netCalls = 0;
    global.fetch = (async () => {
      netCalls++;
      if (netCalls === 1) throw new Error('ECONNRESET');
      return { ok: true, status: 200, text: async () => '{}' } as any;
    }) as typeof fetch;
    assert.deepEqual(await c.get('/x'), {});
    assert.equal(netCalls, 2, '网络故障(非超时)重试');
  });

  test('GET 429 不走内置重试(限流交给调用方按 Retry-After 处理)', async () => {
    let calls = 0;
    mockFetch(() => {
      calls++;
      return { ok: false, status: 429, statusText: 'Too Many Requests', text: async () => JSON.stringify({ detail: '限流' }) };
    });
    const c = new ApiClient({ base_url: 'https://x', api_key: 'k' });
    await assert.rejects(() => c.get('/x'));
    assert.equal(calls, 1);
  });

  test('isTransientError: 5xx/网络=真;超时/429/4xx=假', () => {
    assert.ok(isTransientError(new ApiError(502, 'x')));
    assert.ok(isTransientError(new ApiError(503, 'x')));
    assert.ok(isTransientError(new ApiError(504, 'x')));
    assert.ok(isTransientError(new ApiError(0, '网络错误')));
    assert.ok(!isTransientError(new ApiError(0, '超时', {}, null, true)), '超时不重试');
    assert.ok(!isTransientError(new ApiError(429, 'x')));
    assert.ok(!isTransientError(new ApiError(404, 'x')));
    assert.ok(!isTransientError(new Error('普通错')));
  });
});

describe('ApiClient UA', () => {
  test('每个请求带 exomind-cli/<version> UA(服务端日志分桶依据,替代默认 node)', async () => {
    let seen: Record<string, string> | undefined;
    global.fetch = (async (_u: string, init?: RequestInit) => {
      seen = init?.headers as Record<string, string>;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const pkg = (await import('../package.json', { with: { type: 'json' } })).default;
    const c = new ApiClient({ base_url: 'https://x', api_key: 'k' });
    await c.get('/ping');
    assert.equal(seen?.['User-Agent'], `exomind-cli/${pkg.version}`);
  });
});
