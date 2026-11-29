// 在 UTF-8 字节切片上做确定性 BPE 分词。
//
// 约定：
// - 观察位置以字节计算。任何切开 UTF-8 字符的位置都不是合法边界。
// - 控制标记优先于普通符号匹配，是整段、自带含义的 token。
// - 初始符号按最长匹配；没有覆盖的字符回退到逐字节符号。
// - 合并按 rank 从小到大尝试（rank 即声明顺序，`before` 越靠前越小）。
// - `holdTail`：末尾 token 仍可能被后续输入延长时，冻结所有触及最后一个
//   符号的合并，避免把尚未固定的词按已结计费。控制标记永不参与合并。

import { TextDecoder } from 'node:util';

export const decoder = new TextDecoder('utf-8', { fatal: true });

export function isUtf8Boundary(bytes, offset) {
  if (offset === 0 || offset === bytes.length) return true;
  if (offset < 0 || offset > bytes.length) return false;
  return (bytes[offset] & 0xc0) !== 0x80;
}

export function decodeUtf8(bytes) {
  return decoder.decode(Buffer.from(bytes));
}

function pairKey(left, right) {
  return left + '\u0000' + right;
}

export function normalizeVocab(raw) {
  if (raw && raw.rankByPair instanceof Map && Array.isArray(raw.merges) && raw.merges.every(rule => rule && typeof rule === 'object' && !Array.isArray(rule))) {
    return raw;
  }
  if (!raw || !Array.isArray(raw.merges)) throw new TypeError('词表缺少 merges');
  const rankByPair = new Map();
  const merges = raw.merges.map((pair, rank) => {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
      throw new TypeError('合并规则必须是两个字符串');
    }
    const rule = { left: pair[0], right: pair[1], result: pair[0] + pair[1], rank };
    if (!rankByPair.has(pairKey(rule.left, rule.right))) {
      rankByPair.set(pairKey(rule.left, rule.right), rule);
    }
    return rule;
  });
  const controls = [...new Set(raw.control ?? [])].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  const initialSymbols = [...new Set(raw.initialSymbols ?? [])].sort(
    (a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0),
  );
  return { merges, rankByPair, controls, initialSymbols, raw };
}

// 逐字符维护 code unit 下标与 UTF-8 字节下标。
function rawByteTokens(cp, startByte) {
  const encoded = Buffer.from(cp, 'utf8');
  if (encoded.length === 1) {
    return [{ text: cp, kind: 'byte', startByte, endByte: startByte + 1 }];
  }
  return [...encoded].map((byte, offset) => ({
    text: '\\x' + byte.toString(16).padStart(2, '0'),
    kind: 'byte',
    startByte: startByte + offset,
    endByte: startByte + offset + 1,
  }));
}

function seedSymbols(text, vocab, options) {
  const literalStarts = options.literalOccurrences ?? new Set();
  const globalLiterals = options.literalControls ?? new Set();
  const hardEdges = options.hardEdges ?? new Set();
  const out = [];
  let charIndex = 0;
  let byteOffset = 0;
  while (charIndex < text.length) {
    const control = vocab.controls.find(marker => text.startsWith(marker, charIndex));
    if (control) {
      const literal = literalStarts.has(byteOffset) || globalLiterals.has(control);
      const bytes = Buffer.byteLength(control, 'utf8');
      out.push({
        text: control,
        kind: literal ? 'literal' : 'control',
        startByte: byteOffset,
        endByte: byteOffset + bytes,
      });
      charIndex += control.length;
      byteOffset += bytes;
      continue;
    }
    const known = vocab.initialSymbols.find(symbol => text.startsWith(symbol, charIndex));
    if (known) {
      const bytes = Buffer.byteLength(known, 'utf8');
      out.push({ text: known, kind: 'known', startByte: byteOffset, endByte: byteOffset + bytes });
      charIndex += known.length;
      byteOffset += bytes;
      continue;
    }
    const cp = String.fromCodePoint(text.codePointAt(charIndex));
    const symbols = rawByteTokens(cp, byteOffset);
    for (const symbol of symbols) out.push(symbol);
    charIndex += cp.length;
    byteOffset += Buffer.byteLength(cp, 'utf8');
  }
  return { symbols: out };
}

// 把每个硬词界字面串的左右两端都登记成不可跨越的字节位置。
export function hardEdgesFor(text, words) {
  const edges = new Set();
  for (const word of words) {
    if (!word) continue;
    let at = text.indexOf(word);
    while (at !== -1) {
      const startByte = Buffer.byteLength(text.slice(0, at), 'utf8');
      edges.add(startByte);
      edges.add(startByte + Buffer.byteLength(word, 'utf8'));
      at = text.indexOf(word, at + word.length);
    }
  }
  return edges;
}

