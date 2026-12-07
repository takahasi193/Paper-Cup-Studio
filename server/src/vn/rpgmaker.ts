/**
 * Pure Node.js deterministic RPG Maker MV / MZ localization engine.
 *
 * Zero external npm or Python dependencies:
 * - Structural MV (`www/data/System.json`) & MZ (`data/System.json`) detection + packed NW.js triage hints
 * - Plugin/script non-ASCII clue scanner (`js/plugins.js`, event codes `356`/`357`/`355`/`655`) without mutating unknown JS
 * - Deterministic corpus extraction with scenario/ui track classification:
 *     * Merges consecutive `401` (under `101`) and `405` (under `105`) lines into single `\n`-escaped rows
 *     * Extracts & deduplicates MZ `101[4]` `speakerName` and MV inline `\n<Name>` / `\nc<Name>` / `\nr<Name>` speaker tags
 *     * Extracts `102` choices (and auto-syncs `402` branch labels on writeback to prevent duplicate translation)
 *     * Extracts safe visible database fields (`System`, `Actors`, `Classes`, `Skills`, `Items`, `Weapons`, `Armors`, `Enemies`, `States`, `Map*.displayName`)
 *     * Strictly excludes internal keys (`switches`, `variables`, `note`, `MapInfos.name`, `encryptionKey`, JS code)
 * - Atomic minimal-delta patch builder (`papercup-delta-patch` + `install_patch.bat` / `uninstall_patch.bat`)
 *     * MZ CJK `advanced.fallbackFonts` injection when target language is `zh*`
 *     * Integrates `vn_patch_font` patched fonts & optional `vn-ui-localize` UI assets
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex, staysInside } from './archives.js';
import {
  CLASSIFIER_VERSION,
  TRACKS,
  readResultsJsonl,
  type TextLine,
  type TrackName,
} from './classify.js';
import { loadPatchedFontManifest, resolvePatchedFontFile, type PatchedFontEntry } from './fonts.js';
import {
  LAST_PATCH_META_REL,
  buildInstallBatchScripts,
  mergeLocalizedUiAssetsIntoPatchDir,
  type BuildPatchBundleResult,
  type PatchArtifactEntry,
  type PatchManifest,
} from './patch.js';
import {
  displayRel,
  isSymlinkPath,
  realpathSafe,
  type LocalizationProfile,
  type ProjectMemory,
} from './profile.js';
import {
  isReflowableRpgMakerRowId,
  qaReport,
  RPGMAKER_CONTROL_PATTERN,
  stripControls,
  type QaFinding,
} from './qa.js';
import { loadUiLocalizeManifest, resolveLocalizedUiAssetFile } from './ui-localize-config.js';
import { resolveWorkspacePaths } from './workspace-paths.js';

export { RPGMAKER_CONTROL_PATTERN };
export const RPGMAKER_MV_ENGINE = 'rpgmaker-mv';
export const RPGMAKER_MZ_ENGINE = 'rpgmaker-mz';
export const RPGMAKER_ARCHIVE_KIND = 'rpgmaker-json';

export const RPGMAKER_ENGINE_IDS = new Set<string>([RPGMAKER_MV_ENGINE, RPGMAKER_MZ_ENGINE]);

const MAX_JSON_FILE_BYTES = 64 * 1024 * 1024;
const MAX_CUSTOM_JSON_SCAN_FILES = 256;
const MAX_CUSTOM_JSON_SCAN_DEPTH = 2;
const MAX_CUSTOM_JSON_READ_BYTES = 8 * 1024 * 1024;
const CUSTOM_JSON_HEAD_READ_BYTES = 512 * 1024;
const MAX_PLUGINS_JS_BYTES = 16 * 1024 * 1024;
const MAP_FILE_RE = /^Map(\d{3,})\.json$/i;
const STANDARD_DATA_JSON_NAMES = new Set<string>([
  'system.json',
  'actors.json',
  'classes.json',
  'skills.json',
  'items.json',
  'weapons.json',
  'armors.json',
  'enemies.json',
  'states.json',
  'commonevents.json',
  'troops.json',
  'mapinfos.json',
  'animations.json',
  'tilesets.json',
]);
const FONT_EXT_RE = /\.(?:ttf|otf|ttc|woff|woff2)$/i;
const MV_INLINE_NAME_TAG_RE = /^(\\(?:n|nc|nr|N|NC|NR)<)([^>\r\n]+)(>)/;
const NON_ASCII_TEXT_RE = /[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/;
const CJK_FALLBACK_ALREADY_RE =
  /(?:microsoft\s*yahei|pingfang|noto\s*sans\s*(?:cjk|sc|tc)|source\s*han|simhei|simsun|wenquanyi|heiti|yahei|songti|kaiti)/i;

const DATABASE_SPECS: ReadonlyArray<{
  file: string;
  fields: ReadonlyArray<{ key: string; kind: TextLine['kind'] }>;
}> = [
  {
    file: 'Actors.json',
    fields: [
      { key: 'name', kind: 'name' },
      { key: 'nickname', kind: 'system' },
      { key: 'profile', kind: 'system' },
    ],
  },
  {
    file: 'Classes.json',
    fields: [{ key: 'name', kind: 'system' }],
  },
  {
    file: 'Skills.json',
    fields: [
      { key: 'name', kind: 'system' },
      { key: 'description', kind: 'system' },
      { key: 'message1', kind: 'system' },
      { key: 'message2', kind: 'system' },
    ],
  },
  {
    file: 'Items.json',
    fields: [
      { key: 'name', kind: 'system' },
      { key: 'description', kind: 'system' },
    ],
  },
  {
    file: 'Weapons.json',
    fields: [
      { key: 'name', kind: 'system' },
      { key: 'description', kind: 'system' },
    ],
  },
  {
    file: 'Armors.json',
    fields: [
      { key: 'name', kind: 'system' },
      { key: 'description', kind: 'system' },
    ],
  },
  {
    file: 'Enemies.json',
    fields: [{ key: 'name', kind: 'system' }],
  },
  {
    file: 'States.json',
    fields: [
      { key: 'name', kind: 'system' },
      { key: 'message1', kind: 'system' },
      { key: 'message2', kind: 'system' },
      { key: 'message3', kind: 'system' },
      { key: 'message4', kind: 'system' },
    ],
  },
];

export type RpgMakerVariant = 'mv' | 'mz';

export interface RpgMakerPluginClueItem {
  name: string;
  nonAsciiParamCount: number;
  samples: string[];
}

export interface RpgMakerPluginTextClues {
  enabledPluginCount: number;
  pluginsWithNonAsciiParams: RpgMakerPluginClueItem[];
  pluginCommandCount: number;
  pluginCommandNonAsciiCount: number;
  inlineScriptNonAsciiCount: number;
}

export interface RpgMakerCustomJsonSchemaPreview {
  rootType: 'object' | 'array';
  entryCount: number;
  topKeys?: string[];
  nonAsciiFields?: string[];
}

export interface RpgMakerUncoveredCustomJsonItem {
  file: string;
  bytes: number;
  schemaPreview?: RpgMakerCustomJsonSchemaPreview;
}

export interface RpgMakerDetectionResult {
  engine: typeof RPGMAKER_MV_ENGINE | typeof RPGMAKER_MZ_ENGINE;
  variant: RpgMakerVariant;
  displayName: string;
  gameRootRel: string;
  contentRootRel: string;
  dataDirRel: string;
  jsDirRel: string;
  fontsDirRel: string;
  systemJsonRel: string;
  gameTitle: string;
  startMapId: number | null;
  mapFileCount: number;
  hasEncryptedImages: boolean;
  hasEncryptedAudio: boolean;
  hasEncryptionKey: boolean;
  mainFontFilename: string | null;
  fallbackFonts: string | null;
  bundledFontFiles: string[];
  woffFontFiles: string[];
  defaultExe: string | null;
  pluginClues: RpgMakerPluginTextClues;
  uncoveredCustomJson?: RpgMakerUncoveredCustomJsonItem[];
}

export interface PackedRpgMakerHint {
  detected: true;
  gameRootRel: string;
  evidence: string[];
  reason: string;
}

export class RpgMakerAmbiguousRootError extends Error {
  readonly candidates: string[];
  constructor(candidates: string[]) {
    super(
      `在工作区同层级检测到多个 RPG Maker 游戏目录候选（${candidates.join('、')}）；请将工作区直接指向单个游戏目录以避免误匹配。`
    );
    this.name = 'RpgMakerAmbiguousRootError';
    this.candidates = candidates;
  }
}

export interface UnpackRpgMakerEncryptedImagesResult {
  unpackedDir: string;
  unpackedCount: number;
  skippedCount: number;
  files: string[];
  variant: RpgMakerVariant;
  gameRootRel: string;
}

export interface RpgMakerCorpusRow extends TextLine {
  track: TrackName;
}

export interface RpgMakerExtractResult {
  detection: RpgMakerDetectionResult;
  engine: typeof RPGMAKER_MV_ENGINE | typeof RPGMAKER_MZ_ENGINE;
  rows: RpgMakerCorpusRow[];
  scenarioRows: RpgMakerCorpusRow[];
  uiRows: RpgMakerCorpusRow[];
  files: string[];
  warnings: string[];
}

export interface RpgMakerWorkspaceExtractResult extends RpgMakerExtractResult {
  scenarioPath: string;
  uiPath: string;
  manifestPath: string;
  digest: string;
}

export interface RpgMakerLayoutWarning {
  id: string;
  file: string;
  rule: 'rpgmaker.line_count' | 'rpgmaker.line_width';
  message: string;
}

interface RpgMakerEventCommand {
  code: number;
  indent: number;
  parameters: unknown[];
}

interface ParsedMvNameTag {
  prefix: string;
  name: string;
  suffix: string;
  rest: string;
}

interface EventListTarget {
  containerType: 'map' | 'common' | 'troop';
  fileRel: string;
  prefix: string;
  scene: string;
  list: RpgMakerEventCommand[];
}

export function isRpgMakerEngine(engine: string | null | undefined): boolean {
  const norm = String(engine ?? '').trim().toLowerCase();
  return RPGMAKER_ENGINE_IDS.has(norm);
}

function toPosix(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

function safeIsFile(absPath: string): boolean {
  if (isSymlinkPath(absPath)) return false;
  try {
    return fs.existsSync(absPath) && fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function safeIsDir(absPath: string): boolean {
  if (isSymlinkPath(absPath)) return false;
  try {
    return fs.existsSync(absPath) && fs.statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

function readJsonSafe(absPath: string, maxBytes = MAX_JSON_FILE_BYTES): unknown | null {
  if (!safeIsFile(absPath)) return null;
  try {
    const st = fs.statSync(absPath);
    if (st.size > maxBytes) return null;
    const raw = fs.readFileSync(absPath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function atomicWriteFile(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
}

function escapeCorpusText(raw: string): string {
  return raw
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\\n')
    .replace(/\r/g, '\\n')
    .replace(/\n/g, '\\n');
}

function unescapeCorpusToRawNewlines(text: string): string {
  return text.replace(/\\n/g, '\n');
}

function splitEscapedLines(text: string): string[] {
  return text.split('\\n');
}

function isHumanReadableSpeaker(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const plain = stripControls(trimmed, RPGMAKER_CONTROL_PATTERN).trim();
  return plain.length > 0;
}

function parseMvInlineNameTag(line: string): ParsedMvNameTag | null {
  const m = MV_INLINE_NAME_TAG_RE.exec(line);
  if (!m) return null;
  const prefix = m[1];
  const name = m[2];
  const suffix = m[3];
  if (!isHumanReadableSpeaker(name)) return null;
  return {
    prefix,
    name: name.trim(),
    suffix,
    rest: line.slice(m[0].length),
  };
}

function parseGameFontCssFilename(cssPath: string): string | null {
  if (!safeIsFile(cssPath)) return null;
  try {
    const raw = fs.readFileSync(cssPath, 'utf8').slice(0, 64 * 1024);
    const m = /url\(\s*["']?([^"')]+)["']?\s*\)/i.exec(raw);
    if (!m) return null;
    return path.basename(m[1].trim());
  } catch {
    return null;
  }
}

function resolveDefaultExe(gameDir: string): string | null {
  const preferred = ['Game.exe', 'nw.exe'];
  for (const name of preferred) {
    const abs = path.join(gameDir, name);
    if (safeIsFile(abs)) return name;
  }
  try {
    const exes = fs
      .readdirSync(gameDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.exe$/i.test(e.name) && !/^(?:unins|setup|config|crash|notification)/i.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
    return exes[0] ?? null;
  } catch {
    return null;
  }
}

function isStandardRpgMakerDataJson(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return STANDARD_DATA_JSON_NAMES.has(lower) || MAP_FILE_RE.test(fileName);
}

function customJsonContainsNonAsciiText(absPath: string, size: number): boolean {
  if (size <= 0 || size > MAX_JSON_FILE_BYTES) return false;
  let text = '';
  try {
    if (size <= MAX_CUSTOM_JSON_READ_BYTES) {
      text = fs.readFileSync(absPath, 'utf8');
    } else {
      const fd = fs.openSync(absPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(Math.min(size, CUSTOM_JSON_HEAD_READ_BYTES));
        const readBytes = fs.readSync(fd, buf, 0, buf.length, 0);
        text = buf.subarray(0, readBytes).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    return false;
  }
  const cleaned = text.replace(/^\uFEFF/, '');
  const trimmedStart = cleaned.trimStart();
  if (!trimmedStart.startsWith('{') && !trimmedStart.startsWith('[')) {
    return false;
  }
  if (NON_ASCII_TEXT_RE.test(cleaned)) {
    return true;
  }
  if (cleaned.includes('\\u')) {
    const decoded = cleaned.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16))
    );
    if (NON_ASCII_TEXT_RE.test(decoded)) {
      return true;
    }
  }
  return false;
}

const MAX_CUSTOM_JSON_PREVIEW_BYTES = 8 * 1024 * 1024;
const MAX_CUSTOM_JSON_PREVIEW_NODES = 1500;

function inspectCustomJsonSchemaPreview(filePath: string, sizeBytes: number): RpgMakerCustomJsonSchemaPreview | undefined {
  if (sizeBytes <= 0 || sizeBytes > MAX_CUSTOM_JSON_PREVIEW_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;

  const rootType: 'object' | 'array' = Array.isArray(parsed) ? 'array' : 'object';
  let entryCount = 0;
  let topKeys: string[] = [];

  if (Array.isArray(parsed)) {
    entryCount = parsed.length;
    const firstObj = parsed.find((el): el is Record<string, unknown> => Boolean(el && typeof el === 'object' && !Array.isArray(el)));
    if (firstObj) {
      topKeys = Object.keys(firstObj).slice(0, 8);
    }
  } else {
    const keys = Object.keys(parsed as Record<string, unknown>);
    entryCount = keys.length;
    topKeys = keys.slice(0, 8);
  }

  const nonAsciiFieldSet = new Set<string>();
  let visited = 0;
  const walk = (node: unknown, depth: number) => {
    if (visited >= MAX_CUSTOM_JSON_PREVIEW_NODES || nonAsciiFieldSet.size >= 8 || depth > 4) return;
    if (!node || typeof node !== 'object') return;
    visited += 1;
    if (Array.isArray(node)) {
      const cap = Math.min(node.length, 40);
      for (let i = 0; i < cap; i++) {
        walk(node[i], depth + 1);
        if (visited >= MAX_CUSTOM_JSON_PREVIEW_NODES || nonAsciiFieldSet.size >= 8) break;
      }
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (typeof v === 'string') {
        if (/[^\x00-\x7f]/.test(v)) {
          nonAsciiFieldSet.add(k);
          if (nonAsciiFieldSet.size >= 8) break;
        }
      } else if (v && typeof v === 'object') {
        walk(v, depth + 1);
        if (visited >= MAX_CUSTOM_JSON_PREVIEW_NODES || nonAsciiFieldSet.size >= 8) break;
      }
    }
  };
  walk(parsed, 0);

  return {
    rootType,
    entryCount,
    ...(topKeys.length > 0 ? { topKeys } : {}),
    ...(nonAsciiFieldSet.size > 0 ? { nonAsciiFields: Array.from(nonAsciiFieldSet) } : {}),
  };
}

function scanUncoveredCustomJsonInDataDir(
  workspaceRoot: string,
  wsDataDirRel: string
): RpgMakerUncoveredCustomJsonItem[] {
  const dataDirAbs = path.join(workspaceRoot, ...wsDataDirRel.split('/'));
  if (!safeIsDir(dataDirAbs)) return [];
  const candidates: Array<RpgMakerUncoveredCustomJsonItem & { _abs: string }> = [];
  let scannedFiles = 0;

  const walk = (curAbs: string, curRel: string, depth: number) => {
    if (depth > MAX_CUSTOM_JSON_SCAN_DEPTH || scannedFiles >= MAX_CUSTOM_JSON_SCAN_FILES) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(curAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of ents) {
      if (scannedFiles >= MAX_CUSTOM_JSON_SCAN_FILES) break;
      if (ent.name.startsWith('.')) continue;
      const full = path.join(curAbs, ent.name);
      if (isSymlinkPath(full)) continue;
      const relInData = curRel ? `${curRel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (depth < MAX_CUSTOM_JSON_SCAN_DEPTH) {
          walk(full, relInData, depth + 1);
        }
        continue;
      }
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.json')) continue;
      if (depth === 0 && isStandardRpgMakerDataJson(ent.name)) continue;
      scannedFiles += 1;
      try {
        const st = fs.statSync(full);
        if (!st.isFile() || st.size <= 0) continue;
        if (customJsonContainsNonAsciiText(full, st.size)) {
          candidates.push({
            file: joinPosixRel(wsDataDirRel, relInData),
            bytes: st.size,
            _abs: full,
          });
        }
      } catch {
        // ignore unreadable custom json
      }
    }
  };

  walk(dataDirAbs, '', 0);
  candidates.sort((a, b) => b.bytes - a.bytes || a.file.localeCompare(b.file));
  return candidates.slice(0, 5).map((item, idx) => {
    const schemaPreview = idx < 3 ? inspectCustomJsonSchemaPreview(item._abs, item.bytes) : undefined;
    return {
      file: item.file,
      bytes: item.bytes,
      ...(schemaPreview ? { schemaPreview } : {}),
    };
  });
}

function listMapFilesSorted(dataDirAbs: string): string[] {
  if (!safeIsDir(dataDirAbs)) return [];
  try {
    return fs
      .readdirSync(dataDirAbs, { withFileTypes: true })
      .filter((ent) => ent.isFile() && MAP_FILE_RE.test(ent.name))
      .map((ent) => ent.name)
      .sort((a, b) => {
        const ma = MAP_FILE_RE.exec(a);
        const mb = MAP_FILE_RE.exec(b);
        const na = ma ? Number.parseInt(ma[1], 10) : 0;
        const nb = mb ? Number.parseInt(mb[1], 10) : 0;
        if (na !== nb) return na - nb;
        return a.localeCompare(b);
      });
  } catch {
    return [];
  }
}

function scanBundledFontsInDir(gameDir: string, fontsDirRel: string): { all: string[]; woff: string[] } {
  const fontsDirAbs = path.join(gameDir, fontsDirRel);
  if (!safeIsDir(fontsDirAbs)) return { all: [], woff: [] };
  const all: string[] = [];
  const woff: string[] = [];
  try {
    for (const ent of fs.readdirSync(fontsDirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isFile() || !FONT_EXT_RE.test(ent.name)) continue;
      const abs = path.join(fontsDirAbs, ent.name);
      if (isSymlinkPath(abs)) continue;
      const rel = toPosix(path.join(fontsDirRel, ent.name));
      all.push(rel);
      if (/\.woff2?$/i.test(ent.name)) woff.push(rel);
    }
  } catch {
    // ignore unreadable fonts dir
  }
  return { all, woff };
}

function collectNestedNonAsciiStrings(val: unknown, out: string[], depth = 0): void {
  if (depth > 6 || out.length >= 64) return;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return;
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        const parsed = JSON.parse(trimmed);
        collectNestedNonAsciiStrings(parsed, out, depth + 1);
        return;
      } catch {
        // treat as plain string
      }
    }
    if (NON_ASCII_TEXT_RE.test(trimmed)) {
      out.push(trimmed.slice(0, 60));
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      collectNestedNonAsciiStrings(item, out, depth + 1);
      if (out.length >= 64) break;
    }
    return;
  }
  if (val && typeof val === 'object') {
    for (const v of Object.values(val as Record<string, unknown>)) {
      collectNestedNonAsciiStrings(v, out, depth + 1);
      if (out.length >= 64) break;
    }
  }
}

function scanPluginsJsClues(pluginsJsAbs: string): {
  enabledPluginCount: number;
  pluginsWithNonAsciiParams: RpgMakerPluginClueItem[];
} {
  if (!safeIsFile(pluginsJsAbs)) {
    return { enabledPluginCount: 0, pluginsWithNonAsciiParams: [] };
  }
  try {
    const st = fs.statSync(pluginsJsAbs);
    if (st.size > MAX_PLUGINS_JS_BYTES) {
      return { enabledPluginCount: 0, pluginsWithNonAsciiParams: [] };
    }
    const raw = fs.readFileSync(pluginsJsAbs, 'utf8').replace(/^\uFEFF/, '');
    const startIdx = raw.indexOf('[');
    const endIdx = raw.lastIndexOf(']');
    if (startIdx < 0 || endIdx <= startIdx) {
      return { enabledPluginCount: 0, pluginsWithNonAsciiParams: [] };
    }
    const arrText = raw.slice(startIdx, endIdx + 1).replace(/,\s*([\]}])/g, '$1');
    const parsed = JSON.parse(arrText);
    if (!Array.isArray(parsed)) {
      return { enabledPluginCount: 0, pluginsWithNonAsciiParams: [] };
    }
    let enabledPluginCount = 0;
    const pluginsWithNonAsciiParams: RpgMakerPluginClueItem[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if (rec.status !== true) continue;
      enabledPluginCount += 1;
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      if (!name || !rec.parameters || typeof rec.parameters !== 'object') continue;
      const hits: string[] = [];
      collectNestedNonAsciiStrings(rec.parameters, hits);
      if (hits.length > 0) {
        pluginsWithNonAsciiParams.push({
          name,
          nonAsciiParamCount: hits.length,
          samples: Array.from(new Set(hits)).slice(0, 3),
        });
      }
    }
    return { enabledPluginCount, pluginsWithNonAsciiParams };
  } catch {
    return { enabledPluginCount: 0, pluginsWithNonAsciiParams: [] };
  }
}

function scanEventListPluginAndScriptClues(list: unknown): {
  pluginCommands: number;
  pluginCommandNonAscii: number;
  inlineScriptNonAscii: number;
} {
  let pluginCommands = 0;
  let pluginCommandNonAscii = 0;
  let inlineScriptNonAscii = 0;
  if (!Array.isArray(list)) {
    return { pluginCommands, pluginCommandNonAscii, inlineScriptNonAscii };
  }
  for (const rawCmd of list) {
    if (!rawCmd || typeof rawCmd !== 'object') continue;
    const cmd = rawCmd as Record<string, unknown>;
    const code = typeof cmd.code === 'number' ? cmd.code : -1;
    const params = Array.isArray(cmd.parameters) ? cmd.parameters : [];
    if (code === 356 || code === 357) {
      pluginCommands += 1;
      const found: string[] = [];
      collectNestedNonAsciiStrings(params, found);
      if (found.length > 0) pluginCommandNonAscii += 1;
    } else if (code === 355 || code === 655) {
      const line = typeof params[0] === 'string' ? params[0] : '';
      if (line && NON_ASCII_TEXT_RE.test(line)) {
        inlineScriptNonAscii += 1;
      }
    }
  }
  return { pluginCommands, pluginCommandNonAscii, inlineScriptNonAscii };
}

function collectPluginCluesFromDataDir(
  gameDir: string,
  dataDirRel: string,
  jsDirRel: string,
  mapFiles: readonly string[]
): RpgMakerPluginTextClues {
  const pluginsScan = scanPluginsJsClues(path.join(gameDir, jsDirRel, 'plugins.js'));
  let pluginCommandCount = 0;
  let pluginCommandNonAsciiCount = 0;
  let inlineScriptNonAsciiCount = 0;

  const tallyList = (list: unknown) => {
    const r = scanEventListPluginAndScriptClues(list);
    pluginCommandCount += r.pluginCommands;
    pluginCommandNonAsciiCount += r.pluginCommandNonAscii;
    inlineScriptNonAsciiCount += r.inlineScriptNonAscii;
  };

  const dataDirAbs = path.join(gameDir, dataDirRel);
  for (const mf of mapFiles) {
    const mapObj = readJsonSafe(path.join(dataDirAbs, mf));
    if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) continue;
    const events = (mapObj as Record<string, unknown>).events;
    if (!Array.isArray(events)) continue;
    for (const ev of events) {
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
      const pages = (ev as Record<string, unknown>).pages;
      if (!Array.isArray(pages)) continue;
      for (const page of pages) {
        if (!page || typeof page !== 'object' || Array.isArray(page)) continue;
        tallyList((page as Record<string, unknown>).list);
      }
    }
  }

  const ceObj = readJsonSafe(path.join(dataDirAbs, 'CommonEvents.json'));
  if (Array.isArray(ceObj)) {
    for (const ce of ceObj) {
      if (!ce || typeof ce !== 'object' || Array.isArray(ce)) continue;
      tallyList((ce as Record<string, unknown>).list);
    }
  }

  const troopsObj = readJsonSafe(path.join(dataDirAbs, 'Troops.json'));
  if (Array.isArray(troopsObj)) {
    for (const troop of troopsObj) {
      if (!troop || typeof troop !== 'object' || Array.isArray(troop)) continue;
      const pages = (troop as Record<string, unknown>).pages;
      if (!Array.isArray(pages)) continue;
      for (const page of pages) {
        if (!page || typeof page !== 'object' || Array.isArray(page)) continue;
        tallyList((page as Record<string, unknown>).list);
      }
    }
  }

  return {
    enabledPluginCount: pluginsScan.enabledPluginCount,
    pluginsWithNonAsciiParams: pluginsScan.pluginsWithNonAsciiParams,
    pluginCommandCount,
    pluginCommandNonAsciiCount,
    inlineScriptNonAsciiCount,
  };
}

const MAX_GAME_ROOT_BFS_DEPTH = 3;
const MAX_GAME_ROOT_BFS_DIRS = 512;
const GAME_ROOT_BFS_SKIP_DIRS = new Set([
  '.papercup',
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '__pycache__',
  '__macosx',
  'backup',
  'backups',
  '.papercup_backup',
  'papercup_backup',
  'patch',
  'release',
  'unpacked',
  'build',
  'work',
  'results',
  'tmp',
  '_distill',
]);

const RPGMV_ENC_HEADER = Buffer.from('5250474d560000000003010000000000', 'hex');
const MAX_ENCRYPTED_IMAGE_FILES = 2000;
const MAX_ENCRYPTED_IMAGE_BYTES = 32 * 1024 * 1024;

function joinPosixRel(prefix: string, rel: string): string {
  const cleanPrefix = toPosix(prefix).replace(/^\/+|\/+$/g, '');
  const cleanRel = toPosix(rel).replace(/^\/+|\/+$/g, '');
  if (!cleanPrefix || cleanPrefix === '.') {
    return cleanRel || '.';
  }
  if (!cleanRel || cleanRel === '.') {
    return cleanPrefix;
  }
  return `${cleanPrefix}/${cleanRel}`;
}

function listBfsChildDirs(workspaceRoot: string, relDir: string): string[] {
  const absDir = relDir === '.' ? workspaceRoot : path.join(workspaceRoot, ...relDir.split('/'));
  if (!safeIsDir(absDir)) return [];
  try {
    const ents = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const out: string[] = [];
    for (const ent of ents) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith('.')) continue;
      if (GAME_ROOT_BFS_SKIP_DIRS.has(ent.name.toLowerCase())) continue;
      const childAbs = path.join(absDir, ent.name);
      if (isSymlinkPath(childAbs)) continue;
      out.push(joinPosixRel(relDir, ent.name));
    }
    return out;
  } catch {
    return [];
  }
}

function detectRpgMakerProjectAtDir(
  workspaceRoot: string,
  gameRootRel: string,
  options: { scanPluginClues?: boolean } = {}
): RpgMakerDetectionResult | null {
  const gameDirAbs = gameRootRel === '.' ? workspaceRoot : path.join(workspaceRoot, ...gameRootRel.split('/'));
  if (!safeIsDir(gameDirAbs)) return null;

  const candidates: Array<{
    contentRootRel: string;
    dataDirRel: string;
    jsDirRel: string;
    fontsDirRel: string;
  }> = [
    { contentRootRel: 'www', dataDirRel: 'www/data', jsDirRel: 'www/js', fontsDirRel: 'www/fonts' },
    { contentRootRel: '.', dataDirRel: 'data', jsDirRel: 'js', fontsDirRel: 'fonts' },
  ];

  for (const cand of candidates) {
    const localSysRel = toPosix(path.join(cand.dataDirRel, 'System.json'));
    const sysAbs = path.join(gameDirAbs, localSysRel);
    const sysRaw = readJsonSafe(sysAbs);
    if (!sysRaw || typeof sysRaw !== 'object' || Array.isArray(sysRaw)) continue;
    const sys = sysRaw as Record<string, unknown>;

    // Validate canonical RPG Maker System.json schema markers
    const hasTerms = Boolean(sys.terms && typeof sys.terms === 'object' && !Array.isArray(sys.terms));
    const hasStartMap = typeof sys.startMapId === 'number';
    const hasGameTitle = typeof sys.gameTitle === 'string';
    if (!hasTerms && !hasStartMap) continue;
    if (!hasTerms && !hasGameTitle) continue;

    const hasRmmzCore = safeIsFile(path.join(gameDirAbs, cand.jsDirRel, 'rmmz_core.js'));
    const hasRpgCore = safeIsFile(path.join(gameDirAbs, cand.jsDirRel, 'rpg_core.js'));
    const hasPluginsJs = safeIsFile(path.join(gameDirAbs, cand.jsDirRel, 'plugins.js'));
    const hasIndexHtml = safeIsFile(
      cand.contentRootRel === '.'
        ? path.join(gameDirAbs, 'index.html')
        : path.join(gameDirAbs, cand.contentRootRel, 'index.html')
    );
    const hasPackageJson = safeIsFile(path.join(gameDirAbs, 'package.json'));
    const hasMapInfos = safeIsFile(path.join(gameDirAbs, cand.dataDirRel, 'MapInfos.json'));

    // Require at least one structural RPG Maker corroboration alongside System.json
    if (!hasRmmzCore && !hasRpgCore && !hasPluginsJs && !hasIndexHtml && !hasPackageJson && !hasMapInfos) {
      continue;
    }

    const advanced =
      sys.advanced && typeof sys.advanced === 'object' && !Array.isArray(sys.advanced)
        ? (sys.advanced as Record<string, unknown>)
        : null;
    const variant: RpgMakerVariant = hasRmmzCore || Boolean(advanced) ? 'mz' : 'mv';
    const engine = variant === 'mz' ? RPGMAKER_MZ_ENGINE : RPGMAKER_MV_ENGINE;
    const displayName = variant === 'mz' ? 'RPG Maker MZ' : 'RPG Maker MV';

    const wsContentRootRel = joinPosixRel(gameRootRel, cand.contentRootRel);
    const wsDataDirRel = joinPosixRel(gameRootRel, cand.dataDirRel);
    const wsJsDirRel = joinPosixRel(gameRootRel, cand.jsDirRel);
    const wsFontsDirRel = joinPosixRel(gameRootRel, cand.fontsDirRel);
    const wsSysRel = joinPosixRel(gameRootRel, localSysRel);

    const dataDirAbs = path.join(workspaceRoot, ...wsDataDirRel.split('/'));
    const mapFiles = listMapFilesSorted(dataDirAbs);
    const bundledFonts = scanBundledFontsInDir(workspaceRoot, wsFontsDirRel);
    const uncoveredCustomJson = scanUncoveredCustomJsonInDataDir(workspaceRoot, wsDataDirRel);

    let mainFontFilename: string | null = null;
    let fallbackFonts: string | null = null;
    if (variant === 'mz' && advanced) {
      if (typeof advanced.mainFontFilename === 'string' && advanced.mainFontFilename.trim()) {
        mainFontFilename = advanced.mainFontFilename.trim();
      }
      if (typeof advanced.fallbackFonts === 'string' && advanced.fallbackFonts.trim()) {
        fallbackFonts = advanced.fallbackFonts.trim();
      }
    } else {
      mainFontFilename = parseGameFontCssFilename(path.join(workspaceRoot, ...wsFontsDirRel.split('/'), 'gamefont.css'));
    }

    const pluginClues =
      options.scanPluginClues === false
        ? {
            enabledPluginCount: 0,
            pluginsWithNonAsciiParams: [],
            pluginCommandCount: 0,
            pluginCommandNonAsciiCount: 0,
            inlineScriptNonAsciiCount: 0,
          }
        : collectPluginCluesFromDataDir(workspaceRoot, wsDataDirRel, wsJsDirRel, mapFiles);

    const localExe = resolveDefaultExe(gameDirAbs);
    const wsExe = localExe ? joinPosixRel(gameRootRel, localExe) : null;

    return {
      engine,
      variant,
      displayName,
      gameRootRel,
      contentRootRel: wsContentRootRel,
      dataDirRel: wsDataDirRel,
      jsDirRel: wsJsDirRel,
      fontsDirRel: wsFontsDirRel,
      systemJsonRel: wsSysRel,
      gameTitle: typeof sys.gameTitle === 'string' ? sys.gameTitle : '',
      startMapId: typeof sys.startMapId === 'number' && Number.isInteger(sys.startMapId) ? sys.startMapId : null,
      mapFileCount: mapFiles.length,
      hasEncryptedImages: Boolean(sys.hasEncryptedImages === true),
      hasEncryptedAudio: Boolean(sys.hasEncryptedAudio === true),
      hasEncryptionKey: typeof sys.encryptionKey === 'string' && sys.encryptionKey.trim().length > 0,
      mainFontFilename,
      fallbackFonts,
      bundledFontFiles: bundledFonts.all,
      woffFontFiles: bundledFonts.woff,
      defaultExe: wsExe,
      pluginClues,
      uncoveredCustomJson,
    };
  }

  return null;
}

/**
 * Structurally detects an RPG Maker MV or MZ project in `gameDir` using bounded
 * shallowest-first BFS (depth 0 -> 3, skipping hidden/internal/symlink directories).
 * Throws `RpgMakerAmbiguousRootError` if multiple game roots exist at the same shallowest depth.
 */
