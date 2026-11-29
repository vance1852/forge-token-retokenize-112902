// 面向调用方的高层入口：读资料、编译词表、还原草稿、给出换表计划、办理继续生成。
//
// 也提供命令行：
//   node draft.mjs                        # 默认 fixtures
//   node draft.mjs <folder>               # 另一份同格式资料
//   node draft.mjs <folder> --json        # 机器可读全量计划
//   node draft.mjs <folder> --from v1 --to v2 --draft D1
//   node draft.mjs <folder> --cut 13      # 只核对某个暴露位置的预算结果
//   node draft.mjs <folder> --append 'beta'          # 办理一次流式继续生成
//   node draft.mjs <folder> --append '<END>' --literal  # 追加字面标记

import { readInput } from './input.mjs';
import { compileVocabularies } from './lib/vocab.mjs';
import { buildDrafts } from './lib/draft.mjs';
import { planSwitch } from './lib/plan.mjs';
import { continueDraft } from './lib/continue.mjs';
import { tokenize } from './lib/tokenizer.mjs';
import { cutForBudget, findConsistentBoundary } from './lib/boundary.mjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export {
  compileVocabularies,
  buildDrafts,
  planSwitch,
  continueDraft,
  tokenize,
  cutForBudget,
  findConsistentBoundary,
};

export async function loadWorkspace(folder = 'fixtures') {
  const { source, records } = await readInput(folder);
  const compiled = compileVocabularies(records, source);
  const { drafts, issues } = buildDrafts(records, compiled);
  return { source, records, compiled, drafts, issues };
}

export function planFor(workspace, { draftId, from, to } = {}) {
  return planSwitch({ records: workspace.records, compiled: workspace.compiled, drafts: workspace.drafts, draftId, from, to });
}

export function summarize(plan) {
  return {
    draft: plan.draftId,
    from: plan.from,
    to: plan.to,
    confirmedEnd: plan.confirmed.endByte,
    consistentBoundary: plan.consistent.offset,
    carriedTokens: plan.consistent.carriedTokens,
    retokenizeBytes: plan.retokenize.bytes,
    retokenizeNeeded: plan.retokenize.needed,
    appendAt: plan.continuation.appendAt,
    legalStartsAt: plan.continuation.legalStartsAt,
    settledUsed: plan.billing.settledUsed,
    estimatedUsed: plan.billing.estimatedUsed,
    budgetCut: plan.budget?.cut ?? null,
    budgetTokens: plan.budget?.tokens ?? null,
    problems: plan.problems.length,
    warnings: plan.warnings.map(warning => warning.code),
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const flags = new Map();
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    if (arg === '--json' || arg === '--literal' || arg === '--final') {
      flags.set(arg, true);
      continue;
    }
    const inline = arg.indexOf('=');
    if (inline !== -1) {
      flags.set(arg.slice(0, inline), arg.slice(inline + 1));
    } else {
      flags.set(arg, args[i + 1]);
      i += 1;
    }
  }
  const workspace = await loadWorkspace(positional[0] ?? 'fixtures');
  const plan = planFor(workspace, { draftId: flags.get('--draft'), from: flags.get('--from'), to: flags.get('--to') });
  const asJson = flags.get('--json') === true;

  const cutFlag = flags.get('--cut');
  const appendFlag = flags.get('--append');
  if (appendFlag != null) {
    const result = continueDraft({
      records: workspace.records,
      compiled: workspace.compiled,
      drafts: workspace.drafts,
      draftId: flags.get('--draft'),
      from: flags.get('--from'),
      to: flags.get('--to'),
      appended: appendFlag,
      appendedIsLiteral: flags.get('--literal') === true,
      streaming: flags.get('--final') !== true,
    });
    const out = asJson ? { result } : {
      summary: summarize(plan),
      continuation: {
        text: result.text,
        acceptedText: result.appended.acceptedText,
        truncated: result.appended.truncated,
        droppedBytes: result.appended.droppedBytes,
        retokenizeStart: result.retokenize.startByte,
        tokens: result.tokens,
        billing: result.billing,
        exposedAtDraftEnd: result.exposed.atDraftEnd,
      },
    };
    console.log(JSON.stringify(out, null, 2));
  } else if (cutFlag != null) {
    const draft = workspace.drafts.get(plan.draftId);
    const newEdition = workspace.compiled.byId.get(plan.to);
    const candidate = Number(cutFlag);
    const probe = cutForBudget({
      full: draft.buffer,
      vocab: newEdition.vocab,
      maxTokens: workspace.records.boundary?.maxTokens ?? Infinity,
      reserve: workspace.records.boundary?.reserve ?? 0,
      confirmedEnd: plan.confirmed.endByte,
      allowedCuts: [candidate],
      literalOccurrences: draft.literalOccurrences,
    });
    const verdict = probe.considered.find(item => item.cut === candidate) ?? null;
    if (asJson) console.log(JSON.stringify({ plan, cut: { candidate, verdict } }, null, 2));
    else console.log(JSON.stringify({ summary: summarize(plan), cut: { candidate, verdict } }, null, 2));
  } else if (asJson) {
    console.log(JSON.stringify({ plan, issues: workspace.issues }, null, 2));
  } else {
    console.log(JSON.stringify({ summary: summarize(plan), issues: workspace.issues }, null, 2));
  }
}
