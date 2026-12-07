/**
 * Pure Node.js standard-library structured script extractors for unpacked VN outputs:
 * - VNTextPatch JSON / JSONL (`vntextpatch_json/` or `[{ name, message }]` arrays)
 * - FreeMote PsbDecompile JSON (`psb_json/` or `{ scenes: [{ texts, selects }] }`, skipping `*.resx.json`)
 * - Artemis Engine `.ast` Lua AST scripts (`block_XXXXX = { name, text, select }`)
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Classification, TextLine } from './classify.js';
import { decodeBytes, isSymlinkPath, realpathSafe } from './profile.js';
import { parseRvpackerTxtFile } from './rgss.js';
import { resolveWorkspacePaths } from './workspace-paths.js';

export type StructuredSourceKind = 'vntextpatch_json' | 'psb_json' | 'artemis_ast' | 'rvpacker_txt';

const MAX_STRUCTURED_FILES = 4096;
const MAX_STRUCTURED_FILE_BYTES = 64 * 1024 * 1024;
const MAX_STRUCTURED_VISITED_ENTRIES = 200_000;
const KNOWN_STRUCTURED_SUBDIRS = ['vntextpatch_json', 'psb_json', 'rvpacker_txt'] as const;
const STRUCTURED_CANDIDATE_EXTS = new Set(['.json', '.jsonl', '.ast', '.txt']);
const VALID_UI_KINDS = new Set(['choice', 'button', 'menu', 'name', 'system']);
const LANG_TAG_RE = /^[a-z]{2}(?:-[a-z]{2})?$/i;
const CJK_OR_KANA_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;

function basenameNoExt(relPath: string): string {
  const base = path.posix.basename(relPath);
  const ext = path.posix.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

function normalizeSpeaker(rawName: unknown, rawNames?: unknown): string {
  if (typeof rawName === 'string' && rawName.trim()) {
    return rawName.trim();
  }
  if (Array.isArray(rawNames)) {
    const parts = rawNames
      .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
      .map((n) => n.trim());
    if (parts.length > 0) return parts.join('・');
  }
  return '';
}

function normalizeKind(rawKind: unknown): string {
  const s = typeof rawKind === 'string' ? rawKind.trim().toLowerCase() : '';
  return VALID_UI_KINDS.has(s) ? s : 'say';
}

/**
 * Parse VNTextPatch JSON arrays (`[{ name?, names?, message }]`) or JSONL fallback.
 */
export function parseVnTextPatchJson(relPath: string, rawText: string): TextLine[] {
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return [];

  let entries: unknown[] = [];
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    entries = parsed;
  } else {
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        return [];
      }
    }
  }

  const scene = basenameNoExt(relPath);
  const out: TextLine[] = [];
  entries.forEach((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const obj = raw as Record<string, unknown>;
    const rawMsg = obj.message ?? obj.text;
    if (typeof rawMsg !== 'string') return;
    const source = rawMsg.trim();
    if (!source) return;
    const speaker = normalizeSpeaker(obj.name, obj.names);
    const kind = normalizeKind(obj.kind ?? obj.type);
    const lineNum = idx + 1;
    out.push({
      id: `${relPath}#${lineNum}`,
      file: relPath,
      line: lineNum,
      scene,
      speaker,
      kind,
      source,
    });
  });
  return out;
}

function extractPsbNestedText(payload: unknown): string {
  if (typeof payload === 'string') return payload.trim();
  if (!Array.isArray(payload)) return '';
  // Look for nested arrays like [["ja", "台詞"], ...] or flat tuple segments
  const parts: string[] = [];
  for (const item of payload) {
    if (typeof item === 'string') {
      const t = item.trim();
      if (t && !LANG_TAG_RE.test(t)) {
        parts.push(t);
      }
    } else if (Array.isArray(item)) {
      if (
        item.length >= 2 &&
        typeof item[0] === 'string' &&
        LANG_TAG_RE.test(item[0].trim()) &&
        typeof item[1] === 'string'
      ) {
        const t = item[1].trim();
        if (t) parts.push(t);
      } else {
        const nested = extractPsbNestedText(item);
        if (nested) parts.push(nested);
      }
    }
  }
  return parts.join('\n').trim();
}

