/** 项目锚点信号(2026-12-19,coding agent 场景):每次 ingest 把「当前项目」的身份带给服务端。
 *
 *  服务端把本次知识挂到项目节点(recorded_in),之后可按项目维度看知识结构与时间线
 *  (GET /projects/{id})。身份在服务端按 uid > repo_id > key > 名字 解析,改名不合并、
 *  建 continued_as(设计见 manager 仓 knowledge-base-engine/ontology-design.md §12)。
 *  CLI 侧的职责只是把信号凑齐,全部 best-effort——任何一步失败只是少带一个信号,不影响摄入:
 *  - project_key: resolveProjectKey(cwd)——git remote 归一化 > 目录绝对路径(与会话上报同一个键)
 *  - project_uid: 仓内 .exomind/project.json 的 uid(`exomind project init` 创建,建议提交进仓)——
 *    改名、搬家、换托管平台后仍认成同一项目的最强信号;文件不存在就不带,绝不自动往用户仓里写
 *  - project_repo_id: 托管平台仓库 id(github.com/<owner>/<repo> 经 `gh api` 解析一次,缓存到
 *    ~/.exomind/projects.json)——改名、转移下不变;gh 不可用/未登录/非 github 仓 → 不带
 *  - cwd: 工作目录(服务端改名检测:同一目录换过键 → 连接新旧项目节点) */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveProjectKey } from './project_key';

export interface ProjectSignals {
  project_key: string;
  cwd: string;
  project_uid?: string;
  project_repo_id?: string;
}

const UID_FILE = path.join('.exomind', 'project.json');
/** 仓库 id 解析失败后的重试间隔:gh 没登录/网络不通时不该每次摄入都等 5 秒超时。 */
const REPO_ID_RETRY_MS = 24 * 3600 * 1000;

export type Exec = (cmd: string, args: string[]) => string;

function defaultExec(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, {
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf-8',
  });
}

/** 向上找含 .git 的目录(仓库根;worktree 的 .git 是文件也算);找不到按 cwd 本身。 */
export function repoRoot(cwd: string): string {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(cwd);
    dir = parent;
  }
}

function uidFilePath(cwd: string): string {
  return path.join(repoRoot(cwd), UID_FILE);
}

/** 读仓内 uid;文件不存在/坏了 → undefined(不创建、不修)。 */
export function readProjectUid(cwd: string): string | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(uidFilePath(cwd), 'utf-8'));
    const uid = typeof raw?.uid === 'string' ? raw.uid.trim() : '';
    return uid || undefined;
  } catch {
    return undefined;
  }
}

/** 创建仓内 uid 文件(`exomind project init`):已存在则原样返回(幂等)。 */
export function createProjectUid(cwd: string): { uid: string; created: boolean; file: string } {
  const file = uidFilePath(cwd);
  const existing = readProjectUid(cwd);
  if (existing) return { uid: existing, created: false, file };
  const uid = randomUUID();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ uid }, null, 2) + '\n', 'utf-8');
  return { uid, created: true, file };
}

// 仓库 id 缓存:{ "<project_key>": { repo_id?: string, tried_at?: number } }
// repo_id 有值 = 解析成功;只有 tried_at = 上次失败,REPO_ID_RETRY_MS 内不再试。
function repoIdCacheFile(): string {
  return process.env.EXOMIND_PROJECTS_CACHE ?? path.join(os.homedir(), '.exomind', 'projects.json');
}

type RepoIdCache = Record<string, { repo_id?: string; tried_at?: number }>;

function loadRepoIdCache(): RepoIdCache {
  try {
    const raw = JSON.parse(fs.readFileSync(repoIdCacheFile(), 'utf-8'));
    return raw && typeof raw === 'object' ? (raw as RepoIdCache) : {};
  } catch {
    return {};
  }
}

function saveRepoIdCache(cache: RepoIdCache): void {
  try {
    fs.mkdirSync(path.dirname(repoIdCacheFile()), { recursive: true });
    fs.writeFileSync(repoIdCacheFile(), JSON.stringify(cache, null, 2) + '\n', 'utf-8');
  } catch {
    /* 缓存写不进去只影响下次多解析一次,不影响摄入 */
  }
}

/** github.com/<owner>/<repo> → `github:<id>`:优先缓存;未缓存且上次失败已过间隔才经 gh 解析。 */
export function resolveRepoId(projectKey: string, exec: Exec = defaultExec, now = Date.now()): string | undefined {
  const m = projectKey.match(/^github\.com\/([^/]+)\/([^/]+)$/);
  if (!m) return undefined;
  const entry = loadRepoIdCache()[projectKey];
  if (entry?.repo_id) return entry.repo_id;
  if (entry?.tried_at && now - entry.tried_at < REPO_ID_RETRY_MS) return undefined;
  if (process.env.EXOMIND_PROJECT_REPO_ID === '0') return undefined;
  let repoId: string | undefined;
  try {
    const out = exec('gh', ['api', `repos/${m[1]}/${m[2]}`, '--jq', '.id']).trim();
    if (/^\d+$/.test(out)) repoId = `github:${out}`;
  } catch {
    /* gh 未装 / 未登录 / 超时:记一次失败,隔天再试 */
  }
  const cache = loadRepoIdCache();
  cache[projectKey] = repoId ? { repo_id: repoId } : { tried_at: now };
  saveRepoIdCache(cache);
  return repoId;
}

/** 凑齐当前项目的全部信号(每次 ingest 调一次)。 */
export function projectSignals(cwd: string, exec: Exec = defaultExec): ProjectSignals {
  const dir = path.resolve(cwd);
  const signals: ProjectSignals = { project_key: resolveProjectKey(dir), cwd: dir };
  const uid = readProjectUid(dir);
  if (uid) signals.project_uid = uid;
  const repoId = resolveRepoId(signals.project_key, exec);
  if (repoId) signals.project_repo_id = repoId;
  return signals;
}

/** 把信号并入摄入载荷(/ingest、/ingest/async 的 project_key / project_uid / project_repo_id / cwd 字段)。 */
export function applyProjectSignals(
  body: Record<string, unknown>,
  cwd: string = process.cwd(),
): ProjectSignals {
  const signals = projectSignals(cwd);
  body.project_key = signals.project_key;
  body.cwd = signals.cwd;
  if (signals.project_uid) body.project_uid = signals.project_uid;
  if (signals.project_repo_id) body.project_repo_id = signals.project_repo_id;
  return signals;
}
