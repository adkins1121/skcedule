// Renders the PNG app icons: the shield with the "kc" monogram. Run: node scripts/make-icons.mjs
// (The small header mark and favicon keep the plain starred shield, where letters would be illegible.)
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright'); // uses the globally installed Playwright
import { readFileSync } from 'node:fs';

const font = readFileSync(new URL('../public/fonts/alfa-slab-one.woff2', import.meta.url)).toString('base64');
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 72" style="display:block;width:100%">
  <path d="M32 2 60 11v25c0 17-11.500 28-28 34C15.500 64 4 53 4 36V11z" fill="#f5b921"/>
  <path d="M32 8.200 54.500 15.400V36c0 13.800-9 23-22.500 28.200C18.500 59 9.500 49.800 9.500 36V15.400z" fill="#0f1e3d"/>
  <text x="32" y="40.500" text-anchor="middle" font-family="Alfa Slab One" font-size="25" letter-spacing="-.6" fill="#f5b921">kc</text>
  <path transform="translate(32 51.500) scale(.62) translate(-32 -52)" d="M32 44l2.600 5.300 5.900.9-4.300 4.100 1 5.800-5.200-2.700-5.200 2.700 1-5.800-4.300-4.100 5.900-.9z" fill="#ffffff"/>
</svg>`;
const page = (size, scale) => `<!doctype html><style>
  @font-face { font-family: "Alfa Slab One"; src: url(data:font/woff2;base64,${font}) format("woff2"); }
  body { margin: 0; width: ${size}px; height: ${size}px; background: #0f1e3d; display: grid; place-items: center; }
</style><body><div style="width:${Math.round(size * scale)}px">${svg}</div></body>`;

const browser = await chromium.launch();
for (const [name, size, scale] of [
  ['icon-192.png', 192, 0.7], ['icon-512.png', 512, 0.7], ['icon-maskable-512.png', 512, 0.52], ['apple-touch-icon.png', 180, 0.7],
]) {
  const p = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  await p.setContent(page(size, scale));
  await p.evaluate(() => document.fonts.load('25px "Alfa Slab One"').then(() => document.fonts.ready));
  await p.screenshot({ path: new URL(`../public/icons/${name}`, import.meta.url).pathname });
  await p.close();
}
await browser.close();
console.log('icons written');
