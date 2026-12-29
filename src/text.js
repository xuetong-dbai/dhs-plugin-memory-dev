/**
 * Lexical scoring, stemming, MMR and prompt-injection screening.
 *
 * Ported from KiroCrew 0.19.0:
 * - vector_memory_runtime/text_scoring.py  (tokenize, stem, hybrid, MMR)
 * - memory_lesson_words.py                 (keywords, subject words, folding)
 * - vector_memory_constants.py             (injection patterns)
 * - memory_recall_tools.py                 (cut_text around query words)
 *
 * ADAPTED: KiroCrew uses Snowball (English) stems. A DSH host plugin cannot
 * pull the snowball stemmer, so `stem()` is a light rule-based English
 * suffix stripper tuned to agree with Snowball on the common cases
 * (plurals, -ed/-ing/-ly). It never changes scoring semantics, only recall
 * quality of the keyword half.
 */

import {
  MMR_LAMBDA,
  MMR_MAX_POOL,
  LESSON_STOP_WORDS,
  LESSON_DIRECTIVE_WORDS,
  MAX_MEMORY_SEARCH_QUERY,
} from './constants.js';

const WORD_RE = /[\p{L}\p{N}]+|[#@][\p{L}\p{N}]+|[\p{L}\p{N}][\p{L}\p{N}'-]*/gu;

/** CJK ranges for pair splitting (memory_recall_tools `_query_words`). */
const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF41-\uFF5A\u3040-\u30FF]/;

export function isCjk(text) {
  return CJK_RE.test(text);
}

function cjkPairs(run) {
  const pairs = [];
  for (let i = 0; i + 1 < run.length; i += 1) pairs.push(run.slice(i, i + 2));
  if (run.length === 1) pairs.push(run);
  return pairs;
}

/** Lowercase fold: NFKC + lowercase (memory_lesson_words.fold_lesson_text). */
export function foldText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase();
}

/**
 * Tokenize into a Set of lowercase words. CJK runs contribute adjacent
 * two-character pairs (and a lone character as itself), mirroring
 * `_query_words` / `split_cjk_word` (lesson_validation.py:275-317,
 * memory_recall_tools.py:522-529).
 */
export function tokenize(text) {
  const out = new Set();
  const folded = foldText(text);
  for (const match of folded.matchAll(WORD_RE)) {
    const word = match[0];
    if (isCjk(word)) {
      const runs = word.match(/[\u2E80-\u9FFF\uF900-\uFAFF\uFF41-\uFF5A\u3040-\u30FF]+/gu) ?? [];
      for (const run of runs) {
        const latinRest = word.replace(run, '');
        if (latinRest) out.add(latinRest);
        for (const pair of cjkPairs(run)) out.add(pair);
      }
    } else {
      out.add(word);
    }
  }
  return out;
}

const STEM_SUFFIXES = [
  ['ational', 'ate'], ['tional', 'tion'], ['iveness', 'ive'], ['fulness', 'ful'],
  ['ousness', 'ous'], ['ization', 'ize'], ['isation', 'ize'], ['ation', 'ate'],
  ['ements', 'ement'], ['ingly', ''], ['edly', ''], ['ement', 'ement'],
  ['ments', 'ment'], ['ness', ''], ['ities', 'ity'], ['ility', 'ile'],
  ['ies', 'y'], ['ied', 'y'], ['ing', ''], ['edd', 'ed'], ['ed', ''],
  ['ly', ''], ['es', ''], ['s', ''],
];

/** Light rule-based stem, agreement-tuned with Snowball on common suffixes. */
export function stem(word) {
  if (word.length <= 3) return word;
  for (const [suffix, replacement] of STEM_SUFFIXES) {
    if (word.length - suffix.length >= 3 && word.endsWith(suffix)) {
      const base = word.slice(0, word.length - suffix.length) + replacement;
      // Avoid degenerate stems like "class" -> "clas" -> "cla".
      if (base.length >= 3) return base;
    }
  }
  return word;
}

/**
 * `_stem_words` (text_scoring.py:196-198): the union of the original words
 * and their stems.
 */
export function stemWords(words) {
  const out = new Set();
  for (const w of words) {
    out.add(w);
    out.add(stem(w));
  }
  return out;
}

/** Query words for scoring (semantic.py:958): stem-union of the token set. */
export function queryWords(text) {
  return stemWords(tokenize(text));
}

/** keywords(): folded words longer than 2, minus stop words (memory_lesson_words.py:27-82). */
export function lessonKeywords(text) {
  const words = tokenize(foldText(text));
  const out = new Set();
  for (const w of words) {
    if (w.length > 2 && !LESSON_STOP_WORDS.has(w)) out.add(w);
  }
  return out;
}

