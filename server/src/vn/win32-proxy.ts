/**
 * Deterministic Win32 Proxy DLL resolution and PE import/architecture inspection.
 * Pure Node.js standard modules only — zero external dependencies and no imports
 * from `profile.ts`, `patch.ts`, or `smoke.ts` to avoid circular dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeIsFile, sha256Hex } from './fs-safe.js';

export const SUPPORTED_PROXY_DLLS = ['version.dll', 'winmm.dll'] as const;
export type ProxyDllName = (typeof SUPPORTED_PROXY_DLLS)[number];

export interface ResolvedProxyDll {
  path: string;
  arch: 'x86' | 'x64';
  name: ProxyDllName;
  sha256: string;
  bytes: number;
}

const MAX_PE_SECTIONS = 256;
const MAX_IMPORT_DESCRIPTORS = 256;
const MAX_DLL_NAME_BYTES = 260;

export function normalizeProxyDllName(raw?: unknown): ProxyDllName | undefined {
  if (typeof raw !== 'string') return undefined;
  const low = raw.trim().toLowerCase();
  if (!low) return undefined;
  if (low === 'version' || low === 'version.dll') return 'version.dll';
  if (low === 'winmm' || low === 'winmm.dll') return 'winmm.dll';
  return undefined;
}

function withReadFd<T>(filePath: string, fallback: T, fn: (fd: number) => T): T {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    return fn(fd);
  } catch {
    return fallback;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

export function readPeMachineArch(filePath: string): 'x86' | 'x64' | 'unknown' {
  return withReadFd(filePath, 'unknown', (fd) => {
    const dos = Buffer.alloc(64);
    if (fs.readSync(fd, dos, 0, 64, 0) < 64 || dos[0] !== 0x4d || dos[1] !== 0x5a) return 'unknown'; // 'MZ'
    const peOffset = dos.readUInt32LE(0x3c);
    if (peOffset < 64 || peOffset > 16 * 1024 * 1024) return 'unknown';
    const pe = Buffer.alloc(6);
    if (fs.readSync(fd, pe, 0, 6, peOffset) < 6) return 'unknown';
    if (pe[0] !== 0x50 || pe[1] !== 0x45 || pe[2] !== 0x00 || pe[3] !== 0x00) return 'unknown'; // 'PE\0\0'
    const machine = pe.readUInt16LE(4);
    return machine === 0x014c ? 'x86' : machine === 0x8664 ? 'x64' : 'unknown';
  });
}

/**
 * Pure Node.js PE32 (0x10b) / PE32+ (0x20b) Import Directory parser using bounded
 * file descriptor reads. Never throws on malformed or non-PE inputs.
 */
