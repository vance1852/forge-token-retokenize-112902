// 把声明与 records.vocab 合成可执行的词表编译器。
//
// 编译结果同时保留：
// - 每个版本的合并规则（含优先级 rank，越小越先合并）
// - 控制标记、初始符号（已知词）、硬词界
// - 声明与词表之间的结构性冲突，便于在继续生成前阻断

import { parseProgram, mergesWithRank } from './program.mjs';
import { normalizeVocab } from './tokenizer.mjs';

function collectMergePairs(raw) {
  return (raw?.merges ?? []).map(pair => pair.join('\u0000'));
}

export function compileVocabularies(records, programInput) {
  if (!records || typeof records !== 'object') throw new TypeError('records 必须是对象');
  const vocabularies = records.vocab;
  if (!vocabularies || typeof vocabularies !== 'object' || Array.isArray(vocabularies)) {
    throw new TypeError('records.vocab 必须是按版本命名的对象');
  }
  const program = typeof programInput === 'string' || Buffer.isBuffer(programInput)
    ? parseProgram(programInput)
    : programInput ?? { editions: [], boundaries: [], literals: [], problems: [] };

  const editions = Object.entries(vocabularies).map(([id, raw]) => {
    const vocab = normalizeVocab(raw);
    const number = Number(/^v(\d+)$/.exec(id)?.[1] ?? NaN);
    return {
      id,
      number: Number.isFinite(number) ? number : null,
      merges: vocab.merges,
      controls: vocab.controls,
      initialSymbols: vocab.initialSymbols,
      hardBoundaries: (raw.hardBoundaries ?? []).map(String),
      raw,
      vocab,
    };
  });
  editions.sort((a, b) => (a.number ?? 0) - (b.number ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const byId = new Map(editions.map(edition => [edition.id, edition]));
  const conflicts = [];
  const warnings = [];

  for (const problem of program.problems ?? []) {
    const code = problem.code === 'no-editions' ? 'program-no-editions' : 'program-' + problem.code;
    if (problem.code === 'no-editions') warnings.push({ ...problem, code });
    else conflicts.push({ ...problem, code, severity: 'error' });
  }

  // 结构性检查：每个版本内部。
  for (const edition of editions) {
    const seen = new Map();
    for (const merge of edition.merges) {
      const key = merge.left + '\u0000' + merge.right;
      if (seen.has(key)) {
        conflicts.push({
          code: 'duplicate-merge',
          severity: 'warning',
          edition: edition.id,
          message: '同一合并对重复声明，保留优先级更高的规则',
          evidence: { pair: [merge.left, merge.right], ranks: [seen.get(key), merge.rank] },
        });
      } else {
        seen.set(key, merge.rank);
      }
      for (const control of edition.controls) {
        if (merge.result.includes(control)) {
          conflicts.push({
            code: 'merge-builds-control',
            severity: 'error',
            edition: edition.id,
            message: '普通符号的合并结果包含控制标记，普通数据可能被解释为标记',
            evidence: { merge: [merge.left, merge.right], result: merge.result, control, rank: merge.rank },
          });
        }
      }
    }
    for (const control of edition.controls) {
      for (const symbol of edition.initialSymbols) {
        if (symbol.includes(control) || control.includes(symbol)) {
          conflicts.push({
            code: 'control-symbol-overlap',
            severity: 'error',
            edition: edition.id,
            message: '初始符号与控制标记互相包含，分片时的身份无法稳定判定',
            evidence: { control, symbol },
          });
        }
      }
    }
    for (let i = 0; i < edition.controls.length; i += 1) {
      for (let j = i + 1; j < edition.controls.length; j += 1) {
        const a = edition.controls[i];
        const b = edition.controls[j];
        if (a.startsWith(b) || b.startsWith(a)) {
          conflicts.push({
            code: 'control-prefix-overlap',
            severity: 'error',
            edition: edition.id,
            message: '一个控制标记是另一个的前缀，流式识别会产生歧义',
            evidence: { controls: [a, b] },
          });
        }
      }
    }
  }

  // 声明与词表的对齐。
  for (const declared of program.editions) {
    const edition = byId.get(declared.id);
    if (!edition) {
      conflicts.push({
        code: 'declared-edition-missing',
        severity: 'error',
        edition: declared.id,
        message: '规程声明了词表中不存在的版本',
        evidence: { line: declared.line },
      });
      continue;
    }
    const declaredPairs = declared.merges.map(merge => merge.left + '\u0000' + merge.right);
    const actualPairs = collectMergePairs(edition.raw);
    if (declaredPairs.join('\u0001') !== actualPairs.join('\u0001')) {
      conflicts.push({
        code: 'merge-priority-mismatch',
        severity: 'warning',
        edition: edition.id,
        message: '规程声明的合并顺序与词表不一致，以词表为准',
        evidence: { declared: declaredPairs.map(pair => pair.split('\u0000')), actual: actualPairs.map(pair => pair.split('\u0000')) },
      });
    }
    const declaredControls = [...declared.controls].sort();
    const actualControls = [...edition.controls].sort();
    if (declaredControls.join('\u0001') !== actualControls.join('\u0001')) {
      conflicts.push({
        code: 'control-set-mismatch',
        severity: 'warning',
        edition: edition.id,
        message: '规程声明的控制标记与词表不一致',
        evidence: { declared: declaredControls, actual: actualControls },
      });
    }
  }

  const literalRules = (program.literals ?? []).map(rule => ({
    ...rule,
    controls: editions.flatMap(edition => edition.controls.filter(control => control === rule.text)),
    editions: editions.filter(edition => edition.controls.includes(rule.text)).map(edition => edition.id),
  }));

  // 分片末尾仍可能改变的词边界：某个 token 文本同时是更早优先级合并规则的一侧时，
  // 后续输入可能把它继续延长。对每个版本给出这些“未固定”文本，便于调用方
  // 在分片结束时保守计费，而不是把最后一段当成最终 token。
  for (const edition of editions) {
    const leftSide = new Set(edition.merges.map(merge => merge.left));
    const rightSide = new Set(edition.merges.map(merge => merge.right));
    const continuable = new Set();
    for (const merge of edition.merges) {
      // 结果的左半或右半能作为更长合并的一端，就说明它可以被后续输入延长。
      if (leftSide.has(merge.result) || rightSide.has(merge.result)) continuable.add(merge.result);
      if (merge.left.length < merge.result.length) continuable.add(merge.left);
      if (merge.right.length < merge.result.length) continuable.add(merge.right);
    }
    edition.continuableTexts = [...continuable].sort();
    edition.fixedControls = [...edition.controls];
  }

  // 跨版本身份冲突：同一文本在一个版本是控制标记，在另一个版本是普通可合并符号。
  for (let i = 0; i < editions.length; i += 1) {
    for (let j = i + 1; j < editions.length; j += 1) {
      const a = editions[i];
      const b = editions[j];
      for (const control of a.controls) {
        const asMergeEnd = b.merges.some(merge => merge.left === control || merge.right === control || merge.result === control);
        const asInitial = b.initialSymbols.includes(control);
        if (asMergeEnd || asInitial) {
          conflicts.push({
            code: 'control-identity-changes',
            severity: 'warning',
            edition: `${a.id}->${b.id}`,
            message: '同一文本在旧版是控制标记，在新版可作为普通符号，继续生成前必须按版本区分身份',
            evidence: { text: control, from: a.id, to: b.id, asInitial, asMergeEnd },
          });
        }
      }
      const aInitial = new Set(a.initialSymbols);
      for (const control of b.controls) {
        if (aInitial.has(control) || a.merges.some(merge => merge.result === control)) {
          conflicts.push({
            code: 'control-identity-changes',
            severity: 'warning',
            edition: `${a.id}->${b.id}`,
            message: '同一文本在新版是控制标记，但在旧版是普通符号，重分词时可能改变身份',
            evidence: { text: control, from: a.id, to: b.id },
          });
        }
      }
    }
  }

  return {
    editions,
    byId,
    program,
    literalRules,
    boundaryRules: program.boundaries ?? [],
    conflicts,
    warnings,
    // 规程里声明的 `before` 顺序可直接转成 rank，用于和 records 对照。
    declaredMerges: (program.editions ?? []).map(edition => ({
      id: edition.id,
      merges: mergesWithRank(edition.merges.map(merge => [merge.left, merge.right])),
    })),
  };
}

export function editionByRef(compiled, ref) {
  if (!ref) return null;
  const direct = compiled.byId.get(ref);
  if (direct) return direct;
  const numeric = /^(\d+)$/.exec(String(ref));
  if (numeric) {
    const number = Number(numeric[1]);
    return compiled.editions.find(edition => edition.number === number) ?? null;
  }
  return null;
}

