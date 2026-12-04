/**
 * Pure Node.js SFNT/TTC font inspection, bundled font coverage scanning,
 * patched font manifest persistence, and fallback font / patch script resolution.
 *
 * Zero external npm dependencies and zero network requests.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWorkspacePaths } from './workspace-paths.js';

export interface FontInspectionResult {
  familyName: string;
  fullName: string;
  unitsPerEm: number;
  xAvgCharWidth: number;
  avgWidthRatio: number;
  isFixedPitch: boolean;
  hasShiftJisCodePage: boolean;
  hasGb2312CodePage: boolean;
  cjkAdvanceWidth: number | null;
  glyphCount: number;
  mappedCodepoints: Set<number>;
}

export interface BundledFontCoverageEntry {
  relPath: string;
  familyName: string;
  bytes: number;
  unitsPerEm: number;
  xAvgCharWidth: number;
  avgWidthRatio: number;
  hasShiftJisCodePage: boolean;
  hasGb2312CodePage: boolean;
  probeTotalCount: number;
  probeMissingCount: number;
  missingSamples: string[];
  needsPatch: boolean;
  alreadyPatched: boolean;
}

export type FontRemapMode = 'none' | 'sjis_fullwidth_slots';

export interface CharRemapManifest {
  schema: 1;
  mode: FontRemapMode;
  base_family: string;
  remapped_count: number;
  overflow_count: number;
  char_map: Record<string, string>;
}

export interface PatchedFontEntry {
  install_rel: string;
  patched_rel: string;
  base_sha256: string;
  sha256: string;
  bytes: number;
  base_family: string;
  fallback_font: string;
  added_glyphs: number;
  still_missing_count: number;
  created_at: string;
  remap_mode?: FontRemapMode;
  remapped_count?: number;
  remap_rel?: string;
  private_family?: string;
  requires_proxy_load?: boolean;
  source_kind?: 'bundled' | 'system';
}

export interface PatchedFontManifest {
  schema: 1;
  updated_at: string;
  entries: PatchedFontEntry[];
}

export interface AdapterFontArtifactRef {
  kind?: string;
  patch_rel: string;
  install_rel: string;
  action?: string;
  source_archive?: string;
}

/**
 * 60 high-frequency Simplified Chinese characters absent from JIS X 0208 (CP932),
 * ensuring Japanese-only bundled fonts reliably report missing target glyphs.
 */
export const ZH_SC_ONLY_PROBE_CHARS =
  '你这说话经读懂请样诉们过还对时么吗现实发东车门长书问爱语针为产开见进种给认让买卖飞马鸟鱼龙风电头边运达选连陈张刘杨赵';

const FONT_EXTS = new Set(['.ttf', '.otf', '.ttc']);

const EXCLUDED_SCAN_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.papercup',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'patch',
  'backup',
  'backups',
  '.papercup_backup',
  'papercup_backup',
  'unpacked',
  'build',
  'work',
  'results',
  'release',
  'tmp',
]);

const MAX_FONT_BYTES = 128 * 1024 * 1024;
const MAX_SCAN_DEPTH = 6;
const MAX_MISSING_SAMPLES = 24;