export function detectRpgMakerProject(
  gameDir: string,
  options: { scanPluginClues?: boolean } = {}
): RpgMakerDetectionResult | null {
  const root = realpathSafe(gameDir);
  if (!safeIsDir(root)) return null;

  let currentLevel: string[] = ['.'];
  let visitedDirs = 0;

  for (let depth = 0; depth <= MAX_GAME_ROOT_BFS_DEPTH && currentLevel.length > 0; depth++) {
    const matches: RpgMakerDetectionResult[] = [];
    const nextLevel: string[] = [];

    for (const relDir of currentLevel) {
      if (visitedDirs >= MAX_GAME_ROOT_BFS_DIRS) break;
      visitedDirs += 1;
      const hit = detectRpgMakerProjectAtDir(root, relDir, options);
      if (hit) {
        matches.push(hit);
      } else if (depth < MAX_GAME_ROOT_BFS_DEPTH) {
        nextLevel.push(...listBfsChildDirs(root, relDir));
      }
    }

    if (matches.length === 1) {
      return matches[0];
    }
    if (matches.length > 1) {
      throw new RpgMakerAmbiguousRootError(matches.map((m) => m.gameRootRel));
    }
    currentLevel = nextLevel;
  }

  return null;
}

function detectPackedRpgMakerHintAtDir(workspaceRoot: string, gameRootRel: string): PackedRpgMakerHint | null {
  const gameDirAbs = gameRootRel === '.' ? workspaceRoot : path.join(workspaceRoot, ...gameRootRel.split('/'));
  if (!safeIsDir(gameDirAbs)) return null;

  const evidence: string[] = [];
  const nwMarkers = ['nw.dll', 'nw_elf.dll', 'nw_100_percent.pak', 'icudtl.dat', 'nw.exe'];
  for (const marker of nwMarkers) {
    if (safeIsFile(path.join(gameDirAbs, marker))) {
      evidence.push(joinPosixRel(gameRootRel, marker));
    }
  }
  const pkgRaw = readJsonSafe(path.join(gameDirAbs, 'package.json'), 512 * 1024);
  if (pkgRaw && typeof pkgRaw === 'object' && !Array.isArray(pkgRaw)) {
    const pkg = pkgRaw as Record<string, unknown>;
    const mainField = typeof pkg.main === 'string' ? pkg.main.trim().toLowerCase() : '';
    if (mainField === 'www/index.html' || mainField === 'index.html') {
      evidence.push(`${joinPosixRel(gameRootRel, 'package.json')}(main=${pkg.main})`);
    }
  }
  if (safeIsFile(path.join(gameDirAbs, 'Game.exe'))) {
    evidence.push(joinPosixRel(gameRootRel, 'Game.exe'));
  }

  const hasNw = evidence.some((e) => /(?:^|\/)(?:nw|icudtl\.dat)/i.test(e));
  const hasRpgmPkg = evidence.some((e) => e.includes('package.json('));
  if (!hasNw && !hasRpgmPkg) return null;
  if (evidence.length < 2) return null;

  return {
    detected: true,
    gameRootRel,
    evidence,
    reason:
      '检测到 NW.js / RPG Maker 运行时特征，但磁盘上缺少明文 data/System.json 或 www/data/System.json（可能使用 Enigma Virtual Box 单 EXE 封包或自定义资源加密）；请先通过逆向工具解包或动态定位虚拟文件系统后再处理。',
  };
}

