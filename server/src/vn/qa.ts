/**
 * Deterministic VN localization QA checks: control-tag preservation, placeholder check, length limits,
 * Japanese kana residue detection, and longest-match glossary checks.
 */

import {
  CONTROL_PATTERN,
  DEFAULT_CONTROL_PATTERN,
  RPGMAKER_CONTROL_PATTERN,
  type CharacterRosterEntry,
  type LocalizationProfile,
} from './types.js';
export { CONTROL_PATTERN, DEFAULT_CONTROL_PATTERN, RPGMAKER_CONTROL_PATTERN };

export interface QaFinding {
  rule: string;
  severity: 'error' | 'warning';
  message: string;
}

export interface QaReport {
  blocked: boolean;
  findings: QaFinding[];
  lines(): string[];
  asDict(): {
    ok: boolean;
    findings: QaFinding[];
  };
}

export function isReflowableRpgMakerRowId(
  id: string | null | undefined,
  controlPattern?: string | null
): boolean {
  if (controlPattern !== RPGMAKER_CONTROL_PATTERN) return false;
  const s = String(id ?? '').trim();
  return s.endsWith('.msg') || s.endsWith('.msg401') || s.endsWith('.scroll');
}

function endsWithLiteralNewline(text: string): boolean {
  return text.endsWith('\\n') && !text.endsWith('\\\\n');
}

/**
 * Deterministically restore a missing trailing escaped literal `\n` when `source` ends with one
 * (common VN line/page terminator such as Artemis `{"rt2"}`) and the translator omitted it.
 */
export function normalizeTrailingLiteralNewline(source: string, target: string): string {
  if (!target || !endsWithLiteralNewline(source) || endsWithLiteralNewline(target)) return target;
  return `${target}\\n`;
}

/**
 * General invariant for LLM JSONL translation ingress:
 * LLMs emitting JSON frequently single-escape `\n` instead of double-escaping `\\n`,
 * causing `JSON.parse` to yield raw LF/CRLF characters inside `target`.
 * Normalize raw line breaks deterministically to literal `\n` (stripping stray leading/trailing
 * raw line breaks when `source` does not start/end with literal `\n`), then align any missing
 * trailing literal `\n`.
 */
export function normalizeTargetNewlines(source: string, target: string): string {
  if (!target) return target;
  let next = target;
  if (/[\r\n]/.test(next)) {
    const srcStartsLiteral = source.startsWith('\\n');
    const srcEndsLiteral = endsWithLiteralNewline(source);
    let normalized = next.replace(/\r\n|\r/g, '\n');
    if (!srcStartsLiteral) normalized = normalized.replace(/^\n+/, '');
    if (!srcEndsLiteral) normalized = normalized.replace(/\n+$/, '');
    next = normalized.replace(/\n/g, '\\n');
  }
  return normalizeTrailingLiteralNewline(source, next);
}
const PLACEHOLDER_PATTERN = /⟦(?:CTRL_\d+|\s*_?\d+(?:_\d+)*\s*)⟧/g;
const PLACEHOLDER_TEST_RE = /⟦(?:CTRL_\d+|\s*_?\d+(?:_\d+)*\s*)⟧/;
const KANA_PATTERN = /[\u3041-\u3096\u309D-\u309F\u30A1-\u30FA\u30FD-\u30FF\uFF66-\uFF9F]/;
const PURE_FONT_TAG_RE = /^<(?:face|faceruby|f\d+)[^>]*>[^<>]*<\/(?:face|faceruby|f\d+)>$/i;
const RUBY_OPEN_TAG_RE = /^\[ruby(?:\s+[^\]]*)?\]$/i;
const RUBY_CLOSE_TAG_RE = /^\[\/ruby\]$/i;
const TXRUBY_OPEN_TAG_RE = /^\[txruby\s+[^\]]+\]$/i;
const TXRUBY_CLOSE_TAG_RE = /^\[\/?txruby\]$/i;

type RubyTagFamily = 'ruby' | 'txruby';

function classifyRubyTag(tok: string): { family: RubyTagFamily; kind: 'open' | 'close' } | null {
  if (RUBY_OPEN_TAG_RE.test(tok)) return { family: 'ruby', kind: 'open' };
  if (RUBY_CLOSE_TAG_RE.test(tok)) return { family: 'ruby', kind: 'close' };
  if (TXRUBY_OPEN_TAG_RE.test(tok)) return { family: 'txruby', kind: 'open' };
  if (TXRUBY_CLOSE_TAG_RE.test(tok)) return { family: 'txruby', kind: 'close' };
  return null;
}

