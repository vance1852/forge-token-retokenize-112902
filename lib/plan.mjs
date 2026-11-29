// 草稿换表计划：哪些字节可从一致边界继续，哪些必须重分词并重新核定预算。
//
// 计费口径：
// - `settled` 是已结费用，永远按旧版本记录，不因新词表 token 更少而回退。
// - `estimated` 只是新版本下的估算，不是已结费用。
// - 已结前缀中若有一个区间在新旧词表下 token 化不同，该区间必须重新分词；
//   但它的已结费用仍按旧账保留，不能把差额当成退款。

import { findConsistentBoundary, cutForBudget } from './boundary.mjs';
import { tokenize } from './tokenizer.mjs';
import { editionByRef } from './vocab.mjs';
import { draftOrThrow } from './draft.mjs';

function tokenSignature(token) {
  return `${token.startByte}:${token.endByte}:${token.kind === 'control' || token.kind === 'literal' ? token.kind : 'text'}:${token.text}`;
}

function accountsFor(records, draftId) {
  return (records.accounts ?? []).filter(account => account.draft === draftId);
}

function settledAt(accounts, endByte) {
  return accounts.find(account => account.meter === 'settled' && account.endByte === endByte) ?? null;
}

function estimatedAt(accounts, edition, endByte) {
  return (
    accounts.find(
      account => account.meter === 'estimated' && account.edition === edition && account.endByte != null && account.endByte >= (endByte ?? 0),
    ) ?? null
  );
}

function describeInterval(bytes, start, end, vocab, literalOccurrences) {
  const slice = bytes.subarray(start, end);
  const result = tokenize(slice, vocab, {
    literalOccurrences: [...literalOccurrences].filter(offset => offset >= start && offset < end).map(offset => offset - start),
  });
  return result;
}

/**
 * @param {object} options
 * @param {object} options.records
 * @param {object} options.compiled compileVocabularies 的结果
 * @param {Map<string, object>} options.drafts buildDrafts 的结果
 * @param {string} [options.draftId] 默认取 records.edit.draft
 * @param {string} [options.from] 默认取该草稿的 settled 账
 * @param {string} [options.to] 默认取 records.edit.edition
 */
