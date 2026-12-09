/**
 * Unity Visual Novel deep fingerprint triage + pure-Node loose script engine
 * (Naninovel `.nani`, Utage / generic CSV·TSV scenario tables, Ink `.ink.json`)
 * plus safe isolated wrapper for the optional `UnityPy` asset bridge.
 *
 * Pure TypeScript using Node standard modules only (`AGENTS.md` #2).
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { config } from '../config.js';
import type { TrackName } from './classify.js';
import {
  buildInstallBatchScripts,
  mergeLocalizedUiAssetsIntoPatchDir,
  mergePatchedFontsIntoPatchDir,
  type PatchArtifactEntry,
} from './patch-utils.js';
import { isSymlinkPath, realpathSafe, safeIsFile, sha256Hex, staysInside, toPosixRel as toPosix } from './fs-safe.js';
import { detectUnityProject, type UnityDetectionResult } from './project-detect.js';
export {
  UNITY_LOOSE_FORMATS,
  UnityAmbiguousRootError,
  detectUnityProject,
  formatUnityDetectionLines,
  type UnityBackend,
  type UnityDetectionResult,
  type UnityFontTier,
  type UnityLocalizationTier,
  type UnityLooseScriptFormat,
  type UnityLooseScriptInfo,
  type UnityVnFramework,
} from './project-detect.js';

const execFileAsync = promisify(execFile);

export interface UnityCorpusRow {
  id: string;
  file: string;
  line: number;
  scene: string;
  speaker: string;
  kind: 'say' | 'choice' | 'name' | 'system';
  track: TrackName;
  source: string;
}

export interface UnityTranslatedRow extends Partial<UnityCorpusRow> {
  id: string;
  file: string;
  source: string;
  target?: string;
  translation?: string;
}

export interface UnityLoosePatchManifest {
  schema: 1;
  format: 'papercup-delta-patch';
  created_at: string;
  engine: 'unity';
  strategy: 'loose_override';
  changed_files: string[];
  artifacts: PatchArtifactEntry[];
}

export interface UnityLoosePatchResult {
  patchDir: string;
  manifestPath: string;
  manifest: UnityLoosePatchManifest;
  artifacts: PatchArtifactEntry[];
  changedFiles: string[];
  changedSlots: number;
  installScript: string;
  uninstallScript: string;
}

/* ========================= Pure-Node Loose Script Parsers & Lossless Rewriters ========================= */

function splitLinesPreservingEol(text: string): { lines: string[]; eol: '\r\n' | '\n'; hasTrailingEol: boolean } {
  const eol: '\r\n' | '\n' = text.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingEol = text.endsWith('\n');
  const norm = text.replace(/\r\n/g, '\n');
  const lines = hasTrailingEol ? norm.slice(0, -1).split('\n') : norm.split('\n');
  return { lines, eol, hasTrailingEol };
}

function escapeSingleLineSource(val: string): string {
  return val.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\\n');
}

function unescapeSingleLineTarget(val: string): string {
  return val.replace(/\\n/g, '\n');
}

