/** 项目锚点信号(CLI 侧,2026-12-19):每次 ingest 带上当前项目的身份,服务端把知识挂到「当前项目」节点。
 *
 *  质量点:
 *  - 键:git 仓取 remote 归一化(host/owner/repo),非 git 取目录绝对路径;仓内 uid 有文件才带、没有不造;
 *  - 平台仓库 id:只对 github.com 仓解析,结果缓存;解析失败也缓存(否则 gh 没登录时每次摄入都等超时);
 *  - 三条摄入路径(fast / 默认 / --dir)与 MCP 都把信号并入载荷;--no-project 一个字段都不带;
 *  - `project --init` 在仓库根创建 .exomind/project.json,幂等。全部离线:gh 用注入的假 exec,缓存落临时文件。 */
import { describe, test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ingest from '../src/commands/ingest';
import projectCmd from '../src/commands/project';
import {
  applyProjectSignals,
  createProjectUid,
  projectSignals,
  readProjectUid,
  repoRoot,
  resolveRepoId,
} from '../src/project_anchor';

let home: string;
let prevCwd: string;
let cacheFile: string;

function tmpDir(name: string): string {
  const d = path.join(home, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** 造一个带 origin 的 git 仓(.git/config 手写,不依赖 git 命令)。 */
function gitRepo(name: string, remoteUrl: string): string {
  const d = tmpDir(name);
  fs.mkdirSync(path.join(d, '.git'));
  fs.writeFileSync(
    path.join(d, '.git', 'config'),
    `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${remoteUrl}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
  );
  return d;
}

function countingExec(result: string | Error): { exec: (c: string, a: string[]) => string; calls: number } {
  const counter = { calls: 0, exec: (_c: string, _a: string[]) => {
    counter.calls++;
    if (result instanceof Error) throw result;
    return result;
  } };
  return counter;
}

before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'exo-proj-'));
  prevCwd = process.cwd();
});
beforeEach(() => {
  cacheFile = path.join(home, `cache-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  process.env.EXOMIND_PROJECTS_CACHE = cacheFile;
  delete process.env.EXOMIND_PROJECT_REPO_ID;
});
after(() => {
  process.chdir(prevCwd);
  delete process.env.EXOMIND_PROJECTS_CACHE;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('repoRoot / 项目键 / 仓内 uid', () => {
  test('向上找到 .git 即仓库根;非 git 目录按 cwd 本身', () => {
    const repo = gitRepo('r1', 'git@github.com:alice/repo.git');
    const nested = path.join(repo, 'a', 'b');
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(repoRoot(nested), repo);
    const plain = tmpDir('plain');
    assert.equal(repoRoot(path.join(plain, 'x').replace(/\/x$/, '')), plain);
  });

  test('git 仓取 remote 归一化作键;非 git 取目录绝对路径;没有 uid 文件就不带 uid', () => {
    const repo = gitRepo('r2', 'git@github.com:alice/repo.git');
    const s = projectSignals(repo, countingExec(new Error('gh 不可用')).exec);
    assert.equal(s.project_key, 'github.com/alice/repo');
    assert.equal(s.cwd, repo);
    assert.equal(s.project_uid, undefined);
    const plain = tmpDir('plain2');
    const s2 = projectSignals(plain, countingExec(new Error('不应被调用')).exec);
    assert.equal(s2.project_key, plain);
    assert.equal(s2.project_repo_id, undefined);
  });

  test('project --init 在仓库根创建 .exomind/project.json,幂等,之后信号带上 uid', async () => {
    const repo = gitRepo('r3', 'git@github.com:bob/x.git');
    process.chdir(repo);
    const client = { post: async () => ({}) } as never;
    await projectCmd(client, { init: true } as never, []);
    const uid1 = readProjectUid(repo);
    assert.ok(uid1 && uid1.length >= 20);
    const file = path.join(repo, '.exomind', 'project.json');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8')).uid, uid1);
    await projectCmd(client, { init: true } as never, []);
    assert.equal(readProjectUid(repo), uid1); // 幂等:不覆盖
    assert.equal(projectSignals(repo, countingExec(new Error('x')).exec).project_uid, uid1);
  });

  test('createProjectUid:非 git 目录在 cwd 下建;已有文件不覆盖', () => {
    const plain = tmpDir('plain3');
    const first = createProjectUid(plain);
    assert.equal(first.created, true);
    assert.equal(createProjectUid(plain).created, false);
    assert.equal(createProjectUid(plain).uid, first.uid);
  });
});

describe('平台仓库 id:只解析 github.com 仓,缓存成功与失败', () => {
  test('成功 → github:<id> 并写缓存;第二次命中缓存不再调 gh', () => {
    const ok = countingExec(' 123456\n');
    assert.equal(resolveRepoId('github.com/alice/repo', ok.exec, 1_000), 'github:123456');
    assert.equal(ok.calls, 1);
    const boom = countingExec(new Error('离线'));
    assert.equal(resolveRepoId('github.com/alice/repo', boom.exec, 2_000), 'github:123456');
    assert.equal(boom.calls, 0);
    assert.ok(fs.existsSync(cacheFile));
  });

  test('失败 → undefined 且记一次失败;重试间隔内不再调 gh,过期后重试', () => {
    const flaky = countingExec(new Error('gh 未登录'));
    const t0 = 1_000_000;
    assert.equal(resolveRepoId('github.com/alice/repo', flaky.exec, t0), undefined);
    assert.equal(resolveRepoId('github.com/alice/repo', flaky.exec, t0 + 60_000), undefined);
    assert.equal(flaky.calls, 1); // 24h 内不重试
    assert.equal(resolveRepoId('github.com/alice/repo', flaky.exec, t0 + 25 * 3600 * 1000), undefined);
    assert.equal(flaky.calls, 2);
  });

  test('非 github 仓不调 gh;EXOMIND_PROJECT_REPO_ID=0 整体关闭', () => {
    const c = countingExec('1');
    assert.equal(resolveRepoId('gitlab.com/alice/repo', c.exec), undefined);
    assert.equal(resolveRepoId('/abs/path/dir', c.exec), undefined);
    assert.equal(c.calls, 0);
    process.env.EXOMIND_PROJECT_REPO_ID = '0';
    assert.equal(resolveRepoId('github.com/alice/repo', c.exec), undefined);
    assert.equal(c.calls, 0);
  });

  test('gh 输出不是纯数字 id(比如报错文本混入)→ 当作失败', () => {
    const weird = countingExec('HTTP 401: Bad credentials');
    assert.equal(resolveRepoId('github.com/alice/repo', weird.exec), undefined);
  });
});

describe('摄入载荷带上信号', () => {
  test('applyProjectSignals:键与 cwd 必带,uid / repo_id 有才带', () => {
    const plain = tmpDir('plain4');
    const body: Record<string, unknown> = { content: 'x' };
    applyProjectSignals(body, plain);
    assert.equal(body.project_key, plain);
    assert.equal(body.cwd, plain);
    assert.equal('project_uid' in body, false);
    createProjectUid(plain);
    const body2: Record<string, unknown> = {};
    applyProjectSignals(body2, plain);
    assert.equal(typeof body2.project_uid, 'string');
  });

  test('ingest --fast 载荷带 project_key / cwd;--no-project(project:false)一个都不带', async () => {
    const plain = tmpDir('plain5');
    process.chdir(plain);
    const seen: Record<string, unknown>[] = [];
    const client = {
      post: async (_u: string, body: Record<string, unknown>) => {
        seen.push(body);
        return { job_id: 1, status: 'done' };
      },
      get: async () => ({ status: 'done', result: {} }),
    } as never;
    await ingest(client, { fast: true } as never, ['一条知识']);
    await ingest(client, { fast: true, project: false } as never, ['另一条知识']);
    // macOS 的 /var 是 /private/var 的软链:process.cwd() 回真实路径,按真实路径比对
    const real = fs.realpathSync(plain);
    assert.equal(seen[0].project_key, real);
    assert.equal(seen[0].cwd, real);
    for (const k of ['project_key', 'project_uid', 'project_repo_id', 'cwd']) {
      assert.equal(k in seen[1], false, `--no-project 不该带 ${k}`);
    }
  });
});
