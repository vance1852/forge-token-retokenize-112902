// 在换表计划之上办理一次本地草稿的继续生成。
//
// - 已确认前缀原样保留；重分词从一致边界开始，而不是从用户给的编辑起点开始。
// - 追加文本按新版词表分词；流式续写时末尾 token 保守冻结，避免把可能与后续
//   输入合并的最后一段按最终计费。
// - 下游 token 总额内只允许在暴露位置截断：追加段内的 token 边界，或记录声明的
//   安全位置；绝不切开控制标记、字面标记或 UTF-8 字符，也不在末尾留下控制前缀。
// - 已结费用不因新版 token 更少而改变。

import { cutForBudget, endsWithControlPrefix, findConsistentBoundary } from './boundary.mjs';
import { tokenize } from './tokenizer.mjs';
import { planSwitch } from './plan.mjs';
import { draftOrThrow } from './draft.mjs';
import { editionByRef } from './vocab.mjs';

/**
 * @param {{
 *   records: object,
 *   compiled: object,
 *   drafts: Map<string, object>,
 *   draftId?: string,
 *   from?: string,
 *   to?: string,
 *   appended?: string,
 *   appendedIsLiteral?: boolean,
 *   streaming?: boolean,
 * }} input
 */
export function continueDraft({
  records,
  compiled,
  drafts,
  draftId,
  from,
  to,
  appended = '',
  appendedIsLiteral = false,
  streaming = true,
}) {
  const plan = planSwitch({ records, compiled, drafts, draftId, from, to });
  const draft = draftOrThrow(drafts, plan.draftId);
  const newEdition = editionByRef(compiled, plan.to);
  const appendBytes = Buffer.from(appended, 'utf8');
  const combined = Buffer.concat([draft.buffer, appendBytes]);
  const appendedStart = draft.length;
  const appendedEnd = combined.length;

  const literalOccurrences = new Set(draft.literalOccurrences);
  if (appendedIsLiteral) {
    const text = appendBytes.toString('utf8');
    for (const control of newEdition.controls) {
      let at = text.indexOf(control);
      while (at !== -1) {
        literalOccurrences.add(appendedStart + Buffer.byteLength(text.slice(0, at), 'utf8'));
        at = text.indexOf(control, at + control.length);
      }
    }
  }

  const hardWords = [
    ...new Set([...(records.boundary?.hardBoundaries ?? []), ...newEdition.hardBoundaries]),
  ];
  const protectedWords = [
    ...new Set([...(compiled.boundaryRules ?? []).map(rule => rule.inside).filter(Boolean), ...hardWords]),
  ];

  const boundaryRule = records.boundary ?? {};
  const maxTokens = boundaryRule.maxTokens;
  const reserve = boundaryRule.reserve;

  // 追加后必须重新找一致边界：新追加的字节可能让旧版已结的 token 继续合并
  // （alpha + beta -> alphabeta），继续生成不能停在旧的确认末尾，否则会把
  // 已付费的 alpha 再计一次。
  const afterBoundary = findConsistentBoundary({
    confirmed: combined,
    full: combined,
    oldVocab: editionByRef(compiled, plan.from).vocab,
    newVocab: newEdition.vocab,
    literalOccurrences,
    hardWords,
    protectedWords,
  });
  // 一致边界只可能落在旧确认范围内，不会越过它去“结转”刚追加的新 token。
  const regionStart = afterBoundary.unrecoverable ? 0 : Math.min(afterBoundary.offset, plan.confirmed.endByte);

  // 追加段自身的 token 边界是天然可暴露位置；记录声明的 canCutAfter 也可用。
  // 流式续写时最后一个 token 可能继续增长，其端点不作为截断点。
  const appendedTokens = tokenize(combined.subarray(regionStart), newEdition.vocab, {
    literalOccurrences: [...literalOccurrences]
      .filter(offset => offset >= regionStart)
      .map(offset => offset - regionStart),
    holdTail: streaming,
    hardWords,
  });
  const appendedBoundaries = appendedTokens.ok
    ? appendedTokens.tokens
        .map(token => token.endByte + regionStart)
        .filter(offset => offset >= appendedStart && offset <= appendedEnd)
    : [];

  const candidates = new Set([appendedStart, ...appendedBoundaries]);
  for (const offset of boundaryRule.canCutAfter ?? []) {
    if (Number.isInteger(offset) && offset >= plan.confirmed.endByte && offset <= appendedEnd) candidates.add(offset);
  }
  candidates.add(appendedEnd);

  const cut = Number.isFinite(maxTokens) && Number.isFinite(reserve)
    ? cutForBudget({
        full: combined,
        vocab: newEdition.vocab,
        maxTokens,
        reserve,
        confirmedEnd: plan.confirmed.endByte,
        allowedCuts: [...candidates],
        literalOccurrences,
        hardWords,
        protectedWords,
        guardTail: streaming,
      })
    : null;

  const decision = cut ?? {
    ok: true,
    cut: appendedEnd,
    tokens: tokenize(combined, newEdition.vocab, {
      literalOccurrences,
      holdTail: streaming,
      hardWords,
    }).count,
    available: null,
    considered: [],
  };

  const finalCut = decision.ok ? decision.cut : appendedEnd;
  const acceptedBytes = combined.subarray(0, finalCut);
  const appendedAcceptedBytes = finalCut > appendedStart ? finalCut - appendedStart : 0;
  const droppedBytes = appendedEnd - finalCut;
  const tailMarker = streaming && endsWithControlPrefix(acceptedBytes.toString('utf8'), newEdition.vocab);
  const holdsControlPrefix = Boolean(tailMarker);

  const regionTokens = tokenize(acceptedBytes.subarray(regionStart), newEdition.vocab, {
    literalOccurrences: [...literalOccurrences]
      .filter(offset => offset >= regionStart && offset < finalCut)
      .map(offset => offset - regionStart),
    holdTail: streaming,
    hardWords,
  });

  // 追加后整份草稿在新版下的分词，用来统计应计 token 与跨边界合并。
  const acceptedContext = tokenize(acceptedBytes, newEdition.vocab, {
    literalOccurrences: [...literalOccurrences].filter(offset => offset < finalCut),
    holdTail: streaming,
    hardWords,
  });

  // 真正新增、需要结算的 token：与追加字节相交，且起点在旧确认末尾之后。
  // 落在旧确认末尾之前的 token（alphabeta 这种跨边界合并）替换掉的是已付费的
  // 旧 token，不重复计费也不退款；落在旧确认之后但早于追加段的已有字节属于
  // 草稿里尚未结算的旧内容，也不在这里重复计。
  const appendedTokensAccepted = acceptedContext.ok
    ? acceptedContext.tokens.filter(
        token => token.endByte > appendedStart && token.startByte >= plan.confirmed.endByte,
      ).length
    : null;
  const mergeCrossesSettled = acceptedContext.ok
    ? acceptedContext.tokens.some(token => token.startByte < plan.confirmed.endByte && token.endByte > plan.confirmed.endByte)
    : false;

  const newDraftTokens = acceptedContext.ok ? acceptedContext.count : null;
  const regionTokenCount = regionTokens.ok ? regionTokens.count : null;
  // 结转 token 只数一致边界之前的最终 token，不含刚追加的字节。
  const carriedTokens = acceptedContext.ok
    ? acceptedContext.tokens.filter(token => token.endByte <= regionStart).length
    : 0;

  return {
    draftId: plan.draftId,
    from: plan.from,
    to: plan.to,
    appended: {
      requestedText: appended,
      acceptedText: appendedAcceptedBytes > 0
        ? appendBytes.subarray(0, appendedAcceptedBytes).toString('utf8')
        : '',
      acceptedBytes: appendedAcceptedBytes,
      acceptedTokens: appendedTokensAccepted,
      truncated: finalCut < appendedEnd,
      droppedBytes,
    },
    truncatedExistingDraft: finalCut < appendedStart,
    cut: finalCut,
    exposed: {
      atDraftEnd: finalCut === appendedEnd,
      holdsControlPrefix,
      reasons: decision.considered.filter(item => item.ok === false),
    },
    retokenize: {
      startByte: regionStart,
      endByte: finalCut,
      bytes: Math.max(0, finalCut - regionStart),
      carriedTokens,
      regionTokens: regionTokenCount,
      retiredSettledTokens: plan.retokenize.retiresSettledTokens,
      retiredSettledTexts: plan.retokenize.retiredSettledTexts,
    },
    text: acceptedBytes.toString('utf8'),
    tokens: {
      total: newDraftTokens,
      carried: carriedTokens,
      region: regionTokenCount,
      conservative: streaming,
    },
    billing: {
      settledUsed: plan.billing.settledUsed,
      settledEdition: plan.billing.settledEdition,
      retiredSettledTokens: plan.retokenize.retiresSettledTokens,
      retiredSettledTexts: plan.retokenize.retiredSettledTexts,
      newDraftTokens,
      // 只有完全新增的 token 才计入下一步结算；退役差额不回退。
      appendedSettledTokens: appendedTokensAccepted ?? 0,
      // 追加字节与已结前缀合并成同一 token 时，这个 token 只计一次。
      mergeCrossesSettled,
      nextSettledTokens: plan.billing.settledUsed + (appendedTokensAccepted ?? 0),
      estimatedUsed: newDraftTokens,
      note: 'settled 不变；newDraftTokens 是新版下的重算值，不是已结费用',
    },
    budget: decision,
    plan,
  };
}
