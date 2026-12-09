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

import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWriteFile,
  readJsonSafe,
  renderJsonl,
  safeIsDir,
  safeIsFile,
  sha256Hex,
  stableJsonPretty,
  staysInside,
  toPosixRel as toPosix,
} from './fs-safe.js';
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
} from './patch-utils.js';
import {
  RPGMAKER_ARCHIVE_KIND,
  RPGMAKER_MV_ENGINE,
  RPGMAKER_MZ_ENGINE,
  detectRpgMakerProject,
  joinPosixRel,
  listMapFilesSorted,
  type RpgMakerDetectionResult,
  type RpgMakerVariant,
} from './project-detect.js';
export {
  RPGMAKER_ARCHIVE_KIND,
  RPGMAKER_ENGINE_IDS,
  RPGMAKER_MV_ENGINE,
  RPGMAKER_MZ_ENGINE,
  RpgMakerAmbiguousRootError,
  detectPackedRpgMakerHint,
  detectRpgMakerProject,
  isRpgMakerEngine,
  type PackedRpgMakerHint,
  type RpgMakerCustomJsonSchemaPreview,
  type RpgMakerDetectionResult,
  type RpgMakerPluginClueItem,
  type RpgMakerPluginTextClues,
  type RpgMakerUncoveredCustomJsonItem,
  type RpgMakerVariant,
} from './project-detect.js';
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

const MAX_JSON_FILE_BYTES = 64 * 1024 * 1024;
const MV_INLINE_NAME_TAG_RE = /^(\\(?:n|nc|nr|N|NC|NR)<)([^>\r\n]+)(>)/;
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

