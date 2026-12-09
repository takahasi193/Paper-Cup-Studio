/**
 * Pure L0 script encoding detection, decoding, normalization, and encoding utilities
 * (UTF-8, UTF-16LE, CP932/Shift_JIS, GBK + GBK compatibility fallback).
 * Zero upward imports; Node.js built-ins only.
 */

import type { RuntimeCharsetHint } from './types.js';

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);

export class DecodeError extends Error {
  constructor(public readonly encoding: string) {
    super(`无法用编码 ${encoding} 解码脚本`);
  }
}

export class EncodeError extends Error {
  constructor(public readonly encoding: string, detail?: string) {
    super(detail ? `无法用编码 ${encoding} 表示发布稿：${detail}` : `无法用编码 ${encoding} 表示发布稿`);
  }
}

export function normalizeRuntimeCharsetHint(raw?: unknown): RuntimeCharsetHint | undefined {
  if (typeof raw === 'number') {
    if (raw === 128) return 'shift_jis';
    if (raw === 134) return 'gbk';
    return undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase();
  if (!s) return undefined;
  if (s === 'shift_jis' || s === 'shift-jis' || s === 'sjis' || s === 'cp932' || s === '0x80' || s === '128') {
    return 'shift_jis';
  }
  if (s === 'gbk' || s === 'cp936' || s === 'gb2312' || s === '0x86' || s === '134') {
    return 'gbk';
  }
  if (
    s === 'unicode' ||
    s === 'utf-8' ||
    s === 'utf8' ||
    s === 'utf-16' ||
    s === 'utf16' ||
    s === 'utf-16le' ||
    s === 'utf-16le-bom' ||
    s === 'utf-8-bom'
  ) {
    return 'unicode';
  }
  return undefined;
}

function tryDecode(buf: Buffer, encoding: 'utf-8' | 'shift_jis' | 'gbk'): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

function hasKana(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c >= 0x3041 && c <= 0x3096) || (c >= 0x30a1 && c <= 0x30fa)) return true;
  }
  return false;
}

function cjkScore(text: string): number {
  if (!text) return 0;
  let hits = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x2000 && code <= 0x206f) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0x3040 && code <= 0x309f) ||
      (code >= 0x30a0 && code <= 0x30ff) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xff01 && code <= 0xff60)
    ) {
      hits += 1;
    }
  }
  return hits / text.length;
}

function isAsciiBuffer(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] > 0x7f) return false;
  }
  return true;
}

export function detectEncoding(data: Buffer): string {
  if (data.length === 0) return 'utf-8';
  if (data.subarray(0, 3).equals(UTF8_BOM)) return 'utf-8-bom';
  if (data.length >= 2 && data.subarray(0, 2).equals(UTF16LE_BOM) && (data.length - 2) % 2 === 0) {
    return 'utf-16le-bom';
  }
  if (isAsciiBuffer(data)) return 'utf-8';
  const utf8 = tryDecode(data, 'utf-8');
  const cp932 = tryDecode(data, 'shift_jis');
  const gbk = tryDecode(data, 'gbk');

  if (utf8 !== null) {
    if (cp932 === null && gbk === null) return 'utf-8';
    const utfScore = cjkScore(utf8);
    const maxLegacyScore = Math.max(cp932 !== null ? cjkScore(cp932) : -1, gbk !== null ? cjkScore(gbk) : -1);
    if (hasKana(utf8) || utfScore >= maxLegacyScore) {
      return 'utf-8';
    }
  }

  if (cp932 !== null && gbk === null) return 'cp932';
  if (gbk !== null && cp932 === null) return 'gbk';
  if (cp932 !== null && gbk !== null) {
    if (hasKana(cp932)) return 'cp932';
    if (cjkScore(gbk) > cjkScore(cp932)) return 'gbk';
    return 'cp932';
  }
  throw new DecodeError('unknown');
}