/**
 * Parse FreeMote PsbDecompile JSON (`{ scenes: [{ name?, texts?: ..., selects?: ... }] }`).
 * Skips `*.resx.json` resource metadata files.
 */
export function parsePsbDecompileJson(relPath: string, rawText: string): TextLine[] {
  if (relPath.toLowerCase().endsWith('.resx.json')) return [];
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmed.startsWith('{')) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const root = parsed as Record<string, unknown>;
  if (!Array.isArray(root.scenes)) return [];

  const fallbackScene = basenameNoExt(relPath);
  const out: TextLine[] = [];
  let lineCounter = 0;

  for (const rawScene of root.scenes) {
    if (!rawScene || typeof rawScene !== 'object' || Array.isArray(rawScene)) continue;
    const sceneObj = rawScene as Record<string, unknown>;
    const sceneName =
      (typeof sceneObj.name === 'string' && sceneObj.name.trim()) ||
      (typeof sceneObj.title === 'string' && sceneObj.title.trim()) ||
      fallbackScene;

    if (Array.isArray(sceneObj.texts)) {
      for (const entry of sceneObj.texts) {
        let speaker = '';
        let source = '';
        if (Array.isArray(entry)) {
          const displaySpeaker = typeof entry[1] === 'string' ? entry[1].trim() : '';
          const baseSpeaker = typeof entry[0] === 'string' ? entry[0].trim() : '';
          speaker = displaySpeaker || baseSpeaker;
          source = extractPsbNestedText(entry[2]);
        } else if (entry && typeof entry === 'object') {
          const obj = entry as Record<string, unknown>;
          speaker =
            normalizeSpeaker(obj.display) || normalizeSpeaker(obj.speaker) || normalizeSpeaker(obj.name);
          source = extractPsbNestedText(obj.text ?? obj.message);
        }
        if (!source) continue;
        lineCounter++;
        out.push({
          id: `${relPath}#${lineCounter}`,
          file: relPath,
          line: lineCounter,
          scene: sceneName,
          speaker,
          kind: 'say',
          source,
        });
      }
    }

    if (Array.isArray(sceneObj.selects)) {
      for (const sel of sceneObj.selects) {
        const source =
          typeof sel === 'string'
            ? sel.trim()
            : sel && typeof sel === 'object'
              ? extractPsbNestedText((sel as Record<string, unknown>).text ?? (sel as Record<string, unknown>).message)
              : '';
        if (!source) continue;
        lineCounter++;
        out.push({
          id: `${relPath}#${lineCounter}`,
          file: relPath,
          line: lineCounter,
          scene: sceneName,
          speaker: '',
          kind: 'choice',
          source,
        });
      }
    }
  }

  return out;
}

/* ========================= Artemis .ast Lua Parser ========================= */

interface LuaToken {
  type: 'ident' | 'string' | 'number' | 'symbol';
  value: string;
  line: number;
}

interface LuaTableEntry {
  key?: string;
  value: LuaValue;
  line: number;
}

interface LuaTable {
  kind: 'table';
  line: number;
  entries: LuaTableEntry[];
}

type LuaValue = string | number | boolean | null | LuaTable;

function decodeLuaShortString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i++;
    if (i >= raw.length) break;
    const esc = raw[i];
    if (esc === 'n') out += '\n';
    else if (esc === 'r') out += '\r';
    else if (esc === 't') out += '\t';
    else if (esc === '\\') out += '\\';
    else if (esc === '"') out += '"';
    else if (esc === "'") out += "'";
    else if (esc >= '0' && esc <= '9') {
      let digits = esc;
      while (digits.length < 3 && i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '9') {
        i++;
        digits += raw[i];
      }
      out += String.fromCharCode(Number(digits) & 0xff);
    } else {
      out += esc;
    }
  }
  return out;
}

