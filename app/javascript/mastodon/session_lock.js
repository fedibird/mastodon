// Drop the previous viewer's UI, including portals outside the React root.
// This is a terminal state for this document, even after login in another tab.
export function showSessionLock(messages) {
  const panel = document.createElement('main');
  panel.setAttribute('aria-labelledby', 'session-lock-title');
  panel.setAttribute('aria-describedby', 'session-lock-description');
  panel.tabIndex = -1;
  Object.assign(panel.style, {
    position: 'fixed', inset: '0', zIndex: '2147483647', overflow: 'auto',
    display: 'grid', placeItems: 'center', padding: '24px',
    background: '#191b22', color: '#fff', textAlign: 'center',
  });

  const content = document.createElement('div');
  content.style.maxWidth = '28rem';
  const title = document.createElement('h1');
  title.id = 'session-lock-title';
  title.textContent = messages['session_lock.title'] || 'Your session has ended';
  Object.assign(title.style, { fontSize: '1.4rem', lineHeight: '1.4', fontWeight: 'bold' });
  const description = document.createElement('p');
  description.id = 'session-lock-description';
  description.textContent = messages['session_lock.description'] || 'This tab is locked. Sign in again to continue. Unsaved edits will not carry over.';
  Object.assign(description.style, { margin: '1rem 0 1.5rem', lineHeight: '1.6' });
  const link = document.createElement('a');
  link.href = window.location.origin + '/auth/sign_in';
  link.className = 'button';
  link.textContent = messages['session_lock.sign_in'] || 'Sign in again';
  content.append(title, description, link);
  panel.append(content);

  document.getElementById('initial-state')?.remove();
  document.body.replaceChildren(panel);
  document.title = title.textContent;
  panel.focus();
}
