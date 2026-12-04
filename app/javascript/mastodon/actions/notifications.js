import api, { getLinks } from '../api';
import IntlMessageFormat from 'intl-messageformat';
import { fetchRelationships } from './accounts';
import {
  importFetchedAccount,
  importFetchedAccounts,
  importFetchedStatus,
  importFetchedStatuses,
} from './importer';
import { submitMarkers } from './markers';
import { saveSettings } from './settings';
import { defineMessages } from 'react-intl';
import { List as ImmutableList } from 'immutable';
import { unescapeHTML } from '../utils/html';
import { notificationFilterFlags } from './notification_filter';
import { usePendingItems as preferPendingItems, enableReaction, enableStatusReference } from 'mastodon/initial_state';
import compareId from 'mastodon/compare_id';
import { requestNotificationPermission } from '../utils/notifications';
import { storedReactionHidden } from '../features/emoji/emoji_mute_projection';
import { currentEmojiMutes, emojiReactionEventsAccepted } from '../features/emoji/emoji_mute_store';

export const NOTIFICATIONS_RELOAD_SUCCESS = 'NOTIFICATIONS_RELOAD_SUCCESS';
export const NOTIFICATIONS_FEED_MERGE = 'NOTIFICATIONS_FEED_MERGE';
export const NOTIFICATIONS_UPDATE      = 'NOTIFICATIONS_UPDATE';
export const NOTIFICATIONS_UPDATE_NOOP = 'NOTIFICATIONS_UPDATE_NOOP';

export const NOTIFICATIONS_EXPAND_REQUEST = 'NOTIFICATIONS_EXPAND_REQUEST';
export const NOTIFICATIONS_EXPAND_SUCCESS = 'NOTIFICATIONS_EXPAND_SUCCESS';
export const NOTIFICATIONS_EXPAND_FAIL    = 'NOTIFICATIONS_EXPAND_FAIL';

export const NOTIFICATIONS_FILTER_SET = 'NOTIFICATIONS_FILTER_SET';

export const NOTIFICATIONS_CLEAR        = 'NOTIFICATIONS_CLEAR';
export const NOTIFICATIONS_SCROLL_TOP   = 'NOTIFICATIONS_SCROLL_TOP';
export const NOTIFICATIONS_LOAD_PENDING = 'NOTIFICATIONS_LOAD_PENDING';

export const NOTIFICATIONS_MOUNT   = 'NOTIFICATIONS_MOUNT';
export const NOTIFICATIONS_UNMOUNT = 'NOTIFICATIONS_UNMOUNT';


export const NOTIFICATIONS_MARK_AS_READ = 'NOTIFICATIONS_MARK_AS_READ';

export const NOTIFICATIONS_SET_BROWSER_SUPPORT    = 'NOTIFICATIONS_SET_BROWSER_SUPPORT';
export const NOTIFICATIONS_SET_BROWSER_PERMISSION = 'NOTIFICATIONS_SET_BROWSER_PERMISSION';

const messages = defineMessages({
  statusBoost: { id: 'notification.status_boost', defaultMessage: '{name} boosted a post' },
  mention: { id: 'notification.mention', defaultMessage: '{name} mentioned you' },
  group: { id: 'notifications.group', defaultMessage: '{count} notifications' },
});

const fetchRelatedRelationships = (dispatch, notifications) => {
  const accountIds = notifications.map(item => item.account.id);

  if (accountIds.length > 0) {
    dispatch(fetchRelationships(accountIds));
  }
};

export const loadPending = () => ({
  type: NOTIFICATIONS_LOAD_PENDING,
});

const accountNotificationName = (account) => {
  if (!account) {
    return '';
  }

  if (typeof account.display_name === 'string' && account.display_name.length > 0) {
    return account.display_name;
  }

  return account.username || account.acct || '';
};

const notificationTitleValues = (notification) => {
  const values = {
    name: accountNotificationName(notification.account),
  };

  if (notification.type === 'admin.report') {
    const targetAccount = notification.report && notification.report.target_account;

    values.target = accountNotificationName(targetAccount);
  }

  return values;
};