/**
 * Detects packed / single-EXE NW.js RPG Maker layouts where `data/System.json` is not exposed on disk
 * (e.g. Enigma Virtual Box or custom virtual filesystem wrapper), using bounded BFS (depth 0 -> 3).
 */
export function detectPackedRpgMakerHint(gameDir: string): PackedRpgMakerHint | null {
  const root = realpathSafe(gameDir);
  if (!safeIsDir(root)) return null;
  try {
    if (detectRpgMakerProject(root, { scanPluginClues: false })) return null;
  } catch (err) {
    if (err instanceof RpgMakerAmbiguousRootError) return null;
    throw err;
  }

  let currentLevel: string[] = ['.'];
  let visitedDirs = 0;

  for (let depth = 0; depth <= MAX_GAME_ROOT_BFS_DEPTH && currentLevel.length > 0; depth++) {
    const nextLevel: string[] = [];
    for (const relDir of currentLevel) {
      if (visitedDirs >= MAX_GAME_ROOT_BFS_DIRS) break;
      visitedDirs += 1;
      const hint = detectPackedRpgMakerHintAtDir(root, relDir);
      if (hint) return hint;
      if (depth < MAX_GAME_ROOT_BFS_DEPTH) {
        nextLevel.push(...listBfsChildDirs(root, relDir));
      }
    }
    currentLevel = nextLevel;
  }

  return null;
}

function parseRpgMakerEncryptionKey(encryptionKeyHex: string): Buffer {
  const cleaned = String(encryptionKeyHex ?? '').trim();
  if (!/^[0-9a-fA-F]{32}$/.test(cleaned)) {
    throw new Error('RPG Maker encryptionKey 格式无效（需要 32 位十六进制字符串）。');
  }
  return Buffer.from(cleaned, 'hex');
}

export function isRpgMakerEncryptedImageName(name: string): boolean {
  const lower = String(name ?? '').toLowerCase();
  return lower.endsWith('.rpgmvp') || lower.endsWith('.png_');
}

/**
 * Pure-Node standard RPG Maker MV (`.rpgmvp`) / MZ (`.png_`) 16-byte XOR header decryptor.
 * Never embeds key bytes into errors or logs.
 */
export function decryptRpgMakerAssetBuffer(encryptedBuf: Buffer, encryptionKeyHex: string): Buffer {
  const key = parseRpgMakerEncryptionKey(encryptionKeyHex);
  if (encryptedBuf.length < 32) {
    throw new Error(`RPG Maker 加密资源体积过小（${encryptedBuf.length} B < 32 B）。`);
  }
  if (!encryptedBuf.subarray(0, 16).equals(RPGMV_ENC_HEADER)) {
    throw new Error('RPG Maker 加密资源头签名不匹配（非标准 RPGMV 16 字节头）。');
  }
  const out = Buffer.from(encryptedBuf.subarray(16));
  for (let i = 0; i < 16; i++) {
    out[i] = out[i] ^ key[i];
  }
  return out;
}

/**
 * Pure-Node standard RPG Maker MV (`.rpgmvp`) / MZ (`.png_`) 16-byte XOR header encryptor.
 * Never embeds key bytes into errors or logs.
 */
export function encryptRpgMakerAssetBuffer(plainBuf: Buffer, encryptionKeyHex: string): Buffer {
  const key = parseRpgMakerEncryptionKey(encryptionKeyHex);
  if (plainBuf.length < 16) {
    throw new Error(`待加密资源体积过小（${plainBuf.length} B < 16 B）。`);
  }
  const out = Buffer.allocUnsafe(16 + plainBuf.length);
  RPGMV_ENC_HEADER.copy(out, 0);
  plainBuf.copy(out, 16);
  for (let i = 0; i < 16; i++) {
    out[16 + i] = out[16 + i] ^ key[i];
  }
  return out;
}

function readRpgMakerEncryptionKeyFromSystemJson(workspaceRoot: string, systemJsonRel: string): string | null {
  const sysAbs = path.join(workspaceRoot, ...systemJsonRel.split('/'));
  const sysRaw = readJsonSafe(sysAbs);
  if (!sysRaw || typeof sysRaw !== 'object' || Array.isArray(sysRaw)) return null;
  const rawKey = (sysRaw as Record<string, unknown>).encryptionKey;
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  return /^[0-9a-fA-F]{32}$/.test(trimmed) ? trimmed : null;
}