function isRubyTag(tok: string): boolean {
  return classifyRubyTag(tok) !== null;
}

function hasBalancedRubyTags(tokens: readonly string[]): boolean {
  const stack: RubyTagFamily[] = [];
  for (const tok of tokens) {
    const info = classifyRubyTag(tok);
    if (!info) continue;
    if (info.kind === 'open') {
      stack.push(info.family);
    } else if (stack.pop() !== info.family) {
      return false;
    }
  }
  return stack.length === 0;
}

function rubyFamiliesSubset(targetTokens: readonly string[], sourceTokens: readonly string[]): boolean {
  const srcFamilies = new Set<RubyTagFamily>();
  for (const tok of sourceTokens) {
    const info = classifyRubyTag(tok);
    if (info) srcFamilies.add(info.family);
  }
  for (const tok of targetTokens) {
    const info = classifyRubyTag(tok);
    if (info && !srcFamilies.has(info.family)) return false;
  }
  return true;
}

export function buildControlPattern(customPattern?: string | null): RegExp {
  const custom = typeof customPattern === 'string' ? customPattern.trim() : '';
  if (custom) {
    try {
      const probe = new RegExp(custom);
      if (!probe.test('')) {
        // When an engine explicitly defines its control_pattern, honor it as authoritative
        // (alongside universal escaped literal `\n`) instead of forcing KAG bracket rules onto it.
        return new RegExp(`(?:${custom})|(?:\\\\n)`, 'g');
      }
    } catch {
      // Ignore invalid custom control pattern and fall back to default
    }
  }
  return new RegExp(DEFAULT_CONTROL_PATTERN.source, 'g');
}

function unmatchedBracketSignature(text: string): string {
  let depth = 0;
  const unmatched: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '[') {
      if (depth > 0) unmatched.push('[');
      depth += 1;
    } else if (ch === ']') {
      if (depth === 0) {
        unmatched.push(']');
      } else {
        depth -= 1;
      }
    } else if (ch === '\n') {
      while (depth > 0) {
        unmatched.push('[');
        depth -= 1;
      }
    }
  }
  while (depth > 0) {
    unmatched.push('[');
    depth -= 1;
  }
  return unmatched.join('');
}

export function extractControls(text: string, customPattern?: string | null): string[] {
  return text.match(buildControlPattern(customPattern)) ?? [];
}

export function stripControls(text: string, customPattern?: string | null): string {
  return text.replace(buildControlPattern(customPattern), '').replace(PLACEHOLDER_PATTERN, '');
}

/**
 * Longest-match non-overlapping glossary scan on control-stripped plain text.
 * `sortedTerms` must be sorted in descending length order.
 */
export function matchGlossaryTermsInPlainText(plain: string, sortedTerms: readonly string[]): string[] {
  if (!plain || !sortedTerms.length) return [];
  const occupied = new Uint8Array(plain.length);
  const matched: string[] = [];
  for (const srcTerm of sortedTerms) {
    let searchFrom = 0;
    let hit = false;
    while (searchFrom < plain.length) {
      const pos = plain.indexOf(srcTerm, searchFrom);
      if (pos < 0) break;
      let overlap = false;
      for (let i = pos; i < pos + srcTerm.length; i++) {
        if (occupied[i]) {
          overlap = true;
          break;
        }
      }
      if (!overlap) {
        for (let i = pos; i < pos + srcTerm.length; i++) occupied[i] = 1;
        hit = true;
      }
      searchFrom = pos + srcTerm.length;
    }
    if (hit) matched.push(srcTerm);
  }
  return matched;
}