function isSymlinkLocal(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function sha256HexLocal(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeRelKey(rel: string): string {
  const cleaned = rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function isInsideRoot(rootDir: string, candidate: string): boolean {
  const base = path.resolve(rootDir);
  const abs = path.resolve(candidate);
  const rel = path.relative(base, abs);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function decodeUtf16Be(slice: Buffer): string {
  const len = slice.length - (slice.length % 2);
  let out = '';
  for (let i = 0; i < len; i += 2) {
    const code = slice.readUInt16BE(i);
    if (code !== 0) out += String.fromCharCode(code);
  }
  return out.trim();
}

function isValidSfntSignature(buf: Buffer, offset: number): boolean {
  if (offset < 0 || offset + 12 > buf.length) return false;
  const tag = buf.readUInt32BE(offset);
  // 0x00010000 (TrueType), 'OTTO' (CFF/OTF), 'true' (Apple TrueType), 'typ1'
  return tag === 0x00010000 || tag === 0x4f54544f || tag === 0x74727565 || tag === 0x74797031;
}

interface SfntTable {
  offset: number;
  length: number;
}

function parseNameTable(
  buf: Buffer,
  table: SfntTable
): { familyName: string; fullName: string } {
  if (table.length < 6 || table.offset + 6 > buf.length) {
    return { familyName: '', fullName: '' };
  }
  const count = buf.readUInt16BE(table.offset + 2);
  const storageOffset = buf.readUInt16BE(table.offset + 4);
  const recordsStart = table.offset + 6;
  const storageStart = table.offset + storageOffset;
  if (recordsStart + count * 12 > table.offset + table.length || storageStart > buf.length) {
    return { familyName: '', fullName: '' };
  }

  const pickBest = (targetNameId: number): string => {
    let bestScore = -1;
    let bestText = '';
    for (let i = 0; i < count; i++) {
      const recOff = recordsStart + i * 12;
      if (recOff + 12 > buf.length) break;
      const platformID = buf.readUInt16BE(recOff);
      const encodingID = buf.readUInt16BE(recOff + 2);
      const languageID = buf.readUInt16BE(recOff + 4);
      const nameID = buf.readUInt16BE(recOff + 6);
      const length = buf.readUInt16BE(recOff + 8);
      const stringOffset = buf.readUInt16BE(recOff + 10);
      if (nameID !== targetNameId || length === 0) continue;

      const strAbs = storageStart + stringOffset;
      if (strAbs < table.offset || strAbs + length > buf.length) continue;
      const slice = buf.subarray(strAbs, strAbs + length);

      let text = '';
      let score = 0;
      if (platformID === 3) {
        text = decodeUtf16Be(slice);
        score = 100;
        if (encodingID === 1 || encodingID === 10) score += 20;
        if (languageID === 0x0409) score += 10;
        else if (languageID === 0x0804 || languageID === 0x0411) score += 5;
      } else if (platformID === 0) {
        text = decodeUtf16Be(slice);
        score = 60;
      } else if (platformID === 1 && encodingID === 0) {
        text = slice.toString('latin1').replace(/\0+/g, '').trim();
        score = 40;
        if (languageID === 0) score += 5;
      }
      if (text && score > bestScore) {
        bestScore = score;
        bestText = text;
      }
    }
    return bestText;
  };

  const familyName = pickBest(1) || pickBest(16);
  const fullName = pickBest(4) || familyName;
  return { familyName, fullName };
}

function parseCmapFormat4(
  buf: Buffer,
  subOff: number,
  subLimit: number,
  mapped: Set<number>,
  glyphLookup: Map<number, number>
): void {
  if (subOff + 14 > subLimit) return;
  const subLen = buf.readUInt16BE(subOff + 2);
  const limit = Math.min(subLimit, subOff + subLen);
  const segCountX2 = buf.readUInt16BE(subOff + 6);
  const segCount = segCountX2 >> 1;
  if (segCount === 0) return;

  const endCodeOff = subOff + 14;
  const startCodeOff = endCodeOff + segCount * 2 + 2; // +2 reservedPad
  const idDeltaOff = startCodeOff + segCount * 2;
  const idRangeOffOff = idDeltaOff + segCount * 2;
  if (idRangeOffOff + segCount * 2 > limit) return;

  for (let i = 0; i < segCount; i++) {
    const endCode = buf.readUInt16BE(endCodeOff + i * 2);
    const startCode = buf.readUInt16BE(startCodeOff + i * 2);
    if (startCode === 0xffff && endCode === 0xffff) break;
    if (endCode < startCode) continue;
    const idDelta = buf.readInt16BE(idDeltaOff + i * 2);
    const idRangeOffset = buf.readUInt16BE(idRangeOffOff + i * 2);

    for (let cp = startCode; cp <= endCode; cp++) {
      let gid = 0;
      if (idRangeOffset === 0) {
        gid = (cp + idDelta) & 0xffff;
      } else {
        const addr = idRangeOffOff + i * 2 + idRangeOffset + (cp - startCode) * 2;
        if (addr + 2 > limit) break;
        const rawGid = buf.readUInt16BE(addr);
        gid = rawGid === 0 ? 0 : (rawGid + idDelta) & 0xffff;
      }
      if (gid !== 0) {
        mapped.add(cp);
        if (cp === 0x4e2d || cp === 0x6f22) {
          glyphLookup.set(cp, gid);
        }
      }
    }
  }
}

function parseCmapFormat12(
  buf: Buffer,
  subOff: number,
  subLimit: number,
  mapped: Set<number>,
  glyphLookup: Map<number, number>
): void {
  if (subOff + 16 > subLimit) return;
  const subLen = buf.readUInt32BE(subOff + 4);
  const limit = Math.min(subLimit, subOff + subLen);
  const numGroups = buf.readUInt32BE(subOff + 12);
  const groupsStart = subOff + 16;
  const maxGroups = Math.min(numGroups, Math.floor((limit - groupsStart) / 12));

  for (let i = 0; i < maxGroups; i++) {
    const gOff = groupsStart + i * 12;
    const startChar = buf.readUInt32BE(gOff);
    const endChar = Math.min(buf.readUInt32BE(gOff + 4), 0x10ffff);
    const startGlyph = buf.readUInt32BE(gOff + 8);
    if (endChar < startChar) continue;
    for (let cp = startChar; cp <= endChar; cp++) {
      const gid = startGlyph + (cp - startChar);
      if (gid !== 0) {
        mapped.add(cp);
        if (cp === 0x4e2d || cp === 0x6f22) {
          glyphLookup.set(cp, gid);
        }
      }
    }
  }
}

function parseCmapTable(
  buf: Buffer,
  table: SfntTable
): { mappedCodepoints: Set<number>; refGlyphLookup: Map<number, number> } {
  const mappedCodepoints = new Set<number>();
  const refGlyphLookup = new Map<number, number>();
  if (table.length < 4 || table.offset + 4 > buf.length) {
    return { mappedCodepoints, refGlyphLookup };
  }
  const tableEnd = Math.min(buf.length, table.offset + table.length);
  const numTables = buf.readUInt16BE(table.offset + 2);
  const recordsStart = table.offset + 4;
  if (recordsStart + numTables * 8 > tableEnd) {
    return { mappedCodepoints, refGlyphLookup };
  }

  const subtables: Array<{ priority: number; subOff: number; format: number }> = [];
  for (let i = 0; i < numTables; i++) {
    const recOff = recordsStart + i * 8;
    const platformID = buf.readUInt16BE(recOff);
    const encodingID = buf.readUInt16BE(recOff + 2);
    const relOff = buf.readUInt32BE(recOff + 4);
    const subOff = table.offset + relOff;
    if (subOff + 2 > tableEnd) continue;
    const format = buf.readUInt16BE(subOff);
    if (format !== 4 && format !== 12) continue;

    const isUnicode =
      platformID === 0 || (platformID === 3 && (encodingID === 1 || encodingID === 10));
    if (!isUnicode) continue;

    let priority = 10;
    if (platformID === 3 && encodingID === 10) priority = 100;
    else if (platformID === 0 && encodingID === 4) priority = 90;
    else if (platformID === 3 && encodingID === 1) priority = 80;
    else if (platformID === 0 && encodingID === 3) priority = 70;
    subtables.push({ priority, subOff, format });
  }

  // Parse lowest-priority first so highest-priority subtable wins refGlyphLookup entries
  subtables.sort((a, b) => a.priority - b.priority);
  for (const sub of subtables) {
    if (sub.format === 4) {
      parseCmapFormat4(buf, sub.subOff, tableEnd, mappedCodepoints, refGlyphLookup);
    } else if (sub.format === 12) {
      parseCmapFormat12(buf, sub.subOff, tableEnd, mappedCodepoints, refGlyphLookup);
    }
  }

  return { mappedCodepoints, refGlyphLookup };
}

function inspectSfntAtOffset(buf: Buffer, sfntOffset: number): FontInspectionResult {
  if (!isValidSfntSignature(buf, sfntOffset)) {
    throw new Error('Invalid SFNT font signature.');
  }
  const numTables = buf.readUInt16BE(sfntOffset + 4);
  const dirStart = sfntOffset + 12;
  if (dirStart + numTables * 16 > buf.length) {
    throw new Error('Truncated SFNT table directory.');
  }

  const tables = new Map<string, SfntTable>();
  for (let i = 0; i < numTables; i++) {
    const recOff = dirStart + i * 16;
    const tag = buf.subarray(recOff, recOff + 4).toString('latin1');
    const offset = buf.readUInt32BE(recOff + 8);
    const length = buf.readUInt32BE(recOff + 12);
    if (offset <= buf.length && offset + length <= buf.length) {
      tables.set(tag, { offset, length });
    }
  }

  const head = tables.get('head');
  const unitsPerEm = head && head.length >= 20 ? buf.readUInt16BE(head.offset + 18) : 1000;

  const maxp = tables.get('maxp');
  const glyphCount = maxp && maxp.length >= 6 ? buf.readUInt16BE(maxp.offset + 4) : 0;

  const post = tables.get('post');
  const isFixedPitch = post && post.length >= 16 ? buf.readUInt32BE(post.offset + 12) !== 0 : false;

  const os2 = tables.get('OS/2');
  const xAvgCharWidth = os2 && os2.length >= 4 ? buf.readInt16BE(os2.offset + 2) : 0;
  const os2Version = os2 && os2.length >= 2 ? buf.readUInt16BE(os2.offset) : 0;
  const ulCodePageRange1 =
    os2 && os2Version >= 1 && os2.length >= 82 ? buf.readUInt32BE(os2.offset + 78) : 0;
  const hasShiftJisCodePage = (ulCodePageRange1 & (1 << 17)) !== 0;
  const hasGb2312CodePage = (ulCodePageRange1 & (1 << 18)) !== 0;
  const avgWidthRatio = unitsPerEm > 0 ? xAvgCharWidth / unitsPerEm : 0;

  const nameTable = tables.get('name');
  const { familyName, fullName } = nameTable
    ? parseNameTable(buf, nameTable)
    : { familyName: '', fullName: '' };

  const cmapTable = tables.get('cmap');
  const { mappedCodepoints, refGlyphLookup } = cmapTable
    ? parseCmapTable(buf, cmapTable)
    : { mappedCodepoints: new Set<number>(), refGlyphLookup: new Map<number, number>() };

  let cjkAdvanceWidth: number | null = null;
  const hhea = tables.get('hhea');
  const hmtx = tables.get('hmtx');
  const refGid = refGlyphLookup.get(0x4e2d) ?? refGlyphLookup.get(0x6f22);
  if (refGid !== undefined && hhea && hhea.length >= 36 && hmtx) {
    const numberOfHMetrics = buf.readUInt16BE(hhea.offset + 34);
    if (numberOfHMetrics > 0) {
      const metricIdx = Math.min(refGid, numberOfHMetrics - 1);
      const metricOff = hmtx.offset + metricIdx * 4;
      if (metricOff + 2 <= hmtx.offset + hmtx.length) {
        cjkAdvanceWidth = buf.readUInt16BE(metricOff);
      }
    }
  }

  return {
    familyName,
    fullName,
    unitsPerEm,
    xAvgCharWidth,
    avgWidthRatio,
    isFixedPitch,
    hasShiftJisCodePage,
    hasGb2312CodePage,
    cjkAdvanceWidth,
    glyphCount,
    mappedCodepoints,
  };
}

/**
 * Pure TypeScript SFNT (.ttf/.otf) and TrueType Collection (.ttc) parser.
 */
export function inspectFontBuffer(buf: Buffer): FontInspectionResult {
  if (buf.length < 12) {
    throw new Error('Font buffer is too small.');
  }
  const magic = buf.subarray(0, 4).toString('latin1');
  if (magic === 'ttcf') {
    const numFonts = buf.readUInt32BE(8);
    if (numFonts === 0 || 12 + numFonts * 4 > buf.length) {
      throw new Error('Invalid TTC header.');
    }
    let firstValid: FontInspectionResult | null = null;
    for (let i = 0; i < numFonts; i++) {
      const faceOffset = buf.readUInt32BE(12 + i * 4);
      try {
        const res = inspectSfntAtOffset(buf, faceOffset);
        if (!firstValid) firstValid = res;
        if (res.mappedCodepoints.size > 0) return res;
      } catch {
        // try next face
      }
    }
    if (firstValid) return firstValid;
    throw new Error('No valid SFNT face found inside TTC.');
  }
  return inspectSfntAtOffset(buf, 0);
}

/**
 * Collect unique non-ASCII target characters from existing translated JSONL files
 * in `.papercup/data/results/*.jsonl` and `.papercup/tmp/work/out/*.jsonl`.
 */
export function collectWorkspaceTargetChars(workspace: string): string[] {
  const wsPaths = resolveWorkspacePaths(workspace);
  const dirs = [wsPaths.resultsDir, wsPaths.workOutDir];
  const seen = new Set<number>();
  const chars: string[] = [];

  for (const dir of dirs) {
    if (isSymlinkLocal(dir) || !fs.existsSync(dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.jsonl')) continue;
      const full = path.join(dir, ent.name);
      if (isSymlinkLocal(full)) continue;
      let content = '';
      try {
        content = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('{')) continue;
        try {
          const row = JSON.parse(trimmed) as Record<string, unknown>;
          const target = typeof row.target === 'string' ? row.target : '';
          if (!target) continue;
          for (const ch of target) {
            const cp = ch.codePointAt(0);
            if (cp === undefined || cp < 0x80) continue;
            if (!seen.has(cp)) {
              seen.add(cp);
              chars.push(ch);
            }
          }
        } catch {
          // ignore malformed JSONL line
        }
      }
    }
  }
  return chars;
}

function buildProbeCharset(workspace: string, targetLang?: string): number[] {
  const lang = (targetLang ?? 'zh-CN').trim().toLowerCase();
  const isZh = !lang || /^zh(?:[-_]|$)/.test(lang);
  const codepoints: number[] = [];
  const seen = new Set<number>();

  const pushChar = (ch: string) => {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x80 || seen.has(cp)) return;
    seen.add(cp);
    codepoints.push(cp);
  };

  if (isZh) {
    for (const ch of ZH_SC_ONLY_PROBE_CHARS) {
      pushChar(ch);
    }
  }
  for (const ch of collectWorkspaceTargetChars(workspace)) {
    pushChar(ch);
  }
  return codepoints;
}

export function loadPatchedFontManifest(workspace: string): PatchedFontManifest {
  const wsPaths = resolveWorkspacePaths(workspace);
  const manifestPath = wsPaths.fontsManifestFile;
  const empty: PatchedFontManifest = { schema: 1, updated_at: '', entries: [] };
  if (isSymlinkLocal(manifestPath) || !fs.existsSync(manifestPath)) return empty;
  try {
    const st = fs.statSync(manifestPath);
    if (!st.isFile()) return empty;
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) return empty;
    const entries: PatchedFontEntry[] = [];
    for (const item of raw.entries) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const installRel = typeof rec.install_rel === 'string' ? rec.install_rel.trim() : '';
      const patchedRel = typeof rec.patched_rel === 'string' ? rec.patched_rel.trim() : '';
      const sha256 = typeof rec.sha256 === 'string' ? rec.sha256.trim().toLowerCase() : '';
      if (!installRel || !patchedRel || !sha256) continue;
      const remapMode: FontRemapMode | undefined =
        rec.remap_mode === 'none' || rec.remap_mode === 'sjis_fullwidth_slots'
          ? rec.remap_mode
          : undefined;
      const remappedCount =
        typeof rec.remapped_count === 'number' && Number.isFinite(rec.remapped_count)
          ? rec.remapped_count
          : undefined;
      const remapRel =
        typeof rec.remap_rel === 'string' && rec.remap_rel.trim() ? rec.remap_rel.trim() : undefined;
      const privateFamily =
        typeof rec.private_family === 'string' && rec.private_family.trim()
          ? rec.private_family.trim()
          : undefined;
      const requiresProxyLoad =
        typeof rec.requires_proxy_load === 'boolean' ? rec.requires_proxy_load : undefined;
      const sourceKind: 'bundled' | 'system' | undefined =
        rec.source_kind === 'bundled' || rec.source_kind === 'system' ? rec.source_kind : undefined;
      entries.push({
        install_rel: installRel,
        patched_rel: patchedRel,
        base_sha256: typeof rec.base_sha256 === 'string' ? rec.base_sha256.trim().toLowerCase() : '',
        sha256,
        bytes: Number(rec.bytes ?? 0),
        base_family: typeof rec.base_family === 'string' ? rec.base_family : '',
        fallback_font: typeof rec.fallback_font === 'string' ? rec.fallback_font : '',
        added_glyphs: Number(rec.added_glyphs ?? 0),
        still_missing_count: Number(rec.still_missing_count ?? 0),
        created_at: typeof rec.created_at === 'string' ? rec.created_at : '',
        ...(remapMode ? { remap_mode: remapMode } : {}),
        ...(remappedCount !== undefined ? { remapped_count: remappedCount } : {}),
        ...(remapRel ? { remap_rel: remapRel } : {}),
        ...(privateFamily ? { private_family: privateFamily } : {}),
        ...(requiresProxyLoad !== undefined ? { requires_proxy_load: requiresProxyLoad } : {}),
        ...(sourceKind ? { source_kind: sourceKind } : {}),
      });
    }
    return {
      schema: 1,
      updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : '',
      entries,
    };
  } catch {
    return empty;
  }
}

export function savePatchedFontManifest(workspace: string, manifest: PatchedFontManifest): void {
  const wsPaths = resolveWorkspacePaths(workspace);
  const manifestPath = wsPaths.fontsManifestFile;
  if (isSymlinkLocal(manifestPath)) {
    throw new Error(`Font manifest path cannot be a symlink: ${manifestPath}`);
  }
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const payload: PatchedFontManifest = {
    schema: 1,
    updated_at: manifest.updated_at || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    entries: manifest.entries,
  };
  const tmp = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, manifestPath);
  } catch (err) {
    if (fs.existsSync(tmp)) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }
}

