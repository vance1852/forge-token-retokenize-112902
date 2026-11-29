import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test("UTF-8 偏移与字符差异，后续片段可以延长上一个词。", async () => {
  const { records } = await readInput();
  assert.equal(Buffer.byteLength(records.spans[0].part),records.accepted[0].endByte);
  assert.ok(records.spans[0].part.endsWith(records.vocab.v2.merges[0][0]));
  assert.equal(records.spans[2].part+records.spans[3].part,"<END>");
});
