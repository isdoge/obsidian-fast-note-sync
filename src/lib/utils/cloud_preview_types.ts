/**
 * 云预览受限类型（图片/视频/音频/PDF）的单一来源，供云预览与规则解释器共用。
 * Single source of truth for cloud-preview restricted types, shared by the preview
 * implementation and the rule explainer.
 */
export const CLOUD_PREVIEW_IMAGE_EXTS = [
  ".jpg", ".jpeg", ".png", ".gif", ".bmp", ".svg", ".webp", ".wximage", ".avif", ".heic", ".heif",
];
export const CLOUD_PREVIEW_VIDEO_EXTS = [".mp4", ".webm", ".ogg", ".mov", ".avi"];
export const CLOUD_PREVIEW_AUDIO_EXTS = [".mp3", ".wav", ".ogg", ".m4a", ".flac"];
export const CLOUD_PREVIEW_PDF_EXTS = [".pdf"];

export const isCloudPreviewRestrictedType = function (ext: string): boolean {
  const e = ext.toLowerCase();
  return (
    CLOUD_PREVIEW_IMAGE_EXTS.includes(e) ||
    CLOUD_PREVIEW_VIDEO_EXTS.includes(e) ||
    CLOUD_PREVIEW_AUDIO_EXTS.includes(e) ||
    CLOUD_PREVIEW_PDF_EXTS.includes(e)
  );
};
