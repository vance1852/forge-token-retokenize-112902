import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, isUtf8Boundary } from './lib/tokenizer.mjs';
import { compileVocabularies } from './lib/vocab.mjs';
import { buildDrafts } from './lib/draft.mjs';
import { findConsistentBoundary, cutForBudget } from './lib/boundary.mjs';
import { planSwitch } from './lib/plan.mjs';
import { readInput } from './input.mjs';

const { source, records } = await readInput();
const compiled = compileVocabularies(records, source);
const { drafts } = buildDrafts(records, compiled);
const v1 = compiled.byId.get('v1').vocab;
const v2 = compiled.byId.get('v2').vocab;
const D1 = drafts.get('D1');

test('BPE 按优先级合并，词表顺序靠前的先应用', () => {
  const bytes = Buffer.from('alphabeta', 'utf8');
  assert.deepEqual(tokenize(bytes, v1).tokens.map(t => t.text), ['alpha', 'beta']);
  assert.deepEqual(tokenize(bytes, v2).tokens.map(t => t.text), ['alphabeta']);
});

test('未覆盖字符回退到逐字节符号，且字节级 token 不切开 UTF-8', () => {
  const result = tokenize(Buffer.from('🧪', 'utf8'), v1);
  assert.equal(result.count, 4);
  assert.ok(result.tokens.every(token => token.kind === 'byte'));
  assert.deepEqual(result.tokens.map(t => t.endByte), [1, 2, 3, 4]);
  for (const token of result.tokens) {
    assert.ok(isUtf8Boundary(Buffer.from('🧪', 'utf8'), token.startByte) === (token.startByte === 0));
  }
});

test('控制标记优先于普通符号，字面副本必须显式转义', () => {
  const bytes = Buffer.from('x<END>', 'utf8');
  const control = tokenize(bytes, v2);
  const marker = control.tokens.find(token => token.text === '<END>');
  assert.equal(marker.kind, 'control');
  assert.equal(marker.startByte, 1);
  assert.equal(marker.endByte, 6);
  const literal = tokenize(bytes, v2, { literalOccurrences: new Set([1]) });
  assert.equal(literal.tokens.find(token => token.text === '<END>').kind, 'literal');
});

test('控制标记永不参与合并，即使合并规则碰巧匹配', () => {
  const vocab = { merges: [['<', 'END>']], control: ['<END>'], initialSymbols: [] };
  const result = tokenize(Buffer.from('<END>', 'utf8'), vocab);
  assert.equal(result.count, 1);
  assert.equal(result.tokens[0].kind, 'control');
});

test('尾部合并冻结：尚未固定的最后 token 不计入保守费用', () => {
  const bytes = Buffer.from('alpha', 'utf8');
  const optimistic = tokenize(bytes, v1, { holdTail: false });
  const conservative = tokenize(bytes, v1, { holdTail: true });
  assert.equal(optimistic.count, 1);
  assert.equal(conservative.count, 2);
  assert.deepEqual(conservative.tokens.map(t => t.text), ['al', 'pha']);
});

test('声明中的 before 顺序与词表一致，编译无冲突', () => {
  assert.deepEqual(compiled.conflicts, []);
  assert.deepEqual(compiled.editions.map(e => e.id), ['v1', 'v2']);
  assert.equal(compiled.literalRules[0].text, '<END>');
  assert.deepEqual(compiled.literalRules[0].editions, ['v1', 'v2']);
});

test('控制标记互为前缀会被编译期阻断', () => {
  const bad = compileVocabularies({ vocab: { v1: { merges: [], control: ['<END', '<END>'], initialSymbols: [] } } }, '');
  assert.ok(bad.conflicts.some(c => c.code === 'control-prefix-overlap' && c.severity === 'error'));
});

test('合并结果包含控制标记会被编译期阻断', () => {
  const bad = compileVocabularies(
    { vocab: { v1: { merges: [['<E', 'ND>']], control: ['<END>'], initialSymbols: [] } } },
    '',
  );
  assert.ok(bad.conflicts.some(c => c.code === 'merge-builds-control'));
});

test('硬词界阻止跨界合并', () => {
  const vocab = { merges: [['a', 'b']], control: [], initialSymbols: ['a', 'b'] };
  assert.equal(tokenize(Buffer.from('ab', 'utf8'), vocab).count, 1);
  assert.equal(tokenize(Buffer.from('ab', 'utf8'), vocab, { hardEdges: new Set([1]) }).count, 2);
});

