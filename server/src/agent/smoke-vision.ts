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

  const invokeVision = async (
    context: Context,
    signal: AbortSignal | undefined,
    messages: {
      noRuntime: string;
      refusal: string;
      apiErrorPrefix: string;
      throwPrefix: string;
    }
  ): Promise<{ ok: true; text: string } | { ok: false; skippedReason: string }> => {
    const runtime = options.getModelRuntime();
    if (!runtime) return { ok: false, skippedReason: messages.noRuntime };
    const resolved = resolveVisionModel();
    if (!resolved.model) return { ok: false, skippedReason: resolved.skipReason || messages.noRuntime };
    const model = resolved.model;
    try {
      const res = await runtime.completeSimple(model, context, { signal });
      if (res.usage) options.onUsage?.(model.provider, model.id, res.usage);
      if (res.stopReason === 'error') {
        const errMsg = res.errorMessage || '视觉模型调用失败';
        return { ok: false, skippedReason: REFUSAL_RE.test(errMsg) ? messages.refusal : `${messages.apiErrorPrefix}${errMsg}` };
      }
      return { ok: true, text: extractAssistantText(res) };
    } catch (err: any) {
      const msg = String(err?.message || err);
      return { ok: false, skippedReason: REFUSAL_RE.test(msg) ? messages.refusal : `${messages.throwPrefix}${msg}` };
    }
  };

  return {
    async locateConfigButton(framePath, signal) {
      if (!options.getModelRuntime()) {
        return { found: false, skippedReason: '当前会话无可用模型运行时，跳过设置（Config）按钮识别。' };
      }
      const resolved = resolveVisionModel();
      if (!resolved.model) return { found: false, skippedReason: resolved.skipReason };
      const img = loadPngImageContent(framePath);
      if (!img) return { found: false, skippedReason: '标题截图不可读，跳过设置（Config）按钮识别。' };

      const context: Context = {
        systemPrompt:
          '你负责查看视觉小说标题画面截图，定位设置菜单按钮（Settings / Config / Options / CONFIG / 環境設定 / コンフィグ / 设置 / 环境设置）。如果当前是标题菜单且可见 Config/设置按钮，返回 {"found": true, "screenType": "title", "xNorm": number, "yNorm": number, "label": string}，其中 xNorm 与 yNorm 为按钮中心归一化坐标 [0.05..0.95]。否则返回 {"found": false, "screenType": "splash"|"title"|"dialogue"}。仅回复单个 JSON 对象。',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: '请在这张视觉小说标题画面截图中定位设置按钮（Config / Settings / Options / CONFIG / 環境設定 / コンフィグ / 设置 / 环境设置）。仅返回 JSON：{"found": true, "screenType": "title", "xNorm": number, "yNorm": number, "label": string} 或 {"found": false, "screenType": "splash"|"title"|"dialogue"}。',
              },
              img,
            ],
            timestamp: Date.now(),
          },
        ],
      };

      const call = await invokeVision(context, signal, {
        noRuntime: '当前会话无可用模型运行时，跳过设置（Config）按钮识别。',
        refusal: '设置按钮识别触发内容审查/拒答，已降级跳过。',
        apiErrorPrefix: '设置按钮识别失败已降级：',
        throwPrefix: '设置按钮识别异常已降级：',
      });
      if (!call.ok) return { found: false, skippedReason: call.skippedReason };

      const obj = parseLooseJsonObject(call.text);
      if (obj && typeof obj.found === 'boolean') {
        const rawScreenType = typeof obj.screenType === 'string' ? obj.screenType.trim().toLowerCase() : '';
        const screenType: 'splash' | 'title' | 'dialogue' | undefined =
          rawScreenType === 'splash' || rawScreenType === 'title' || rawScreenType === 'dialogue'
            ? rawScreenType
            : undefined;
        if (obj.found !== true) return { found: false, ...(screenType ? { screenType } : {}) };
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
      if (REFUSAL_RE.test(call.text)) {
        return { found: false, skippedReason: '设置按钮识别触发模型拒答，已降级跳过。' };
      }
      return { found: false };
    },

    async inspectFrames(frames, ctx, signal) {
      const noRuntimeReason =
        '当前会话无可用模型运行时，已跳过视觉检查（可在 smoke.json 或 [vn.smoke] 配置 visionModel）。';
      if (!options.getModelRuntime()) {
        return { status: 'skipped', reason: noRuntimeReason, defects: [] };
      }
      const resolved = resolveVisionModel();
      if (!resolved.model) {
        return { status: 'skipped', reason: resolved.skipReason, defects: [] };
      }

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
            `请检查以下 ${sampledFrames.length} 张视觉小说补丁冒烟测试截图（目标语言：${ctx.targetLang}，smokeMode：${smokeMode}${verifyUiLocalization ? '，verifyUiLocalization: true' : ''}）。`,
            ...(frames.length > sampledFrames.length
              ? [
                  `抽样说明：共捕获 ${frames.length} 帧，当前均匀抽样展示 ${sampledFrames.length} 帧（已保留首帧与末帧）。`,
                ]
              : []),
            ...(isPreTranslateProbe
              ? [
                  '注意：本次为翻译前冒烟探针（pre_translate：仅修改了少量目标行用于验证引擎加载/回包/编码/字体）。画面中仍残留未翻译的原始日文对白属于正常预期，不是缺陷。',
                ]
              : []),
            ...(isBootMode
              ? [
                  verifyUiLocalization
                    ? '启动 + UI 汉化检查（boot）：核验启动健康度（无崩溃弹窗、未卡死在黑屏），并核验标题菜单按钮（"title" 帧）以及设置界面标签/选项卡/按钮（"config" 帧，若存在）均已本地化为目标语言，且无乱码（mojibake）、豆腐块（tofu_boxes）、文字裁切、排版重叠/错乱、透明抠图破损，或汉化按钮文字周围残留未擦净的原边框/描边碎屑。按比例分级未翻译 UI 的严重程度：仅对主要/结构性 UI 遗漏（主标题菜单按钮未翻、超过 >15-20% 的主要设置项标签/控件仍为日文，或存在视觉损坏/乱码/豆腐块/抠图边框碎屑/文字裁切）标为 "error"；当主要 UI 控件/选项已绝大多数汉化（~85-90%+），仅零星次要装饰副标题、微小角落/状态微标签或动态预览/示例文本框（如文字速度/自动播放/字体预览示例句）未翻译时，标为 "warning"。切勿误报艺术/手绘标题 Logo、纯数字（0%/100%）、已有中文配对的标准英文装饰标题（如 START + 开始游戏、CONFIG、BGM、MUTE、ON/OFF、Space/Ctrl/Esc/F1-F12）或叠画在复杂角色立绘卡上的文字。'
                    : '启动模式检查（boot）：聚焦启动健康度与主标题画面渲染——确认真实渲染出标题/启动画面（无崩溃弹窗、未卡死在黑屏），并检查可见标题/UI 文本是否存在 mojibake、tofu_boxes 或 text_overflow。切勿因缺少局内对白或图片写死的标题/菜单按钮而报错。',
                ]
              : isDirectSceneMode
                ? [
                    isPreTranslateProbe
                      ? '直达正片模式检查（direct_scene，翻译前探针）：聚焦局内正片对白渲染质量（mojibake、tofu_boxes、text_overflow、error_dialog）。同时必须确认至少有一帧提交的对白截图清晰渲染出了目标语言译文（若全部对白帧仍 100% 显示未翻译原版日文、完全看不到中文探针译文，须报告 kind 为 "visual_issue"、severity 为 "error"）。'
                      : '直达正片模式检查（direct_scene）：聚焦局内正片对白渲染质量（mojibake、tofu_boxes、text_overflow、error_dialog 以及 untranslated_dialogue）。',
                  ]
                : verifyUiLocalization
                  ? [
                      '已开启 UI 汉化检查：除对白渲染外，还须核验可见标题菜单按钮（"title" 帧）与设置界面 UI（"config" 帧，若存在）已本地化为目标语言。按比例分级未翻译 UI 严重程度：仅对主要/结构性 UI 遗漏（主标题按钮未翻或超过 >15-20% 的主要设置项标签/控件仍为日文）或视觉损坏标为 "error"；当主要 UI 控件已绝大多数汉化（~85-90%+），仅零星次要装饰副标题、微小角落/状态微标签或动态预览/示例文本框未翻译时标为 "warning"（忽略艺术标题 Logo、纯数字、带中文配对的标准英文装饰标题及复杂角色立绘卡）。',
                    ]
                  : []),
            '仅检查游戏内画布/客户区画面；忽略操作系统非客户区边框装饰（若截图中可见 Windows 窗口标题栏、窗口边框或原生 Win32 顶部菜单栏，一律忽略）。',
            '仅排查以下局内本地化/渲染缺陷：',
            '1. "error_dialog" (severity: "error")：画面中出现引擎崩溃弹窗或错误对话框。',
            '2. "mojibake" (severity: "error")：局内对白或局内 UI 出现乱码/损坏字符或半角片假名胡乱拼接（忽略操作系统窗口标题栏文字）。',
            ...(!isPreTranslateProbe && !isBootMode
              ? [
                  '3. "untranslated_dialogue" (severity: "error")：仅适用于局内对白框或交互选项明显仍显示未翻译日文句子的情况（明确忽略品牌/引擎启动 Logo、版权/免责/年龄分级/体验版提示画面及图片写死的标题/菜单按钮）。',
                ]
              : []),
            ...(verifyUiLocalization
              ? [
                  '- "untranslated_ui_title" (severity: "error" | "warning")：针对标题画面（"title" 帧），仅在主要/结构性 UI 遗漏——主交互菜单按钮（开始/继续/读档/设置/特典/退出等）仍显示未翻译日文（汉字/假名）而非目标语言，或按钮/文字出现视觉损坏、抠图边框碎屑（汉化文字周围残留未擦净的黑白描边碎片）或严重裁切时使用 severity "error"。当主标题菜单按钮已绝大多数汉化（~85-90%+），仅零星次要装饰副标题、微小角落/状态微标签或次级提示未翻译时，使用 severity "warning"。忽略艺术标题 Logo 及已配对中文译文的纯英文装饰标题。',
                  '- "untranslated_ui_config" (severity: "error" | "warning")：针对设置画面（"config" 帧），仅在主要/结构性 UI 遗漏——超过 >15-20% 的主要选项标签、选项卡、开关或按钮仍显示未翻译日文，或文字存在视觉损坏、抠图边框碎屑或严重裁切时使用 severity "error"。当主要设置控件/选项/选项卡已绝大多数汉化（~85-90%+），仅零星次要装饰副标题、微小角落/状态微标签或动态预览/示例文本框（如文字速度/自动播放/字体预览示例句）未翻译时，使用 severity "warning"。忽略纯数字（0%/100%）、英文/按键标签（CONFIG/BGM/MUTE/ON/OFF/Space/Ctrl/Esc/F1-F12）以及叠画在复杂插画角色立绘卡上的文字。',
                ]
              : []),
            `${isPreTranslateProbe || isBootMode ? 3 : 4}. "tofu_boxes" (severity: "error")：缺字导致显示空白方块/方框/问号/缺字中点（"·"），或因字体度量失配造成字形横向重叠/挤压，或部分汉字右侧出现异常超宽字距/明显多余空白断层（如 CFF/hmtx 字宽异常，在 pre_translate 与 post_translate 模式下均需仔细核查）。重要：忽略合法的 CJK 全角标点与直角引号（「」「」『』【】[]（））——绝不可把 』 等右引号误判为缺字方块。`,
            `${isPreTranslateProbe || isBootMode ? 4 : 5}. "text_overflow" (严重裁切/排版破损/抠图边框碎屑/不可读重叠标为 severity: "error"；轻微边缘偏紧标为 "warning")：文字裁切、边框破损、汉化 UI 按钮周围残留未擦净的原字形/描边碎片，或文字溢出文本框/按钮边界。`,
            `${isPreTranslateProbe || isBootMode ? 5 : 6}. "blank_or_black_screen" (severity: "error")：仅当全部或几乎全部捕获帧均为纯黑、纯白或完全空白/未渲染（游戏卡死黑屏或未能渲染出标题/对白画面）时触发。若画面周围已清晰渲染出可见 UI 边框、文本框、按钮或 Logo，绝不可把深色/黑色过场帧或亮白 CG 背景/淡入过渡的对白场景误报为 "blank_or_black_screen"。`,
            ctx.sampleTranslations.length
              ? `预期译文示例行：${ctx.sampleTranslations.slice(0, 4).join(' | ')}`
              : '',
            '仅回复严格 JSON：{"defects": [{"severity": "error"|"warning", "kind": "...", "description": "简体中文简短说明", "frame": "<label>"}]}。无缺陷时返回 {"defects": []}。',
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ];

      let loadedCount = 0;
      for (const f of sampledFrames) {
        const img = loadPngImageContent(f.path);
        if (!img) continue;
        contentParts.push({ type: 'text', text: `截图帧标签：${f.label}（${path.basename(f.path)}）` });
        contentParts.push(img);
        loadedCount++;
      }
      if (loadedCount === 0) {
        return { status: 'skipped', reason: '没有可读的截图文件，跳过视觉检查。', defects: [] };
      }

      const context: Context = {
        systemPrompt:
          '你是一名严格的视觉小说本地化视觉 QA 检查员。仅以 JSON 报告确凿的渲染或本地化缺陷；当截图画面干净正常时，绝不凭空编造缺陷。',
        messages: [
          {
            role: 'user',
            content: contentParts,
            timestamp: Date.now(),
          },
        ],
      };

      const refusalReason = '视觉审核触发内容审查或模型拒答，已自动降级为 warning（不阻断验收）。';
      const call = await invokeVision(context, signal, {
        noRuntime: noRuntimeReason,
        refusal: refusalReason,
        apiErrorPrefix: '视觉模型返回错误，已降级跳过：',
        throwPrefix: '视觉模型调用异常已降级跳过：',
      });
      if (!call.ok) return { status: 'skipped', reason: call.skippedReason, defects: [] };

      // Always parse structured JSON BEFORE testing REFUSAL_RE so defect descriptions containing
      // words like "Explicit mojibake" or "Inappropriate encoding" are never misclassified as refusals.
      const obj = parseLooseJsonObject(call.text);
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
      return {
        status: 'skipped',
        reason: REFUSAL_RE.test(call.text) ? refusalReason : '视觉模型未返回合法 JSON 报告，已降级跳过。',
        defects: [],
      };
    },
  };
}