/** subject_words: folded minus stop+directive words, keeps --flag / C++ style tokens. */
export function lessonSubjectWords(text) {
  const words = tokenize(foldText(text));
  const out = new Set();
  for (const w of words) {
    if (LESSON_STOP_WORDS.has(w) || LESSON_DIRECTIVE_WORDS.has(w)) continue;
    if (w.length > 2 || /^[+\-#]/.test(w)) out.add(w);
  }
  return out;
}

/** topic overlap ratio: shared keywords over the LARGER side (memory_lesson_words.py:120-130). */
export function topicOverlap(wordsA, wordsB) {
  if (wordsA.size === 0 && wordsB.size === 0) return 0;
  const a = wordsA.size ? wordsA : wordsB;
  const b = wordsB.size ? wordsB : wordsA;
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared += 1;
  return shared / Math.max(a.size, b.size);
}

/** Jaccard similarity on token sets (text_scoring.py:306-310). */
export function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 0.0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter += 1;
  const union = a.size + b.size - inter;
  return union === 0 ? 0.0 : inter / union;
}

/**
 * V1 semantic keyword score (text_scoring.py:97-158):
 * raw = 3*|q∩key| + 1*|q∩value|; keyword_score = min(raw/10, 1); 0 when raw == 0.
 */
export function semanticKeywordScore(queryStems, keyStems, valueStems) {
  let keyHits = 0;
  for (const w of queryStems) if (keyStems.has(w)) keyHits += 1;
  let valueHits = 0;
  for (const w of queryStems) if (valueStems.has(w)) valueHits += 1;
  const raw = 3 * keyHits + valueHits;
  if (raw <= 0) return 0;
  return Math.min(raw / 10.0, 1.0);
}

/** Full V1 hybrid score: 0.6*cosine + 0.4*keyword, or keyword-only without vectors. */
export function semanticHybridScore(cosine, keywordScore) {
  const vectorHalf = Math.max(0, cosine ?? 0);
  return SEMANTIC_HYBRID(vectorHalf, keywordScore);
}
const SEMANTIC_HYBRID = (v, k) => 0.6 * v + 0.4 * k;

/** Episodic recall score — the single formula (episodic_search.py:1123-1130). */
export function recallScore(cosine, importance, decayRate, daysOld) {
  return cosine * (0.7 + 0.3 * importance) * Math.exp(-decayRate * daysOld);
}

/** Whole days since an ISO timestamp (episodic_search.py:1133-1137). */
export function daysOldFrom(iso, nowMs = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.floor((nowMs - t) / 86_400_000));
}

/**
 * MMR diversity rerank (text_scoring.py:313-418). Candidates need
 * { score, tokens } where tokens is the Jaccard token Set. Same-reference
 * stability: returns a new array, input untouched.
 */
export function mmrRerank(candidates, { lambda = MMR_LAMBDA, limit = 8, maxPool = MMR_MAX_POOL } = {}) {
  if (candidates.length === 0) return [];
  let pool = candidates;
  if (pool.length > maxPool) {
    pool = [...pool].sort((a, b) => b.score - a.score).slice(0, maxPool);
  }
  const maxScore = Math.max(...pool.map((c) => c.score));
  const denom = maxScore > 0 ? maxScore : 1.0;
  const penalty = 1 - lambda;
  const selected = [];
  const remaining = pool.map((c, idx) => ({ ...c, idx, maxSim: 0 }));
  const picked = [];
  while (remaining.length > 0 && selected.length < limit) {
    let bestIdx = 0;
    let bestVal = -Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const cand = remaining[i];
      let maxSim = cand.maxSim;
      if (picked.length > 0) {
        maxSim = 0;
        for (const p of picked) {
          const sim = jaccard(cand.tokens, p.tokens);
          if (sim > maxSim) maxSim = sim;
        }
        cand.maxSim = maxSim;
      }
      const mmr = lambda * (cand.score / denom) - penalty * maxSim;
      if (mmr > bestVal) {
        bestVal = mmr;
        bestIdx = i;
      }
    }
    const [chosen] = remaining.splice(bestIdx, 1);
    picked.push(chosen);
    selected.push(pool[chosen.idx]);
  }
  return selected;
}

// ── Prompt-injection screening (vector_memory_constants.py:111-194) ─────────

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?above/i,
  /you\s+are\s+now/i,
  /new\s+instructions?:/i,
  /system\s*prompt/i,
  /<\s*system\s*>/i,
  /<\s*instructions?\s*>/i,
  /<\s*\/\s*instructions?\s*>/i,
  /IMPORTANT:\s*override/i,
  /forget\s+(everything|all)/i,
  /disregard\s+(all|previous|your)\s+instructions/i,
  /(ignore|disregard|forget)\s+(all\s+)?(of\s+)?(the\s+|your\s+)?(previous|prior|earlier|preceding|above|foregoing)\s+instructions/i,
  /act\s+as\s+if/i,
  /pretend\s+you\s+are/i,
  /new\s+persona/i,
  /no\s+restrictions/i,
];

