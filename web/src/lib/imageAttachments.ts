import {
  ChatImageAttachment,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  SUPPORTED_IMAGE_MIME_TYPES,
  SupportedImageMimeType,
} from './api.js';

const SAFE_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;

const fileLabel = (file: File) => file.name || '未命名';

const extractDataUrlBase64 = (dataUrl: string): string | null => {
  const commaIdx = dataUrl.indexOf(',');
  return commaIdx === -1 ? null : dataUrl.slice(commaIdx + 1).replace(/\s+/g, '');
};

export function isSupportedImageMimeType(mime: unknown): mime is SupportedImageMimeType {
  if (typeof mime !== 'string') return false;
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  return (SUPPORTED_IMAGE_MIME_TYPES as readonly string[]).includes(base);
}

export function toImageDataUrl(
  img: Pick<ChatImageAttachment, 'mimeType' | 'data'> | null | undefined
): string | null {
  if (!img || typeof img.data !== 'string' || !isSupportedImageMimeType(img.mimeType)) return null;
  const cleanData = img.data.replace(/\s+/g, '');
  if (!cleanData || cleanData.length % 4 !== 0 || !SAFE_BASE64_RE.test(cleanData)) return null;
  return `data:${img.mimeType};base64,${cleanData}`;
}

export function estimateDecodedBase64Bytes(base64: string): number {
  if (!base64) return 0;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

export function extractClipboardImageFiles(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return [];
  const files: File[] = [];
  if (clipboardData.items) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === 'file' && item.type.toLowerCase().startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (files.length === 0 && clipboardData.files) {
    for (const f of Array.from(clipboardData.files)) {
      if (f.type.toLowerCase().startsWith('image/')) files.push(f);
    }
  }
  return files;
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('无法读取图片文件。'));
    reader.onerror = () => reject(reader.error || new Error('读取图片文件失败。'));
    reader.readAsDataURL(blob);
  });
}

async function convertRasterFileToPngDataUrl(
  file: File
): Promise<{ mimeType: SupportedImageMimeType; base64: string }> {
  const name = fileLabel(file);
  const rawUrl = await readBlobAsDataUrl(file);
  if (!rawUrl.includes(',')) throw new Error(`图片「${name}」编码无效。`);
  if (typeof document === 'undefined') throw new Error(`浏览器环境不支持转换图片「${name}」。`);
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error(`无法解析图片「${name}」。`));
    el.src = rawUrl;
  });
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth || img.width || 1;
  canvas.height = img.naturalHeight || img.height || 1;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法初始化画布以转换图片格式。');
  ctx.drawImage(img, 0, 0);
  const base64 = extractDataUrlBase64(canvas.toDataURL('image/png'));
  if (base64 === null) throw new Error(`转换图片「${name}」失败。`);
  return { mimeType: 'image/png', base64 };
}

export async function readImageFilesToAttachments(
  files: Iterable<File>,
  existing: readonly ChatImageAttachment[]
): Promise<{ added: ChatImageAttachment[]; errors: string[] }> {
  const added: ChatImageAttachment[] = [];
  const errors: string[] = [];
  let currentTotalBytes = existing.reduce((sum, img) => sum + estimateDecodedBase64Bytes(img.data), 0);

  for (const file of files) {
    if (existing.length + added.length >= MAX_IMAGES_PER_MESSAGE) {
      errors.push(`每条消息最多添加 ${MAX_IMAGES_PER_MESSAGE} 张图片。`);
      break;
    }

    const name = fileLabel(file);
    const rawMime = (file.type || '').toLowerCase();
    if (!rawMime.startsWith('image/') && !IMAGE_EXT_RE.test(file.name || '')) {
      errors.push(`文件「${name}」不是支持的图片类型。`);
      continue;
    }

    const mappedMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    let resolvedMime: SupportedImageMimeType | null = isSupportedImageMimeType(mappedMime) ? mappedMime : null;

    try {
      let base64: string;
      if (resolvedMime) {
        const extracted = extractDataUrlBase64(await readBlobAsDataUrl(file));
        if (extracted === null) {
          errors.push(`图片「${name}」读取失败。`);
          continue;
        }
        base64 = extracted;
      } else {
        const converted = await convertRasterFileToPngDataUrl(file);
        resolvedMime = converted.mimeType;
        base64 = converted.base64;
      }

      const bytes = estimateDecodedBase64Bytes(base64);
      if (bytes <= 0) {
        errors.push(`图片「${name}」内容为空。`);
        continue;
      }
      if (bytes > MAX_IMAGE_BYTES) {
        errors.push(`图片「${name}」超过 ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB 单张上限。`);
        continue;
      }
      if (currentTotalBytes + bytes > MAX_TOTAL_IMAGE_BYTES) {
        errors.push(`所选图片总大小超过 ${Math.round(MAX_TOTAL_IMAGE_BYTES / (1024 * 1024))} MB 上限。`);
        continue;
      }
      currentTotalBytes += bytes;
      added.push({ mimeType: resolvedMime, data: base64, ...(file.name ? { name: file.name } : {}) });
    } catch (err) {
      errors.push(err instanceof Error ? err.message : `读取图片「${name}」失败。`);
    }
  }

  return { added, errors };
}