function buildRpgMakerImgCandidateRels(
  cleanInstall: string,
  contentRootRel: string,
  imgPrefixRel: string
): string[] {
  const candidates: string[] = [];
  const pushUnique = (rel: string) => {
    const normalized = toPosix(rel).replace(/^\/+/, '');
    if (!normalized) return;
    try {
      staysInside('.', normalized);
    } catch {
      return;
    }
    if (!candidates.some((c) => c.toLowerCase() === normalized.toLowerCase())) {
      candidates.push(normalized);
    }
  };

  pushUnique(cleanInstall);
  const lowerClean = cleanInstall.toLowerCase();
  const lowerImgPrefix = imgPrefixRel.toLowerCase();
  if (lowerImgPrefix && !lowerClean.startsWith(`${lowerImgPrefix}/`)) {
    let stripped = cleanInstall.replace(/^img\//i, '');
    if (lowerImgPrefix.endsWith('/www/img') && /^www\/img\//i.test(stripped)) {
      stripped = stripped.replace(/^www\/img\//i, '');
    }
    pushUnique(joinPosixRel(imgPrefixRel, stripped));
  }
  if (contentRootRel && !lowerClean.startsWith(`${contentRootRel.toLowerCase()}/`)) {
    pushUnique(joinPosixRel(contentRootRel, cleanInstall));
  }
  return candidates;
}

/**
 * Shared RPG Maker MV/MZ localized UI asset merger used by both built-in `buildRpgMakerPatchBundle`
 * and v2/composed adapters (`adapter.ts`):
 * - Resolves `<contentRootRel>/img/...` prefixes without duplicating leading `img/` segments.
 * - Transparently re-encrypts `.png` -> `.rpgmvp`/`.png_` when the target project uses encrypted images.
 * - Deduplicates against already-emitted plaintext OR encrypted `.rpgmvp`/`.png_` artifacts so a
 *   duplicate plaintext `.png` is never written alongside an adapter-emitted encrypted image.
 */
export function mergeRpgMakerLocalizedUiAssets(
  workspace: string,
  patchDir: string,
  existingArtifacts: readonly PatchArtifactEntry[],
  options: {
    gameDir?: string;
    detection?: RpgMakerDetectionResult | null;
  } = {}
): PatchArtifactEntry[] {
  const ws = realpathSafe(workspace);
  const gameDir = options.gameDir ? realpathSafe(path.resolve(ws, options.gameDir)) : ws;
  const detection =
    options.detection !== undefined
      ? options.detection
      : detectRpgMakerProject(gameDir, { scanPluginClues: false });
  if (!detection) {
    return mergeLocalizedUiAssetsIntoPatchDir(ws, patchDir, existingArtifacts);
  }

  const uiManifest = loadUiLocalizeManifest(ws);
  if (!uiManifest.entries.length) return [];

  const encKeyHex = detection.hasEncryptedImages
    ? readRpgMakerEncryptionKeyFromSystemJson(gameDir, detection.systemJsonRel)
    : null;
  const primaryEncExt = detection.variant === 'mz' ? '.png_' : '.rpgmvp';
  const altEncExt = detection.variant === 'mz' ? '.rpgmvp' : '.png_';
  const imgPrefixRel = joinPosixRel(detection.contentRootRel, 'img');
  const existingKeys = new Set(
    existingArtifacts.map((a) => toPosix(a.install_rel).replace(/^\/+/, '').toLowerCase())
  );
  const added: PatchArtifactEntry[] = [];

  for (const entry of uiManifest.entries) {
    const cleanInstall = toPosix(entry.install_rel).replace(/^\/+/, '');
    if (!cleanInstall) continue;
    try {
      staysInside('.', cleanInstall);
    } catch {
      continue;
    }

    const srcFile = resolveLocalizedUiAssetFile(ws, entry);
    if (!srcFile) continue;

    const candidateBases = buildRpgMakerImgCandidateRels(
      cleanInstall,
      detection.contentRootRel,
      imgPrefixRel
    );

    let alreadyEmitted = false;
    for (const base of candidateBases) {
      if (existingKeys.has(base.toLowerCase())) {
        alreadyEmitted = true;
        break;
      }
      if (base.toLowerCase().endsWith('.png')) {
        for (const ext of [primaryEncExt, altEncExt]) {
          if (existingKeys.has(base.replace(/\.png$/i, ext).toLowerCase())) {
            alreadyEmitted = true;
            break;
          }
        }
        if (alreadyEmitted) break;
      }
    }
    if (alreadyEmitted) continue;

    if (encKeyHex && cleanInstall.toLowerCase().endsWith('.png')) {
      let matchedEncInstallRel: string | null = null;
      for (const base of candidateBases) {
        for (const ext of [primaryEncExt, altEncExt]) {
          const cand = base.replace(/\.png$/i, ext);
          if (safeIsFile(path.join(gameDir, ...cand.split('/')))) {
            matchedEncInstallRel = cand;
            break;
          }
        }
        if (matchedEncInstallRel) break;
      }
      if (matchedEncInstallRel) {
        const encKey = matchedEncInstallRel.toLowerCase();
        if (existingKeys.has(encKey)) continue;
        const encPatchRel = `files/${matchedEncInstallRel}`;
        const encPatchAbs = staysInside(patchDir, encPatchRel);
        if (isSymlinkPath(encPatchAbs)) continue;
        const plainBuf = fs.readFileSync(srcFile);
        const encBuf = encryptRpgMakerAssetBuffer(plainBuf, encKeyHex);
        atomicWriteFile(encPatchAbs, encBuf);
        existingKeys.add(encKey);
        added.push({
          kind: 'ui_asset',
          patch_rel: encPatchRel,
          install_rel: matchedEncInstallRel,
          action: 'replace',
          sha256: sha256Hex(encBuf),
          bytes: encBuf.length,
        });
        continue;
      }
    }

    let resolvedPlainInstallRel: string | null = null;
    for (const base of candidateBases) {
      if (safeIsFile(path.join(gameDir, ...base.split('/')))) {
        resolvedPlainInstallRel = base;
        break;
      }
    }
    const targetInstallRel = resolvedPlainInstallRel ?? cleanInstall;
    const targetKey = targetInstallRel.toLowerCase();
    if (existingKeys.has(targetKey)) continue;

    const patchRel = `files/${targetInstallRel}`;
    const dstAbs = staysInside(patchDir, patchRel);
    if (isSymlinkPath(dstAbs)) continue;
    const buf = fs.readFileSync(srcFile);
    atomicWriteFile(dstAbs, buf);
    existingKeys.add(targetKey);
    added.push({
      kind: 'ui_asset',
      patch_rel: patchRel,
      install_rel: targetInstallRel,
      action: resolvedPlainInstallRel ? 'replace' : 'add',
      sha256: sha256Hex(buf),
      bytes: buf.length,
    });
  }

  return added;
}

/**
 * Transparently decrypts RPG Maker MV (`.rpgmvp`) / MZ (`.png_`) image assets under `<contentRoot>/img/`
 * into `outDir` as standard `.png` files preserving workspace-relative layout for `vn-ui-localize`.
 */
export function unpackRpgMakerEncryptedUiImages(
  workspace: string,
  outDir: string
): UnpackRpgMakerEncryptedImagesResult {
  const ws = realpathSafe(workspace);
  const detection = detectRpgMakerProject(ws, { scanPluginClues: false });
  if (!detection) {
    throw new Error('未在当前工作区检测到 RPG Maker MV/MZ 工程，无法解密加密图片资源。');
  }
  if (!detection.hasEncryptedImages) {
    throw new Error('当前 RPG Maker 工程未启用图片加密（hasEncryptedImages=false），img/ 目录已为明文 PNG，无需解密。');
  }
  const keyHex = readRpgMakerEncryptionKeyFromSystemJson(ws, detection.systemJsonRel);
  if (!keyHex) {
    throw new Error('System.json 中缺少有效的 32 位十六进制 encryptionKey，无法自动解密 .rpgmvp/.png_ 图片。');
  }

  const imgRootRel = joinPosixRel(detection.contentRootRel, 'img');
  const imgRootAbs = path.join(ws, ...imgRootRel.split('/'));
  if (!safeIsDir(imgRootAbs)) {
    throw new Error(`未找到 RPG Maker 图片目录：${imgRootRel}`);
  }
  if (isSymlinkPath(outDir)) {
    throw new Error(`解包目标目录不能是符号链接：${outDir}`);
  }
  fs.mkdirSync(outDir, { recursive: true });

  const files: string[] = [];
  let skippedCount = 0;

  const walk = (curAbs: string, curRel: string) => {
    if (files.length >= MAX_ENCRYPTED_IMAGE_FILES) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(curAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of ents) {
      if (files.length >= MAX_ENCRYPTED_IMAGE_FILES) break;
      if (ent.name.startsWith('.')) continue;
      const full = path.join(curAbs, ent.name);
      if (isSymlinkPath(full)) continue;
      const rel = joinPosixRel(curRel, ent.name);
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile() && isRpgMakerEncryptedImageName(ent.name)) {
        try {
          const st = fs.statSync(full);
          if (st.size < 32 || st.size > MAX_ENCRYPTED_IMAGE_BYTES) {
            skippedCount += 1;
            continue;
          }
          const rawBuf = fs.readFileSync(full);
          const plainBuf = decryptRpgMakerAssetBuffer(rawBuf, keyHex);
          const pngRel = rel.replace(/\.(?:rpgmvp|png_)$/i, '.png');
          const outAbs = staysInside(outDir, pngRel);
          atomicWriteFile(outAbs, plainBuf);
          files.push(pngRel);
        } catch {
          skippedCount += 1;
        }
      }
    }
  };

  walk(imgRootAbs, imgRootRel);

  return {
    unpackedDir: realpathSafe(outDir),
    unpackedCount: files.length,
    skippedCount,
    files,
    variant: detection.variant,
    gameRootRel: detection.gameRootRel,
  };
}

function collectEventTargetsFromGameDir(
  root: string,
  detection: RpgMakerDetectionResult
): {
  targets: EventListTarget[];
  mapObjects: Map<string, Record<string, unknown>>;
  commonEventsObj: unknown[] | null;
  troopsObj: unknown[] | null;
} {
  const dataDirAbs = path.join(root, detection.dataDirRel);
  const targets: EventListTarget[] = [];
  const mapObjects = new Map<string, Record<string, unknown>>();

  for (const mf of listMapFilesSorted(dataDirAbs)) {
    const rel = toPosix(path.join(detection.dataDirRel, mf));
    const parsed = readJsonSafe(path.join(dataDirAbs, mf));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const mapObj = parsed as Record<string, unknown>;
    mapObjects.set(rel, mapObj);
    const mapStem = path.basename(mf, '.json');
    const events = mapObj.events;
    if (!Array.isArray(events)) continue;
    for (let evIdx = 0; evIdx < events.length; evIdx++) {
      const ev = events[evIdx];
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
      const evRec = ev as Record<string, unknown>;
      const evId = typeof evRec.id === 'number' && Number.isInteger(evRec.id) ? evRec.id : evIdx;
      const pages = evRec.pages;
      if (!Array.isArray(pages)) continue;
      for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
        const page = pages[pageIdx];
        if (!page || typeof page !== 'object' || Array.isArray(page)) continue;
        const list = (page as Record<string, unknown>).list;
        if (!Array.isArray(list)) continue;
        targets.push({
          containerType: 'map',
          fileRel: rel,
          prefix: `e${evId}.p${pageIdx}`,
          scene: `${mapStem}:e${evId}:p${pageIdx}`,
          list: list as RpgMakerEventCommand[],
        });
      }
    }
  }

  const ceRel = toPosix(path.join(detection.dataDirRel, 'CommonEvents.json'));
  const ceParsed = readJsonSafe(path.join(dataDirAbs, 'CommonEvents.json'));
  const commonEventsObj = Array.isArray(ceParsed) ? ceParsed : null;
  if (commonEventsObj) {
    for (let ceIdx = 0; ceIdx < commonEventsObj.length; ceIdx++) {
      const ce = commonEventsObj[ceIdx];
      if (!ce || typeof ce !== 'object' || Array.isArray(ce)) continue;
      const ceRec = ce as Record<string, unknown>;
      const ceId = typeof ceRec.id === 'number' && Number.isInteger(ceRec.id) ? ceRec.id : ceIdx;
      const list = ceRec.list;
      if (!Array.isArray(list)) continue;
      targets.push({
        containerType: 'common',
        fileRel: ceRel,
        prefix: `ce${ceId}`,
        scene: `CommonEvents:ce${ceId}`,
        list: list as RpgMakerEventCommand[],
      });
    }
  }

  const troopsRel = toPosix(path.join(detection.dataDirRel, 'Troops.json'));
  const troopsParsed = readJsonSafe(path.join(dataDirAbs, 'Troops.json'));
  const troopsObj = Array.isArray(troopsParsed) ? troopsParsed : null;
  if (troopsObj) {
    for (let tIdx = 0; tIdx < troopsObj.length; tIdx++) {
      const troop = troopsObj[tIdx];
      if (!troop || typeof troop !== 'object' || Array.isArray(troop)) continue;
      const troopRec = troop as Record<string, unknown>;
      const troopId = typeof troopRec.id === 'number' && Number.isInteger(troopRec.id) ? troopRec.id : tIdx;
      const pages = troopRec.pages;
      if (!Array.isArray(pages)) continue;
      for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
        const page = pages[pageIdx];
        if (!page || typeof page !== 'object' || Array.isArray(page)) continue;
        const list = (page as Record<string, unknown>).list;
        if (!Array.isArray(list)) continue;
        targets.push({
          containerType: 'troop',
          fileRel: troopsRel,
          prefix: `t${troopId}.p${pageIdx}`,
          scene: `Troops:t${troopId}:p${pageIdx}`,
          list: list as RpgMakerEventCommand[],
        });
      }
    }
  }

  return { targets, mapObjects, commonEventsObj, troopsObj };
}

/**
 * Extracts deterministic scenario & UI corpus rows from an RPG Maker MV/MZ game directory.
 */