/**
 * Resolve a valid patched font file on disk matching a `PatchedFontEntry`'s SHA-256 and bounds.
 */
export function resolvePatchedFontFile(workspace: string, entry: PatchedFontEntry): string | null {
  const wsPaths = resolveWorkspacePaths(workspace);
  const relClean = entry.patched_rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!relClean || relClean.includes('\x00')) return null;

  const candidates = [
    path.resolve(wsPaths.fontsDataDir, relClean),
    path.resolve(wsPaths.root, relClean),
  ];
  const roots = [wsPaths.fontsDataDir, wsPaths.root];

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    if (!isInsideRoot(roots[i], cand)) continue;
    if (isSymlinkLocal(cand) || !fs.existsSync(cand)) continue;
    try {
      const st = fs.statSync(cand);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_FONT_BYTES) continue;
      if (entry.bytes > 0 && st.size !== entry.bytes) continue;
      const buf = fs.readFileSync(cand);
      if (sha256HexLocal(buf) !== entry.sha256.toLowerCase()) continue;
      return cand;
    } catch {
      continue;
    }
  }
  return null;
}

export function scanWorkspaceBundledFonts(
  workspace: string,
  targetLang?: string
): BundledFontCoverageEntry[] {
  const wsPaths = resolveWorkspacePaths(workspace);
  const root = wsPaths.root;
  if (isSymlinkLocal(root) || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return [];
  }

  const probeCodepoints = buildProbeCharset(root, targetLang);
  const manifest = loadPatchedFontManifest(root);
  const manifestByRel = new Map<string, PatchedFontEntry>();
  const manifestByBaseSha = new Map<string, PatchedFontEntry>();
  for (const entry of manifest.entries) {
    manifestByRel.set(normalizeRelKey(entry.install_rel), entry);
    if (typeof entry.base_sha256 === 'string' && entry.base_sha256.trim()) {
      const shaKey = entry.base_sha256.trim().toLowerCase();
      if (!manifestByBaseSha.has(shaKey)) {
        manifestByBaseSha.set(shaKey, entry);
      }
    }
  }

  const fontFiles: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      if (isSymlinkLocal(full)) continue;
      if (ent.isDirectory()) {
        const low = ent.name.toLowerCase();
        if (ent.name.startsWith('.') || EXCLUDED_SCAN_DIRS.has(low)) continue;
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (FONT_EXTS.has(ext)) {
          fontFiles.push(full);
        }
      }
    }
  };
  walk(root, 0);

  const results: BundledFontCoverageEntry[] = [];
  for (const full of fontFiles) {
    let st: fs.Stats;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size <= 12 || st.size > MAX_FONT_BYTES) continue;

    let buf: Buffer;
    let info: FontInspectionResult;
    try {
      buf = fs.readFileSync(full);
      info = inspectFontBuffer(buf);
    } catch {
      continue;
    }

    const relPath = path.relative(root, full).replace(/\\/g, '/');
    const fileSha = sha256HexLocal(buf);

    const missingChars: string[] = [];
    for (const cp of probeCodepoints) {
      if (!info.mappedCodepoints.has(cp)) {
        missingChars.push(String.fromCodePoint(cp));
      }
    }

    let alreadyPatched = false;
    let patchedMissingCount = missingChars.length;
    const matchedEntry =
      manifestByRel.get(normalizeRelKey(relPath)) ?? manifestByBaseSha.get(fileSha.toLowerCase());
    if (matchedEntry) {
      const patchedFile = resolvePatchedFontFile(root, matchedEntry);
      if (
        patchedFile &&
        (!matchedEntry.base_sha256 ||
          matchedEntry.base_sha256 === fileSha ||
          matchedEntry.sha256 === fileSha)
      ) {
        alreadyPatched = true;
        try {
          const patchedInfo = inspectFontBuffer(fs.readFileSync(patchedFile));
          patchedMissingCount = 0;
          for (const cp of probeCodepoints) {
            if (!patchedInfo.mappedCodepoints.has(cp)) {
              patchedMissingCount++;
            }
          }
        } catch {
          alreadyPatched = false;
        }
      }
    }

    const needsPatch = alreadyPatched ? patchedMissingCount > 0 : missingChars.length > 0;

    results.push({
      relPath,
      familyName: info.familyName,
      bytes: st.size,
      unitsPerEm: info.unitsPerEm,
      xAvgCharWidth: info.xAvgCharWidth,
      avgWidthRatio: info.avgWidthRatio,
      hasShiftJisCodePage: info.hasShiftJisCodePage,
      hasGb2312CodePage: info.hasGb2312CodePage,
      probeTotalCount: probeCodepoints.length,
      probeMissingCount: missingChars.length,
      missingSamples: missingChars.slice(0, MAX_MISSING_SAMPLES),
      needsPatch,
      alreadyPatched,
    });
  }

  return results;
}

