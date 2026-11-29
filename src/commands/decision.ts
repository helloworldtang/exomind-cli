/** exomind decision — 手动记一条决策(承诺本体切片②,2026-11-29)。
 *  六字段组稿成显式拍板措辞 → 复用 ingest 管线,服务端抽取自动生成
 *  decisions/ 决策页(含否决项与重审条件)。不加服务端端点——决策页
 *  的结构化抽取由服务端提示词完成(切片①已上线),CLI 只负责组稿与回执校验。 */
import type { ApiClient } from '../api';
import { output, ok, red, dim, hint } from '../format';
import { deriveClientKey, sha256 } from '../manifest';
import { submitAndWaitReceipt } from '../ingest_async';

export interface DecisionInput {
  title: string;
  /** 结论+为什么(必需——决策没有结论不成页)。 */
  decision: string;
  context?: string;
  candidates?: string[];
  /** 否决项,每条 "候选名: 理由"(理由是决策页最高价值字段,推荐带)。 */
  rejected?: string[];
  revisit?: string;
  tags?: string[];
}

/** 六字段 → 决策组稿。质量点:措辞必须是**显式拍板**(「决策：」「不选：」「决定：」),
 *  服务端抽取提示词只收显式拍板,倾向/预测措辞会漏抽;字段缺省时对应行整体省略,
 *  不产空行(空行会让抽取出空节)。 */
export function composeDecisionText(input: DecisionInput): string {
  const lines: string[] = [`决策：${input.title}`];
  if (input.context?.trim()) lines.push(`背景：${input.context.trim()}`);
  const candidates = (input.candidates ?? []).map((c) => c.trim()).filter(Boolean);
  if (candidates.length) lines.push(`候选：${candidates.join('、')}`);
  for (const r of input.rejected ?? []) {
    if (r.trim()) lines.push(`不选：${r.trim()}`);
  }
  lines.push(`决定：${input.decision.trim()}`);
  if (input.revisit?.trim()) lines.push(`重审条件：${input.revisit.trim()}`);
  return lines.join('\n');
}

/** 回执 → decisions/ 页面路径。服务端抽取是 LLM 行为,措辞不像拍板时会漏抽
 *  (原文仍入库,只是不成页)——CLI 据此给用户明确反馈,不静默。 */
export function decisionPageOf(receipt: { created_pages?: unknown }): string | undefined {
  const pages = receipt.created_pages;
  if (!Array.isArray(pages)) return undefined;
  return pages.find((p): p is string => typeof p === 'string' && p.startsWith('decisions/'));
}

/** 校验并组稿(命令入口与测试共用)。 */
export function buildDecision(input: DecisionInput): { title: string; content: string } {
  const title = input.title.trim();
  if (!title) {
    throw new Error(
      '缺决策标题。用法: exomind decision "标题" -d "结论" [-c 背景] [-a 候选] [-r "否决:理由"] [-v 重审条件]',
    );
  }
  if (!input.decision?.trim()) {
    throw new Error('缺 --decision/-d(结论+为什么)——决策没有结论不成页。');
  }
  return { title: `决策：${title}`, content: composeDecisionText(input) };
}

export default async function decision(
  client: ApiClient,
  opts: {
    decision?: string;
    context?: string;
    candidate?: string[];
    rejected?: string[];
    revisit?: string;
    tag?: string[];
  },
  args: string[],
): Promise<void> {
  const { title, content } = buildDecision({
    title: args.join(' '),
    decision: opts.decision ?? '',
    context: opts.context,
    candidates: opts.candidate,
    rejected: opts.rejected,
    revisit: opts.revisit,
    tags: opts.tag,
  });
  hint('⏳ 决策存入中(LLM 抽取 1-3 分钟),CLI 正在等待回执…');
  const body: Record<string, unknown> = {
    content,
    title,
    tags: ['决策', ...(opts.tag ?? [])],
    client_key: deriveClientKey(sha256(content)), // 提交幂等:超时重发不二次入队
  };
  const receipt = await submitAndWaitReceipt(client, body);
  const page = decisionPageOf(receipt);
  output(receipt, () => {
    if (page) {
      console.log(ok(`决策已入飞轮: ${page}`));
      console.log(dim('  之后任何提问问到它,都会带否决理由直接引用;重审条件触发时进复习候选。'));
    } else {
      console.log(
        red('⚠ 原文已入库,但未抽出决策页(措辞可能不像显式拍板)。建议用「选 X 不选 Y,因为…」重试。'),
      );
    }
  });
}
