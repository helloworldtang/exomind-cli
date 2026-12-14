import './_setup_cache';
import { describe, test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { recordFile, type Manifest } from '../src/manifest';
import { ApiError, ApiClient } from '../src/api';

type Mod = typeof import('../src/ingest_dir');
let id!: Mod;
before(async () => {
  id = await import('../src/ingest_dir');
});

describe('ingest_dir', () => {
  test('globToRegex', () => {
    assert.ok(id.globToRegex('*.md').test('a.md'));
    assert.ok(id.globToRegex('*.md').test('a.b.md'));
    assert.ok(!id.globToRegex('*.md').test('a.txt'));
  });

  test('deriveTitle: H1 优先,否则文件名', () => {
    assert.equal(id.deriveTitle('/x/foo.md', '# Foo 标题\n正文'), 'Foo 标题');
    assert.equal(id.deriveTitle('/x/bar.md', '无标题'), 'bar');
  });

  test('walkDir: 匹配 + 递归 + 跳过隐藏', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exo-walk-'));
    fs.writeFileSync(path.join(dir, 'a.md'), '# A');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'x');
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'c.md'), '# C');
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'd.md'), '隐藏');

    const flat = id.walkDir(dir, false, '*.md');
    assert.deepEqual(
      flat.map((p) => path.basename(p)),
      ['a.md'],
    );
    const rec = id.walkDir(dir, true, '*.md');
    assert.deepEqual(
      rec.map((p) => path.basename(p)),
      ['a.md', 'c.md'],
    ); // .git/d.md 被跳过
  });

  test('planIngestest: 新增 → 跳过 → 内容变更 → 更新 → --force', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exo-plan-'));
    const fa = path.join(dir, 'a.md');
    const fb = path.join(dir, 'b.md');
    fs.writeFileSync(fa, 'content A');
    fs.writeFileSync(fb, 'content B');

    // 首次:两个都新增
    let plan = id.planIngestest([fa, fb], {}, false);
    assert.equal(plan.toIngest.length, 2);
    assert.equal(plan.toSkip.length, 0);

    // 记录 a 的 hash(模拟已摄入)
    const manA = {
      [fa]: { hash: plan.toIngest[0].hash, ingested_at: '', title: 'a', size: 9 },
    };
    plan = id.planIngestest([fa, fb], manA, false);
    assert.equal(plan.toSkip.length, 1); // a 跳过
    assert.equal(plan.toIngest.length, 1); // b 新增

    // a 内容变了 → hash 不同 → 进入 toIngest(更新)
    fs.writeFileSync(fa, 'content A CHANGED');
    plan = id.planIngestest([fa, fb], manA, false);
    assert.equal(plan.toIngest.length, 2);

    // --force → 全部摄入
    plan = id.planIngestest([fa, fb], manA, true);
    assert.equal(plan.toIngest.length, 2);
    assert.equal(plan.toSkip.length, 0);
  });

  test('跨模式判重: recordFile(--file 记录) → planIngestest(--dir) 跳过', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exo-xmode-'));
    const f = path.join(dir, 'x.md');
    const raw = '# X\n跨模式判重: --file 摄过的文件, --dir 应跳过';
    fs.writeFileSync(f, raw);

    // 模拟先前用 `exomind ingest --file` 摄入过该文件 → manifest 记录
    const man: Manifest = {};
    recordFile(man, path.resolve(f), raw, 'x');

    // 随后 `exomind ingest --dir` 该目录 → 应跳过(hash 一致)
    const plan = id.planIngestest([f], man, false);
    assert.equal(plan.toSkip.length, 1, '应跳过已摄文件');
    assert.equal(plan.toIngest.length, 0);
  });

  test('ingestWithRetry: rate_limit 退避后重试成功', async () => {
    let calls = 0;
    const fakeClient = {
      post: async () => {
        calls++;
        if (calls === 1) throw new ApiError(429, '并发', { 'retry-after': '0' }, { type: 'rate_limit', retry_after: 0 });
        return { entities: 1, concepts: 2 };
      },
    };
    const r = await id.ingestWithRetry(fakeClient as any, { content: 'x' }, 1000);
    assert.equal(r.entities, 1);
    assert.equal(calls, 2);
  });

  test('ingestWithRetry: 成功后失效 hook 关键词缓存(新实体立即可匹配)', async () => {
    const { CACHE_KEYWORDS } = await import('../src/config');
    fs.mkdirSync(path.dirname(CACHE_KEYWORDS), { recursive: true });
    fs.writeFileSync(CACHE_KEYWORDS, '{"names":["旧实体"],"aliases":[]}');
    const fakeClient = { post: async () => ({ entities: 1, concepts: 0 }) };
    await id.ingestWithRetry(fakeClient as any, { content: 'x' }, 1000);
    assert.equal(fs.existsSync(CACHE_KEYWORDS), false, '摄入成功应删除本地关键词缓存');
  });

  test('ingestWithRetry: 无 type 的 429(中间件频率窗/nginx)也退避重试', async () => {
    let calls = 0;
    const fakeClient = {
      post: async () => {
        calls++;
        if (calls === 1) throw new ApiError(429, '请求过于频繁，请稍后再试', { 'retry-after': '0' });
        return { entities: 3 };
      },
    };
    const r = await id.ingestWithRetry(fakeClient as any, { content: 'x' }, 1000);
    assert.equal(r.entities, 3);
    assert.equal(calls, 2);
  });

  test('ingestWithRetry: 非 429 错误直接抛(不计重试)', async () => {
    const fakeClient = { post: async () => { throw new ApiError(500, 'LLM 截断'); } };
    await assert.rejects(
      () => id.ingestWithRetry(fakeClient as any, { content: 'x' }, 1000),
      (e: unknown) => e instanceof ApiError && (e as ApiError).status === 500,
    );
  });

  test('ingestWithRetry: daily_quota 挂起后重试成功', async () => {
    let calls = 0;
    const fakeClient = {
      post: async () => {
        calls++;
        if (calls === 1) {
          throw new ApiError(429, '配额满', {}, { type: 'daily_quota', reset: Math.floor(Date.now() / 1000) + 1 });
        }
        return { entities: 5 };
      },
    };
    const r = await id.ingestWithRetry(fakeClient as any, { content: 'x' }, 1000);
    assert.equal(r.entities, 5);
    assert.equal(calls, 2);
  });

  test('mapWithConcurrency: 全部执行 + 并发受限 + 无遗漏', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const processed: number[] = [];
    const items = Array.from({ length: 10 }, (_, i) => i);
    await id.mapWithConcurrency(items, 3, async (item) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      processed.push(item);
      inFlight--;
    });
    assert.equal(processed.length, 10, '全部 item 已处理');
    assert.ok(maxInFlight <= 3, `并发不超过 3(峰值 ${maxInFlight})`);
    assert.ok(maxInFlight >= 2, `确实并发(峰值 ${maxInFlight})`);
    assert.deepEqual([...processed].sort((a, b) => a - b), items, '无遗漏无重复');
  });

  test('ingestWithRetry: url 参数路由到 /ingest/async', async () => {
    let postedUrl = '';
    const fakeClient = {
      post: async (url: string) => { postedUrl = url; return { job_id: 7, status: 'pending' }; },
    };
    await id.ingestWithRetry(fakeClient as any, { content: 'x' }, 1000, '/ingest/async');
    assert.equal(postedUrl, '/ingest/async');
  });

  test('ingestWithRetry: 504 瞬时错误退避后成功', async () => {
    let calls = 0;
    const fakeClient = {
      post: async () => {
        calls++;
        if (calls < 3) throw new ApiError(504, 'Gateway Timeout');
        return { entities: 2 };
      },
    };
    const r = await id.ingestWithRetry(fakeClient as any, { content: 'x' }, 1000);
    assert.equal(r.entities, 2);
    assert.equal(calls, 3);
  });

  test('ingestWithRetry: 504 重试 3 次仍失败 → 抛', async () => {
    const fakeClient = { post: async () => { throw new ApiError(504, 'Gateway Timeout'); } };
    await assert.rejects(
      () => id.ingestWithRetry(fakeClient as any, { content: 'x' }, 1000),
      (e: unknown) => e instanceof ApiError && (e as ApiError).status === 504,
    );
  });

  test('retryTransient: 503 退避后成功;4xx 不重试', async () => {
    let calls = 0;
    const ok = async () => {
      calls++;
      if (calls < 2) throw new ApiError(503, 'unavailable');
      return 'done';
    };
    assert.equal(await id.retryTransient(ok), 'done');
    assert.equal(calls, 2);

    const bad = async () => { throw new ApiError(404, 'not found'); };
    await assert.rejects(
      () => id.retryTransient(bad),
      (e: unknown) => e instanceof ApiError && (e as ApiError).status === 404,
    );
  });

  test('friendlyMsg: 502/503/504/网络 → 友好文案,不吐裸 HTML', () => {
    assert.equal(id.friendlyMsg(new ApiError(504, '<html>504</html>')), '服务器处理超时');
    assert.equal(id.friendlyMsg(new ApiError(502, 'x')), '网关异常');
    assert.equal(id.friendlyMsg(new ApiError(503, 'x')), '服务暂不可用');
    assert.equal(id.friendlyMsg(new ApiError(0, 'x')), '网络错误');
    assert.match(id.friendlyMsg(new Error('其它错')), /其它错/);
  });
});

