/**
 * Pure L0 shared TypeScript types and constants for the deterministic VN domain.
 * Zero upward imports, zero external dependencies.
 */

export const TRACKS = ['scenario', 'ui'] as const;
export type TrackName = (typeof TRACKS)[number];
export const TRACK_LABELS: Record<string, string> = { scenario: '剧情轨', ui: '界面轨' };

export const DEFAULT_CONTROL_PATTERN =
  /\[(?:\/?[A-Za-z_][^\]\n]*|%[^\]\n]*)\]|%[A-Za-z_][A-Za-z0-9_]*%|\\n|\\[A-Za-z]+(?:\[[^\]\n]*\])?/g;
export const CONTROL_PATTERN = DEFAULT_CONTROL_PATTERN;
export const RPGMAKER_CONTROL_PATTERN =
  String.raw`\\[A-Za-z]+\[[^\]\n]*\]|\\(?:[Gg]|[Ff][BbIiRr])(?![A-Za-z0-9_])|\\[\{\}\$\.\|\!\>\<^\\]|%[1-9]|\b(?:if|en)\([^)\n]+\)`;

export interface TextLine {
  id: string;
  file: string;
  line: number;
  scene: string;
  speaker: string;
  kind: string;
  source: string;
}

export interface Classification {
  engine: string;
  profile: string;
  warnings: string[];
  files: string[];
  lines: TextLine[];
  scenario: TextLine[];
  ui: TextLine[];
}

export interface LocalizationProfile {
  narrativePov: string;
  playerAddress: string;
  mixedRules: string;
  sourceLang: string;
  targetLang: string;
  maxLenRatio: number;
  maxLenAbs: number;
  requireGlossary: boolean;
  residueCheck: boolean;
  requireCharacterConfirmation?: boolean;
  glossaryFile: string;
  personaFile: string;
}

export type CharacterGender = 'female' | 'male' | 'unknown' | 'other';

export interface CharacterAlias {
  source: string;
  target: string;
}

export interface CharacterRosterEntry {
  id: string;
  sourceName: string;
  targetName: string;
  speakerIds: string[];
  aliases: CharacterAlias[];
  gender: CharacterGender;
  note?: string;
  occurrences: number;
  samples: string[];
}

export interface CharacterRosterStore {
  schema: 1;
  status: 'draft' | 'locked';
  classifyDigest: string;
  updatedAt: string;
  confirmedAt?: string;
  formId?: string;
  characters: CharacterRosterEntry[];
  dismissedNames?: string[];
}

export interface ProfileLoad {
  configured: boolean;
  path: string | null;
  profile: LocalizationProfile | null;
  errors: string[];
}

export type CharacterRoleTier = 'main' | 'supporting' | 'minor';

export interface PersonaStage {
  fromScene: string;
  voice: string;
  branch?: string;
}

export interface PersonaTwist {
  atScene: string;
  note: string;
  reveals: string;
  branch?: string;
}

export interface PersonaCard {
  base: string;
  stages: PersonaStage[];
  twists: PersonaTwist[];
  roleTier?: CharacterRoleTier;
  firstPerson?: string;
  speechStyle?: string;
  addressMap?: Record<string, string>;
  sampleLines?: string[];
}

export interface ProjectMemory {
  glossary: Record<string, string>;
  persona: Record<string, PersonaCard>;
  lessons: Array<{ cue: string; lesson: string; evidence: string }>;
  personaErrors: string[];
  characters?: CharacterRosterEntry[];
  charactersStatus?: 'none' | 'draft' | 'locked';
}

export interface ReadinessState {
  ready: boolean;
  quality: 'ok' | 'unreviewed' | 'degraded';
  reasons: string[];
}

export type TranslatorMode = 'cloud_subagent' | 'local_mt';
export type LocalMtPreset = 'sakura' | 'hy-mt' | 'plain-lines';

export interface TranslatorOverrideConfig {
  mode?: TranslatorMode;
  baseUrl?: string;
  model?: string;
  ollamaPath?: string;
  preset?: LocalMtPreset;
  packetLines?: number;
  concurrency?: number;
  contextWindow?: number;
  timeoutMs?: number;
  escalateFailedRows?: boolean;
  useTmCache?: boolean;
  disableThinking?: boolean;
}

export type PatchHookMode = 'auto' | 'win32_proxy' | 'none';
export type RuntimeCharsetHint = 'shift_jis' | 'gbk' | 'unicode';