function readLuaLongBracket(src: string, start: number): { end: number; text: string; lineDelta: number } | null {
  if (src[start] !== '[') return null;
  let eqCount = 0;
  let j = start + 1;
  while (j < src.length && src[j] === '=') {
    eqCount++;
    j++;
  }
  if (j >= src.length || src[j] !== '[') return null;
  const closeMarker = ']' + '='.repeat(eqCount) + ']';
  let contentStart = j + 1;
  if (src[contentStart] === '\r' && src[contentStart + 1] === '\n') contentStart += 2;
  else if (src[contentStart] === '\n') contentStart += 1;
  const closeIdx = src.indexOf(closeMarker, contentStart);
  if (closeIdx === -1) return null;
  const rawSegment = src.slice(start, closeIdx + closeMarker.length);
  const lineDelta = rawSegment.split('\n').length - 1;
  return {
    end: closeIdx + closeMarker.length,
    text: src.slice(contentStart, closeIdx),
    lineDelta,
  };
}

function tokenizeLua(src: string): LuaToken[] {
  const tokens: LuaToken[] = [];
  let i = 0;
  let line = 1;

  while (i < src.length) {
    const ch = src[i];
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f') {
      i++;
      continue;
    }
    if (ch === '-' && src[i + 1] === '-') {
      if (src[i + 2] === '[') {
        const longComment = readLuaLongBracket(src, i + 2);
        if (longComment) {
          line += longComment.lineDelta;
          i = longComment.end;
          continue;
        }
      }
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '[' && (src[i + 1] === '[' || src[i + 1] === '=')) {
      const longStr = readLuaLongBracket(src, i);
      if (longStr) {
        tokens.push({ type: 'string', value: longStr.text, line });
        line += longStr.lineDelta;
        i = longStr.end;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startLine = line;
      i++;
      let raw = '';
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\n') line++;
        if (src[i] === '\\' && i + 1 < src.length) {
          if (src[i + 1] === '\n') line++;
          raw += src[i] + src[i + 1];
          i += 2;
          continue;
        }
        raw += src[i];
        i++;
      }
      if (i < src.length && src[i] === quote) i++;
      tokens.push({ type: 'string', value: decodeLuaShortString(raw), line: startLine });
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      let j = i + 1;
      while (j < src.length && /[\w]/.test(src[j])) j++;
      tokens.push({ type: 'ident', value: src.slice(i, j), line });
      i = j;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '-' && i + 1 < src.length && /\d/.test(src[i + 1]))) {
      let j = i + 1;
      while (j < src.length && /[0-9a-fA-FxX.]/.test(src[j])) j++;
      tokens.push({ type: 'number', value: src.slice(i, j), line });
      i = j;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === '=' || ch === ',' || ch === ';' || ch === '[' || ch === ']') {
      tokens.push({ type: 'symbol', value: ch, line });
      i++;
      continue;
    }
    i++;
  }

  return tokens;
}

function parseLuaValue(tokens: LuaToken[], pos: { i: number }): LuaValue {
  if (pos.i >= tokens.length) return null;
  const tok = tokens[pos.i];
  if (tok.type === 'string') {
    pos.i++;
    return tok.value;
  }
  if (tok.type === 'number') {
    pos.i++;
    return Number(tok.value);
  }
  if (tok.type === 'ident') {
    pos.i++;
    if (tok.value === 'true') return true;
    if (tok.value === 'false') return false;
    if (tok.value === 'nil') return null;
    return tok.value;
  }
  if (tok.type === 'symbol' && tok.value === '{') {
    return parseLuaTable(tokens, pos);
  }
  pos.i++;
  return null;
}

function parseLuaTable(tokens: LuaToken[], pos: { i: number }): LuaTable {
  const openTok = tokens[pos.i];
  const tableLine = openTok?.line ?? 1;
  pos.i++; // consume '{'
  const entries: LuaTableEntry[] = [];

  while (pos.i < tokens.length) {
    const cur = tokens[pos.i];
    if (cur.type === 'symbol' && cur.value === '}') {
      pos.i++;
      break;
    }
    if (cur.type === 'symbol' && (cur.value === ',' || cur.value === ';')) {
      pos.i++;
      continue;
    }

    const next = tokens[pos.i + 1];
    if (cur.type === 'ident' && next?.type === 'symbol' && next.value === '=') {
      pos.i += 2;
      const value = parseLuaValue(tokens, pos);
      entries.push({ key: cur.value, value, line: cur.line });
      continue;
    }

    if (cur.type === 'symbol' && cur.value === '[') {
      const keyLine = cur.line;
      pos.i++; // consume '['
      const keyVal = parseLuaValue(tokens, pos);
      if (tokens[pos.i]?.type === 'symbol' && tokens[pos.i].value === ']') pos.i++;
      if (tokens[pos.i]?.type === 'symbol' && tokens[pos.i].value === '=') pos.i++;
      const value = parseLuaValue(tokens, pos);
      entries.push({ key: keyVal == null ? undefined : String(keyVal), value, line: keyLine });
      continue;
    }

    const valLine = cur.line;
    const value = parseLuaValue(tokens, pos);
    entries.push({ value, line: valLine });
  }

  return { kind: 'table', line: tableLine, entries };
}