const ARCHIVE_PATCH_EXT_RE = /\.(?:xp3|rpa|pck|nsa|sar|ypf|cpk|arc|pak)$/i;
const FONT_WEIGHT_STYLE_SUFFIX_RE =
  /(?:^|[-_\s.]|(?<=[a-z0-9]))(regular|medium|bold|semibold|demibold|light|thin|black|heavy|italic)$/i;
const FONT_CACHE_CONFIG_EXTS = new Set(['.tbl', '.ini', '.lua']);
const FONT_CACHE_PATH_RE = /_font_cache|font_cache|(?:^|[^a-z0-9])fcache(?:$|[^a-z0-9])/i;
const FONT_CACHE_KEY_RE = /(?:^|[\s,{[\]"'])(fcache_path|font_cache|_font_cache|fcache)(?:[\]"'\s]*)[=:](.+)$/i;
const FONT_CACHE_ANY_TOKEN_RE = /(?:_font_cache|font_cache|\bfcache_path\b|\bfcache\b)/i;
const PRE_RENDERED_FONT_EXTS = new Set(['.tft', '.fnt']);
const PRE_RENDERED_FONT_NAME_RE = /(?:font_atlas|bitmap_font|glyph_atlas|font-atlas|bitmap-font|glyph-atlas)/i;
const FONT_OVERRIDE_CONFIG_NAME_RE = /(?:font[-_]?(?:list|map|override|config)|fontlist|fontmap|fontconfig)/i;
const FONT_OVERRIDE_CONFIG_EXTS = new Set([
  '.tbl',
  '.ini',
  '.lua',
  '.tjs',
  '.ks',
  '.cfg',
  '.json',
  '.xml',
  '.txt',
  '.csv',
]);
const TMP_SCAN_EXCLUDED_DIRS = new Set(['smoke', 'diagnostics', 're-trace', 'work', 'adapter-probe', 'probe']);
const MAX_TMP_SCAN_DEPTH = 6;
const MAX_TMP_SCAN_ENTRIES = 4000;
const MAX_TMP_SCAN_FONTS = 32;
const MAX_CONFIG_INSPECT_FILES = 200;
const MAX_CONFIG_INSPECT_BYTES = 256 * 1024;

export interface AuditAdapterFontCoverageOptions {
  workspaceDir?: string;
}

interface BoundedScanEntry {
  absPath: string;
  relPosix: string;
  isDir: boolean;
}

function readConfigTextBounded(filePath: string): string | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CONFIG_INSPECT_BYTES) return null;
    const buf = fs.readFileSync(filePath);
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      return buf.subarray(2).toString('utf16le');
    }
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

interface FontCacheConfigAnalysis {
  hasEnabledSetting: boolean;
  hasDisabledSetting: boolean;
  hasCommentedOutSetting: boolean;
  hasAnyToken: boolean;
}

function analyzeFontCacheConfigContent(text: string): FontCacheConfigAnalysis {
  let hasEnabledSetting = false;
  let hasDisabledSetting = false;
  let hasCommentedOutSetting = false;
  let hasAnyToken = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const isComment =
      trimmed.startsWith('--') || trimmed.startsWith(';') || trimmed.startsWith('#') || trimmed.startsWith('//');
    if (isComment) {
      if (FONT_CACHE_ANY_TOKEN_RE.test(trimmed)) {
        hasCommentedOutSetting = true;
      }
      continue;
    }
    const m = FONT_CACHE_KEY_RE.exec(trimmed);
    if (m) {
      hasAnyToken = true;
      const rhs = m[2].trim();
      let valueLower = '';
      const quoted = /^(['"])(.*?)\1/.exec(rhs);
      if (quoted) {
        valueLower = quoted[2].trim().toLowerCase();
      } else {
        const bare = /^([^\s,;}\]]+)/.exec(rhs);
        valueLower = bare ? bare[1].toLowerCase() : '';
      }
      if (
        valueLower === '' ||
        valueLower === 'nil' ||
        valueLower === 'null' ||
        valueLower === 'none' ||
        valueLower === 'false' ||
        valueLower === '0' ||
        valueLower === 'off'
      ) {
        hasDisabledSetting = true;
      } else {
        hasEnabledSetting = true;
      }
      continue;
    }
    if (FONT_CACHE_ANY_TOKEN_RE.test(trimmed)) {
      hasAnyToken = true;
    }
  }

  return { hasEnabledSetting, hasDisabledSetting, hasCommentedOutSetting, hasAnyToken };
}

