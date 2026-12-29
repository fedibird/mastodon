import { parseWebUIData } from 'mastodon/web_ui_assets';
import * as registerPushNotifications from './actions/push_notifications';
import { setupBrowserNotifications } from './actions/notifications';
import { default as Mastodon, store } from './containers/mastodon';
import React from 'react';
import ReactDOM from 'react-dom';
import ready from './ready';
import { getLocale } from './locales';
import { stopWebUIStream } from './stream';
import { watchWebUISession } from './web_ui_session';
import { showSessionLock } from './session_lock';

const perf = require('./performance');

function main() {
  perf.start('main()');

  if (window.history && history.replaceState) {
    const { pathname, search, hash } = window.location;
    const path = pathname + search + hash;
    if (!(/^\/web($|\/)/).test(path)) {
      history.replaceState(null, document.title, `/web${path}`);
    }
  }

  ready(() => {
    const mountNode = document.getElementById('mastodon');
    const props = parseWebUIData(mountNode.getAttribute('data-props'));

    watchWebUISession(() => store.getState().getIn(['meta', 'access_token']), () => {
      try {
        stopWebUIStream();
        ReactDOM.unmountComponentAtNode(mountNode);
      } finally {
        showSessionLock(getLocale().messages);
      }
    });
    ReactDOM.render(<Mastodon {...props} />, mountNode);
    store.dispatch(setupBrowserNotifications());
    if (process.env.NODE_ENV === 'production') {
      // avoid offline in dev mode because it's harder to debug
      if (document.head.querySelector('meta[name="web-ui-asset-origins"]')) {
        // Both build systems use the same origin-local worker without offline HTML.
        if ('serviceWorker' in navigator && window.isSecureContext) {
          navigator.serviceWorker.register('/sw.js?entrance=1', { scope: '/' })
            .catch(error => console.error('Service worker setup failed', error));
        }
      } else {
        require('offline-plugin/runtime').install();
      }
      store.dispatch(registerPushNotifications.register());
    }
    perf.stop('main()');
  });
}

export default main;