export function readPeImportedDlls(filePath: string): string[] {
  return withReadFd(filePath, [], (fd) => {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size < 64) return [];
    const fileSize = st.size;

    const readExact = (offset: number, length: number): Buffer | null => {
      if (!Number.isFinite(offset) || !Number.isFinite(length) || offset < 0 || length <= 0) return null;
      if (offset + length > fileSize) return null;
      const buf = Buffer.alloc(length);
      let total = 0;
      while (total < length) {
        const n = fs.readSync(fd, buf, total, length - total, offset + total);
        if (n <= 0) return null;
        total += n;
      }
      return buf;
    };

    const readPartial = (offset: number, maxLength: number): Buffer | null => {
      if (!Number.isFinite(offset) || offset < 0 || offset >= fileSize || maxLength <= 0) return null;
      const len = Math.min(maxLength, fileSize - offset);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, offset);
      return n > 0 ? buf.subarray(0, n) : null;
    };

    const dos = readExact(0, 64);
    if (!dos || dos[0] !== 0x4d || dos[1] !== 0x5a) return [];
    const peOffset = dos.readUInt32LE(0x3c);
    if (peOffset < 64 || peOffset + 24 > fileSize) return [];

    const peHeader = readExact(peOffset, 24);
    if (!peHeader) return [];
    if (peHeader[0] !== 0x50 || peHeader[1] !== 0x45 || peHeader[2] !== 0x00 || peHeader[3] !== 0x00) {
      return [];
    }

    const numberOfSections = peHeader.readUInt16LE(6);
    const sizeOfOptionalHeader = peHeader.readUInt16LE(20);
    if (numberOfSections === 0 || numberOfSections > MAX_PE_SECTIONS || sizeOfOptionalHeader < 96) {
      return [];
    }

    const optOffset = peOffset + 24;
    if (optOffset + sizeOfOptionalHeader > fileSize) return [];

    const opt = readExact(optOffset, Math.min(sizeOfOptionalHeader, 4096));
    if (!opt || opt.length < 96) return [];

    const magic = opt.readUInt16LE(0);
    let dataDirBase: number;
    let numRvaOffset: number;
    if (magic === 0x10b) {
      dataDirBase = 96;
      numRvaOffset = 92;
    } else if (magic === 0x20b) {
      dataDirBase = 112;
      numRvaOffset = 108;
    } else {
      return [];
    }

    const importDirRelOffset = dataDirBase + 8; // DataDirectory[1] (Import Table)
    if (sizeOfOptionalHeader < importDirRelOffset + 8 || opt.length < importDirRelOffset + 8) {
      return [];
    }

    const numberOfRvaAndSizes = opt.readUInt32LE(numRvaOffset);
    if (numberOfRvaAndSizes < 2) return [];

    const importRva = opt.readUInt32LE(importDirRelOffset);
    if (importRva === 0) return [];
    const sizeOfHeaders = opt.length >= 64 ? opt.readUInt32LE(60) : 0;

    const sectionTableOffset = optOffset + sizeOfOptionalHeader;
    const sectionTableBuf = readExact(sectionTableOffset, numberOfSections * 40);
    if (!sectionTableBuf) return [];

    const sections: Array<{
      virtualSize: number;
      virtualAddress: number;
      sizeOfRawData: number;
      pointerToRawData: number;
    }> = [];
    for (let i = 0; i < numberOfSections; i++) {
      const base = i * 40;
      sections.push({
        virtualSize: sectionTableBuf.readUInt32LE(base + 8),
        virtualAddress: sectionTableBuf.readUInt32LE(base + 12),
        sizeOfRawData: sectionTableBuf.readUInt32LE(base + 16),
        pointerToRawData: sectionTableBuf.readUInt32LE(base + 20),
      });
    }

    const rvaToFileOffset = (rva: number): number | null => {
      const uRva = rva >>> 0;
      for (const sec of sections) {
        if (sec.pointerToRawData === 0 || sec.sizeOfRawData === 0) continue;
        if (uRva < sec.virtualAddress) continue;
        const delta = uRva - sec.virtualAddress;
        const maxVirtualSpan = sec.virtualSize > 0 ? Math.max(sec.virtualSize, sec.sizeOfRawData) : sec.sizeOfRawData;
        if (delta < maxVirtualSpan && delta < sec.sizeOfRawData) {
          const fileOff = sec.pointerToRawData + delta;
          if (fileOff >= 0 && fileOff < fileSize) return fileOff;
        }
      }
      if (sizeOfHeaders > 0 && uRva < sizeOfHeaders && uRva < fileSize) {
        return uRva;
      }
      return null;
    };

    const out: string[] = [];
    const seen = new Set<string>();

    for (let i = 0; i < MAX_IMPORT_DESCRIPTORS; i++) {
      const descRva = (importRva + i * 20) >>> 0;
      const descOff = rvaToFileOffset(descRva);
      if (descOff === null) break;
      const desc = readExact(descOff, 20);
      if (!desc) break;

      const originalFirstThunk = desc.readUInt32LE(0);
      const timeDateStamp = desc.readUInt32LE(4);
      const forwarderChain = desc.readUInt32LE(8);
      const nameRva = desc.readUInt32LE(12);
      const firstThunk = desc.readUInt32LE(16);

      if (
        originalFirstThunk === 0 &&
        timeDateStamp === 0 &&
        forwarderChain === 0 &&
        nameRva === 0 &&
        firstThunk === 0
      ) {
        break;
      }
      if (nameRva === 0) break;

      const nameOff = rvaToFileOffset(nameRva);
      if (nameOff === null) continue;
      const nameBuf = readPartial(nameOff, MAX_DLL_NAME_BYTES);
      if (!nameBuf) continue;
      const nul = nameBuf.indexOf(0);
      if (nul <= 0) continue;
      const rawName = nameBuf.subarray(0, nul).toString('latin1');
      if (!/^[\x20-\x7e]+$/.test(rawName)) continue;
      const normalized = rawName.trim().toLowerCase();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
    }

    return out;
  });
}

export function chooseProxyDllName(exePath: string | null, explicitProxyDll?: ProxyDllName): ProxyDllName {
  if (explicitProxyDll) return explicitProxyDll;
  if (exePath && safeIsFile(exePath)) {
    const imported = readPeImportedDlls(exePath);
    if (imported.includes('version.dll')) return 'version.dll';
    if (imported.includes('winmm.dll')) return 'winmm.dll';
  }
  return 'version.dll';
}