function walkBoundedTree(
  rootDir: string,
  excludedDirNames: Set<string>,
  maxDepth = MAX_TMP_SCAN_DEPTH,
  maxEntries = MAX_TMP_SCAN_ENTRIES
): BoundedScanEntry[] {
  if (isSymlinkLocal(rootDir) || !fs.existsSync(rootDir)) return [];
  let realRoot: string;
  try {
    if (!fs.statSync(rootDir).isDirectory()) return [];
    realRoot = fs.realpathSync(rootDir);
  } catch {
    return [];
  }

  const out: BoundedScanEntry[] = [];
  let visited = 0;

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || visited >= maxEntries) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (visited >= maxEntries) return;
      visited++;
      const full = path.join(dir, ent.name);
      if (isSymlinkLocal(full)) continue;
      const relPosix = path.relative(rootDir, full).replace(/\\/g, '/');
      if (!relPosix) continue;
      if (ent.isDirectory()) {
        const low = ent.name.toLowerCase();
        if (ent.name.startsWith('.') || excludedDirNames.has(low)) continue;
        out.push({ absPath: full, relPosix, isDir: true });
        if (depth < maxDepth) {
          walk(full, depth + 1);
        }
      } else if (ent.isFile()) {
        try {
          const realCand = fs.realpathSync(full);
          if (!isInsideRoot(realRoot, realCand)) continue;
        } catch {
          continue;
        }
        out.push({ absPath: full, relPosix, isDir: false });
      }
    }
  };

  walk(rootDir, 0);
  return out;
}

function detectFontCacheClueInDir(
  rootDir: string,
  excludedDirNames: Set<string>,
  prefixLabel: string
): string | null {
  const entries = walkBoundedTree(rootDir, excludedDirNames);
  let inspectedConfigs = 0;

  for (const ent of entries) {
    if (FONT_CACHE_PATH_RE.test(ent.relPosix)) {
      return prefixLabel ? `${prefixLabel}/${ent.relPosix}` : ent.relPosix;
    }
  }

  for (const ent of entries) {
    if (ent.isDir) continue;
    const ext = path.posix.extname(ent.relPosix).toLowerCase();
    if (!FONT_CACHE_CONFIG_EXTS.has(ext)) continue;
    if (inspectedConfigs >= MAX_CONFIG_INSPECT_FILES) break;
    inspectedConfigs++;
    const content = readConfigTextBounded(ent.absPath);
    if (!content) continue;
    const analysis = analyzeFontCacheConfigContent(content);
    if (analysis.hasEnabledSetting || (analysis.hasAnyToken && !analysis.hasDisabledSetting)) {
      return prefixLabel ? `${prefixLabel}/${ent.relPosix}` : ent.relPosix;
    }
  }

  return null;
}

function detectPreRenderedFontAssetsInDir(
  rootDir: string,
  excludedDirNames: Set<string>,
  prefixLabel: string
): string[] {
  const entries = walkBoundedTree(rootDir, excludedDirNames);
  const hits: string[] = [];
  for (const ent of entries) {
    if (ent.isDir) continue;
    const ext = path.posix.extname(ent.relPosix).toLowerCase();
    if (PRE_RENDERED_FONT_EXTS.has(ext) || PRE_RENDERED_FONT_NAME_RE.test(ent.relPosix)) {
      hits.push(prefixLabel ? `${prefixLabel}/${ent.relPosix}` : ent.relPosix);
      if (hits.length >= 3) break;
    }
  }
  return hits;
}

const ARCHIVE_CONTAINER_DIR_RE =
  /\.(?:pfs|xp3|rpa|nsa|pak|arc|dat|bin|zip|7z|cpk|gar|ypf|gyu|pck|asar)(?:\.\d{3})?$/i;
const GENERIC_UNPACK_CONTAINER_DIRS = new Set([
  'main',
  'root',
  'archive',
  'unpacked',
  'extract',
  'extracted',
]);

export function suggestInstallRelForTmpFont(relPosixUnderTmp: string): string {
  const parts = relPosixUnderTmp.replace(/^\/+/, '').split('/').filter(Boolean);
  if (parts.length >= 2 && parts[0].toLowerCase() === 'unpacked') {
    parts.shift();
  }
  if (
    parts.length >= 2 &&
    (ARCHIVE_CONTAINER_DIR_RE.test(parts[0]) ||
      GENERIC_UNPACK_CONTAINER_DIRS.has(parts[0].toLowerCase()))
  ) {
    parts.shift();
  }
  return parts.join('/');
}

/**
 * Pure audit helper for Oracle 1: checks bundled `.ttf`/`.otf`/`.ttc` fonts in `cleanViewDir`
 * (and unpacked fonts in `<workspaceDir>/.papercup/tmp` when no loose fonts exist), verifies
 * shipped loose fonts in `probePatchDir` against Simplified Chinese probe coverage when
 * `targetLang` is Chinese (`/^zh(?:[-_]|$)/i`), and emits a signal-driven `_font_cache`
 * reminder when font-cache clues exist without companion archive or cache-disabling config.
 */
