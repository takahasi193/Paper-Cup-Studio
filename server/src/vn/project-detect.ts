/**
 * Pure L1 structural project detectors for RPG Maker MV/MZ and Unity Visual Novels.
 * Zero upward imports (depends only on Node built-ins + L0 `fs-safe.ts`).
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_STAGE_EXCLUDE_DIRS,
  isSymlinkPath,
  readJsonObjectSafe,
  readJsonSafe,
  realpathSafe,
  safeIsDir,
  safeIsFile,
  toPosixRel,
} from './fs-safe.js';

/* ========================= RPG Maker MV / MZ Structural Detection ========================= */

export const RPGMAKER_MV_ENGINE = 'rpgmaker-mv';
export const RPGMAKER_MZ_ENGINE = 'rpgmaker-mz';
export const RPGMAKER_ARCHIVE_KIND = 'rpgmaker-json';

export const RPGMAKER_ENGINE_IDS = new Set<string>([RPGMAKER_MV_ENGINE, RPGMAKER_MZ_ENGINE]);

const MAX_JSON_FILE_BYTES = 64 * 1024 * 1024;
const MAX_CUSTOM_JSON_SCAN_FILES = 256;
const MAX_CUSTOM_JSON_SCAN_DEPTH = 2;
const MAX_CUSTOM_JSON_READ_BYTES = 8 * 1024 * 1024;
const CUSTOM_JSON_HEAD_READ_BYTES = 512 * 1024;
const MAX_CUSTOM_JSON_PREVIEW_BYTES = 8 * 1024 * 1024;
const MAX_CUSTOM_JSON_PREVIEW_NODES = 1500;
const MAX_PLUGINS_JS_BYTES = 16 * 1024 * 1024;
const MAP_FILE_RE = /^Map(\d{3,})\.json$/i;
const STANDARD_DATA_JSON_NAMES = new Set<string>([
  'system.json', 'actors.json', 'classes.json', 'skills.json', 'items.json', 'weapons.json',
  'armors.json', 'enemies.json', 'states.json', 'commonevents.json', 'troops.json',
  'mapinfos.json', 'animations.json', 'tilesets.json',
]);
const FONT_EXT_RE = /\.(?:ttf|otf|ttc|woff|woff2)$/i;
const NON_ASCII_TEXT_RE = /[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/;

const MAX_GAME_ROOT_BFS_DEPTH = 3;
const MAX_GAME_ROOT_BFS_DIRS = 512;
export const GAME_ROOT_BFS_SKIP_DIRS = new Set([
  ...DEFAULT_STAGE_EXCLUDE_DIRS,
  '__macosx', 'backup', 'backups', '.papercup_backup', 'papercup_backup', 'tmp', '_distill',
]);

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

export function isRpgMakerEngine(engine: string | null | undefined): boolean {
  const norm = String(engine ?? '').trim().toLowerCase();
  return RPGMAKER_ENGINE_IDS.has(norm);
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

export function joinPosixRel(prefix: string, rel: string): string {
  const cleanPrefix = toPosixRel(prefix).replace(/\/+$/g, '');
  const cleanRel = toPosixRel(rel).replace(/\/+$/g, '');
  if (!cleanPrefix || cleanPrefix === '.') return cleanRel || '.';
  if (!cleanRel || cleanRel === '.') return cleanPrefix;
  return `${cleanPrefix}/${cleanRel}`;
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

export function listMapFilesSorted(dataDirAbs: string): string[] {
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
      const rel = toPosixRel(path.join(fontsDirRel, ent.name));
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

  const tallyPagedItems = (items: unknown) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const pages = (item as Record<string, unknown>).pages;
      if (!Array.isArray(pages)) continue;
      for (const page of pages) {
        if (page && typeof page === 'object' && !Array.isArray(page)) {
          tallyList((page as Record<string, unknown>).list);
        }
      }
    }
  };

  const dataDirAbs = path.join(gameDir, dataDirRel);
  for (const mf of mapFiles) {
    tallyPagedItems(readJsonObjectSafe<Record<string, unknown>>(path.join(dataDirAbs, mf), MAX_JSON_FILE_BYTES)?.events);
  }
  const ceObj = readJsonSafe(path.join(dataDirAbs, 'CommonEvents.json'), MAX_JSON_FILE_BYTES);
  if (Array.isArray(ceObj)) {
    for (const ce of ceObj) {
      if (ce && typeof ce === 'object' && !Array.isArray(ce)) tallyList((ce as Record<string, unknown>).list);
    }
  }
  tallyPagedItems(readJsonSafe(path.join(dataDirAbs, 'Troops.json'), MAX_JSON_FILE_BYTES));

  return {
    enabledPluginCount: pluginsScan.enabledPluginCount,
    pluginsWithNonAsciiParams: pluginsScan.pluginsWithNonAsciiParams,
    pluginCommandCount,
    pluginCommandNonAsciiCount,
    inlineScriptNonAsciiCount,
  };
}

export function bfsShallowestGameRoots<T>(
  rootDir: string,
  probe: (relDir: string) => T | null,
  options: { stopOnFirst?: boolean; skipDirName?: (lowerName: string) => boolean } = {}
): T[] {
  if (!safeIsDir(rootDir)) return [];
  let currentLevel: string[] = ['.'];
  let visitedDirs = 0;

  for (let depth = 0; depth <= MAX_GAME_ROOT_BFS_DEPTH && currentLevel.length > 0; depth++) {
    const matches: T[] = [];
    const nextLevel: string[] = [];

    for (const relDir of currentLevel) {
      if (visitedDirs >= MAX_GAME_ROOT_BFS_DIRS) break;
      visitedDirs += 1;
      const hit = probe(relDir);
      if (hit !== null) {
        matches.push(hit);
        if (options.stopOnFirst) return matches;
      } else if (depth < MAX_GAME_ROOT_BFS_DEPTH) {
        const absDir = relDir === '.' ? rootDir : path.join(rootDir, ...relDir.split('/'));
        if (!safeIsDir(absDir)) continue;
        try {
          for (const ent of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
            const low = ent.name.toLowerCase();
            if (GAME_ROOT_BFS_SKIP_DIRS.has(low) || options.skipDirName?.(low)) continue;
            if (isSymlinkPath(path.join(absDir, ent.name))) continue;
            nextLevel.push(joinPosixRel(relDir, ent.name));
          }
        } catch {
          // ignore unreadable dir
        }
      }
    }

    if (matches.length > 0) return matches;
    currentLevel = nextLevel;
  }
  return [];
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
    const localSysRel = toPosixRel(path.join(cand.dataDirRel, 'System.json'));
    const sys = readJsonObjectSafe<Record<string, unknown>>(path.join(gameDirAbs, localSysRel), MAX_JSON_FILE_BYTES);
    if (!sys) continue;

    const hasTerms = Boolean(sys.terms && typeof sys.terms === 'object' && !Array.isArray(sys.terms));
    if (!hasTerms && (typeof sys.startMapId !== 'number' || typeof sys.gameTitle !== 'string')) continue;

    const hasRmmzCore = safeIsFile(path.join(gameDirAbs, cand.jsDirRel, 'rmmz_core.js'));
    const coreMarkers = [
      path.join(gameDirAbs, cand.jsDirRel, 'rpg_core.js'),
      path.join(gameDirAbs, cand.jsDirRel, 'plugins.js'),
      cand.contentRootRel === '.' ? path.join(gameDirAbs, 'index.html') : path.join(gameDirAbs, cand.contentRootRel, 'index.html'),
      path.join(gameDirAbs, 'package.json'),
      path.join(gameDirAbs, cand.dataDirRel, 'MapInfos.json'),
    ];
    if (!hasRmmzCore && !coreMarkers.some((p) => safeIsFile(p))) continue;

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
  const matches = bfsShallowestGameRoots(root, (relDir) => detectRpgMakerProjectAtDir(root, relDir, options));
  if (matches.length > 1) throw new RpgMakerAmbiguousRootError(matches.map((m) => m.gameRootRel));
  return matches[0] ?? null;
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
  const pkg = readJsonObjectSafe<Record<string, unknown>>(path.join(gameDirAbs, 'package.json'), 512 * 1024);
  if (pkg) {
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
  return bfsShallowestGameRoots(root, (relDir) => detectPackedRpgMakerHintAtDir(root, relDir), { stopOnFirst: true })[0] ?? null;
}

/* ========================= Unity Structural Detection ========================= */

export const UNITY_LOOSE_FORMATS = ['naninovel', 'utage_table', 'ink_json'] as const;
export type UnityLooseScriptFormat = (typeof UNITY_LOOSE_FORMATS)[number];
export type UnityBackend = 'mono' | 'il2cpp' | 'unknown';
export type UnityVnFramework = 'utage' | 'naninovel' | 'fungus' | 'ink' | 'yarn';
export type UnityFontTier = 'tmp_sdf_static' | 'legacy_font' | 'mixed_tmp_and_legacy' | 'unknown';
export type UnityLocalizationTier =
  | 'direct_loose'
  | 'assetbundle_unitypy'
  | 'il2cpp_needs_triage'
  | 'encrypted_manual_triage';

export interface UnityLooseScriptInfo {
  relPath: string;
  format: UnityLooseScriptFormat;
}

export interface UnityDetectionResult {
  engine: 'unity';
  gameRootRel: string;
  dataDirRel: string;
  defaultExe: string | null;
  unityVersion: string | null;
  unityMajor: number | null;
  backend: UnityBackend;
  il2cppMetadataRel: string | null;
  il2cppMetadataEncrypted: boolean;
  frameworks: UnityVnFramework[];
  hasAddressables: boolean;
  plainUnityFsBundles: string[];
  suspiciousEncryptedBundles: string[];
  looseScripts: UnityLooseScriptInfo[];
  fontTier: UnityFontTier;
  hasTextMeshPro: boolean;
  bundledLooseFonts: string[];
  fontGuidance: string;
  tier: UnityLocalizationTier;
  triageSummary: string;
}

export class UnityAmbiguousRootError extends Error {
  readonly candidates: string[];

  constructor(candidates: string[]) {
    super(
      `发现多个 Unity 游戏目录候选：[${candidates.join(', ')}]；请将工作区直接指向单个游戏目录以避免误匹配。`
    );
    this.name = 'UnityAmbiguousRootError';
    this.candidates = candidates;
  }
}

const IL2CPP_METADATA_MAGIC = Buffer.from([0xaf, 0x1b, 0xb1, 0xfa]); // 0xFAB11BAF little-endian
const UNITY_VERSION_RE = /\b((?:5|20[12]\d|600\d)\.\d+\.\d+[a-z]\d+)\b/;
const UNITY_SKIP_EXES = new Set([
  'unitycrashhandler64.exe', 'unitycrashhandler32.exe', 'crashreportclient.exe',
  'unins000.exe', 'uninstall.exe', 'setup.exe',
]);
const BUNDLE_EXTS = new Set(['.bundle', '.unity3d', '.ab', '.assetbundle']);
const FONT_EXTS = new Set(['.ttf', '.otf', '.ttc']);
const MAX_STREAMING_SCAN = 2048;

export function parseDelimitedLine(line: string, delim: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"' && cur.length === 0) {
      inQuotes = true;
    } else if (ch === delim) {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

function readHeadBytes(filePath: string, maxBytes: number): Buffer {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    const len = Math.min(maxBytes, Math.max(0, st.size));
    if (len === 0) return Buffer.alloc(0);
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, n);
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function extractUnityVersionFromFile(filePath: string): string | null {
  const head = readHeadBytes(filePath, 4096);
  if (head.length === 0) return null;
  const ascii = head.toString('latin1');
  const m = UNITY_VERSION_RE.exec(ascii);
  return m ? m[1] : null;
}

function parseUnityMajor(version: string | null): number | null {
  if (!version) return null;
  const first = version.split('.')[0];
  const n = Number.parseInt(first, 10);
  return Number.isFinite(n) ? n : null;
}

function findUnityDataDirInCandidate(dir: string): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return null;
  }

  const dataDirs = entries.filter(
    (e) => e.isDirectory() && /_Data$/i.test(e.name) && !isSymlinkPath(path.join(dir, e.name))
  );
  if (dataDirs.length === 0) return null;

  const hasUnityPlayer = entries.some(
    (e) => e.isFile() && e.name.toLowerCase() === 'unityplayer.dll' && !isSymlinkPath(path.join(dir, e.name))
  );

  for (const d of dataDirs) {
    const absData = path.join(dir, d.name);
    const hasCore =
      fs.existsSync(path.join(absData, 'globalgamemanagers')) ||
      fs.existsSync(path.join(absData, 'data.unity3d')) ||
      fs.existsSync(path.join(absData, 'resources.assets')) ||
      fs.existsSync(path.join(absData, 'Managed')) ||
      fs.existsSync(path.join(absData, 'il2cpp_data')) ||
      fs.existsSync(path.join(absData, 'StreamingAssets'));
    if (hasCore || hasUnityPlayer) {
      return absData;
    }
  }
  return null;
}

function locateUnityGameRoot(workspace: string): { rootAbs: string; dataAbs: string } | null {
  const ws = realpathSafe(workspace);
  const matches = bfsShallowestGameRoots(
    ws,
    (relDir) => {
      const rootAbs = relDir === '.' ? ws : path.join(ws, ...relDir.split('/'));
      const dataAbs = findUnityDataDirInCandidate(rootAbs);
      return dataAbs ? { rootAbs, dataAbs } : null;
    },
    { skipDirName: (low) => /_data$/i.test(low) }
  );
  if (matches.length > 1) {
    throw new UnityAmbiguousRootError(matches.map((m) => toPosixRel(path.relative(ws, m.rootAbs)) || '.').sort());
  }
  return matches[0] ?? null;
}

function readAssemblyNames(dataAbs: string): string[] {
  const names = new Set<string>();
  const managedDir = path.join(dataAbs, 'Managed');
  if (safeIsDir(managedDir)) {
    try {
      for (const ent of fs.readdirSync(managedDir, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.toLowerCase().endsWith('.dll')) names.add(ent.name);
      }
    } catch {
      // ignore
    }
  }
  const parsed = readJsonObjectSafe<{ names?: unknown }>(path.join(dataAbs, 'ScriptingAssemblies.json'));
  if (Array.isArray(parsed?.names)) {
    for (const n of parsed.names) {
      if (typeof n === 'string' && n.trim()) names.add(n.trim());
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

function looksLikeUtageScenarioTable(filePath: string): boolean {
  const head = readHeadBytes(filePath, 4096);
  if (head.length === 0 || head.includes(0x00)) return false;
  const text = head.toString('utf8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('//'));
  if (lines.length < 2) return false;
  const delim = filePath.toLowerCase().endsWith('.tsv') ? '\t' : ',';
  const headerCells = parseDelimitedLine(lines[0], delim).map((c) => c.trim().toLowerCase());
  if (headerCells.length < 2) return false;
  const hasTextCol = headerCells.some((c) => c === 'text' || c === 'japanese' || c === 'ja' || c === 'dialogue');
  const hasCommandOrArg = headerCells.some(
    (c) => c === 'command' || c === 'arg1' || c === 'speaker' || c === 'character' || c === 'name'
  );
  return hasTextCol && hasCommandOrArg;
}

function looksLikeInkJson(filePath: string): boolean {
  const head = readHeadBytes(filePath, 4096);
  if (head.length === 0 || head.includes(0x00)) return false;
  const text = head.toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (!text.startsWith('{')) return false;
  return text.includes('"inkVersion"') && text.includes('"root"');
}

function buildFontGuidance(
  fontTier: UnityFontTier,
  unityVersion: string | null,
  unityMajor: number | null,
  backend: UnityBackend
): string {
  const verLabel = unityVersion || (unityMajor ? `Unity ${unityMajor}` : 'Unknown Unity version');
  if (fontTier === 'tmp_sdf_static' || fontTier === 'mixed_tmp_and_legacy') {
    const tmpTag =
      unityMajor && unityMajor >= 6000
        ? 'Unity 6 (u6000)'
        : unityMajor && unityMajor >= 2022
          ? 'Unity 2022+'
          : unityMajor && unityMajor >= 2019
            ? 'Unity 2019–2021 (u2019)'
            : 'Unity 2018 or earlier';
    const bepHint =
      backend === 'il2cpp'
        ? 'BepInEx 6 (IL2CPP) + 匹配版本的 TMP_FontAsset Fallback AssetBundle'
        : 'BepInEx 5 (Mono) + 匹配版本的 TMP_FontAsset Fallback AssetBundle';
    return `检测到 TextMeshPro (TMP_FontAsset, ${verLabel})：静态 SDF 图集缺中文字形无法通过普通 .ttf 补字修复，需配置 Dynamic Fallback 或 ${bepHint}（目标版本组：${tmpTag}）`;
  }
  if (fontTier === 'legacy_font') {
    return `检测到 Legacy TTF/OTF 字体（${verLabel}）：可直接用 vn_patch_font 补字或通过 UnityPy 替换 Font 资产。`;
  }
  return `未在元数据中明确确认字库类型（${verLabel}）：实机冒烟若出现中文字形豆腐块，请用 UnityPy inspect 检查是否存在 TMP_FontAsset。`;
}

/**
 * Detect Unity Visual Novel project layout, scripting backend (Mono vs IL2CPP),
 * Unity version, VN frameworks, loose plaintext scripts, bundle encryption,
 * and Legacy vs TextMeshPro font triage.
 */
export function detectUnityProject(workspace: string): UnityDetectionResult | null {
  const ws = realpathSafe(workspace);
  const located = locateUnityGameRoot(ws);
  if (!located) return null;

  const { rootAbs, dataAbs } = located;
  const gameRootRel = toPosixRel(path.relative(ws, rootAbs)) || '.';
  const dataDirRel = toPosixRel(path.relative(ws, dataAbs));
  const dataNameBase = path.basename(dataAbs).replace(/_Data$/i, '').toLowerCase();

  let defaultExe: string | null = null;
  try {
    const exes = fs
      .readdirSync(rootAbs, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.exe') && !UNITY_SKIP_EXES.has(e.name.toLowerCase()))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
    const exactMatch = exes.find((name) => name.slice(0, -4).toLowerCase() === dataNameBase);
    const chosen = exactMatch ?? exes[0] ?? null;
    if (chosen) defaultExe = toPosixRel(path.relative(ws, path.join(rootAbs, chosen)));
  } catch {
    // ignore
  }

  const metadataPath = path.join(dataAbs, 'il2cpp_data', 'Metadata', 'global-metadata.dat');
  let backend: UnityBackend = 'unknown';
  let il2cppMetadataRel: string | null = null;
  let il2cppMetadataEncrypted = false;

  if (safeIsFile(metadataPath)) {
    backend = 'il2cpp';
    il2cppMetadataRel = toPosixRel(path.relative(ws, metadataPath));
    const head4 = readHeadBytes(metadataPath, 4);
    il2cppMetadataEncrypted = head4.length < 4 || !head4.equals(IL2CPP_METADATA_MAGIC);
  } else if (safeIsFile(path.join(rootAbs, 'GameAssembly.dll'))) {
    backend = 'il2cpp';
  } else if (safeIsFile(path.join(dataAbs, 'Managed', 'Assembly-CSharp.dll')) || fs.existsSync(path.join(dataAbs, 'Managed'))) {
    backend = 'mono';
  }

  let unityVersion: string | null = null;
  for (const cand of ['globalgamemanagers', 'data.unity3d', 'resources.assets', 'sharedassets0.assets']) {
    const p = path.join(dataAbs, cand);
    if (safeIsFile(p)) {
      unityVersion = extractUnityVersionFromFile(p);
      if (unityVersion) break;
    }
  }

  const asmLower = readAssemblyNames(dataAbs).map((a) => a.toLowerCase());
  const frameworkSet = new Set<UnityVnFramework>();
  const fwRules: ReadonlyArray<readonly [UnityVnFramework, (a: string) => boolean]> = [
    ['utage', (a) => a.startsWith('utage') || a.includes('.utage')],
    ['naninovel', (a) => a.includes('naninovel')],
    ['fungus', (a) => a === 'fungus.dll' || a.startsWith('fungus.')],
    ['ink', (a) => a.includes('ink-engine') || a === 'ink.dll'],
    ['yarn', (a) => a.includes('yarnspinner')],
  ];
  for (const [fw, match] of fwRules) {
    if (asmLower.some(match)) frameworkSet.add(fw);
  }

  let hasTextMeshPro = asmLower.some((a) => a.includes('textmeshpro'));
  if (!hasTextMeshPro) {
    for (const cand of ['globalgamemanagers', 'resources.assets']) {
      const p = path.join(dataAbs, cand);
      if (!safeIsFile(p)) continue;
      const chunk = readHeadBytes(p, 512 * 1024).toString('latin1');
      if (chunk.includes('TMP_FontAsset') || chunk.includes('Unity.TextMeshPro')) {
        hasTextMeshPro = true;
        break;
      }
    }
  }

  const streamingDir = path.join(dataAbs, 'StreamingAssets');
  let hasAddressables = false;
  const plainUnityFsBundles: string[] = [];
  const suspiciousEncryptedBundles: string[] = [];
  const looseScripts: UnityLooseScriptInfo[] = [];
  const bundledLooseFonts: string[] = [];

  if (safeIsDir(streamingDir)) {
    let seen = 0;
    const walkStreaming = (cur: string, depth: number): void => {
      if (depth > 8 || seen >= MAX_STREAMING_SCAN) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const ent of entries) {
        if (seen >= MAX_STREAMING_SCAN) return;
        const full = path.join(cur, ent.name);
        if (isSymlinkPath(full)) continue;
        const low = ent.name.toLowerCase();
        if (ent.isDirectory()) {
          if (low.startsWith('.') || GAME_ROOT_BFS_SKIP_DIRS.has(low)) continue;
          walkStreaming(full, depth + 1);
          continue;
        }
        if (!ent.isFile()) continue;
        seen += 1;

        const relFromWs = toPosixRel(path.relative(ws, full));
        const ext = path.extname(low);

        if (
          (low === 'catalog.json' || low === 'catalog.bin' || low === 'settings.json') &&
          relFromWs.toLowerCase().includes('/streamingassets/aa/')
        ) {
          hasAddressables = true;
        }

        if (FONT_EXTS.has(ext)) {
          bundledLooseFonts.push(relFromWs);
          continue;
        }

        if (low.endsWith('.nani')) {
          frameworkSet.add('naninovel');
          looseScripts.push({ relPath: relFromWs, format: 'naninovel' });
          continue;
        }

        if (low.endsWith('.ink.json') || (ext === '.json' && looksLikeInkJson(full))) {
          frameworkSet.add('ink');
          looseScripts.push({ relPath: relFromWs, format: 'ink_json' });
          continue;
        }

        if (low.endsWith('.tsv') || low.endsWith('.csv')) {
          if (looksLikeUtageScenarioTable(full)) {
            frameworkSet.add('utage');
            looseScripts.push({ relPath: relFromWs, format: 'utage_table' });
            continue;
          }
        }

        if (low.endsWith('.yarn')) {
          frameworkSet.add('yarn');
          continue;
        }

        const head = readHeadBytes(full, 16);
        const headAscii = head.subarray(0, 8).toString('ascii');
        if (headAscii.startsWith('UnityFS') || headAscii.startsWith('UnityWeb') || headAscii.startsWith('UnityRaw')) {
          if (!unityVersion) {
            unityVersion = extractUnityVersionFromFile(full);
          }
          if (plainUnityFsBundles.length < 32) {
            plainUnityFsBundles.push(relFromWs);
          }
        } else if (BUNDLE_EXTS.has(ext) && head.length >= 8) {
          if (suspiciousEncryptedBundles.length < 16) {
            suspiciousEncryptedBundles.push(relFromWs);
          }
        }
      }
    };
    walkStreaming(streamingDir, 0);
  }

  const dataUnity3d = path.join(dataAbs, 'data.unity3d');
  if (!isSymlinkPath(dataUnity3d) && fs.existsSync(dataUnity3d)) {
    const head = readHeadBytes(dataUnity3d, 8).toString('ascii');
    if (head.startsWith('UnityFS')) {
      const rel = toPosixRel(path.relative(ws, dataUnity3d));
      if (!plainUnityFsBundles.includes(rel)) plainUnityFsBundles.unshift(rel);
    }
  }

  const unityMajor = parseUnityMajor(unityVersion);
  const frameworks = [...frameworkSet].sort();

  const fontTier: UnityFontTier =
    hasTextMeshPro && bundledLooseFonts.length > 0
      ? 'mixed_tmp_and_legacy'
      : hasTextMeshPro
        ? 'tmp_sdf_static'
        : bundledLooseFonts.length > 0
          ? 'legacy_font'
          : 'unknown';
  const fontGuidance = buildFontGuidance(fontTier, unityVersion, unityMajor, backend);

  let tier: UnityLocalizationTier;
  let triageSummary: string;
  if (looseScripts.length > 0) {
    tier = 'direct_loose';
    triageSummary = `发现 ${looseScripts.length} 个 StreamingAssets 外置明文剧本（${[...new Set(looseScripts.map((s) => s.format))].join('/')}），可直接走纯 Node 零依赖无损提取与增量写回，无需反汇编。`;
  } else if (il2cppMetadataEncrypted || (suspiciousEncryptedBundles.length > 0 && plainUnityFsBundles.length === 0)) {
    tier = 'encrypted_manual_triage';
    triageSummary = il2cppMetadataEncrypted
      ? '检测到 IL2CPP global-metadata.dat 非标准魔数（已加密/混淆），严禁盲目全量反汇编 GameAssembly.dll；请先经 vn_re_trace 或人工分析确认解密点或转用运行时文本拦截。'
      : `检测到 ${suspiciousEncryptedBundles.length} 个非 UnityFS 加密 AssetBundle，请先核验自定义封包头或通过逆向工具定位解密逻辑。`;
  } else if (
    plainUnityFsBundles.length > 0 ||
    fs.existsSync(path.join(dataAbs, 'resources.assets')) ||
    fs.existsSync(path.join(dataAbs, 'sharedassets0.assets'))
  ) {
    tier = backend === 'il2cpp' && frameworks.includes('utage') ? 'il2cpp_needs_triage' : 'assetbundle_unitypy';
    triageSummary =
      tier === 'il2cpp_needs_triage'
        ? 'IL2CPP + Utage 项目：先用 UnityPy inspect 检查 TextAsset 与 MonoBehaviour，如缺少 TypeTree 再用 Il2CppDumper 恢复结构定义（勿盲目反汇编 GameAssembly.dll）。'
        : '存在未加密 UnityFS AssetBundle / resources.assets：优先先用 tool_cache(action="probe") 检查 UnityPy 并通过 vn_run_script(runtime="python") 调用 UnityPy 读写 TextAsset，复杂结构可辅以 AssetRipper 只读导出定位。';
  } else {
    tier = backend === 'il2cpp' ? 'il2cpp_needs_triage' : 'assetbundle_unitypy';
    triageSummary = '常规 Unity 布局：请先使用 UnityPy inspect 或 AssetRipper 定位剧本资产所在容器。';
  }

  return {
    engine: 'unity',
    gameRootRel,
    dataDirRel,
    defaultExe,
    unityVersion,
    unityMajor,
    backend,
    il2cppMetadataRel,
    il2cppMetadataEncrypted,
    frameworks,
    hasAddressables,
    plainUnityFsBundles,
    suspiciousEncryptedBundles,
    looseScripts,
    fontTier,
    hasTextMeshPro,
    bundledLooseFonts,
    fontGuidance,
    tier,
    triageSummary,
  };
}

export function formatUnityDetectionLines(det: UnityDetectionResult): string[] {
  const lines: string[] = [];
  const metaParts: string[] = [
    ...(det.gameRootRel !== '.' ? [`gameRoot=${det.gameRootRel}`] : []),
    `data=${det.dataDirRel}`,
    `backend=${det.backend}`,
    `version=${det.unityVersion || 'unknown'}`,
    ...(det.defaultExe ? [`exe=${det.defaultExe}`] : []),
    ...(det.hasAddressables ? ['addressables=true'] : []),
    ...(det.il2cppMetadataEncrypted ? ['il2cppMetadata=ENCRYPTED'] : []),
  ];
  lines.push(`unity_meta  ${metaParts.join('  ')}`);

  if (det.frameworks.length > 0 || det.looseScripts.length > 0) {
    const fwPart = det.frameworks.length > 0 ? `frameworks=[${det.frameworks.join(', ')}]` : 'frameworks=[]';
    const loosePart = `looseScripts=${det.looseScripts.length}`;
    const bundlePart = `unityFsBundles=${det.plainUnityFsBundles.length}`;
    const encPart = det.suspiciousEncryptedBundles.length > 0 ? `  encryptedBundles=${det.suspiciousEncryptedBundles.length}` : '';
    lines.push(`unity_framework  ${fwPart}  ${loosePart}  ${bundlePart}${encPart}`);
  }

  lines.push(`unity_font_triage  tier=${det.fontTier}  hasTMP=${det.hasTextMeshPro}  ${det.fontGuidance}`);
  lines.push(`unity_tier  ${det.tier}  ${det.triageSummary}`);
  return lines;
}