const emojiReactionSuppressed = notification => (
  notification.type === 'emoji_reaction' && (
    !emojiReactionEventsAccepted()
    || storedReactionHidden(notification.emoji_reaction, currentEmojiMutes())
  )
);

export function updateNotifications(notification, intlMessages, intlLocale) {
  return (dispatch, getState) => {
    const showInColumn = getState().getIn(['settings', 'notifications', 'shows', notification.type], true);
    const showAlert    = getState().getIn(['settings', 'notifications', 'alerts', notification.type], true);
    const playSound    = getState().getIn(['settings', 'notifications', 'sounds', notification.type], true);
    const { drop, filtered } = notificationFilterFlags(notification);
    const reactionSuppressed = emojiReactionSuppressed(notification);

    if (drop) {
      return;
    }

    dispatch(submitMarkers());

    if (showInColumn) {
      dispatch(importFetchedAccount(notification.account));

      if (notification.status) {
        dispatch(importFetchedStatus(notification.status));
      }

      if (notification.report && notification.report.target_account) {
        dispatch(importFetchedAccount(notification.report.target_account));
      }

      dispatch({
        type: NOTIFICATIONS_UPDATE,
        notification,
        usePendingItems: preferPendingItems,
        meta: (playSound && !filtered && !reactionSuppressed) ? { sound: 'boop' } : undefined,
      });

      fetchRelatedRelationships(dispatch, [notification]);
    } else if (playSound && !filtered && !reactionSuppressed) {
      dispatch({
        type: NOTIFICATIONS_UPDATE_NOOP,
        meta: { sound: 'boop' },
      });
    }

    // Desktop notifications
    if (typeof window.Notification !== 'undefined' && showAlert && !filtered && !reactionSuppressed) {
      const isBoost = notification.type === 'status' && !!notification.status?.reblog;
      const titleMessage = isBoost ? intlMessages['notification.status_boost'] || messages.statusBoost.defaultMessage : intlMessages[`notification.${notification.type}`];
      const title = new IntlMessageFormat(titleMessage, intlLocale).format(notificationTitleValues(notification));
      const status = isBoost ? notification.status.reblog : notification.status;
      const spoiler = typeof status?.spoiler_text === 'string' ? status.spoiler_text : '';
      const content = typeof status?.content === 'string' ? status.content : '';
      const body = isBoost ? unescapeHTML(spoiler || content) : spoiler || unescapeHTML(content);

      const notify = new Notification(title, { body, icon: notification.account.avatar, tag: notification.id });

      notify.addEventListener('click', () => {
        window.focus();
        notify.close();
      });
    }
  };
};

const excludeTypesFromSettings = state => {
  const shows = state.getIn(['settings', 'notifications', 'shows']);

  if (!shows || typeof shows.filter !== 'function') {
    return [];
  }

  return shows.filter(enabled => !enabled).keySeq().toJS();
};

const allTypes = ImmutableList(['follow', 'follow_request', 'favourite', 'reblog', 'mention', 'poll', enableReaction ? 'emoji_reaction' : null, enableStatusReference ? 'status_reference' : null, 'followed', 'update', 'admin.sign_up', 'admin.report'].filter(x => !!x));

const excludeTypesFromFilter = filter => {
  return allTypes.filterNot(item => item === filter).toJS();
};

// The quick filter and the per-type settings. `expandNotifications` and the
// mute refresh both use this so a mute reload cannot ask for every type.
export function notificationExcludeTypes(state) {
  const activeFilter = state.getIn(['settings', 'notifications', 'quickFilter', 'active']);

  if (activeFilter === 'all') {
    return excludeTypesFromSettings(state);
  }

  return excludeTypesFromFilter(activeFilter);
}

const noOp = () => {};

// The expandNotifications request that is actually on the wire. isLoading alone
// is not ownership: callers follow this flight and see its completion error.
let notificationFlight = null;

export const notificationFlightWaiterCount = () => (
  notificationFlight && !notificationFlight.settled ? notificationFlight.waiters.length : 0
);