export function auditAdapterFontCoverage(
  cleanViewDir: string,
  probePatchDir: string,
  artifacts: ReadonlyArray<AdapterFontArtifactRef>,
  targetLang = 'zh-CN',
  options?: AuditAdapterFontCoverageOptions
): string[] {
  const lang = (targetLang ?? '').trim();
  if (!/^zh(?:[-_]|$)/i.test(lang)) return [];

  const scProbeCodepoints: number[] = [];
  for (const ch of ZH_SC_ONLY_PROBE_CHARS) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && cp >= 0x80) scProbeCodepoints.push(cp);
  }

  const absPatchDir = path.resolve(probePatchDir);
  const patchDirValid =
    !isSymlinkLocal(absPatchDir) && fs.existsSync(absPatchDir) && fs.statSync(absPatchDir).isDirectory();

  let hasHookOrRemap = false;
  let hasArchivePatch = false;
  let hasShippedLooseFont = false;
  let hasShippedPreRenderedFont = false;
  let hasFontListOrOverrideConfig = false;
  const shippedLooseFontsByRel = new Map<string, string>();
  const coveredLooseInstallRels = new Set<string>();
  const coveredLooseBasenames = new Set<string>();
  const normalizeLooseFontRel = (relPath: string): string =>
    relPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
  const isCoveredByShippedLooseFont = (relPath: string): boolean => {
    const norm = normalizeLooseFontRel(relPath);
    if (!norm) return false;
    if (coveredLooseInstallRels.has(norm)) return true;
    const base = path.posix.basename(norm);
    return Boolean(base && coveredLooseBasenames.has(base));
  };
  const incompleteShippedFonts: Array<{
    relLabel: string;
    familyName: string;
    missingCount: number;
    missingSamples: string[];
  }> = [];
  let shippedConfigDisablesCache = false;
  let shippedConfigLeavesCacheEnabled = false;

  for (const art of artifacts) {
    const installRel = (art.install_rel || '').replace(/\\/g, '/');
    const patchRel = (art.patch_rel || '').replace(/\\/g, '/');
    const installBase = path.posix.basename(installRel.toLowerCase());
    const patchBase = path.posix.basename(patchRel.toLowerCase());

    if (
      art.kind === 'hook_config' ||
      installBase === 'papercup_patch.ini' ||
      patchBase === 'papercup_patch.ini' ||
      installBase === 'char_remap.json' ||
      patchBase === 'char_remap.json'
    ) {
      hasHookOrRemap = true;
    }

    if (
      art.kind === 'overlay_archive' ||
      art.kind === 'replace_archive' ||
      (typeof art.source_archive === 'string' && art.source_archive.trim().length > 0) ||
      (art.action === 'add' && ARCHIVE_PATCH_EXT_RE.test(art.install_rel || ''))
    ) {
      hasArchivePatch = true;
    }

    const targetRel = installRel || patchRel;
    const targetBase = path.posix.basename(targetRel.toLowerCase());
    const ext = path.posix.extname(targetRel).toLowerCase();
    if (PRE_RENDERED_FONT_EXTS.has(ext) || PRE_RENDERED_FONT_NAME_RE.test(targetRel)) {
      hasShippedPreRenderedFont = true;
    }
    if (FONT_OVERRIDE_CONFIG_EXTS.has(ext) && FONT_OVERRIDE_CONFIG_NAME_RE.test(targetBase)) {
      hasFontListOrOverrideConfig = true;
    }
    if (FONT_EXTS.has(ext)) {
      hasShippedLooseFont = true;
      const looseKey = normalizeLooseFontRel(installRel || patchRel);
      const looseBase = path.posix.basename((installRel || patchRel).trim().replace(/\\/g, '/'));
      if (looseKey && looseBase) {
        shippedLooseFontsByRel.set(looseKey, looseBase);
      }
      if (patchDirValid && patchRel) {
        const candidate = path.resolve(absPatchDir, patchRel);
        if (isInsideRoot(absPatchDir, candidate) && !hasSymlinkSegmentUnder(absPatchDir, candidate)) {
          try {
            const st = fs.statSync(candidate);
            if (st.isFile() && st.size > 12 && st.size <= MAX_FONT_BYTES) {
              const info = inspectFontBuffer(fs.readFileSync(candidate));
              const missingChars: string[] = [];
              for (const cp of scProbeCodepoints) {
                if (!info.mappedCodepoints.has(cp)) {
                  missingChars.push(String.fromCodePoint(cp));
                }
              }
              if (missingChars.length === 0) {
                const normInstallRel = normalizeLooseFontRel(installRel);
                if (normInstallRel) {
                  coveredLooseInstallRels.add(normInstallRel);
                  const base = path.posix.basename(normInstallRel);
                  if (base) coveredLooseBasenames.add(base);
                }
              } else {
                incompleteShippedFonts.push({
                  relLabel: installRel || patchRel,
                  familyName: info.familyName,
                  missingCount: missingChars.length,
                  missingSamples: missingChars.slice(0, 12),
                });
              }
            }
          } catch {
            // ignore unreadable/invalid font artifact and continue checking others
          }
        }
      }
      continue;
    }

    if (FONT_CACHE_CONFIG_EXTS.has(ext) && patchDirValid && patchRel) {
      const candidate = path.resolve(absPatchDir, patchRel);
      if (isInsideRoot(absPatchDir, candidate) && !hasSymlinkSegmentUnder(absPatchDir, candidate)) {
        const content = readConfigTextBounded(candidate);
        if (content) {
          const analysis = analyzeFontCacheConfigContent(content);
          if (analysis.hasEnabledSetting) {
            shippedConfigLeavesCacheEnabled = true;
          } else if (analysis.hasDisabledSetting || analysis.hasCommentedOutSetting) {
            shippedConfigDisablesCache = true;
          }
        }
      }
    }
  }

  const hasGlobalMitigation = hasHookOrRemap || hasArchivePatch;
  const warnings: string[] = [];

  const bundled = scanWorkspaceBundledFonts(cleanViewDir, lang);
  const missingBundled = bundled.filter((f) => f.needsPatch);
  if (missingBundled.length > 0 && !hasGlobalMitigation) {
    for (const f of missingBundled) {
      if (isCoveredByShippedLooseFont(f.relPath)) continue;
      const label = f.familyName ? `${f.relPath} (${f.familyName})` : f.relPath;
      const samples = f.missingSamples.slice(0, 12).join('');
      warnings.push(
        `字体简体中文缺字警告：内置字体 ${label} 缺少 ${f.probeMissingCount}/${f.probeTotalCount} 个简体探针字符` +
          `（样本：${samples}），且补丁产物未提供覆盖简体字形的替换字体、papercup_patch.ini、char_remap.json 或增量封包；` +
          `请使用 vn_patch_font 补字/重映射，并注意检查游戏是否存在预渲染字模缓存（如 _font_cache）。`
      );
    }
  }

  if (!hasGlobalMitigation && incompleteShippedFonts.length > 0) {
    for (const f of incompleteShippedFonts) {
      const label = f.familyName ? `${f.relLabel} (${f.familyName})` : f.relLabel;
      const samples = f.missingSamples.join('');
      warnings.push(
        `字体简体中文缺字警告：补丁随附字体 ${label} 仍缺少 ${f.missingCount}/${scProbeCodepoints.length} 个简体探针字符` +
          `（样本：${samples}），且补丁产物未提供覆盖简体字形的替换字体、papercup_patch.ini、char_remap.json 或增量封包；` +
          `请使用 vn_patch_font 补全字形后再随补丁打包。`
      );
    }
  }

  const workspaceDir = options?.workspaceDir?.trim() ? path.resolve(options.workspaceDir) : '';
  const tmpDir = workspaceDir ? path.join(workspaceDir, '.papercup', 'tmp') : '';

  if (bundled.length === 0 && tmpDir && !hasGlobalMitigation) {
    const tmpEntries = walkBoundedTree(tmpDir, TMP_SCAN_EXCLUDED_DIRS);
    const seenTmpInstallRels = new Set<string>();
    let fontsChecked = 0;
    for (const ent of tmpEntries) {
      if (ent.isDir) continue;
      const ext = path.posix.extname(ent.relPosix).toLowerCase();
      if (!FONT_EXTS.has(ext)) continue;
      const installRelArg = suggestInstallRelForTmpFont(ent.relPosix);
      const dedupeKey = normalizeLooseFontRel(installRelArg || ent.relPosix);
      if (seenTmpInstallRels.has(dedupeKey)) continue;
      seenTmpInstallRels.add(dedupeKey);
      if (fontsChecked >= MAX_TMP_SCAN_FONTS) break;
      fontsChecked++;
      if (isCoveredByShippedLooseFont(installRelArg)) continue;
      try {
        const st = fs.statSync(ent.absPath);
        if (!st.isFile() || st.size <= 12 || st.size > MAX_FONT_BYTES) continue;
        const info = inspectFontBuffer(fs.readFileSync(ent.absPath));
        const missingChars: string[] = [];
        for (const cp of scProbeCodepoints) {
          if (!info.mappedCodepoints.has(cp)) {
            missingChars.push(String.fromCodePoint(cp));
          }
        }
        if (missingChars.length > 0) {
          const baseFontArg = `.papercup/tmp/${ent.relPosix}`;
          const label = info.familyName ? `${baseFontArg} (${info.familyName})` : baseFontArg;
          const samples = missingChars.slice(0, 12).join('');
          warnings.push(
            `字体简体中文缺字警告：解包目录发现字体 ${label} 缺少 ${missingChars.length}/${scProbeCodepoints.length} 个简体探针字符` +
              `（样本：${samples}），且补丁产物未提供覆盖简体字形的替换字体、papercup_patch.ini、char_remap.json 或增量封包；` +
              `请调用 vn_patch_font(baseFont="${baseFontArg}", installRel="${installRelArg}") 补全字形。`
          );
        }
      } catch {
        // ignore unreadable/invalid font file in tmp
      }
    }
  }

  if (hasShippedLooseFont && !hasArchivePatch && shippedLooseFontsByRel.size === 1) {
    const [onlyLooseBase] = Array.from(shippedLooseFontsByRel.values());
    const onlyLooseStem = path.posix.basename(onlyLooseBase, path.posix.extname(onlyLooseBase));
    if (FONT_WEIGHT_STYLE_SUFFIX_RE.test(onlyLooseStem)) {
      warnings.push(
        `多字重字体完整性提示：当前补丁仅随附 1 个带字重/样式后缀的松散字体 ${onlyLooseBase}；` +
          `请核查游戏封包与资源清单中是否引用了同家族其他字重变体（如 Bold / Regular / Medium 等），` +
          `并通过 vn_patch_font 为所有被引用的字重分别补字打包。`
      );
    }
  }

  if (hasShippedLooseFont && !hasArchivePatch) {
    const cacheDisabledByConfig = shippedConfigDisablesCache && !shippedConfigLeavesCacheEnabled;
    if (!cacheDisabledByConfig) {
      const cacheClue =
        detectFontCacheClueInDir(cleanViewDir, EXCLUDED_SCAN_DIRS, '') ??
        (tmpDir ? detectFontCacheClueInDir(tmpDir, TMP_SCAN_EXCLUDED_DIRS, '.papercup/tmp') : null);
      if (cacheClue) {
        const reasonDetail = shippedConfigLeavesCacheEnabled
          ? '补丁随附配置中 fcache_path / font_cache 仍处于启用状态'
          : '补丁产物未附带增量封包或明确禁用字体缓存的配置/表文件（如将 fcache_path 置空/nil/false）';
        warnings.push(
          `预渲染字模缓存提醒：在 ${cacheClue} 检测到字体缓存线索（_font_cache / fcache），且补丁随附了松散替换字体，但${reasonDetail}；` +
            `若引擎优先读取预渲染字模缓存，新增简体字形可能无法生效，请确认并禁用/清空预渲染字模缓存（如 _font_cache）。`
        );
      }
    }
  }

  const cacheDisabledByConfig = shippedConfigDisablesCache && !shippedConfigLeavesCacheEnabled;
  const hasBitmapFontMitigation =
    hasArchivePatch ||
    hasShippedPreRenderedFont ||
    hasFontListOrOverrideConfig ||
    cacheDisabledByConfig;
  if (!hasBitmapFontMitigation) {
    const cleanBitmapHits = detectPreRenderedFontAssetsInDir(cleanViewDir, EXCLUDED_SCAN_DIRS, '');
    const tmpBitmapHits =
      tmpDir && cleanBitmapHits.length < 3
        ? detectPreRenderedFontAssetsInDir(tmpDir, TMP_SCAN_EXCLUDED_DIRS, '.papercup/tmp')
        : [];
    const bitmapHits = [...cleanBitmapHits, ...tmpBitmapHits].slice(0, 3);
    if (bitmapHits.length > 0) {
      const hitList = bitmapHits.join('、');
      const looseClause = hasShippedLooseFont
        ? '，且当前补丁随附了松散 TTF/OTF/TTC 替换字体，但未附带增量封包、重建字模或字体列表/缓存覆盖配置'
        : '，且补丁未附带增量封包、重建字模或字体列表/缓存覆盖配置';
      warnings.push(
        `预渲染点阵/图集字体警告：检测到预渲染位图字体或字形图集资源（${hitList}）${looseClause}；` +
          `依赖预渲染点阵/图集字体的引擎可能会忽略松散 TTF 并渲染出豆腐块（tofu），` +
          `请核查并通过字体列表/缓存配置覆盖、禁用预渲染字体，或重建对应的点阵/图集资源（如 .tft / .fnt / atlas）。`
      );
    }
  }

  if (workspaceDir && !hasArchivePatch && !hasHookOrRemap) {
    const fontsManifestPath = path.join(workspaceDir, '.papercup', 'data', 'vn', 'fonts', 'manifest.json');
    if (!isSymlinkLocal(fontsManifestPath)) {
      const manifestRaw = readConfigTextBounded(fontsManifestPath);
      if (manifestRaw) {
        try {
          const parsed = JSON.parse(manifestRaw) as { entries?: unknown };
          const stagedEntries = Array.isArray(parsed?.entries) ? parsed.entries : [];
          const shippedInstallSet = new Set<string>();
          for (const art of artifacts) {
            const rel = (art.install_rel || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
            if (rel && FONT_EXTS.has(path.posix.extname(rel).toLowerCase())) {
              shippedInstallSet.add(rel);
            }
          }
          const missingStaged: string[] = [];
          for (const item of stagedEntries) {
            if (!item || typeof item !== 'object') continue;
            const installRel =
              typeof (item as { install_rel?: unknown }).install_rel === 'string'
                ? (item as { install_rel: string }).install_rel.trim().replace(/\\/g, '/').replace(/^\.\//, '')
                : '';
            if (!installRel || !FONT_EXTS.has(path.posix.extname(installRel).toLowerCase())) continue;
            if (!shippedInstallSet.has(installRel.toLowerCase())) {
              missingStaged.push(installRel);
            }
          }
          if (missingStaged.length > 0) {
            const sampleList = missingStaged.slice(0, 4).join('、');
            warnings.push(
              `检测到 .papercup/data/vn/fonts/manifest.json 已生成 ${missingStaged.length} 个补字字体（${sampleList}），` +
                `但 build_patch 产物未将其打包；请确认 build_patch 按 data["entries"] 数组的 install_rel 与 patched_rel` +
                `（相对于 .papercup/data/vn/fonts/）读取并写入补丁。`
            );
          }
        } catch {
          // ignore malformed staged fonts/manifest.json
        }
      }
    }
  }

  return warnings;
}

export function resolveFontPatchScriptPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(currentDir, 'scripts', 'patch_font.py'),
    path.resolve(currentDir, '..', '..', 'src', 'vn', 'scripts', 'patch_font.py'),
    path.join(process.cwd(), 'src', 'vn', 'scripts', 'patch_font.py'),
    path.join(process.cwd(), 'server', 'src', 'vn', 'scripts', 'patch_font.py'),
  ];
  for (const cand of candidates) {
    if (!isSymlinkLocal(cand) && fs.existsSync(cand)) {
      try {
        if (fs.statSync(cand).isFile()) return cand;
      } catch {
        // try next candidate
      }
    }
  }
  throw new Error(
    `Cannot locate patch_font.py script (checked: ${candidates.join(', ')}).`
  );
}

