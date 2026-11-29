// 版本切换的一致性边界与预算内截断。
//
// 一致性边界必须同时满足：
// 1. 在旧版已结分词里是 token 边界（已结费用可以按 token 拆分）；
// 2. 在旧版与新版的前缀分词里，边界之前的 token 序列完全相同；
// 3. 在整份草稿的新版分词里也不是某个 token 的内部（后续输入不会把它延长）。
//
// 截断只允许发生在：
// - 显式允许的暴露位置（或整份草稿末尾）；
// - UTF-8 字符边界与 token 边界；
// - 不切开任何控制标记或转义字面标记；
// - 不会把普通数据尾部留成控制标记的前缀（否则后续输入可能把它补成标记）。
// 截断永远不会丢弃已确认的前缀文本。

import { tokenize, isUtf8Boundary, normalizeVocab, hardEdgesFor, hardSpansFor, decodeUtf8 } from './tokenizer.mjs';

function strip(data) {
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

function signature(token) {
  const category = token.kind === 'control' ? 'control' : token.kind === 'literal' ? 'literal' : 'text';
  return `${token.startByte}:${token.endByte}:${category}:${token.text}`;
}

function boundarySet(result) {
  const set = new Set([0]);
  for (const token of result.tokens) {
    set.add(token.startByte);
    set.add(token.endByte);
  }
  return set;
}

function utf8BoundarySet(result) {
  return new Set([...boundarySet(result)].filter(offset => offset >= 0 && offset <= result.byteLength));
}

function tokenAt(result, offset) {
  return result.tokens.find(token => token.startByte < offset && token.endByte > offset) ?? null;
}

function prefixTokens(result, offset) {
  return result.tokens.filter(token => token.endByte <= offset);
}

/**
 * 找出可以从旧版词表无缝续接到新版词表的字节位置。
 *
 * @param {{
 *   confirmed: Buffer|Uint8Array,
 *   full?: Buffer|Uint8Array,
 *   oldVocab: object,
 *   newVocab: object,
 *   literalOccurrences?: Iterable<number>,
 *   hardWords?: Iterable<string>,
 *   protectedWords?: Iterable<string>,
 * }} input
 */
export function findConsistentBoundary({
  confirmed,
  full,
  oldVocab,
  newVocab,
  literalOccurrences = [],
  hardWords = [],
  protectedWords = hardWords,
}) {
  const confirmedBytes = strip(confirmed);
  const fullBytes = full ? strip(full) : confirmedBytes;
  const fullLiterals = new Set(literalOccurrences);
  const confirmedLiterals = [...fullLiterals].filter(offset => offset < confirmedBytes.length);

  const oldSettled = tokenize(confirmedBytes, oldVocab, { literalOccurrences: confirmedLiterals, holdTail: true, hardWords });
  const oldPrefix = tokenize(confirmedBytes, oldVocab, { literalOccurrences: confirmedLiterals, holdTail: false, hardWords });
  const newPrefix = tokenize(confirmedBytes, newVocab, { literalOccurrences: confirmedLiterals, holdTail: false, hardWords });
  const newSettled = tokenize(confirmedBytes, newVocab, { literalOccurrences: confirmedLiterals, holdTail: true, hardWords });
  const newFull = tokenize(fullBytes, newVocab, { literalOccurrences: fullLiterals, holdTail: false, hardWords });

  const invalid = [oldSettled, oldPrefix, newPrefix, newSettled, newFull].find(result => !result.ok);
  if (invalid) {
    return {
      offset: 0,
      carriedTokens: 0,
      reason: 'invalid-utf8',
      oldSettled,
      oldPrefix,
      newPrefix,
      newSettled,
      newFull,
      unrecoverable: true,
    };
  }

  const fullProtected = hardSpansFor(decodeUtf8(fullBytes), protectedWords);

  const candidates = [...utf8BoundarySet(oldSettled)]
    .filter(offset => offset <= confirmedBytes.length)
    .filter(offset => utf8BoundarySet(oldPrefix).has(offset))
    .filter(offset => utf8BoundarySet(newPrefix).has(offset))
    .filter(offset => utf8BoundarySet(newSettled).has(offset))
    .filter(offset => utf8BoundarySet(newFull).has(offset))
    .filter(offset => isUtf8Boundary(confirmedBytes, offset))
    // 不能停在硬词界定义的受保护串内部。
    .filter(offset => !fullProtected.some(span => span.startByte < offset && span.endByte > offset))
    .sort((a, b) => b - a);

  for (const offset of candidates) {
    const before = prefixTokens(oldPrefix, offset).map(signature).join('\u0001');
    const after = prefixTokens(newPrefix, offset).map(signature).join('\u0001');
    if (before !== after) continue;
    return {
      offset,
      carriedTokens: prefixTokens(oldSettled, offset).length,
      oldTokensBefore: prefixTokens(oldPrefix, offset),
      newTokensBefore: prefixTokens(newPrefix, offset),
      oldSettledTokensBefore: prefixTokens(oldSettled, offset),
      protectedSpans: fullProtected,
      reason: offset === 0 ? 'no-common-prefix' : 'common-token-prefix',
      oldSettled,
      oldPrefix,
      newPrefix,
      newSettled,
      newFull,
      unrecoverable: false,
    };
  }

  return {
    offset: 0,
    carriedTokens: 0,
    reason: 'no-common-prefix',
    oldSettled,
    oldPrefix,
    newPrefix,
    newSettled,
    newFull,
    unrecoverable: false,
  };
}

export function endsWithControlPrefix(text, vocab) {
  for (const control of vocab.controls) {
    if (text.endsWith(control)) continue; // 完整的标记身份明确。
    for (let length = 1; length < control.length; length += 1) {
      const prefix = control.slice(0, length);
      if (text.endsWith(prefix)) return { control, prefix };
    }
  }
  return null;
}

/**
 * 在 token 总额内选择最远的合法截断点，并保留已确认前缀。
 *
 * @param {{
 *   full: Buffer|Uint8Array,
 *   vocab: object,
 *   maxTokens: number,
 *   reserve: number,
 *   confirmedEnd?: number,
 *   allowedCuts?: Iterable<number>,
 *   literalOccurrences?: Iterable<number>,
 *   hardWords?: Iterable<string>,
 *   protectedWords?: Iterable<string>,
 *   guardTail?: boolean,
 * }} input
 */
export function cutForBudget({
  full,
  vocab,
  maxTokens,
  reserve,
  confirmedEnd = full ? strip(full).length : 0,
  allowedCuts,
  literalOccurrences = [],
  hardWords = [],
  protectedWords = hardWords,
  guardTail = false,
}) {
  const bytes = strip(full);
  const normalized = normalizeVocab(vocab.vocab ?? vocab);
  const fullLiterals = new Set(literalOccurrences);
  const fullResult = tokenize(bytes, normalized, { literalOccurrences: fullLiterals, holdTail: true, hardWords });
  if (!fullResult.ok) {
    return {
      ok: false,
      overBudget: false,
      cut: null,
      available: maxTokens - reserve,
      reason: 'invalid-utf8',
      preservedBytes: 0,
    };
  }
  const available = maxTokens - reserve;
  if (available < 0) {
    return { ok: false, overBudget: true, cut: null, available, reason: 'reserve-exceeds-total', preservedBytes: 0 };
  }

  const legal = new Set();
  for (const offset of allowedCuts ?? []) {
    if (Number.isInteger(offset) && offset >= 0 && offset <= bytes.length) legal.add(offset);
  }
  legal.add(bytes.length);
  if (allowedCuts == null) {
    for (const offset of utf8BoundarySet(fullResult)) legal.add(offset);
  }

  const considered = [];
  const validCuts = [];
  const protectedSpans = hardSpansFor(fullResult.text, protectedWords);
  for (const cut of [...legal].sort((a, b) => a - b)) {
    if (cut < confirmedEnd) {
      considered.push({ cut, ok: false, reason: 'would-drop-confirmed-text' });
      continue;
    }
    if (!isUtf8Boundary(bytes, cut)) {
      considered.push({ cut, ok: false, reason: 'splits-utf8-character' });
      continue;
    }
    const protectedSpan = protectedSpans.find(span => span.startByte < cut && span.endByte > cut);
    if (protectedSpan) {
      considered.push({ cut, ok: false, reason: 'inside-protected-word', span: protectedSpan });
      continue;
    }
    // 切在 token 内部（包括控制标记内部）都视为切开 token；
    // 单独定位控制段供调用方区分。
    if (!utf8BoundarySet(fullResult).has(cut)) {
      const straddling = tokenAt(fullResult, cut);
      const reason = straddling?.kind === 'control'
        ? 'splits-control-marker'
        : straddling?.kind === 'literal'
          ? 'splits-literal-marker'
          : 'splits-token';
      considered.push({ cut, ok: false, reason, token: straddling });
      continue;
    }
    const control = tokenAt(fullResult, cut);
    if (control) {
      considered.push({ cut, ok: false, reason: control.kind === 'literal' ? 'splits-literal-marker' : 'splits-control-marker', token: control });
      continue;
    }
    const prefix = bytes.subarray(0, cut);
    const prefixLiterals = [...fullLiterals].filter(offset => offset < cut);
    const prefixResult = tokenize(prefix, normalized, { literalOccurrences: prefixLiterals, holdTail: true, hardWords });
    if (!prefixResult.ok) {
      considered.push({ cut, ok: false, reason: 'invalid-prefix' });
      continue;
    }
    if (cut < bytes.length || guardTail) {
      // 截断点之后若还有字节，尾部控制前缀会在后续输入到达时改变身份；
      // 流式续写（guardTail）时即使停在文末也要检查。
      const tail = prefixResult.text;
      const marker = endsWithControlPrefix(tail, normalized);
      if (marker) {
        considered.push({ cut, ok: false, reason: guardTail ? 'tail-is-control-prefix' : 'leaves-control-prefix', marker });
        continue;
      }
    }
    const tokens = prefixResult.count;
    if (tokens > available) {
      considered.push({ cut, ok: false, reason: 'exceeds-token-budget', tokens, available });
      continue;
    }
    validCuts.push({ cut, tokens, truncated: cut < bytes.length, literalTail: prefixResult.literalTokens.length > 0 });
    considered.push({ cut, ok: true, tokens, available });
  }

  if (validCuts.length === 0) {
    return {
      ok: false,
      overBudget: true,
      cut: null,
      available,
      reason: 'no-cut-within-budget',
      preservedBytes: confirmedEnd,
      considered,
      fullTokens: fullResult.count,
    };
  }

  const best = validCuts[validCuts.length - 1];
  return {
    ok: true,
    overBudget: false,
    cut: best.cut,
    tokens: best.tokens,
    truncated: best.truncated,
    available,
    fullTokens: fullResult.count,
    preservedBytes: confirmedEnd,
    considered,
  };
}
