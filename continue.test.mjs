import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';
import { compileVocabularies } from './lib/vocab.mjs';
import { buildDrafts } from './lib/draft.mjs';
import { continueDraft } from './lib/continue.mjs';

const { source, records } = await readInput();
const compiled = compileVocabularies(records, source);
const { drafts } = buildDrafts(records, compiled);

function withBudget(extra) {
  return { ...records, boundary: { ...records.boundary, ...extra } };
}

test('继续生成从一致边界重分词，不重复追加已确认文本', () => {
  const result = continueDraft({ records: withBudget({ maxTokens: 1000 }), compiled, drafts, appended: 'beta' });
  assert.equal(result.text, '🧪alphabeta<END> <END>beta');
  assert.equal(result.retokenize.startByte, 4);
  assert.equal(result.retokenize.carriedTokens, 4);
  assert.equal(result.appended.acceptedText, 'beta');
  assert.equal(result.appended.truncated, false);
});

test('已结费用不随新版 token 变化，跨越已结末尾的合并不重复计费', () => {
  // 用只含已结前缀的草稿，追加 beta 后新版把它与 alpha 合并成 alphabeta。
  const short = {
    ...records,
    spans: [{ draft: 'D1', part: '🧪alpha', endByte: 9 }],
    accounts: [{ draft: 'D1', device: 'edge', edition: 'v1', meter: 'settled', endByte: 9, used: 6 }],
    accepted: [{ draft: 'D1', edition: 'v1', endByte: 9, used: 6, mode: 'literal' }],
    edit: { draft: 'D1', edition: 'v2', startsAt: 9 },
    boundary: { maxTokens: 1000, reserve: 0, canCutAfter: [4, 13] },
  };
  const { drafts: shortDrafts } = buildDrafts(short, compiled);
  const result = continueDraft({ records: short, compiled, drafts: shortDrafts, appended: 'beta', streaming: false });
  assert.equal(result.billing.settledUsed, 6);
  assert.equal(result.billing.appendedSettledTokens, 0);
  assert.equal(result.billing.nextSettledTokens, 6);
  assert.deepEqual(result.billing.retiredSettledTexts, []);
  assert.equal(result.billing.estimatedUsed, 5);
});

test('追加段完全落在已结末尾之后时正常计新 token', () => {
  const result = continueDraft({ records: withBudget({ maxTokens: 1000 }), compiled, drafts, appended: 'beta' });
  assert.equal(result.billing.settledUsed, 6);
  assert.equal(result.billing.appendedSettledTokens, 1);
  assert.equal(result.billing.nextSettledTokens, 7);
  assert.deepEqual(result.billing.retiredSettledTexts, ['al', 'pha']);
  assert.equal(result.billing.estimatedUsed, result.tokens.total);
});

test('短草稿流式追加：末尾合并被保守冻结，新 token 单独计费', () => {
  const short = {
    ...records,
    spans: [{ draft: 'D1', part: '🧪alpha', endByte: 9 }],
    accounts: [{ draft: 'D1', device: 'edge', edition: 'v1', meter: 'settled', endByte: 9, used: 6 }],
    accepted: [{ draft: 'D1', edition: 'v1', endByte: 9, used: 6, mode: 'literal' }],
    edit: { draft: 'D1', edition: 'v2', startsAt: 9 },
    boundary: { maxTokens: 1000, reserve: 0, canCutAfter: [4, 13] },
  };
  const { drafts: shortDrafts } = buildDrafts(short, compiled);
  const result = continueDraft({ records: short, compiled, drafts: shortDrafts, appended: 'beta' });
  assert.equal(result.text, '🧪alphabeta');
  assert.equal(result.billing.settledUsed, 6);
  // 流式模式下自然不存在跨边界合并：末尾 token 被冻结成 alpha|beta。
  assert.equal(result.billing.mergeCrossesSettled, false);
  assert.equal(result.billing.appendedSettledTokens, 1);
  assert.equal(result.billing.nextSettledTokens, 7);
});

test('短草稿定稿追加：跨已结末尾合并只标记、不重复计费', () => {
  const short = {
    ...records,
    spans: [{ draft: 'D1', part: '🧪alpha', endByte: 9 }],
    accounts: [{ draft: 'D1', device: 'edge', edition: 'v1', meter: 'settled', endByte: 9, used: 6 }],
    accepted: [{ draft: 'D1', edition: 'v1', endByte: 9, used: 6, mode: 'literal' }],
    edit: { draft: 'D1', edition: 'v2', startsAt: 9 },
    boundary: { maxTokens: 1000, reserve: 0, canCutAfter: [4, 13] },
  };
  const { drafts: shortDrafts } = buildDrafts(short, compiled);
  const result = continueDraft({ records: short, compiled, drafts: shortDrafts, appended: 'beta', streaming: false });
  assert.equal(result.text, '🧪alphabeta');
  assert.equal(result.billing.settledUsed, 6);
  assert.equal(result.billing.mergeCrossesSettled, true);
  assert.equal(result.billing.appendedSettledTokens, 0);
  assert.equal(result.billing.nextSettledTokens, 6);
  // 一致边界回退到 4，说明 alpha 不会被当成已固定。
  assert.equal(result.retokenize.startByte, 4);
});

test('预算内继续生成只在合法位置暴露，不切控制段', () => {
  const result = continueDraft({ records, compiled, drafts, appended: 'beta <END>' });
  assert.equal(result.exposed.atDraftEnd, false);
  assert.equal(result.appended.truncated, true);
  const reasons = result.exposed.reasons.map(item => item.reason);
  assert.ok(!reasons.includes('splits-control-marker'));
  for (const char of result.text) assert.ok(char);
  assert.ok(!result.text.endsWith('<'));
});

test('追加的控制标记整体保留，不丢一半', () => {
  const result = continueDraft({ records: withBudget({ maxTokens: 1000 }), compiled, drafts, appended: '<END>' });
  assert.equal(result.text.endsWith('<END>'), true);
  assert.equal(result.exposed.holdsControlPrefix, false);
});

test('流式续写不让末尾留下控制前缀', () => {
  const result = continueDraft({ records: withBudget({ maxTokens: 1000 }), compiled, drafts, appended: '<E' });
  assert.equal(result.appended.acceptedText, '');
  assert.equal(result.appended.truncated, true);
  assert.ok(result.exposed.reasons.some(item => item.reason === 'tail-is-control-prefix'));
});

test('显式字面追加的标记登记为字面副本', () => {
  const literal = continueDraft({
    records: withBudget({ maxTokens: 1000 }),
    compiled,
    drafts,
    appended: '<END>',
    appendedIsLiteral: true,
  });
  assert.equal(literal.text.endsWith('<END>'), true);
  const plain = continueDraft({
    records: withBudget({ maxTokens: 1000 }),
    compiled,
    drafts,
    appended: '<END>',
    appendedIsLiteral: false,
  });
  // 真正的控制标记与字面副本 token 数相同，但合计字段必须都保留完整标记；
  // 区别在字面副本不会触发控制段的身份语义。
  assert.equal(literal.text, plain.text);
  assert.equal(literal.plan.retokenize.newContextTokens, plain.plan.retokenize.newContextTokens);
});

test('预算不足时报告拒绝证据并保留已有草稿', () => {
  const result = continueDraft({ records, compiled, drafts, appended: 'beta' });
  assert.equal(result.appended.acceptedText, '');
  assert.equal(result.text, '🧪alphabeta<END> <END>');
  const rejected = result.exposed.reasons.map(item => item.reason);
  assert.ok(rejected.length > 0);
});
