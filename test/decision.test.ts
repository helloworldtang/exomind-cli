/** decision 命令(承诺本体切片②):组稿措辞 + 回执校验 + 参数校验。
 *  质量点:
 *  1. 组稿必须是**显式拍板措辞**(决策：/不选：/决定：行)——服务端抽取只收显式拍板,
 *     措辞不像拍板会漏抽决策页;字段缺省时对应行整体省略(空行会抽出空节);
 *  2. 回执校验:有 decisions/ 页给路径,没有给 undefined(原文仍入库,CLI 不静默);
 *  3. 缺标题 / 缺 --decision 在调 API 之前就报错(不烧一次摄入)。 */
import './_setup_cache';
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';

let mod!: typeof import('../src/commands/decision');
before(async () => {
  mod = (await import('../src/commands/decision'));
});

describe('决策组稿', () => {
  test('全字段:显式拍板措辞齐全,否决项逐条成行', () => {
    const text = mod.composeDecisionText({
      title: '下载源选型',
      decision: '主源取 ModelScope',
      context: '国内带宽差异显著',
      candidates: ['ModelScope', 'hf-mirror'],
      rejected: ['hf-mirror: 带宽仅1MB/s', '直连 HF: 被取代的旧方案'],
      revisit: '缺档频繁时重审',
    });
    assert.match(text, /^决策：下载源选型$/m);
    assert.match(text, /^背景：国内带宽差异显著$/m);
    assert.match(text, /^候选：ModelScope、hf-mirror$/m);
    assert.match(text, /^不选：hf-mirror: 带宽仅1MB\/s$/m);
    assert.match(text, /^不选：直连 HF: 被取代的旧方案$/m);
    assert.match(text, /^决定：主源取 ModelScope$/m);
    assert.match(text, /^重审条件：缺档频繁时重审$/m);
  });

  test('最小字段:只有决策与结论,其余行整体省略不产空行', () => {
    const text = mod.composeDecisionText({ title: 'T', decision: '选 A' });
    assert.equal(text, '决策：T\n决定：选 A');
  });

  test('空串字段与空白候选不产空行', () => {
    const text = mod.composeDecisionText({
      title: 'T',
      decision: '选 A',
      context: '   ',
      candidates: ['', '  '],
      rejected: ['  '],
    });
    assert.equal(text, '决策：T\n决定：选 A');
  });
});

describe('回执校验', () => {
  test('有 decisions/ 页:返回该路径', () => {
    assert.equal(
      mod.decisionPageOf({ created_pages: ['entities/X.md', 'decisions/T.md'] }),
      'decisions/T.md',
    );
  });
  test('没有 decisions/ 页:undefined(原文仍入库)', () => {
    assert.equal(mod.decisionPageOf({ created_pages: ['entities/X.md'] }), undefined);
  });
  test('旧服务端无 created_pages 字段:undefined 不抛', () => {
    assert.equal(mod.decisionPageOf({}), undefined);
    assert.equal(mod.decisionPageOf({ created_pages: 'garbage' }), undefined);
  });
});

describe('参数校验(调 API 之前)', () => {
  test('缺标题:报错且信息带用法', () => {
    assert.throws(() => mod.buildDecision({ title: '  ', decision: 'x' }), /用法/);
  });
  test('缺 --decision:报错(决策没有结论不成页)', () => {
    assert.throws(() => mod.buildDecision({ title: 'T', decision: '' }), /-d/);
  });
});
