/** exomind project — 查看 / 初始化当前项目的锚点信号(coding agent 场景,2026-12-19)。
 *
 *  `exomind project` 打印本次摄入会带上的四路信号(键 / 仓内 uid / 平台仓库 id / cwd),
 *  排查「为什么这条知识没挂到项目上」时先看它;`exomind project init` 在仓库根创建
 *  .exomind/project.json(uid)——改名、搬家、换托管平台后仍认成同一项目的最强信号,
 *  幂等,建议提交进仓。 */
import type { ApiClient } from '../api';
import { output, ok, dim, yellow } from '../format';
import { createProjectUid, projectSignals } from '../project_anchor';

export default async function project(
  _client: ApiClient,
  opts: { init?: boolean; json?: boolean },
  _args: string[],
): Promise<void> {
  const cwd = process.cwd();
  if (opts.init) {
    const r = createProjectUid(cwd);
    output(r, () => {
      console.log(ok(r.created ? `已创建项目 uid: ${r.uid}` : `项目 uid 已存在: ${r.uid}`));
      console.log(dim(`  文件: ${r.file}`));
      if (r.created) {
        console.log(yellow('  建议提交进仓(exomind 不自动 git add):uid 跟着仓库走,改名、搬家后仍认成同一项目'));
      }
    });
    return;
  }
  const signals = projectSignals(cwd);
  output(signals, () => {
    console.log(`${dim('项目键')}: ${signals.project_key}`);
    console.log(`${dim('工作目录')}: ${signals.cwd}`);
    console.log(`${dim('仓内 uid')}: ${signals.project_uid ?? dim('无(exomind project init 创建,改名搬家后仍认成同一项目)')}`);
    console.log(`${dim('平台仓库 id')}: ${signals.project_repo_id ?? dim('无(仅 github.com 仓且 gh 已登录时解析)')}`);
  });
}
