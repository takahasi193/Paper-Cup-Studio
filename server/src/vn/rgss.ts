/**
 * Pure Node.js RPG Maker XP / VX / VX Ace (RGSS1 / RGSS2 / RGSS3) archive codec,
 * structural project detector, and `rvpacker-txt-rs` `.txt` bidirectional bridge.
 *
 * Zero external npm or Python dependencies:
 * - Byte-exact RGSSAD v1 (`.rgssad` / `.rgss2a`) and RGSSAD v3 (`.rgss3a`) unpack & repack
 *   with strict Zip-Slip, symlink, size, and entry-count guards
 * - Detects both packed (`.rgssad` / `.rgss2a` / `.rgss3a`) and loose (`Data/System.r*data*` + `Game.ini`) layouts
 * - Parses and writes `rvpacker-txt-rs` `<#>` delimited `.txt` translation files (`\#` <-> `\n`)
 *   into Paper Cup's standard `scenario` / `ui` tracks
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TextLine, TrackName } from './classify.js';
import { decodeCp932Bytes, isSymlinkPath, realpathSafe } from './profile.js';

export const RGSS_MANIFEST = '.rgss-manifest.json';
export const RGSS_MAGIC_PREFIX = Buffer.from([0x52, 0x47, 0x53, 0x53, 0x41, 0x44, 0x00]); // "RGSSAD\0"
export const RGSS_V1_INITIAL_KEY = 0xdeadcafe;
export const RGSS_V3_DEFAULT_SEED = 0x12345678;

export const RPGMAKER_XP_ENGINE = 'rpgmaker-xp';
export const RPGMAKER_VX_ENGINE = 'rpgmaker-vx';
export const RPGMAKER_VXACE_ENGINE = 'rpgmaker-vxace';
export const RGSS_ENGINE_IDS = new Set<string>([
  RPGMAKER_XP_ENGINE,
  RPGMAKER_VX_ENGINE,
  RPGMAKER_VXACE_ENGINE,
]);

export type RgssEngineId =
  | typeof RPGMAKER_XP_ENGINE
  | typeof RPGMAKER_VX_ENGINE
  | typeof RPGMAKER_VXACE_ENGINE;

export type RgssArchiveVersion = 1 | 2 | 3;

const MAX_RGSS_ENTRIES = 65536;
const MAX_RGSS_FILE_BYTES = 256 * 1024 * 1024;
const MAX_RGSS_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_RGSS_NAME_BYTES = 4096;
const RVPACKER_SEP = '<#>';
const RVPACKER_DISPLAY_NAME_MARKER = 'IN-GAME DISPLAYED NAME';

const SCENARIO_TXT_STEMS = new Set(['maps', 'commonevents', 'troops']);
const UI_MENU_TXT_STEMS = new Set(['system']);
const UI_DB_TXT_STEMS = new Set([
  'actors',
  'classes',
  'skills',
  'items',
  'weapons',
  'armors',
  'enemies',
  'states',
  'scripts',
  'plugins',
]);

export interface RgssHeaderInfo {
  version: RgssArchiveVersion;
  engine: RgssEngineId;
}

export interface RgssManifestEntry {
  path: string;
  internal_path: string;
  entry_key?: number;
  size: number;
}

export interface RgssManifestData {
  format: 'rgss';
  version: RgssArchiveVersion;
  engine: RgssEngineId;
  seed?: number;
  source: string;
  entries: RgssManifestEntry[];
}

export interface UnpackRgssResult {
  archive: string;
  dest: string;
  version: RgssArchiveVersion;
  engine: RgssEngineId;
  fileCount: number;
  totalBytes: number;
  manifestPath: string;
}

export interface RepackRgssResult {
  sourceDir: string;
  destArchive: string;
  version: RgssArchiveVersion;
  engine: RgssEngineId;
  fileCount: number;
  totalBytes: number;
}

export interface RgssProjectDetection {
  engine: RgssEngineId;
  displayName: string;
  rgssVersion: 1 | 2 | 3;
  layout: 'archive' | 'loose';
  gameRootRel: string;
  archiveRel: string | null;
  dataDirRel: string | null;
  systemDataRel: string | null;
  hasScriptsData: boolean;
  gameTitle: string;
  libraryDll: string | null;
  defaultExe: string | null;
  bundledFontFiles: string[];
  supportsLocalFontsDir: boolean;
}

export class RgssAmbiguousRootError extends Error {
  readonly candidates: string[];
  constructor(candidates: string[]) {
    super(
      `在工作区同层级检测到多个 RPG Maker (RGSS) 游戏目录候选（${candidates.join('、')}）；请将工作区直接指向单个游戏目录以避免误匹配。`
    );
    this.name = 'RgssAmbiguousRootError';
    this.candidates = candidates;
  }
}

export interface RvpackerCorpusRow extends TextLine {
  track: TrackName;
}

export function isRgssEngine(engine: string | null | undefined): boolean {
  return RGSS_ENGINE_IDS.has(String(engine ?? '').trim().toLowerCase());
}

function advanceKeyV1(key: number): number {
  return (Math.imul(key >>> 0, 7) + 3) >>> 0;
}

function deriveV3TocKey(seed: number): number {
  return (Math.imul(seed >>> 0, 9) + 3) >>> 0;
}

function uint32ToLeBytes(val: number): [number, number, number, number] {
  const u = val >>> 0;
  return [u & 0xff, (u >>> 8) & 0xff, (u >>> 16) & 0xff, (u >>> 24) & 0xff];
}

/**
 * Symmetric RGSS payload XOR cipher (identical across RGSSAD v1, v2, and v3):
 * XORs 4-byte little-endian blocks with `tempKey`, mutating `tempKey = (tempKey * 7 + 3) mod 2^32`
 * after every 4 bytes.
 */
