import assert from 'node:assert/strict';

import { checkAssets } from './public_checks.mjs';

async function checkForbidden(page, response, host, manifest) {
  assert.equal(response.status(), 403);
  await checkAssets(page, host, manifest, ['app/javascript/packs/error.js']);
  assert((await page.locator('body.error .dialog__message h1').innerText()).trim());
  assert.equal(await page.locator('#edit_admin, .applications-list, #initial-state').count(), 0);
}

// Open the same URLs under both sessions. The first fixture has only
// manage_settings in addition to the permissions shared by everyone.
export async function checkAdminPages(page, origin, host, manifest, viewerId, canManageSettings) {
  const response = await page.goto(origin + '/admin/settings/edit');
  assert(!response.headers()['content-security-policy'].includes('\'wasm-unsafe-eval\''));
  if (canManageSettings) {
    assert.equal(response.status(), 200);
    await checkAssets(page, host, manifest, [
      'tmp/vite-packs/locale_ja.js',
      'app/javascript/packs/public.js',
      'app/javascript/packs/admin.js',
    ]);
    assert(await page.evaluate(id => {
      const { meta } = JSON.parse(document.getElementById('initial-state').textContent);
      return meta.me === id && meta.is_staff && !meta.is_administrator;
    }, viewerId), 'Expected the settings-only viewer');

    // Exercise admin.js without submitting the form or changing the server.
    const form = page.locator('form#edit_admin');
    const mode = form.locator('#form_admin_settings_registrations_mode');
    const reason = form.locator('#form_admin_settings_require_invite_text');
    await mode.selectOption('approved');
    assert(await reason.isEnabled(), 'Approval should allow a registration reason');
    await mode.selectOption('open');
    assert(await reason.isDisabled(), 'Open registration should disable the reason');
  } else {
    await checkForbidden(page, response, host, manifest);
  }

  // Neither account may manage roles, even when the settings form was usable.
  await checkForbidden(page, await page.goto(origin + '/admin/roles'), host, manifest);
  assert(await page.evaluate(async () => {
    for (const name of await caches.keys()) {
      const requests = await (await caches.open(name)).keys();
      if (requests.some(request => new URL(request.url).pathname.startsWith('/admin/'))) return false;
    }
    return true;
  }), 'Unexpected admin response in Cache Storage');
  process.stdout.write(`Verified admin settings ${response.status()} and roles 403 with ${host === origin ? 'same-origin' : 'cross-origin'} Vite assets\n`);
}
