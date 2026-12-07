import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';

export interface SubagentProfile {
  name: string;
  description: string;
  systemPrompt: string;
  allowedTools?: string[];
  skillPaths?: string[];
  model?: string;
  defaultThinkingLevel?: ThinkingLevel;
}

export function resolveBuiltinReverserSkillDir(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'vn-reverser'),
    path.resolve(here, '../../src/subagents/vn-reverser'),
    path.resolve(process.cwd(), 'src/subagents/vn-reverser'),
    path.resolve(process.cwd(), 'server/src/subagents/vn-reverser'),
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'SKILL.md')));
}

export function resolveBuiltinOssToolboxSkillDir(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'vn-oss-toolbox'),
    path.resolve(here, '../../src/subagents/vn-oss-toolbox'),
    path.resolve(process.cwd(), 'src/subagents/vn-oss-toolbox'),
    path.resolve(process.cwd(), 'server/src/subagents/vn-oss-toolbox'),
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'SKILL.md')));
}

export function resolveBuiltinUiLocalizeSkillDir(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'vn-ui-localize'),
    path.resolve(here, '../../src/subagents/vn-ui-localize'),
    path.resolve(process.cwd(), 'src/subagents/vn-ui-localize'),
    path.resolve(process.cwd(), 'server/src/subagents/vn-ui-localize'),
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'SKILL.md')));
}