// Replaces any previous waiter with the same key. The returned function
// removes it from the flight it joined, even after a newer flight replaces it.
// A third argument selects one flight. Omit it to follow whatever is on the
// wire now. A completed flight is not remembered for a later follow.
export const followNotificationFlight = (key, waiter, watched) => {
  const flight = watched === undefined ? notificationFlight : watched;

  if (!flight || flight.settled) {
    waiter(flight && flight.settled ? flight.error : undefined);
    return () => {};
  }

  flight.waiters = flight.waiters.filter(entry => entry.key !== key);

  const entry = { key, waiter };

  flight.waiters.push(entry);

  return () => {
    flight.waiters = flight.waiters.filter(item => item !== entry);
  };
};

const notificationLimited = (error) => !!(error && error.response && error.response.status === 429);

// A 429 from the read that was already running at reconnect stays with this
// recovery. Any other finished read does not: the recovery then follows the
// read that is on the wire now, at most once more.
export function notificationRecoveryFlight(watched) {
  if (watched && (!watched.settled || notificationLimited(watched.error))) {
    return watched;
  }

  return undefined;
}

export function followRecoveryNotificationFlight(key, waiter, watched) {
  let cancel = () => {};
  let ticket = 0;

  const listen = (target, allowHop) => {
    const mine = ++ticket;
    const remove = followNotificationFlight(key, (error) => {
      const live = notificationFlight && !notificationFlight.settled ? notificationFlight : null;

      if (!notificationLimited(error) && allowHop && live && live !== target) {
        listen(undefined, false);
        return;
      }

      waiter(error);
    }, target);

    if (mine === ticket) {
      cancel = remove;
    }
  };

  const selected = notificationRecoveryFlight(watched);

  listen(selected, !!(selected && !selected.settled));

  return () => cancel();
}

export function expandNotifications({ maxId, followFlight } = {}, done = noOp) {
  return (dispatch, getState) => {
    const notifications = getState().get('notifications');
    const isLoadingMore = !!maxId;

    if (notifications.get('isLoading')) {
      // Manual reads keep the old contract: the caller is told the request is
      // already in flight. Streaming passes its own generation and drops the
      // waiter on disconnect, reconnect, and dispose.
      if (followFlight && typeof followFlight.trackFlight === 'function') {
        const cancel = followNotificationFlight(followFlight, (error) => {
          followFlight.trackFlight(null);
          done(error);
        });

        followFlight.trackFlight(cancel);
        return;
      }

      done();
      return;
    }

    const flight = { error: null, settled: false, waiters: [] };

    notificationFlight = flight;

    const params = {
      max_id: maxId,
      exclude_types: notificationExcludeTypes(getState()),
    };

    if (!params.max_id && (notifications.get('items', ImmutableList()).size + notifications.get('pendingItems', ImmutableList()).size) > 0) {
      const a = notifications.getIn(['pendingItems', 0, 'id']);
      const b = notifications.getIn(['items', 0, 'id']);

      if (a && b && compareId(a, b) > 0) {
        params.since_id = a;
      } else {
        params.since_id = b || a;
      }
    }

    const isLoadingRecent = !!params.since_id;

    dispatch(expandNotificationsRequest(isLoadingMore));

    let failure = null;

    api(getState).get('/api/v1/notifications', { params }).then(response => {
      const next = getLinks(response).refs.find(link => link.rel === 'next');

      dispatch(importFetchedAccounts(response.data.map(item => item.account)));
      dispatch(importFetchedAccounts(response.data.map(item => item.report && item.report.target_account).filter(account => !!account)));
      dispatch(importFetchedStatuses(response.data.map(item => item.status).filter(status => !!status)));

      dispatch(expandNotificationsSuccess(response.data, next ? next.uri : null, isLoadingMore, isLoadingRecent, isLoadingRecent && preferPendingItems));
      fetchRelatedRelationships(dispatch, response.data);
      dispatch(submitMarkers());
    }).catch(error => {
      failure = error || true;
      dispatch(expandNotificationsFail(error, isLoadingMore));
    }).finally(() => {
      flight.error = failure;
      flight.settled = true;

      const waiters = flight.waiters.splice(0, flight.waiters.length);

      // Registered waiters still receive this result. A later follow does not.
      if (notificationFlight === flight) {
        notificationFlight = null;
      }

      done(failure);
      waiters.forEach(entry => entry.waiter(failure));
    });
  };
};