export function qaReport(
  source: string,
  target: string,
  profile: LocalizationProfile,
  glossary: Record<string, string>,
  options?: { controlPattern?: string | null; allowLineReflow?: boolean }
): QaReport {
  const findings: QaFinding[] = [];
  const add = (rule: string, severity: 'error' | 'warning', message: string) => {
    findings.push({ rule, severity, message });
  };
  const customPattern = options?.controlPattern;

  if (!target.trim()) {
    add('target.empty', 'error', '译文不能为空。');
  }

  if (!PLACEHOLDER_TEST_RE.test(source) && PLACEHOLDER_TEST_RE.test(target)) {
    add('placeholder.unrestored', 'error', '译文保留了未还原的控制符占位符 ⟦…⟧。');
  }

  const srcUnmatched = unmatchedBracketSignature(source);
  const tgtUnmatched = unmatchedBracketSignature(target);
  if (tgtUnmatched && tgtUnmatched !== srcUnmatched) {
    add('control.unclosed', 'error', '译文存在未闭合方括号控制符。');
  }

  const rawSrcControls = extractControls(source, customPattern);
  const rawTgtControls = extractControls(target, customPattern);
  const srcControls = options?.allowLineReflow
    ? rawSrcControls.filter((tok) => tok !== '\\n')
    : rawSrcControls;
  const tgtControls = options?.allowLineReflow
    ? rawTgtControls.filter((tok) => tok !== '\\n')
    : rawTgtControls;
  if (
    srcControls.length !== tgtControls.length ||
    srcControls.some((tok, idx) => tgtControls[idx] !== tok)
  ) {
    const srcNonNl = rawSrcControls.filter((tok) => tok !== '\\n');
    const tgtNonNl = rawTgtControls.filter((tok) => tok !== '\\n');
    const nonNlIdentical =
      srcNonNl.length === tgtNonNl.length && srcNonNl.every((tok, idx) => tgtNonNl[idx] === tok);
    const trailingNlPreserved =
      Boolean(options?.allowLineReflow) ||
      endsWithLiteralNewline(source) === endsWithLiteralNewline(target);
    const tgtHasAtLeastOneNl = rawTgtControls.some((tok) => tok === '\\n');
    const nlReflowSafe =
      Boolean(options?.allowLineReflow) ||
      (trailingNlPreserved && (tgtHasAtLeastOneNl || !endsWithLiteralNewline(source)));

    const isZhTarget = profile.targetLang.toLowerCase().startsWith('zh');
    const srcWithoutRuby = srcNonNl.filter((tok) => !isRubyTag(tok));
    const tgtWithoutRuby = tgtNonNl.filter((tok) => !isRubyTag(tok));
    const nonRubyIdentical =
      srcWithoutRuby.length === tgtWithoutRuby.length &&
      srcWithoutRuby.every((tok, idx) => tgtWithoutRuby[idx] === tok);
    const rubySafelyOmitted =
      isZhTarget &&
      srcNonNl.some(isRubyTag) &&
      nonRubyIdentical &&
      hasBalancedRubyTags(tgtNonNl) &&
      rubyFamiliesSubset(tgtNonNl, srcNonNl) &&
      tgtNonNl.filter(isRubyTag).length <= srcNonNl.filter(isRubyTag).length;

    if (nonNlIdentical && nlReflowSafe) {
      add(
        'control.newline_reflow',
        'warning',
        `句中换行重排（非阻塞）：原文 [${srcControls.join(' ')}]，译文 [${tgtControls.join(' ')}]。`
      );
    } else if (rubySafelyOmitted && nlReflowSafe) {
      add(
        'control.ruby_omitted',
        'warning',
        `中文译文省略了成对日文注音标签（非阻塞）：原文 [${srcControls.join(' ')}]，译文 [${tgtControls.join(' ')}]。`
      );
    } else {
      add(
        'control.mismatch',
        'error',
        `控制符不一致：原文 [${srcControls.join(' ')}]，译文 [${tgtControls.join(' ')}]。`
      );
    }
  }

  const srcPlain = stripControls(source, customPattern);
  const tgtPlain = stripControls(target, customPattern);

  if (profile.maxLenAbs > 0 && tgtPlain.length > profile.maxLenAbs) {
    add(
      'length.absolute',
      'error',
      `译文长度 ${tgtPlain.length} 超过绝对上限 ${profile.maxLenAbs}。`
    );
  }

  if (
    profile.maxLenRatio > 0 &&
    srcPlain.length > 0 &&
    tgtPlain.length > Math.ceil(srcPlain.length * profile.maxLenRatio)
  ) {
    add(
      'length.ratio',
      'error',
      `译文长度 ${tgtPlain.length} 超过原文长度 ${srcPlain.length} 的 ${profile.maxLenRatio} 倍。`
    );
  }

  const preservedFontDecl =
    source.trim() === target.trim() && PURE_FONT_TAG_RE.test(source.trim());

  if (
    !preservedFontDecl &&
    profile.residueCheck &&
    profile.targetLang.toLowerCase().startsWith('zh') &&
    target.trim() &&
    KANA_PATTERN.test(tgtPlain)
  ) {
    add('source.residue', 'error', '译文残留日文假名字符。');
  }

  // Longest-match glossary verification (non-overlapping on source text without controls)
  const terms = Object.keys(glossary)
    .filter((k) => k.trim().length > 0 && glossary[k]?.trim().length > 0)
    .sort((a, b) => b.length - a.length);
  if (terms.length > 0 && target.trim()) {
    for (const srcTerm of matchGlossaryTermsInPlainText(srcPlain, terms)) {
      const expectedTgt = glossary[srcTerm];
      // General invariant: never create an impossible deadlock between `glossary.missing` and `source.residue`
      // when a glossary entry's target itself contains Japanese kana under zh* + residueCheck=true.
      const contradictsResidue =
        profile.residueCheck &&
        profile.targetLang.toLowerCase().startsWith('zh') &&
        KANA_PATTERN.test(expectedTgt);
      if (!contradictsResidue && !target.includes(expectedTgt) && !tgtPlain.includes(expectedTgt)) {
        add('glossary.missing', 'error', `术语「${srcTerm}」未按术语表译为「${expectedTgt}」。`);
      }
    }
  }

  const blocked = findings.some((f) => f.severity === 'error');
  return {
    blocked,
    findings,
    lines() {
      return findings.map((f) => `[${f.severity}] ${f.message ? `${f.rule}: ${f.message}` : f.rule}`);
    },
    asDict() {
      return {
        ok: !blocked,
        findings: findings.map((f) => ({ ...f })),
      };
    },
  };
}