// 硬词界串覆盖的字节区间，用于禁止在受保护串内部暴露截断。
export function hardSpansFor(text, words) {
  const spans = [];
  for (const word of words) {
    if (!word) continue;
    const width = Buffer.byteLength(word, 'utf8');
    let at = text.indexOf(word);
    while (at !== -1) {
      const startByte = Buffer.byteLength(text.slice(0, at), 'utf8');
      spans.push({ startByte, endByte: startByte + width });
      at = text.indexOf(word, at + word.length);
    }
  }
  return spans;
}

function mergeablePair(a, b, options) {
  if (a.kind === 'control' || a.kind === 'literal' || b.kind === 'control' || b.kind === 'literal') return false;
  // 硬词界：两个符号之间的字节位置被声明为不可跨越。
  const hardEdges = options.hardEdges ?? new Set();
  if (hardEdges.has(a.endByte)) return false;
  return true;
}

function applyMerges(symbols, vocab, options) {
  let current = symbols.slice();
  const holdTail = Boolean(options.holdTail);
  const hardEdges = options.hardEdges ?? new Set();
  let guard = 0;
  for (;;) {
    guard += 1;
    if (guard > 1_000_000) throw new Error('合并未收敛');
    let best = null;
    for (let i = 0; i + 1 < current.length; i += 1) {
      const a = current[i];
      const b = current[i + 1];
      if (!mergeablePair(a, b, { hardEdges })) continue;
      // 触及最后一个符号的合并视为未固定。
      if (holdTail && i + 1 === current.length - 1) continue;
      const rule = vocab.rankByPair.get(pairKey(a.text, b.text));
      if (!rule) continue;
      if (!best || rule.rank < best.rule.rank) best = { index: i, rule };
    }
    if (!best) return current;
    const { index, rule } = best;
    const merged = {
      text: rule.result,
      kind: 'merged',
      startByte: current[index].startByte,
      endByte: current[index + 1].endByte,
      rank: rule.rank,
    };
    current = [...current.slice(0, index), merged, ...current.slice(index + 2)];
  }
}

/**
 * @param {Buffer|Uint8Array} input
 * @param {object} rawVocab
 * @param {{
 *   literalControls?: Iterable<string>,
 *   literalOccurrences?: Set<number>,
 *   hardWords?: Iterable<string>,
 *   hardEdges?: Set<number>,
 *   holdTail?: boolean,
 * }} [options]
 */
export function tokenize(input, rawVocab, options = {}) {
  const vocab = options.vocab ?? normalizeVocab(rawVocab);
  const bytes = Buffer.from(input);
  let text;
  try {
    text = decoder.decode(bytes);
  } catch {
    return { ok: false, reason: 'invalid-utf8', text: null, tokens: [], count: 0, conservativeCount: 0, boundaries: [], byteLength: bytes.length };
  }
  const hardEdges = new Set(options.hardEdges ?? []);
  for (const edge of hardEdgesFor(text, options.hardWords ?? [])) hardEdges.add(edge);
  const normalizedOptions = {
    ...options,
    literalOccurrences: new Set(options.literalOccurrences ?? []),
    literalControls: new Set(options.literalControls ?? []),
    hardEdges,
  };
  const { symbols } = seedSymbols(text, vocab, normalizedOptions);
  const merged = applyMerges(symbols, vocab, normalizedOptions);
  const tokens = merged.map((symbol, index) => ({
    index,
    text: symbol.text,
    kind: symbol.kind,
    startByte: symbol.startByte,
    endByte: symbol.endByte,
    rank: symbol.rank ?? null,
  }));
  const conservative = applyMerges(symbols, vocab, { ...normalizedOptions, holdTail: true });
  const boundarySet = new Set([0, bytes.length]);
  for (const token of tokens) {
    boundarySet.add(token.startByte);
    boundarySet.add(token.endByte);
  }
  const boundaries = [...boundarySet].sort((a, b) => a - b);
  return {
    ok: true,
    text,
    byteLength: bytes.length,
    tokens,
    count: tokens.length,
    conservativeCount: conservative.length,
    boundaries,
    controlTokens: tokens.filter(token => token.kind === 'control'),
    literalTokens: tokens.filter(token => token.kind === 'literal'),
    byteTokens: tokens.filter(token => token.kind === 'byte'),
    seedCount: symbols.length,
  };
}

