import assert from 'node:assert/strict';

import { checkAssets } from './public_checks.mjs';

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
  const [pack, home] = await Promise.all([
    page.waitForResponse(host + '/vite/' + manifest[key].file),
    page.goto(origin + '/web/timelines/home'),
  ]);
  assert.equal(home.status(), 200);
  assert.equal(pack.status(), 200);
  await checkAssets(page, host, manifest, [key, 'app/javascript/packs/application.js']);
  assert(await page.evaluate(({ locale, id, token }) => {
    const { meta } = JSON.parse(document.getElementById('initial-state').textContent);
    const props = JSON.parse(document.getElementById('mastodon').dataset.props);
    return document.documentElement.lang === locale && props.locale === locale &&
      meta.locale === locale && meta.me === id && meta.access_token === token;
  }, { locale, id, token }), 'Unexpected WebUI language or session');
  await page.locator('#mastodon .column-header').filter({ hasText: title }).first().waitFor();
}

// Keep the browser in Japanese. French must come from the saved account
// preference, and cannot be mistaken for the English fallback messages.
export async function checkLocaleSwitch(original, origin, host, manifest, id, token) {
  const settings = await original.context().newPage();
  const home = await original.context().newPage();
  try {
    assert.equal((await settings.goto(origin + '/settings/preferences/appearance')).status(), 200);
    assert.equal(await settings.locator('#user_locale').inputValue(), 'ja');
    await saveLocale(settings, 'fr');
    await checkTranslatedHome(home, origin, host, manifest, 'fr', 'Accueil', id, token);
    assert(await original.locator('#mastodon .column-header').filter({ hasText: 'ホーム' }).first().isVisible());

    await saveLocale(settings, 'ja');
    await checkTranslatedHome(home, origin, host, manifest, 'ja', 'ホーム', id, token);
    process.stdout.write(`Verified Japanese → French → Japanese WebUI with ${host === origin ? 'same-origin' : 'cross-origin'} locale packs\n`);
  } finally {
    await home.close();
    await settings.close();
  }
}