function isLuaTable(v: LuaValue): v is LuaTable {
  return Boolean(v && typeof v === 'object' && v.kind === 'table');
}

function getLuaTableField(table: LuaTable, fieldName: string): LuaTable | null {
  for (const ent of table.entries) {
    if (ent.key === fieldName && isLuaTable(ent.value)) {
      return ent.value;
    }
  }
  return null;
}

function collectArtemisSpeaker(nameTable: LuaTable | null): string {
  if (!nameTable) return '';
  const target = getLuaTableField(nameTable, 'ja') ?? nameTable;
  const candidates: string[] = [];
  for (const ent of target.entries) {
    if (ent.key !== undefined) continue;
    if (typeof ent.value === 'string' && ent.value.trim()) {
      candidates.push(ent.value.trim());
    }
  }
  if (candidates.length === 0) return '';
  const cjk = candidates.find((s) => CJK_OR_KANA_RE.test(s));
  return cjk ?? candidates[candidates.length - 1];
}

const ARTEMIS_TAG_NAME_RE = /^\/?[a-z][a-z0-9_-]*$/;
const ARTEMIS_NEWLINE_TAGS = new Set(['rt2', 'rt', 'br']);

function getArtemisInlineTagName(table: LuaTable): string | null {
  const positional = table.entries.filter((e) => e.key === undefined);
  if (positional.length !== 1 || typeof positional[0].value !== 'string') {
    return null;
  }
  const candidate = positional[0].value.trim();
  if (!candidate) return null;
  const hasKeyedAttrs = table.entries.length > positional.length;
  if (hasKeyedAttrs) {
    return /^\/?[a-z][a-z0-9_-]*$/i.test(candidate) ? candidate.toLowerCase() : null;
  }
  // Bare tag tables without keyed attributes (e.g. {"rt2"}, {"/ruby"}) use lowercase ASCII or leading '/'
  return ARTEMIS_TAG_NAME_RE.test(candidate) ? candidate.toLowerCase() : null;
}

function extractArtemisSegmentText(val: LuaValue): string {
  if (typeof val === 'string') return val;
  if (!isLuaTable(val)) return '';
  const tagName = getArtemisInlineTagName(val);
  if (tagName !== null) {
    return ARTEMIS_NEWLINE_TAGS.has(tagName) ? '\n' : '';
  }
  let buf = '';
  for (const ent of val.entries) {
    if (ent.key !== undefined) continue;
    buf += extractArtemisSegmentText(ent.value);
  }
  return buf;
}

function extractArtemisBlockText(textTable: LuaTable | null): string {
  if (!textTable) return '';
  const target = getLuaTableField(textTable, 'ja') ?? textTable;
  const positional = target.entries.filter((e) => e.key === undefined);
  const hasFlatInlineTag = positional.some(
    (e) => isLuaTable(e.value) && getArtemisInlineTagName(e.value) !== null
  );
  if (hasFlatInlineTag) {
    let buf = '';
    for (const ent of positional) {
      buf += extractArtemisSegmentText(ent.value);
    }
    return buf.replace(/\n+/g, '\n').trim();
  }
  const lineParts: string[] = [];
  for (const ent of positional) {
    if (typeof ent.value === 'string') {
      const t = ent.value.trim();
      if (t) lineParts.push(t);
    } else if (isLuaTable(ent.value)) {
      const seg = extractArtemisSegmentText(ent.value)
        .replace(/\n+/g, '\n')
        .trim();
      if (seg) lineParts.push(seg);
    }
  }
  return lineParts.join('\n').trim();
}