describe('retryWith429(限流退避,风暴根治)', () => {
  test('429 按 Retry-After 退避后重试成功', async () => {
    let calls = 0;
    const fake = { fn: async () => { if (++calls === 1) throw new ApiError(429, '限流', { 'retry-after': '0' }); return { ok: 1 }; } };
    const r = await id.retryWith429(fake.fn);
    assert.equal(r.ok, 1);
    assert.equal(calls, 2);
  });

  test('非 429 错误直接抛(不计重试)', async () => {
    let calls = 0;
    const fake = { fn: async () => { calls++; throw new ApiError(500, '服务器错误'); } };
    await assert.rejects(() => id.retryWith429(fake.fn));
    assert.equal(calls, 1);
  });

  test('429 连续 3 次仍失败 → 抛出', async () => {
    let calls = 0;
    const fake = { fn: async () => { calls++; throw new ApiError(429, '限流', { 'retry-after': '0' }); } };
    await assert.rejects(
      () => id.retryWith429(fake.fn),
      (e: unknown) => e instanceof ApiError && e.status === 429,
    );
    assert.equal(calls, 3);
  });

  test('无 Retry-After 头用默认 5s,非法值兜底', async () => {
    let calls = 0;
    const fake = { fn: async () => { if (++calls === 1) throw new ApiError(429, '限流'); return 2; } };
    const r = await id.retryWith429(fake.fn);
    assert.equal(r, 2);
  });
});