export interface CrossRowNameRecord {
  id?: unknown;
  kind?: unknown;
  source?: unknown;
  target?: unknown;
}

/**
 * Deterministic cross-row character name consistency verification:
 * 1. `character.name_mismatch`: `kind === 'name'` rows matching a locked character (or alias)
 *    must translate cleanly to the locked target name.
 * 2. `character.name_inconsistent`: multiple `kind === 'name'` rows with the same source text
 *    must not produce conflicting translations across batches.
 */
export function checkCrossRowNameConsistency(
  rows: readonly CrossRowNameRecord[],
  options?: {
    characters?: readonly CharacterRosterEntry[];
    controlPattern?: string | null;
  }
): Map<string, QaFinding[]> {
  const findingsById = new Map<string, QaFinding[]>();
  const addFinding = (id: string, finding: QaFinding) => {
    const arr = findingsById.get(id) ?? [];
    arr.push(finding);
    findingsById.set(id, arr);
  };

  const controlPattern = options?.controlPattern;
  const lockedNameMap = new Map<string, string>();
  for (const ch of options?.characters ?? []) {
    const src = ch.sourceName.trim();
    const tgt = ch.targetName.trim();
    if (src && tgt) lockedNameMap.set(src, tgt);
    for (const alias of ch.aliases || []) {
      const aSrc = alias.source.trim();
      const aTgt = alias.target.trim();
      if (aSrc && aTgt && !lockedNameMap.has(aSrc)) {
        lockedNameMap.set(aSrc, aTgt);
      }
    }
  }

  const seenNameTargets = new Map<string, Array<{ id: string; target: string }>>();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (String(row.kind ?? '').trim().toLowerCase() !== 'name') continue;
    const id = String(row.id ?? `row#${i}`);
    const srcPlain = stripControls(String(row.source ?? ''), controlPattern).trim();
    const tgtPlain = stripControls(String(row.target ?? ''), controlPattern).trim();
    if (!srcPlain || !tgtPlain) continue;

    const expected = lockedNameMap.get(srcPlain);
    if (expected && tgtPlain !== expected) {
      addFinding(id, {
        rule: 'character.name_mismatch',
        severity: 'error',
        message: `角色名「${srcPlain}」译为「${tgtPlain}」，与已锁定译名「${expected}」不一致。`,
      });
    }

    const bucket = seenNameTargets.get(srcPlain) ?? [];
    bucket.push({ id, target: tgtPlain });
    seenNameTargets.set(srcPlain, bucket);
  }

  for (const [srcPlain, entries] of seenNameTargets.entries()) {
    const distinctTargets = Array.from(new Set(entries.map((e) => e.target)));
    if (distinctTargets.length > 1) {
      const variants = distinctTargets.slice(0, 4).join(' / ');
      for (const entry of entries) {
        addFinding(entry.id, {
          rule: 'character.name_inconsistent',
          severity: 'error',
          message: `同一角色名「${srcPlain}」跨行出现多种译法（${variants}），请统一译名。`,
        });
      }
    }
  }

  return findingsById;
}
