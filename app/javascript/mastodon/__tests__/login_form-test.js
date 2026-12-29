import { guardLoginForm } from '../login_form';

describe('guardLoginForm', () => {
  let form;

  const submit = target => target.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

  beforeEach(() => {
    document.body.innerHTML = '<form data-login-form></form><form id="other"></form>';
    form = document.querySelector('form');
    jest.spyOn(performance, 'now').mockReturnValue(100);
    guardLoginForm();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('blocks rapid repeat submissions and allows retry after a cancelled navigation', () => {
    expect(submit(form)).toBe(true);
    performance.now.mockReturnValue(270);
    expect(submit(form)).toBe(false);
    performance.now.mockReturnValue(3100);
    expect(submit(form)).toBe(true);
  });

  it('allows immediate submission after restoring the page', () => {
    expect(submit(form)).toBe(true);
    window.dispatchEvent(new Event('pageshow'));
    expect(submit(form)).toBe(false);
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(submit(form)).toBe(true);
  });

  it('ignores prevented submissions and other forms', () => {
    form.addEventListener('submit', event => event.preventDefault(), { capture: true, once: true });
    expect(submit(form)).toBe(false);
    expect(submit(form)).toBe(true);
    const other = document.getElementById('other');
    expect(submit(other)).toBe(true);
    expect(submit(other)).toBe(true);
  });
});
