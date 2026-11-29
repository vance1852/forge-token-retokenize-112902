// 解析 fixtures/program.txt 中的分词约定声明。
//
// 支持的声明：
//   edition 1 merges "al"+"pha"; block token "<END>"
//   edition 2 merges "alpha"+"beta" before "al"+"pha"; block token "<END>"
//   boundary none inside "alphabeta"
//   literal "<END>" requires escape
//
// `before` 声明合并优先级：越靠前的规则越先尝试。

const PAIR = /"([^"]*)"\s*\+\s*"([^"]*)"/g;

export function parseProgram(source) {
  const text = typeof source === 'string' ? source : Buffer.from(source).toString('utf8');
  const editions = [];
  const boundaries = [];
  const literals = [];
  const problems = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const edition = /^edition\s+(\d+)\s+merges\s+(.*)$/.exec(line);
    if (edition) {
      const number = Number(edition[1]);
      const rest = edition[2];
      // 以分号切出 `block token` 等附加声明。
      const [mergePart, ...tailParts] = splitTopLevel(rest, ';');
      const mergeChunks = mergePart.split(/\s+before\s+/);
      const merges = [];
      for (const chunk of mergeChunks) {
        for (const match of chunk.matchAll(PAIR)) {
          merges.push({ left: match[1], right: match[2], result: match[1] + match[2] });
        }
      }
      if (merges.length === 0) {
        problems.push({ code: 'edition-without-merges', line, message: '版本没有可解析的合并规则' });
      }
      const controls = [];
      for (const part of tailParts) {
        for (const match of part.matchAll(/block\s+tokens?\s+"([^"]*)"/g)) {
          controls.push(match[1]);
        }
      }
      editions.push({
        id: 'v' + number,
        number,
        merges: merges.map((rule, rank) => ({ ...rule, rank })),
        controls,
        line,
      });
      continue;
    }

    const boundary = /^boundary\s+(\w+)\s+inside\s+"([^"]*)"$/.exec(line);
    if (boundary) {
      boundaries.push({ mode: boundary[1], inside: boundary[2], line });
      continue;
    }

    const literal = /^literal\s+"([^"]*)"\s+requires\s+escape$/.exec(line);
    if (literal) {
      literals.push({ text: literal[1], requiresEscape: true, line });
      continue;
    }

    problems.push({ code: 'unknown-declaration', line, message: '无法识别的约定声明' });
  }

  if (editions.length === 0) {
    problems.push({ code: 'no-editions', line: null, message: '声明中没有版本' });
  }

  return { editions, boundaries, literals, problems };
}

// 只按不在引号内的分隔符切分。
export function splitTopLevel(text, separator) {
  const parts = [];
  let quoted = false;
  let current = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    if (ch === separator && !quoted) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

// 把声明里的未排序合并规则转成带 rank 的词表。
export function mergesWithRank(pairs) {
  return pairs.map(([left, right], rank) => ({ left, right, result: left + right, rank }));
}
