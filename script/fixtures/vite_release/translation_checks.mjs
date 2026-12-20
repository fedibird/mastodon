import assert from 'node:assert/strict';

import { checkAssets } from './public_checks.mjs';
import { waitForWorkerCondition } from './worker_checks.mjs';

async function saveLocale(page, locale) {
  const url = page.url();
  const select = page.locator('#user_locale');
  assert.notEqual(await select.inputValue(), locale);
  await select.selectOption(locale);
  const [save] = await Promise.all([
    page.waitForResponse(response => response.url() === url && response.request().method() === 'POST'),
    page.locator('#edit_user button[type="submit"]').click(),
  ]);
  assert([302, 303].includes(save.status()), 'Expected a redirect after saving the display language');
  await page.waitForFunction(value => document.documentElement.lang === value, locale);
  await page.waitForLoadState('load');
  assert.equal(page.url(), url);
  assert.equal(await select.inputValue(), locale);
}

async function checkTranslatedHome(page, origin, host, manifest, locale, title, id, token) {
  const key = 'tmp/vite-packs/locale_' + locale + '.js';
  const [pack, entry, home] = await Promise.all([
    page.waitForResponse(host + '/vite/' + manifest[key].file),
    page.waitForResponse(host + '/vite/' + manifest['app/javascript/packs/application.js'].file),
    page.goto(origin + '/web/timelines/home'),
  ]);
  assert.equal(home.status(), 200);
  assert.equal(pack.status(), 200);
  assert.equal(entry.status(), 200);
  await checkAssets(page, host, manifest, [key, 'app/javascript/packs/application.js']);
  assert(await page.evaluate(({ locale, id, token }) => {
    const { meta } = JSON.parse(document.getElementById('initial-state').textContent);
    const props = JSON.parse(document.getElementById('mastodon').dataset.props);
    return document.documentElement.lang === locale && props.locale === locale &&
      meta.locale === locale && meta.me === id && meta.access_token === token;
  }, { locale, id, token }), 'Unexpected WebUI language or session');
  await page.locator('#mastodon .column-header').filter({ hasText: title }).first().waitFor();
  return { home, pack, entry };
}

// Keep the browser in Japanese. French must come from the saved account
// preference, and cannot be mistaken for the English fallback messages.
export async function checkLocaleSwitch(original, origin, host, manifest, id, token, withOfflinePage) {
  const settings = await original.context().newPage();
  const home = await original.context().newPage();

  async function switchTo(locale, title) {
    await saveLocale(settings, locale);
    await checkTranslatedHome(home, origin, host, manifest, locale, title, id, token);
    if (host !== origin) return;

    // Saving the preference does not itself replace the worker's document.
    // Wait for the online navigation and its post-load report to commit it.
    await waitForWorkerCondition(home, async locale => {
      const saved = await (await caches.open('mastodon-web')).match('/');
      if (!saved) return false;
      const html = new DOMParser().parseFromString(await saved.text(), 'text/html');
      return html.documentElement.lang === locale;
    }, locale);
    await withOfflinePage(home, async offline => {
      const cached = await checkTranslatedHome(offline, origin, host, manifest, locale, title, id, token);
      assert(cached.home.fromServiceWorker() && cached.pack.fromServiceWorker() && cached.entry.fromServiceWorker(),
        'Expected cached HTML, locale and application modules');
    });
    process.stdout.write(`Verified offline WebUI locale ${locale} without HTTP cache\n`);
  }

  try {
    assert.equal((await settings.goto(origin + '/settings/preferences/appearance')).status(), 200);
    assert.equal(await settings.locator('#user_locale').inputValue(), 'ja');
    await switchTo('fr', 'Accueil');
    assert(await original.locator('#mastodon .column-header').filter({ hasText: 'ホーム' }).first().isVisible());

    await switchTo('ja', 'ホーム');
    process.stdout.write(`Verified Japanese → French → Japanese WebUI with ${host === origin ? 'same-origin' : 'cross-origin'} locale packs\n`);
  } finally {
    await home.close();
    await settings.close();
  }
}