export function cryptRgssPayload(data: Buffer, initialKey: number): Buffer {
  const out = Buffer.allocUnsafe(data.length);
  let tempKey = initialKey >>> 0;
  let keyBytes = uint32ToLeBytes(tempKey);
  let j = 0;
  for (let i = 0; i < data.length; i++) {
    if (j === 4) {
      j = 0;
      tempKey = advanceKeyV1(tempKey);
      keyBytes = uint32ToLeBytes(tempKey);
    }
    out[i] = data[i] ^ keyBytes[j];
    j += 1;
  }
  return out;
}

function decodeRgssEntryPath(rawBytes: Buffer): string {
  // Prefer strict UTF-8; fall back to CP932 for legacy Japanese archives with Shift-JIS paths.
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    return decoder.decode(rawBytes);
  } catch {
    try {
      return decodeCp932Bytes(rawBytes);
    } catch {
      return rawBytes.toString('utf8');
    }
  }
}

function normalizeRgssEntryRel(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\u0000/g, '').trim();
  if (!cleaned || cleaned.includes('\0')) {
    throw new Error(`RGSS 封包内路径非法：${JSON.stringify(rawPath)}`);
  }
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..' || /^[A-Za-z]:/.test(p))) {
    throw new Error(`RGSS 封包路径存在越界遍历风险：${rawPath}`);
  }
  return parts.join('/');
}

function resolveInsideDest(destRoot: string, relPosix: string): string {
  const resolvedRoot = path.resolve(destRoot);
  const full = path.resolve(resolvedRoot, ...relPosix.split('/'));
  const rel = path.relative(resolvedRoot, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`RGSS 路径越界逃逸目标目录：${relPosix}`);
  }
  return full;
}

function atomicWriteBuffer(filePath: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, filePath);
}

/**
 * Inspects an RGSS archive header (`RGSSAD\0` + version byte 1/2/3).
 * Distinguishes `.rgssad` (XP) vs `.rgss2a` (VX) by extension when version byte is `1`.
 */