export function extractRpgMakerCorpus(gameDir: string): RpgMakerExtractResult {
  const root = realpathSafe(gameDir);
  const detection = detectRpgMakerProject(root);
  if (!detection) {
    throw new Error(`未在目录中检测到有效的 RPG Maker MV/MZ 工程（缺少 data/System.json 或 www/data/System.json）：${gameDir}`);
  }

  const rows: RpgMakerCorpusRow[] = [];
  const warnings: string[] = [];
  const lineCounters = new Map<string, number>();
  const nextLine = (fileRel: string): number => {
    const n = (lineCounters.get(fileRel) ?? 0) + 1;
    lineCounters.set(fileRel, n);
    return n;
  };

  const uniqueSpeakers = new Map<string, { index: number; firstFile: string; scene: string }>();
  const registerSpeaker = (name: string, fileRel: string, scene: string): string => {
    const trimmed = name.trim();
    if (!isHumanReadableSpeaker(trimmed)) return '';
    if (!uniqueSpeakers.has(trimmed)) {
      uniqueSpeakers.set(trimmed, {
        index: uniqueSpeakers.size,
        firstFile: fileRel,
        scene,
      });
    }
    return trimmed;
  };

  const pushRow = (
    track: TrackName,
    id: string,
    fileRel: string,
    scene: string,
    speaker: string,
    kind: TextLine['kind'],
    rawSource: string
  ) => {
    const source = escapeCorpusText(rawSource);
    if (!source.trim()) return;
    rows.push({
      id,
      file: fileRel,
      line: nextLine(fileRel),
      scene,
      speaker,
      kind,
      source,
      track,
    });
  };

  const { targets, mapObjects } = collectEventTargetsFromGameDir(root, detection);

  // 1) Map displayName (UI)
  for (const [mapRel, mapObj] of mapObjects.entries()) {
    const displayName = typeof mapObj.displayName === 'string' ? mapObj.displayName : '';
    if (displayName.trim()) {
      const mapStem = path.basename(mapRel, '.json');
      pushRow('ui', `${mapRel}#displayName`, mapRel, mapStem, '', 'system', displayName);
    }
  }

  // 2) Event lists (Maps, CommonEvents, Troops)
  for (const target of targets) {
    const { fileRel, prefix, scene, list } = target;
    let i = 0;
    while (i < list.length) {
      const cmd = list[i];
      if (!cmd || typeof cmd !== 'object') {
        i += 1;
        continue;
      }
      const code = typeof cmd.code === 'number' ? cmd.code : -1;
      const params = Array.isArray(cmd.parameters) ? cmd.parameters : [];

      if (code === 101) {
        const mzSpeakerRaw = typeof params[4] === 'string' ? params[4] : '';
        let j = i + 1;
        const lines401: string[] = [];
        while (j < list.length && list[j]?.code === 401) {
          const p0 = Array.isArray(list[j].parameters) ? list[j].parameters[0] : '';
          lines401.push(typeof p0 === 'string' ? p0 : String(p0 ?? ''));
          j += 1;
        }
        if (lines401.length > 0) {
          let speaker = '';
          if (mzSpeakerRaw.trim()) {
            speaker = registerSpeaker(mzSpeakerRaw, fileRel, scene);
          } else {
            const mvTag = parseMvInlineNameTag(lines401[0]);
            if (mvTag) {
              speaker = registerSpeaker(mvTag.name, fileRel, scene);
              lines401[0] = mvTag.rest;
            }
          }
          const merged = lines401.map((l) => escapeCorpusText(l)).join('\\n');
          if (merged.trim()) {
            rows.push({
              id: `${fileRel}#${prefix}.c${i}.msg`,
              file: fileRel,
              line: nextLine(fileRel),
              scene,
              speaker,
              kind: 'say',
              source: merged,
              track: 'scenario',
            });
          }
        } else if (mzSpeakerRaw.trim()) {
          registerSpeaker(mzSpeakerRaw, fileRel, scene);
        }
        i = j;
        continue;
      }

      if (code === 401) {
        let j = i;
        const lines401: string[] = [];
        while (j < list.length && list[j]?.code === 401) {
          const p0 = Array.isArray(list[j].parameters) ? list[j].parameters[0] : '';
          lines401.push(typeof p0 === 'string' ? p0 : String(p0 ?? ''));
          j += 1;
        }
        let speaker = '';
        if (lines401.length > 0) {
          const mvTag = parseMvInlineNameTag(lines401[0]);
          if (mvTag) {
            speaker = registerSpeaker(mvTag.name, fileRel, scene);
            lines401[0] = mvTag.rest;
          }
        }
        const merged = lines401.map((l) => escapeCorpusText(l)).join('\\n');
        if (merged.trim()) {
          rows.push({
            id: `${fileRel}#${prefix}.c${i}.msg401`,
            file: fileRel,
            line: nextLine(fileRel),
            scene,
            speaker,
            kind: 'say',
            source: merged,
            track: 'scenario',
          });
        }
        i = j;
        continue;
      }

      if (code === 102) {
        const choices = Array.isArray(params[0]) ? params[0] : [];
        for (let ci = 0; ci < choices.length; ci++) {
          const ch = choices[ci];
          if (typeof ch === 'string' && ch.trim()) {
            pushRow('scenario', `${fileRel}#${prefix}.c${i}.choice.${ci}`, fileRel, scene, '', 'choice', ch);
          }
        }
        i += 1;
        continue;
      }

      if (code === 105) {
        let j = i + 1;
        const lines405: string[] = [];
        while (j < list.length && list[j]?.code === 405) {
          const p0 = Array.isArray(list[j].parameters) ? list[j].parameters[0] : '';
          lines405.push(typeof p0 === 'string' ? p0 : String(p0 ?? ''));
          j += 1;
        }
        const merged = lines405.map((l) => escapeCorpusText(l)).join('\\n');
        if (merged.trim()) {
          rows.push({
            id: `${fileRel}#${prefix}.c${i}.scroll`,
            file: fileRel,
            line: nextLine(fileRel),
            scene,
            speaker: '',
            kind: 'say',
            source: merged,
            track: 'scenario',
          });
        }
        i = j;
        continue;
      }

      if (code === 320 || code === 324 || code === 325) {
        const val = typeof params[1] === 'string' ? params[1] : '';
        if (val.trim()) {
          const kind: TextLine['kind'] = code === 320 ? 'name' : 'system';
          pushRow('ui', `${fileRel}#${prefix}.c${i}.cmd${code}`, fileRel, scene, '', kind, val);
        }
        i += 1;
        continue;
      }

      i += 1;
    }
  }

  // 3) Deduplicated speaker names (MZ 101[4] & MV inline \n<Name>)
  for (const [speakerText, info] of uniqueSpeakers.entries()) {
    pushRow(
      'ui',
      `${info.firstFile}#spk.${info.index}`,
      info.firstFile,
      info.scene,
      '',
      'name',
      speakerText
    );
  }

  // 4) System.json (UI — strictly visible fields only)
  const dataDirAbs = path.join(root, detection.dataDirRel);
  const sysRel = detection.systemJsonRel;
  const sysRaw = readJsonSafe(path.join(root, sysRel));
  if (sysRaw && typeof sysRaw === 'object' && !Array.isArray(sysRaw)) {
    const sys = sysRaw as Record<string, unknown>;
    if (typeof sys.gameTitle === 'string' && sys.gameTitle.trim()) {
      pushRow('ui', `${sysRel}#gameTitle`, sysRel, 'System', '', 'system', sys.gameTitle);
    }
    if (typeof sys.currencyUnit === 'string' && sys.currencyUnit.trim()) {
      pushRow('ui', `${sysRel}#currencyUnit`, sysRel, 'System', '', 'system', sys.currencyUnit);
    }
    const terms =
      sys.terms && typeof sys.terms === 'object' && !Array.isArray(sys.terms)
        ? (sys.terms as Record<string, unknown>)
        : null;
    if (terms) {
      for (const arrayKey of ['basic', 'commands', 'params'] as const) {
        const arr = terms[arrayKey];
        if (!Array.isArray(arr)) continue;
        for (let idx = 0; idx < arr.length; idx++) {
          const v = arr[idx];
          if (typeof v === 'string' && v.trim()) {
            pushRow('ui', `${sysRel}#terms.${arrayKey}.${idx}`, sysRel, `System.terms.${arrayKey}`, '', 'menu', v);
          }
        }
      }
      const messages =
        terms.messages && typeof terms.messages === 'object' && !Array.isArray(terms.messages)
          ? (terms.messages as Record<string, unknown>)
          : null;
      if (messages) {
        for (const key of Object.keys(messages).sort((a, b) => a.localeCompare(b))) {
          const v = messages[key];
          if (typeof v === 'string' && v.trim()) {
            pushRow('ui', `${sysRel}#terms.messages.${key}`, sysRel, 'System.terms.messages', '', 'system', v);
          }
        }
      }
    }
    for (const typeKey of ['skillTypes', 'weaponTypes', 'armorTypes', 'equipTypes', 'elements'] as const) {
      const arr = sys[typeKey];
      if (!Array.isArray(arr)) continue;
      for (let idx = 0; idx < arr.length; idx++) {
        const v = arr[idx];
        if (typeof v === 'string' && v.trim()) {
          pushRow('ui', `${sysRel}#${typeKey}.${idx}`, sysRel, `System.${typeKey}`, '', 'system', v);
        }
      }
    }
  }

  // 5) Database JSON files (UI)
  for (const spec of DATABASE_SPECS) {
    const rel = toPosix(path.join(detection.dataDirRel, spec.file));
    const parsed = readJsonSafe(path.join(dataDirAbs, spec.file));
    if (!Array.isArray(parsed)) continue;
    const stem = path.basename(spec.file, '.json');
    for (let idx = 0; idx < parsed.length; idx++) {
      const item = parsed[idx];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      for (const field of spec.fields) {
        const val = rec[field.key];
        if (typeof val === 'string' && val.trim()) {
          pushRow('ui', `${rel}#${idx}.${field.key}`, rel, stem, '', field.kind, val);
        }
      }
    }
  }

  // Diagnostic warnings for plugins/scripts & encrypted assets
  if (detection.pluginClues.pluginsWithNonAsciiParams.length > 0) {
    const names = detection.pluginClues.pluginsWithNonAsciiParams
      .slice(0, 5)
      .map((p) => `${p.name}(${p.nonAsciiParamCount})`)
      .join(', ');
    warnings.push(
      `检测到 ${detection.pluginClues.pluginsWithNonAsciiParams.length} 个已启用插件的参数含非 ASCII 文本（${names}）；默认安全跳过以免破坏插件逻辑，如需汉化插件自定义界面请在冒烟后按需补充工作区覆盖。`
    );
  }
  if (detection.pluginClues.pluginCommandNonAsciiCount > 0 || detection.pluginClues.inlineScriptNonAsciiCount > 0) {
    warnings.push(
      `事件中发现含非 ASCII 文本的插件指令(${detection.pluginClues.pluginCommandNonAsciiCount}条)与内联脚本(${detection.pluginClues.inlineScriptNonAsciiCount}条)，默认安全跳过。`
    );
  }

  const scenarioRows = rows.filter((r) => r.track === 'scenario');
  const uiRows = rows.filter((r) => r.track === 'ui');
  const files = Array.from(new Set(rows.map((r) => r.file))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    detection,
    engine: detection.engine,
    rows,
    scenarioRows,
    uiRows,
    files,
    warnings,
  };
}

function renderJsonl(rows: readonly object[]): string {
  if (!rows.length) return '';
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

function stableJsonPretty(value: unknown): string {
  const sortVal = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortVal);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
        out[k] = sortVal((v as Record<string, unknown>)[k]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(sortVal(value), null, 2) + '\n';
}

/**
 * Runs RPG Maker MV/MZ extraction and writes standard Paper Cup workspace build artifacts
 * (`build/scenario.jsonl`, `build/ui.jsonl`, `build/manifest.json`).
 */
export function extractRpgMakerToWorkspace(
  workspace: string,
  options: { gameDir?: string; outDir?: string; reportDest?: string | null } = {}
): RpgMakerWorkspaceExtractResult {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const gameDir = options.gameDir ? path.resolve(ws, options.gameDir) : ws;
  const extracted = extractRpgMakerCorpus(gameDir);

  const outBase = options.outDir ? path.resolve(ws, options.outDir) : wsPaths.buildDir;
  const scenarioPath = path.join(outBase, 'scenario.jsonl');
  const uiPath = path.join(outBase, 'ui.jsonl');
  const manifestPath = wsPaths.textManifestFile;

  const scenarioText = renderJsonl(extracted.scenarioRows);
  const uiText = renderJsonl(extracted.uiRows);

  atomicWriteFile(scenarioPath, scenarioText);
  atomicWriteFile(uiPath, uiText);

  const payload = Buffer.concat([
    Buffer.from(scenarioText, 'utf8'),
    Buffer.from('\n', 'utf8'),
    Buffer.from(uiText, 'utf8'),
  ]);
  const digest = sha256Hex(payload);

  const manifestPayload: Record<string, unknown> = {
    classifier: CLASSIFIER_VERSION,
    digest,
    engine: extracted.engine,
    files: extracted.files,
    profile: extracted.engine,
    scenario: extracted.scenarioRows.length,
    ui: extracted.uiRows.length,
    warnings: extracted.warnings,
  };
  atomicWriteFile(manifestPath, stableJsonPretty(manifestPayload));

  if (options.reportDest) {
    const repPayload = {
      ...manifestPayload,
      manifest: displayRel(manifestPath, ws),
      scenario_path: displayRel(scenarioPath, ws),
      ui_path: displayRel(uiPath, ws),
    };
    atomicWriteFile(options.reportDest, stableJsonPretty(repPayload));
  }

  return {
    ...extracted,
    scenarioPath,
    uiPath,
    manifestPath,
    digest,
  };
}

/**
 * Estimates visual full-width column units of a single line after stripping MV/MZ control codes.
 * Full-width CJK chars count as 1.0, ASCII half-width chars count as 0.5.
 */
function measureVisualFullWidthUnits(line: string): number {
  const plain = stripControls(line, RPGMAKER_CONTROL_PATTERN);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    width += cp <= 0x007f ? 0.5 : 1.0;
  }
  return width;
}

/**
 * Non-blocking RPG Maker dialog box layout audit (line count > 4 or single-line width overflow
 * accounting for whether `101` carries a face portrait).
 */
export function auditRpgMakerDialogueLayout(
  translatedRows: ReadonlyArray<{ id: string; file: string; target: string }>,
  faceFlagById: ReadonlyMap<string, boolean>
): RpgMakerLayoutWarning[] {
  const warnings: RpgMakerLayoutWarning[] = [];
  for (const row of translatedRows) {
    if (!faceFlagById.has(row.id)) continue;
    const hasFace = Boolean(faceFlagById.get(row.id));
    const lines = splitEscapedLines(row.target);
    if (lines.length > 4) {
      warnings.push({
        id: row.id,
        file: row.file,
        rule: 'rpgmaker.line_count',
        message: `对话框译文共 ${lines.length} 行，超过 RPG Maker 标准 4 行对话框上限（可能底部截断）。`,
      });
    }
    const maxUnits = hasFace ? 24 : 30;
    for (let li = 0; li < lines.length; li++) {
      const units = measureVisualFullWidthUnits(lines[li]);
      if (units > maxUnits) {
        warnings.push({
          id: row.id,
          file: row.file,
          rule: 'rpgmaker.line_width',
          message: `第 ${li + 1} 行可视宽度约 ${units.toFixed(1)} 全角字，超出${hasFace ? '有头像框' : '无头像框'}安全参考上限 ${maxUnits}。`,
        });
        break;
      }
    }
  }
  return warnings;
}

const MV_SUBSET_BRIDGE_PLUGIN_NAME = 'PaperCupZhFontBridge';

function sanitizeCssFontFamily(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[^A-Za-z0-9 _-]+/g, '')
    .trim();
  return cleaned && /[A-Za-z0-9]/.test(cleaned) ? cleaned.slice(0, 64) : 'PaperCupZh';
}