test('跨版本一致边界回退到最深的共同 token 前缀', () => {
  const boundary = findConsistentBoundary({
    confirmed: D1.buffer.subarray(0, 9),
    full: D1.buffer,
    oldVocab: v1,
    newVocab: v2,
    literalOccurrences: D1.literalOccurrences,
  });
  assert.equal(boundary.reason, 'common-token-prefix');
  assert.equal(boundary.offset, 4);
  assert.equal(boundary.carriedTokens, 4);
  assert.deepEqual(boundary.oldSettledTokensBefore.map(t => t.endByte), [1, 2, 3, 4]);
});

test('一致边界不会停在后续输入仍可延长的位置', () => {
  // 9 是旧表 alpha 的末尾，但新版在整份草稿里会把它延长成 alphabeta。
  const boundary = findConsistentBoundary({
    confirmed: D1.buffer.subarray(0, 9),
    full: D1.buffer,
    oldVocab: v1,
    newVocab: v2,
    literalOccurrences: D1.literalOccurrences,
  });
  assert.notEqual(boundary.offset, 9);
  assert.ok(boundary.newFull.tokens.some(t => t.text === 'alphabeta'));
});

test('预算截断只落在允许暴露的位置，且不切控制段', () => {
  const result = cutForBudget({
    full: D1.buffer,
    vocab: v2,
    maxTokens: 10,
    reserve: 2,
    confirmedEnd: 9,
    allowedCuts: [4, 13],
    literalOccurrences: D1.literalOccurrences,
  });
  assert.equal(result.ok, true);
  assert.equal(result.cut, 24);
  assert.equal(result.tokens, 8);
  // 4 会丢弃已确认文本，必须被拒绝。
  assert.equal(result.considered.find(item => item.cut === 4).reason, 'would-drop-confirmed-text');
});

test('预算不足时报告可行证据而不是静默截断控制段', () => {
  const result = cutForBudget({
    full: D1.buffer,
    vocab: v2,
    maxTokens: 4,
    reserve: 2,
    confirmedEnd: 9,
    allowedCuts: [4, 13],
    literalOccurrences: D1.literalOccurrences,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-cut-within-budget');
  assert.equal(result.preservedBytes, 9);
});

test('换表计划保留已结费用，不把新版低 token 当成退款', () => {
  const plan = planSwitch({ records, compiled, drafts });
  assert.equal(plan.confirmed.endByte, 9);
  assert.equal(plan.billing.settledUsed, 6);
  assert.equal(plan.billing.newConfirmedCount, 5);
  assert.equal(plan.billing.estimatedUsed, 5);
  assert.equal(plan.billing.noRefund, true);
  assert.ok(plan.warnings.some(w => w.code === 'new-count-below-settled'));
  assert.ok(plan.warnings.some(w => w.code === 'estimate-below-settled'));
  assert.equal(plan.consistent.offset, 4);
  assert.equal(plan.continuation.legalStartsAt, 4);
  assert.equal(plan.continuation.adjusted, true);
  assert.equal(plan.retokenize.needed, true);
  assert.deepEqual(plan.retokenize.crossingTokens.map(t => t.text), ['alphabeta']);
});

test('重分词窗口包含跨确认末尾的 token，并列出退役的已结 token', () => {
  const plan = planSwitch({ records, compiled, drafts });
  assert.equal(plan.retokenize.endByte, 9);
  assert.equal(plan.retokenize.billingEndByte, 13);
  assert.equal(plan.retokenize.billingBytes, 9);
  // 已结分词是旧表冻结后的 al+pha，不是乐观的 alpha+beta。
  assert.equal(plan.retokenize.retiresSettledTokens, 2);
  assert.deepEqual(plan.retokenize.retiredSettledTexts, ['al', 'pha']);
  assert.equal(plan.retokenize.oldContextTokens, 2);
  assert.equal(plan.retokenize.newContextTokens, 1);
  assert.deepEqual(plan.retokenize.newContextTokenTexts, ['alphabeta']);
});

test('重分词区间里有可定位的旧文本证据', () => {
  const plan = planSwitch({ records, compiled, drafts });
  assert.equal(plan.preserved.text, '🧪alpha');
  assert.equal(plan.confirmed.text, '🧪alpha');
  assert.equal(plan.retokenize.startByte, 4);
  assert.equal(plan.retokenize.endByte, 9);
});
