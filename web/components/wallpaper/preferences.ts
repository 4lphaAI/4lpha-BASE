export const wallpapers = [
  'rainy-garage', 'sunlit-reading', 'after-art-class', 'violet-signal', 'under-steel-skies',
  'sigma-standoff', 'trading-desk', 'phone-check', 'candle-climb', 'on-fire',
] as const;

export type Choice = 'default' | 'custom' | typeof wallpapers[number];
export type WallpaperSetting = { choice: Choice; custom: string | null };
export const original: WallpaperSetting = { choice: 'default', custom: null };
export const storageKey = '4lpha.wallpaper.v1';

export function readSetting(value: string | null): WallpaperSetting {
  if (!value) return original;
  try {
    const saved = JSON.parse(value);
    const custom = typeof saved?.custom === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(saved.custom) ? saved.custom : null;
    const choice = wallpapers.includes(saved?.choice) || (saved?.choice === 'custom' && custom) ? saved.choice : 'default';
    return {choice, custom};
  } catch { return original; }
}

export function imageFor({choice, custom}: WallpaperSetting) {
  if (choice === 'default') return null;
  return choice === 'custom' ? custom : '/design/wallpapers/' + choice + '.webp';
}

export async function prepareUpload(file: File): Promise<string> {
  if (!['image/jpeg','image/png','image/webp','image/avif'].includes(file.type)) throw Error('Choose a JPG, PNG, WebP or AVIF image.');
  if (file.size > 20 * 1024 * 1024) throw Error('Choose an image under 20 MB.');
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode().catch(() => { throw Error('This image could not be opened.'); });
    if (img.naturalWidth < 1280 || img.naturalHeight < 720) throw Error('Choose an image at least 1280 × 720.');
    const scale = Math.min(1, 1920 / img.naturalWidth, 1920 / img.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw Error('Image preview is unavailable.');
    ctx.fillStyle = '#15191d';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.83);
  } finally { URL.revokeObjectURL(url); }
}
