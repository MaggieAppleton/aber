import { expect, test, type Page } from '@playwright/test';

// The alignment rule (design/grammar/RULES.md): two left edges only. The back arrow's glyph sits on the big title tile's left edge;
// everything below the title (counts, divider, section labels, dates, prose, cards, chips, row text) sits on the title's left edge.
const pages: [string, string][] = [
  ['theme', 'cost'], ['theory', 'd1'], ['theory', 't1'], ['signal', 's1'], ['dump', 'D1'], ['prototype', 'p1'], ['theme', 'funding'],
];
const sizes = [{ name: 'desktop', width: 1360, height: 820 }, { name: 'narrow', width: 390, height: 844 }];

type Edges = { icon: number; back: number | null; title: number; others: { what: string; left: number }[] };

const measure = (page: Page) => page.evaluate((): Edges => {
  const main = (document.querySelector('.tf-main .ab-full') ?? document.querySelector('.ab-full')) as HTMLElement;
  const textLeft = (el: Element) => {
    const range = document.createRange();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: n => n.textContent!.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT });
    const node = walker.nextNode();
    if (!node) return el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft);
    range.selectNodeContents(node);
    return range.getClientRects()[0].left;
  };
  const box = (el: Element) => el.getBoundingClientRect().left;
  const icon = main.querySelector('.ab-head > .ab-tile')!;
  const glyph = document.querySelector('.tf-main .tf-back svg, .ab-full .tf-back svg, .ab-top .pn-back svg');
  const others: Edges['others'] = [];
  // Wrapped cards and chips start further right on later columns; the leftmost one is the one that sits on the edge.
  const add = (what: string, selector: string, measureFn: (el: Element) => number) => {
    const lefts = [...main.querySelectorAll(selector)].filter(el => el.getBoundingClientRect().width).map(measureFn);
    if (lefts.length) others.push({ what, left: Math.min(...lefts) });
  };
  add('counts row', '.ab-keyline > :first-child', box);
  add('divider', '.ab-div', box);
  add('section label', '.ab-sh > span:first-child', box);
  add('date label', '.pn-feed-date', box);
  add('prose', '.pn-doc > .pn-body, .tf-prose', textLeft);
  add('well', '.tf-well', box);
  add('card', '.pn-deck > .pn-tile', box);
  add('chip', '.pn-chip', box);
  add('tripwire line', '.tw-tc-lead', textLeft);
  add('row text', '.ab-rel .ab-nm, .pn-sig .ab-nm, .pn-feed-text', textLeft);
  return { icon: box(icon), back: glyph ? box(glyph) : null, title: textLeft(main.querySelector('.ab-head .pn-title')!), others };
});

for (const size of sizes) {
  test(`detail panes keep two left edges: ${size.name}`, async ({ page }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    let checked = 0;
    for (const [type, item] of pages) {
      await page.goto(`/?view=default&type=${type}&item=${item}`);
      // The public snapshot has no dumps and a subset of the data.
      if (process.env.ALIGN_PUBLIC && !await page.locator('.ab-head .pn-title').first().waitFor({ timeout: 3000 }).then(() => true, () => false)) continue;
      await expect(page.locator('.ab-head .pn-title').first(), `${type}:${item} renders`).toBeVisible();
      await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished)));
      const edges = await measure(page);
      checked++;
      const where = `${type}:${item} (${size.name})`;
      expect(Math.abs(edges.title - edges.icon - 44), `${where}: title is the icon edge + 44`).toBeLessThanOrEqual(1);
      if (edges.back != null) expect(Math.abs(edges.back - edges.icon), `${where}: back glyph on the icon edge`).toBeLessThanOrEqual(1);
      for (const o of edges.others) expect(Math.abs(o.left - edges.title), `${where}: ${o.what} on the title edge`).toBeLessThanOrEqual(1);
    }
    expect(checked).toBeGreaterThanOrEqual(5);
  });
}

test('back arrow sits on the icon edge after drilling in, on desktop', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await page.goto('/?view=default&type=theme&item=cost');
  await page.locator('.pn-deck > .pn-tile').first().click();
  await page.locator('.tf-pk-foot').getByRole('button', { name: /^Open/ }).click();
  await expect(page.locator('.tf-back')).toBeVisible();
  const edges = await measure(page);
  expect(edges.back).not.toBeNull();
  expect(Math.abs(edges.back! - edges.icon)).toBeLessThanOrEqual(1);
});

test('theory cards are never clipped or masked, so the hairline is whole on every side', async ({ page }) => {
  for (const size of sizes) {
    await page.setViewportSize({ width: size.width, height: size.height });
    await page.goto('/?view=default&type=theme&item=cost');
    await expect(page.locator('.pn-deck > .pn-tile').first()).toBeVisible();
    await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished)));   // the narrow pane slides in
    const problems = await page.evaluate(() => {
      const found: string[] = [];
      document.querySelectorAll('.ab-full .pn-deck > .pn-tile:not([data-draft])').forEach((card, i) => {
        const r = card.getBoundingClientRect();
        for (let el = card.parentElement; el && el !== document.documentElement; el = el.parentElement) {
          const s = getComputedStyle(el), b = el.getBoundingClientRect();
          if (s.maskImage !== 'none' || s.webkitMaskImage !== 'none' && s.webkitMaskImage !== '') found.push(`card ${i}: ${el.className} masks it`);
          const clips = [s.overflowX, s.overflowY].some(v => v !== 'visible');
          if (clips && (r.left - 1 < b.left || r.top - 1 < b.top || r.right + 1 > b.right || r.bottom + 1 > b.bottom)) found.push(`card ${i}: ${el.className} clips the hairline`);
        }
      });
      return found;
    });
    expect(problems, size.name).toEqual([]);
  }
});

for (const size of sizes) {
  test(`Briefing keeps the same two edges: ${size.name}`, async ({ page }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    await page.goto('/?view=default&type=briefing');
    await expect(page.locator('.br-title-text')).toBeVisible();
    const edges = await page.evaluate(() => {
      const textLeft = (el: Element) => { const r = document.createRange(); r.selectNodeContents(el); return r.getClientRects()[0].left; };
      const lefts = (selector: string, fn: (el: Element) => number) => [...document.querySelectorAll(selector)].filter(el => el.getBoundingClientRect().width).map(fn);
      const box = (el: Element) => el.getBoundingClientRect().left;
      return {
        icon: box(document.querySelector('.br-head > .ab-tile')!), title: textLeft(document.querySelector('.br-title-text')!),
        others: {
          'group name': lefts('.br-group-name', box), 'left count': lefts('.br-left', box), 'row text': lefts('.br-ch-subject .ab-nm', textLeft),
          'tripwire words': lefts('.br-ch-tripwire p', textLeft), 'cards': lefts('.br-row', box),
        } as Record<string, number[]>,
      };
    });
    expect(Math.abs(edges.title - edges.icon - 44)).toBeLessThanOrEqual(1);
    for (const [what, list] of Object.entries(edges.others)) for (const left of list) expect(Math.abs(left - edges.title), `${what} on the title edge`).toBeLessThanOrEqual(1);
  });
}
