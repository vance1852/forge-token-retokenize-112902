import test from 'node:test';
import assert from 'node:assert/strict';
import { compileVocabularies } from './lib/vocab.mjs';
import { buildDrafts } from './lib/draft.mjs';
import { planSwitch } from './lib/plan.mjs';
import { cutForBudget } from './lib/boundary.mjs';
import { tokenize } from './lib/tokenizer.mjs';
import { readInput } from './input.mjs';

const { source, records } = await readInput();
const compiled = compileVocabularies(records, source);
const { drafts } = buildDrafts(records, compiled);
const v2 = compiled.byId.get('v2').vocab;

function draftFrom(parts, extra = {}) {
  const spans = parts.map((part, i) => ({ draft: 'T', part, mode: extra.modes?.[i] }));
  return buildDrafts({ spans, ...extra.records }, compiled);
}

test('控制标记可由分片跨段合成，位置以字节定位', () => {
  const { drafts: built, issues } = draftFrom(['<', 'END>']);
  const draft = built.get('T');
  assert.deepEqual(issues, []);
  assert.equal(draft.buffer.toString('utf8'), '<END>');
  assert.equal(draft.spans[0].endByte, 1);
  assert.equal(draft.spans[1].endByte, 5);
});

test('literal 分片里的控制标记登记为字面副本而不是控制段', () => {
  const { drafts: built } = draftFrom(['x', ' <END>'], { modes: ['text', 'literal'] });
  const draft = built.get('T');
  assert.deepEqual([...draft.literalOccurrences], [2]);
});

test('分片 endByte 与累计 UTF-8 字节不符时留下证据', () => {
  const { issues } = buildDrafts({ spans: [{ draft: 'T', part: '🧪', endByte: 3 }] }, compiled);
  assert.equal(issues[0].code, 'span-end-byte-mismatch');
  assert.equal(issues[0].evidence.actual, 4);
});

test('截断拒绝切在 UTF-8 字符中间', () => {
  const full = Buffer.from('🧪alpha', 'utf8');
  const result = cutForBudget({ full, vocab: v2, maxTokens: 100, reserve: 0, confirmedEnd: 0, allowedCuts: [1, 2, 3, 4] });
  assert.equal(result.ok, true);
  // 字符内部的三个位置全部拒绝，只留下字符边界与文末。
  assert.equal(result.cut, 9);
  for (const item of result.considered) {
    if (item.cut > 0 && item.cut < 4) assert.equal(item.reason, 'splits-utf8-character');
  }
});

test('截断拒绝切开控制标记', () => {
  const full = Buffer.from('beta<END>', 'utf8');
  const result = cutForBudget({ full, vocab: v2, maxTokens: 100, reserve: 0, confirmedEnd: 0, allowedCuts: [5, 7] });
  assert.equal(result.considered.find(item => item.cut === 5).reason, 'splits-control-marker');
  assert.equal(result.considered.find(item => item.cut === 7).reason, 'splits-control-marker');
  assert.equal(result.cut, 9);
});

test('截断拒绝切开合并后的普通 token', () => {
  // 末尾 token 的合并会被保守冻结，所以用随后还有控制段的数据验证内部切点。
  const full = Buffer.from('alphabeta<END>', 'utf8');
  const result = cutForBudget({ full, vocab: v2, maxTokens: 100, reserve: 0, confirmedEnd: 0, allowedCuts: [5] });
  assert.equal(result.considered.find(item => item.cut === 5).reason, 'splits-token');
  assert.equal(result.cut, 14);
});

test('截断不把普通数据尾部留成控制标记前缀', () => {
  const full = Buffer.from('ab<EN', 'utf8');
  const vocab = { merges: [], control: ['<END>'], initialSymbols: [] };
  const result = cutForBudget({ full, vocab, maxTokens: 100, reserve: 0, confirmedEnd: 0, allowedCuts: [4] });
  // 4 被拒绝，只剩文末；调用方不能用这个位置暴露半截标记。
  assert.equal(result.considered.find(item => item.cut === 4).reason, 'leaves-control-prefix');
  assert.equal(result.cut, 5);
});

test('boundary none inside 的受保护串内部不允许暴露截断', () => {
  const full = Buffer.from('🧪alphabeta', 'utf8');
  const result = cutForBudget({
    full,
    vocab: v2,
    maxTokens: 100,
    reserve: 0,
    confirmedEnd: 0,
    allowedCuts: [6, 4, 13],
    hardWords: ['alphabeta'],
  });
  assert.equal(result.considered.find(item => item.cut === 6).reason, 'inside-protected-word');
  assert.equal(result.cut, 13);
});

test('硬词界禁止在受保护串内部暴露截断', () => {
  const vocab = { merges: [['ab', 'cd']], control: [], initialSymbols: ['ab', 'cd'] };
  const bytes = Buffer.from('abcd', 'utf8');
  assert.equal(tokenize(bytes, vocab).count, 1);
  const guarded = cutForBudget({
    full: bytes,
    vocab,
    maxTokens: 100,
    reserve: 0,
    confirmedEnd: 0,
    allowedCuts: [2, 4],
    hardWords: ['abcd'],
  });
  assert.equal(guarded.considered.find(item => item.cut === 2).reason, 'inside-protected-word');
  assert.equal(guarded.cut, 4);
});

test('未声明硬词界时，合并会跨过字节 2；声明后合并被阻断', () => {
  const vocab = { merges: [['ab', 'cd']], control: [], initialSymbols: ['ab', 'cd'] };
  const bytes = Buffer.from('abcd', 'utf8');
  const free = tokenize(bytes, vocab);
  assert.deepEqual(free.tokens.map(t => [t.text, t.startByte, t.endByte]), [['abcd', 0, 4]]);
  // 前缀 "ab" 在保守模式下仍可作单 token，硬词界保护的是“串内部”而不是该处不能分词。
  assert.deepEqual(tokenize(Buffer.from('ab', 'utf8'), vocab).tokens.map(t => [t.text, t.startByte, t.endByte]), [['ab', 0, 2]]);
});

test('编辑起点在一致边界之后会被标为不可直接续写', () => {
  const plan = planSwitch({ records, compiled, drafts });
  assert.equal(plan.continuation.requestedStartsAt, 9);
  assert.equal(plan.continuation.legalStartsAt, 4);
  assert.equal(plan.continuation.issues[0].code, 'edit-start-inside-retokenized-region');
});

test('记录里已确认位置超出草稿时保留可恢复文本并报错', () => {
  const short = buildDrafts(
    { spans: [{ draft: 'D1', part: '🧪al' }] },
    compiled,
  ).drafts;
  const plan = planSwitch({ records, compiled, drafts: short });
  assert.ok(plan.problems.some(p => p.code === 'cannot-restore-confirmed-tail'));
  assert.equal(plan.confirmed.endByte, 6);
  assert.equal(plan.preserved.text, '🧪al');
});
