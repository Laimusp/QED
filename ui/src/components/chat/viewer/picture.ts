/** Small transparency probe. Canvas backing stores must be explicitly released on iOS. */
export function hasTransparency(image: HTMLImageElement): boolean {
  const canvas = document.createElement('canvas');
  try {
    canvas.width = canvas.height = 48;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(image, 0, 0, 48, 48);
    const pixels = ctx.getImageData(0, 0, 48, 48).data;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] < 255) return true;
    return false;
  } catch {
    return false;
  } finally {
    canvas.width = canvas.height = 0;
  }
}

async function png(image: HTMLImageElement): Promise<Blob> {
  const canvas = document.createElement('canvas');
  try {
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error();
    ctx.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error())), 'image/png');
    });
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export async function copyPicture(image: HTMLImageElement): Promise<boolean> {
  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') return false;
    // Safari requires write() in the user gesture, before the asynchronous PNG encoding finishes.
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png(image) })]);
    return true;
  } catch {
    return false;
  }
}