function unescapeQuoted(raw: string): string {
  return raw.replace(/\\(["\\])/g, '$1');
}

function escapeQuoted(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const NANI_SPEAKER_RE = /^(\s*)([A-Za-z0-9_.-]{1,40}):(\s+)(.+)$/;
const NANI_CHOICE_QUOTED_RE = /^(\s*@choice\s+")((?:\\.|[^"\\])*)(".*)$/i;
const NANI_PRINT_QUOTED_RE = /^(\s*@print\s+(?:text:)?)(")((?:\\.|[^"\\])*)(")(.*)$/i;

export interface ParsedNaninovelSlot {
  id: string;
  file: string;
  line: number;
  scene: string;
  speaker: string;
  kind: 'say' | 'choice';
  track: TrackName;
  source: string;
  lineIndex: number;
  slotType: 'dialogue' | 'choice_quoted' | 'print_quoted';
}

function parseNaninovelSlots(fileRel: string, text: string): {
  slots: ParsedNaninovelSlot[];
  lines: string[];
  eol: '\r\n' | '\n';
  hasTrailingEol: boolean;
} {
  const { lines, eol, hasTrailingEol } = splitLinesPreservingEol(text);
  const slots: ParsedNaninovelSlot[] = [];
  let currentScene = '';

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith(';')) continue;
    if (trimmed.startsWith('#')) {
      currentScene = trimmed.slice(1).trim();
      continue;
    }

    // @choice "Choice text" ...
    const choiceMatch = NANI_CHOICE_QUOTED_RE.exec(raw);
    if (choiceMatch) {
      const content = unescapeQuoted(choiceMatch[2]).trim();
      if (content) {
        slots.push({
          id: `${fileRel}::L${i + 1}::choice`,
          file: fileRel,
          line: i + 1,
          scene: currentScene,
          speaker: '',
          kind: 'choice',
          track: 'ui',
          source: escapeSingleLineSource(content),
          lineIndex: i,
          slotType: 'choice_quoted',
        });
      }
      continue;
    }

    // @print "Text" ... or @print text:"Text" ...
    const printMatch = NANI_PRINT_QUOTED_RE.exec(raw);
    if (printMatch) {
      const content = unescapeQuoted(printMatch[3]).trim();
      if (content) {
        slots.push({
          id: `${fileRel}::L${i + 1}::print`,
          file: fileRel,
          line: i + 1,
          scene: currentScene,
          speaker: '',
          kind: 'say',
          track: 'scenario',
          source: escapeSingleLineSource(content),
          lineIndex: i,
          slotType: 'print_quoted',
        });
      }
      continue;
    }

    // Skip all other @commands
    if (trimmed.startsWith('@')) continue;

    // Generic dialogue / narration line
    const spkMatch = NANI_SPEAKER_RE.exec(raw);
    if (spkMatch) {
      const speaker = spkMatch[2];
      const dialogue = spkMatch[4].trim();
      if (dialogue) {
        slots.push({
          id: `${fileRel}::L${i + 1}::say`,
          file: fileRel,
          line: i + 1,
          scene: currentScene,
          speaker,
          kind: 'say',
          track: 'scenario',
          source: escapeSingleLineSource(dialogue),
          lineIndex: i,
          slotType: 'dialogue',
        });
      }
    } else {
      slots.push({
        id: `${fileRel}::L${i + 1}::say`,
        file: fileRel,
        line: i + 1,
        scene: currentScene,
        speaker: '',
        kind: 'say',
        track: 'scenario',
        source: escapeSingleLineSource(trimmed),
        lineIndex: i,
        slotType: 'dialogue',
      });
    }
  }

  return { slots, lines, eol, hasTrailingEol };
}

export function extractNaninovelNani(fileRel: string, text: string): UnityCorpusRow[] {
  const { slots } = parseNaninovelSlots(fileRel, text);
  return slots.map((s) => ({
    id: s.id,
    file: s.file,
    line: s.line,
    scene: s.scene,
    speaker: s.speaker,
    kind: s.kind,
    track: s.track,
    source: s.source,
  }));
}

export function applyNaninovelNani(
  fileRel: string,
  text: string,
  translationsById: ReadonlyMap<string, string>
): { updatedText: string; changedCount: number } {
  const { slots, lines, eol, hasTrailingEol } = parseNaninovelSlots(fileRel, text);
  const outLines = [...lines];
  let changed = 0;

  for (const slot of slots) {
    const target = translationsById.get(slot.id);
    if (target === undefined || target === slot.source) continue;
    const raw = outLines[slot.lineIndex];
    const cleanTarget = target.replace(/\r?\n/g, '\\n');

    if (slot.slotType === 'choice_quoted') {
      const m = NANI_CHOICE_QUOTED_RE.exec(raw);
      if (!m) continue;
      outLines[slot.lineIndex] = `${m[1]}${escapeQuoted(cleanTarget)}${m[3]}`;
      changed += 1;
    } else if (slot.slotType === 'print_quoted') {
      const m = NANI_PRINT_QUOTED_RE.exec(raw);
      if (!m) continue;
      outLines[slot.lineIndex] = `${m[1]}"${escapeQuoted(cleanTarget)}"${m[5]}`;
      changed += 1;
    } else {
      const spk = NANI_SPEAKER_RE.exec(raw);
      if (spk) {
        outLines[slot.lineIndex] = `${spk[1]}${spk[2]}:${spk[3]}${cleanTarget}`;
      } else {
        const leadingWs = /^(\s*)/.exec(raw)?.[1] ?? '';
        outLines[slot.lineIndex] = `${leadingWs}${cleanTarget}`;
      }
      changed += 1;
    }
  }

  if (changed === 0) return { updatedText: text, changedCount: 0 };
  return {
    updatedText: outLines.join(eol) + (hasTrailingEol ? eol : ''),
    changedCount: changed,
  };
}

