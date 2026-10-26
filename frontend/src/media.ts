// Sending photos and videos at Standard, HD or Original size. Photos are made
// smaller here before uploading (so they also upload faster); videos are
// made smaller by the server after uploading.

export type Quality = "standard" | "hd" | "original";

/** Longest side and JPEG quality for photos. */
const PHOTO: Record<Exclude<Quality, "original">, { side: number; jpeg: number }> = {
  standard: { side: 1600, jpeg: 0.82 },
  hd: { side: 2560, jpeg: 0.9 },
};

export type MediaKind = "photo" | "video" | "other";

/** Photos we can resize (an animated GIF stays as it is), and videos. */
export function mediaKind(file: File): MediaKind {
  if (/^image\/(jpeg|png|webp|heic|heif|avif)$/.test(file.type)) return "photo";
  if (file.type.startsWith("video/")) return "video";
  return "other";
}

/** The photo to upload at this quality: smaller, upright, as JPEG; or the original. */
export async function preparePhoto(file: File, quality: Quality): Promise<File> {
  if (quality === "original") return file;
  const { side, jpeg } = PHOTO[quality];
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return file; // A format this browser cannot draw: send it as it is.
  }
  const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return file;
  // JPEG has no transparency: see-through parts become white.
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", jpeg));
  if (!blob || blob.size >= file.size) return file;
  const stem = file.name.replace(/\.[^.]+$/, "") || "photo";
  return new File([blob], `${stem}.jpg`, { type: "image/jpeg" });
}