export function detectRgssArchiveHeader(filePath: string): RgssHeaderInfo | null {
  if (isSymlinkPath(filePath)) return null;
  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 8) return null;
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(8);
    if (fs.readSync(fd, head, 0, 8, 0) < 8) return null;
    if (!head.subarray(0, 7).equals(RGSS_MAGIC_PREFIX)) return null;
    const ver = head[7];
    const ext = path.extname(filePath).toLowerCase();
    if (ver === 3) {
      return { version: 3, engine: RPGMAKER_VXACE_ENGINE };
    }
    if (ver === 2) {
      return { version: 2, engine: RPGMAKER_VX_ENGINE };
    }
    if (ver === 1) {
      return {
        version: 1,
        engine: ext === '.rgss2a' ? RPGMAKER_VX_ENGINE : RPGMAKER_XP_ENGINE,
      };
    }
    return null;
  } catch {
    return null;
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

/**
 * Unpacks an RGSSAD v1/v2 (`.rgssad` / `.rgss2a`) or RGSSAD v3 (`.rgss3a`) archive into `destDir`,
 * writing `.rgss-manifest.json` for deterministic repacking.
 */
export function unpackRgss(archivePath: string, destDir: string): UnpackRgssResult {
  if (isSymlinkPath(archivePath) || !fs.existsSync(archivePath) || !fs.statSync(archivePath).isFile()) {
    throw new Error(`RGSS 封包不存在或不是普通文件：${archivePath}`);
  }
  const header = detectRgssArchiveHeader(archivePath);
  if (!header) {
    throw new Error(`不是有效的 RGSSAD / RGSS2A / RGSS3A 封包（魔数不匹配）：${archivePath}`);
  }
  if (isSymlinkPath(destDir)) {
    throw new Error(`解包目标目录不能是符号链接：${destDir}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  const realDest = realpathSafe(destDir);
  const raw = fs.readFileSync(archivePath);
  const entries: RgssManifestEntry[] = [];
  let totalBytes = 0;
  let seed: number | undefined;

  if (header.version === 1 || header.version === 2) {
    let pos = 8;
    let key = RGSS_V1_INITIAL_KEY;
    while (pos + 4 <= raw.length) {
      const nameLen = (raw.readUInt32LE(pos) ^ key) >>> 0;
      pos += 4;
      key = advanceKeyV1(key);
      if (nameLen === 0) break;
      if (nameLen > MAX_RGSS_NAME_BYTES || pos + nameLen + 4 > raw.length) {
        throw new Error(`RGSS v${header.version} 条目文件名长度越界（len=${nameLen}，offset=${pos - 4}）`);
      }
      const nameBytes = Buffer.allocUnsafe(nameLen);
      for (let i = 0; i < nameLen; i++) {
        nameBytes[i] = raw[pos + i] ^ (key & 0xff);
        key = advanceKeyV1(key);
      }
      pos += nameLen;

      const fileSize = (raw.readUInt32LE(pos) ^ key) >>> 0;
      pos += 4;
      key = advanceKeyV1(key);
      if (fileSize > MAX_RGSS_FILE_BYTES || pos + fileSize > raw.length) {
        throw new Error(`RGSS v${header.version} 条目体积越界（size=${fileSize}）`);
      }
      totalBytes += fileSize;
      if (totalBytes > MAX_RGSS_TOTAL_BYTES) {
        throw new Error(`RGSS 封包总解包体积超出安全上限（${MAX_RGSS_TOTAL_BYTES} B）`);
      }
      if (entries.length >= MAX_RGSS_ENTRIES) {
        throw new Error(`RGSS 封包条目数超出安全上限（${MAX_RGSS_ENTRIES}）`);
      }

      const internalPath = decodeRgssEntryPath(nameBytes);
      const relPosix = normalizeRgssEntryRel(internalPath);
      const entryKey = key;
      const payload = cryptRgssPayload(raw.subarray(pos, pos + fileSize), entryKey);
      pos += fileSize;

      const outAbs = resolveInsideDest(realDest, relPosix);
      atomicWriteBuffer(outAbs, payload);
      entries.push({
        path: relPosix,
        internal_path: internalPath,
        entry_key: entryKey,
        size: fileSize,
      });
    }
  } else {
    // RGSSAD v3 (.rgss3a)
    if (raw.length < 16) {
      throw new Error(`RGSS3A 封包头不完整：${archivePath}`);
    }
    seed = raw.readUInt32LE(8);
    const tocKey = deriveV3TocKey(seed);
    const tocKeyBytes = uint32ToLeBytes(tocKey);
    let pos = 12;

    const tocRecords: Array<{
      offset: number;
      size: number;
      entryKey: number;
      internalPath: string;
      relPosix: string;
    }> = [];

    while (pos + 4 <= raw.length) {
      const offset = (raw.readUInt32LE(pos) ^ tocKey) >>> 0;
      pos += 4;
      if (offset === 0) break;
      if (pos + 12 > raw.length) {
        throw new Error(`RGSS3A 索引表截断（offset=${pos}）`);
      }
      const size = (raw.readUInt32LE(pos) ^ tocKey) >>> 0;
      const entryKey = (raw.readUInt32LE(pos + 4) ^ tocKey) >>> 0;
      const nameLen = (raw.readUInt32LE(pos + 8) ^ tocKey) >>> 0;
      pos += 12;

      if (nameLen === 0 || nameLen > MAX_RGSS_NAME_BYTES || pos + nameLen > raw.length) {
        throw new Error(`RGSS3A 条目文件名长度越界（len=${nameLen}）`);
      }
      const nameBytes = Buffer.allocUnsafe(nameLen);
      for (let i = 0; i < nameLen; i++) {
        nameBytes[i] = raw[pos + i] ^ tocKeyBytes[i % 4];
      }
      pos += nameLen;

      if (size > MAX_RGSS_FILE_BYTES || offset + size > raw.length) {
        throw new Error(`RGSS3A 条目数据范围越界（offset=${offset}, size=${size}）`);
      }
      totalBytes += size;
      if (totalBytes > MAX_RGSS_TOTAL_BYTES) {
        throw new Error(`RGSS3A 总解包体积超出安全上限（${MAX_RGSS_TOTAL_BYTES} B）`);
      }
      if (tocRecords.length >= MAX_RGSS_ENTRIES) {
        throw new Error(`RGSS3A 封包条目数超出安全上限（${MAX_RGSS_ENTRIES}）`);
      }

      const internalPath = decodeRgssEntryPath(nameBytes);
      const relPosix = normalizeRgssEntryRel(internalPath);
      tocRecords.push({ offset, size, entryKey, internalPath, relPosix });
    }

    for (const rec of tocRecords) {
      const payload = cryptRgssPayload(raw.subarray(rec.offset, rec.offset + rec.size), rec.entryKey);
      const outAbs = resolveInsideDest(realDest, rec.relPosix);
      atomicWriteBuffer(outAbs, payload);
      entries.push({
        path: rec.relPosix,
        internal_path: rec.internalPath,
        entry_key: rec.entryKey,
        size: rec.size,
      });
    }
  }

  const manifest: RgssManifestData = {
    format: 'rgss',
    version: header.version,
    engine: header.engine,
    ...(seed !== undefined ? { seed } : {}),
    source: path.resolve(archivePath),
    entries,
  };
  const manifestPath = path.join(realDest, RGSS_MANIFEST);
  atomicWriteBuffer(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  return {
    archive: path.resolve(archivePath),
    dest: realDest,
    version: header.version,
    engine: header.engine,
    fileCount: entries.length,
    totalBytes,
    manifestPath,
  };
}

function collectFilesForRgssRepack(sourceDir: string): string[] {
  const root = realpathSafe(sourceDir);
  const files: string[] = [];
  const walk = (dir: string, relPrefix: string) => {
    const ents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (ent.name.startsWith('.')) continue;
      if (ent.name.toLowerCase().endsWith('.bak')) continue;
      const full = path.join(dir, ent.name);
      if (isSymlinkPath(full)) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (ent.name === 'rvpacker_txt' || ent.name === 'vntextpatch_json' || ent.name === 'psb_json') continue;
        walk(full, rel);
      } else if (ent.isFile()) {
        files.push(rel);
      }
    }
  };
  walk(root, '');
  return files;
}

/**
 * Repacks an unpacked RGSS directory (containing `.rgss-manifest.json`, or inferred by destination extension)
 * into a byte-valid `.rgssad`, `.rgss2a`, or `.rgss3a` archive atomically.
 */
export function repackRgss(sourceDir: string, destArchive: string): RepackRgssResult {
  if (isSymlinkPath(sourceDir) || !fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    throw new Error(`RGSS 重打包源目录不存在：${sourceDir}`);
  }
  const realSrc = realpathSafe(sourceDir);
  const manifestPath = path.join(realSrc, RGSS_MANIFEST);
  let manifest: RgssManifestData | null = null;
  if (!isSymlinkPath(manifestPath) && fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')) as RgssManifestData;
    } catch {
      manifest = null;
    }
  }

  if (manifest?.source && realpathSafe(manifest.source) === realpathSafe(destArchive)) {
    throw new Error('拒绝覆盖原 RGSS 封包');
  }

  const destExt = path.extname(destArchive).toLowerCase();
  const version: RgssArchiveVersion =
    manifest?.version === 1 || manifest?.version === 2 || manifest?.version === 3
      ? manifest.version
      : destExt === '.rgss3a'
        ? 3
        : destExt === '.rgss2a'
          ? 1
          : 1;
  const engine: RgssEngineId =
    manifest?.engine && isRgssEngine(manifest.engine)
      ? manifest.engine
      : version === 3
        ? RPGMAKER_VXACE_ENGINE
        : destExt === '.rgss2a' || version === 2
          ? RPGMAKER_VX_ENGINE
          : RPGMAKER_XP_ENGINE;

  const metaByRel = new Map<string, RgssManifestEntry>();
  const orderedRels: string[] = [];
  const seen = new Set<string>();
  const diskFiles = collectFilesForRgssRepack(realSrc);
  const diskSet = new Set(diskFiles);

  if (manifest?.entries?.length) {
    for (const ent of manifest.entries) {
      const rel = normalizeRgssEntryRel(ent.path);
      metaByRel.set(rel, ent);
      if (diskSet.has(rel) && !seen.has(rel)) {
        seen.add(rel);
        orderedRels.push(rel);
      }
    }
  }
  for (const rel of diskFiles) {
    if (!seen.has(rel)) {
      seen.add(rel);
      orderedRels.push(rel);
    }
  }
  if (orderedRels.length === 0) {
    throw new Error(`RGSS 重打包源目录中未找到任何可打包文件：${sourceDir}`);
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  if (version === 1 || version === 2) {
    const header = Buffer.alloc(8);
    RGSS_MAGIC_PREFIX.copy(header, 0);
    header[7] = version;
    chunks.push(header);

    let key = RGSS_V1_INITIAL_KEY;
    for (const rel of orderedRels) {
      const meta = metaByRel.get(rel);
      const internalPath = meta?.internal_path || rel.replace(/\//g, '\\');
      const nameBytes = Buffer.from(internalPath, 'utf8');
      const data = fs.readFileSync(resolveInsideDest(realSrc, rel));
      totalBytes += data.length;

      const lenBuf = Buffer.allocUnsafe(4);
      lenBuf.writeUInt32LE((nameBytes.length ^ key) >>> 0, 0);
      key = advanceKeyV1(key);

      const encName = Buffer.allocUnsafe(nameBytes.length);
      for (let i = 0; i < nameBytes.length; i++) {
        encName[i] = nameBytes[i] ^ (key & 0xff);
        key = advanceKeyV1(key);
      }

      const sizeBuf = Buffer.allocUnsafe(4);
      sizeBuf.writeUInt32LE((data.length ^ key) >>> 0, 0);
      key = advanceKeyV1(key);

      const encPayload = cryptRgssPayload(data, key);
      chunks.push(lenBuf, encName, sizeBuf, encPayload);
    }
  } else {
    // RGSSAD v3 (.rgss3a)
    const seed =
      typeof manifest?.seed === 'number' && Number.isInteger(manifest.seed)
        ? manifest.seed >>> 0
        : RGSS_V3_DEFAULT_SEED;
    const tocKey = deriveV3TocKey(seed);
    const tocKeyBytes = uint32ToLeBytes(tocKey);

    const header = Buffer.alloc(12);
    RGSS_MAGIC_PREFIX.copy(header, 0);
    header[7] = 3;
    header.writeUInt32LE(seed, 8);
    chunks.push(header);

    const prepared: Array<{
      nameBytes: Buffer;
      encPayload: Buffer;
      entryKey: number;
      size: number;
    }> = [];

    let tocBytes = 16; // trailing 16-byte terminator (0^tocKey x 4)
    for (let idx = 0; idx < orderedRels.length; idx++) {
      const rel = orderedRels[idx];
      const meta = metaByRel.get(rel);
      const internalPath = meta?.internal_path || rel.replace(/\//g, '\\');
      const nameBytes = Buffer.from(internalPath, 'utf8');
      const data = fs.readFileSync(resolveInsideDest(realSrc, rel));
      totalBytes += data.length;
      const entryKey =
        typeof meta?.entry_key === 'number' && Number.isInteger(meta.entry_key)
          ? meta.entry_key >>> 0
          : ((seed ^ ((idx + 1) * 0x9e3779b1)) >>> 0) || 1;
      const encPayload = cryptRgssPayload(data, entryKey);
      prepared.push({ nameBytes, encPayload, entryKey, size: data.length });
      tocBytes += 16 + nameBytes.length;
    }

    let dataOffset = 12 + tocBytes;
    for (const item of prepared) {
      const recHeader = Buffer.allocUnsafe(16);
      recHeader.writeUInt32LE((dataOffset ^ tocKey) >>> 0, 0);
      recHeader.writeUInt32LE((item.size ^ tocKey) >>> 0, 4);
      recHeader.writeUInt32LE((item.entryKey ^ tocKey) >>> 0, 8);
      recHeader.writeUInt32LE((item.nameBytes.length ^ tocKey) >>> 0, 12);

      const encName = Buffer.allocUnsafe(item.nameBytes.length);
      for (let i = 0; i < item.nameBytes.length; i++) {
        encName[i] = item.nameBytes[i] ^ tocKeyBytes[i % 4];
      }
      chunks.push(recHeader, encName);
      dataOffset += item.size;
    }

    const terminator = Buffer.allocUnsafe(16);
    for (let off = 0; off < 16; off += 4) {
      terminator.writeUInt32LE(tocKey >>> 0, off);
    }
    chunks.push(terminator);

    for (const item of prepared) {
      chunks.push(item.encPayload);
    }
  }

  atomicWriteBuffer(destArchive, Buffer.concat(chunks));
  return {
    sourceDir: realSrc,
    destArchive: path.resolve(destArchive),
    version,
    engine,
    fileCount: orderedRels.length,
    totalBytes,
  };
}

function readGameIni(gameIniPath: string): { title: string; library: string | null; scripts: string | null } {
  if (isSymlinkPath(gameIniPath) || !fs.existsSync(gameIniPath)) {
    return { title: '', library: null, scripts: null };
  }
  try {
    const rawBuf = fs.readFileSync(gameIniPath);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(rawBuf);
    } catch {
      try {
        text = decodeCp932Bytes(rawBuf);
      } catch {
        text = rawBuf.toString('utf8');
      }
    }
    let title = '';
    let library: string | null = null;
    let scripts: string | null = null;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith(';') || line.startsWith('#') || line.startsWith('[')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const k = line.slice(0, eq).trim().toLowerCase();
      const v = line.slice(eq + 1).trim();
      if (k === 'title' && v) title = v;
      else if (k === 'library' && v) library = v;
      else if (k === 'scripts' && v) scripts = v;
    }
    return { title, library, scripts };
  } catch {
    return { title: '', library: null, scripts: null };
  }
}

function listRgssFonts(root: string): string[] {
  const fontsDir = path.join(root, 'Fonts');
  if (isSymlinkPath(fontsDir) || !fs.existsSync(fontsDir)) return [];
  try {
    if (!fs.statSync(fontsDir).isDirectory()) return [];
    return fs
      .readdirSync(fontsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(?:ttf|otf|ttc)$/i.test(e.name))
      .map((e) => `Fonts/${e.name}`)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function resolveRgssExe(root: string): string | null {
  const gameExe = path.join(root, 'Game.exe');
  if (!isSymlinkPath(gameExe) && fs.existsSync(gameExe) && fs.statSync(gameExe).isFile()) {
    return 'Game.exe';
  }
  try {
    const exes = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.exe$/i.test(e.name) && !/^(?:unins|setup|config)/i.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
    return exes[0] ?? null;
  } catch {
    return null;
  }
}

const MAX_RGSS_BFS_DEPTH = 3;
const MAX_RGSS_BFS_DIRS = 512;
const RGSS_BFS_SKIP_DIRS = new Set([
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

function joinRgssPosixRel(prefix: string, rel: string): string {
  const cleanPrefix = prefix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const cleanRel = rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleanPrefix || cleanPrefix === '.') {
    return cleanRel || '.';
  }
  if (!cleanRel || cleanRel === '.') {
    return cleanPrefix;
  }
  return `${cleanPrefix}/${cleanRel}`;
}

function listRgssBfsChildDirs(workspaceRoot: string, relDir: string): string[] {
  const absDir = relDir === '.' ? workspaceRoot : path.join(workspaceRoot, ...relDir.split('/'));
  if (isSymlinkPath(absDir) || !fs.existsSync(absDir)) return [];
  try {
    if (!fs.statSync(absDir).isDirectory()) return [];
    const ents = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const out: string[] = [];
    for (const ent of ents) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith('.')) continue;
      if (RGSS_BFS_SKIP_DIRS.has(ent.name.toLowerCase())) continue;
      const childAbs = path.join(absDir, ent.name);
      if (isSymlinkPath(childAbs)) continue;
      out.push(joinRgssPosixRel(relDir, ent.name));
    }
    return out;
  } catch {
    return [];
  }
}

function detectRgssProjectAtDir(workspaceRoot: string, gameRootRel: string): RgssProjectDetection | null {
  const dirAbs = gameRootRel === '.' ? workspaceRoot : path.join(workspaceRoot, ...gameRootRel.split('/'));
  if (isSymlinkPath(dirAbs) || !fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) return null;

  const ini = readGameIni(path.join(dirAbs, 'Game.ini'));
  const fonts = listRgssFonts(dirAbs).map((f) => joinRgssPosixRel(gameRootRel, f));
  const localExe = resolveRgssExe(dirAbs);
  const defaultExe = localExe ? joinRgssPosixRel(gameRootRel, localExe) : null;

  // 1) Packed archive in dirAbs (.rgss3a / .rgss2a / .rgssad)
  try {
    const rootEnts = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of rootEnts) {
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (ext !== '.rgss3a' && ext !== '.rgss2a' && ext !== '.rgssad') continue;
      const abs = path.join(dirAbs, ent.name);
      const head = detectRgssArchiveHeader(abs);
      if (!head) continue;
      const rgssVersion: 1 | 2 | 3 =
        head.engine === RPGMAKER_VXACE_ENGINE ? 3 : head.engine === RPGMAKER_VX_ENGINE ? 2 : 1;
      const displayName =
        rgssVersion === 3 ? 'RPG Maker VX Ace' : rgssVersion === 2 ? 'RPG Maker VX' : 'RPG Maker XP';
      return {
        engine: head.engine,
        displayName,
        rgssVersion,
        layout: 'archive',
        gameRootRel,
        archiveRel: joinRgssPosixRel(gameRootRel, ent.name),
        dataDirRel: null,
        systemDataRel: null,
        hasScriptsData: true,
        gameTitle: ini.title,
        libraryDll: ini.library,
        defaultExe,
        bundledFontFiles: fonts,
        supportsLocalFontsDir: rgssVersion === 3,
      };
    }
  } catch {
    // ignore unreadable directory
  }

  // 2) Loose Data/System.{rvdata2,rvdata,rxdata}
  const looseSpecs: ReadonlyArray<{
    ext: string;
    engine: RgssEngineId;
    displayName: string;
    rgssVersion: 1 | 2 | 3;
  }> = [
    { ext: '.rvdata2', engine: RPGMAKER_VXACE_ENGINE, displayName: 'RPG Maker VX Ace', rgssVersion: 3 },
    { ext: '.rvdata', engine: RPGMAKER_VX_ENGINE, displayName: 'RPG Maker VX', rgssVersion: 2 },
    { ext: '.rxdata', engine: RPGMAKER_XP_ENGINE, displayName: 'RPG Maker XP', rgssVersion: 1 },
  ];

  const dataDirAbs = path.join(dirAbs, 'Data');
  if (!isSymlinkPath(dataDirAbs) && fs.existsSync(dataDirAbs) && fs.statSync(dataDirAbs).isDirectory()) {
    for (const spec of looseSpecs) {
      const sysAbs = path.join(dataDirAbs, `System${spec.ext}`);
      if (isSymlinkPath(sysAbs) || !fs.existsSync(sysAbs) || !fs.statSync(sysAbs).isFile()) continue;
      // Verify Ruby Marshal v4.8 signature (0x04 0x08) to avoid false positives
      let isMarshal = false;
      try {
        const fd = fs.openSync(sysAbs, 'r');
        try {
          const sig = Buffer.alloc(2);
          if (fs.readSync(fd, sig, 0, 2, 0) === 2 && sig[0] === 0x04 && sig[1] === 0x08) {
            isMarshal = true;
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        isMarshal = false;
      }
      if (!isMarshal) continue;
      const scriptsAbs = path.join(dataDirAbs, `Scripts${spec.ext}`);
      const hasScriptsData = !isSymlinkPath(scriptsAbs) && fs.existsSync(scriptsAbs) && fs.statSync(scriptsAbs).isFile();
      return {
        engine: spec.engine,
        displayName: spec.displayName,
        rgssVersion: spec.rgssVersion,
        layout: 'loose',
        gameRootRel,
        archiveRel: null,
        dataDirRel: joinRgssPosixRel(gameRootRel, 'Data'),
        systemDataRel: joinRgssPosixRel(gameRootRel, `Data/System${spec.ext}`),
        hasScriptsData,
        gameTitle: ini.title,
        libraryDll: ini.library,
        defaultExe,
        bundledFontFiles: fonts,
        supportsLocalFontsDir: spec.rgssVersion === 3,
      };
    }
  }

  return null;
}

/**
 * Structurally detects an RPG Maker XP / VX / VX Ace workspace (either packed `.rgss*a` or loose `Data/*.r*data*`),
 * using bounded shallowest-first BFS (depth 0 -> 3, skipping hidden/internal/symlink directories).
 * Throws `RgssAmbiguousRootError` if multiple game roots exist at the same shallowest depth.
 */
export function detectRgssProject(gameDir: string): RgssProjectDetection | null {
  const root = realpathSafe(gameDir);
  if (isSymlinkPath(root) || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) return null;

  let currentLevel: string[] = ['.'];
  let visitedDirs = 0;

  for (let depth = 0; depth <= MAX_RGSS_BFS_DEPTH && currentLevel.length > 0; depth++) {
    const matches: RgssProjectDetection[] = [];
    const nextLevel: string[] = [];

    for (const relDir of currentLevel) {
      if (visitedDirs >= MAX_RGSS_BFS_DIRS) break;
      visitedDirs += 1;
      const hit = detectRgssProjectAtDir(root, relDir);
      if (hit) {
        matches.push(hit);
      } else if (depth < MAX_RGSS_BFS_DEPTH) {
        nextLevel.push(...listRgssBfsChildDirs(root, relDir));
      }
    }

    if (matches.length === 1) {
      return matches[0];
    }
    if (matches.length > 1) {
      throw new RgssAmbiguousRootError(matches.map((m) => m.gameRootRel));
    }
    currentLevel = nextLevel;
  }

  return null;
}

function basenameStemLower(relPath: string): string {
  const base = path.posix.basename(relPath.replace(/\\/g, '/'));
  const ext = path.posix.extname(base);
  return (ext ? base.slice(0, -ext.length) : base).toLowerCase();
}

function isRvpackerCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.startsWith('<!--') ||
    trimmed.startsWith('<!>') ||
    trimmed.startsWith('#')
  );
}

/**
 * Parses a single `rvpacker-txt-rs` `.txt` file into Paper Cup `TextLine` rows with track assignment.
 * Converts `rvpacker-txt-rs` escaped linebreaks (`\#`) to Paper Cup literal `\n`.
 */
export function parseRvpackerTxtFile(relPath: string, rawText: string): RvpackerCorpusRow[] {
  const normRel = relPath.replace(/\\/g, '/');
  const stem = basenameStemLower(normRel);
  const cleaned = rawText.replace(/^\uFEFF/, '');
  const lines = cleaned.split(/\r?\n/);
  const rows: RvpackerCorpusRow[] = [];

  let currentScene = stem;
  let nextIsDisplayName = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (isRvpackerCommentLine(trimmed)) {
      if (trimmed.toUpperCase().includes(RVPACKER_DISPLAY_NAME_MARKER)) {
        nextIsDisplayName = true;
      } else {
        nextIsDisplayName = false;
        const sepIdx = trimmed.indexOf(RVPACKER_SEP);
        if (sepIdx > 0) {
          const tagPart = trimmed.slice(0, sepIdx).replace(/^<!--\s*|\s*-->$/g, '').trim();
          const idPart = trimmed.slice(sepIdx + RVPACKER_SEP.length).trim();
          if (tagPart && idPart) {
            currentScene = `${tagPart}:${idPart}`;
          }
        }
      }
      continue;
    }

    const sepIdx = rawLine.indexOf(RVPACKER_SEP);
    if (sepIdx < 0) continue;

    const rawSource = rawLine.slice(0, sepIdx);
    const source = rawSource.replace(/\u0000/g, '').replace(/\\#/g, '\\n');
    if (!source.trim()) {
      nextIsDisplayName = false;
      continue;
    }

    let track: TrackName;
    let kind: TextLine['kind'];
    if (nextIsDisplayName) {
      track = 'ui';
      kind = 'system';
    } else if (SCENARIO_TXT_STEMS.has(stem) || /^map\d+$/i.test(stem)) {
      track = 'scenario';
      kind = 'say';
    } else if (UI_MENU_TXT_STEMS.has(stem)) {
      track = 'ui';
      kind = 'menu';
    } else if (UI_DB_TXT_STEMS.has(stem)) {
      track = 'ui';
      kind = 'system';
    } else {
      track = 'scenario';
      kind = 'say';
    }
    nextIsDisplayName = false;

    const lineNo = i + 1;
    rows.push({
      id: `${normRel}#${lineNo}`,
      file: normRel,
      line: lineNo,
      scene: currentScene,
      speaker: '',
      kind,
      source,
      track,
    });
  }

  return rows;
}

/**
 * Applies translated rows (`id -> target`) back into a `rvpacker-txt-rs` `.txt` file,
 * preserving all comments, metadata headers, and untouched lines byte-for-byte.
 * Converts Paper Cup literal `\n` back to `rvpacker-txt-rs` `\#`.
 */
export function applyTranslationsToRvpackerTxt(
  rawText: string,
  relPath: string,
  translatedById: ReadonlyMap<string, string>
): { text: string; appliedCount: number } {
  const normRel = relPath.replace(/\\/g, '/');
  const hasBom = rawText.startsWith('\uFEFF');
  const body = hasBom ? rawText.slice(1) : rawText;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body.split(/\r?\n/);
  let appliedCount = 0;

  const outLines = lines.map((rawLine, idx) => {
    const trimmed = rawLine.trim();
    if (!trimmed || isRvpackerCommentLine(trimmed)) return rawLine;
    const sepIdx = rawLine.indexOf(RVPACKER_SEP);
    if (sepIdx < 0) return rawLine;
    const id = `${normRel}#${idx + 1}`;
    const target = translatedById.get(id);
    if (target === undefined) return rawLine;
    if (target.includes(RVPACKER_SEP)) {
      throw new Error(`${id} 译文包含 rvpacker 分隔符 ${RVPACKER_SEP}，无法安全写回。`);
    }
    const rawSource = rawLine.slice(0, sepIdx);
    const rvTarget = target.replace(/\\n/g, '\\#');
    appliedCount += 1;
    return `${rawSource}${RVPACKER_SEP}${rvTarget}`;
  });

  return {
    text: (hasBom ? '\uFEFF' : '') + outLines.join(eol),
    appliedCount,
  };
}

/**
 * Stages a translated copy of a `rvpacker-txt-rs` translation directory (including `.rvpacker-metadata`)
 * into an isolated output directory ready for `rvpacker-txt-rs write`.
 */
export function stageTranslatedRvpackerTxtDir(
  sourceTxtDir: string,
  outTxtDir: string,
  translatedById: ReadonlyMap<string, string>
): { filesWritten: number; appliedRows: number } {
  const srcRoot = realpathSafe(sourceTxtDir);
  if (isSymlinkPath(srcRoot) || !fs.existsSync(srcRoot) || !fs.statSync(srcRoot).isDirectory()) {
    throw new Error(`rvpacker_txt 源目录不存在：${sourceTxtDir}`);
  }
  if (isSymlinkPath(outTxtDir)) {
    throw new Error(`目标目录不能是符号链接：${outTxtDir}`);
  }
  fs.mkdirSync(outTxtDir, { recursive: true });
  const dstRoot = realpathSafe(outTxtDir);

  let filesWritten = 0;
  let appliedRows = 0;

  const walk = (dir: string, relPrefix: string) => {
    const ents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (isSymlinkPath(full)) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const dst = resolveInsideDest(dstRoot, rel);
      if (ent.isDirectory()) {
        fs.mkdirSync(dst, { recursive: true });
        walk(full, rel);
      } else if (ent.isFile()) {
        if (ent.name.toLowerCase().endsWith('.txt')) {
          const raw = fs.readFileSync(full, 'utf8');
          const relLower = rel.toLowerCase();
          const candidateRels = [rel];
          if (!relLower.startsWith('translation/')) {
            candidateRels.push(`translation/${rel}`);
          }
          if (!relLower.startsWith('rvpacker_txt/')) {
            candidateRels.push(`rvpacker_txt/${rel}`);
            if (!relLower.startsWith('translation/')) {
              candidateRels.push(`rvpacker_txt/translation/${rel}`);
            }
          }
          let res = { text: raw, appliedCount: 0 };
          for (const cand of candidateRels) {
            const attempt = applyTranslationsToRvpackerTxt(raw, cand, translatedById);
            if (attempt.appliedCount > 0) {
              res = attempt;
              break;
            }
          }
          atomicWriteBuffer(dst, res.text);
          appliedRows += res.appliedCount;
          filesWritten += 1;
        } else {
          atomicWriteBuffer(dst, fs.readFileSync(full));
          filesWritten += 1;
        }
      }
    }
  };
  walk(srcRoot, '');

  return { filesWritten, appliedRows };
}