// One reconnect recovery. Emoji mute reports what its notification refresh
// actually did; streaming does not guess from the settings value.
export function openNotificationRecovery() {
  return {
    result: null,
    reported: false,
    cancelled: false,
    listener: null,
    unlistenFlight: null,
    // Only a request that is already on the wire at this reconnect. A 429
    // that finished earlier is not a reason for the next reconnect to stop.
    watchedFlight: notificationFlight && !notificationFlight.settled ? notificationFlight : null,
    report(result) {
      if (this.reported || this.cancelled) {
        return;
      }

      this.reported = true;
      this.result = result;

      if (this.listener) {
        const listener = this.listener;

        this.listener = null;
        listener(result);
      }
    },
    listen(listener) {
      if (this.cancelled) {
        return;
      }

      if (this.reported) {
        listener(this.result);
        return;
      }

      this.listener = listener;
    },
    cancel() {
      this.cancelled = true;
      this.listener = null;

      if (this.unlistenFlight) {
        this.unlistenFlight();
        this.unlistenFlight = null;
      }
    },
  };
}

export function expandNotificationsRequest(isLoadingMore) {
  return {
    type: NOTIFICATIONS_EXPAND_REQUEST,
    skipLoading: !isLoadingMore,
  };
};

export function expandNotificationsSuccess(notifications, next, isLoadingMore, isLoadingRecent, usePendingItems) {
  return {
    type: NOTIFICATIONS_EXPAND_SUCCESS,
    notifications,
    next,
    isLoadingRecent: isLoadingRecent,
    usePendingItems,
    skipLoading: !isLoadingMore,
  };
};

export function expandNotificationsFail(error, isLoadingMore) {
  return {
    type: NOTIFICATIONS_EXPAND_FAIL,
    error,
    skipLoading: !isLoadingMore,
    skipAlert: !isLoadingMore,
  };
};

export function clearNotifications() {
  return (dispatch, getState) => {
    dispatch({
      type: NOTIFICATIONS_CLEAR,
    });

    api(getState).post('/api/v1/notifications/clear');
  };
};

export function scrollTopNotifications(top) {
  return {
    type: NOTIFICATIONS_SCROLL_TOP,
    top,
  };
};

export function setFilter (filterType) {
  return dispatch => {
    dispatch({
      type: NOTIFICATIONS_FILTER_SET,
      path: ['notifications', 'quickFilter', 'active'],
      value: filterType,
    });
    dispatch(expandNotifications());
    dispatch(saveSettings());
  };
};

export const mountNotifications = () => ({
  type: NOTIFICATIONS_MOUNT,
});

export const unmountNotifications = () => ({
  type: NOTIFICATIONS_UNMOUNT,
});


export const markNotificationsAsRead = () => ({
  type: NOTIFICATIONS_MARK_AS_READ,
});

// Browser support
export function setupBrowserNotifications() {
  return dispatch => {
    dispatch(setBrowserSupport('Notification' in window));
    if ('Notification' in window) {
      dispatch(setBrowserPermission(Notification.permission));
    }

    if ('Notification' in window && 'permissions' in navigator) {
      navigator.permissions.query({ name: 'notifications' }).then((status) => {
        status.onchange = () => dispatch(setBrowserPermission(Notification.permission));
      }).catch(console.warn);
    }
  };
}

export function requestBrowserPermission(callback = noOp) {
  return dispatch => {
    requestNotificationPermission((permission) => {
      dispatch(setBrowserPermission(permission));
      callback(permission);
    });
  };
};

export function setBrowserSupport (value) {
  return {
    type: NOTIFICATIONS_SET_BROWSER_SUPPORT,
    value,
  };
}

export function setBrowserPermission (value) {
  return {
    type: NOTIFICATIONS_SET_BROWSER_PERMISSION,
    value,
  };
}
