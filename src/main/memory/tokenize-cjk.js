const CJK_RANGES = [
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xf900, 0xfaff],
  [0x3040, 0x30ff],
  [0xac00, 0xd7af],
];

/** @param {string} char @returns {boolean} */
function isCjkChar(char) {
  if (!char) return false;
  const code = char.codePointAt(0);
  if (code == null) return false;
  return CJK_RANGES.some(([start, end]) => code >= start && code <= end);
}

function pushCjkTokens(tokens, run) {
  if (run.length === 1) {
    tokens.push(run);
    return;
  }
  for (let index = 0; index + 1 < run.length; index += 1) tokens.push(run.slice(index, index + 2));
}

/**
 * FTS 索引与控制台查询共用的分词：非 CJK 片段小写后原样保留（交给 unicode61），
 * CJK 片段切成单字（长度 1）或全部 2-gram，token 之间以单空格分隔。
 * @param {string} text @returns {string}
 */
function tokenizeForFts(text) {
  const source = String(text ?? "");
  const tokens = [];
  let latin = "";
  let cjk = "";
  const flushLatin = () => {
    if (!latin) return;
    tokens.push(latin.toLowerCase());
    latin = "";
  };
  const flushCjk = () => {
    if (!cjk) return;
    pushCjkTokens(tokens, cjk);
    cjk = "";
  };
  for (const char of source) {
    if (isCjkChar(char)) {
      flushLatin();
      cjk += char;
    } else {
      flushCjk();
      latin += char;
    }
  }
  flushLatin();
  flushCjk();
  return tokens.join(" ");
}

module.exports = { tokenizeForFts, isCjkChar, CJK_RANGES };
