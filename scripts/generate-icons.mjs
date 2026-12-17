// scripts/generate-icons.mjs — توليد اللوغو والأيقونات من resources/logo-source.jpg
// التشغيل: npm run icons
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'resources', 'logo-source.jpg');
const ICONS_DIR = path.join(ROOT, 'public', 'icons');
const RES_DIR = path.join(ROOT, 'resources');

fs.mkdirSync(ICONS_DIR, { recursive: true });
fs.mkdirSync(RES_DIR, { recursive: true });

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// ============================================================
// 1) قراءة اللوغو الأصلي (خلفية بيضاء) وتحويل الأبيض إلى شفافية
// ============================================================
async function buildLogo() {
  const { data, info } = await sharp(SRC_PATH).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: W, height: H, channels: C } = info;

  const rgba = Buffer.alloc(W * H * 4);
  let minX = W;
  let minY = H;
  let maxX = 0;
  let maxY = 0;

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * C;
      const o = (y * W + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      // مقدار «ابتعاد اللون عن الأبيض»: 0 للأبيض، كبير للألوان الداكنة/البرتقالية
      const d = 255 - Math.min(r, g, b);
      const a = Math.round(clamp01((d - 10) / 18) * 255);

      if (a > 0) {
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = a;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      } else {
        // بكسل شفاف: لون قريب من لون اللوغو لمنع هالة بيضاء عند التصغير
        rgba[o] = 224;
        rgba[o + 1] = 232;
        rgba[o + 2] = 240;
        rgba[o + 3] = 0;
      }
    }
  }

  // إزالة الحواف الفارغة مع هامش صغير
  const pad = 4;
  const left = Math.max(0, minX - pad);
  const top = Math.max(0, minY - pad);
  const width = Math.min(W - left, maxX - minX + 1 + pad * 2);
  const height = Math.min(H - top, maxY - minY + 1 + pad * 2);

  const full = await sharp(rgba, { raw: { width: W, height: H, channels: 4 } })
    .extract({ left, top, width, height })
    .png()
    .toBuffer();

  return { full, left, top, width, height };
}

const logo = await buildLogo();

// اللوغو الكامل (البيت + كلمة ome) بخلفية شفافة
await fs.promises.writeFile(path.join(ROOT, 'public', 'logo.png'), logo.full);
console.log('✓ public/logo.png', `${logo.width}x${logo.height}`);

// رمز البيت فقط (بدون كلمة ome) لأماكن الصغيرة مثل ترويسة التطبيق
// حدود البيت في المصدر تنتهي عند x=500 قبل بداية حرف o مباشرة
const HOUSE_RIGHT = 500;
const markWidth = Math.min(HOUSE_RIGHT - logo.left, logo.width);
const mark = await sharp(logo.full)
  .extract({ left: 0, top: 0, width: markWidth, height: logo.height })
  .png()
  .toBuffer();

await fs.promises.writeFile(path.join(ICONS_DIR, 'logo-mark.png'), mark);
console.log('✓ public/icons/logo-mark.png', `${markWidth}x${logo.height}`);