describe('jitteredFallbackWait(雷群破解,2026-12-01 单日 1062 次 429 实证)', () => {
  test('rand=0/1 取到边界,fallback 值域 [5,10) 均匀抖动', () => {
    assert.equal(id.jitteredFallbackWait(5, 0), 5);
    assert.equal(id.jitteredFallbackWait(5, 1), 10);
    assert.equal(id.jitteredFallbackWait(5, 0.5), 7.5);
    for (let i = 0; i < 50; i++) {
      const w = id.jitteredFallbackWait(5);
      assert.ok(w >= 5 && w < 10, `随机值 ${w} 应落在 [5,10)`);
    }
  });

  test('显式 Retry-After 不走抖动分支(retryWith429 行为不变)', async () => {
    let calls = 0;
    const fake = { fn: async () => { if (++calls === 1) throw new ApiError(429, '限流', { 'retry-after': '2' }); return 1; } };
    const r = await id.retryWith429(fake.fn);
    assert.equal(r, 1);
    assert.equal(calls, 2);
  });
});

describe('超时回查(expectedTitles / verifyIngestRecent,2026-10-16 响应丢失事故)', () => {
  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
  });
  const apiClient = () => new ApiClient({ base_url: 'https://x.test', api_key: 'k' });

  test('expectedTitles: --title 优先;无 title 剥行首 markdown 取首个非空行,截 80', () => {
    assert.deepEqual(id.expectedTitles('我的标题', '任意正文'), ['我的标题']);
    assert.deepEqual(id.expectedTitles(undefined, '# 故事主线写作法\n正文'), ['故事主线写作法']);
    assert.deepEqual(id.expectedTitles(undefined, '##  前后空行\n\n正文'), ['前后空行']);
    // 前 5 行全空/纯符号 → 无候选(不误报命中)
    assert.deepEqual(id.expectedTitles(undefined, '\n\n\n\n\n第六行才有'), []);
    const long = 'x'.repeat(120);
    assert.equal(id.expectedTitles(undefined, long)[0].length, 80);
  });

  test('verifyIngestRecent: 标题吻合 + 时间晚于提交 → 命中', async () => {
    const started = Date.now() - 1000;
    const item = { title: '故事主线写作法', status: 'done', entities: 8, timestamp: new Date(started + 500).toISOString() };
    global.fetch = (async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ items: [{ title: '别的', status: 'done', entities: 1, timestamp: new Date(started + 400).toISOString() }, item] }) })) as typeof fetch;
    const hit = await id.verifyIngestRecent(apiClient(), ['故事主线写作法'], started);
    assert.ok(hit);
    assert.equal(hit.entities, 8);
  });

  test('verifyIngestRecent: 消化中/失败/旧记录/标题不符 → null', async () => {
    const started = Date.now() - 1000;
    const items = [
      { title: '故事主线写作法', status: 'digesting', timestamp: new Date(started + 500).toISOString() },
      { title: '故事主线写作法', status: 'failed', timestamp: new Date(started + 500).toISOString() },
      { title: '故事主线写作法', status: 'done', timestamp: new Date(started - 120_000).toISOString() },
      { title: '完全另一篇', status: 'done', timestamp: new Date(started + 500).toISOString() },
    ];
    global.fetch = (async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ items }) })) as typeof fetch;
    assert.equal(await id.verifyIngestRecent(apiClient(), ['故事主线写作法'], started), null);
  });

  test('verifyIngestRecent: 回查自身网络失败 → null 不抛(不放大错误)', async () => {
    global.fetch = (async () => { throw new Error('网络断了'); }) as typeof fetch;
    assert.equal(await id.verifyIngestRecent(apiClient(), ['x'], Date.now() - 1000), null);
  });
});