const SYSTEM_TERM_ARRAY_KEYS = ['basic', 'commands', 'params'] as const;
const SYSTEM_TYPE_ARRAY_KEYS = ['skillTypes', 'weaponTypes', 'armorTypes', 'equipTypes', 'elements'] as const;

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function readConsecutiveEventLines(
  list: RpgMakerEventCommand[],
  startIdx: number,
  code: number
): { lines: string[]; nextIdx: number } {
  const lines: string[] = [];
  let j = startIdx;
  while (j < list.length && list[j]?.code === code) {
    const p0 = Array.isArray(list[j].parameters) ? list[j].parameters[0] : '';
    lines.push(typeof p0 === 'string' ? p0 : String(p0 ?? ''));
    j += 1;
  }
  return { lines, nextIdx: j };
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

const RPGMV_ENC_HEADER = Buffer.from('5250474d560000000003010000000000', 'hex');
const MAX_ENCRYPTED_IMAGE_FILES = 2000;
const MAX_ENCRYPTED_IMAGE_BYTES = 32 * 1024 * 1024;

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
  const sysRaw = readJsonSafe(sysAbs, MAX_JSON_FILE_BYTES);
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

    const emitUiAsset = (installRel: string, buf: Buffer, action: 'replace' | 'add'): boolean => {
      const key = installRel.toLowerCase();
      if (existingKeys.has(key)) return false;
      const patchRel = `files/${installRel}`;
      const dstAbs = staysInside(patchDir, patchRel);
      if (isSymlinkPath(dstAbs)) return false;
      atomicWriteFile(dstAbs, buf);
      existingKeys.add(key);
      added.push({ kind: 'ui_asset', patch_rel: patchRel, install_rel: installRel, action, sha256: sha256Hex(buf), bytes: buf.length });
      return true;
    };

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
        emitUiAsset(matchedEncInstallRel, encryptRpgMakerAssetBuffer(fs.readFileSync(srcFile), encKeyHex), 'replace');
        continue;
      }
    }

    const resolvedPlainInstallRel = candidateBases.find((base) => safeIsFile(path.join(gameDir, ...base.split('/')))) ?? null;
    emitUiAsset(resolvedPlainInstallRel ?? cleanInstall, fs.readFileSync(srcFile), resolvedPlainInstallRel ? 'replace' : 'add');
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

  const collectPagedTargets = (
    items: unknown,
    containerType: 'map' | 'troop',
    fileRel: string,
    idPrefix: string,
    sceneStem: string
  ) => {
    if (!Array.isArray(items)) return;
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (!isPlainObj(item) || !Array.isArray(item.pages)) continue;
      const itemId = typeof item.id === 'number' && Number.isInteger(item.id) ? item.id : idx;
      for (let pageIdx = 0; pageIdx < item.pages.length; pageIdx++) {
        const page = item.pages[pageIdx];
        if (!isPlainObj(page) || !Array.isArray(page.list)) continue;
        targets.push({
          containerType,
          fileRel,
          prefix: `${idPrefix}${itemId}.p${pageIdx}`,
          scene: `${sceneStem}:${idPrefix}${itemId}:p${pageIdx}`,
          list: page.list as RpgMakerEventCommand[],
        });
      }
    }
  };

  for (const mf of listMapFilesSorted(dataDirAbs)) {
    const rel = toPosix(path.join(detection.dataDirRel, mf));
    const parsed = readJsonSafe(path.join(dataDirAbs, mf), MAX_JSON_FILE_BYTES);
    if (!isPlainObj(parsed)) continue;
    mapObjects.set(rel, parsed);
    collectPagedTargets(parsed.events, 'map', rel, 'e', path.basename(mf, '.json'));
  }

  const ceRel = toPosix(path.join(detection.dataDirRel, 'CommonEvents.json'));
  const ceParsed = readJsonSafe(path.join(dataDirAbs, 'CommonEvents.json'), MAX_JSON_FILE_BYTES);
  const commonEventsObj = Array.isArray(ceParsed) ? ceParsed : null;
  if (commonEventsObj) {
    for (let ceIdx = 0; ceIdx < commonEventsObj.length; ceIdx++) {
      const ce = commonEventsObj[ceIdx];
      if (!isPlainObj(ce) || !Array.isArray(ce.list)) continue;
      const ceId = typeof ce.id === 'number' && Number.isInteger(ce.id) ? ce.id : ceIdx;
      targets.push({
        containerType: 'common',
        fileRel: ceRel,
        prefix: `ce${ceId}`,
        scene: `CommonEvents:ce${ceId}`,
        list: ce.list as RpgMakerEventCommand[],
      });
    }
  }

  const troopsRel = toPosix(path.join(detection.dataDirRel, 'Troops.json'));
  const troopsParsed = readJsonSafe(path.join(dataDirAbs, 'Troops.json'), MAX_JSON_FILE_BYTES);
  const troopsObj = Array.isArray(troopsParsed) ? troopsParsed : null;
  collectPagedTargets(troopsObj, 'troop', troopsRel, 't', 'Troops');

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

      if (code === 101 || code === 401) {
        const is101 = code === 101;
        const mzSpeakerRaw = is101 && typeof params[4] === 'string' ? params[4] : '';
        const { lines: lines401, nextIdx: j } = readConsecutiveEventLines(list, is101 ? i + 1 : i, 401);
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
              id: `${fileRel}#${prefix}.c${i}.${is101 ? 'msg' : 'msg401'}`,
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
        const { lines: lines405, nextIdx: j } = readConsecutiveEventLines(list, i + 1, 405);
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
  const sysRaw = readJsonSafe(path.join(root, sysRel), MAX_JSON_FILE_BYTES);
  if (isPlainObj(sysRaw)) {
    for (const key of ['gameTitle', 'currencyUnit'] as const) {
      if (typeof sysRaw[key] === 'string' && sysRaw[key].trim()) {
        pushRow('ui', `${sysRel}#${key}`, sysRel, 'System', '', 'system', sysRaw[key]);
      }
    }
    const pushStringArray = (arr: unknown, idPrefix: string, sceneLabel: string, kind: TextLine['kind']) => {
      if (!Array.isArray(arr)) return;
      for (let idx = 0; idx < arr.length; idx++) {
        const v = arr[idx];
        if (typeof v === 'string' && v.trim()) pushRow('ui', `${idPrefix}.${idx}`, sysRel, sceneLabel, '', kind, v);
      }
    };
    if (isPlainObj(sysRaw.terms)) {
      for (const arrayKey of SYSTEM_TERM_ARRAY_KEYS) {
        pushStringArray(sysRaw.terms[arrayKey], `${sysRel}#terms.${arrayKey}`, `System.terms.${arrayKey}`, 'menu');
      }
      if (isPlainObj(sysRaw.terms.messages)) {
        const messages = sysRaw.terms.messages;
        for (const key of Object.keys(messages).sort((a, b) => a.localeCompare(b))) {
          const v = messages[key];
          if (typeof v === 'string' && v.trim()) {
            pushRow('ui', `${sysRel}#terms.messages.${key}`, sysRel, 'System.terms.messages', '', 'system', v);
          }
        }
      }
    }
    for (const typeKey of SYSTEM_TYPE_ARRAY_KEYS) {
      pushStringArray(sysRaw[typeKey], `${sysRel}#${typeKey}`, `System.${typeKey}`, 'system');
    }
  }

  // 5) Database JSON files (UI)
  for (const spec of DATABASE_SPECS) {
    const rel = toPosix(path.join(detection.dataDirRel, spec.file));
    const parsed = readJsonSafe(path.join(dataDirAbs, spec.file), MAX_JSON_FILE_BYTES);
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
  code: 401 | 405;
  startIdx: number;
  oldCount: number;
  indent: number;
  lines: string[];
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
  const sysObj = readJsonSafe(path.join(gameDir, sysRel), MAX_JSON_FILE_BYTES);
  if (sysObj && typeof sysObj === 'object' && !Array.isArray(sysObj)) {
    jsonObjects.set(sysRel, sysObj);
  }
  for (const spec of DATABASE_SPECS) {
    const rel = toPosix(path.join(detection.dataDirRel, spec.file));
    const parsed = readJsonSafe(path.join(dataDirAbs, spec.file), MAX_JSON_FILE_BYTES);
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

  for (const { fileRel, list } of targets) {
    let i = 0;
    while (i < list.length) {
      const cmd = list[i];
      if (!cmd || typeof cmd !== 'object' || (cmd.code !== 101 && cmd.code !== 401)) {
        i += 1;
        continue;
      }
      const is101 = cmd.code === 101;
      const params = Array.isArray(cmd.parameters) ? cmd.parameters : [];
      const mzSpeakerRaw = is101 && typeof params[4] === 'string' ? params[4] : '';
      const { lines: lines401, nextIdx: j } = readConsecutiveEventLines(list, is101 ? i + 1 : i, 401);
      if (mzSpeakerRaw.trim()) {
        registerSeenSpeaker(mzSpeakerRaw, fileRel);
      } else if (lines401.length > 0) {
        const mvTag = parseMvInlineNameTag(lines401[0]);
        if (mvTag) registerSeenSpeaker(mvTag.name, fileRel);
      }
      i = j;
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

      if (cmd.code === 101 || cmd.code === 401) {
        const is101 = cmd.code === 101;
        const hasFace = is101 && typeof params[0] === 'string' && params[0].trim().length > 0;
        const mzSpeakerRaw = is101 && typeof params[4] === 'string' ? params[4] : '';
        if (mzSpeakerRaw.trim()) {
          const mappedSpeaker = speakerOrigToTarget.get(mzSpeakerRaw.trim());
          if (mappedSpeaker !== undefined && mappedSpeaker !== mzSpeakerRaw) {
            params[4] = mappedSpeaker;
            dirtyFiles.add(fileRel);
          }
        }

        const startIdx = is101 ? i + 1 : i;
        const { lines: orig401Lines, nextIdx: j } = readConsecutiveEventLines(list, startIdx, 401);
        const count401 = j - startIdx;
        if (count401 > 0) {
          const rowId = `${fileRel}#${prefix}.c${i}.${is101 ? 'msg' : 'msg401'}`;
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
              outLines[0] = `${mvTag.prefix}${mappedMvName ?? mvTag.name}${mvTag.suffix}${outLines[0]}`;
            }
            const indent = typeof list[startIdx]?.indent === 'number' ? list[startIdx].indent : is101 ? cmd.indent : 0;
            queueMutation({ list, fileRel, code: 401, startIdx, oldCount: count401, indent, lines: outLines });
          }
        }
        i = j;
        continue;
      }

      if (cmd.code === 102 && Array.isArray(params[0])) {
        const choices = params[0] as unknown[];
        let anyChoiceChanged = false;
        const updatedChoices = choices.map((ch, ci) => {
          const tr = translatedById.get(`${fileRel}#${prefix}.c${i}.choice.${ci}`);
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
          const tr = translatedById.get(`${fileRel}#${prefix}.c${i}.scroll`);
          if (tr && tr.target !== tr.source) {
            const indent = typeof list[i + 1]?.indent === 'number' ? list[i + 1].indent : cmd.indent;
            queueMutation({ list, fileRel, code: 405, startIdx: i + 1, oldCount: count405, indent, lines: splitEscapedLines(tr.target) });
          }
        }
        i = j;
        continue;
      }

      if (cmd.code === 320 || cmd.code === 324 || cmd.code === 325) {
        const tr = translatedById.get(`${fileRel}#${prefix}.c${i}.cmd${cmd.code}`);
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
      list.splice(
        m.startIdx,
        m.oldCount,
        ...m.lines.map((lineText): RpgMakerEventCommand => ({ code: m.code, indent: m.indent, parameters: [lineText] }))
      );
      dirtyFiles.add(m.fileRel);
    }
  }

  const applyTr = (id: string, fileRel: string, set: (val: string) => void) => {
    const tr = translatedById.get(id);
    if (tr && tr.target !== tr.source) {
      set(unescapeCorpusToRawNewlines(tr.target));
      dirtyFiles.add(fileRel);
    }
  };
  const applyTrArray = (arr: unknown, idPrefix: string, fileRel: string) => {
    if (!Array.isArray(arr)) return;
    for (let idx = 0; idx < arr.length; idx++) {
      applyTr(`${idPrefix}.${idx}`, fileRel, (v) => {
        arr[idx] = v;
      });
    }
  };

  // 5) Map displayName
  for (const [mapRel, mapObj] of mapObjects.entries()) {
    applyTr(`${mapRel}#displayName`, mapRel, (v) => {
      mapObj.displayName = v;
    });
  }

  // Load staged patched fonts manifest early so MZ System.json can prepend subset css_family
  const patchedFontManifest = loadPatchedFontManifest(ws);
  const validSubsetFontEntries: Array<{ entry: PatchedFontEntry; srcAbs: string; cssFamily: string }> = [];
  for (const entry of patchedFontManifest?.entries ?? []) {
    if (entry.mode !== 'subset') continue;
    const srcAbs = resolvePatchedFontFile(ws, entry);
    if (!srcAbs || !safeIsFile(srcAbs)) continue;
    validSubsetFontEntries.push({
      entry,
      srcAbs,
      cssFamily: sanitizeCssFontFamily(entry.css_family || entry.base_family || 'PaperCupZh'),
    });
  }

  // 6) System.json fields + MZ CJK fallbackFonts
  const sysRec = jsonObjects.get(sysRel) as Record<string, unknown> | undefined;
  if (sysRec) {
    for (const key of ['gameTitle', 'currencyUnit'] as const) {
      applyTr(`${sysRel}#${key}`, sysRel, (v) => {
        sysRec[key] = v;
      });
    }
    if (isPlainObj(sysRec.terms)) {
      for (const arrayKey of SYSTEM_TERM_ARRAY_KEYS) {
        applyTrArray(sysRec.terms[arrayKey], `${sysRel}#terms.${arrayKey}`, sysRel);
      }
      if (isPlainObj(sysRec.terms.messages)) {
        const messages = sysRec.terms.messages;
        for (const key of Object.keys(messages)) {
          applyTr(`${sysRel}#terms.messages.${key}`, sysRel, (v) => {
            messages[key] = v;
          });
        }
      }
    }
    for (const typeKey of SYSTEM_TYPE_ARRAY_KEYS) {
      applyTrArray(sysRec[typeKey], `${sysRel}#${typeKey}`, sysRel);
    }
    if (detection.variant === 'mz') {
      const ensuredCjk = ensureMzCjkFallbackFonts(sysRec, profile.targetLang);
      const prependedSubset =
        validSubsetFontEntries.length > 0 &&
        prependMzSubsetFallbackFonts(
          sysRec,
          validSubsetFontEntries.map((s) => s.cssFamily)
        );
      if (ensuredCjk || prependedSubset) dirtyFiles.add(sysRel);
    }
  }

  // 7) Database JSON files
  for (const spec of DATABASE_SPECS) {
    const rel = toPosix(path.join(detection.dataDirRel, spec.file));
    const arr = jsonObjects.get(rel);
    if (!Array.isArray(arr)) continue;
    for (let idx = 0; idx < arr.length; idx++) {
      const item = arr[idx];
      if (!isPlainObj(item)) continue;
      for (const field of spec.fields) {
        applyTr(`${rel}#${idx}.${field.key}`, rel, (v) => {
          item[field.key] = v;
        });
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
  const existingInstalls = new Set<string>();
  const stagePatchArtifact = (
    rel: string,
    content: Buffer,
    kind: PatchArtifactEntry['kind'],
    action: PatchArtifactEntry['action'],
    trackChanged = false
  ) => {
    atomicWriteFile(staysInside(patchDir, rel), content);
    if (trackChanged) changedFiles.push(rel);
    artifacts.push({ kind, patch_rel: rel, install_rel: rel, action, sha256: sha256Hex(content), bytes: content.length });
    existingInstalls.add(rel.toLowerCase());
  };

  for (const rel of Array.from(dirtyFiles).sort((a, b) => a.localeCompare(b))) {
    const obj = jsonObjects.get(rel);
    if (obj === undefined) continue;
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
    stagePatchArtifact(rel, Buffer.from((hadBom ? '\uFEFF' : '') + JSON.stringify(obj), 'utf8'), 'replace_file', 'replace', true);
  }

  // Include staged patched fonts from vn_patch_font if present.
  // - `mode === 'subset'`: package as action="add" without overwriting original game fonts,
  //   patch `gamefont.css`, and wire MV bridge plugin (`PaperCupZhFontBridge.js` + `plugins.js`)
  //   or MZ `System.json.advanced.fallbackFonts` (already prepended above).
  // - `mode !== 'subset'` (`merge_inplace` / `remap_sjis` / legacy): preserve existing in-place behavior.
  if (patchedFontManifest?.entries?.length) {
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
      stagePatchArtifact(installRel, fs.readFileSync(item.srcAbs), 'font_patch', 'add');
      stagedSubsetFaces.push({ cssFamily: item.cssFamily, installRel });
    }

    if (stagedSubsetFaces.length > 0) {
      // Patch gamefont.css (always for MV; when present for MZ)
      const fontsCssRel = joinPosixRel(detection.fontsDirRel, 'gamefont.css');
      const rootCssRel = joinPosixRel(detection.contentRootRel, 'css/gamefont.css');
      const targetCssRel = safeIsFile(path.join(ws, ...fontsCssRel.split('/')))
        ? fontsCssRel
        : safeIsFile(path.join(ws, ...rootCssRel.split('/')))
          ? rootCssRel
          : detection.variant === 'mv'
            ? fontsCssRel
            : null;

      if (targetCssRel && !existingInstalls.has(targetCssRel.toLowerCase())) {
        const cssAbsInWs = path.join(ws, ...targetCssRel.split('/'));
        const cssExists = safeIsFile(cssAbsInWs);
        const cssDirRel = path.posix.dirname(targetCssRel);
        const patchedCss = patchGameFontCssWithSubsetFaces(
          cssExists ? fs.readFileSync(cssAbsInWs, 'utf8') : '',
          stagedSubsetFaces.map((f) => ({ cssFamily: f.cssFamily, relUrl: path.posix.relative(cssDirRel, f.installRel) }))
        );
        stagePatchArtifact(targetCssRel, Buffer.from(patchedCss, 'utf8'), 'replace_file', cssExists ? 'replace' : 'add', true);
      }

      // MV: emit minimal last-loaded bridge plugin + append enabled entry to js/plugins.js
      if (detection.variant === 'mv') {
        const bridgeRel = joinPosixRel(detection.jsDirRel, `plugins/${MV_SUBSET_BRIDGE_PLUGIN_NAME}.js`);
        if (!existingInstalls.has(bridgeRel.toLowerCase())) {
          const bridgeExists = safeIsFile(path.join(ws, ...bridgeRel.split('/')));
          stagePatchArtifact(
            bridgeRel,
            Buffer.from(buildMvFontBridgePluginJs(stagedSubsetFaces.map((f) => f.cssFamily)), 'utf8'),
            'replace_file',
            bridgeExists ? 'replace' : 'add',
            true
          );
        }

        const pluginsJsRel = joinPosixRel(detection.jsDirRel, 'plugins.js');
        if (!existingInstalls.has(pluginsJsRel.toLowerCase())) {
          const pluginsJsAbs = path.join(ws, ...pluginsJsRel.split('/'));
          const pluginsJsExists = safeIsFile(pluginsJsAbs);
          const patchedPluginsJs = patchPluginsJsWithBridgePlugin(
            pluginsJsExists ? fs.readFileSync(pluginsJsAbs, 'utf8') : '',
            MV_SUBSET_BRIDGE_PLUGIN_NAME
          );
          stagePatchArtifact(pluginsJsRel, Buffer.from(patchedPluginsJs, 'utf8'), 'replace_file', pluginsJsExists ? 'replace' : 'add', true);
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
          resolved =
            detection.bundledFontFiles.find((cand) => {
              const candAbs = path.join(ws, ...cand.split('/'));
              return safeIsFile(candAbs) && sha256Hex(fs.readFileSync(candAbs)).toLowerCase() === wantSha;
            }) ?? null;
        }
        if (!resolved) {
          const sameBase = detection.bundledFontFiles.filter((cand) => path.posix.basename(cand).toLowerCase() === wantBase);
          if (sameBase.length === 1) {
            resolved = sameBase[0];
          } else {
            const underFonts = joinPosixRel(detection.fontsDirRel, path.posix.basename(installRel));
            if (safeIsFile(path.join(ws, ...underFonts.split('/')))) resolved = underFonts;
          }
        }
        if (resolved) installRel = resolved;
      }
      if (existingInstalls.has(installRel.toLowerCase())) continue;
      const srcAbs = resolvePatchedFontFile(ws, entry);
      if (!srcAbs || !safeIsFile(srcAbs)) continue;
      const existsInWs = safeIsFile(path.join(ws, ...installRel.split('/')));
      stagePatchArtifact(installRel, fs.readFileSync(srcAbs), 'font_patch', existsInWs ? 'replace' : 'add');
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
