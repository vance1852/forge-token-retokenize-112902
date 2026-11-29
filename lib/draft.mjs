// 把 spans 还原成一份按字节定位的草稿。
//
// - 每个 span 的 startByte 由前面片段的 UTF-8 字节数累加得到。
// - span.endByte 若存在，必须等于累计结束位置，否则记录证据。
// - 控制标记只在拼接后识别；因此 `<` 与 `END>` 分片仍能合成 `<END>`。
// - mode 为 literal 的 span 中，出现的控制标记文本要登记为字面副本，
//   避免之后被误当成真正的控制段。

import { tokenize } from './tokenizer.mjs';

export function buildDrafts(records, compiled) {
  if (!Array.isArray(records?.spans)) throw new TypeError('records.spans 必须是数组');
  const allControls = new Set();
  for (const edition of compiled?.editions ?? []) {
    for (const control of edition.controls) allControls.add(control);
  }
  for (const rule of compiled?.literalRules ?? []) allControls.add(rule.text);

  const drafts = new Map();
  const issues = [];
  for (const [index, span] of records.spans.entries()) {
    if (!span || typeof span.draft !== 'string' || typeof span.part !== 'string') {
      issues.push({ code: 'invalid-span', span: index, message: '分片缺少 draft 或 part' });
      continue;
    }
    let draft = drafts.get(span.draft);
    if (!draft) {
      draft = { id: span.draft, spans: [], bytes: [], startByte: 0, literalOccurrences: new Set() };
      drafts.set(span.draft, draft);
    }
    const partBytes = Buffer.from(span.part, 'utf8');
    const startByte = draft.startByte;
    const endByte = startByte + partBytes.length;
    if (span.endByte != null && span.endByte !== endByte) {
      issues.push({
        code: 'span-end-byte-mismatch',
        draft: span.draft,
        span: index,
        message: '分片声明的 endByte 与 UTF-8 累计字节不符',
        evidence: { declared: span.endByte, actual: endByte, startByte, part: span.part },
      });
    }
    draft.spans.push({
      index,
      part: span.part,
      mode: span.mode ?? 'text',
      startByte,
      endByte,
      declaredEndByte: span.endByte ?? null,
    });
    if (span.mode === 'literal') {
      const text = span.part;
      let from = 0;
      for (const control of allControls) {
        let at = text.indexOf(control, from);
        while (at !== -1) {
          const offset = startByte + Buffer.byteLength(text.slice(0, at), 'utf8');
          draft.literalOccurrences.add(offset);
          at = text.indexOf(control, at + control.length);
        }
      }
    }
    draft.bytes.push(partBytes);
    draft.startByte = endByte;
  }

  for (const draft of drafts.values()) {
    draft.buffer = Buffer.concat(draft.bytes);
    draft.length = draft.buffer.length;
    delete draft.bytes;
  }
  return { drafts, issues };
}

export function draftOrThrow(drafts, id) {
  const draft = drafts.get(id);
  if (!draft) throw new Error('未知草稿 ' + JSON.stringify(id));
  return draft;
}

export function tokenizeDraft(draft, vocab, options = {}) {
  return tokenize(draft.buffer, vocab, {
    literalOccurrences: [...draft.literalOccurrences],
    ...options,
  });
}