function prependMzSubsetFallbackFonts(
  sysObj: Record<string, unknown>,
  families: readonly string[]
): boolean {
  const cleanFamilies = Array.from(new Set(families.map((f) => sanitizeCssFontFamily(f))));
  if (cleanFamilies.length === 0) return false;
  const adv = sysObj.advanced;
  if (!adv || typeof adv !== 'object' || Array.isArray(adv)) return false;
  const advRec = adv as Record<string, unknown>;
  const current = typeof advRec.fallbackFonts === 'string' ? advRec.fallbackFonts.trim() : '';
  const existingParts = current
    ? current
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
    : [];
  const lowerClean = new Set(cleanFamilies.map((f) => f.toLowerCase()));
  const keptExisting = existingParts.filter((p) => !lowerClean.has(p.replace(/^["']|["']$/g, '').toLowerCase()));
  const nextVal = [...cleanFamilies, ...(keptExisting.length > 0 ? keptExisting : ['Verdana', 'sans-serif'])].join(', ');
  if (nextVal === current) return false;
  advRec.fallbackFonts = nextVal;
  return true;
}

function patchGameFontCssWithSubsetFaces(
  existingCss: string,
  faces: ReadonlyArray<{ cssFamily: string; relUrl: string }>
): string {
  const eol = existingCss.includes('\r\n') ? '\r\n' : '\n';
  const stripped = existingCss.replace(/\/\*[\s\S]*?\*\//g, ' ');
  const blocksToAppend: string[] = [];

  for (const face of faces) {
    const familyRe = new RegExp(
      `font-family\\s*:\\s*["']?${face.cssFamily.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']?\\s*;`,
      'i'
    );
    if (familyRe.test(stripped)) continue;
    blocksToAppend.push(
      `@font-face {${eol}    font-family: '${face.cssFamily}';${eol}    src: url('${face.relUrl}');${eol}}`
    );
  }

  if (blocksToAppend.length === 0) {
    return existingCss;
  }
  const base = existingCss.replace(/(?:\r?\n)+$/, '');
  if (!base) {
    return blocksToAppend.join(eol + eol) + eol;
  }
  return `${base}${eol}${eol}${blocksToAppend.join(eol + eol)}${eol}`;
}

function buildMvFontBridgePluginJs(families: readonly string[]): string {
  const cleanFamilies = Array.from(new Set(families.map((f) => sanitizeCssFontFamily(f))));
  const primary = cleanFamilies[0] || 'PaperCupZh';
  const familyPrefix = cleanFamilies.join(', ');
  const targetStack = `${familyPrefix}, GameFont, Verdana`;

  return [
    '/*:',
    ` * @plugindesc Paper Cup CJK subset font fallback bridge (${familyPrefix})`,
    ' * @author Paper Cup',
    ' */',
    '(function() {',
    "    'use strict';",
    `    var primaryFamily = '${primary}';`,
    `    var familyPrefix = '${familyPrefix}';`,
    `    var targetStack = '${targetStack}';`,
    '',
    '    if (typeof Yanfly !== "undefined" && Yanfly.Param && typeof Yanfly.Param.MSGFontName === "string") {',
    '        var yFont = Yanfly.Param.MSGFontName.trim();',
    '        if (yFont.indexOf(primaryFamily) === -1) {',
    '            Yanfly.Param.MSGFontName = (!yFont || yFont === "GameFont")',
    '                ? targetStack',
    '                : familyPrefix + ", " + yFont + ", Verdana";',
    '        }',
    '    }',
    '',
    '    if (typeof Window_Base !== "undefined" && Window_Base.prototype) {',
    '        var _pcup_standardFontFace = Window_Base.prototype.standardFontFace;',
    '        Window_Base.prototype.standardFontFace = function() {',
    '            var base = typeof _pcup_standardFontFace === "function" ? _pcup_standardFontFace.call(this) : "";',
    '            if (typeof base !== "string") {',
    '                return targetStack;',
    '            }',
    '            var trimmed = base.trim();',
    '            if (!trimmed || trimmed === "GameFont") {',
    '                return targetStack;',
    '            }',
    '            if (trimmed.indexOf(primaryFamily) !== -1) {',
    '                return base;',
    '            }',
    '            return familyPrefix + ", " + trimmed + ", Verdana";',
    '        };',
    '    }',
    '})();',
    '',
  ].join('\n');
}

function findMatchingArrayCloseBracket(src: string, openIdx: number): number {
  let depth = 0;
  let inString: '"' | "'" | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    const next = i + 1 < src.length ? src[i + 1] : '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function patchPluginsJsWithBridgePlugin(existingJs: string, pluginName: string): string {
  const eol = existingJs.includes('\r\n') ? '\r\n' : '\n';
  const entryJson = JSON.stringify({
    name: pluginName,
    status: true,
    description: 'Paper Cup CJK subset font fallback bridge',
    parameters: {},
  });

  if (!existingJs.trim()) {
    return `// Generated by RPG Maker.${eol}var $plugins =${eol}[${eol}${entryJson}${eol}];${eol}`;
  }

  const alreadyRe = new RegExp(
    `["']name["']\\s*:\\s*["']${pluginName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`
  );
  if (alreadyRe.test(existingJs)) {
    return existingJs;
  }

  const pluginsDeclIdx = existingJs.search(/\$plugins\b/);
  const searchFrom = pluginsDeclIdx >= 0 ? pluginsDeclIdx : 0;
  const openIdx = existingJs.indexOf('[', searchFrom);
  if (openIdx < 0) {
    return `${existingJs.replace(/(?:\r?\n)+$/, '')}${eol}if (Array.isArray($plugins)) { $plugins.push(${entryJson}); }${eol}`;
  }
  const closeIdx = findMatchingArrayCloseBracket(existingJs, openIdx);
  if (closeIdx < 0) {
    return `${existingJs.replace(/(?:\r?\n)+$/, '')}${eol}if (Array.isArray($plugins)) { $plugins.push(${entryJson}); }${eol}`;
  }

  // Find last non-whitespace char inside the array before closeIdx
  let lastNonWs = closeIdx - 1;
  while (lastNonWs > openIdx && /\s/.test(existingJs[lastNonWs])) {
    lastNonWs -= 1;
  }
  const isEmpty = lastNonWs === openIdx;
  const hasTrailingComma = !isEmpty && existingJs[lastNonWs] === ',';

  if (isEmpty) {
    return `${existingJs.slice(0, openIdx + 1)}${eol}${entryJson}${eol}${existingJs.slice(closeIdx)}`;
  }

  const beforeLast = existingJs.slice(0, lastNonWs + 1);
  const commaPart = hasTrailingComma ? '' : ',';
  const afterClose = existingJs.slice(closeIdx);
  return `${beforeLast}${commaPart}${eol}${entryJson}${eol}${afterClose}`;
}

function ensureMzCjkFallbackFonts(
  sysObj: Record<string, unknown>,
  targetLang: string
): boolean {
  const lang = targetLang.trim().toLowerCase();
  if (!lang.startsWith('zh')) return false;
  const adv = sysObj.advanced;
  if (!adv || typeof adv !== 'object' || Array.isArray(adv)) return false;
  const advRec = adv as Record<string, unknown>;
  const current = typeof advRec.fallbackFonts === 'string' ? advRec.fallbackFonts.trim() : '';
  if (current && CJK_FALLBACK_ALREADY_RE.test(current)) return false;

  const isTrad = lang.includes('tw') || lang.includes('hk') || lang.includes('hant');
  const cjkStack = isTrad
    ? 'Microsoft JhengHei, PingFang TC, Noto Sans CJK TC'
    : 'Microsoft YaHei, PingFang SC, Noto Sans CJK SC';

  if (!current) {
    advRec.fallbackFonts = `${cjkStack}, Verdana, sans-serif`;
    return true;
  }

  const parts = current
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const genericIdx = parts.findIndex((p) => /^(?:sans-serif|serif|monospace)$/i.test(p));
  if (genericIdx >= 0) {
    parts.splice(genericIdx, 0, cjkStack);
  } else {
    parts.push(cjkStack);
  }
  advRec.fallbackFonts = parts.join(', ');
  return true;
}

function syncChoice402Branches(
  list: RpgMakerEventCommand[],
  choice102Index: number,
  updatedChoices: readonly string[]
): void {
  const baseIndent = typeof list[choice102Index]?.indent === 'number' ? list[choice102Index].indent : 0;
  for (let k = choice102Index + 1; k < list.length; k++) {
    const cmd = list[k];
    if (!cmd || typeof cmd !== 'object') continue;
    const indent = typeof cmd.indent === 'number' ? cmd.indent : 0;
    if (indent < baseIndent) break;
    if (indent === baseIndent && cmd.code === 404) break;
    if (indent === baseIndent && cmd.code === 402 && Array.isArray(cmd.parameters)) {
      const ci = cmd.parameters[0];
      if (typeof ci === 'number' && Number.isInteger(ci) && ci >= 0 && ci < updatedChoices.length) {
        cmd.parameters[1] = updatedChoices[ci];
      }
    }
  }
}

interface PendingListMutation {
  list: RpgMakerEventCommand[];
  fileRel: string;
  op: 'splice_401' | 'splice_405' | 'set_102' | 'set_cmd_param1';
  startIdx: number;
  oldCount: number;
  indent: number;
  lines?: string[];
  choiceIndex?: number;
  value?: string;
}

export interface RpgMakerOverrideRow {
  id: string;
  file: string;
  source: string;
  target: string;
  kind?: string;
  track: TrackName;
}

/**
 * Builds an isolated minimal-delta patch bundle (`papercup-delta-patch`) for RPG Maker MV / MZ.
 * Never mutates files inside `gameDir` / `workspace` originals.
 */
export function buildRpgMakerPatchBundle(
  workspace: string,
  profile: LocalizationProfile,
  memory: ProjectMemory,
  options: {
    gameDir?: string;
    dest?: string | null;
    force?: boolean;
    overrideRows?: ReadonlyArray<RpgMakerOverrideRow>;
    skipLastPatchMeta?: boolean;
  } = {}
): BuildPatchBundleResult & { layout_warnings: RpgMakerLayoutWarning[] } {
  const ws = realpathSafe(workspace);
  const wsPaths = resolveWorkspacePaths(ws);
  const gameDir = options.gameDir ? realpathSafe(path.resolve(ws, options.gameDir)) : ws;
  const detection = detectRpgMakerProject(gameDir, { scanPluginClues: false });
  if (!detection) {
    throw new Error(`工作区不是有效的 RPG Maker MV/MZ 目录：${gameDir}`);
  }

  // 1) Read translated results from overrideRows (probe mode) or scenario & ui tracks
  const tracksApplied: Record<string, number> = {};
  const translatedById = new Map<string, { id: string; file: string; source: string; target: string; kind: string; track: TrackName }>();
  const qaErrors: string[] = [];

  const ingestRow = (
    rawRow: { id?: unknown; file?: unknown; source?: unknown; target?: unknown; kind?: unknown },
    track: TrackName
  ): boolean => {
    const id = String(rawRow.id ?? '').trim();
    const file = String(rawRow.file ?? '').trim();
    const source = String(rawRow.source ?? '');
    const target = String(rawRow.target ?? '');
    const kind = String(rawRow.kind ?? 'say');
    if (!id || !target) return false;
    if (target.includes('\n') || target.includes('\r')) {
      throw new Error(`${id} 的译文包含未转义换行字符，请使用字面 \\n。`);
    }
    if (!options.force && target !== source) {
      const rep = qaReport(source, target, profile, memory.glossary, {
        controlPattern: RPGMAKER_CONTROL_PATTERN,
        allowLineReflow: isReflowableRpgMakerRowId(id, RPGMAKER_CONTROL_PATTERN),
      });
      if (rep.blocked) {
        const errs = rep.findings.filter((f: QaFinding) => f.severity === 'error').map((f: QaFinding) => f.message);
        qaErrors.push(`${id}: ${errs.join('；')}`);
      }
    }
    translatedById.set(id, { id, file, source, target, kind, track });
    return true;
  };

  if (Array.isArray(options.overrideRows)) {
    for (const row of options.overrideRows) {
      if (qaErrors.length >= 20) break;
      const track: TrackName = row.track === 'ui' ? 'ui' : 'scenario';
      if (ingestRow(row, track)) {
        tracksApplied[track] = (tracksApplied[track] ?? 0) + 1;
      }
    }
  } else {
    for (const track of TRACKS) {
      const resFile = wsPaths.resultsTrackFile(track);
      if (isSymlinkPath(resFile) || !fs.existsSync(resFile)) continue;
      const rows = readResultsJsonl(resFile);
      let count = 0;
      for (const row of rows) {
        if (qaErrors.length >= 20) break;
        if (ingestRow(row, track)) {
          count += 1;
        }
      }
      if (count > 0) tracksApplied[track] = count;
    }
  }

  if (qaErrors.length > 0) {
    throw new Error(`RPG Maker 写回前 QA 拦截（共 ${qaErrors.length} 条示例）：\n${qaErrors.join('\n')}`);
  }
  if (translatedById.size === 0) {
    throw new Error('没有可写回的翻译结果（results/scenario.jsonl 与 results/ui.jsonl 均为空）。');
  }

  // 2) Re-load fresh copies of all JSON files to apply mutations purely in memory
  const dataDirAbs = path.join(gameDir, detection.dataDirRel);
  const jsonObjects = new Map<string, unknown>();
  const dirtyFiles = new Set<string>();

  const { targets, mapObjects, commonEventsObj, troopsObj } = collectEventTargetsFromGameDir(gameDir, detection);
  for (const [rel, obj] of mapObjects.entries()) jsonObjects.set(rel, obj);
  const ceRel = toPosix(path.join(detection.dataDirRel, 'CommonEvents.json'));
  if (commonEventsObj) jsonObjects.set(ceRel, commonEventsObj);
  const troopsRel = toPosix(path.join(detection.dataDirRel, 'Troops.json'));
  if (troopsObj) jsonObjects.set(troopsRel, troopsObj);

  const sysRel = detection.systemJsonRel;
  const sysObj = readJsonSafe(path.join(gameDir, sysRel));
  if (sysObj && typeof sysObj === 'object' && !Array.isArray(sysObj)) {
    jsonObjects.set(sysRel, sysObj);
  }
  for (const spec of DATABASE_SPECS) {
    const rel = toPosix(path.join(detection.dataDirRel, spec.file));
    const parsed = readJsonSafe(path.join(dataDirAbs, spec.file));
    if (Array.isArray(parsed)) jsonObjects.set(rel, parsed);
  }

  // 3) Reconstruct speaker deduplication table in identical first-seen order to map spk.<idx> -> translated speaker
  const speakerOrigToTarget = new Map<string, string>();
  const seenSpeakersOrder: Array<{ speaker: string; firstFile: string }> = [];
  const seenSpeakerSet = new Set<string>();
  const registerSeenSpeaker = (name: string, fileRel: string) => {
    const trimmed = name.trim();
    if (!isHumanReadableSpeaker(trimmed) || seenSpeakerSet.has(trimmed)) return;
    seenSpeakerSet.add(trimmed);
    seenSpeakersOrder.push({ speaker: trimmed, firstFile: fileRel });
  };

  for (const target of targets) {
    const { fileRel, list } = target;
    let i = 0;
    while (i < list.length) {
      const cmd = list[i];
      if (!cmd || typeof cmd !== 'object') {
        i += 1;
        continue;
      }
      const params = Array.isArray(cmd.parameters) ? cmd.parameters : [];
      if (cmd.code === 101) {
        const mzSpeakerRaw = typeof params[4] === 'string' ? params[4] : '';
        let j = i + 1;
        const lines401: string[] = [];
        while (j < list.length && list[j]?.code === 401) {
          const p0 = Array.isArray(list[j].parameters) ? list[j].parameters[0] : '';
          lines401.push(typeof p0 === 'string' ? p0 : String(p0 ?? ''));
          j += 1;
        }
        if (mzSpeakerRaw.trim()) {
          registerSeenSpeaker(mzSpeakerRaw, fileRel);
        } else if (lines401.length > 0) {
          const mvTag = parseMvInlineNameTag(lines401[0]);
          if (mvTag) registerSeenSpeaker(mvTag.name, fileRel);
        }
        i = j;
        continue;
      }
      if (cmd.code === 401) {
        let j = i;
        const lines401: string[] = [];
        while (j < list.length && list[j]?.code === 401) {
          const p0 = Array.isArray(list[j].parameters) ? list[j].parameters[0] : '';
          lines401.push(typeof p0 === 'string' ? p0 : String(p0 ?? ''));
          j += 1;
        }
        if (lines401.length > 0) {
          const mvTag = parseMvInlineNameTag(lines401[0]);
          if (mvTag) registerSeenSpeaker(mvTag.name, fileRel);
        }
        i = j;
        continue;
      }
      i += 1;
    }
  }

  seenSpeakersOrder.forEach((entry, idx) => {
    const spkId = `${entry.firstFile}#spk.${idx}`;
    const tr = translatedById.get(spkId);
    if (tr && tr.target !== entry.speaker) {
      speakerOrigToTarget.set(entry.speaker, unescapeCorpusToRawNewlines(tr.target));
    }
  });

  // 4) Collect event list mutations and face-portrait map for layout audit
  const faceFlagById = new Map<string, boolean>();
  const pendingByList = new Map<RpgMakerEventCommand[], PendingListMutation[]>();
  const queueMutation = (m: PendingListMutation) => {
    const arr = pendingByList.get(m.list) ?? [];
    arr.push(m);
    pendingByList.set(m.list, arr);
  };

  for (const target of targets) {
    const { fileRel, prefix, list } = target;
    let i = 0;
    while (i < list.length) {
      const cmd = list[i];
      if (!cmd || typeof cmd !== 'object') {
        i += 1;
        continue;
      }
      const params = Array.isArray(cmd.parameters) ? cmd.parameters : [];

      if (cmd.code === 101) {
        const faceName = typeof params[0] === 'string' ? params[0] : '';
        const hasFace = faceName.trim().length > 0;
        const mzSpeakerRaw = typeof params[4] === 'string' ? params[4] : '';
        if (mzSpeakerRaw.trim()) {
          const mappedSpeaker = speakerOrigToTarget.get(mzSpeakerRaw.trim());
          if (mappedSpeaker !== undefined && mappedSpeaker !== mzSpeakerRaw) {
            params[4] = mappedSpeaker;
            dirtyFiles.add(fileRel);
          }
        }

        let j = i + 1;
        const orig401Lines: string[] = [];
        while (j < list.length && list[j]?.code === 401) {
          const p0 = Array.isArray(list[j].parameters) ? list[j].parameters[0] : '';
          orig401Lines.push(typeof p0 === 'string' ? p0 : String(p0 ?? ''));
          j += 1;
        }
        const count401 = j - (i + 1);
        if (count401 > 0) {
          const rowId = `${fileRel}#${prefix}.c${i}.msg`;
          faceFlagById.set(rowId, hasFace);
          const mvTag = !mzSpeakerRaw.trim() ? parseMvInlineNameTag(orig401Lines[0]) : null;
          const tr = translatedById.get(rowId);
          const mappedMvName = mvTag ? speakerOrigToTarget.get(mvTag.name) : undefined;
          const dialogueChanged = Boolean(tr && tr.target !== tr.source);
          const speakerChanged = mappedMvName !== undefined && mvTag !== null && mappedMvName !== mvTag.name;

          if (dialogueChanged || speakerChanged) {
            const outLines = tr
              ? splitEscapedLines(tr.target)
              : orig401Lines.map((l, idx) => (idx === 0 && mvTag ? mvTag.rest : l));
            if (mvTag && outLines.length > 0) {
              const finalName = mappedMvName ?? mvTag.name;
              outLines[0] = `${mvTag.prefix}${finalName}${mvTag.suffix}${outLines[0]}`;
            }
            const indent = typeof list[i + 1]?.indent === 'number' ? list[i + 1].indent : cmd.indent;
            queueMutation({
              list,
              fileRel,
              op: 'splice_401',
              startIdx: i + 1,
              oldCount: count401,
              indent,
              lines: outLines,
            });
          }
        }
        i = j;
        continue;
      }

      if (cmd.code === 401) {
        let j = i;
        const orig401Lines: string[] = [];
        while (j < list.length && list[j]?.code === 401) {
          const p0 = Array.isArray(list[j].parameters) ? list[j].parameters[0] : '';
          orig401Lines.push(typeof p0 === 'string' ? p0 : String(p0 ?? ''));
          j += 1;
        }
        const count401 = j - i;
        const rowId = `${fileRel}#${prefix}.c${i}.msg401`;
        faceFlagById.set(rowId, false);
        const mvTag = parseMvInlineNameTag(orig401Lines[0]);
        const tr = translatedById.get(rowId);
        const mappedMvName = mvTag ? speakerOrigToTarget.get(mvTag.name) : undefined;
        const dialogueChanged = Boolean(tr && tr.target !== tr.source);
        const speakerChanged = mappedMvName !== undefined && mvTag !== null && mappedMvName !== mvTag.name;

        if (dialogueChanged || speakerChanged) {
          const outLines = tr
            ? splitEscapedLines(tr.target)
            : orig401Lines.map((l, idx) => (idx === 0 && mvTag ? mvTag.rest : l));
          if (mvTag && outLines.length > 0) {
            const finalName = mappedMvName ?? mvTag.name;
            outLines[0] = `${mvTag.prefix}${finalName}${mvTag.suffix}${outLines[0]}`;
          }
          const indent = typeof list[i]?.indent === 'number' ? list[i].indent : 0;
          queueMutation({
            list,
            fileRel,
            op: 'splice_401',
            startIdx: i,
            oldCount: count401,
            indent,
            lines: outLines,
          });
        }
        i = j;
        continue;
      }

      if (cmd.code === 102 && Array.isArray(params[0])) {
        const choices = params[0] as unknown[];
        let anyChoiceChanged = false;
        const updatedChoices = choices.map((ch, ci) => {
          const rowId = `${fileRel}#${prefix}.c${i}.choice.${ci}`;
          const tr = translatedById.get(rowId);
          if (tr && tr.target !== tr.source) {
            anyChoiceChanged = true;
            return unescapeCorpusToRawNewlines(tr.target);
          }
          return typeof ch === 'string' ? ch : String(ch ?? '');
        });
        if (anyChoiceChanged) {
          params[0] = updatedChoices;
          syncChoice402Branches(list, i, updatedChoices);
          dirtyFiles.add(fileRel);
        }
        i += 1;
        continue;
      }

      if (cmd.code === 105) {
        let j = i + 1;
        while (j < list.length && list[j]?.code === 405) j += 1;
        const count405 = j - (i + 1);
        if (count405 > 0) {
          const rowId = `${fileRel}#${prefix}.c${i}.scroll`;
          const tr = translatedById.get(rowId);
          if (tr && tr.target !== tr.source) {
            const indent = typeof list[i + 1]?.indent === 'number' ? list[i + 1].indent : cmd.indent;
            queueMutation({
              list,
              fileRel,
              op: 'splice_405',
              startIdx: i + 1,
              oldCount: count405,
              indent,
              lines: splitEscapedLines(tr.target),
            });
          }
        }
        i = j;
        continue;
      }

      if (cmd.code === 320 || cmd.code === 324 || cmd.code === 325) {
        const rowId = `${fileRel}#${prefix}.c${i}.cmd${cmd.code}`;
        const tr = translatedById.get(rowId);
        if (tr && tr.target !== tr.source) {
          params[1] = unescapeCorpusToRawNewlines(tr.target);
          dirtyFiles.add(fileRel);
        }
        i += 1;
        continue;
      }

      i += 1;
    }
  }

  // Apply list splices in reverse index order per list so earlier indices stay valid
  for (const [list, mutations] of pendingByList.entries()) {
    mutations.sort((a, b) => b.startIdx - a.startIdx);
    for (const m of mutations) {
      if (m.op === 'splice_401' || m.op === 'splice_405') {
        const code = m.op === 'splice_401' ? 401 : 405;
        const newCmds: RpgMakerEventCommand[] = (m.lines ?? []).map((lineText) => ({
          code,
          indent: m.indent,
          parameters: [lineText],
        }));
        list.splice(m.startIdx, m.oldCount, ...newCmds);
        dirtyFiles.add(m.fileRel);
      }
    }
  }

  // 5) Map displayName
  for (const [mapRel, mapObj] of mapObjects.entries()) {
    const tr = translatedById.get(`${mapRel}#displayName`);
    if (tr && tr.target !== tr.source) {
      mapObj.displayName = unescapeCorpusToRawNewlines(tr.target);
      dirtyFiles.add(mapRel);
    }
  }

  // Load staged patched fonts manifest early so MZ System.json can prepend subset css_family
  const patchedFontManifest = loadPatchedFontManifest(ws);
  const validSubsetFontEntries: Array<{ entry: PatchedFontEntry; srcAbs: string; cssFamily: string }> = [];
  if (patchedFontManifest?.entries?.length) {
    for (const entry of patchedFontManifest.entries) {
      if (entry.mode !== 'subset') continue;
      const srcAbs = resolvePatchedFontFile(ws, entry);
      if (!srcAbs || !safeIsFile(srcAbs)) continue;
      validSubsetFontEntries.push({
        entry,
        srcAbs,
        cssFamily: sanitizeCssFontFamily(entry.css_family || entry.base_family || 'PaperCupZh'),
      });
    }
  }

  // 6) System.json fields + MZ CJK fallbackFonts
  const sysRec = jsonObjects.get(sysRel) as Record<string, unknown> | undefined;
  if (sysRec) {
    const titleTr = translatedById.get(`${sysRel}#gameTitle`);
    if (titleTr && titleTr.target !== titleTr.source) {
      sysRec.gameTitle = unescapeCorpusToRawNewlines(titleTr.target);
      dirtyFiles.add(sysRel);
    }
    const curTr = translatedById.get(`${sysRel}#currencyUnit`);
    if (curTr && curTr.target !== curTr.source) {
      sysRec.currencyUnit = unescapeCorpusToRawNewlines(curTr.target);
      dirtyFiles.add(sysRel);
    }
    const terms =
      sysRec.terms && typeof sysRec.terms === 'object' && !Array.isArray(sysRec.terms)
        ? (sysRec.terms as Record<string, unknown>)
        : null;
    if (terms) {
      for (const arrayKey of ['basic', 'commands', 'params'] as const) {
        const arr = terms[arrayKey];
        if (!Array.isArray(arr)) continue;
        for (let idx = 0; idx < arr.length; idx++) {
          const tr = translatedById.get(`${sysRel}#terms.${arrayKey}.${idx}`);
          if (tr && tr.target !== tr.source) {
            arr[idx] = unescapeCorpusToRawNewlines(tr.target);
            dirtyFiles.add(sysRel);
          }
        }
      }
      const messages =
        terms.messages && typeof terms.messages === 'object' && !Array.isArray(terms.messages)
          ? (terms.messages as Record<string, unknown>)
          : null;
      if (messages) {
        for (const key of Object.keys(messages)) {
          const tr = translatedById.get(`${sysRel}#terms.messages.${key}`);
          if (tr && tr.target !== tr.source) {
            messages[key] = unescapeCorpusToRawNewlines(tr.target);
            dirtyFiles.add(sysRel);
          }
        }
      }
    }
    for (const typeKey of ['skillTypes', 'weaponTypes', 'armorTypes', 'equipTypes', 'elements'] as const) {
      const arr = sysRec[typeKey];
      if (!Array.isArray(arr)) continue;
      for (let idx = 0; idx < arr.length; idx++) {
        const tr = translatedById.get(`${sysRel}#${typeKey}.${idx}`);
        if (tr && tr.target !== tr.source) {
          arr[idx] = unescapeCorpusToRawNewlines(tr.target);
          dirtyFiles.add(sysRel);
        }
      }
    }
    if (detection.variant === 'mz') {
      const ensuredCjk = ensureMzCjkFallbackFonts(sysRec, profile.targetLang);
      const prependedSubset =
        validSubsetFontEntries.length > 0 &&
        prependMzSubsetFallbackFonts(
          sysRec,
          validSubsetFontEntries.map((s) => s.cssFamily)
        );
      if (ensuredCjk || prependedSubset) {
        dirtyFiles.add(sysRel);
      }
    }
  }

  // 7) Database JSON files
  for (const spec of DATABASE_SPECS) {
    const rel = toPosix(path.join(detection.dataDirRel, spec.file));
    const arr = jsonObjects.get(rel);
    if (!Array.isArray(arr)) continue;
    for (let idx = 0; idx < arr.length; idx++) {
      const item = arr[idx];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      for (const field of spec.fields) {
        const tr = translatedById.get(`${rel}#${idx}.${field.key}`);
        if (tr && tr.target !== tr.source) {
          rec[field.key] = unescapeCorpusToRawNewlines(tr.target);
          dirtyFiles.add(rel);
        }
      }
    }
  }

  // 8) Layout audit warnings
  const layoutWarnings = auditRpgMakerDialogueLayout(
    Array.from(translatedById.values()),
    faceFlagById
  );

  // 9) Stage minimal delta patch directory
  const rawDest = options.dest?.trim() || '';
  const patchDir = path.resolve(rawDest ? path.resolve(ws, rawDest) : wsPaths.patchDir);
  if (isSymlinkPath(patchDir)) {
    throw new Error(`补丁输出目录不能是符号链接：${patchDir}`);
  }
  fs.mkdirSync(patchDir, { recursive: true });

  const artifacts: PatchArtifactEntry[] = [];
  const changedFiles: string[] = [];

  for (const rel of Array.from(dirtyFiles).sort((a, b) => a.localeCompare(b))) {
    const obj = jsonObjects.get(rel);
    if (obj === undefined) continue;
    const outAbs = staysInside(patchDir, rel);
    let hadBom = false;
    try {
      const origAbs = staysInside(gameDir, rel);
      const fd = fs.openSync(origAbs, 'r');
      try {
        const head = Buffer.alloc(3);
        const n = fs.readSync(fd, head, 0, 3, 0);
        hadBom = n === 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      hadBom = false;
    }
    const serialized = (hadBom ? '\uFEFF' : '') + JSON.stringify(obj);
    const content = Buffer.from(serialized, 'utf8');
    atomicWriteFile(outAbs, content);
    changedFiles.push(rel);
    artifacts.push({
      kind: 'replace_file',
      patch_rel: rel,
      install_rel: rel,
      action: 'replace',
      sha256: sha256Hex(content),
      bytes: content.length,
    });
  }

  // Include staged patched fonts from vn_patch_font if present.
  // - `mode === 'subset'`: package as action="add" without overwriting original game fonts,
  //   patch `gamefont.css`, and wire MV bridge plugin (`PaperCupZhFontBridge.js` + `plugins.js`)
  //   or MZ `System.json.advanced.fallbackFonts` (already prepended above).
  // - `mode !== 'subset'` (`merge_inplace` / `remap_sjis` / legacy): preserve existing in-place behavior.
  if (patchedFontManifest?.entries?.length) {
    const existingInstalls = new Set(artifacts.map((a) => a.install_rel.toLowerCase()));

    // A) Lightweight subset fallback chain entries
    const stagedSubsetFaces: Array<{ cssFamily: string; installRel: string }> = [];
    for (const item of validSubsetFontEntries) {
      const rawInstallRel = toPosix(item.entry.install_rel).replace(/^\/+/, '');
      const baseName = path.posix.basename(rawInstallRel || `${item.cssFamily.replace(/[^A-Za-z0-9_-]+/g, '') || 'PaperCupZh'}.ttf`);
      const fontsPrefixLower = `${detection.fontsDirRel.toLowerCase()}/`;
      let installRel = rawInstallRel.toLowerCase().startsWith(fontsPrefixLower)
        ? rawInstallRel
        : joinPosixRel(detection.fontsDirRel, baseName);

      // Never overwrite an existing original bundled game font file in subset mode
      if (safeIsFile(path.join(ws, ...installRel.split('/')))) {
        const safeStem = item.cssFamily.replace(/[^A-Za-z0-9_-]+/g, '') || 'PaperCupZh';
        let cand = joinPosixRel(detection.fontsDirRel, `${safeStem}.ttf`);
        let suffix = 1;
        while (safeIsFile(path.join(ws, ...cand.split('/'))) || existingInstalls.has(cand.toLowerCase())) {
          cand = joinPosixRel(detection.fontsDirRel, `${safeStem}_subset${suffix}.ttf`);
          suffix += 1;
        }
        installRel = cand;
      }

      if (existingInstalls.has(installRel.toLowerCase())) continue;
      const dstAbs = staysInside(patchDir, installRel);
      const buf = fs.readFileSync(item.srcAbs);
      atomicWriteFile(dstAbs, buf);
      artifacts.push({
        kind: 'font_patch',
        patch_rel: installRel,
        install_rel: installRel,
        action: 'add',
        sha256: sha256Hex(buf),
        bytes: buf.length,
      });
      existingInstalls.add(installRel.toLowerCase());
      stagedSubsetFaces.push({ cssFamily: item.cssFamily, installRel });
    }

    if (stagedSubsetFaces.length > 0) {
      // Patch gamefont.css (always for MV; when present for MZ)
      const fontsCssRel = joinPosixRel(detection.fontsDirRel, 'gamefont.css');
      const rootCssRel = joinPosixRel(detection.contentRootRel, 'css/gamefont.css');
      const hasFontsCss = safeIsFile(path.join(ws, ...fontsCssRel.split('/')));
      const hasRootCss = safeIsFile(path.join(ws, ...rootCssRel.split('/')));
      const targetCssRel = hasFontsCss
        ? fontsCssRel
        : hasRootCss
          ? rootCssRel
          : detection.variant === 'mv'
            ? fontsCssRel
            : null;

      if (targetCssRel && !existingInstalls.has(targetCssRel.toLowerCase())) {
        const cssAbsInWs = path.join(ws, ...targetCssRel.split('/'));
        const cssExists = safeIsFile(cssAbsInWs);
        const existingCss = cssExists ? fs.readFileSync(cssAbsInWs, 'utf8') : '';
        const cssDirRel = path.posix.dirname(targetCssRel);
        const facesWithRelUrls = stagedSubsetFaces.map((f) => ({
          cssFamily: f.cssFamily,
          relUrl: path.posix.relative(cssDirRel, f.installRel),
        }));
        const patchedCss = patchGameFontCssWithSubsetFaces(existingCss, facesWithRelUrls);
        const cssBuf = Buffer.from(patchedCss, 'utf8');
        const dstCssAbs = staysInside(patchDir, targetCssRel);
        atomicWriteFile(dstCssAbs, cssBuf);
        changedFiles.push(targetCssRel);
        artifacts.push({
          kind: 'replace_file',
          patch_rel: targetCssRel,
          install_rel: targetCssRel,
          action: cssExists ? 'replace' : 'add',
          sha256: sha256Hex(cssBuf),
          bytes: cssBuf.length,
        });
        existingInstalls.add(targetCssRel.toLowerCase());
      }

      // MV: emit minimal last-loaded bridge plugin + append enabled entry to js/plugins.js
      if (detection.variant === 'mv') {
        const bridgeRel = joinPosixRel(detection.jsDirRel, `plugins/${MV_SUBSET_BRIDGE_PLUGIN_NAME}.js`);
        if (!existingInstalls.has(bridgeRel.toLowerCase())) {
          const bridgeExists = safeIsFile(path.join(ws, ...bridgeRel.split('/')));
          const bridgeContent = Buffer.from(
            buildMvFontBridgePluginJs(stagedSubsetFaces.map((f) => f.cssFamily)),
            'utf8'
          );
          const dstBridgeAbs = staysInside(patchDir, bridgeRel);
          atomicWriteFile(dstBridgeAbs, bridgeContent);
          changedFiles.push(bridgeRel);
          artifacts.push({
            kind: 'replace_file',
            patch_rel: bridgeRel,
            install_rel: bridgeRel,
            action: bridgeExists ? 'replace' : 'add',
            sha256: sha256Hex(bridgeContent),
            bytes: bridgeContent.length,
          });
          existingInstalls.add(bridgeRel.toLowerCase());
        }

        const pluginsJsRel = joinPosixRel(detection.jsDirRel, 'plugins.js');
        if (!existingInstalls.has(pluginsJsRel.toLowerCase())) {
          const pluginsJsAbs = path.join(ws, ...pluginsJsRel.split('/'));
          const pluginsJsExists = safeIsFile(pluginsJsAbs);
          const existingPluginsJs = pluginsJsExists ? fs.readFileSync(pluginsJsAbs, 'utf8') : '';
          const patchedPluginsJs = patchPluginsJsWithBridgePlugin(existingPluginsJs, MV_SUBSET_BRIDGE_PLUGIN_NAME);
          const pluginsBuf = Buffer.from(patchedPluginsJs, 'utf8');
          const dstPluginsAbs = staysInside(patchDir, pluginsJsRel);
          atomicWriteFile(dstPluginsAbs, pluginsBuf);
          changedFiles.push(pluginsJsRel);
          artifacts.push({
            kind: 'replace_file',
            patch_rel: pluginsJsRel,
            install_rel: pluginsJsRel,
            action: pluginsJsExists ? 'replace' : 'add',
            sha256: sha256Hex(pluginsBuf),
            bytes: pluginsBuf.length,
          });
          existingInstalls.add(pluginsJsRel.toLowerCase());
        }
      }
    }

    // B) Standard in-place / remap font entries (100% existing behavior)
    for (const entry of patchedFontManifest.entries) {
      if (entry.mode === 'subset') continue;
      let installRel = toPosix(entry.install_rel).replace(/^\/+/, '');
      if (!installRel) continue;
      if (!safeIsFile(path.join(ws, ...installRel.split('/')))) {
        const wantBase = path.posix.basename(installRel).toLowerCase();
        const wantSha = typeof entry.base_sha256 === 'string' ? entry.base_sha256.trim().toLowerCase() : '';
        let resolved: string | null = null;
        if (wantSha) {
          for (const cand of detection.bundledFontFiles) {
            const candAbs = path.join(ws, ...cand.split('/'));
            if (safeIsFile(candAbs) && sha256Hex(fs.readFileSync(candAbs)).toLowerCase() === wantSha) {
              resolved = cand;
              break;
            }
          }
        }
        if (!resolved) {
          const sameBase = detection.bundledFontFiles.filter(
            (cand) => path.posix.basename(cand).toLowerCase() === wantBase
          );
          if (sameBase.length === 1) {
            resolved = sameBase[0];
          } else {
            const underFonts = joinPosixRel(detection.fontsDirRel, path.posix.basename(installRel));
            if (safeIsFile(path.join(ws, ...underFonts.split('/')))) {
              resolved = underFonts;
            }
          }
        }
        if (resolved) {
          installRel = resolved;
        }
      }
      if (existingInstalls.has(installRel.toLowerCase())) continue;
      const srcAbs = resolvePatchedFontFile(ws, entry);
      if (!srcAbs || !safeIsFile(srcAbs)) continue;
      const dstAbs = staysInside(patchDir, installRel);
      const buf = fs.readFileSync(srcAbs);
      atomicWriteFile(dstAbs, buf);
      const existsInWs = safeIsFile(path.join(ws, ...installRel.split('/')));
      artifacts.push({
        kind: 'font_patch',
        patch_rel: installRel,
        install_rel: installRel,
        action: existsInWs ? 'replace' : 'add',
        sha256: sha256Hex(buf),
        bytes: buf.length,
      });
      existingInstalls.add(installRel.toLowerCase());
    }
  }

  // Merge localized UI assets if enabled/staged; transparently re-encrypt `.png` -> `.rpgmvp`/`.png_`
  // when the target RPG Maker project uses encrypted images (`hasEncryptedImages=true`).
  const addedUiAssets = mergeRpgMakerLocalizedUiAssets(ws, patchDir, artifacts, {
    gameDir,
    detection,
  });
  if (addedUiAssets.length > 0) {
    artifacts.push(...addedUiAssets);
  }

  if (artifacts.length === 0) {
    throw new Error('译文与原文完全一致，未产生任何变更文件；拒绝生成空补丁。');
  }

  const { installBat, uninstallBat } = buildInstallBatchScripts(artifacts);
  const installScript = path.join(patchDir, 'install_patch.bat');
  const uninstallScript = path.join(patchDir, 'uninstall_patch.bat');
  atomicWriteFile(installScript, installBat);
  atomicWriteFile(uninstallScript, uninstallBat);

  const patchBytes = artifacts.reduce((sum, a) => sum + a.bytes, 0);
  const sourcesMeta: Record<string, { path: string; sha256: string; bytes: number; segments: number }> = {};
  for (const track of TRACKS) {
    const resFile = wsPaths.resultsTrackFile(track);
    if (isSymlinkPath(resFile) || !fs.existsSync(resFile)) continue;
    const buf = fs.readFileSync(resFile);
    sourcesMeta[track] = {
      path: displayRel(resFile, ws),
      sha256: sha256Hex(buf),
      bytes: buf.length,
      segments: tracksApplied[track] ?? 0,
    };
  }

  const manifestObj: PatchManifest = {
    schema: 1,
    format: 'papercup-delta-patch',
    created_at: new Date().toISOString(),
    engine: detection.engine,
    engine_kind: RPGMAKER_ARCHIVE_KIND,
    strategy: 'direct_file_replace',
    writeback_mode: 'builtin_apply',
    source_lang: profile.sourceLang,
    target_lang: profile.targetLang,
    encoding: {
      source_detected: 'utf-8',
      target: 'utf-8',
      override: false,
    },
    hook: {
      needed: false,
      mode: 'none',
      phase: 'phase1_config_ready',
      target_exe: detection.defaultExe,
      note: `${detection.displayName} 原生运行于 NW.js UTF-8 环境，无需区域/编码 Hook。`,
    },
    tracks_applied: tracksApplied,
    changed_files: changedFiles,
    artifacts,
    sources: sourcesMeta,
    install_scripts: {
      windows_install: 'install_patch.bat',
      windows_uninstall: 'uninstall_patch.bat',
    },
  };

  const manifestPath = path.join(patchDir, 'patch_manifest.json');
  const manifestText = JSON.stringify(manifestObj, null, 2) + '\n';
  atomicWriteFile(manifestPath, manifestText);

  const guidePath = path.join(patchDir, 'PATCH_GUIDE.md');
  const guideLines = [
    `# ${detection.displayName} 增量汉化补丁安装说明`,
    '',
    `- **引擎**：${detection.displayName} (\`${detection.engine}\`)`,
    `- **编码**：UTF-8（NW.js 原生支持，无需转区或代理 DLL）`,
    `- **变更文件数**：${artifacts.length} 个（总大小 ${(patchBytes / 1024).toFixed(1)} KiB）`,
    '',
    '## 安装与卸载',
    '1. 将本补丁目录复制到游戏根目录旁，或直接运行 `install_patch.bat` 并输入游戏根目录路径。',
    '2. 安装脚本会自动备份原文件至 `.papercup_backup/`，如需还原运行 `uninstall_patch.bat` 即可。',
    '',
    '> 本补丁仅供个人学习研究与测试用途。',
    '',
  ];
  atomicWriteFile(guidePath, guideLines.join('\n'));

  if (!options.skipLastPatchMeta) {
    const lastPatchPath = path.join(ws, LAST_PATCH_META_REL);
    atomicWriteFile(
      lastPatchPath,
      JSON.stringify(
        {
          patch_dir: patchDir,
          manifest_path: manifestPath,
          sha256: sha256Hex(Buffer.from(manifestText, 'utf8')),
          engine: detection.engine,
          strategy: 'direct_file_replace',
          encoding: 'utf-8',
          hook_needed: false,
          artifact_count: artifacts.length,
          patch_bytes: patchBytes,
          created_at: manifestObj.created_at,
        },
        null,
        2
      ) + '\n'
    );
  }

  return {
    patch_dir: patchDir,
    export_dir: patchDir,
    manifest_path: manifestPath,
    strategy: 'direct_file_replace',
    writeback_mode: 'builtin_apply',
    encoding: 'utf-8',
    source_encoding: 'utf-8',
    hook_needed: false,
    hook: manifestObj.hook,
    tracks_applied: tracksApplied,
    changed_files: changedFiles,
    artifacts,
    repacked_archives: [],
    patch_bytes: patchBytes,
    install_script: installScript,
    uninstall_script: uninstallScript,
    patch_guide_path: guidePath,
    layout_warnings: layoutWarnings,
  };
}
