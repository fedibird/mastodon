// A cancelled navigation may leave this document active. Allow retries after a short delay.
const SUBMIT_GUARD_MS = 3000;

export function guardLoginForm() {
  const form = document.querySelector('form[data-login-form]');
  if (!form) return;

  let blockedUntil = 0;

  form.addEventListener('submit', event => {
    if (event.defaultPrevented) return;

    const now = performance.now();
    if (now < blockedUntil) {
      event.preventDefault();
      return;
    }

    blockedUntil = now + SUBMIT_GUARD_MS;
  });

  window.addEventListener('pageshow', event => {
    if (event.persisted) blockedUntil = 0;
  });
}
