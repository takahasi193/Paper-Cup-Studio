/**
 * Cloud multimodal vision adapter for `vn_smoke_test`.
 *
 * Lives in `server/src/agent/` (NOT `server/src/vn/`) so the deterministic VN core
 * never issues network requests. Uses the active Pi SDK `ModelRuntime` and `Model`
 * directly, with automatic degradation when:
 * - the active model does not support `'image'` input modality,
 * - the provider returns a safety/content-moderation refusal (common for R-18 VNs), or
 * - the response is malformed/unavailable.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AssistantMessage, Context, ImageContent, Model, TextContent, Usage } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { SmokeVisionBridge, SmokeVisionDefect } from '../vn/smoke.js';

export const MAX_VISION_SAMPLE_FRAMES = 6;

/**
 * Evenly sample up to `maxCount` frames for a single multimodal vision request while
 * always preserving the first and last frame so large screenshot runs stay within
 * payload / timeout limits without discarding frames from disk.
 */
export function selectVisionSampleFrames<T>(
  frames: readonly T[],
  maxCount = MAX_VISION_SAMPLE_FRAMES
): T[] {
  const limit = Number.isFinite(maxCount) ? Math.max(1, Math.floor(maxCount)) : MAX_VISION_SAMPLE_FRAMES;
  if (frames.length <= limit) return [...frames];
  if (limit === 1) return [frames[0]];

  const picked: T[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < limit; i++) {
    const idx = Math.round((i * (frames.length - 1)) / (limit - 1));
    if (!seen.has(idx)) {
      seen.add(idx);
      picked.push(frames[idx]);
    }
  }
  return picked;
}

const REFUSAL_RE =
  /(?:content[_\s-]?filter|prohibited[_\s-]?content|safety|policy\s*violation|inappropriate|explicit|nsfw|i\s+(?:cannot|can't|am\s+unable\s+to)\s+(?:assist|help|view|analyze|process)|sorry,?\s*i\s+(?:cannot|can't)|无法(?:查看|分析|处理|协助|识别)|内容审查|敏感内容|违反.*政策)/i;

function modelSupportsVision(model: Model<any> | null | undefined): boolean {
  if (!model || typeof model !== 'object') return false;
  const input = (model as { input?: unknown }).input;
  return Array.isArray(input) && input.includes('image');
}

function extractAssistantText(msg: AssistantMessage): string {
  if (!Array.isArray(msg?.content)) return '';
  return msg.content
    .filter((b): b is TextContent => Boolean(b && b.type === 'text' && typeof (b as TextContent).text === 'string'))
    .map((b) => b.text)
    .join('\n')
    .trim();
}

function tryParseJsonObject(candidate: string): Record<string, unknown> | null {
  const s = candidate.trim();
  if (!s) return null;
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(s.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseLooseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const parsed = tryParseJsonObject(match[1] || '');
    if (parsed) return parsed;
  }
  return tryParseJsonObject(trimmed);
}

function loadPngImageContent(framePath: string): ImageContent | null {
  try {
    if (!fs.existsSync(framePath) || !fs.statSync(framePath).isFile()) return null;
    const buf = fs.readFileSync(framePath);
    if (!buf.length) return null;
    return {
      type: 'image',
      data: buf.toString('base64'),
      mimeType: 'image/png',
    };
  } catch {
    return null;
  }
}