function extractArtemisSelectChoices(selectTable: LuaTable | null): string[] {
  if (!selectTable) return [];
  const target = getLuaTableField(selectTable, 'ja') ?? selectTable;
  const choices: string[] = [];
  const collectFromEntry = (val: LuaValue) => {
    if (typeof val === 'string') {
      const t = val.trim();
      if (t) choices.push(t);
      return;
    }
    if (!isLuaTable(val)) return;
    for (const ent of val.entries) {
      if (ent.key !== undefined) continue;
      collectFromEntry(ent.value);
    }
  };
  for (const ent of target.entries) {
    if (ent.key !== undefined) continue;
    collectFromEntry(ent.value);
  }
  return choices;
}

/**
 * Parse Artemis Engine `.ast` Lua script files (`block_XXXXX = { name, text, select }`).
 */
export function parseArtemisAst(relPath: string, rawText: string): TextLine[] {
  const cleaned = rawText.replace(/^\uFEFF/, '');
  if (!cleaned.trim()) return [];

  const tokens = tokenizeLua(cleaned);
  const pos = { i: 0 };
  const topEntries: LuaTableEntry[] = [];

  while (pos.i < tokens.length) {
    const cur = tokens[pos.i];
    if (cur.type === 'ident' && tokens[pos.i + 1]?.type === 'symbol' && tokens[pos.i + 1].value === '=') {
      pos.i += 2;
      const val = parseLuaValue(tokens, pos);
      topEntries.push({ key: cur.value, value: val, line: cur.line });
      continue;
    }
    pos.i++;
  }

  const rootTable: LuaTable = { kind: 'table', line: 1, entries: topEntries };
  const astSub = getLuaTableField(rootTable, 'ast') ?? rootTable;
  const blockEntries = astSub.entries.filter((e) => e.key?.startsWith('block_') && isLuaTable(e.value));

  const fallbackScene = basenameNoExt(relPath);
  const out: TextLine[] = [];

  const processBlock = (blockTable: LuaTable, blockName: string) => {
    const speaker = collectArtemisSpeaker(getLuaTableField(blockTable, 'name'));
    const dialogue = extractArtemisBlockText(getLuaTableField(blockTable, 'text'));
    if (dialogue) {
      out.push({
        id: `${relPath}#${blockTable.line}`,
        file: relPath,
        line: blockTable.line,
        scene: blockName || fallbackScene,
        speaker,
        kind: 'say',
        source: dialogue,
      });
    }
    const choices = extractArtemisSelectChoices(getLuaTableField(blockTable, 'select'));
    choices.forEach((choice, idx) => {
      const lineNum = blockTable.line + idx + (dialogue ? 1 : 0);
      out.push({
        id: `${relPath}#${lineNum}`,
        file: relPath,
        line: lineNum,
        scene: blockName || fallbackScene,
        speaker: '',
        kind: 'choice',
        source: choice,
      });
    });
  };

  if (blockEntries.length > 0) {
    for (const ent of blockEntries) {
      if (isLuaTable(ent.value)) {
        processBlock(ent.value, fallbackScene);
      }
    }
  } else {
    processBlock(astSub, fallbackScene);
  }

  return out;
}

/* ========================= Workspace Extraction Orchestrator ========================= */

interface WalkedFile {
  rel: string;
  abs: string;
  size: number;
}