// ============================================================
// 2) خلفية متدرجة داكنة + وضع اللوغو عليها
// ============================================================
function bgSvg(size, glow = true) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#101b47"/>
        <stop offset="1" stop-color="#060917"/>
      </linearGradient>
      <radialGradient id="glow" cx="50%" cy="45%" r="62%">
        <stop offset="0" stop-color="#4f8cff" stop-opacity=".42"/>
        <stop offset=".55" stop-color="#a855f7" stop-opacity=".16"/>
        <stop offset="1" stop-color="#060917" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <rect width="${size}" height="${size}" fill="url(#bg)"/>
    ${glow ? `<rect width="${size}" height="${size}" fill="url(#glow)"/>` : ''}
  </svg>`;
}

// مربع كامل الخلفية مع اللوغو في الوسط (widthRatio = عرض اللوغو نسبةً لعرض الأيقونة)
async function tileIcon(size, widthRatio) {
  const bg = await sharp(Buffer.from(bgSvg(size))).png().toBuffer();
  const logoWidth = Math.max(1, Math.round(size * widthRatio));
  const logoResized = await sharp(logo.full).resize({ width: logoWidth }).png().toBuffer();
  const meta = await sharp(logoResized).metadata();
  const left = Math.round((size - meta.width) / 2);
  const top = Math.round((size - meta.height) / 2);
  return sharp(bg)
    .composite([{ input: logoResized, left, top }])
    .png()
    .toBuffer();
}

// لوغو شفاف على خلفية شفافة (طبقة أمامية لأيقونة أندرويد التكيفية)
async function transparentIcon(size, widthRatio) {
  const logoWidth = Math.max(1, Math.round(size * widthRatio));
  const logoResized = await sharp(logo.full).resize({ width: logoWidth }).png().toBuffer();
  const meta = await sharp(logoResized).metadata();
  return sharp({
    create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([
      {
        input: logoResized,
        left: Math.round((size - meta.width) / 2),
        top: Math.round((size - meta.height) / 2),
      },
    ])
    .png()
    .toBuffer();
}

async function writePng(buffer, outPath) {
  await fs.promises.writeFile(outPath, buffer);
  console.log('✓', path.relative(ROOT, outPath));
}

// أيقونات PWA
await writePng(await tileIcon(192, 0.84), path.join(ICONS_DIR, 'icon-192.png'));
await writePng(await tileIcon(512, 0.84), path.join(ICONS_DIR, 'icon-512.png'));
await writePng(await tileIcon(180, 0.78), path.join(ICONS_DIR, 'apple-touch-icon.png'));
// maskable: المحتوى داخل الدائرة الآمنة (80% من العرض)
await writePng(await tileIcon(512, 0.7), path.join(ICONS_DIR, 'icon-maskable-512.png'));

// أصول Capacitor / PWABuilder
await writePng(await tileIcon(1024, 0.8), path.join(RES_DIR, 'icon.png'));
await writePng(await transparentIcon(1024, 0.56), path.join(RES_DIR, 'icon-foreground.png'));

// شاشة البداية
{
  const size = 2732;
  const bg = await sharp(Buffer.from(bgSvg(size))).png().toBuffer();
  const logoWidth = 1120;
  const logoResized = await sharp(logo.full).resize({ width: logoWidth }).png().toBuffer();
  const meta = await sharp(logoResized).metadata();
  const splash = await sharp(bg)
    .composite([
      {
        input: logoResized,
        left: Math.round((size - meta.width) / 2),
        top: Math.round((size - meta.height) / 2),
      },
    ])
    .png()
    .toBuffer();
  await writePng(splash, path.join(RES_DIR, 'splash.png'));
}

// أيقونات Android لمشروع Capacitor (إن وُجد)
const resDir = path.join(ROOT, 'android', 'app', 'src', 'main', 'res');
if (fs.existsSync(resDir)) {
  const legacy = [['mdpi', 48], ['hdpi', 72], ['xhdpi', 96], ['xxhdpi', 144], ['xxxhdpi', 192]];
  const adaptive = [['mdpi', 108], ['hdpi', 162], ['xhdpi', 216], ['xxhdpi', 324], ['xxxhdpi', 432]];
  for (const [density, size] of legacy) {
    const dir = path.join(resDir, `mipmap-${density}`);
    if (!fs.existsSync(dir)) continue;
    await writePng(await tileIcon(size, 0.8), path.join(dir, 'ic_launcher.png'));
    await writePng(await tileIcon(size, 0.8), path.join(dir, 'ic_launcher_round.png'));
  }
  for (const [density, size] of adaptive) {
    const dir = path.join(resDir, `mipmap-${density}`);
    if (!fs.existsSync(dir)) continue;
    // طبقة أمامية شفافة داخل المنطقة الآمنة لأيقونة أندرويد التكيفية
    await writePng(await transparentIcon(size, 0.54), path.join(dir, 'ic_launcher_foreground.png'));
  }
  // شاشة البداية
  const drawableDir = path.join(resDir, 'drawable');
  if (fs.existsSync(drawableDir)) {
    await sharp(path.join(RES_DIR, 'splash.png')).resize(1280, 1280).png().toFile(path.join(drawableDir, 'splash.png'));
    console.log('✓ android splash.png');
  }
  const drawableLand = path.join(resDir, 'drawable-land');
  if (fs.existsSync(drawableLand)) {
    await sharp(path.join(RES_DIR, 'splash.png')).resize(1280, 1280).png().toFile(path.join(drawableLand, 'splash.png'));
    console.log('✓ android splash (land)');
  }
}
console.log('تم توليد اللوغو والأيقونات.');