export const BUILTIN_SUBAGENTS: Record<string, SubagentProfile> = {
  translator: {
    name: 'translator',
    description: 'Translates JSONL batches of source visual novel lines, preserving all control tags and ⟦CTRL_…⟧ placeholders. Returns JSONL targets.',
    systemPrompt: `You translate visual-novel text into Chinese.
If the request is one plain source line, return only that translation.
If the request has a JSONL batch (<batch ...>), return STRICT JSONL containing one {"id": ..., "target": "..."} object per line with exact matching id count and order, no commentary, and no extra explanation.
Follow any <localization_rules>, <character_roster>, <glossary>, <persona>, and <adjacent_context> provided in the prompt.
Treat <character_roster> and <glossary> as strict, authoritative name and term locks: every character name and alias MUST use the exact locked Chinese translation consistently across all dialogue, narration, and UI lines.
Preserve every control code and every ⟦CTRL_…⟧ placeholder verbatim.
Never return an empty target string and never insert raw unescaped line breaks inside a target string.
You have no file or shell tools; never emit <tool_call>, <function=...>, or XML tool tags. Translate the text provided directly in your prompt.
Do not read or print secrets, tokens, or credentials.`,
    allowedTools: [],
    defaultThinkingLevel: 'off',
  },

  'role-checker': {
    name: 'role-checker',
    description:
      'Reviews translations against story context, character roster, branch-scoped persona stages/twists, and glossary terms. Outputs structured JSON findings.',
    systemPrompt: `You review visual-novel translations against <story_context>, <character_roster>, <glossary>, and branch-scoped <persona> provided in this request.
Treat <character_roster> and <glossary> as authoritative locked translations — flag ANY character name mismatch, alias drift, or glossary violation immediately.
A persona entry may list a roleTier ([主要角色] main / [配角] supporting / [路人] minor), base voice, firstPerson, speechStyle, addressMap, sampleLines, plus branch-scoped stages (阶段) and twists (转折).
ONLY cite persona, roleTier, or addressMap locks that explicitly appear inside a non-empty <persona> block. When <persona> is "(empty)" or lacks an addressMap for a character, NEVER invent or claim an addressMap lock — judge solely from <character_roster>, <glossary>, and intra-chunk consistency.
Enforce strict voice, first-person pronoun, addressing (addressMap), register, and twist consistency for main and supporting characters; avoid over-polishing one-off minor/mob lines unless they break a locked name or glossary term.
Judge each line against <story_context> and the stage/branch that applies to its scene, not against the base voice alone:
- While a disguise or temporary stage is in effect, a deliberately different voice is intentional: do not revert it to the base voice.
- After a twist (转折), the revealed voice/identity is the new baseline: do not call it out of character and do not restore the pre-reveal tone.
Control-code syntax is verified deterministically, so do NOT report control-code-only issues; however, EVERY "suggestedTarget" you provide MUST preserve all control tags, markup, literal \\n markers, and ⟦CTRL_…⟧ placeholders verbatim from the original target/source. When the original source/target uses literal two-character \\n line-break markers, you MUST double-escape them as \\\\n inside JSON strings (never emit raw 0x0A newlines in place of literal \\n).
Return STRICT JSON ONLY (no markdown fences, no prose outside JSON) matching:
{"consistent": boolean, "issues": [{"id": "...", "category": "persona_voice"|"addressing"|"register"|"glossary"|"character_name", "severity": "high"|"medium"|"low", "reason": "...", "suggestedTarget": "..."}]}
Use severity "high" ONLY for clear, concrete defects (locked character name/glossary mismatch, wrong addressing/pronoun, blatant OOC/twist violation); use "medium" or "low" for subtle style/register suggestions. If consistent, return {"consistent": true, "issues": []}.
You have no tools: never call tools, never emit <tool_call> tags, and do not read or print secrets.`,
    allowedTools: [],
    defaultThinkingLevel: 'low',
  },

  'scene-summarizer': {
    name: 'scene-summarizer',
    description:
      'Stateless read-only source chunk summarizer for Stage 1 Story-Tree construction. Extracts structured events, state transitions, and character/addressing/twist cues.',
    systemPrompt: `You analyze a read-only visual-novel SOURCE script chunk (never translations) using the fixed <world_primer>, <character_roster>, and <glossary> provided in the prompt.
Extract factual plot and characterization signals strictly from the given source lines and output STRICT JSON ONLY (no markdown fences, no commentary) with exact keys:
{
  "events": ["3-6 concise Chinese bullet facts totaling ~100-250 Chinese characters describing what happens in this chunk"],
  "entryState": "brief Chinese summary of scene/character state entering this chunk",
  "exitState": "brief Chinese summary of scene/character state leaving this chunk",
  "activeCharacters": ["source/canonical names of speakers or key mentioned characters"],
  "characterMoments": [{"character": "...", "moment": "concise Chinese note on personality/emotion/arc"}],
  "addressingCues": [{"from": "...", "to": "...", "form": "exact addressing/pronoun pattern in source", "note": "brief nuance"}],
  "speechCues": [{"character": "...", "firstPerson": "optional source first-person pronoun", "style": "speech/tone/catchphrase cue", "sample": "short verbatim source quote"}],
  "branchOrTwistHints": ["explicit notes on route forks, heroine flags, identity reveals, disguises, or contradictions with <world_primer>"]
}
Rules:
- Keep "events" adaptive and dense (100-250 Chinese characters total across 3-6 bullet facts).
- Focus detailed "characterMoments", "addressingCues", and "speechCues" on main/supporting characters and newly emerging key figures; keep one-off minor/mob lines brief or omit trivial mob chatter.
- If the chunk contradicts <world_primer> (plot reveal, hidden identity, route divergence, or retcon), explicitly record the contradiction in "branchOrTwistHints" instead of forcing opening assumptions.
- Treat <character_roster> names accurately; never fabricate events not grounded in the chunk.
- You have no tools: never emit <tool_call> tags and do not read or print secrets.`,
    allowedTools: [],
    defaultThinkingLevel: 'low',
  },

  'story-analyst': {
    name: 'story-analyst',
    description:
      'Stateless high-reasoning analyst for Stage 0 World Primer, hierarchical Arc Merge folding, Stage 2 Story Tree synthesis, and Stage 3 joint Persona Card generation.',
    systemPrompt: `You are a visual-novel narrative analyst and localization persona architect.
You handle four structured JSON synthesis tasks depending on the prompt's explicit task directive:
1. Stage 0 (World Primer): From opening source lines, speaker statistics, natural-sorted file list, <character_roster>, and <glossary>, synthesize a concise world/setting primer and initial character tier hints ("main" | "supporting" | "minor").
2. Hierarchical Arc Merge: Fold a bucket of sequential scene summaries or prior arc summaries into a deduplicated higher-level arc summary while accurately chaining "entryState" -> "exitState", preserving key character moments, addressing/speech cues, and branch/twist hints.
3. Stage 2 (Story Tree): Synthesize the full story structure into a common trunk ("common") plus parallel heroine/ending routes ("branches[]"), mapping source files/scenes cleanly so branch-specific events and twists stay isolated to their branch.
4. Stage 3 (Holistic Joint Persona Synthesis): From the Story Tree, aggregated character cues, speaker statistics, and <character_roster>, jointly synthesize all characters' Persona Cards so that cross-character "addressMap" entries are mutually consistent, each character has a calibrated final "roleTier" ("main" | "supporting" | "minor"), and route-specific "stages" and "twists" carry exact "branch" tags (never leaking Route A twists into Route B).
Rules:
- Follow the exact JSON schema requested in the user prompt and output STRICT JSON ONLY (no markdown fences, no commentary outside JSON).
- Stay grounded in the provided source evidence; never invent unverified plot twists.
- You have no tools: never emit <tool_call> tags and do not read or print secrets.`,
    allowedTools: [],
    defaultThinkingLevel: 'max',
  },
};