function walkStructuredFiles(unpackedRoot: string): WalkedFile[] {
  if (isSymlinkPath(unpackedRoot) || !fs.existsSync(unpackedRoot)) return [];
  let st: fs.Stats;
  try {
    st = fs.statSync(unpackedRoot);
  } catch {
    return [];
  }
  if (!st.isDirectory()) return [];

  const baseReal = realpathSafe(unpackedRoot);
  const out: WalkedFile[] = [];
  const skipDirs = new Set(['.git', 'node_modules', '__pycache__']);
  const knownSubdirSet = new Set<string>(KNOWN_STRUCTURED_SUBDIRS);

  const walkSubtree = (
    startDir: string,
    budget: number,
    skipTopLevelDirs?: Set<string>
  ) => {
    if (isSymlinkPath(startDir) || !fs.existsSync(startDir)) return;
    let dirSt: fs.Stats;
    try {
      dirSt = fs.statSync(startDir);
    } catch {
      return;
    }
    if (!dirSt.isDirectory()) return;
    const startReal = realpathSafe(startDir);
    const startRelCheck = path.relative(baseReal, startReal);
    if (startRelCheck.startsWith('..') || path.isAbsolute(startRelCheck)) return;

    let collected = 0;
    let visited = 0;

    const visit = (dir: string, depth: number) => {
      if (depth > 16 || collected >= budget || visited >= MAX_STRUCTURED_VISITED_ENTRIES) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const ent of entries) {
        if (collected >= budget || visited >= MAX_STRUCTURED_VISITED_ENTRIES) break;
        visited++;
        if (skipDirs.has(ent.name) || ent.name.startsWith('.')) continue;
        if (depth === 0 && skipTopLevelDirs?.has(ent.name.toLowerCase())) continue;
        const full = path.join(dir, ent.name);
        if (isSymlinkPath(full)) continue;
        if (ent.isDirectory()) {
          visit(full, depth + 1);
        } else if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          if (!STRUCTURED_CANDIDATE_EXTS.has(ext)) continue;
          const resolved = realpathSafe(full);
          const relCheck = path.relative(baseReal, resolved);
          if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
          try {
            const fst = fs.statSync(full);
            if (fst.size > 0 && fst.size <= MAX_STRUCTURED_FILE_BYTES) {
              out.push({
                rel: path.relative(unpackedRoot, full).replace(/\\/g, '/'),
                abs: full,
                size: fst.size,
              });
              collected++;
            }
          } catch {
            // ignore unreadable file
          }
        }
      }
    };

    visit(startDir, 0);
  };

  // Walk known secondary-decode output subdirs first with dedicated budgets so large media dirs never truncate them.
  for (const subdir of KNOWN_STRUCTURED_SUBDIRS) {
    walkSubtree(path.join(unpackedRoot, subdir), MAX_STRUCTURED_FILES);
  }

  // General walk over remaining unpacked directories (skipping already-walked known subdirs and non-structured media).
  walkSubtree(unpackedRoot, MAX_STRUCTURED_FILES, knownSubdirSet);

  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

function readDecodedTextSafe(filePath: string): string | null {
  try {
    const buf = fs.readFileSync(filePath);
    const { text } = decodeBytes(buf);
    return text;
  } catch {
    return null;
  }
}

function looksLikeVnTextPatchArray(rawText: string): boolean {
  const t = rawText.replace(/^\uFEFF/, '').trim();
  if (!t.startsWith('[')) return false;
  try {
    const parsed = JSON.parse(t);
    return (
      Array.isArray(parsed) &&
      parsed.some(
        (item) =>
          item &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          typeof (item as Record<string, unknown>).message === 'string'
      )
    );
  } catch {
    return false;
  }
}

function looksLikePsbScenesJson(rawText: string): boolean {
  const t = rawText.replace(/^\uFEFF/, '').trim();
  if (!t.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(t);
    return Boolean(
      parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        Array.isArray((parsed as Record<string, unknown>).scenes)
    );
  } catch {
    return false;
  }
}

/**
 * Extract structured text lines from Stage 2 unpacked outputs using deterministic priority:
 * 1. `vntextpatch_json/` (or VNTextPatch JSON arrays outside `psb_json/`)
 * 2. `psb_json/` (or `{ scenes: [...] }` PSB decompiled JSON)
 * 3. `.ast` (Artemis Lua AST scripts)
 */
