/**
 * Headless browser smoke test.
 * Serves the production build with `vite preview`, then drives the real page
 * with Chromium: clicks every explorer control, checks computed figures,
 * tabs, the calculator, mobile overflow and the 404.
 *
 * Usage: node scripts/smoke.mjs [base]   (base defaults to "/")
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

const BASE = (process.argv[2] ?? '/').replace(/\/?$/, '/');
const PORT = 4173;
const PAGE_URL = `http://localhost:${PORT}${BASE}`;

let passed = 0;
function check(name, ok, extra = '') {
  if (ok) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    console.error(`FAIL  ${name} ${extra}`);
    process.exitCode = 1;
  }
}

// -- start preview server ----------------------------------------------------
const viteBin = new URL('../node_modules/vite/bin/vite.js', import.meta.url).pathname;
const server = spawn(
  process.execPath,
  [viteBin, 'preview', '--port', String(PORT), '--strictPort', `--base=${BASE}`],
  {
    cwd: new URL('..', import.meta.url).pathname,
    stdio: 'pipe',
    env: { ...process.env, BASE_PATH: BASE },
  },
);
server.stderr.on('data', (d) => {
  const s = String(d);
  process.stderr.write(`[server] ${s}`);
  if (s.includes('already in use')) {
    server.kill();
    console.error('Port 4173 is busy. Kill the stray preview server and retry.');
    process.exit(1);
  }
});

let serverReady = false;
server.stdout.on('data', (d) => {
  if (String(d).includes('localhost')) serverReady = true;
});

const deadline = Date.now() + 15000;
while (!serverReady && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 150));
}
if (!serverReady) {
  console.error('preview server did not start');
  server.kill();
  process.exit(1);
}

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/usr/bin/chromium',
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
});

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    // Resource-load 404s (e.g. a browser's automatic /favicon.ico probe) are
    // environmental; real JS failures surface as pageerror or other console errors.
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) {
      errors.push(m.text());
    }
  });

  // -- load -------------------------------------------------------------------
  const resp = await page.goto(PAGE_URL, { waitUntil: 'networkidle0' });
  check('page loads 200', resp.status() === 200, `(got ${resp.status()})`);
  const title = await page.title();
  check('title is the page title', title === 'PCIe Speed Explorer: Understand Every Lane', title);
  check('no JS errors on load', errors.length === 0, JSON.stringify(errors));
  const rawHtml = await (await fetch(PAGE_URL)).text();
  check(
    'initial HTML contains rendered content (prerendered at build)',
    rawHtml.includes('id="explorer"') && rawHtml.includes('Last updated:'),
  );

  for (const id of ['explorer', 'compare', 'examples', 'glossary', 'sources']) {
    check(`section #${id} exists`, Boolean(await page.$(`#${id}`)));
  }

  const clickRadio = (name, value) =>
    page.click(`input[type="radio"][name="${name}"][value="${value}"]`);

  // -- explorer: defaults (A: Gen 4 ×16) ----------------------------------------
  check(
    'default A one-way shows 31.51 GB/s',
    (await page.$eval(
      '#explorer .link-panel[data-link="a"] .metric-hero .metric-value .num',
      (n) => n.textContent,
    )) === '31.51',
  );
  check(
    'default A bidirectional shows 63.02 GB/s',
    (await page.$eval(
      '#explorer .link-panel[data-link="a"] .metric-bidir .metric-value .num',
      (n) => n.textContent,
    )) === '63.02',
  );

  // -- explorer: click Gen 5, ×4 on A -------------------------------------------
  await clickRadio('gen-a', '5');
  await clickRadio('lanes-a', '4');
  await page.waitForFunction(
    () =>
      document.querySelector('#explorer .link-panel[data-link="a"] .metric-hero .metric-value .num')
        ?.textContent === '15.75',
  );
  check('A Gen 5 ×4 one-way updates to 15.75 GB/s immediately', true);
  check(
    'A Gen 5 ×4 one-way in Gbps is 126 Gbps',
    (
      await page.$eval(
        '#explorer .link-panel[data-link="a"] .metric-hero .metric-sub',
        (n) => n.textContent,
      )
    ).includes('126 Gbps'),
  );

  // -- comparison strip: A (15.75) vs B (Gen 3 ×4 = 3.938) = 4× ------------------
  const strip = await page.$eval('.compare-strip', (n) => n.textContent);
  check('compare strip shows A is 4× B', strip.includes('A is 4× B'), strip);
  check(
    'compare strip keeps one-way basis visible',
    strip.includes('one-way') && strip.includes('Basis'),
  );

  // -- explorer: swap A/B ---------------------------------------------------------
  await page.click('.swap-btn');
  await page.waitForFunction(
    () =>
      document.querySelector('#explorer .link-panel[data-link="a"] .metric-hero .metric-value .num')
        ?.textContent === '3.938',
  );
  check('swap: A now shows Gen 3 x4 = 3.938 GB/s', true);
  const strip2 = await page.$eval('.compare-strip', (n) => n.textContent);
  check('swap: strip now shows B is 4x A', strip2.includes('B is 4× A'), strip2);

  // -- protocol overhead slider -------------------------------------------------------
  const setOverhead = (v) =>
    page.evaluate((value) => {
      const r = document.querySelector('#overhead-range');
      r.value = String(value);
      r.dispatchEvent(new Event('input', { bubbles: true }));
    }, v);
  await setOverhead(20);
  await page.waitForFunction(
    () =>
      document.querySelector('#explorer .link-panel[data-link="a"] .metric-hero .metric-value .num')
        ?.textContent === '3.151',
  );
  check('overhead 20%: A shows 3.151 GB/s (3.938 spec × 0.8)', true);
  check(
    'overhead note cites spec framing overheads',
    (await page.$eval('.overhead-note', (n) => n.textContent)).includes('39 B per frame'),
  );
  await page.click('.preset-btn[data-value="35"]');
  await page.waitForFunction(
    () =>
      document.querySelector('#explorer .link-panel[data-link="a"] .metric-hero .metric-value .num')
        ?.textContent === '2.56',
  );
  check('preset 35%: A shows 2.56 GB/s (3.938 × 0.65)', true);
  check(
    'preset button shows active state',
    await page.$eval('.preset-btn[data-value="35"]', (b) => b.classList.contains('active')),
  );
  await setOverhead(0);
  await page.waitForFunction(
    () =>
      document.querySelector('#explorer .link-panel[data-link="a"] .metric-hero .metric-value .num')
        ?.textContent === '3.938',
  );

  // -- explorer: Gen 7 ×16 = 256 GB/s one-way / 512 bidirectional ----------------
  await clickRadio('gen-a', '7');
  await clickRadio('lanes-a', '16');
  await page.waitForFunction(
    () =>
      document.querySelector('#explorer .link-panel[data-link="a"] .metric-hero .metric-value .num')
        ?.textContent === '256',
  );
  check('A Gen 7 ×16 one-way = 256 GB/s', true);
  check(
    'A Gen 7 ×16 bidirectional = 512 GB/s',
    (await page.$eval(
      '#explorer .link-panel[data-link="a"] .metric-bidir .metric-value .num',
      (n) => n.textContent,
    )) === '512',
  );

  // -- hero family chips ------------------------------------------------------------
  check(
    'hero has 6 family chips, each with an SVG icon',
    (await page.$$eval('.hero-chip', (c) => c.length)) === 6 &&
      (await page.$$eval('.hero-chip svg', (s) => s.length)) === 6,
  );
  check(
    'RAM chip shows its standard count',
    (await page.$eval('.chip-memory .chip-count', (n) => n.textContent)) === '12',
  );
  await page.click('.chip-memory');
  await new Promise((r) => setTimeout(r, 150));
  check(
    'hero chip selects the Memory tab',
    (await page.$eval('#tab-memory', (b) => b.getAttribute('aria-selected'))) === 'true',
  );
  await page.evaluate(() => document.querySelector('#tab-all')?.click());
  await new Promise((r) => setTimeout(r, 150));
  check(
    'hero shows last updated date',
    (await page.$eval('.hero-updated', (n) => n.textContent)) === 'Last updated: 24 November 2026',
  );
  check(
    'explorer radios mark Gen 6/7 as future (both panels)',
    await page.$$eval(
      '.seg-group label',
      (ls) => ls.filter((l) => l.textContent.trim().endsWith('(future)')).length === 4,
    ),
  );

  // -- comparison tabs --------------------------------------------------------------
  const clickTab = (label) =>
    page.evaluate((l) => {
      [...document.querySelectorAll('[role="tab"]')]
        .find((t) => t.querySelector('.tab-label')?.textContent.trim() === l)
        ?.click();
    }, label);

  const rowCount = () => page.$$eval('.chart-row', (r) => r.length);
  const tableCount = () => page.$$eval('.data-table tbody tr', (r) => r.length);

  check(
    'default tab "All" chart has 50 rows',
    (await rowCount()) === 50,
    `got ${await rowCount()}`,
  );
  check('"All" table has 50 rows', (await tableCount()) === 50, `got ${await tableCount()}`);
  check(
    'result count shows all standards',
    (await page.$eval('.result-count', (n) => n.textContent)) === '50 standards shown',
  );
  check(
    'table sources are real links',
    await page.$$eval('.src-link', (a) => a.every((x) => x.href.startsWith('http'))),
  );

  await clickTab('USB');
  check('USB tab: 8 chart rows', (await rowCount()) === 8, `got ${await rowCount()}`);
  check('USB tab: table has 8 rows', (await tableCount()) === 8);
  check('USB family note present', (await page.$('.note-usb')) !== null);

  await clickTab('Wi-Fi');
  check('Wi-Fi tab: 6 chart rows', (await rowCount()) === 6, `got ${await rowCount()}`);
  const wifiText = await page.$eval('.tab-panel', (n) => n.textContent);
  check('Wi-Fi 2×2 client example present (≈ 5.8 Gbps)', wifiText.includes('5.8 Gbps'));
  check('Wi-Fi shared-medium caveat present', wifiText.includes('shared'));

  await clickTab('Ethernet');
  check(
    'Ethernet tab: 13 ratified rows (no 1.6T)',
    (await rowCount()) === 13,
    `got ${await rowCount()}`,
  );
  const ethText = await page.$eval('.tab-panel', (n) => n.textContent);
  check(
    '1.6 Tb/s appears only in the roadmap strip',
    ethText.toLowerCase().includes('roadmap') && ethText.includes('1.6 Tbps'),
  );

  await clickTab('PCIe');
  check('PCIe tab: 7 rows (Gen 1–7 ×16)', (await rowCount()) === 7, `got ${await rowCount()}`);
  check(
    'PCIe tab: Gen 6/7 marked future',
    (await page.$eval('.tab-panel', (n) => n.textContent)).includes('Future, not released'),
  );

  await clickTab('Memory');
  check(
    'Memory tab: 12 chart rows (DDR1-6, HBM1-4)',
    (await rowCount()) === 12,
    `got ${await rowCount()}`,
  );
  const memText = await page.$eval('.tab-panel', (n) => n.textContent);
  check('Memory tab: DDR5 shows 9200 MT/s', memText.includes('9200 MT/s'));
  check('Memory tab: HBM4 shows 2048 GB/s per stack', memText.includes('2048 GB/s per stack'));
  check('Memory tab: DDR6 labeled future', memText.includes('Future, not released'));
  check('Memory family note present', (await page.$('.note-memory')) !== null);

  // -- nav scrollspy ----------------------------------------------------------------
  await page.evaluate(() =>
    document.getElementById('glossary')?.scrollIntoView({ behavior: 'instant' }),
  );
  await new Promise((r) => setTimeout(r, 200));
  check(
    'nav highlights the section in view',
    await page.$eval('.site-nav a[href="#glossary"]', (a) => a.classList.contains('active')),
  );

  // -- cross-standard comparison -----------------------------------------------------
  check(
    'crosslink defaults: DDR5 vs PCIe 4.0 x16',
    (await page.$eval('#cross-a', (n) => n.value)) === 'ddr5' &&
      (await page.$eval('#cross-b', (n) => n.value)) === 'pcie-4',
  );
  check(
    'crosslink A shows 73.6 GB/s (DDR5 per channel)',
    (await page.$eval('.cross-side .cross-value', (n) => n.textContent)).includes('73.6'),
  );
  await page.evaluate(() => {
    const r = document.querySelector('#cross-ch-a-4');
    r.checked = true;
    r.dispatchEvent(new Event('change', { bubbles: true }));
  });
  check(
    'crosslink DDR5 x4 channels shows 294.4 GB/s',
    (await page.$eval('.cross-side .cross-value', (n) => n.textContent)).includes('294.4'),
  );
  check(
    'crosslink subline notes x4 channels',
    (await page.$eval('.cross-side .cross-sub', (n) => n.textContent)).includes('x4 channels'),
  );
  await page.evaluate(() => {
    const sel = document.querySelector('#cross-a');
    sel.value = 'hbm3';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const r = document.querySelector('#cross-ch-a-2');
    r.checked = true;
    r.dispatchEvent(new Event('change', { bubbles: true }));
  });
  check(
    'crosslink HBM3 x2 stacks shows 1,638 GB/s',
    (await page.$eval('.cross-side .cross-value', (n) => n.textContent)).includes('1,638'),
  );
  check(
    'crosslink subline notes x2 stacks',
    (await page.$eval('.cross-side .cross-sub', (n) => n.textContent)).includes('x2 stacks'),
  );
  await page.evaluate(() => {
    const sel = document.querySelector('#cross-a');
    sel.value = 'ddr5';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const r1 = document.querySelector('#cross-ch-a-1');
    r1.checked = true;
    r1.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.evaluate(() => {
    const r = document.querySelector('#cross-unit-gbit');
    r.checked = true;
    r.dispatchEvent(new Event('change', { bubbles: true }));
  });
  check(
    'crosslink unit switch to Gbps shows 588.8',
    (await page.$eval('.cross-side .cross-value', (n) => n.textContent)).includes('588.8'),
  );
  await page.evaluate(() => {
    const sel = document.querySelector('#cross-b');
    sel.value = 'pcie-6';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  check(
    'crosslink: PCIe 6.0 auto-applies 10% overhead (1024 → 921.6 Gbps)',
    (await page.$$eval('.cross-side .cross-value', (ns) => ns[1].textContent)).includes('921.6'),
  );
  check(
    'crosslink ratio shown',
    (await page.$eval('.cross-ratio', (n) => n.textContent)).includes('×'),
  );
  await page.evaluate(() => {
    const r = document.querySelector('.cross-range');
    r.value = '20';
    r.dispatchEvent(new Event('input', { bubbles: true }));
  });
  check(
    'crosslink slider: 20% on DDR5 → 471 Gbps',
    (await page.$eval('.cross-side .cross-value', (n) => n.textContent)).includes('471Gbps'),
  );
  check(
    'crosslink slider deselects non-matching presets',
    (await page.$$eval(
      '.cross-side',
      (sides) => sides[0].querySelectorAll('.preset-btn.active').length,
    )) === 0,
  );

  // -- theme ---------------------------------------------------------
  await page.goto(PAGE_URL + '?theme=light', { waitUntil: 'networkidle0' });
  check(
    'light theme applies from ?theme=light',
    await page.evaluate(() => document.documentElement.classList.contains('light')),
  );
  check(
    'light theme paints light background',
    (await page.evaluate(() => getComputedStyle(document.body).backgroundColor)) ===
      'rgb(243, 246, 251)',
  );
  await page.click('#theme-toggle');
  check(
    'toggle switches to dark and persists',
    await page.evaluate(
      () =>
        !document.documentElement.classList.contains('light') &&
        localStorage.getItem('ba-theme') === 'dark',
    ),
  );
  await page.goto(PAGE_URL, { waitUntil: 'networkidle0' });
  check(
    'theme persists across reload',
    await page.evaluate(() => !document.documentElement.classList.contains('light')),
  );

  // -- shareable state ----------------------------------------------------
  const shareUrl = PAGE_URL + '#a=5-4&b=6-16&o=10&ca=ddr5&coa=0&cb=pcie-6&cob=10&u=gbit&t=memory';
  await page.goto(shareUrl, { waitUntil: 'networkidle0' });
  check(
    'hash restores explorer (A Gen5 x4, B Gen6 x16)',
    await page.evaluate(
      () =>
        document.querySelector('#gen-a-5')?.checked === true &&
        document.querySelector('#lanes-a-4')?.checked === true &&
        document.querySelector('#gen-b-6')?.checked === true &&
        document.querySelector('#lanes-b-16')?.checked === true,
    ),
  );
  check(
    'hash restores overhead (10%: A hero 14.18 GB/s)',
    (
      await page.$eval(
        '#explorer .link-panel[data-link="a"] .metric-hero .metric-value .num',
        (n) => n.textContent,
      )
    ).includes('14.18'),
  );
  check(
    'hash restores crosslink (588.8 / 921.6 Gbps, unit Gbps)',
    await page.evaluate(() => {
      const vals = [...document.querySelectorAll('.cross-side .cross-value')].map(
        (n) => n.textContent,
      );
      return (
        vals[0].includes('588.8') &&
        vals[1].includes('921.6') &&
        document.querySelector('#cross-unit-gbit')?.checked === true
      );
    }),
  );
  check(
    'hash restores compare tab (Memory)',
    (await page.$eval('#tab-memory', (b) => b.getAttribute('aria-selected'))) === 'true',
  );
  await page.evaluate(() => document.querySelector('#gen-a-3')?.click());
  await page.waitForFunction(() => location.hash.includes('a=3-4'));
  check(
    'changing a control updates the hash',
    (await page.evaluate(() => location.hash)).includes('a=3-4'),
  );

  // -- machine-readable data ----------------------------------------------
  const dj = await page.evaluate(async (base) => {
    const r = await fetch(base + 'data.json');
    return { status: r.status, body: await r.text() };
  }, PAGE_URL);
  let djOk = false;
  let ddr5Rate = 0;
  let pcieCount = 0;
  try {
    const d = JSON.parse(dj.body);
    djOk = dj.status === 200;
    ddr5Rate = d.interfaces?.find((i) => i.id === 'ddr5')?.rateGbps ?? 0;
    pcieCount = d.pcie?.length ?? 0;
  } catch {
    /* not JSON */
  }
  check(
    'data.json serves (7 PCIe gens, DDR5 588.8 Gbps)',
    djOk && pcieCount === 7 && ddr5Rate === 588.8,
    `status ${dj.status}, pcie ${pcieCount}, ddr5 ${ddr5Rate}`,
  );
  check(
    'llms.txt serves',
    (await page.evaluate(async (base) => (await fetch(base + 'llms.txt')).status, PAGE_URL)) ===
      200,
  );

  check('log scale note present', (await page.$('.scale-note')) !== null);
  check('chart has decade gridlines', (await page.$$eval('.chart-tickline', (t) => t.length)) > 20);

  // -- examples -----------------------------------------------------------------------
  const examplesText = await page.$eval('#examples', (n) => n.textContent);
  check('NVMe Gen 4 ×4 example computed (7.877 GB/s)', examplesText.includes('7.877'));
  check(
    'GPU example computed (31.51 and 63.02 GB/s)',
    examplesText.includes('31.51') && examplesText.includes('63.02'),
  );
  check(
    'scale check includes 10GbE and USB4 40',
    examplesText.includes('10GbE') && examplesText.includes('USB4 (40 Gbps)'),
  );

  // transfer calculator: default Gen 4 ×4, 10 GB → 1.3 s
  check(
    'calculator default 10 GB at Gen 4 ×4 ≈ 1.3 s',
    (await page.$eval('#transfer-time', (n) => n.textContent)) === '1.3 s',
    `got ${await page.$eval('#transfer-time', (n) => n.textContent)}`,
  );
  await page.evaluate(() => {
    const r = [...document.querySelectorAll('input[name="transfer-config"]')].find(
      (x) => x.value === 'gen5x16',
    );
    r.checked = true;
    r.dispatchEvent(new Event('change', { bubbles: true }));
  });
  check(
    'calculator updates for Gen 5 ×16 (10 GB → 0.2 s)',
    (await page.$eval('#transfer-time', (n) => n.textContent)) === '0.2 s',
    `got ${await page.$eval('#transfer-time', (n) => n.textContent)}`,
  );
  await page.evaluate(() => {
    const r = document.querySelector('#calc-overhead-range');
    r.value = '40';
    r.dispatchEvent(new Event('input', { bubbles: true }));
  });
  check(
    'calculator with 40% overhead (Gen 5 ×16, 10 GB → 0.3 s)',
    (await page.$eval('#transfer-time', (n) => n.textContent)) === '0.3 s',
    `got ${await page.$eval('#transfer-time', (n) => n.textContent)}`,
  );
  check('idealized lower-bound label present', examplesText.includes('idealized lower bound'));

  // -- glossary & sources ------------------------------------------------------------------
  const terms = await page.$$eval('.term-list summary', (s) => s.length);
  check('glossary has 9 terms', terms === 9, `got ${terms}`);
  const sourcesText = await page.$eval('#sources', (n) => n.textContent);
  check('data-checked date visible', sourcesText.includes('Data checked: 24 November 2026'));
  check(
    'methodology formulas present',
    sourcesText.includes('128 ÷ 130') && sourcesText.includes('8 ÷ 10'),
  );
  const srcLinks = await page.$$eval(
    '#sources a',
    (a) => a.filter((x) => x.href.startsWith('http')).length,
  );
  check('source list has ≥ 20 links', srcLinks >= 20, `got ${srcLinks}`);

  // -- collapsible references and explanations ----------------------------------------------
  check(
    'source groups collapsed by default',
    await page.$$eval('.source-group', (g) => g.every((d) => d.open === false)),
  );
  await page.$eval('.source-group summary', (s) => s.click());
  check(
    'clicking a source group summary expands it',
    await page.$eval('.source-group', (d) => d.open === true),
  );
  check(
    'compare caveats are collapsible, closed by default',
    await page.$eval('.notes-details', (d) => d.open === false),
  );
  check(
    'data table and roadmap are collapsed by default',
    (await page.$eval('.table-details', (d) => d.open === false)) &&
      (await page.$eval('.roadmap-details', (d) => d.open === false)),
  );

  // -- mobile 320px ------------------------------------------------------------------------
  await page.addStyleTag({
    content: '.section { content-visibility: visible !important; }',
  });
  await page.setViewport({ width: 320, height: 700 });
  await new Promise((r) => setTimeout(r, 150));
  const overflow = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
  check(
    'no horizontal overflow at 320px',
    overflow.sw <= overflow.cw + 1,
    JSON.stringify(overflow),
  );
  const bodyFont = await page.$eval('body', (b) => getComputedStyle(b).fontSize);
  check('body font ≥ 14px at 320px', parseFloat(bodyFont) >= 14, bodyFont);

  // -- 404 page --------------------------------------------------------------------------------
  const r404 = await page.goto(`${PAGE_URL}404.html`, { waitUntil: 'networkidle0' });
  check('404 page serves', r404.status() === 200);
  check(
    '404 page links back home',
    (await page.$eval('#home', (a) => a.getAttribute('href'))).endsWith('/'),
  );

  check('no JS errors at end', errors.length === 0, JSON.stringify(errors));
} finally {
  await browser.close();
  server.kill();
}

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}.`);