function hasSymlinkSegmentUnder(rootDir: string, targetPath: string): boolean {
  const base = path.resolve(rootDir);
  const abs = path.resolve(targetPath);
  const rel = path.relative(base, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;
  if (isSymlinkLocal(base)) return true;
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = base;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (isSymlinkLocal(cur)) return true;
  }
  return false;
}

function getAllowlistedSystemFontDirs(): string[] {
  if (process.platform === 'win32') {
    const winRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    return [path.resolve(winRoot, 'Fonts')];
  }
  if (process.platform === 'darwin') {
    return ['/System/Library/Fonts', '/Library/Fonts'];
  }
  return ['/usr/share/fonts'];
}

function validateAllowlistedFontFile(rootDir: string, candidatePath: string): string | null {
  const resolved = path.resolve(candidatePath);
  const ext = path.extname(resolved).toLowerCase();
  if (!FONT_EXTS.has(ext)) return null;
  if (!isInsideRoot(rootDir, resolved)) return null;
  if (hasSymlinkSegmentUnder(rootDir, resolved)) return null;
  if (!fs.existsSync(resolved)) return null;
  try {
    const realRoot = fs.realpathSync(rootDir);
    const realCand = fs.realpathSync(resolved);
    if (!isInsideRoot(realRoot, realCand)) return null;
    const st = fs.statSync(resolved);
    if (!st.isFile() || st.size <= 12 || st.size > MAX_FONT_BYTES) return null;
    return resolved;
  } catch {
    return null;
  }
}

function readFontDisplayName(fontPath: string): string {
  const baseName = path.basename(fontPath);
  try {
    const buf = fs.readFileSync(fontPath);
    const info = inspectFontBuffer(buf);
    return info.familyName || baseName;
  } catch {
    return baseName;
  }
}

/**
 * Read-only allowlisted lookup for a system base font in OS system font directories.
 * Supports `system:auto`, `system:<filename>`, or an absolute path inside an allowlisted
 * OS system fonts directory. Rejects symlinks, path traversal, non-font extensions, and
 * oversized files (>128 MiB).
 */
