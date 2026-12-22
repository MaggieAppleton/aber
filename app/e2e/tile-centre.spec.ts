import { test, expect, type Page } from '@playwright/test';

// Measures the painted glyph (alpha bounding box of the rasterised svg), not its layout box, so an icon whose
// artwork is off-centre in its own viewBox shows up.
const measureTiles = (page: Page) => page.evaluate(async () => {
  const out: { where: string; kind: string; size: string; dx: number; dy: number }[] = [];
  for (const tile of document.querySelectorAll<HTMLElement>('.ab-tile')) {
    const svg = tile.querySelector('svg');
    const box = tile.getBoundingClientRect();
    if (!svg || !box.width) continue;
    const s = svg.getBoundingClientRect(), scale = 8;
    const clone = svg.cloneNode(true) as SVGElement;
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('width', String(s.width * scale)); clone.setAttribute('height', String(s.height * scale));
    clone.setAttribute('fill', '#000');
    const img = new Image();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(clone.outerHTML)}`;
    await img.decode();
    const w = Math.round(s.width * scale), h = Math.round(s.height * scale);
    const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d')!; ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    let x0 = w, x1 = -1, y0 = h, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[(y * w + x) * 4 + 3] > 40) { x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1); }
    if (x1 < 0) continue;
    const cx = s.left + (x0 + x1) / 2 / scale, cy = s.top + (y0 + y1) / 2 / scale;
    out.push({
      where: tile.closest('.tf-peek') ? 'peek' : tile.closest('.tw-tc-icon') ? 'tripwire-sentence' : tile.closest('.ab-head, .br-head') ? 'header' : 'list',
      kind: tile.dataset.type ?? '', size: tile.dataset.size ?? '', dx: cx - (box.left + box.width / 2), dy: cy - (box.top + box.height / 2),
    });
  }
  return out;
});

const expectCentred = (tiles: Awaited<ReturnType<typeof measureTiles>>) => {
  expect(tiles.length).toBeGreaterThan(0);
  if (process.env.DUMP) console.log(JSON.stringify(tiles.map(t => [t.where, t.kind, t.size, +t.dx.toFixed(2), +t.dy.toFixed(2)])));
  for (const t of tiles) {
    expect.soft(Math.abs(t.dx), `${t.where} ${t.kind}/${t.size} horizontal offset`).toBeLessThanOrEqual(0.5);
    expect.soft(Math.abs(t.dy), `${t.where} ${t.kind}/${t.size} vertical offset`).toBeLessThanOrEqual(0.5);
  }
};

for (const url of ['/?view=columns&open=theory:t1', '/?view=columns&open=theory:t2', '/?view=columns&open=theory:t3', '/?view=columns&open=theme:th1', '/?view=default&type=briefing', '/?view=default&type=prototype']) {
  test(`glyphs are centred in tiles on ${url}`, async ({ page }) => {
    await page.goto(url);
    await page.locator('.ab-tile').first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    expectCentred(await measureTiles(page));
  });
}

test('glyphs are centred in the hover preview', async ({ page }) => {
  await page.goto('/?view=default&type=theory');
  const row = page.locator('[data-peek^="theory:"]').first();
  await row.hover();
  await page.locator('.tf-peek .tf-pk-trip .ab-tile').waitFor();
  const tiles = (await measureTiles(page)).filter(t => t.where === 'peek');
  expect(tiles.some(t => t.kind === 'tripwire')).toBe(true);
  expectCentred(tiles);
});