/* --- Utage / Generic RFC-4180 CSV & TSV Scenario Tables --- */

interface ParsedCsvRow {
  cells: string[];
  lineNumber: number;
}

function parseRfc4180Records(text: string, delim: string): {
  records: ParsedCsvRow[];
  eol: '\r\n' | '\n';
  hasTrailingEol: boolean;
  hasBom: boolean;
} {
  const hasBom = text.startsWith('\ufeff');
  const body = hasBom ? text.slice(1) : text;
  const eol: '\r\n' | '\n' = body.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingEol = body.endsWith('\n');

  const records: ParsedCsvRow[] = [];
  let curCells: string[] = [];
  let curVal = '';
  let inQuotes = false;
  let lineNum = 1;
  let rowStartLine = 1;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < body.length && body[i + 1] === '"') {
          curVal += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') lineNum += 1;
        curVal += ch;
      }
      continue;
    }

    if (ch === '"' && curVal.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === delim) {
      curCells.push(curVal);
      curVal = '';
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && i + 1 < body.length && body[i + 1] === '\n') {
        i += 1;
      }
      curCells.push(curVal);
      records.push({ cells: curCells, lineNumber: rowStartLine });
      curCells = [];
      curVal = '';
      lineNum += 1;
      rowStartLine = lineNum;
      continue;
    }
    curVal += ch;
  }

  if (curCells.length > 0 || curVal.length > 0) {
    curCells.push(curVal);
    records.push({ cells: curCells, lineNumber: rowStartLine });
  }

  return { records, eol, hasTrailingEol, hasBom };
}

