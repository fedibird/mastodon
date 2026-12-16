import assert from 'node:assert/strict';

// Check the Rails entry tags against the pinned release, not just HTTP 200.
export async function checkAssets(page, host, manifest, scripts) {
  const url = asset => host + '/vite/' + asset.file;
  const modules = await page.locator('script[src]').evaluateAll(tags =>
    tags.map(tag => [tag.src, tag.type, tag.crossOrigin, tag.integrity]));
  assert.deepEqual(modules, scripts.map(key => {
    const asset = manifest[key];
    return [url(asset), 'module', 'anonymous', asset.integrity];
  }));

  const styles = await page.locator('link[rel="stylesheet"][href*="/vite/"]').evaluateAll(tags =>
    tags.map(tag => [tag.href, tag.crossOrigin, tag.integrity, Boolean(tag.sheet && !tag.disabled)]));
  const digests = new Map(Object.values(manifest).map(asset => [url(asset), asset.integrity]));
  assert(styles.length > 1, 'Missing shared styles');
  assert.equal(styles.at(-1)[0], url(manifest['app/javascript/styles/application.scss']));
  for (const [href, cors, integrity, loaded] of styles) {
    assert.equal(cors, 'anonymous');
    assert.equal(integrity, digests.get(href));
    assert(loaded, 'Missing stylesheet ' + href);
  }
}

async function checkImage(image, url) {
  assert(await image.evaluate(async (node, expected) => {
    await node.decode();
    return node.currentSrc === expected && node.naturalWidth > 0;
  }, url), 'Expected image ' + url);
}

export async function checkPublicPages(page, origin, host, manifest) {
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'ja' });
  const about = await page.goto(origin + '/about');
  assert.equal(about.status(), 200);
  await checkAssets(page, host, manifest, ['tmp/vite-packs/locale_ja.js', 'app/javascript/packs/public.js']);
  assert(await page.evaluate(() => {
    const { meta } = JSON.parse(document.getElementById('initial-state').textContent);
    const login = document.querySelector('form[action="/auth/sign_in"]');
    return !meta.me && !meta.access_token && meta.locale === 'ja' &&
      login?.action === location.origin + '/auth/sign_in' && Boolean(login.querySelector('[name="authenticity_token"]')?.value);
  }), 'Expected the signed-out Japanese landing page and local sign-in form');
  await checkImage(page.locator('.hero-widget__img img'), host + '/vite/' + manifest['app/javascript/images/preview.jpg'].file);

  // Exercise public.js without submitting either form.
  const confirmation = page.locator('#registration_user_password_confirmation');
  await page.locator('#registration_user_password').fill('fixture-only');
  await confirmation.fill('mismatch');
  assert(await confirmation.evaluate(field => field.validity.customError));
  await confirmation.fill('fixture-only');
  assert(!await confirmation.evaluate(field => field.validity.customError));

  const missing = await page.goto(origin + '/missing-vite-fixture');
  assert.equal(missing.status(), 404);
  await checkAssets(page, host, manifest, ['app/javascript/packs/error.js']);
  assert((await page.locator('body.error .dialog__message h1').innerText()).trim());
  const still = page.locator('.dialog__illustration img[src="/oops.png"]');
  await checkImage(still, origin + '/oops.png');
  await still.hover();
  await checkImage(page.locator('.dialog__illustration img[src="/oops.gif"]'), origin + '/oops.gif');
  await page.mouse.move(0, 0);
  await checkImage(still, origin + '/oops.png');
  process.stdout.write('Verified signed-out landing page and Rails 404 with ' + (host === origin ? 'same-origin' : 'cross-origin') + ' Vite assets\n');
}
