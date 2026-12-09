import * as React from 'react';
import { ChatImageAttachment, MAX_IMAGES_PER_MESSAGE } from '@/lib/api.js';
import {
  extractClipboardImageFiles,
  readImageFilesToAttachments,
} from '@/lib/imageAttachments.js';

export function useImageAttachments(disabled: boolean) {
  const [images, setImages] = React.useState<ChatImageAttachment[]>([]);
  const [imageNotice, setImageNotice] = React.useState<string | null>(null);
  const [isDraggingImage, setIsDraggingImage] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  const appendIncomingImages = React.useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const { added, errors } = await readImageFilesToAttachments(files, images);
      if (added.length > 0) {
        setImages((prev) => [...prev, ...added].slice(0, MAX_IMAGES_PER_MESSAGE));
      }
      setImageNotice(errors.length > 0 ? errors[0] : null);
    },
    [images]
  );

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedImages = extractClipboardImageFiles(e.clipboardData);
    if (pastedImages.length === 0) return;
    const hasPlainText = Boolean(e.clipboardData?.getData('text/plain')?.trim());
    if (!hasPlainText) e.preventDefault();
    void appendIncomingImages(pastedImages);
  };

  const handleDragOver = (e: React.DragEvent<HTMLElement>) => {
    if (disabled) return;
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      setIsDraggingImage(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLElement>) => {
    if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsDraggingImage(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLElement>) => {
    e.preventDefault();
    setIsDraggingImage(false);
    if (disabled) return;
    const dropped = Array.from(e.dataTransfer?.files ?? []).filter(
      (f) => f.type.toLowerCase().startsWith('image/') || /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(f.name)
    );
    if (dropped.length > 0) void appendIncomingImages(dropped);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const chosen = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (chosen.length > 0) void appendIncomingImages(chosen);
  };

  const removeImage = (idx: number) => {
    setImages((prev) => prev.filter((_, i) => i !== idx));
    setImageNotice(null);
  };

  const clearImages = React.useCallback(() => {
    setImages([]);
    setImageNotice(null);
  }, []);

  return {
    images,
    setImages,
    imageNotice,
    isDraggingImage,
    fileInputRef,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    handleFileChange,
    removeImage,
    clearImages,
  };
}