function serializeCsvCell(val: string, delim: string): string {
  if (val.includes(delim) || val.includes('"') || val.includes('\n') || val.includes('\r')) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

const UTAGE_CHOICE_COMMANDS = new Set(['selection', 'selectionclick', 'choice']);
const UTAGE_NON_TEXT_COMMANDS = new Set([
  'bg', 'bgm', 'se', 'voice', 'character', 'characteroff', 'sprite', 'spriteoff',
  'fadein', 'fadeout', 'wait', 'jump', 'stopbgm', 'stopse', 'stopvoice', 'movie',
  'video', 'param', 'if', 'elseif', 'else', 'endif', 'endscenario', 'pageset',
]);

interface UtageCellSlot {
  id: string;
  recordIdx: number;
  colIdx: number;
  line: number;
  scene: string;
  speaker: string;
  kind: 'say' | 'choice' | 'name';
  track: TrackName;
  source: string;
}

function parseUtageTableSlots(fileRel: string, text: string): {
  delim: string;
  records: ParsedCsvRow[];
  eol: '\r\n' | '\n';
  hasTrailingEol: boolean;
  hasBom: boolean;
  slots: UtageCellSlot[];
} {
  const delim = fileRel.toLowerCase().endsWith('.tsv') ? '\t' : ',';
  const { records, eol, hasTrailingEol, hasBom } = parseRfc4180Records(text, delim);
  const slots: UtageCellSlot[] = [];

  // Locate header row (first non-empty, non-comment row)
  let headerIdx = -1;
  let cmdCol = -1;
  let arg1Col = -1;
  let textCol = -1;
  let speakerCol = -1;

  for (let r = 0; r < records.length; r += 1) {
    const first = (records[r].cells[0] ?? '').trim();
    if (!first && records[r].cells.every((c) => !c.trim())) continue;
    if (first.startsWith('//')) continue;
    const cols = records[r].cells.map((c) => c.trim().toLowerCase());
    textCol = cols.findIndex((c) => c === 'text' || c === 'japanese' || c === 'ja' || c === 'dialogue');
    cmdCol = cols.findIndex((c) => c === 'command');
    arg1Col = cols.findIndex((c) => c === 'arg1');
    speakerCol = cols.findIndex((c) => c === 'speaker' || c === 'character' || c === 'name');
    if (textCol >= 0) {
      headerIdx = r;
    }
    break;
  }

  if (headerIdx < 0 || textCol < 0) {
    return { delim, records, eol, hasTrailingEol, hasBom, slots };
  }

  let currentScene = '';
  for (let r = headerIdx + 1; r < records.length; r += 1) {
    const cells = records[r].cells;
    const first = (cells[0] ?? '').trim();
    if (first.startsWith('//')) continue;
    if (cells.every((c) => !c.trim())) continue;

    const cmd = cmdCol >= 0 ? (cells[cmdCol] ?? '').trim() : '';
    const cmdLow = cmd.toLowerCase();
    const arg1 = arg1Col >= 0 ? (cells[arg1Col] ?? '').trim() : '';
    const spkExplicit = speakerCol >= 0 ? (cells[speakerCol] ?? '').trim() : '';
    const rawText = (cells[textCol] ?? '').trim();

    if (first.startsWith('*')) {
      currentScene = first.slice(1).trim();
    }

    if (!rawText) continue;
    if (cmdLow && UTAGE_NON_TEXT_COMMANDS.has(cmdLow)) continue;

    if (UTAGE_CHOICE_COMMANDS.has(cmdLow)) {
      slots.push({
        id: `${fileRel}::R${r}::C${textCol}::choice`,
        recordIdx: r,
        colIdx: textCol,
        line: records[r].lineNumber,
        scene: currentScene,
        speaker: '',
        kind: 'choice',
        track: 'ui',
        source: escapeSingleLineSource(rawText),
      });
      continue;
    }

    // Dialogue row (blank Command in Utage, or Text/PageCtrl command)
    const nameCol = speakerCol >= 0 ? speakerCol : !cmdLow && arg1Col >= 0 ? arg1Col : -1;
    const speaker = spkExplicit || (!cmdLow ? arg1 : '');

    if (nameCol >= 0 && speaker) {
      slots.push({
        id: `${fileRel}::R${r}::C${nameCol}::name`,
        recordIdx: r,
        colIdx: nameCol,
        line: records[r].lineNumber,
        scene: currentScene,
        speaker: '',
        kind: 'name',
        track: 'ui',
        source: escapeSingleLineSource(speaker),
      });
    }

    slots.push({
      id: `${fileRel}::R${r}::C${textCol}::say`,
      recordIdx: r,
      colIdx: textCol,
      line: records[r].lineNumber,
      scene: currentScene,
      speaker,
      kind: 'say',
      track: 'scenario',
      source: escapeSingleLineSource(rawText),
    });
  }

  return { delim, records, eol, hasTrailingEol, hasBom, slots };
}

export function extractUtageTable(
  fileRel: string,
  text: string,
  seenNames?: Set<string>
): UnityCorpusRow[] {
  const { slots } = parseUtageTableSlots(fileRel, text);
  const localSeen = seenNames ?? new Set<string>();
  const rows: UnityCorpusRow[] = [];
  for (const s of slots) {
    if (s.kind === 'name') {
      if (localSeen.has(s.source)) continue;
      localSeen.add(s.source);
    }
    rows.push({
      id: s.id,
      file: fileRel,
      line: s.line,
      scene: s.scene,
      speaker: s.speaker,
      kind: s.kind,
      track: s.track,
      source: s.source,
    });
  }
  return rows;
}

export function applyUtageTable(
  fileRel: string,
  text: string,
  translationsById: ReadonlyMap<string, string>,
  nameTranslationsBySource?: ReadonlyMap<string, string>
): { updatedText: string; changedCount: number } {
  const { delim, records, eol, hasTrailingEol, hasBom, slots } = parseUtageTableSlots(fileRel, text);
  const mutable = records.map((r) => [...r.cells]);
  let changed = 0;

  for (const s of slots) {
    let target = translationsById.get(s.id);
    if (target === undefined && s.kind === 'name' && nameTranslationsBySource) {
      target = nameTranslationsBySource.get(s.source);
    }
    if (target === undefined || target === s.source) continue;
    mutable[s.recordIdx][s.colIdx] = unescapeSingleLineTarget(target);
    changed += 1;
  }

  if (changed === 0) return { updatedText: text, changedCount: 0 };
  const body =
    mutable.map((cells) => cells.map((c) => serializeCsvCell(c, delim)).join(delim)).join(eol) +
    (hasTrailingEol ? eol : '');
  return {
    updatedText: (hasBom ? '\ufeff' : '') + body,
    changedCount: changed,
  };
}

/* --- Ink Compiled `.ink.json` --- */

interface InkTextSlot {
  id: string;
  pathSegments: Array<string | number>;
  scene: string;
  source: string;
  leadingWs: string;
  trailingWs: string;
}

function collectInkSlots(rootObj: Record<string, unknown>, fileRel: string): InkTextSlot[] {
  const slots: InkTextSlot[] = [];
  const rootVal = rootObj.root;
  if (!Array.isArray(rootVal)) return slots;

  const walk = (node: unknown, segs: Array<string | number>, scene: string): void => {
    if (typeof node === 'string') {
      if (!node.startsWith('^')) return;
      const payload = node.slice(1);
      if (!payload.trim()) return;
      const leadMatch = /^(\s*)/.exec(payload);
      const trailMatch = /(\s*)$/.exec(payload);
      const leadingWs = leadMatch ? leadMatch[1] : '';
      const trailingWs = trailMatch ? trailMatch[1] : '';
      const core = payload.slice(leadingWs.length, payload.length - trailingWs.length);
      if (!core) return;
      const ptr = segs.map(String).join('/');
      slots.push({
        id: `${fileRel}::ink::${ptr}`,
        pathSegments: [...segs],
        scene,
        source: escapeSingleLineSource(core),
        leadingWs,
        trailingWs,
      });
      return;
    }

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], [...segs, i], scene);
      }
      return;
    }

    if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      for (const [k, v] of Object.entries(rec)) {
        // Skip Ink structural directive properties (diverts, flags, variable references, choice targets)
        if (k === '->' || k === '^->' || k === '^var' || k === 'VAR?' || k === 'VAR=' || k === 'CNT?' || k === 'x()' || k === 'f()' || k === '*' || k === '#f' || k === '#n') {
          continue;
        }
        const nextScene = k === 'global decl' ? scene : k;
        walk(v, [...segs, k], nextScene);
      }
    }
  };

  walk(rootVal, ['root'], '');
  return slots;
}