export function decodeBytes(data: Buffer, encoding?: string | null): { text: string; encoding: string } {
  const chosen = (encoding || '').trim().toLowerCase() || detectEncoding(data);
  const builtin = tryNormalizeBuiltinEncoding(chosen);
  if (builtin === 'utf-8-bom' || builtin === 'utf-8') {
    const slice = data.subarray(0, 3).equals(UTF8_BOM) ? data.subarray(3) : data;
    const text = tryDecode(slice, 'utf-8');
    if (text === null) throw new DecodeError(builtin === 'utf-8-bom' ? chosen : 'utf-8');
    return { text, encoding: builtin };
  }
  if (builtin === 'cp932') {
    const text = tryDecode(data, 'shift_jis');
    if (text === null) throw new DecodeError(chosen);
    return { text, encoding: 'cp932' };
  }
  if (builtin === 'utf-16le-bom' || builtin === 'utf-16le') {
    const slice = data.subarray(0, 2).equals(UTF16LE_BOM) ? data.subarray(2) : data;
    return { text: slice.toString('utf16le'), encoding: builtin };
  }
  const targetEnc = builtin === 'gbk' ? 'gbk' : chosen;
  try {
    return { text: new TextDecoder(targetEnc, { fatal: true }).decode(data), encoding: targetEnc };
  } catch {
    throw new DecodeError(chosen);
  }
}

function buildDoubleByteEncodeMap(
  decoderName: 'shift_jis' | 'gbk',
  singleBytes: [number, number],
  b1Max: number,
  b2Max: number,
  skipB1Range?: [number, number]
): Map<string, number[]> {
  const map = new Map<string, number[]>();
  const dec = new TextDecoder(decoderName, { fatal: true });
  const tryPut = (buf: Buffer, bytes: number[]) => {
    try {
      const ch = dec.decode(buf);
      if (!map.has(ch)) map.set(ch, bytes);
    } catch {
      // ignore unmapped
    }
  };
  const single = Buffer.alloc(1);
  for (let b = singleBytes[0]; b <= singleBytes[1]; b++) {
    single[0] = b;
    tryPut(single, [b]);
  }
  const dbl = Buffer.alloc(2);
  for (let b1 = 0x81; b1 <= b1Max; b1++) {
    if (skipB1Range && b1 > skipB1Range[0] && b1 < skipB1Range[1]) continue;
    dbl[0] = b1;
    for (let b2 = 0x40; b2 <= b2Max; b2++) {
      if (b2 === 0x7f) continue;
      dbl[1] = b2;
      tryPut(dbl, [b1, b2]);
    }
  }
  return map;
}

let cp932ReverseMap: Map<string, number[]> | null = null;
function getCp932EncodeMap(): Map<string, number[]> {
  // Half-width katakana 0xA1..0xDF + Double-byte Shift_JIS / CP932
  return (cp932ReverseMap ??= buildDoubleByteEncodeMap('shift_jis', [0xa1, 0xdf], 0xfc, 0xfc, [0x9f, 0xe0]));
}

const GBK_COMPAT_FALLBACK: Record<string, string> = {
  '\u301C': '\uFF5E', // 〜 -> ～
  '\u30FB': '\u00B7', // ・ -> ·
  '\u266A': '\u2606', // ♪ -> ☆
  '\u2661': '\u2606', // ♡ -> ☆
  '\u2665': '\u2605', // ♥ -> ★
};

export function normalizeGbkCompatText(text: string): string {
  if (!text) return text;
  let changed = false;
  let out = '';
  for (const ch of text) {
    const mapped = GBK_COMPAT_FALLBACK[ch];
    if (mapped) {
      out += mapped;
      changed = true;
    } else {
      out += ch;
    }
  }
  return changed ? out : text;
}

let gbkReverseMap: Map<string, number[]> | null = null;
function getGbkEncodeMap(): Map<string, number[]> {
  return (gbkReverseMap ??= buildDoubleByteEncodeMap('gbk', [0x80, 0x80], 0xfe, 0xfe));
}