export function createSmokeVisionBridge(options: {
  getModel: () => Model<any> | undefined;
  getModelRuntime: () => ModelRuntime | undefined;
  getVisionFallbackModel?: () => Model<any> | undefined;
  onUsage?: (provider: string, modelId: string, usage: Usage) => void;
}): SmokeVisionBridge {
  const resolveVisionModel = (): { model?: Model<any>; skipReason?: string } => {
    const active = options.getModel();
    if (active && modelSupportsVision(active)) {
      return { model: active };
    }
    const fallback = options.getVisionFallbackModel?.();
    if (fallback && modelSupportsVision(fallback)) {
      return { model: fallback };
    }
    if (!active && !fallback) {
      return {
        skipReason:
          '当前会话无可用视觉模型，可在全局 smoke.json（visionModel）或工作区 papercup.toml [vn.smoke]（vision_model = "provider/modelId"）中配置多模态视觉模型。',
      };
    }
    if (active && !modelSupportsVision(active)) {
      const fallbackNote = fallback
        ? `；所配 fallback 模型 ${fallback.id} 同样不支持图像输入`
        : '，且未配置支持图像的 visionModel';
      return {
        skipReason: `当前模型 ${active.id} 不支持图像输入${fallbackNote}（可在 smoke.json 配置 visionModel 或 papercup.toml [vn.smoke] 配置 vision_model = "provider/modelId"）。`,
      };
    }
    return {
      skipReason:
        '当前模型不支持图像输入（可在 smoke.json 配置 visionModel 或 papercup.toml [vn.smoke] 配置 vision_model = "provider/modelId"）。',
    };
  };

  return {
    async locateStartButton(framePath, signal) {
      const runtime = options.getModelRuntime();
      if (!runtime) {
        return {
          found: false,
          skippedReason: '当前会话无可用模型运行时，跳过标题按钮识别（可在 smoke.json 或 [vn.smoke] 配置 visionModel）。',
        };
      }
      const resolved = resolveVisionModel();
      if (!resolved.model) {
        return { found: false, skippedReason: resolved.skipReason };
      }
      const model = resolved.model;
      const img = loadPngImageContent(framePath);
      if (!img) {
        return { found: false, skippedReason: '标题截图不可读，跳过按钮识别。' };
      }

      const context: Context = {
        systemPrompt:
          'You inspect a visual novel screenshot to classify the screen and locate the main menu "Start / New Game / はじめから / START / 开始游戏" button. Distinguish carefully between: (1) "splash": brand/engine logos, copyright, disclaimer, age-rating, or trial notices (not yet at title menu) -> {"found": false, "screenType": "splash"}; (2) "title": title menu screens with Start/New Game menu buttons -> {"found": true, "screenType": "title", "xNorm": number, "yNorm": number, "label": string} where xNorm and yNorm are normalized [0.05..0.95] coordinates of the Start/New Game button center; (3) "dialogue": active in-game dialogue, choices, or gameplay screens -> {"found": false, "screenType": "dialogue"}. Reply ONLY with a single JSON object.',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'Classify this screenshot as "splash" (brand/engine logo, disclaimer, age-rating, or trial notice), "title" (title menu with a Start / New Game / はじめから / NEW GAME / START / 开始游戏 button), or "dialogue" (active in-game dialogue, choice prompt, or gameplay). If "title", return {"found": true, "screenType": "title", "xNorm": number, "yNorm": number, "label": string}. Otherwise return {"found": false, "screenType": "splash"|"dialogue"}.',
              },
              img,
            ],
            timestamp: Date.now(),
          },
        ],
      };

      try {
        const res = await runtime.completeSimple(model, context, { signal });
        if (res.usage) options.onUsage?.(model.provider, model.id, res.usage);
        if (res.stopReason === 'error') {
          const errMsg = res.errorMessage || '视觉模型调用失败';
          return {
            found: false,
            skippedReason: REFUSAL_RE.test(errMsg)
              ? '标题按钮识别触发内容审查/拒答，已降级跳过。'
              : `标题按钮识别失败已降级：${errMsg}`,
          };
        }
        const text = extractAssistantText(res);
        // Always parse structured JSON BEFORE testing REFUSAL_RE so legitimate JSON containing words
        // like "explicit", "safety", or "inappropriate" in button labels is never misclassified as refusal.
        const obj = parseLooseJsonObject(text);
        if (obj && typeof obj.found === 'boolean') {
          const rawScreenType = typeof obj.screenType === 'string' ? obj.screenType.trim().toLowerCase() : '';
          const screenType: 'splash' | 'title' | 'dialogue' | undefined =
            rawScreenType === 'splash' || rawScreenType === 'title' || rawScreenType === 'dialogue'
              ? rawScreenType
              : undefined;
          if (obj.found !== true) {
            return { found: false, ...(screenType ? { screenType } : {}) };
          }
          const x = Number(obj.xNorm);
          const y = Number(obj.yNorm);
          if (!Number.isFinite(x) || !Number.isFinite(y)) {
            return { found: false, ...(screenType ? { screenType } : {}) };
          }
          return {
            found: true,
            screenType: screenType ?? 'title',
            xNorm: Math.max(0.05, Math.min(0.95, x)),
            yNorm: Math.max(0.05, Math.min(0.95, y)),
            label: typeof obj.label === 'string' ? obj.label : undefined,
          };
        }
        if (REFUSAL_RE.test(text)) {
          return { found: false, skippedReason: '标题按钮识别触发模型拒答，已降级跳过。' };
        }
        return { found: false };
      } catch (err: any) {
        const msg = String(err?.message || err);
        return {
          found: false,
          skippedReason: REFUSAL_RE.test(msg)
            ? '标题按钮识别触发内容审查/拒答，已降级跳过。'
            : `标题按钮识别异常已降级：${msg}`,
        };
      }
    },

    async locateConfigButton(framePath, signal) {
      const runtime = options.getModelRuntime();
      if (!runtime) {
        return {
          found: false,
          skippedReason: '当前会话无可用模型运行时，跳过设置（Config）按钮识别。',
        };
      }
      const resolved = resolveVisionModel();
      if (!resolved.model) {
        return { found: false, skippedReason: resolved.skipReason };
      }
      const model = resolved.model;
      const img = loadPngImageContent(framePath);
      if (!img) {
        return { found: false, skippedReason: '标题截图不可读，跳过设置（Config）按钮识别。' };
      }

      const context: Context = {
        systemPrompt:
          'You inspect a visual novel Title screen screenshot to locate the Settings / Config / Options / CONFIG / 環境設定 / コンフィグ / 设置 / 环境设置 menu button. If this is a title menu with a visible Config/Settings button, return {"found": true, "screenType": "title", "xNorm": number, "yNorm": number, "label": string} where xNorm and yNorm are normalized [0.05..0.95] coordinates of the Config/Settings button center. Otherwise return {"found": false, "screenType": "splash"|"title"|"dialogue"}. Reply ONLY with a single JSON object.',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'Locate the Config / Settings / Options / CONFIG / 環境設定 / コンフィグ / 设置 / 环境设置 button on this visual novel Title screen. Return ONLY JSON: {"found": true, "screenType": "title", "xNorm": number, "yNorm": number, "label": string} or {"found": false, "screenType": "splash"|"title"|"dialogue"}.',
              },
              img,
            ],
            timestamp: Date.now(),
          },
        ],
      };

      try {
        const res = await runtime.completeSimple(model, context, { signal });
        if (res.usage) options.onUsage?.(model.provider, model.id, res.usage);
        if (res.stopReason === 'error') {
          const errMsg = res.errorMessage || '视觉模型调用失败';
          return {
            found: false,
            skippedReason: REFUSAL_RE.test(errMsg)
              ? '设置按钮识别触发内容审查/拒答，已降级跳过。'
              : `设置按钮识别失败已降级：${errMsg}`,
          };
        }
        const text = extractAssistantText(res);
        const obj = parseLooseJsonObject(text);
        if (obj && typeof obj.found === 'boolean') {
          const rawScreenType = typeof obj.screenType === 'string' ? obj.screenType.trim().toLowerCase() : '';
          const screenType: 'splash' | 'title' | 'dialogue' | undefined =
            rawScreenType === 'splash' || rawScreenType === 'title' || rawScreenType === 'dialogue'
              ? rawScreenType
              : undefined;
          if (obj.found !== true) {
            return { found: false, ...(screenType ? { screenType } : {}) };
          }
          const x = Number(obj.xNorm);
          const y = Number(obj.yNorm);
          if (!Number.isFinite(x) || !Number.isFinite(y)) {
            return { found: false, ...(screenType ? { screenType } : {}) };
          }
          return {
            found: true,
            screenType: screenType ?? 'title',
            xNorm: Math.max(0.05, Math.min(0.95, x)),
            yNorm: Math.max(0.05, Math.min(0.95, y)),
            label: typeof obj.label === 'string' ? obj.label : undefined,
          };
        }
        if (REFUSAL_RE.test(text)) {
          return { found: false, skippedReason: '设置按钮识别触发模型拒答，已降级跳过。' };
        }
        return { found: false };
      } catch (err: any) {
        const msg = String(err?.message || err);
        return {
          found: false,
          skippedReason: REFUSAL_RE.test(msg)
            ? '设置按钮识别触发内容审查/拒答，已降级跳过。'
            : `设置按钮识别异常已降级：${msg}`,
        };
      }
    },

    async inspectFrames(frames, ctx, signal) {
      const runtime = options.getModelRuntime();
      if (!runtime) {
        return {
          status: 'skipped',
          reason: '当前会话无可用模型运行时，已跳过视觉检查（可在 smoke.json 或 [vn.smoke] 配置 visionModel）。',
          defects: [],
        };
      }
      const resolved = resolveVisionModel();
      if (!resolved.model) {
        return {
          status: 'skipped',
          reason: resolved.skipReason,
          defects: [],
        };
      }
      const model = resolved.model;

      const sampledFrames = selectVisionSampleFrames(frames, MAX_VISION_SAMPLE_FRAMES);
      const isPreTranslateProbe = ctx.probeMode === 'pre_translate';
      const smokeMode = ctx.smokeMode ?? 'auto';
      const isBootMode = smokeMode === 'boot';
      const isDirectSceneMode = smokeMode === 'direct_scene';
      const verifyUiLocalization = Boolean(ctx.verifyUiLocalization) && !isDirectSceneMode;
      const contentParts: Array<TextContent | ImageContent> = [
        {
          type: 'text',
          text: [
            `Inspect these ${sampledFrames.length} visual novel patch smoke-test screenshot(s) (target language: ${ctx.targetLang}, smokeMode: ${smokeMode}${verifyUiLocalization ? ', verifyUiLocalization: true' : ''}).`,
            ...(frames.length > sampledFrames.length
              ? [
                  `Sampling note: showing ${sampledFrames.length} evenly sampled frames out of ${frames.length} captured frames (keeping first and last).`,
                ]
              : []),
            ...(isPreTranslateProbe
              ? [
                  'NOTE: This is a pre-translation 1-line smoke probe (only a single line was modified to verify engine loading/repacking/encoding). Remaining original Japanese dialogue is EXPECTED and NOT a defect.',
                ]
              : []),
            ...(isBootMode
              ? [
                  verifyUiLocalization
                    ? 'BOOT + UI LOCALIZATION CHECK: Verify boot health (no crash popup, not stuck on black screen) AND verify that BOTH Title menu buttons ("title" frame) AND Config/Settings screen UI labels/tabs/buttons ("config" frame, if present) have been localized into the target language without mojibake, tofu_boxes, clipped text, overlapping/broken layout, or broken transparent cutouts. Grade untranslated UI severity proportionally: use "error" ONLY for primary/structural UI omissions (untranslated main Title menu buttons, >15-20% of primary Config option labels/controls still Japanese, or visual corruption/garbled text/tofu/broken borders/clipped text); use "warning" when the main UI controls/options are overwhelmingly localized (~85-90%+) and only isolated minor decorative sub-captions, tiny corner/status micro-labels, or dynamic preview/sample text boxes (e.g. text-speed / auto-mode / font preview sample sentences) remain untranslated. Do NOT flag stylized/hand-drawn game title logos, pure numbers (0%/100%), standard English decorative headers accompanied by localized Chinese text (e.g. START + 开始游戏, CONFIG, BGM, MUTE, ON/OFF, Space/Ctrl/Esc/F1-F12), or text embedded inside complex character portrait cards.'
                    : 'BOOT MODE CHECK: Focus on boot health & Main Title screen rendering — verify a real title/boot screen rendered (no crash popup, not stuck on black screen) and inspect visible Title/UI text for mojibake, tofu_boxes, or text_overflow. Do NOT flag the absence of in-game dialogue or baked image title/menu buttons.',
                ]
              : isDirectSceneMode
                ? [
                    'DIRECT SCENE MODE CHECK: Focus on direct-scene in-game dialogue rendering (mojibake, tofu_boxes, text_overflow, error_dialog, and untranslated_dialogue only in post-translate mode).',
                  ]
                : verifyUiLocalization
                  ? [
                      'UI LOCALIZATION CHECK ENABLED: In addition to dialogue rendering, verify that visible Title menu buttons ("title" frame) and Config/Settings screen UI ("config" frame, if present) have been localized into the target language. Grade untranslated UI severity proportionally: use "error" ONLY for primary/structural UI omissions (untranslated main Title buttons or >15-20% of primary Config option labels/controls still Japanese) or visual corruption; use "warning" when primary UI controls are overwhelmingly localized (~85-90%+) and only isolated minor decorative sub-captions, tiny corner/status micro-labels, or dynamic preview/sample text boxes remain untranslated (ignore stylized title logos, pure numbers, standard English decorative headers paired with Chinese labels, and complex character portrait cards).',
                    ]
                  : []),
            'Inspect ONLY the in-game canvas / client area; IGNORE OS non-client chrome (Windows window title bar, window borders, or native Win32 top menu bars if visible).',
            'Check ONLY for in-game localization/rendering defects:',
            '1. "error_dialog" (severity: "error"): engine crash popup or error dialog visible.',
            '2. "mojibake" (severity: "error"): garbled/corrupted characters or half-width katakana gibberish in in-game dialogue or in-game UI (ignore OS window title bar text).',
            ...(!isPreTranslateProbe && !isBootMode
              ? [
                  '3. "untranslated_dialogue" (severity: "error"): applies ONLY to in-game dialogue boxes or interactive choice prompts that clearly still display untranslated Japanese sentences (explicitly IGNORE brand/engine splash logos, copyright/disclaimer/age-rating/trial notice screens, and baked image title/menu buttons).',
                ]
              : []),
            ...(verifyUiLocalization
              ? [
                  '- "untranslated_ui_title" (severity: "error" | "warning"): on the Title screen ("title" frame), use severity "error" ONLY for primary/structural UI omissions where main interactive menu buttons (Start/Continue/Load/Config/Extra/Exit etc.) still display untranslated Japanese text (kanji/kana) instead of the target language, or when buttons/text suffer visual corruption, broken borders, or severe clipping. Use severity "warning" when the main Title menu buttons are overwhelmingly localized (~85-90%+) and only isolated minor decorative sub-captions, tiny corner/status micro-labels, or secondary notices remain untranslated. IGNORE stylized title logos and purely English decorative headers when accompanied by localized Chinese text.',
                  '- "untranslated_ui_config" (severity: "error" | "warning"): on the Config/Settings screen ("config" frame), use severity "error" ONLY for primary/structural UI omissions where >15-20% of primary option labels, tabs, switches, or buttons still display untranslated Japanese text, or when text has visual corruption/broken borders/severe clipping. Use severity "warning" when primary Config controls/options/tabs are overwhelmingly localized (~85-90%+) and only isolated minor decorative sub-captions, tiny corner/status micro-labels, or dynamic preview/sample text boxes (e.g. text-speed / auto-mode / font preview sample sentences) remain untranslated. IGNORE pure numbers (0%/100%), English/key labels (CONFIG/BGM/MUTE/ON/OFF/Space/Ctrl/Esc/F1-F12), and text overlaid on complex illustrated character portrait cards.',
                ]
              : []),
            `${isPreTranslateProbe || isBootMode ? 3 : 4}. "tofu_boxes" (severity: "error"): missing font glyphs shown as empty boxes/squares/question marks/missing-glyph middots ("·"), OR horizontally overlapping/colliding glyphs caused by GDI font fallback metrics mismatch (check carefully in both pre_translate and post_translate modes). IMPORTANT: IGNORE valid CJK fullwidth punctuation and corner brackets (「」「」『』【】[]（）) — never misflag closing brackets like 』 as missing-glyph boxes.`,
            `${isPreTranslateProbe || isBootMode ? 4 : 5}. "text_overflow" (severity: "error" for severe clipping/broken layout/unreadable overlap; "warning" for minor edge tightness): text clipping, broken borders, or overflowing outside the textbox/button.`,
            `${isPreTranslateProbe || isBootMode ? 5 : 6}. "blank_or_black_screen" (severity: "error"): ONLY when all or nearly all captured frames are solid black, solid white, or completely blank/unrendered (game stuck on black screen or failed to render title/dialogue). Do NOT flag a dark/black intro frame OR a gameplay/dialogue scene with a bright/white CG background or fade-in transition as "blank_or_black_screen" when visible UI chrome, textboxes, buttons, or logos are rendered around it.`,
            ctx.sampleTranslations.length
              ? `Sample expected translated lines: ${ctx.sampleTranslations.slice(0, 4).join(' | ')}`
              : '',
            'Reply ONLY with strict JSON: {"defects": [{"severity": "error"|"warning", "kind": "...", "description": "简体中文简短说明", "frame": "<label>"}]}. Return {"defects": []} if no defects.',
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ];

      let loadedCount = 0;
      for (const f of sampledFrames) {
        const img = loadPngImageContent(f.path);
        if (!img) continue;
        contentParts.push({ type: 'text', text: `Frame label: ${f.label} (${path.basename(f.path)})` });
        contentParts.push(img);
        loadedCount++;
      }
      if (loadedCount === 0) {
        return { status: 'skipped', reason: '没有可读的截图文件，跳过视觉检查。', defects: [] };
      }

      const context: Context = {
        systemPrompt:
          'You are a strict visual novel localization QA inspector. Report concrete rendering or localization defects in JSON only; never hallucinate defects when frames look clean.',
        messages: [
          {
            role: 'user',
            content: contentParts,
            timestamp: Date.now(),
          },
        ],
      };

      try {
        const res = await runtime.completeSimple(model, context, { signal });
        if (res.usage) options.onUsage?.(model.provider, model.id, res.usage);
        if (res.stopReason === 'error') {
          const errMsg = res.errorMessage || '视觉模型调用失败';
          return {
            status: 'skipped',
            reason: REFUSAL_RE.test(errMsg)
              ? '视觉审核触发内容审查或模型拒答，已自动降级为 warning（不阻断验收）。'
              : `视觉模型返回错误，已降级跳过：${errMsg}`,
            defects: [],
          };
        }
        const text = extractAssistantText(res);
        // Always parse structured JSON BEFORE testing REFUSAL_RE so defect descriptions containing
        // words like "Explicit mojibake" or "Inappropriate encoding" are never misclassified as refusals.
        const obj = parseLooseJsonObject(text);
        if (obj && Array.isArray(obj.defects)) {
          const defects: SmokeVisionDefect[] = [];
          for (const item of obj.defects) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const desc = typeof rec.description === 'string' ? rec.description.trim() : '';
            if (!desc) continue;
            const kind = typeof rec.kind === 'string' && rec.kind.trim() ? rec.kind.trim() : 'visual_issue';
            const rawSev = typeof rec.severity === 'string' ? rec.severity.trim().toLowerCase() : '';
            const sev: 'error' | 'warning' = rawSev === 'error' ? 'error' : 'warning';
            const frame = typeof rec.frame === 'string' && rec.frame.trim() ? rec.frame.trim() : undefined;
            defects.push({ severity: sev, kind, description: desc, ...(frame ? { frame } : {}) });
          }
          return { status: 'checked', defects };
        }
        if (REFUSAL_RE.test(text)) {
          return {
            status: 'skipped',
            reason: '视觉审核触发内容审查或模型拒答，已自动降级为 warning（不阻断验收）。',
            defects: [],
          };
        }
        return {
          status: 'skipped',
          reason: '视觉模型未返回合法 JSON 报告，已降级跳过。',
          defects: [],
        };
      } catch (err: any) {
        const msg = String(err?.message || err);
        return {
          status: 'skipped',
          reason: REFUSAL_RE.test(msg)
            ? '视觉审核触发内容审查或模型拒答，已自动降级为 warning（不阻断验收）。'
            : `视觉模型调用异常已降级跳过：${msg}`,
          defects: [],
        };
      }
    },
  };
}