export function extractInkJson(fileRel: string, text: string): UnityCorpusRow[] {
  const parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.root)) return [];
  const slots = collectInkSlots(parsed, fileRel);
  return slots.map((s, idx) => ({
    id: s.id,
    file: fileRel,
    line: idx + 1,
    scene: s.scene,
    speaker: '',
    kind: 'say',
    track: 'scenario',
    source: s.source,
  }));
}

export function applyInkJson(
  fileRel: string,
  text: string,
  translationsById: ReadonlyMap<string, string>
): { updatedText: string; changedCount: number } {
  const hasBom = text.startsWith('\ufeff');
  const parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.root)) {
    return { updatedText: text, changedCount: 0 };
  }
  const slots = collectInkSlots(parsed, fileRel);
  let changed = 0;

  for (const slot of slots) {
    const target = translationsById.get(slot.id);
    if (target === undefined || target === slot.source) continue;
    let cur: unknown = parsed;
    for (let i = 0; i < slot.pathSegments.length - 1; i += 1) {
      cur = (cur as Record<string | number, unknown>)[slot.pathSegments[i]];
    }
    const lastKey = slot.pathSegments[slot.pathSegments.length - 1];
    const restored = `^${slot.leadingWs}${unescapeSingleLineTarget(target)}${slot.trailingWs}`;
    (cur as Record<string | number, unknown>)[lastKey] = restored;
    changed += 1;
  }

  if (changed === 0) return { updatedText: text, changedCount: 0 };
  return {
    updatedText: (hasBom ? '\ufeff' : '') + JSON.stringify(parsed, null, 2) + '\n',
    changedCount: changed,
  };
}

/* ========================= Unified Loose Script Extract & Delta Patch Builder ========================= */