export function planSwitch({ records, compiled, drafts, draftId, from, to }) {
  const edit = records.edit ?? {};
  const id = draftId ?? edit.draft;
  if (!id) throw new Error('记录里没有指定草稿');
  const draft = draftOrThrow(drafts, id);
  const accounts = accountsFor(records, id);

  const accepted = (records.accepted ?? []).filter(item => item.draft === id);
  const fromId =
    from ??
    accepted[accepted.length - 1]?.edition ??
    accounts.find(a => a.meter === 'settled')?.edition ??
    compiled.editions[0]?.id;
  const toId = to ?? edit.edition ?? compiled.editions[compiled.editions.length - 1]?.id;
  const oldEdition = editionByRef(compiled, fromId);
  const newEdition = editionByRef(compiled, toId);
  if (!oldEdition) throw new Error('未知旧版本 ' + JSON.stringify(fromId));
  if (!newEdition) throw new Error('未知新版本 ' + JSON.stringify(toId));

  const lastAccepted = accepted[accepted.length - 1] ?? null;
  const confirmedEnd = lastAccepted?.endByte ?? accounts.find(a => a.meter === 'settled')?.endByte ?? draft.length;
  const settledAccount = settledAt(accounts, confirmedEnd) ?? null;
  const settledUsed = settledAccount?.used ?? lastAccepted?.used ?? 0;

  // 硬词界（声明或词表）：合并不能跨过这些串的端点。
  const hardWords = [
    ...new Set([...(records.boundary?.hardBoundaries ?? []), ...oldEdition.hardBoundaries, ...newEdition.hardBoundaries]),
  ];
  // 受保护串：规程 `boundary none inside "..."` 指定，不能在串内部暴露截断。
  const protectedWords = [
    ...new Set([...(compiled.boundaryRules ?? []).map(rule => rule.inside).filter(Boolean), ...hardWords]),
  ];

  const problems = [];
  if (confirmedEnd > draft.length) {
    problems.push({
      code: 'confirmed-past-draft-end',
      severity: 'error',
      message: '已确认结束位置超出草稿实际字节，草稿被截断或拼接不完整',
      evidence: { confirmedEnd, draftLength: draft.length },
    });
  }
  const clampedConfirmed = Math.min(confirmedEnd, draft.length);
  if (clampedConfirmed !== confirmedEnd) {
    problems.push({
      code: 'cannot-restore-confirmed-tail',
      severity: 'error',
      message: '无法恢复已确认的最后一段文本，只能保留草稿里实际存在的字节',
      evidence: { confirmedEnd, recovered: clampedConfirmed },
    });
  }
  const confirmedBytes = draft.buffer.subarray(0, clampedConfirmed);
  let confirmedInvalid = false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(confirmedBytes);
  } catch {
    confirmedInvalid = true;
    problems.push({
      code: 'confirmed-invalid-utf8',
      severity: 'error',
      message: '已确认前缀不是完整 UTF-8，无法原样保留为文本',
      evidence: { confirmedEnd: clampedConfirmed },
    });
  }

  const boundary = confirmedInvalid
    ? {
        offset: 0,
        carriedTokens: 0,
        reason: 'invalid-utf8',
        unrecoverable: true,
        oldSettled: null,
        newFull: null,
      }
    : findConsistentBoundary({
        confirmed: confirmedBytes,
        full: draft.buffer,
        oldVocab: oldEdition.vocab,
        newVocab: newEdition.vocab,
        literalOccurrences: draft.literalOccurrences,
        hardWords,
        protectedWords,
      });

  const carried = boundary.oldSettledTokensBefore ?? [];
  const reTokenizeStart = boundary.offset;
  const reMeterEnd = clampedConfirmed;
  const needsRetokenize = reTokenizeStart < reMeterEnd;

  const oldWhole = confirmedInvalid ? null : tokenize(draft.buffer, oldEdition.vocab, { literalOccurrences: [...draft.literalOccurrences], holdTail: true });
  const newWhole = tokenize(draft.buffer, newEdition.vocab, { literalOccurrences: [...draft.literalOccurrences], holdTail: true });
  const newOptimistic = tokenize(draft.buffer, newEdition.vocab, { literalOccurrences: [...draft.literalOccurrences], holdTail: false });
  const oldOptimistic = confirmedInvalid ? null : tokenize(draft.buffer, oldEdition.vocab, { literalOccurrences: [...draft.literalOccurrences], holdTail: false });

  // 上下文中的重分词证据：整份草稿分别按新旧表观察，取与已确认区间相交的 token。
  // 关键情形是新版在确认末尾之后仍有合并（如 alphabeta），孤立切片看不出来。
  const intersectsConfirmed = token => token.startByte < clampedConfirmed && token.endByte > reTokenizeStart;
  const oldContextTokens = (oldOptimistic?.tokens ?? []).filter(intersectsConfirmed);
  const newContextTokens = (newOptimistic?.tokens ?? []).filter(intersectsConfirmed);
  const crossesConfirmed = token => token.startByte < clampedConfirmed && token.endByte > clampedConfirmed;
  const oldContextSignature = oldContextTokens.map(tokenSignature).join('\u0001');
  const newContextSignature = newContextTokens.map(tokenSignature).join('\u0001');
  const contextDiffers = oldContextSignature !== newContextSignature;
  const crossingTokens = newContextTokens.filter(crossesConfirmed).map(token => ({
    text: token.text,
    startByte: token.startByte,
    endByte: token.endByte,
  }));

  // 重分词区间要把跨过确认末尾的 token 一并纳入，否则已结的字节 4–9 和新版
  // 生成的 alpha|beta 会同时存在，既保留旧账又再计一次。
  const crossingEnd = newContextTokens
    .filter(crossesConfirmed)
    .reduce((max, token) => Math.max(max, token.endByte), reMeterEnd);

  const retokenized = describeInterval(draft.buffer, reTokenizeStart, reMeterEnd, newEdition.vocab, draft.literalOccurrences);
  const retokenizedOld = describeInterval(draft.buffer, reTokenizeStart, reMeterEnd, oldEdition.vocab, draft.literalOccurrences);
  const retokenizedContext = describeInterval(draft.buffer, reTokenizeStart, crossingEnd, newEdition.vocab, draft.literalOccurrences);
  const retokenizedContextOld = describeInterval(draft.buffer, reTokenizeStart, crossingEnd, oldEdition.vocab, draft.literalOccurrences);

  // 重分词窗口会退役哪些已结 token：按旧版的已结分词统计落在窗口内的 token。
  // 旧版末尾冻结才是真实的计费粒度（本例是 al+pha，不是 alpha）。
  const settledSource = boundary.oldSettled ?? oldWhole;
  const retiredSettledTokens = (settledSource?.tokens ?? []).filter(
    token => token.startByte >= reTokenizeStart && token.endByte <= reMeterEnd,
  );
  const retiredSettledCount = retiredSettledTokens.length;

  const editStart = edit.startsAt ?? clampedConfirmed;
  const editStartAdjusted = editStart < reTokenizeStart || editStart > clampedConfirmed ? true : editStart !== reTokenizeStart && needsRetokenize;
  const startsAtIssues = [];
  if (editStart > clampedConfirmed) {
    startsAtIssues.push({
      code: 'edit-start-past-confirmed',
      message: '编辑起点越过已确认文本，中间字节没有记录来源',
      evidence: { editStart, confirmedEnd: clampedConfirmed },
    });
  } else if (editStart < reTokenizeStart) {
    startsAtIssues.push({
      code: 'edit-start-before-consistent-boundary',
      message: '编辑起点落在可继续的一致边界之前，需要从更早位置重分词',
      evidence: { editStart, consistentBoundary: reTokenizeStart },
    });
  } else if (needsRetokenize && editStart > reTokenizeStart) {
    startsAtIssues.push({
      code: 'edit-start-inside-retokenized-region',
      message: '编辑起点落在需要重分词并且已换表的区间内，继续位置必须回退到一致边界',
      evidence: { editStart, consistentBoundary: reTokenizeStart },
    });
  }

  const boundaryRule = (records.boundary ?? {});
  const maxTokens = boundaryRule.maxTokens;
  const reserve = boundaryRule.reserve;
  let budget = null;
  if (Number.isFinite(maxTokens) && Number.isFinite(reserve)) {
    budget = cutForBudget({
      full: draft.buffer,
      vocab: newEdition.vocab,
      maxTokens,
      reserve,
      confirmedEnd: clampedConfirmed,
      allowedCuts: boundaryRule.canCutAfter ?? null,
      literalOccurrences: draft.literalOccurrences,
      hardWords,
      protectedWords,
    });
  }

  const settledFee = settledUsed;
  const optimisticNew = newWhole.count;
  const optimisticOld = oldWhole?.count ?? null;
  // 同一段已确认前缀在新版下的 token 数；与已结费用比较，判断是否出现“新版更少”。
  const newConfirmed = confirmedInvalid
    ? null
    : tokenize(draft.buffer.subarray(0, clampedConfirmed), newEdition.vocab, {
        literalOccurrences: [...draft.literalOccurrences].filter(offset => offset < clampedConfirmed),
        holdTail: false,
      });
  const newConfirmedCount = newConfirmed?.ok ? newConfirmed.count : null;
  const noRefund = newConfirmedCount != null && newConfirmedCount < settledFee;
  const estimatedAccount = estimatedAt(accounts, newEdition.id, editStart);
  const estimatedUsed = estimatedAccount?.used ?? optimisticNew;

  const retokenizedBytes = Math.max(0, reMeterEnd - reTokenizeStart);
  const carriedBytes = reTokenizeStart;
  const preservedBytes = clampedConfirmed;

  const warnings = [];
  if (noRefund) {
    warnings.push({
      code: 'new-count-below-settled',
      message: '同一段已确认文本在新版下 token 更少，但已结费用不回退；差额不是退款',
      evidence: { settledUsed: settledFee, newConfirmedCount },
    });
  }
  if (estimatedUsed < settledFee) {
    warnings.push({
      code: 'estimate-below-settled',
      message: '新版本的估算值不是已结费用，不能当作结算依据',
      evidence: { estimatedUsed, settledUsed: settledFee },
    });
  }
  if (boundary.unrecoverable) {
    warnings.push({
      code: 'unrecoverable-region',
      message: '一致边界之前存在无法按新表恢复的区间，只保留已确证旧文本',
      evidence: { consistentBoundary: reTokenizeStart, confirmedEnd: clampedConfirmed },
    });
  }
  if (budget && budget.ok === false) {
    warnings.push({
      code: 'budget-infeasible',
      message: '在允许暴露的位置内找不到满足预算且不损坏控制段的截断',
      evidence: { reason: budget.reason, considered: budget.considered ?? [] },
    });
  }

  return {
    draftId: id,
    draftLength: draft.length,
    from: oldEdition.id,
    to: newEdition.id,
    confirmed: {
      endByte: clampedConfirmed,
      declaredEndByte: confirmedEnd,
      settledUsed,
      account: settledAccount,
      text: draft.buffer.subarray(0, clampedConfirmed).toString('utf8'),
      invalidUtf8: confirmedInvalid,
    },
    consistent: {
      offset: reTokenizeStart,
      carriedBytes,
      carriedTokens: carried.length,
      carriedTokenTexts: carried.map(token => token.text),
      reason: boundary.reason,
      oldTokensBefore: boundary.oldTokensBefore ?? [],
      newTokensBefore: boundary.newTokensBefore ?? [],
    },
    continuation: {
      requestedStartsAt: editStart,
      legalStartsAt: reTokenizeStart,
      appendAt: clampedConfirmed,
      adjusted: startsAtIssues.length > 0,
      issues: startsAtIssues,
    },
    retokenize: {
      needed: needsRetokenize,
      startByte: reTokenizeStart,
      endByte: reMeterEnd,
      bytes: retokenizedBytes,
      // 纳入跨确认末尾的 token 后的实际重分词窗口，必须从新 token 边界起算。
      billingEndByte: crossingEnd,
      billingBytes: Math.max(0, crossingEnd - reTokenizeStart),
      retiresSettledTokens: retiredSettledCount,
      retiredSettledTexts: retiredSettledTokens.map(token => token.text),
      oldTokens: retokenizedOld.ok ? retokenizedOld.count : null,
      newTokens: retokenized.ok ? retokenized.count : null,
      oldTokenTexts: retokenizedOld.ok ? retokenizedOld.tokens.map(token => token.text) : [],
      newTokenTexts: retokenized.ok ? retokenized.tokens.map(token => token.text) : [],
      oldContextTokens: retokenizedContextOld.ok ? retokenizedContextOld.count : null,
      newContextTokens: retokenizedContext.ok ? retokenizedContext.count : null,
      newContextTokenTexts: retokenizedContext.ok ? retokenizedContext.tokens.map(token => token.text) : [],
      contextDiffers,
      crossingTokens,
      reason: needsRetokenize ? 'same bytes tokenize differently across editions' : 'prefix tokens identical',
    },
    preserved: {
      bytes: preservedBytes,
      text: draft.buffer.subarray(0, preservedBytes).toString('utf8'),
    },
    rendered: {
      oldTokens: optimisticOld,
      newTokens: optimisticNew,
      oldConservativeTokens: oldWhole?.conservativeCount ?? null,
      newConservativeTokens: newWhole.conservativeCount,
    },
    billing: {
      settledUsed: settledFee,
      settledEdition: oldEdition.id,
      newConfirmedCount,
      estimatedUsed,
      estimatedEdition: newEdition.id,
      estimatedAccount,
      noRefund,
      note: 'settled 只按旧账，estimated 不代表已结',
    },
    budget,
    problems,
    warnings,
  };
}


