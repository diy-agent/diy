import { chromium } from '/Users/ccc/git/diy/diy/node_modules/playwright-core/index.mjs';
import fs from 'node:fs';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser = await chromium.launch({ executablePath: chrome, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on('pageerror', (e) => console.error('[pageerror]', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.error('[console]', m.text()); });
await page.goto('file:///tmp/lib-study/exp/fixture.html');
await page.waitForFunction(() => Boolean(window.__exp));
const res = await page.evaluate(() => window.__exp.runAll());
fs.writeFileSync('/tmp/lib-study/exp/results.json', JSON.stringify(res, null, 2));
for (const sc of res) {
  console.log('\n== ' + sc.scenario);
  for (const r of sc.results) {
    console.log(`  ${r.outcome.padEnd(10)} ${r.strategy.padEnd(26)} ${r.detail ?? ''} ${r.ms !== undefined ? `[${r.ms.toFixed(1)}ms]` : ''} ${r.chars !== undefined ? `[${r.chars} chars]` : ''}`);
  }
}
await browser.close();