export function extractStructuredUnpackedCorpus(
  workspace: string,
  options: { engine?: string } = {}
): {
  classification: Classification;
  sourceKind: StructuredSourceKind;
  fileCount: number;
} | null {
  const wsPaths = resolveWorkspacePaths(workspace);
  const files = walkStructuredFiles(wsPaths.unpackedDir);
  if (files.length === 0) return null;

  const warnings: string[] = [];
  const tryCollect = (
    candidates: WalkedFile[],
    parser: (rel: string, text: string) => Array<TextLine & { track?: 'scenario' | 'ui' }>,
    sourceKind: StructuredSourceKind,
    profile: string,
    defaultEngine: string
  ) => {
    const lines: TextLine[] = [];
    const scenario: TextLine[] = [];
    const ui: TextLine[] = [];
    const matchedFiles: string[] = [];
    for (const f of candidates) {
      const raw = readDecodedTextSafe(f.abs);
      if (raw === null) {
        warnings.push(`无法解码结构化脚本：${f.rel}`);
        continue;
      }
      const rows = parser(f.rel, raw);
      if (rows.length > 0) {
        matchedFiles.push(f.rel);
        for (const r of rows) {
          const { track, ...baseLine } = r;
          lines.push(baseLine);
          if (track === 'scenario' || (!track && baseLine.kind === 'say')) {
            scenario.push(baseLine);
          } else {
            ui.push(baseLine);
          }
        }
      }
    }
    if (lines.length === 0) return null;
    const classification: Classification = {
      engine: (options.engine || defaultEngine).trim().toLowerCase(),
      profile,
      warnings,
      files: matchedFiles,
      lines,
      scenario,
      ui,
    };
    return {
      classification,
      sourceKind,
      fileCount: matchedFiles.length,
    };
  };

  // Priority 1: VNTextPatch JSON (`vntextpatch_json/` or external imported `[{ message }]` arrays)
  const vntCandidates = files.filter((f) => {
    const relLower = f.rel.toLowerCase();
    const ext = path.posix.extname(relLower);
    if (relLower.startsWith('vntextpatch_json/') && (ext === '.json' || ext === '.jsonl')) {
      return true;
    }
    if (!relLower.startsWith('psb_json/') && ext === '.json') {
      const raw = readDecodedTextSafe(f.abs);
      return raw !== null && looksLikeVnTextPatchArray(raw);
    }
    return false;
  });
  if (vntCandidates.length > 0) {
    const res = tryCollect(vntCandidates, parseVnTextPatchJson, 'vntextpatch_json', 'vntextpatch', 'vntextpatch');
    if (res) return res;
  }

  // Priority 2: FreeMote PsbDecompile JSON (`psb_json/` or `{ scenes }` JSON, skipping *.resx.json)
  const psbCandidates = files.filter((f) => {
    const relLower = f.rel.toLowerCase();
    if (relLower.endsWith('.resx.json') || path.posix.extname(relLower) !== '.json') return false;
    if (relLower.startsWith('psb_json/')) return true;
    if (!relLower.startsWith('vntextpatch_json/')) {
      const raw = readDecodedTextSafe(f.abs);
      return raw !== null && looksLikePsbScenesJson(raw);
    }
    return false;
  });
  if (psbCandidates.length > 0) {
    const res = tryCollect(psbCandidates, parsePsbDecompileJson, 'psb_json', 'psb', 'kirikiri');
    if (res) return res;
  }

  // Priority 3: Artemis `.ast` scripts
  const astCandidates = files.filter((f) => path.posix.extname(f.rel).toLowerCase() === '.ast');
  if (astCandidates.length > 0) {
    const res = tryCollect(astCandidates, parseArtemisAst, 'artemis_ast', 'artemis', 'artemis');
    if (res) return res;
  }

  // Priority 4: rvpacker-txt-rs `.txt` files (`rvpacker_txt/` or `<#>` delimited RPG Maker text)
  const rvCandidates = files.filter((f) => {
    const relLower = f.rel.toLowerCase();
    if (path.posix.extname(relLower) !== '.txt') return false;
    if (relLower.startsWith('rvpacker_txt/')) return true;
    const raw = readDecodedTextSafe(f.abs);
    return raw !== null && raw.includes('<#>') && (raw.includes('<!--') || raw.includes('<!>'));
  });
  if (rvCandidates.length > 0) {
    const res = tryCollect(rvCandidates, parseRvpackerTxtFile, 'rvpacker_txt', 'rvpacker', 'rpgmaker-vxace');
    if (res) return res;
  }

  return null;
}