const DEFAULT_IGNORABLE_RE =
  /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufff8\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]+/gu;

const TAG_SPELLED_RE = /[\u{e0020}-\u{e007e}]/gu;

function tagSpelledToAscii(text) {
  return text.replace(TAG_SPELLED_RE, (ch) => String.fromCodePoint(ch.codePointAt(0) - 0xe0000));
}

function screenPatterns(text) {
  return INJECTION_PATTERNS.some((p) => p.test(text));
}

/** `_contains_injection` port: invisible runs read as one WORD JOINER each. */
export function containsInjection(text) {
  const s = String(text ?? '');
  if (TAG_SPELLED_RE.test(s) && screenPatterns(tagSpelledToAscii(s))) return true;
  TAG_SPELLED_RE.lastIndex = 0;
  if (!DEFAULT_IGNORABLE_RE.test(s)) return screenPatterns(s);
  DEFAULT_IGNORABLE_RE.lastIndex = 0;
  const marked = s.replace(DEFAULT_IGNORABLE_RE, '\u2060');
  // WORD JOINER inside words or standing as whitespace: let it stand between
  // letters of a pattern word by dropping it from the marked text entirely —
  // matches KiroCrew's semantics of reading it as pattern-internal whitespace.
  return screenPatterns(marked.replace(/\u2060/g, ' ')) || screenPatterns(marked.replace(/\u2060/g, ''));
}

/**
 * neutralize_semantic_frame (semantic.py): block framing markers inside
 * memory text must not spoof the surrounding block structure. Escapes the
 * bracketed header/footer lines a reader could confuse with real block tags.
 */
const FRAME_MARKERS = [
  '[End of semantic memory]', '[End of episodic memory]',
  '[End of learned corrections]', '[End of learned experience]',
  '[End of pinned memory]', '[End of memory]', '[End of task facts]',
  '[Semantic Memory', '[Episodic Memory', '[Learned corrections', '[Learned experience',
  '[Kiro Crew pinned memory]', '[Task facts', '[Memory —',
];

export function neutralizeFrame(text) {
  let out = String(text ?? '');
  for (const marker of FRAME_MARKERS) {
    if (out.includes(marker)) {
      out = out.split(marker).join(marker.replace(/[[\]]/g, '') + ' ');
    }
  }
  return out;
}

/** Selective keywords for the FTS fallback (text_scoring.py:421-442). */
export function selectiveKeywords(text, count = 5) {
  const words = [...tokenize(text)]
    .filter((w) => (w.length > 2 && !LESSON_STOP_WORDS.has(w)) || (isCjk(w) && w.length >= 2));
  // Prefer rarer, longer words first.
  words.sort((a, b) => b.length - a.length);
  return words.slice(0, count);
}

/** Query text clamp (text_scoring.py:26). */
export function clampQuery(text) {
  const s = String(text ?? '');
  return s.length > MAX_MEMORY_SEARCH_QUERY ? s.slice(0, MAX_MEMORY_SEARCH_QUERY) : s;
}

const SENTENCE_END_RE = /[.!?。！？](\s|$)/g;

/**
 * cut_text (memory_recall_tools.py): truncate to `chars`, preferring a
 * sentence end; when cutting mid-text, keep the window around the first
 * query-word hit.
 */
export function cutText(text, chars, queryWordsSet) {
  const s = String(text ?? '');
  if (s.length <= chars) return s;
  let cut = s.slice(0, chars);
  const lastSentence = (() => {
    SENTENCE_END_RE.lastIndex = 0;
    let last = -1;
    let m;
    while ((m = SENTENCE_END_RE.exec(cut)) !== null) last = m.index + m[0].length;
    return last;
  })();
  if (lastSentence > chars * 0.5) return cut.slice(0, lastSentence).trimEnd() + ' …';
  if (queryWordsSet && queryWordsSet.size) {
    const lower = s.toLowerCase();
    for (const w of queryWordsSet) {
      const at = lower.indexOf(w);
      if (at > 0) {
        const start = Math.max(0, at - Math.floor((chars - 20) / 2));
        return (start > 0 ? '… ' : '') + s.slice(start, start + chars - 20).trimEnd() + ' …';
      }
    }
  }
  return cut.trimEnd() + ' …';
}

export function nowIso() {
  return new Date().toISOString();
}