export function extractUnityLooseCorpus(workspace: string): {
  detection: UnityDetectionResult;
  rows: UnityCorpusRow[];
  scenarioCount: number;
  uiCount: number;
} {
  const ws = realpathSafe(workspace);
  const detection = detectUnityProject(ws);
  if (!detection) {
    throw new Error(`未在工作区检测到 Unity 项目：${ws}`);
  }
  if (detection.looseScripts.length === 0) {
    throw new Error('当前 Unity 项目未发现 StreamingAssets 外置明文剧本（.nani / Utage CSV·TSV / .ink.json）。');
  }

  const rows: UnityCorpusRow[] = [];
  const seenNames = new Set<string>();

  for (const script of detection.looseScripts) {
    const absPath = staysInside(ws, script.relPath);
    const text = fs.readFileSync(absPath, 'utf8');
    if (script.format === 'naninovel') {
      rows.push(...extractNaninovelNani(script.relPath, text));
    } else if (script.format === 'utage_table') {
      rows.push(...extractUtageTable(script.relPath, text, seenNames));
    } else if (script.format === 'ink_json') {
      rows.push(...extractInkJson(script.relPath, text));
    }
  }

  const scenarioCount = rows.filter((r) => r.track === 'scenario').length;
  const uiCount = rows.length - scenarioCount;
  return { detection, rows, scenarioCount, uiCount };
}

export function buildUnityLoosePatch(
  workspace: string,
  translatedRows: readonly UnityTranslatedRow[],
  outPatchDir: string
): UnityLoosePatchResult {
  const ws = realpathSafe(workspace);
  const detection = detectUnityProject(ws);
  if (!detection) {
    throw new Error(`未在工作区检测到 Unity 项目：${ws}`);
  }

  const byFile = new Map<string, Map<string, string>>();
  const nameMap = new Map<string, string>();

  for (const row of translatedRows) {
    const rel = toPosix(String(row.file || ''));
    const id = String(row.id || '').trim();
    const source = typeof row.source === 'string' ? row.source : '';
    const target =
      typeof row.target === 'string' && row.target !== ''
        ? row.target
        : typeof row.translation === 'string' && row.translation !== ''
          ? row.translation
          : source;
    if (!rel || !id || target === source) continue;

    let fileMap = byFile.get(rel.toLowerCase());
    if (!fileMap) {
      fileMap = new Map<string, string>();
      byFile.set(rel.toLowerCase(), fileMap);
    }
    fileMap.set(id, target);
    if (row.kind === 'name' && source) {
      nameMap.set(source, target);
    }
  }

  const absOut = path.resolve(outPatchDir);
  if (isSymlinkPath(absOut)) {
    throw new Error(`补丁输出目录不能是符号链接：${absOut}`);
  }
  fs.mkdirSync(absOut, { recursive: true });

  const artifacts: PatchArtifactEntry[] = [];
  const changedFiles: string[] = [];
  let changedSlots = 0;

  for (const script of detection.looseScripts) {
    const fileMap = byFile.get(script.relPath.toLowerCase()) ?? new Map<string, string>();
    if (fileMap.size === 0 && (script.format !== 'utage_table' || nameMap.size === 0)) {
      continue;
    }
    const absSrc = staysInside(ws, script.relPath);
    const origText = fs.readFileSync(absSrc, 'utf8');
    let res: { updatedText: string; changedCount: number };
    if (script.format === 'naninovel') {
      res = applyNaninovelNani(script.relPath, origText, fileMap);
    } else if (script.format === 'utage_table') {
      res = applyUtageTable(script.relPath, origText, fileMap, nameMap);
    } else {
      res = applyInkJson(script.relPath, origText, fileMap);
    }
    if (res.changedCount <= 0) continue;

    const patchRel = `files/${script.relPath}`;
    const dstPath = staysInside(absOut, patchRel);
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    const buf = Buffer.from(res.updatedText, 'utf8');
    fs.writeFileSync(dstPath, buf);
    artifacts.push({
      kind: 'replace_file',
      patch_rel: patchRel,
      install_rel: script.relPath,
      action: 'replace',
      sha256: sha256Hex(buf),
      bytes: buf.length,
    });
    changedFiles.push(script.relPath);
    changedSlots += res.changedCount;
  }

  if (artifacts.length === 0) {
    throw new Error('没有检测到发生变化的 Unity 外置剧本条目，拒绝生成空补丁。');
  }

  const addedFonts = mergePatchedFontsIntoPatchDir(ws, absOut, artifacts);
  if (addedFonts.length > 0) {
    artifacts.push(...addedFonts);
  }
  const addedUiAssets = mergeLocalizedUiAssetsIntoPatchDir(ws, absOut, artifacts);
  if (addedUiAssets.length > 0) {
    artifacts.push(...addedUiAssets);
  }

  const createdAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const manifest: UnityLoosePatchManifest = {
    schema: 1,
    format: 'papercup-delta-patch',
    created_at: createdAt,
    engine: 'unity',
    strategy: 'loose_override',
    changed_files: changedFiles,
    artifacts,
  };
  const manifestPath = path.join(absOut, 'patch_manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const { installBat, uninstallBat } = buildInstallBatchScripts(artifacts);
  const installScript = path.join(absOut, 'install_patch.bat');
  const uninstallScript = path.join(absOut, 'uninstall_patch.bat');
  fs.writeFileSync(installScript, installBat, 'ascii');
  fs.writeFileSync(uninstallScript, uninstallBat, 'ascii');

  return {
    patchDir: absOut,
    manifestPath,
    manifest,
    artifacts,
    changedFiles,
    changedSlots,
    installScript,
    uninstallScript,
  };
}

/* ========================= Isolated UnityPy Bridge Helper ========================= */

export function resolveUnityAssetsScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, 'scripts', 'unity_assets.py'),
    path.resolve(here, '..', '..', 'src', 'vn', 'scripts', 'unity_assets.py'),
    path.resolve(process.cwd(), 'src', 'vn', 'scripts', 'unity_assets.py'),
    path.resolve(process.cwd(), 'server', 'src', 'vn', 'scripts', 'unity_assets.py'),
  ];
  const hit = candidates.find((cand) => safeIsFile(cand));
  if (hit) return realpathSafe(hit);
  throw new Error('unity_assets.py helper script not found.');
}