function encodeDoubleByteText(
  text: string,
  encoding: string,
  rev: Map<string, number[]>,
  fallback?: Record<string, string>
): Buffer {
  const out: number[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code <= 0x7f) {
      out.push(code);
      continue;
    }
    const mapped = rev.get(ch) ?? (fallback?.[ch] ? rev.get(fallback[ch]) : undefined);
    if (!mapped) {
      throw new EncodeError(encoding, `无法编码字符 U+${code.toString(16).toUpperCase().padStart(4, '0')} (${ch})`);
    }
    for (const byte of mapped) out.push(byte);
  }
  return Buffer.from(out);
}

const SAFE_CUSTOM_ENCODING_BARE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SAFE_CUSTOM_ENCODING_PREFIXED_RE = /^custom:[a-z0-9][a-z0-9._-]{0,63}$/i;

export function isSafeCustomEncodingName(value?: string | null): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  return SAFE_CUSTOM_ENCODING_PREFIXED_RE.test(trimmed) || SAFE_CUSTOM_ENCODING_BARE_RE.test(trimmed);
}

export function tryNormalizeBuiltinEncoding(value?: string | null): string | null {
  if (!value) return null;
  const name = value.trim().toLowerCase();
  if (!name) return null;
  if (name === 'utf-8-bom' || name === 'utf-8-sig') return 'utf-8-bom';
  if (name === 'utf-8' || name === 'utf8') return 'utf-8';
  if (name === 'cp932' || name === 'shift_jis' || name === 'shift-jis' || name === 'sjis') return 'cp932';
  if (name === 'utf-16le-bom' || name === 'utf-16' || name === 'utf16') return 'utf-16le-bom';
  if (name === 'utf-16le' || name === 'utf16le') return 'utf-16le';
  if (name === 'gbk' || name === 'cp936' || name === 'gb2312') return 'gbk';
  return null;
}

export function normalizeEncodingName(
  value?: string | null,
  options?: { allowCustom?: boolean; allowedCustomEncodings?: readonly string[] }
): string | null {
  if (!value) return null;
  const name = value.trim().toLowerCase();
  if (!name) return null;
  const builtin = tryNormalizeBuiltinEncoding(name);
  if (builtin) return builtin;

  if (options?.allowCustom) {
    if (SAFE_CUSTOM_ENCODING_PREFIXED_RE.test(name)) {
      return name;
    }
    const allowedSet = new Set(
      (options.allowedCustomEncodings ?? [])
        .map((s) => s.trim().toLowerCase())
        .filter((s) => SAFE_CUSTOM_ENCODING_BARE_RE.test(s) || SAFE_CUSTOM_ENCODING_PREFIXED_RE.test(s))
    );
    if (SAFE_CUSTOM_ENCODING_BARE_RE.test(name) && allowedSet.has(name)) {
      return name;
    }
    throw new Error(
      `不支持的写回编码：${value}（技能自定义编码须使用 custom:<名称> 前缀，或在 engine.json 的 custom_encodings 中预先声明）`
    );
  }

  throw new Error(`不支持的写回编码：${value}`);
}

export function encodeText(text: string, encoding: string): Buffer {
  const norm = tryNormalizeBuiltinEncoding(encoding);
  if (norm === 'utf-8-bom') return Buffer.concat([UTF8_BOM, Buffer.from(text, 'utf8')]);
  if (norm === 'utf-8') return Buffer.from(text, 'utf8');
  if (norm === 'utf-16le-bom') return Buffer.concat([UTF16LE_BOM, Buffer.from(text, 'utf16le')]);
  if (norm === 'utf-16le') return Buffer.from(text, 'utf16le');
  if (norm === 'cp932') return encodeDoubleByteText(text, encoding, getCp932EncodeMap());
  if (norm === 'gbk') return encodeDoubleByteText(text, encoding, getGbkEncodeMap(), GBK_COMPAT_FALLBACK);
  throw new EncodeError(encoding);
}

export function decodeCp932Bytes(buf: Buffer): string {
  try {
    return new TextDecoder('shift_jis', { fatal: true }).decode(buf);
  } catch {
    return buf.toString('latin1');
  }
}

export function encodeCp932Bytes(text: string): Buffer {
  return encodeText(text, 'cp932');
}
