import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

export async function checkOcr(page, origin, host, manifest) {
  const expected = [
    host + '/vite/' + manifest['node_modules/tesseract.js/dist/worker.min.js'].file,
    host + '/vite/' + manifest['node_modules/tesseract.js-core/tesseract-core.wasm.js'].file,
    host + '/ocr/lang-data/eng.traineddata.gz',
  ];
  const loaded = new Set();
  page.on('response', response => {
    if (response.status() === 200) loaded.add(response.url());
  });

  const home = await page.goto(origin + '/web/timelines/home');
  assert.equal(home.status(), 200);
  const scripts = home.headers()['content-security-policy'].split(';').find(value => value.trim().startsWith('script-src '));
  assert(scripts.includes('\'wasm-unsafe-eval\'') && !scripts.includes('\'unsafe-eval\''));

  // Keep the image off the server. Only the upload response is synthetic.
  const url = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 160;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'black';
    ctx.font = 'bold 72px sans-serif';
    ctx.fillText('HELLO WORLD', 25, 104);
    return canvas.toDataURL();
  });
  await page.route(origin + '/api/v2/media', route => route.fulfill({
    json: { id: '12345', type: 'image', url, preview_url: url, description: null, meta: { original: { width: 640, height: 160 } } },
  }));
  await page.locator('.compose-form__upload-button input[type=file]').first().setInputFiles({
    name: 'ocr.png', mimeType: 'image/png', buffer: Buffer.from(url.split(',')[1], 'base64'),
  });
  await page.locator('button.compose-form__media-thumb[data-media-id="12345"]').first().press('Enter');
  const description = page.locator('#upload-modal__description');
  assert.equal(await description.inputValue(), '');
  await page.locator('.setting-text__toolbar button.link-button').click();
  await page.waitForFunction(() => {
    const input = document.getElementById('upload-modal__description');
    return input && !input.disabled && input.value.trim() === 'HELLO WORLD';
  });
  for (const asset of expected) assert(loaded.has(asset), 'Missing OCR asset ' + asset);
  process.stdout.write(`Verified WebUI OCR with ${host === origin ? 'same-origin' : 'cross-origin'} worker, core and language data\n`);
}
