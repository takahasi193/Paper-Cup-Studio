/**
 * Generic engine-agnostic in-place container delta patching (L0/L1 VN module).
 *
 * Supports declarative `container_patches[]` in `patch_manifest.json`:
 * - Built-in `asar`: streaming Chromium-Pickle + UTF-8 JSON ASAR patcher & restorer
 *   (pure Node.js stdlib; zero npm dependencies; 4 MiB chunk streaming; SHA-256 integrity
 *   block recalculation; smart idempotent entry-only backup; byte-identical restore).
 * - Extensible `custom`: invokes an adapter-bundled pure PowerShell 5.1 handler obeying
 *   the standard `-Action apply|restore` CLI contract.
 * - Zero-dependency pure-ASCII Windows PowerShell 5.1 (`patch_containers.ps1`) generator
 *   for end-user `install_patch.bat` / `uninstall_patch.bat` without Python or Node.js.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ArchiveError,
  atomicWriteFile,
  hashFileSha256,
  isSymlinkPath,
  realpathSafe,
  safeIsDir,
  safeIsFile,
  sha256Hex,
  staysInside,
  toPosixRel,
} from './fs-safe.js';

export const CONTAINER_PATCH_FORMATS = ['asar', 'custom'] as const;
export type ContainerPatchFormat = (typeof CONTAINER_PATCH_FORMATS)[number];

export const CONTAINER_PATCH_PS1_NAME = 'patch_containers.ps1';
export const CONTAINER_BACKUP_SUBDIR = 'container_entries';
export const ASAR_DEFAULT_INTEGRITY_BLOCK_SIZE = 4 * 1024 * 1024;
const STREAM_COPY_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

export interface ContainerPatchEntrySpec {
  patch_rel: string;
  entry_path: string;
  action: 'replace' | 'add';
  sha256: string;
  bytes: number;
}

export interface ContainerPatchSpec {
  id: string;
  target_rel: string;
  format: ContainerPatchFormat;
  entries: ContainerPatchEntrySpec[];
  patcher_rel?: string;
  patcher_sha256?: string;
}

export interface AsarIntegritySpec {
  algorithm: string;
  hash: string;
  blockSize: number;
  blocks: string[];
}

export interface AsarNode {
  files?: Record<string, AsarNode>;
  size?: number;
  offset?: string;
  unpacked?: boolean;
  executable?: boolean;
  link?: string;
  integrity?: AsarIntegritySpec;
  [extra: string]: unknown;
}

export interface ParsedAsarHeader {
  rawHeaderBytes: Buffer;
  dataOffset: number;
  jsonByteLen: number;
  root: AsarNode;
  fileSize: number;
}

interface FlatPackedAsarEntry {
  entryPath: string;
  node: AsarNode;
  offset: number;
  size: number;
}

export interface ContainerBackupMeta {
  schema: 1;
  id: string;
  target_rel: string;
  format: ContainerPatchFormat;
  orig_header_size: number;
  orig_target_size: number;
  replaced_entries: string[];
  added_entries: string[];
}

export class ContainerPatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContainerPatchError';
  }
}

export function deriveContainerPatchId(targetRel: string): string {
  const norm = toPosixRel(targetRel).toLowerCase();
  const slug = norm
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'container';
  const digest = sha256Hex(norm).slice(0, 12);
  return `${slug}_${digest}`;
}

export function normalizeContainerEntryPath(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned.includes('\x00') || /^[A-Za-z]:/.test(cleaned) || cleaned.startsWith('/')) {
    throw new ContainerPatchError(`容器内部路径不合法：${rawPath}`);
  }
  const parts = cleaned.split('/').filter((seg) => seg && seg !== '.');
  if (parts.length === 0 || parts.some((seg) => seg === '..')) {
    throw new ContainerPatchError(`容器内部路径包含越界段：${rawPath}`);
  }
  return parts.join('/');
}

function assertCleanRelativePath(rawRel: string, label: string): string {
  const rawTrimmed = rawRel.replace(/\\/g, '/').trim();
  if (!rawTrimmed) {
    throw new ContainerPatchError(`container_patches 缺少有效的 ${label}`);
  }
  if (rawTrimmed.includes('\x00') || /^[A-Za-z]:/.test(rawTrimmed) || rawTrimmed.startsWith('/')) {
    throw new ContainerPatchError(`container_patches ${label} 不合法（禁止绝对路径或盘符路径）：${rawRel}`);
  }
  const parts = rawTrimmed.split('/').filter((seg) => seg && seg !== '.');
  if (parts.length === 0 || parts.some((seg) => seg === '..')) {
    throw new ContainerPatchError(`container_patches ${label} 不合法（包含路径穿越）：${rawRel}`);
  }
  const cleaned = parts.join('/');
  try {
    staysInside('.', cleaned);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ContainerPatchError(`container_patches ${label} 不合法：${msg}`);
  }
  return cleaned;
}

export function normalizeAndValidateContainerPatches(
  patchDir: string,
  rawList: unknown
): ContainerPatchSpec[] {
  if (rawList === undefined || rawList === null) return [];
  if (!Array.isArray(rawList)) {
    throw new ContainerPatchError('patch_manifest.json 的 container_patches 必须是数组');
  }
  const absPatchDir = realpathSafe(patchDir);
  const out: ContainerPatchSpec[] = [];
  const seenTargets = new Set<string>();
  const seenIds = new Set<string>();

  for (let i = 0; i < rawList.length; i++) {
    const rawItem = rawList[i];
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new ContainerPatchError(`container_patches[${i}] 必须是 JSON 对象`);
    }
    const rec = rawItem as Record<string, unknown>;
    const targetRel = assertCleanRelativePath(String(rec.target_rel ?? ''), `container_patches[${i}].target_rel`);
    const targetKey = process.platform === 'win32' ? targetRel.toLowerCase() : targetRel;
    if (seenTargets.has(targetKey)) {
      throw new ContainerPatchError(`container_patches 中存在重复的 target_rel：${targetRel}`);
    }
    seenTargets.add(targetKey);

    const rawFormat = typeof rec.format === 'string' ? rec.format.trim().toLowerCase() : '';
    if (!CONTAINER_PATCH_FORMATS.includes(rawFormat as ContainerPatchFormat)) {
      throw new ContainerPatchError(
        `container_patches[${i}].format 不支持：${JSON.stringify(rec.format)}（支持：${CONTAINER_PATCH_FORMATS.join(', ')}）`
      );
    }
    const format = rawFormat as ContainerPatchFormat;

    const rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
    const id = rawId || deriveContainerPatchId(targetRel);
    if (!SAFE_ID_RE.test(id)) {
      throw new ContainerPatchError(`container_patches[${i}].id 格式不合法（仅允许字母/数字/._-）：${id}`);
    }
    const idKey = id.toLowerCase();
    if (seenIds.has(idKey)) {
      throw new ContainerPatchError(`container_patches 中存在重复的 id：${id}`);
    }
    seenIds.add(idKey);

    let patcherRel: string | undefined;
    let patcherSha256: string | undefined;
    if (format === 'custom') {
      patcherRel = assertCleanRelativePath(String(rec.patcher_rel ?? ''), `container_patches[${i}].patcher_rel`);
      if (!patcherRel.toLowerCase().endsWith('.ps1')) {
        throw new ContainerPatchError(`container_patches[${i}].patcher_rel 必须指向 .ps1 脚本：${patcherRel}`);
      }
      const patcherAbs = staysInside(absPatchDir, patcherRel);
      if (isSymlinkPath(patcherAbs) || !safeIsFile(patcherAbs)) {
        throw new ContainerPatchError(`container_patches[${i}].patcher_rel 引用的脚本不存在或是符号链接：${patcherRel}`);
      }
      const patcherSize = fs.statSync(patcherAbs).size;
      if (patcherSize <= 0) {
        throw new ContainerPatchError(`container_patches[${i}].patcher_rel 脚本不能为空：${patcherRel}`);
      }
      const actualPatcherSha = hashFileSha256(patcherAbs);
      const declaredPatcherSha = typeof rec.patcher_sha256 === 'string' ? rec.patcher_sha256.trim().toLowerCase() : '';
      if (declaredPatcherSha) {
        if (!SHA256_HEX_RE.test(declaredPatcherSha)) {
          throw new ContainerPatchError(`container_patches[${i}].patcher_sha256 格式无效`);
        }
        if (declaredPatcherSha !== actualPatcherSha) {
          throw new ContainerPatchError(`container_patches[${i}].patcher_sha256 校验不匹配：${patcherRel}`);
        }
      }
      patcherSha256 = actualPatcherSha;
    }

    if (!Array.isArray(rec.entries) || rec.entries.length === 0) {
      throw new ContainerPatchError(`container_patches[${i}].entries 必须是非空数组`);
    }

    const entries: ContainerPatchEntrySpec[] = [];
    const seenEntries = new Set<string>();
    for (let j = 0; j < rec.entries.length; j++) {
      const rawEntry = rec.entries[j];
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        throw new ContainerPatchError(`container_patches[${i}].entries[${j}] 必须是 JSON 对象`);
      }
      const eRec = rawEntry as Record<string, unknown>;
      const patchRel = assertCleanRelativePath(
        String(eRec.patch_rel ?? ''),
        `container_patches[${i}].entries[${j}].patch_rel`
      );
      const entryPath = normalizeContainerEntryPath(String(eRec.entry_path ?? ''));
      if (seenEntries.has(entryPath)) {
        throw new ContainerPatchError(`container_patches[${i}] 中存在重复的 entry_path：${entryPath}`);
      }
      seenEntries.add(entryPath);

      const rawAction = typeof eRec.action === 'string' ? eRec.action.trim().toLowerCase() : '';
      if (rawAction !== 'replace' && rawAction !== 'add') {
        throw new ContainerPatchError(
          `container_patches[${i}].entries[${j}].action 必须为 "replace" 或 "add"（实际：${JSON.stringify(eRec.action)}）`
        );
      }

      const payloadAbs = staysInside(absPatchDir, patchRel);
      if (isSymlinkPath(payloadAbs) || !safeIsFile(payloadAbs)) {
        throw new ContainerPatchError(
          `container_patches[${i}].entries[${j}].patch_rel 引用的文件不存在或是符号链接：${patchRel}`
        );
      }
      const st = fs.statSync(payloadAbs);
      const expectedBytes =
        typeof eRec.bytes === 'number'
          ? eRec.bytes
          : typeof eRec.size_bytes === 'number'
            ? eRec.size_bytes
            : undefined;
      if (expectedBytes !== undefined && expectedBytes !== st.size) {
        throw new ContainerPatchError(
          `容器补丁载荷大小与清单不符（${patchRel}：期望 ${expectedBytes}，实际 ${st.size}）`
        );
      }
      const actualSha = hashFileSha256(payloadAbs);
      const declaredSha = typeof eRec.sha256 === 'string' ? eRec.sha256.trim().toLowerCase() : '';
      if (declaredSha) {
        if (!SHA256_HEX_RE.test(declaredSha)) {
          throw new ContainerPatchError(`container_patches[${i}].entries[${j}].sha256 格式无效`);
        }
        if (declaredSha !== actualSha) {
          throw new ContainerPatchError(`容器补丁载荷 SHA-256 与清单不符：${patchRel}`);
        }
      }

      entries.push({
        patch_rel: patchRel,
        entry_path: entryPath,
        action: rawAction,
        sha256: actualSha,
        bytes: st.size,
      });
    }

    out.push({
      id,
      target_rel: targetRel,
      format,
      entries,
      ...(patcherRel ? { patcher_rel: patcherRel, patcher_sha256: patcherSha256 } : {}),
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Pure TypeScript ASAR Codec (Chromium Pickle header + streaming payload copy)
// ---------------------------------------------------------------------------

export function encodeAsarHeader(root: AsarNode): Buffer {
  const jsonBuf = Buffer.from(JSON.stringify(root), 'utf8');
  const jsonLen = jsonBuf.length;
  const pad = (4 - (jsonLen % 4)) % 4;
  const headerPayloadSize = 4 + jsonLen + pad;
  const headerPickleSize = 4 + headerPayloadSize;
  const out = Buffer.alloc(16 + jsonLen + pad);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerPickleSize, 4);
  out.writeUInt32LE(headerPayloadSize, 8);
  out.writeUInt32LE(jsonLen, 12);
  jsonBuf.copy(out, 16);
  return out;
}

export function parseAsarHeaderBuffer(rawHeader: Buffer, fileSize?: number): ParsedAsarHeader {
  if (rawHeader.length < 16) {
    throw new ContainerPatchError(`ASAR 头部长度不足（${rawHeader.length} B）`);
  }
  const sizePicklePayloadLen = rawHeader.readUInt32LE(0);
  const headerPickleSize = rawHeader.readUInt32LE(4);
  const headerPayloadSize = rawHeader.readUInt32LE(8);
  const jsonByteLen = rawHeader.readUInt32LE(12);
  if (sizePicklePayloadLen !== 4) {
    throw new ContainerPatchError(`ASAR Pickle 尺寸头无效（期望 4，实际 ${sizePicklePayloadLen}）`);
  }
  const dataOffset = 8 + headerPickleSize;
  if (
    headerPickleSize < 8 ||
    headerPayloadSize < 4 ||
    dataOffset > rawHeader.length ||
    16 + jsonByteLen > dataOffset ||
    headerPayloadSize > headerPickleSize - 4
  ) {
    throw new ContainerPatchError(
      `ASAR 头部尺寸越界（headerPickleSize=${headerPickleSize}, headerPayloadSize=${headerPayloadSize}, jsonByteLen=${jsonByteLen}）`
    );
  }
  if (fileSize !== undefined && dataOffset > fileSize) {
    throw new ContainerPatchError(`ASAR 数据偏移 ${dataOffset} 超出文件大小 ${fileSize}`);
  }
  const jsonText = rawHeader.subarray(16, 16 + jsonByteLen).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new ContainerPatchError(`ASAR 头部 JSON 解析失败：${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof (parsed as AsarNode).files !== 'object') {
    throw new ContainerPatchError('ASAR 头部 JSON 缺少顶层 files 对象');
  }
  return {
    rawHeaderBytes: Buffer.from(rawHeader.subarray(0, dataOffset)),
    dataOffset,
    jsonByteLen,
    root: parsed as AsarNode,
    fileSize: fileSize ?? rawHeader.length,
  };
}

export function parseAsarHeader(asarPath: string): ParsedAsarHeader {
  if (isSymlinkPath(asarPath) || !safeIsFile(asarPath)) {
    throw new ContainerPatchError(`ASAR 目标文件不存在或是符号链接：${asarPath}`);
  }
  const st = fs.statSync(asarPath);
  if (st.size < 16) {
    throw new ContainerPatchError(`ASAR 文件过小（${st.size} B）：${asarPath}`);
  }
  const fd = fs.openSync(asarPath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    if (fs.readSync(fd, prefix, 0, 16, 0) !== 16) {
      throw new ContainerPatchError(`无法读取 ASAR 文件头：${asarPath}`);
    }
    const sizePicklePayloadLen = prefix.readUInt32LE(0);
    const headerPickleSize = prefix.readUInt32LE(4);
    if (sizePicklePayloadLen !== 4) {
      throw new ContainerPatchError(`ASAR Pickle 尺寸头无效（期望 4，实际 ${sizePicklePayloadLen}）：${asarPath}`);
    }
    const dataOffset = 8 + headerPickleSize;
    if (dataOffset < 16 || dataOffset > MAX_ASAR_HEADER_BYTES || dataOffset > st.size) {
      throw new ContainerPatchError(`ASAR 头部偏移无效（dataOffset=${dataOffset}, fileSize=${st.size}）：${asarPath}`);
    }
    const rawHeader = Buffer.alloc(dataOffset);
    prefix.copy(rawHeader, 0, 0, 16);
    const remaining = dataOffset - 16;
    if (remaining > 0) {
      let readTotal = 0;
      while (readTotal < remaining) {
        const n = fs.readSync(fd, rawHeader, 16 + readTotal, remaining - readTotal, 16 + readTotal);
        if (n <= 0) throw new ContainerPatchError(`读取 ASAR 头部时遇到意外 EOF：${asarPath}`);
        readTotal += n;
      }
    }
    return parseAsarHeaderBuffer(rawHeader, st.size);
  } finally {
    fs.closeSync(fd);
  }
}

function collectFlatPackedEntries(root: AsarNode): FlatPackedAsarEntry[] {
  const out: FlatPackedAsarEntry[] = [];
  const walk = (node: AsarNode, prefix: string) => {
    if (!node.files || typeof node.files !== 'object') return;
    for (const name of Object.keys(node.files)) {
      const child = node.files[name];
      if (!child || typeof child !== 'object') continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (child.files && typeof child.files === 'object') {
        walk(child, rel);
        continue;
      }
      if (child.unpacked === true || typeof child.link === 'string') {
        continue;
      }
      if (typeof child.size === 'number' && typeof child.offset === 'string') {
        const offset = Number(child.offset);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(child.size) || child.size < 0) {
          throw new ContainerPatchError(`ASAR 条目偏移或大小不合法：${rel}`);
        }
        out.push({ entryPath: rel, node: child, offset, size: child.size });
      }
    }
  };
  walk(root, '');
  return out;
}

function hasAnyIntegrityField(root: AsarNode): boolean {
  let found = false;
  const walk = (node: AsarNode) => {
    if (found) return;
    if (node.integrity && typeof node.integrity === 'object') {
      found = true;
      return;
    }
    if (node.files && typeof node.files === 'object') {
      for (const child of Object.values(node.files)) {
        if (child && typeof child === 'object') walk(child);
      }
    }
  };
  walk(root);
  return found;
}

function lookupAsarNode(root: AsarNode, entryPath: string): AsarNode | null {
  const parts = entryPath.split('/');
  let cur: AsarNode = root;
  for (const part of parts) {
    if (!cur.files || typeof cur.files !== 'object' || !Object.prototype.hasOwnProperty.call(cur.files, part)) {
      return null;
    }
    cur = cur.files[part];
  }
  return cur;
}

function ensureAsarFileNode(root: AsarNode, entryPath: string): AsarNode {
  const parts = entryPath.split('/');
  let cur: AsarNode = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!cur.files || typeof cur.files !== 'object') {
      cur.files = {};
    }
    const existing = cur.files[seg];
    if (existing && !existing.files) {
      throw new ContainerPatchError(`ASAR 中间路径「${parts.slice(0, i + 1).join('/')}」已是文件而非目录`);
    }
    if (!existing) {
      cur.files[seg] = { files: {} };
    }
    cur = cur.files[seg];
  }
  if (!cur.files || typeof cur.files !== 'object') {
    cur.files = {};
  }
  const leaf = parts[parts.length - 1];
  const existingLeaf = cur.files[leaf];
  if (existingLeaf && existingLeaf.files) {
    throw new ContainerPatchError(`ASAR 目标路径「${entryPath}」是目录而非文件`);
  }
  if (!existingLeaf) {
    cur.files[leaf] = { size: 0, offset: '0' };
  }
  return cur.files[leaf];
}

export function computeAsarIntegrityForFile(
  filePath: string,
  blockSize = ASAR_DEFAULT_INTEGRITY_BLOCK_SIZE
): AsarIntegritySpec {
  const safeBlockSize = blockSize > 0 ? blockSize : ASAR_DEFAULT_INTEGRITY_BLOCK_SIZE;
  const fullHash = crypto.createHash('sha256');
  const blocks: string[] = [];
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(Math.min(safeBlockSize, STREAM_COPY_CHUNK_BYTES));
    let blockHash = crypto.createHash('sha256');
    let blockRemaining = safeBlockSize;
    let fileOffset = 0;
    let totalRead = 0;
    while (true) {
      const toRead = Math.min(chunk.length, blockRemaining);
      const n = fs.readSync(fd, chunk, 0, toRead, fileOffset);
      if (n <= 0) break;
      const slice = n === chunk.length ? chunk : chunk.subarray(0, n);
      fullHash.update(slice);
      blockHash.update(slice);
      fileOffset += n;
      totalRead += n;
      blockRemaining -= n;
      if (blockRemaining === 0) {
        blocks.push(blockHash.digest('hex'));
        blockHash = crypto.createHash('sha256');
        blockRemaining = safeBlockSize;
      }
    }
    if (totalRead === 0 || blockRemaining < safeBlockSize) {
      blocks.push(blockHash.digest('hex'));
    }
    return {
      algorithm: 'SHA256',
      hash: fullHash.digest('hex'),
      blockSize: safeBlockSize,
      blocks,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function streamCopyFdSlice(
  srcFd: number,
  srcOffset: number,
  length: number,
  dstFd: number,
  buf: Buffer
): void {
  let remaining = length;
  let pos = srcOffset;
  while (remaining > 0) {
    const toRead = Math.min(buf.length, remaining);
    const n = fs.readSync(srcFd, buf, 0, toRead, pos);
    if (n <= 0) {
      throw new ContainerPatchError(`流式读取源容器数据时意外 EOF（offset=${pos}, remaining=${remaining}）`);
    }
    let written = 0;
    while (written < n) {
      written += fs.writeSync(dstFd, buf, written, n - written);
    }
    pos += n;
    remaining -= n;
  }
}

function streamWriteAll(dstFd: number, data: Buffer): void {
  let written = 0;
  while (written < data.length) {
    written += fs.writeSync(dstFd, data, written, data.length - written);
  }
}

function streamCopyFileToFd(srcPath: string, dstFd: number, buf: Buffer): number {
  const st = fs.statSync(srcPath);
  const fd = fs.openSync(srcPath, 'r');
  try {
    streamCopyFdSlice(fd, 0, st.size, dstFd, buf);
    return st.size;
  } finally {
    fs.closeSync(fd);
  }
}

function extractFdSliceToFile(srcFd: number, srcOffset: number, length: number, dstPath: string, buf: Buffer): void {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  const tmpPath = `${dstPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const dstFd = fs.openSync(tmpPath, 'w');
  try {
    streamCopyFdSlice(srcFd, srcOffset, length, dstFd, buf);
    fs.fsyncSync(dstFd);
  } catch (err) {
    try {
      fs.closeSync(dstFd);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
  fs.closeSync(dstFd);
  fs.renameSync(tmpPath, dstPath);
}

function readBackupMeta(backupEntryDir: string): ContainerBackupMeta | null {
  const metaPath = path.join(backupEntryDir, 'meta.json');
  if (!safeIsFile(metaPath)) return null;
  try {
    const raw = fs.readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as ContainerBackupMeta;
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== 1) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function applyAsarContainerPatch(params: {
  targetAsarPath: string;
  patchDir: string;
  spec: ContainerPatchSpec;
  /** Optional `.papercup_backup` root directory. When omitted/null, no backup is written (e.g. smoke/readback sandbox). */
  backupRoot?: string | null;
}): { changedEntries: number; outputSize: number } {
  const { targetAsarPath, patchDir, spec, backupRoot } = params;
  const absTarget = path.resolve(targetAsarPath);
  const absPatchDir = realpathSafe(patchDir);
  const parsed = parseAsarHeader(absTarget);

  const existingPacked = collectFlatPackedEntries(parsed.root);
  const existingByPath = new Map<string, FlatPackedAsarEntry>();
  for (const item of existingPacked) {
    existingByPath.set(item.entryPath, item);
  }
  const shouldMaintainIntegrity = hasAnyIntegrityField(parsed.root);

  // Validate all patch entries BEFORE mutating backup or target
  const resolvedPayloads = new Map<
    string,
    { entry: ContainerPatchEntrySpec; payloadAbs: string; size: number; existingNode: AsarNode | null }
  >();
  for (const entry of spec.entries) {
    const payloadAbs = staysInside(absPatchDir, entry.patch_rel);
    if (isSymlinkPath(payloadAbs) || !safeIsFile(payloadAbs)) {
      throw new ContainerPatchError(`容器补丁载荷不存在：${entry.patch_rel}`);
    }
    const payloadSize = fs.statSync(payloadAbs).size;
    if (payloadSize !== entry.bytes) {
      throw new ContainerPatchError(`容器补丁载荷大小不匹配：${entry.patch_rel}`);
    }
    const actualSha = hashFileSha256(payloadAbs);
    if (actualSha !== entry.sha256.toLowerCase()) {
      throw new ContainerPatchError(`容器补丁载荷 SHA-256 校验失败：${entry.patch_rel}`);
    }

    const existingNode = lookupAsarNode(parsed.root, entry.entry_path);
    if (existingNode) {
      if (existingNode.files) {
        throw new ContainerPatchError(`ASAR 条目「${entry.entry_path}」是目录而非文件`);
      }
      if (existingNode.unpacked === true) {
        throw new ContainerPatchError(
          `ASAR 条目「${entry.entry_path}」标记为 unpacked=true（实际位于 ${spec.target_rel}.unpacked/${entry.entry_path}），请改用普通 artifacts[] replace_file 替换磁盘文件而非通过 container_patches 修改`
        );
      }
      if (typeof existingNode.link === 'string') {
        throw new ContainerPatchError(`ASAR 条目「${entry.entry_path}」是符号链接，不支持通过 container_patches 直接覆写`);
      }
    } else if (entry.action === 'replace') {
      throw new ContainerPatchError(`ASAR 容器 ${spec.target_rel} 中不存在待替换条目：${entry.entry_path}`);
    }

    resolvedPayloads.set(entry.entry_path, {
      entry,
      payloadAbs,
      size: payloadSize,
      existingNode,
    });
  }

  const copyBuf = Buffer.allocUnsafe(STREAM_COPY_CHUNK_BYTES);
  const srcFd = fs.openSync(absTarget, 'r');
  try {
    // 1. Smart idempotent entry-only backup (original header + first-touch original bytes of replaced entries)
    if (backupRoot) {
      const containerBackupDir = path.join(path.resolve(backupRoot), CONTAINER_BACKUP_SUBDIR, spec.id);
      fs.mkdirSync(containerBackupDir, { recursive: true });
      const origHeaderPath = path.join(containerBackupDir, 'orig_header.bin');
      let meta = readBackupMeta(containerBackupDir);
      if (!meta) {
        atomicWriteFile(origHeaderPath, parsed.rawHeaderBytes);
        meta = {
          schema: 1,
          id: spec.id,
          target_rel: spec.target_rel,
          format: 'asar',
          orig_header_size: parsed.rawHeaderBytes.length,
          orig_target_size: parsed.fileSize,
          replaced_entries: [],
          added_entries: [],
        };
      }
      const replacedSet = new Set(meta.replaced_entries);
      const addedSet = new Set(meta.added_entries);
      const origEntriesDir = path.join(containerBackupDir, 'orig_entries');

      for (const [entryPath, info] of resolvedPayloads.entries()) {
        if (replacedSet.has(entryPath) || addedSet.has(entryPath)) {
          continue; // Preserve first-touch original backup on idempotent re-install / upgrade
        }
        const origPacked = existingByPath.get(entryPath);
        if (origPacked) {
          const origEntryOut = staysInside(origEntriesDir, entryPath);
          extractFdSliceToFile(srcFd, parsed.dataOffset + origPacked.offset, origPacked.size, origEntryOut, copyBuf);
          replacedSet.add(entryPath);
        } else {
          addedSet.add(entryPath);
        }
      }
      meta.replaced_entries = Array.from(replacedSet).sort();
      meta.added_entries = Array.from(addedSet).sort();
      atomicWriteFile(path.join(containerBackupDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    }

    // 2. Clone JSON header tree, apply new entry sizes/integrity, and compute compact new offsets
    const nextRoot = JSON.parse(JSON.stringify(parsed.root)) as AsarNode;
    for (const [entryPath, info] of resolvedPayloads.entries()) {
      const node = ensureAsarFileNode(nextRoot, entryPath);
      node.size = info.size;
      node.offset = '0';
      delete node.unpacked;
      delete node.link;
      if (shouldMaintainIntegrity || node.integrity) {
        const blockSize =
          node.integrity && typeof node.integrity.blockSize === 'number' && node.integrity.blockSize > 0
            ? node.integrity.blockSize
            : ASAR_DEFAULT_INTEGRITY_BLOCK_SIZE;
        node.integrity = computeAsarIntegrityForFile(info.payloadAbs, blockSize);
      }
    }

    const nextPacked = collectFlatPackedEntries(nextRoot);
    let cursor = 0;
    const writePlan: Array<{
      entryPath: string;
      size: number;
      source: { kind: 'payload'; filePath: string } | { kind: 'orig'; absOffset: number };
    }> = [];

    for (const item of nextPacked) {
      const payload = resolvedPayloads.get(item.entryPath);
      if (payload) {
        item.node.offset = String(cursor);
        item.node.size = payload.size;
        writePlan.push({
          entryPath: item.entryPath,
          size: payload.size,
          source: { kind: 'payload', filePath: payload.payloadAbs },
        });
        cursor += payload.size;
      } else {
        const origItem = existingByPath.get(item.entryPath);
        if (!origItem) {
          throw new ContainerPatchError(`无法定位原 ASAR 条目：${item.entryPath}`);
        }
        item.node.offset = String(cursor);
        item.node.size = origItem.size;
        writePlan.push({
          entryPath: item.entryPath,
          size: origItem.size,
          source: { kind: 'orig', absOffset: parsed.dataOffset + origItem.offset },
        });
        cursor += origItem.size;
      }
    }

    const newHeaderBuf = encodeAsarHeader(nextRoot);
    const tmpTarget = `${absTarget}.papercup.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const dstFd = fs.openSync(tmpTarget, 'w');
    let closedDst = false;
    try {
      streamWriteAll(dstFd, newHeaderBuf);
      for (const step of writePlan) {
        if (step.size === 0) continue;
        if (step.source.kind === 'payload') {
          const written = streamCopyFileToFd(step.source.filePath, dstFd, copyBuf);
          if (written !== step.size) {
            throw new ContainerPatchError(`写入载荷字节数不符：${step.entryPath}`);
          }
        } else {
          streamCopyFdSlice(srcFd, step.source.absOffset, step.size, dstFd, copyBuf);
        }
      }
      fs.fsyncSync(dstFd);
      fs.closeSync(dstFd);
      closedDst = true;
    } catch (err) {
      if (!closedDst) {
        try {
          fs.closeSync(dstFd);
        } catch {
          // ignore
        }
      }
      try {
        if (fs.existsSync(tmpTarget)) fs.rmSync(tmpTarget, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }

    // Close source FD before atomic rename on Windows (Windows locks open files against rename replacement)
    fs.closeSync(srcFd);
    try {
      fs.renameSync(tmpTarget, absTarget);
    } catch (err) {
      try {
        if (fs.existsSync(tmpTarget)) fs.rmSync(tmpTarget, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }

    return {
      changedEntries: resolvedPayloads.size,
      outputSize: newHeaderBuf.length + cursor,
    };
  } catch (err) {
    try {
      fs.closeSync(srcFd);
    } catch {
      // already closed
    }
    throw err;
  }
}

export function restoreAsarContainerPatch(params: {
  targetAsarPath: string;
  backupRoot: string;
  specId: string;
}): { restored: boolean; outputSize: number } {
  const { targetAsarPath, backupRoot, specId } = params;
  const absTarget = path.resolve(targetAsarPath);
  const containerBackupDir = path.join(path.resolve(backupRoot), CONTAINER_BACKUP_SUBDIR, specId);
  const meta = readBackupMeta(containerBackupDir);
  if (!meta) {
    return { restored: false, outputSize: 0 };
  }
  const origHeaderPath = path.join(containerBackupDir, 'orig_header.bin');
  if (!safeIsFile(origHeaderPath)) {
    throw new ContainerPatchError(`缺少原始 ASAR 头备份文件：${origHeaderPath}`);
  }
  const origHeaderRaw = fs.readFileSync(origHeaderPath);
  const origHeader = parseAsarHeaderBuffer(origHeaderRaw, meta.orig_target_size);
  const curParsed = parseAsarHeader(absTarget);

  const curByPath = new Map<string, FlatPackedAsarEntry>();
  for (const item of collectFlatPackedEntries(curParsed.root)) {
    curByPath.set(item.entryPath, item);
  }

  const origPacked = collectFlatPackedEntries(origHeader.root).sort((a, b) => a.offset - b.offset);
  const replacedSet = new Set(meta.replaced_entries);
  const origEntriesDir = path.join(containerBackupDir, 'orig_entries');

  const copyBuf = Buffer.allocUnsafe(STREAM_COPY_CHUNK_BYTES);
  const srcFd = fs.openSync(absTarget, 'r');
  const tmpTarget = `${absTarget}.papercup.restore.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let dstFd: number | null = null;
  let closedSrc = false;
  try {
    dstFd = fs.openSync(tmpTarget, 'w');
    streamWriteAll(dstFd, origHeader.rawHeaderBytes);
    let dataCursor = 0;

    for (const origItem of origPacked) {
      if (origItem.size === 0) continue;
      if (origItem.offset > dataCursor) {
        // Preserve any zero-byte alignment gap present in the original archive
        let padLeft = origItem.offset - dataCursor;
        const zeros = Buffer.alloc(Math.min(padLeft, 65536));
        while (padLeft > 0) {
          const chunkLen = Math.min(padLeft, zeros.length);
          streamWriteAll(dstFd, chunkLen === zeros.length ? zeros : zeros.subarray(0, chunkLen));
          padLeft -= chunkLen;
        }
        dataCursor = origItem.offset;
      } else if (origItem.offset < dataCursor) {
        // Deduplicated shared offset in original archive; already covered
        continue;
      }

      if (replacedSet.has(origItem.entryPath)) {
        const bakFile = staysInside(origEntriesDir, origItem.entryPath);
        if (!safeIsFile(bakFile)) {
          throw new ContainerPatchError(`缺少原始条目备份文件：${origItem.entryPath}`);
        }
        const written = streamCopyFileToFd(bakFile, dstFd, copyBuf);
        if (written !== origItem.size) {
          throw new ContainerPatchError(
            `原始条目备份大小不符（${origItem.entryPath}：期望 ${origItem.size}，实际 ${written}）`
          );
        }
      } else {
        const curItem = curByPath.get(origItem.entryPath);
        if (!curItem || curItem.size !== origItem.size) {
          throw new ContainerPatchError(
            `当前 ASAR 中未改动条目缺失或大小变化，无法安全还原：${origItem.entryPath}`
          );
        }
        streamCopyFdSlice(srcFd, curParsed.dataOffset + curItem.offset, origItem.size, dstFd, copyBuf);
      }
      dataCursor += origItem.size;
    }

    const totalSize = origHeader.rawHeaderBytes.length + dataCursor;
    if (totalSize !== meta.orig_target_size) {
      throw new ContainerPatchError(
        `还原后的 ASAR 体积与原版不一致（期望 ${meta.orig_target_size} B，实际 ${totalSize} B）`
      );
    }

    fs.fsyncSync(dstFd);
    fs.closeSync(dstFd);
    dstFd = null;
    fs.closeSync(srcFd);
    closedSrc = true;
    fs.renameSync(tmpTarget, absTarget);
    fs.rmSync(containerBackupDir, { recursive: true, force: true });
    return { restored: true, outputSize: totalSize };
  } catch (err) {
    if (dstFd !== null) {
      try {
        fs.closeSync(dstFd);
      } catch {
        // ignore
      }
    }
    if (!closedSrc) {
      try {
        fs.closeSync(srcFd);
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(tmpTarget)) fs.rmSync(tmpTarget, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

export function applyContainerPatchesToDir(params: {
  patchDir: string;
  targetDir: string;
  containerPatches: readonly ContainerPatchSpec[];
  backupRoot?: string | null;
}): void {
  const { patchDir, targetDir, containerPatches, backupRoot } = params;
  if (!containerPatches.length) return;
  const absPatchDir = realpathSafe(patchDir);
  const absTargetDir = realpathSafe(targetDir);

  for (const spec of containerPatches) {
    const absTarget = staysInside(absTargetDir, spec.target_rel);
    if (isSymlinkPath(absTarget) || !safeIsFile(absTarget)) {
      throw new ContainerPatchError(`目标容器文件不存在或是符号链接：${spec.target_rel}`);
    }
    if (spec.format === 'asar') {
      applyAsarContainerPatch({
        targetAsarPath: absTarget,
        patchDir: absPatchDir,
        spec,
        backupRoot: backupRoot ?? null,
      });
    } else if (spec.format === 'custom') {
      if (process.platform !== 'win32') {
        throw new ContainerPatchError(
          `format="custom" 容器处理器（${spec.patcher_rel}）仅支持在 Windows PowerShell 环境下执行`
        );
      }
      if (!spec.patcher_rel) {
        throw new ContainerPatchError(`container_patches[${spec.id}] 缺少 patcher_rel`);
      }
      const patcherAbs = staysInside(absPatchDir, spec.patcher_rel);
      if (isSymlinkPath(patcherAbs) || !safeIsFile(patcherAbs)) {
        throw new ContainerPatchError(`自定义容器处理器不存在：${spec.patcher_rel}`);
      }
      if (spec.patcher_sha256 && hashFileSha256(patcherAbs) !== spec.patcher_sha256.toLowerCase()) {
        throw new ContainerPatchError(`自定义容器处理器 SHA-256 校验失败：${spec.patcher_rel}`);
      }

      // Break any NTFS hardlink on absTarget BEFORE invoking a custom PS1 handler so original workspace inodes can never be mutated in-place
      const statBefore = fs.statSync(absTarget);
      if (statBefore.nlink > 1) {
        const cloneTmp = `${absTarget}.papercup.unlink.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        try {
          fs.copyFileSync(absTarget, cloneTmp);
          fs.renameSync(cloneTmp, absTarget);
        } catch (err) {
          try {
            if (fs.existsSync(cloneTmp)) fs.rmSync(cloneTmp, { force: true });
          } catch {
            // ignore
          }
          throw err;
        }
      }

      const effectiveBackupDir = backupRoot
        ? path.join(path.resolve(backupRoot), CONTAINER_BACKUP_SUBDIR, spec.id)
        : path.join(absTargetDir, '.papercup_ephemeral_container_backup', spec.id);
      fs.mkdirSync(effectiveBackupDir, { recursive: true });
      const specTmpPath = path.join(
        effectiveBackupDir,
        `.spec.${process.pid}.${crypto.randomBytes(4).toString('hex')}.json`
      );
      atomicWriteFile(specTmpPath, `${JSON.stringify(spec, null, 2)}\n`);
      try {
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            patcherAbs,
            '-Action',
            'apply',
            '-GameDir',
            absTargetDir,
            '-PatchDir',
            absPatchDir,
            '-TargetRel',
            spec.target_rel,
            '-BackupDir',
            effectiveBackupDir,
            '-SpecPath',
            specTmpPath,
          ],
          {
            cwd: absPatchDir,
            timeout: 120_000,
            windowsHide: true,
            stdio: 'pipe',
          }
        );
      } catch (err) {
        const e = err as { stderr?: Buffer | string; stdout?: Buffer | string; message?: string };
        const detail = String(e.stderr || e.stdout || e.message || '').trim().slice(0, 600);
        throw new ContainerPatchError(`自定义容器处理器执行失败（${spec.patcher_rel}）：${detail}`);
      } finally {
        try {
          if (fs.existsSync(specTmpPath)) fs.rmSync(specTmpPath, { force: true });
        } catch {
          // ignore
        }
        if (!backupRoot) {
          try {
            fs.rmSync(path.join(absTargetDir, '.papercup_ephemeral_container_backup'), { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
      }
    } else {
      throw new ContainerPatchError(`不支持的容器补丁格式：${String(spec.format)}`);
    }
  }
}

export function listContainerBackupFiles(backupRoot: string): Array<{ rel: string; fullPath: string; bytes: number }> {
  const containerRoot = path.join(path.resolve(backupRoot), CONTAINER_BACKUP_SUBDIR);
  if (!safeIsDir(containerRoot)) return [];
  const results: Array<{ rel: string; fullPath: string; bytes: number }> = [];
  const walk = (cur: string) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, ent.name);
      if (isSymlinkPath(full)) continue;
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const st = fs.statSync(full);
        results.push({
          rel: toPosixRel(path.relative(containerRoot, full)),
          fullPath: full,
          bytes: st.size,
        });
      }
    }
  };
  walk(containerRoot);
  return results;
}

// ---------------------------------------------------------------------------
// Zero-dependency Pure-ASCII PowerShell 5.1 (.NET) Container Patcher Runtime
// ---------------------------------------------------------------------------

/**
 * Generates a self-contained pure-ASCII CRLF PowerShell 5.1 (.NET) script (`patch_containers.ps1`)
 * bundled into `patch/` whenever `container_patches[]` is non-empty.
 *
 * End users require zero Python or Node.js installations on Windows.
 */
export function buildContainerPatchPowerShellScript(): string {
  const lines = [
    '# Paper Cup Container In-Place Delta Patcher (pure ASCII, Windows PowerShell 5.1+ / .NET)',
    'param(',
    '  [Parameter(Mandatory=$true)][ValidateSet("apply","restore")][string]$Action,',
    '  [Parameter(Mandatory=$true)][string]$PatchDir,',
    '  [Parameter(Mandatory=$true)][string]$GameDir',
    ')',
    '',
    '$ErrorActionPreference = "Stop"',
    'Set-StrictMode -Version Latest',
    '',
    '$script:ChunkSize = 4194304',
    '$script:MaxHeaderBytes = 67108864',
    '$script:UseJavaScriptSerializer = ($PSVersionTable.PSEdition -ne "Core")',
    'if ($script:UseJavaScriptSerializer) {',
    '  Add-Type -AssemblyName System.Web.Extensions',
    '}',
    '',
    'function ConvertFrom-StrictJson([string]$JsonText) {',
    '  if ($script:UseJavaScriptSerializer) {',
    '    $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer',
    '    $ser.MaxJsonLength = [Int32]::MaxValue',
    '    $ser.RecursionLimit = 256',
    '    return $ser.DeserializeObject($JsonText)',
    '  }',
    '  return (ConvertFrom-Json -InputObject $JsonText -AsHashtable -Depth 100)',
    '}',
    '',
    'function Append-JsonString([System.Text.StringBuilder]$Sb, [string]$Text) {',
    '  [void]$Sb.Append([char]34)',
    '  for ($i = 0; $i -lt $Text.Length; $i++) {',
    '    $ch = $Text[$i]',
    '    $code = [int][char]$ch',
    '    if ($code -eq 34) { [void]$Sb.Append("\\`"") }',
    '    elseif ($code -eq 92) { [void]$Sb.Append("\\\\") }',
    '    elseif ($code -eq 8) { [void]$Sb.Append("\\b") }',
    '    elseif ($code -eq 12) { [void]$Sb.Append("\\f") }',
    '    elseif ($code -eq 10) { [void]$Sb.Append("\\n") }',
    '    elseif ($code -eq 13) { [void]$Sb.Append("\\r") }',
    '    elseif ($code -eq 9) { [void]$Sb.Append("\\t") }',
    '    elseif ($code -lt 32) { [void]$Sb.Append(("\\u" + $code.ToString("x4"))) }',
    '    else { [void]$Sb.Append($ch) }',
    '  }',
    '  [void]$Sb.Append([char]34)',
    '}',
    '',
    'function Append-JsonValue([System.Text.StringBuilder]$Sb, $Val) {',
    '  if ($null -eq $Val) { [void]$Sb.Append("null"); return }',
    '  while ($Val -is [System.Management.Automation.PSObject]) {',
    '    $base = $Val.PSObject.BaseObject',
    '    if ($null -eq $base -or [object]::ReferenceEquals($base, $Val)) { break }',
    '    $Val = $base',
    '  }',
    '  if ($Val -is [string]) { Append-JsonString $Sb $Val; return }',
    '  if ($Val -is [bool]) {',
    '    if ($Val) { [void]$Sb.Append("true") } else { [void]$Sb.Append("false") }',
    '    return',
    '  }',
    '  if ($Val -is [int] -or $Val -is [long] -or $Val -is [uint32] -or $Val -is [uint64] -or $Val -is [int16] -or $Val -is [uint16] -or $Val -is [byte] -or $Val -is [sbyte] -or $Val -is [double] -or $Val -is [single] -or $Val -is [decimal]) {',
    '    [void]$Sb.Append([System.Convert]::ToString($Val, [System.Globalization.CultureInfo]::InvariantCulture))',
    '    return',
    '  }',
    '  if ($Val -is [System.Collections.IDictionary]) {',
    '    [void]$Sb.Append("{")',
    '    $first = $true',
    '    foreach ($k in $Val.Keys) {',
    '      if (-not $first) { [void]$Sb.Append(",") }',
    '      $first = $false',
    '      Append-JsonString $Sb ([string]$k)',
    '      [void]$Sb.Append(":")',
    '      Append-JsonValue $Sb $Val[$k]',
    '    }',
    '    [void]$Sb.Append("}")',
    '    return',
    '  }',
    '  if ($Val -is [System.Collections.IEnumerable]) {',
    '    [void]$Sb.Append("[")',
    '    $first = $true',
    '    foreach ($it in $Val) {',
    '      if (-not $first) { [void]$Sb.Append(",") }',
    '      $first = $false',
    '      Append-JsonValue $Sb $it',
    '    }',
    '    [void]$Sb.Append("]")',
    '    return',
    '  }',
    '  Append-JsonString $Sb ([string]$Val)',
    '}',
    '',
    'function ConvertTo-StrictJson($Obj) {',
    '  $sb = New-Object System.Text.StringBuilder 4096',
    '  Append-JsonValue $sb $Obj',
    '  return $sb.ToString()',
    '}',
    '',
    'function Assert-NotReparsePoint([string]$FullPath) {',
    '  if ([System.IO.File]::Exists($FullPath) -or [System.IO.Directory]::Exists($FullPath)) {',
    '    $attrs = [System.IO.File]::GetAttributes($FullPath)',
    '    if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {',
    '      throw ("Refusing symlink/reparse point: " + $FullPath)',
    '    }',
    '  }',
    '}',
    '',
    'function Assert-SafeRel([string]$Rel, [string]$Root, [string]$RootBase) {',
    '  if ([string]::IsNullOrWhiteSpace($Rel)) { throw "Empty relative path" }',
    '  if ($Rel.IndexOf([char]0) -ge 0) { throw ("NUL byte in path: " + $Rel) }',
    '  if ([System.IO.Path]::IsPathRooted($Rel) -or $Rel -match "^[A-Za-z]:") {',
    '    throw ("Rooted path rejected: " + $Rel)',
    '  }',
    '  $segs = $Rel -split "[\\\\/]"',
    '  if ($segs -contains "..") { throw ("Path traversal rejected: " + $Rel) }',
    '  $full = [System.IO.Path]::GetFullPath((Join-Path $Root $Rel))',
    '  if (-not $full.StartsWith($RootBase, [System.StringComparison]::OrdinalIgnoreCase)) {',
    '    throw ("Path escape rejected: " + $Rel)',
    '  }',
    '  return $full',
    '}',
    '',
    'function Normalize-EntryPath([string]$RawPath) {',
    '  $cleaned = $RawPath.Replace("\\", "/").Trim()',
    '  if ([string]::IsNullOrWhiteSpace($cleaned) -or $cleaned.StartsWith("/") -or $cleaned -match "^[A-Za-z]:") {',
    '    throw ("Invalid container entry path: " + $RawPath)',
    '  }',
    '  $parts = @($cleaned.Split("/") | Where-Object { $_ -and $_ -ne "." })',
    '  if ($parts.Count -eq 0 -or ($parts -contains "..")) {',
    '    throw ("Unsafe container entry path: " + $RawPath)',
    '  }',
    '  return ($parts -join "/")',
    '}',
    '',
    'function Get-Sha256Lower([string]$FilePath) {',
    '  $sha = [System.Security.Cryptography.SHA256]::Create()',
    '  $fs = [System.IO.File]::OpenRead($FilePath)',
    '  try {',
    '    $hashBytes = $sha.ComputeHash($fs)',
    '    return ([System.BitConverter]::ToString($hashBytes).Replace("-", "").ToLowerInvariant())',
    '  } finally {',
    '    $fs.Dispose()',
    '    $sha.Dispose()',
    '  }',
    '}',
    '',
    'function Assert-SufficientDiskSpace([string]$TargetFile, [Int64]$RequiredBytes) {',
    '  $root = [System.IO.Path]::GetPathRoot($TargetFile)',
    '  if ([string]::IsNullOrWhiteSpace($root)) { return }',
    '  try {',
    '    $drive = New-Object System.IO.DriveInfo($root)',
    '    $need = $RequiredBytes + 67108864',
    '    if ($drive.AvailableFreeSpace -lt $need) {',
    '      $needMb = [Math]::Ceiling($need / 1048576.0)',
    '      $availMb = [Math]::Floor($drive.AvailableFreeSpace / 1048576.0)',
    '      throw ("Insufficient free disk space on " + $root + " (need " + $needMb + " MiB temporarily for atomic rebuild, available " + $availMb + " MiB)")',
    '    }',
    '  } catch [System.ArgumentException] {',
    '    return',
    '  }',
    '}',
    '',
    'function Read-ExactBytes([System.IO.Stream]$Stream, [byte[]]$Buffer, [int]$Offset, [int]$Count) {',
    '  $total = 0',
    '  while ($total -lt $Count) {',
    '    $n = $Stream.Read($Buffer, $Offset + $total, $Count - $total)',
    '    if ($n -le 0) { throw ("Unexpected EOF while reading " + $Count + " bytes") }',
    '    $total += $n',
    '  }',
    '}',
    '',
    'function Copy-StreamSlice([System.IO.Stream]$Src, [Int64]$SrcOffset, [Int64]$Length, [System.IO.Stream]$Dst, [byte[]]$Buf) {',
    '  if ($Length -le 0) { return }',
    '  [void]$Src.Seek($SrcOffset, [System.IO.SeekOrigin]::Begin)',
    '  [Int64]$rem = $Length',
    '  while ($rem -gt 0) {',
    '    $toRead = [int][Math]::Min([Int64]$Buf.Length, $rem)',
    '    $n = $Src.Read($Buf, 0, $toRead)',
    '    if ($n -le 0) { throw ("Unexpected EOF during stream copy at offset " + $Src.Position) }',
    '    $Dst.Write($Buf, 0, $n)',
    '    $rem -= $n',
    '  }',
    '}',
    '',
    'function Copy-FileToStream([string]$SrcPath, [System.IO.Stream]$Dst, [byte[]]$Buf) {',
    '  $inFs = [System.IO.File]::OpenRead($SrcPath)',
    '  try {',
    '    [Int64]$total = 0',
    '    while ($true) {',
    '      $n = $inFs.Read($Buf, 0, $Buf.Length)',
    '      if ($n -le 0) { break }',
    '      $Dst.Write($Buf, 0, $n)',
    '      $total += $n',
    '    }',
    '    return $total',
    '  } finally {',
    '    $inFs.Dispose()',
    '  }',
    '}',
    '',
    'function Write-AtomicBytes([string]$DestPath, [byte[]]$Bytes) {',
    '  $parent = [System.IO.Path]::GetDirectoryName($DestPath)',
    '  if (-not [string]::IsNullOrWhiteSpace($parent)) {',
    '    [System.IO.Directory]::CreateDirectory($parent) | Out-Null',
    '  }',
    '  $tmp = $DestPath + ".papercup." + $PID + ".tmp"',
    '  try {',
    '    [System.IO.File]::WriteAllBytes($tmp, $Bytes)',
    '    if ([System.IO.File]::Exists($DestPath)) {',
    '      [System.IO.File]::Replace($tmp, $DestPath, [NullString]::Value)',
    '    } else {',
    '      [System.IO.File]::Move($tmp, $DestPath)',
    '    }',
    '  } catch {',
    '    if ([System.IO.File]::Exists($tmp)) { [System.IO.File]::Delete($tmp) }',
    '    throw',
    '  }',
    '}',
    '',
    'function Extract-SliceToFile([System.IO.Stream]$Src, [Int64]$SrcOffset, [Int64]$Length, [string]$DestPath, [byte[]]$Buf) {',
    '  $parent = [System.IO.Path]::GetDirectoryName($DestPath)',
    '  if (-not [string]::IsNullOrWhiteSpace($parent)) {',
    '    [System.IO.Directory]::CreateDirectory($parent) | Out-Null',
    '  }',
    '  $tmp = $DestPath + ".papercup." + $PID + ".tmp"',
    '  $outFs = [System.IO.File]::Create($tmp)',
    '  try {',
    '    Copy-StreamSlice $Src $SrcOffset $Length $outFs $Buf',
    '    $outFs.Flush($true)',
    '    $outFs.Dispose()',
    '    $outFs = $null',
    '    if ([System.IO.File]::Exists($DestPath)) {',
    '      [System.IO.File]::Replace($tmp, $DestPath, [NullString]::Value)',
    '    } else {',
    '      [System.IO.File]::Move($tmp, $DestPath)',
    '    }',
    '  } catch {',
    '    if ($null -ne $outFs) { $outFs.Dispose() }',
    '    if ([System.IO.File]::Exists($tmp)) { [System.IO.File]::Delete($tmp) }',
    '    throw',
    '  }',
    '}',
    '',
    'function Parse-AsarHeaderBytes([byte[]]$RawHeader, [Int64]$FileSize) {',
    '  if ($RawHeader.Length -lt 16) { throw "ASAR header too short" }',
    '  $sizePickle = [System.BitConverter]::ToUInt32($RawHeader, 0)',
    '  $headerPickleSize = [System.BitConverter]::ToUInt32($RawHeader, 4)',
    '  $headerPayloadSize = [System.BitConverter]::ToUInt32($RawHeader, 8)',
    '  $jsonByteLen = [System.BitConverter]::ToUInt32($RawHeader, 12)',
    '  if ($sizePickle -ne 4) { throw ("Invalid ASAR pickle size: " + $sizePickle) }',
    '  [Int64]$dataOffset = 8 + [Int64]$headerPickleSize',
    '  if ($headerPickleSize -lt 8 -or $headerPayloadSize -lt 4 -or $dataOffset -gt $RawHeader.Length -or (16 + [Int64]$jsonByteLen) -gt $dataOffset) {',
    '    throw "Invalid ASAR header bounds"',
    '  }',
    '  if ($FileSize -ge 0 -and $dataOffset -gt $FileSize) { throw "ASAR data offset exceeds file size" }',
    '  $jsonText = [System.Text.Encoding]::UTF8.GetString($RawHeader, 16, [int]$jsonByteLen)',
    '  $root = ConvertFrom-StrictJson $jsonText',
    '  if ($null -eq $root -or -not $root.ContainsKey("files")) { throw "ASAR header JSON missing files root" }',
    '  $exactHeader = New-Object byte[] ([int]$dataOffset)',
    '  [System.Array]::Copy($RawHeader, 0, $exactHeader, 0, [int]$dataOffset)',
    '  return @{',
    '    RawHeaderBytes = $exactHeader',
    '    DataOffset = $dataOffset',
    '    Root = $root',
    '    FileSize = $FileSize',
    '  }',
    '}',
    '',
    'function Parse-AsarFile([string]$AsarPath) {',
    '  Assert-NotReparsePoint $AsarPath',
    '  if (-not [System.IO.File]::Exists($AsarPath)) { throw ("Missing ASAR target: " + $AsarPath) }',
    '  $fi = New-Object System.IO.FileInfo($AsarPath)',
    '  if ($fi.Length -lt 16) { throw ("ASAR file too small: " + $AsarPath) }',
    '  $fs = [System.IO.File]::OpenRead($AsarPath)',
    '  try {',
    '    $prefix = New-Object byte[] 16',
    '    Read-ExactBytes $fs $prefix 0 16',
    '    $sizePickle = [System.BitConverter]::ToUInt32($prefix, 0)',
    '    $headerPickleSize = [System.BitConverter]::ToUInt32($prefix, 4)',
    '    if ($sizePickle -ne 4) { throw ("Invalid ASAR pickle header in " + $AsarPath) }',
    '    [Int64]$dataOffset = 8 + [Int64]$headerPickleSize',
    '    if ($dataOffset -lt 16 -or $dataOffset -gt $script:MaxHeaderBytes -or $dataOffset -gt $fi.Length) {',
    '      throw ("Invalid ASAR dataOffset " + $dataOffset + " in " + $AsarPath)',
    '    }',
    '    $rawHeader = New-Object byte[] ([int]$dataOffset)',
    '    [System.Array]::Copy($prefix, 0, $rawHeader, 0, 16)',
    '    if ($dataOffset -gt 16) {',
    '      Read-ExactBytes $fs $rawHeader 16 ([int]$dataOffset - 16)',
    '    }',
    '    return (Parse-AsarHeaderBytes $rawHeader $fi.Length)',
    '  } finally {',
    '    $fs.Dispose()',
    '  }',
    '}',
    '',
    'function Encode-AsarHeader($RootObj) {',
    '  $jsonStr = ConvertTo-StrictJson $RootObj',
    '  $jsonBytes = [System.Text.Encoding]::UTF8.GetBytes($jsonStr)',
    '  $jsonLen = $jsonBytes.Length',
    '  $pad = (4 - ($jsonLen % 4)) % 4',
    '  $headerPayloadSize = 4 + $jsonLen + $pad',
    '  $headerPickleSize = 4 + $headerPayloadSize',
    '  $out = New-Object byte[] (16 + $jsonLen + $pad)',
    '  [System.Array]::Copy([System.BitConverter]::GetBytes([UInt32]4), 0, $out, 0, 4)',
    '  [System.Array]::Copy([System.BitConverter]::GetBytes([UInt32]$headerPickleSize), 0, $out, 4, 4)',
    '  [System.Array]::Copy([System.BitConverter]::GetBytes([UInt32]$headerPayloadSize), 0, $out, 8, 4)',
    '  [System.Array]::Copy([System.BitConverter]::GetBytes([UInt32]$jsonLen), 0, $out, 12, 4)',
    '  [System.Array]::Copy($jsonBytes, 0, $out, 16, $jsonLen)',
    '  return ,$out',
    '}',
    '',
    'function Collect-AsarPackedEntries($Node, [string]$Prefix, [System.Collections.ArrayList]$OutList) {',
    '  if ($null -eq $Node -or -not $Node.ContainsKey("files")) { return }',
    '  $files = $Node["files"]',
    '  if ($null -eq $files) { return }',
    '  foreach ($key in $files.Keys) {',
    '    $child = $files[$key]',
    '    if ($null -eq $child) { continue }',
    '    $rel = if ([string]::IsNullOrEmpty($Prefix)) { [string]$key } else { $Prefix + "/" + [string]$key }',
    '    if ($child.ContainsKey("files")) {',
    '      Collect-AsarPackedEntries $child $rel $OutList',
    '      continue',
    '    }',
    '    if (($child.ContainsKey("unpacked") -and $child["unpacked"] -eq $true) -or $child.ContainsKey("link")) {',
    '      continue',
    '    }',
    '    if ($child.ContainsKey("offset") -and $child.ContainsKey("size")) {',
    '      [void]$OutList.Add(@{',
    '        EntryPath = $rel',
    '        Node = $child',
    '        Offset = [Int64]$child["offset"]',
    '        Size = [Int64]$child["size"]',
    '      })',
    '    }',
    '  }',
    '}',
    '',
    'function Test-AsarHasIntegrity($Node) {',
    '  if ($null -eq $Node) { return $false }',
    '  if ($Node.ContainsKey("integrity")) { return $true }',
    '  if ($Node.ContainsKey("files") -and $null -ne $Node["files"]) {',
    '    foreach ($child in $Node["files"].Values) {',
    '      if (Test-AsarHasIntegrity $child) { return $true }',
    '    }',
    '  }',
    '  return $false',
    '}',
    '',
    'function Find-AsarNode($Root, [string]$EntryPath) {',
    '  $cur = $Root',
    '  foreach ($seg in $EntryPath.Split("/")) {',
    '    if ($null -eq $cur -or -not $cur.ContainsKey("files")) { return $null }',
    '    $files = $cur["files"]',
    '    if ($null -eq $files -or -not $files.ContainsKey($seg)) { return $null }',
    '    $cur = $files[$seg]',
    '  }',
    '  return $cur',
    '}',
    '',
    'function Ensure-AsarFileNode($Root, [string]$EntryPath) {',
    '  $segs = $EntryPath.Split("/")',
    '  $cur = $Root',
    '  for ($i = 0; $i -lt ($segs.Length - 1); $i++) {',
    '    $seg = $segs[$i]',
    '    if (-not $cur.ContainsKey("files") -or $null -eq $cur["files"]) {',
    '      $cur["files"] = New-Object "System.Collections.Generic.Dictionary[string,object]"',
    '    }',
    '    $files = $cur["files"]',
    '    if (-not $files.ContainsKey($seg)) {',
    '      $dirNode = New-Object "System.Collections.Generic.Dictionary[string,object]"',
    '      $dirNode["files"] = New-Object "System.Collections.Generic.Dictionary[string,object]"',
    '      $files[$seg] = $dirNode',
    '    } elseif (-not $files[$seg].ContainsKey("files")) {',
    '      throw ("ASAR intermediate path is a file, not a directory: " + $seg)',
    '    }',
    '    $cur = $files[$seg]',
    '  }',
    '  if (-not $cur.ContainsKey("files") -or $null -eq $cur["files"]) {',
    '    $cur["files"] = New-Object "System.Collections.Generic.Dictionary[string,object]"',
    '  }',
    '  $leaf = $segs[$segs.Length - 1]',
    '  $leafFiles = $cur["files"]',
    '  if ($leafFiles.ContainsKey($leaf) -and $leafFiles[$leaf].ContainsKey("files")) {',
    '    throw ("ASAR target path is a directory, not a file: " + $EntryPath)',
    '  }',
    '  if (-not $leafFiles.ContainsKey($leaf)) {',
    '    $fileNode = New-Object "System.Collections.Generic.Dictionary[string,object]"',
    '    $fileNode["size"] = [Int64]0',
    '    $fileNode["offset"] = "0"',
    '    $leafFiles[$leaf] = $fileNode',
    '  }',
    '  return $leafFiles[$leaf]',
    '}',
    '',
    'function Compute-AsarIntegrity([string]$FilePath, [int]$BlockSize) {',
    '  if ($BlockSize -le 0) { $BlockSize = 4194304 }',
    '  $fullSha = [System.Security.Cryptography.SHA256]::Create()',
    '  $blockSha = [System.Security.Cryptography.SHA256]::Create()',
    '  $blocks = New-Object "System.Collections.Generic.List[string]"',
    '  $fs = [System.IO.File]::OpenRead($FilePath)',
    '  try {',
    '    $buf = New-Object byte[] ([Math]::Min($BlockSize, $script:ChunkSize))',
    '    $blockRem = $BlockSize',
    '    [Int64]$totalRead = 0',
    '    while ($true) {',
    '      $toRead = [int][Math]::Min([Int64]$buf.Length, [Int64]$blockRem)',
    '      $n = $fs.Read($buf, 0, $toRead)',
    '      if ($n -le 0) { break }',
    '      [void]$fullSha.TransformBlock($buf, 0, $n, $null, 0)',
    '      [void]$blockSha.TransformBlock($buf, 0, $n, $null, 0)',
    '      $totalRead += $n',
    '      $blockRem -= $n',
    '      if ($blockRem -eq 0) {',
    '        [void]$blockSha.TransformFinalBlock($buf, 0, 0)',
    '        $blocks.Add([System.BitConverter]::ToString($blockSha.Hash).Replace("-", "").ToLowerInvariant())',
    '        $blockSha.Dispose()',
    '        $blockSha = [System.Security.Cryptography.SHA256]::Create()',
    '        $blockRem = $BlockSize',
    '      }',
    '    }',
    '    if ($totalRead -eq 0 -or $blockRem -lt $BlockSize) {',
    '      [void]$blockSha.TransformFinalBlock($buf, 0, 0)',
    '      $blocks.Add([System.BitConverter]::ToString($blockSha.Hash).Replace("-", "").ToLowerInvariant())',
    '    }',
    '    [void]$fullSha.TransformFinalBlock($buf, 0, 0)',
    '    $res = New-Object "System.Collections.Generic.Dictionary[string,object]"',
    '    $res["algorithm"] = "SHA256"',
    '    $res["hash"] = [System.BitConverter]::ToString($fullSha.Hash).Replace("-", "").ToLowerInvariant()',
    '    $res["blockSize"] = $BlockSize',
    '    $res["blocks"] = $blocks.ToArray()',
    '    return $res',
    '  } finally {',
    '    $fs.Dispose()',
    '    $fullSha.Dispose()',
    '    $blockSha.Dispose()',
    '  }',
    '}',
    '',
    'function Apply-AsarPatch($Spec, [string]$PatchRoot, [string]$PatchBase, [string]$GameRoot, [string]$GameBase, [string]$BackupRoot) {',
    '  $targetAbs = Assert-SafeRel ([string]$Spec["target_rel"]) $GameRoot $GameBase',
    '  $parsed = Parse-AsarFile $targetAbs',
    '  Assert-SufficientDiskSpace $targetAbs $parsed.FileSize',
    '',
    '  $existingList = New-Object System.Collections.ArrayList',
    '  Collect-AsarPackedEntries $parsed.Root "" $existingList',
    '  $existingByPath = New-Object "System.Collections.Generic.Dictionary[string,object]"',
    '  foreach ($it in $existingList) { $existingByPath[$it.EntryPath] = $it }',
    '  $hasIntegrity = Test-AsarHasIntegrity $parsed.Root',
    '',
    '  $payloadMap = New-Object "System.Collections.Generic.Dictionary[string,object]"',
    '  foreach ($ent in $Spec["entries"]) {',
    '    $entryPath = Normalize-EntryPath ([string]$ent["entry_path"])',
    '    $payloadAbs = Assert-SafeRel ([string]$ent["patch_rel"]) $PatchRoot $PatchBase',
    '    Assert-NotReparsePoint $payloadAbs',
    '    if (-not [System.IO.File]::Exists($payloadAbs)) { throw ("Missing container patch payload: " + $ent["patch_rel"]) }',
    '    $pInfo = New-Object System.IO.FileInfo($payloadAbs)',
    '    $expSha = ([string]$ent["sha256"]).Trim().ToLowerInvariant()',
    '    if ($expSha.Length -ne 64) { throw ("Invalid sha256 for " + $ent["patch_rel"]) }',
    '    $actSha = Get-Sha256Lower $payloadAbs',
    '    if ($actSha -ne $expSha) { throw ("SHA-256 mismatch for " + $ent["patch_rel"]) }',
    '    $origNode = Find-AsarNode $parsed.Root $entryPath',
    '    if ($null -ne $origNode) {',
    '      if ($origNode.ContainsKey("files")) { throw ("ASAR target is a directory: " + $entryPath) }',
    '      if ($origNode.ContainsKey("unpacked") -and $origNode["unpacked"] -eq $true) {',
    '        throw ("ASAR entry is unpacked=true and must be patched as a loose file artifact: " + $entryPath)',
    '      }',
    '      if ($origNode.ContainsKey("link")) { throw ("ASAR entry is a symlink: " + $entryPath) }',
    '    } elseif ([string]$ent["action"] -eq "replace") {',
    '      throw ("ASAR target entry not found for replace: " + $entryPath)',
    '    }',
    '    $payloadMap[$entryPath] = @{ Path = $payloadAbs; Size = $pInfo.Length; Action = [string]$ent["action"] }',
    '  }',
    '',
    '  $cpId = [string]$Spec["id"]',
    '  $cpBackupDir = Join-Path (Join-Path $BackupRoot "container_entries") $cpId',
    '  [System.IO.Directory]::CreateDirectory($cpBackupDir) | Out-Null',
    '  $metaPath = Join-Path $cpBackupDir "meta.json"',
    '  $origHeaderPath = Join-Path $cpBackupDir "orig_header.bin"',
    '  $origEntriesRoot = Join-Path $cpBackupDir "orig_entries"',
    '  $origEntriesBase = [System.IO.Path]::GetFullPath($origEntriesRoot).TrimEnd("\\", "/") + "\\"',
    '',
    '  $meta = $null',
    '  if ([System.IO.File]::Exists($metaPath)) {',
    '    $meta = ConvertFrom-StrictJson ([System.IO.File]::ReadAllText($metaPath, [System.Text.Encoding]::UTF8))',
    '  } else {',
    '    Write-AtomicBytes $origHeaderPath $parsed.RawHeaderBytes',
    '    $meta = New-Object "System.Collections.Generic.Dictionary[string,object]"',
    '    $meta["schema"] = 1',
    '    $meta["id"] = $cpId',
    '    $meta["target_rel"] = [string]$Spec["target_rel"]',
    '    $meta["format"] = "asar"',
    '    $meta["orig_header_size"] = $parsed.RawHeaderBytes.Length',
    '    $meta["orig_target_size"] = $parsed.FileSize',
    '    $meta["replaced_entries"] = @()',
    '    $meta["added_entries"] = @()',
    '  }',
    '',
    '  $replacedSet = New-Object "System.Collections.Generic.HashSet[string]"',
    '  foreach ($r in $meta["replaced_entries"]) { [void]$replacedSet.Add([string]$r) }',
    '  $addedSet = New-Object "System.Collections.Generic.HashSet[string]"',
    '  foreach ($a in $meta["added_entries"]) { [void]$addedSet.Add([string]$a) }',
    '',
    '  $buf = New-Object byte[] $script:ChunkSize',
    '  $srcFs = [System.IO.File]::OpenRead($targetAbs)',
    '  $tmpTarget = $targetAbs + ".papercup." + $PID + ".tmp"',
    '  $outFs = $null',
    '  try {',
    '    foreach ($entryPath in $payloadMap.Keys) {',
    '      if ($replacedSet.Contains($entryPath) -or $addedSet.Contains($entryPath)) { continue }',
    '      if ($existingByPath.ContainsKey($entryPath)) {',
    '        $origIt = $existingByPath[$entryPath]',
    '        $bakEntryPath = Assert-SafeRel $entryPath $origEntriesRoot $origEntriesBase',
    '        Extract-SliceToFile $srcFs ($parsed.DataOffset + $origIt.Offset) $origIt.Size $bakEntryPath $buf',
    '        [void]$replacedSet.Add($entryPath)',
    '      } else {',
    '        [void]$addedSet.Add($entryPath)',
    '      }',
    '    }',
    '    $repArr = New-Object "System.Collections.Generic.List[string]" ($replacedSet)',
    '    $repArr.Sort([System.StringComparer]::Ordinal)',
    '    $addArr = New-Object "System.Collections.Generic.List[string]" ($addedSet)',
    '    $addArr.Sort([System.StringComparer]::Ordinal)',
    '    $meta["replaced_entries"] = $repArr.ToArray()',
    '    $meta["added_entries"] = $addArr.ToArray()',
    '    Write-AtomicBytes $metaPath ([System.Text.Encoding]::UTF8.GetBytes((ConvertTo-StrictJson $meta)))',
    '',
    '    $nextRoot = ConvertFrom-StrictJson (ConvertTo-StrictJson $parsed.Root)',
    '    foreach ($entryPath in $payloadMap.Keys) {',
    '      $pInfo = $payloadMap[$entryPath]',
    '      $node = Ensure-AsarFileNode $nextRoot $entryPath',
    '      $node["size"] = [Int64]$pInfo.Size',
    '      $node["offset"] = "0"',
    '      if ($node.ContainsKey("unpacked")) { [void]$node.Remove("unpacked") }',
    '      if ($node.ContainsKey("link")) { [void]$node.Remove("link") }',
    '      if ($hasIntegrity -or $node.ContainsKey("integrity")) {',
    '        $bSize = 4194304',
    '        if ($node.ContainsKey("integrity") -and $null -ne $node["integrity"] -and $node["integrity"].ContainsKey("blockSize")) {',
    '          $bSize = [int]$node["integrity"]["blockSize"]',
    '        }',
    '        $node["integrity"] = Compute-AsarIntegrity $pInfo.Path $bSize',
    '      }',
    '    }',
    '',
    '    $nextList = New-Object System.Collections.ArrayList',
    '    Collect-AsarPackedEntries $nextRoot "" $nextList',
    '    [Int64]$cursor = 0',
    '    $plan = New-Object System.Collections.ArrayList',
    '    foreach ($item in $nextList) {',
    '      $ep = $item.EntryPath',
    '      if ($payloadMap.ContainsKey($ep)) {',
    '        $pInfo = $payloadMap[$ep]',
    '        $item.Node["offset"] = $cursor.ToString()',
    '        $item.Node["size"] = [Int64]$pInfo.Size',
    '        [void]$plan.Add(@{ Kind = "payload"; Path = $pInfo.Path; Size = [Int64]$pInfo.Size })',
    '        $cursor += [Int64]$pInfo.Size',
    '      } else {',
    '        $origIt = $existingByPath[$ep]',
    '        $item.Node["offset"] = $cursor.ToString()',
    '        $item.Node["size"] = [Int64]$origIt.Size',
    '        [void]$plan.Add(@{ Kind = "orig"; Offset = ($parsed.DataOffset + $origIt.Offset); Size = [Int64]$origIt.Size })',
    '        $cursor += [Int64]$origIt.Size',
    '      }',
    '    }',
    '',
    '    $newHeaderBytes = Encode-AsarHeader $nextRoot',
    '    $outFs = [System.IO.File]::Create($tmpTarget)',
    '    $outFs.Write($newHeaderBytes, 0, $newHeaderBytes.Length)',
    '    foreach ($step in $plan) {',
    '      if ($step.Size -le 0) { continue }',
    '      if ($step.Kind -eq "payload") {',
    '        $w = Copy-FileToStream $step.Path $outFs $buf',
    '        if ($w -ne $step.Size) { throw "Payload byte count mismatch during ASAR write" }',
    '      } else {',
    '        Copy-StreamSlice $srcFs $step.Offset $step.Size $outFs $buf',
    '      }',
    '    }',
    '    $outFs.Flush($true)',
    '    $outFs.Dispose()',
    '    $outFs = $null',
    '    $srcFs.Dispose()',
    '    $srcFs = $null',
    '    [System.IO.File]::Replace($tmpTarget, $targetAbs, [NullString]::Value)',
    '  } catch {',
    '    if ($null -ne $outFs) { $outFs.Dispose() }',
    '    if ($null -ne $srcFs) { $srcFs.Dispose() }',
    '    if ([System.IO.File]::Exists($tmpTarget)) { [System.IO.File]::Delete($tmpTarget) }',
    '    throw',
    '  }',
    '}',
    '',
    'function Restore-AsarPatch($Spec, [string]$GameRoot, [string]$GameBase, [string]$BackupRoot) {',
    '  $cpId = [string]$Spec["id"]',
    '  $cpBackupDir = Join-Path (Join-Path $BackupRoot "container_entries") $cpId',
    '  $metaPath = Join-Path $cpBackupDir "meta.json"',
    '  if (-not [System.IO.File]::Exists($metaPath)) { return }',
    '  $meta = ConvertFrom-StrictJson ([System.IO.File]::ReadAllText($metaPath, [System.Text.Encoding]::UTF8))',
    '  $origHeaderPath = Join-Path $cpBackupDir "orig_header.bin"',
    '  if (-not [System.IO.File]::Exists($origHeaderPath)) { throw ("Missing orig_header.bin for " + $cpId) }',
    '  $targetAbs = Assert-SafeRel ([string]$Spec["target_rel"]) $GameRoot $GameBase',
    '  $curParsed = Parse-AsarFile $targetAbs',
    '  [Int64]$origTargetSize = [Int64]$meta["orig_target_size"]',
    '  Assert-SufficientDiskSpace $targetAbs $origTargetSize',
    '',
    '  $origHeaderRaw = [System.IO.File]::ReadAllBytes($origHeaderPath)',
    '  $origParsed = Parse-AsarHeaderBytes $origHeaderRaw $origTargetSize',
    '  $curList = New-Object System.Collections.ArrayList',
    '  Collect-AsarPackedEntries $curParsed.Root "" $curList',
    '  $curByPath = New-Object "System.Collections.Generic.Dictionary[string,object]"',
    '  foreach ($it in $curList) { $curByPath[$it.EntryPath] = $it }',
    '',
    '  $origList = New-Object System.Collections.ArrayList',
    '  Collect-AsarPackedEntries $origParsed.Root "" $origList',
    '  $sortedOrig = @($origList | Sort-Object { $_.Offset })',
    '',
    '  $replacedSet = New-Object "System.Collections.Generic.HashSet[string]"',
    '  foreach ($r in $meta["replaced_entries"]) { [void]$replacedSet.Add([string]$r) }',
    '  $origEntriesRoot = Join-Path $cpBackupDir "orig_entries"',
    '  $origEntriesBase = [System.IO.Path]::GetFullPath($origEntriesRoot).TrimEnd("\\", "/") + "\\"',
    '',
    '  $buf = New-Object byte[] $script:ChunkSize',
    '  $srcFs = [System.IO.File]::OpenRead($targetAbs)',
    '  $tmpTarget = $targetAbs + ".papercup.restore." + $PID + ".tmp"',
    '  $outFs = $null',
    '  try {',
    '    $outFs = [System.IO.File]::Create($tmpTarget)',
    '    $outFs.Write($origParsed.RawHeaderBytes, 0, $origParsed.RawHeaderBytes.Length)',
    '    [Int64]$dataCursor = 0',
    '    foreach ($origIt in $sortedOrig) {',
    '      if ($origIt.Size -le 0) { continue }',
    '      if ($origIt.Offset -gt $dataCursor) {',
    '        [Int64]$padRem = $origIt.Offset - $dataCursor',
    '        $zeros = New-Object byte[] ([int][Math]::Min($padRem, [Int64]65536))',
    '        while ($padRem -gt 0) {',
    '          $zLen = [int][Math]::Min($padRem, [Int64]$zeros.Length)',
    '          $outFs.Write($zeros, 0, $zLen)',
    '          $padRem -= $zLen',
    '        }',
    '        $dataCursor = $origIt.Offset',
    '      } elseif ($origIt.Offset -lt $dataCursor) {',
    '        continue',
    '      }',
    '      if ($replacedSet.Contains($origIt.EntryPath)) {',
    '        $bakFile = Assert-SafeRel $origIt.EntryPath $origEntriesRoot $origEntriesBase',
    '        if (-not [System.IO.File]::Exists($bakFile)) { throw ("Missing entry backup: " + $origIt.EntryPath) }',
    '        $w = Copy-FileToStream $bakFile $outFs $buf',
    '        if ($w -ne $origIt.Size) { throw ("Restored entry size mismatch: " + $origIt.EntryPath) }',
    '      } else {',
    '        if (-not $curByPath.ContainsKey($origIt.EntryPath)) { throw ("Missing untouched entry during restore: " + $origIt.EntryPath) }',
    '        $curIt = $curByPath[$origIt.EntryPath]',
    '        if ($curIt.Size -ne $origIt.Size) { throw ("Untouched entry size changed during restore: " + $origIt.EntryPath) }',
    '        Copy-StreamSlice $srcFs ($curParsed.DataOffset + $curIt.Offset) $origIt.Size $outFs $buf',
    '      }',
    '      $dataCursor += $origIt.Size',
    '    }',
    '    [Int64]$finalLen = [Int64]$origParsed.RawHeaderBytes.Length + $dataCursor',
    '    if ($finalLen -ne $origTargetSize) {',
    '      throw ("Restored ASAR size mismatch (expected " + $origTargetSize + ", actual " + $finalLen + ")")',
    '    }',
    '    $outFs.Flush($true)',
    '    $outFs.Dispose()',
    '    $outFs = $null',
    '    $srcFs.Dispose()',
    '    $srcFs = $null',
    '    [System.IO.File]::Replace($tmpTarget, $targetAbs, [NullString]::Value)',
    '    Remove-Item -LiteralPath $cpBackupDir -Recurse -Force',
    '  } catch {',
    '    if ($null -ne $outFs) { $outFs.Dispose() }',
    '    if ($null -ne $srcFs) { $srcFs.Dispose() }',
    '    if ([System.IO.File]::Exists($tmpTarget)) { [System.IO.File]::Delete($tmpTarget) }',
    '    throw',
    '  }',
    '}',
    '',
    'function Invoke-CustomContainerPatch($Spec, [string]$Mode, [string]$PatchRoot, [string]$PatchBase, [string]$GameRoot, [string]$BackupRoot) {',
    '  $patcherAbs = Assert-SafeRel ([string]$Spec["patcher_rel"]) $PatchRoot $PatchBase',
    '  Assert-NotReparsePoint $patcherAbs',
    '  if (-not [System.IO.File]::Exists($patcherAbs)) { throw ("Missing custom container patcher: " + $Spec["patcher_rel"]) }',
    '  $expPatcherSha = ([string]$Spec["patcher_sha256"]).Trim().ToLowerInvariant()',
    '  if ($expPatcherSha.Length -ne 64) { throw ("Invalid patcher_sha256 for " + $Spec["patcher_rel"]) }',
    '  if ((Get-Sha256Lower $patcherAbs) -ne $expPatcherSha) {',
    '    throw ("SHA-256 mismatch for custom container patcher: " + $Spec["patcher_rel"])',
    '  }',
    '  if ($Mode -eq "apply") {',
    '    foreach ($ent in $Spec["entries"]) {',
    '      $pAbs = Assert-SafeRel ([string]$ent["patch_rel"]) $PatchRoot $PatchBase',
    '      Assert-NotReparsePoint $pAbs',
    '      if (-not [System.IO.File]::Exists($pAbs)) { throw ("Missing container patch payload: " + $ent["patch_rel"]) }',
    '      $expSha = ([string]$ent["sha256"]).Trim().ToLowerInvariant()',
    '      if ($expSha.Length -ne 64 -or (Get-Sha256Lower $pAbs) -ne $expSha) {',
    '        throw ("SHA-256 mismatch for " + $ent["patch_rel"])',
    '      }',
    '    }',
    '  }',
    '  $cpBackupDir = Join-Path (Join-Path $BackupRoot "container_entries") ([string]$Spec["id"])',
    '  if ($Mode -eq "apply") {',
    '    [System.IO.Directory]::CreateDirectory($cpBackupDir) | Out-Null',
    '  } elseif (-not [System.IO.Directory]::Exists($cpBackupDir)) {',
    '    return',
    '  }',
    '  $specTmp = Join-Path ([System.IO.Path]::GetTempPath()) ("papercup_cp_" + $PID + "_" + [System.Guid]::NewGuid().ToString("N") + ".json")',
    '  try {',
    '    [System.IO.File]::WriteAllText($specTmp, (ConvertTo-StrictJson $Spec), [System.Text.Encoding]::UTF8)',
    '    $global:LASTEXITCODE = 0',
    '    & $patcherAbs -Action $Mode -GameDir $GameRoot -PatchDir $PatchRoot -TargetRel ([string]$Spec["target_rel"]) -BackupDir $cpBackupDir -SpecPath $specTmp',
    '    if ($global:LASTEXITCODE -ne 0) {',
    '      throw ("Custom container patcher exited with code " + $global:LASTEXITCODE)',
    '    }',
    '  } finally {',
    '    if ([System.IO.File]::Exists($specTmp)) { [System.IO.File]::Delete($specTmp) }',
    '  }',
    '}',
    '',
    '$p = [System.IO.Path]::GetFullPath($PatchDir)',
    '$g = [System.IO.Path]::GetFullPath($GameDir)',
    '$pBase = $p.TrimEnd("\\", "/") + "\\"',
    '$gBase = $g.TrimEnd("\\", "/") + "\\"',
    '$b = [System.IO.Path]::GetFullPath((Join-Path $g ".papercup_backup"))',
    '$mf = Join-Path $p "patch_manifest.json"',
    'if (-not [System.IO.File]::Exists($mf)) { throw "Missing patch_manifest.json" }',
    '$manifest = ConvertFrom-StrictJson ([System.IO.File]::ReadAllText($mf, [System.Text.Encoding]::UTF8))',
    'if ($null -eq $manifest -or -not $manifest.ContainsKey("container_patches")) { exit 0 }',
    '$cps = @($manifest["container_patches"])',
    'if ($cps.Count -eq 0) { exit 0 }',
    '',
    'foreach ($cp in $cps) {',
    '  $fmt = ([string]$cp["format"]).Trim().ToLowerInvariant()',
    '  if ($fmt -eq "asar") {',
    '    if ($Action -eq "apply") {',
    '      Apply-AsarPatch $cp $p $pBase $g $gBase $b',
    '    } else {',
    '      Restore-AsarPatch $cp $g $gBase $b',
    '    }',
    '  } elseif ($fmt -eq "custom") {',
    '    Invoke-CustomContainerPatch $cp $Action $p $pBase $g $b',
    '  } else {',
    '    throw ("Unsupported container patch format: " + $fmt)',
    '  }',
    '}',
    '',
    'if ($Action -eq "restore") {',
    '  $ceRoot = Join-Path $b "container_entries"',
    '  if ([System.IO.Directory]::Exists($ceRoot)) {',
    '    if (@(Get-ChildItem -LiteralPath $ceRoot -Force).Count -eq 0) {',
    '      Remove-Item -LiteralPath $ceRoot -Force',
    '    }',
    '  }',
    '  if ([System.IO.Directory]::Exists($b)) {',
    '    if (@(Get-ChildItem -LiteralPath $b -Force).Count -eq 0) {',
    '      Remove-Item -LiteralPath $b -Force',
    '    }',
    '  }',
    '}',
    '',
  ];
  return lines.join('\r\n');
}