export interface UnityPyHelperResult {
  ok: boolean;
  code?: string;
  message?: string;
  data?: Record<string, unknown>;
}

function buildUnityHelperFailure(parsed: Record<string, unknown>, fallbackMsg: string): UnityPyHelperResult {
  return {
    ok: false,
    code: typeof parsed.code === 'string' ? parsed.code : 'UNITY_HELPER_ERROR',
    message: typeof parsed.message === 'string' ? parsed.message : fallbackMsg,
    data: parsed,
  };
}

/**
 * Invoke the isolated `unity_assets.py` helper (`inspect` | `extract-text` | `patch-text`).
 * Returns structured `{ ok: false, code: 'UNITYPY_NOT_INSTALLED', message }` cleanly when
 * `UnityPy` is not installed on the host Python interpreter.
 */
export async function runUnityAssetsHelper(
  action: 'inspect' | 'extract-text' | 'patch-text',
  args: string[],
  options: { pythonPath?: string; timeoutMs?: number } = {}
): Promise<UnityPyHelperResult> {
  const scriptPath = resolveUnityAssetsScriptPath();
  const pyBin = (options.pythonPath || config.pythonPath || 'python').trim();
  try {
    const res = await execFileAsync(pyBin, ['-B', scriptPath, action, ...args], {
      timeout: options.timeoutMs ?? 120_000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      shell: false,
    });
    const stdout = String(res.stdout ?? '').trim();
    const parsed = stdout ? (JSON.parse(stdout) as Record<string, unknown>) : {};
    return parsed.ok === false ? buildUnityHelperFailure(parsed, 'unity_assets.py returned ok=false') : { ok: true, data: parsed };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const rawOut = String(e.stdout ?? '').trim();
    if (rawOut.startsWith('{')) {
      try {
        return buildUnityHelperFailure(JSON.parse(rawOut) as Record<string, unknown>, rawOut);
      } catch {
        // fall through
      }
    }
    return {
      ok: false,
      code: 'UNITY_HELPER_EXEC_FAILED',
      message: String(e.stderr || e.message || err).trim().slice(0, 800),
    };
  }
}