export function findSystemBaseFont(spec?: string): { path: string; displayName: string } | null {
  const raw = (spec ?? 'system:auto').trim();
  if (!raw || raw.includes('\x00')) return null;

  const allowDirs = getAllowlistedSystemFontDirs().filter(
    (dir) => !isSymlinkLocal(dir) && fs.existsSync(dir) && fs.statSync(dir).isDirectory()
  );
  if (!allowDirs.length) return null;

  if (raw.toLowerCase().startsWith('system:')) {
    const namePart = raw.slice('system:'.length).trim();
    if (!namePart) return null;

    if (namePart.toLowerCase() === 'auto') {
      const autoCandidates =
        process.platform === 'win32'
          ? ['msgothic.ttc', 'msmincho.ttc', 'YuGothM.ttc', 'YuGothR.ttc', 'meiryo.ttc', 'simhei.ttf', 'msyh.ttc']
          : process.platform === 'darwin'
            ? ['Hiragino Sans GB.ttc', 'PingFang.ttc', 'STHeiti Medium.ttc', 'AppleGothic.ttf']
            : [
                'opentype/noto/NotoSansCJK-Regular.ttc',
                'noto-cjk/NotoSansCJK-Regular.ttc',
                'truetype/noto/NotoSansCJK-Regular.ttc',
                'truetype/wqy/wqy-microhei.ttc',
                'NotoSansCJK-Regular.ttc',
              ];
      for (const relCand of autoCandidates) {
        for (const dir of allowDirs) {
          const hit = validateAllowlistedFontFile(dir, path.join(dir, relCand));
          if (hit) {
            return { path: hit, displayName: readFontDisplayName(hit) };
          }
        }
      }
      return null;
    }

    if (
      namePart.includes('/') ||
      namePart.includes('\\') ||
      namePart.includes('..') ||
      path.isAbsolute(namePart)
    ) {
      return null;
    }
    if (!FONT_EXTS.has(path.extname(namePart).toLowerCase())) {
      return null;
    }

    for (const dir of allowDirs) {
      const directHit = validateAllowlistedFontFile(dir, path.join(dir, namePart));
      if (directHit) {
        return { path: directHit, displayName: readFontDisplayName(directHit) };
      }
    }

    const targetLow = namePart.toLowerCase();
    const walkFind = (rootDir: string, curDir: string, depth: number): string | null => {
      if (depth > 4) return null;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(curDir, { withFileTypes: true });
      } catch {
        return null;
      }
      for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(curDir, ent.name);
        if (isSymlinkLocal(full)) continue;
        if (ent.isFile()) {
          const matches =
            process.platform === 'win32'
              ? ent.name.toLowerCase() === targetLow
              : ent.name === namePart;
          if (matches) {
            const valid = validateAllowlistedFontFile(rootDir, full);
            if (valid) return valid;
          }
        } else if (ent.isDirectory()) {
          const nested = walkFind(rootDir, full, depth + 1);
          if (nested) return nested;
        }
      }
      return null;
    };

    for (const dir of allowDirs) {
      const found = walkFind(dir, dir, 0);
      if (found) {
        return { path: found, displayName: readFontDisplayName(found) };
      }
    }
    return null;
  }

  if (!path.isAbsolute(raw)) return null;
  if (raw.split(/[\\/]/).includes('..')) return null;
  for (const dir of allowDirs) {
    const valid = validateAllowlistedFontFile(dir, raw);
    if (valid) {
      return { path: valid, displayName: readFontDisplayName(valid) };
    }
  }
  return null;
}

export function findSystemFallbackCjkFont(explicitPath?: string, workspace?: string): string | null {
  const checkCandidate = (cand: string): string | null => {
    const resolved = path.resolve(cand);
    if (isSymlinkLocal(resolved) || !fs.existsSync(resolved)) return null;
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile() || st.size <= 12 || st.size > MAX_FONT_BYTES) return null;
      return resolved;
    } catch {
      return null;
    }
  };

  if (explicitPath !== undefined && explicitPath.trim() !== '') {
    const trimmed = explicitPath.trim();
    if (!path.isAbsolute(trimmed) && workspace) {
      const wsRoot = path.resolve(workspace);
      const wsCand = path.resolve(wsRoot, trimmed);
      if (!isInsideRoot(wsRoot, wsCand) || hasSymlinkSegmentUnder(wsRoot, wsCand)) {
        return null;
      }
      try {
        const realRoot = fs.realpathSync(wsRoot);
        const realCand = fs.realpathSync(wsCand);
        if (!isInsideRoot(realRoot, realCand)) {
          return null;
        }
      } catch {
        return null;
      }
      return checkCandidate(wsCand);
    }
    return checkCandidate(trimmed);
  }

  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const winFonts = path.join(process.env.SystemRoot || 'C:\\Windows', 'Fonts');
    candidates.push(
      'C:\\Windows\\Fonts\\simhei.ttf',
      'C:\\Windows\\Fonts\\msyh.ttc',
      'C:\\Windows\\Fonts\\NotoSansSC-VF.ttf',
      'C:\\Windows\\Fonts\\Deng.ttf',
      'C:\\Windows\\Fonts\\simsun.ttc',
      path.join(winFonts, 'simhei.ttf'),
      path.join(winFonts, 'msyh.ttc'),
      path.join(winFonts, 'NotoSansSC-VF.ttf'),
      path.join(winFonts, 'Deng.ttf'),
      path.join(winFonts, 'simsun.ttc')
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/System/Library/Fonts/PingFang.ttc',
      '/System/Library/Fonts/STHeiti Medium.ttc',
      '/Library/Fonts/Arial Unicode.ttf'
    );
  } else {
    candidates.push(
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
      '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
      '/usr/share/fonts/truetype/noto/NotoSansSC-Regular.ttf',
      '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc'
    );
  }

  const seen = new Set<string>();
  for (const cand of candidates) {
    const key = process.platform === 'win32' ? cand.toLowerCase() : cand;
    if (seen.has(key)) continue;
    seen.add(key);
    const hit = checkCandidate(cand);
    if (hit) return hit;
  }
  return null;
}

const MAX_CHAR_REMAP_BYTES = 16 * 1024 * 1024;

/**
 * Safely load the workspace CP932 character remap manifest from
 * `.papercup/data/vn/fonts/char_remap.json`, rejecting symlinks or malformed files.
 */
export function loadWorkspaceCharRemap(workspace: string): CharRemapManifest | null {
  const wsPaths = resolveWorkspacePaths(workspace);
  const remapPath = wsPaths.fontRemapFile;
  if (isSymlinkLocal(remapPath) || !fs.existsSync(remapPath)) return null;
  try {
    const st = fs.statSync(remapPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CHAR_REMAP_BYTES) return null;
    const raw = JSON.parse(fs.readFileSync(remapPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.schema !== 1) return null;
    if (raw.mode !== 'none' && raw.mode !== 'sjis_fullwidth_slots') return null;
    if (!raw.char_map || typeof raw.char_map !== 'object' || Array.isArray(raw.char_map)) return null;

    const charMap: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.char_map as Record<string, unknown>)) {
      if (typeof k === 'string' && k.length > 0 && typeof v === 'string' && v.length > 0) {
        charMap[k] = v;
      }
    }

    const remappedCount =
      typeof raw.remapped_count === 'number' && Number.isFinite(raw.remapped_count)
        ? raw.remapped_count
        : Object.keys(charMap).length;
    const overflowCount =
      typeof raw.overflow_count === 'number' && Number.isFinite(raw.overflow_count)
        ? raw.overflow_count
        : 0;

    return {
      schema: 1,
      mode: raw.mode,
      base_family: typeof raw.base_family === 'string' ? raw.base_family : '',
      remapped_count: remappedCount,
      overflow_count: overflowCount,
      char_map: charMap,
    };
  } catch {
    return null;
  }
}

/**
 * Apply single-pass codepoint remapping to text using a char_map dictionary.
 */
export function applyCharRemapText(text: string, charMap: Record<string, string>): string {
  if (!text) return text;
  if (!charMap || Object.keys(charMap).length === 0) return text;
  let changed = false;
  let out = '';
  for (const ch of text) {
    if (Object.prototype.hasOwnProperty.call(charMap, ch)) {
      const mapped = charMap[ch];
      if (typeof mapped === 'string') {
        out += mapped;
        if (mapped !== ch) changed = true;
        continue;
      }
    }
    out += ch;
  }
  return changed ? out : text;
}