export function resolvePrebuiltProxyDll(
  arch: 'x86' | 'x64' | 'unknown',
  proxyDllName: ProxyDllName,
  options?: { binDir?: string | null }
): ResolvedProxyDll | null {
  if (arch !== 'x86' && arch !== 'x64') return null;

  const hasExplicitBinDir = options?.binDir !== undefined && options?.binDir !== null;
  let rawRoots: string[];
  if (hasExplicitBinDir) {
    const explicit = options.binDir!.trim();
    if (!explicit) return null;
    rawRoots = [explicit];
  } else {
    const here = path.dirname(fileURLToPath(import.meta.url));
    rawRoots = [
      process.env.PAPERCUP_WIN32_PROXY_DIR?.trim() || '',
      path.resolve(here, '..', '..', 'native', 'win32-proxy', 'bin'),
      path.resolve(here, '..', '..', '..', 'native', 'win32-proxy', 'bin'),
      path.resolve(process.cwd(), 'native', 'win32-proxy', 'bin'),
      path.resolve(process.cwd(), 'server', 'native', 'win32-proxy', 'bin'),
    ];
  }

  const seenRoots = new Set<string>();
  const candidateRoots: string[] = [];
  for (const r of rawRoots) {
    if (!r) continue;
    const resolved = path.resolve(r);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    candidateRoots.push(resolved);
  }

  for (const root of candidateRoots) {
    const cand = path.join(root, arch, proxyDllName);
    try {
      if (!safeIsFile(cand)) continue;
      if (fs.statSync(cand).size <= 0 || readPeMachineArch(cand) !== arch) continue;
      const buf = fs.readFileSync(cand);
      if (buf.length <= 0) continue;
      return {
        path: cand,
        arch,
        name: proxyDllName,
        sha256: sha256Hex(buf),
        bytes: buf.length,
      };
    } catch {
      // Try next candidate root
    }
  }

  return null;
}

function formatIniValue(val: string | number | boolean): string | null {
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : null;
  const cleaned = val.replace(/[\r\n\x00]/g, '').trim();
  return cleaned;
}

/**
 * Deterministically create or update key=value entries inside the `[patch]` section
 * of a `papercup_patch.ini` file, preserving existing comments, sections, and untouched keys.
 */
export function mergePatchIniSection(
  existingContent: string | null | undefined,
  updates: Readonly<Record<string, string | number | boolean | undefined>>
): string {
  const orderedUpdates: Array<[string, string]> = [];
  const updateMap = new Map<string, { key: string; value: string }>();
  for (const [rawKey, rawVal] of Object.entries(updates)) {
    if (rawVal === undefined) continue;
    const key = rawKey.trim();
    if (!key) continue;
    const formatted = formatIniValue(rawVal);
    if (formatted === null) continue;
    const low = key.toLowerCase();
    if (!updateMap.has(low)) {
      orderedUpdates.push([low, key]);
    }
    updateMap.set(low, { key, value: formatted });
  }

  const normalized = (existingContent ?? '').replace(/^\uFEFF/, '');
  if (!normalized.trim()) {
    const lines = [
      '; Paper Cup Localization Patch Configuration',
      '[patch]',
      ...orderedUpdates.map(([low]) => {
        const entry = updateMap.get(low)!;
        return `${entry.key}=${entry.value}`;
      }),
    ];
    return lines.join('\r\n') + '\r\n';
  }

  const rawLines = normalized.split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const outLines: string[] = [];
  const applied = new Set<string>();
  let inPatchSection = false;
  let sawPatchSection = false;

  const flushRemaining = () => {
    for (const [low] of orderedUpdates) {
      if (applied.has(low)) continue;
      const entry = updateMap.get(low)!;
      outLines.push(`${entry.key}=${entry.value}`);
      applied.add(low);
    }
  };

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      if (inPatchSection) {
        flushRemaining();
      }
      const secName = trimmed.slice(1, -1).trim().toLowerCase();
      inPatchSection = secName === 'patch';
      if (inPatchSection) sawPatchSection = true;
      outLines.push(line);
      continue;
    }

    if (inPatchSection && trimmed && !trimmed.startsWith(';') && !trimmed.startsWith('#')) {
      const eqIdx = line.indexOf('=');
      if (eqIdx > 0) {
        const keyLow = line.slice(0, eqIdx).trim().toLowerCase();
        const replacement = updateMap.get(keyLow);
        if (replacement) {
          outLines.push(`${replacement.key}=${replacement.value}`);
          applied.add(keyLow);
          continue;
        }
      }
    }

    outLines.push(line);
  }

  if (inPatchSection) {
    flushRemaining();
  } else if (!sawPatchSection) {
    outLines.push('[patch]');
    flushRemaining();
  }

  return outLines.join('\r\n') + '\r\n';
}
