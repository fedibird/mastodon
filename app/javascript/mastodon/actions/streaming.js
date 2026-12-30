// @ts-check

import { parseWebUIData } from 'mastodon/web_ui_assets';
import { connectStream } from '../stream';
import {
  updateTimeline,
  deleteFromTimelines,
  expireFromTimelines,
  expandHomeTimeline,
  expandListTimeline,
  connectTimeline,
  disconnectTimeline,
  clearDeferredExternalReconnect,
} from './timelines';
import { getHomeVisibilities } from 'mastodon/selectors';
import { updateNotifications, expandNotifications, openNotificationRecovery, followRecoveryNotificationFlight } from './notifications';
import { recoverConversations, updateConversations } from './conversations';
import { updateEmojiReaction } from './interactions';
import { applyRemoteEmojiMutePreference, syncEmojiMutes } from './emoji_mutes';
import {
  fetchAnnouncements,
  updateAnnouncements,
  updateReaction as updateAnnouncementsReaction,
  deleteAnnouncement,
} from './announcements';
import { getLocale } from '../locales';
import { deleteScheduledStatusSuccess } from './scheduled_statuses';
import { updateStatus } from './statuses';
import { scheduleFiltersRefresh } from './filters';
import { retryFilterReconciliation } from '../filter_reconciliation/scheduler';
import { receiveExternalLinkBoostChanged, reconcileHeldExternalBoosts } from './external_boosts';
import {
  bindExternalFeedVisibility,
  noteExternalStatusStream,
  receiveExternalFeedChanged,
  noteExternalFeedOutage,
  reconcileExternalFeedView,
  reconcileOpenExternalViews,
  refreshExternalFeedCapability,
  resumeExternalFeedViews,
} from './external_feeds';

const { messages } = getLocale();

/**
 * @param {number} max
 * @return {number}
 */
const randomUpTo = max =>
  Math.floor(Math.random() * Math.floor(max));

// One entry per live connectTimelineStream subscription. A column closing
// must not flip the shared timeline offline while another column is up.
const timelineMembers = new Map();

/**
 * @param {string} timelineId
 * @param {{ state: string }} member
 */
const trackTimeline = (timelineId, member) => {
  let members = timelineMembers.get(timelineId);

  if (!members) {
    members = new Set();
    timelineMembers.set(timelineId, members);
  }

  members.add(member);
};

/**
 * @param {string} timelineId
 * @param {{ state: string }} member
 */
const untrackTimeline = (timelineId, member) => {
  const members = timelineMembers.get(timelineId);

  if (!members) {
    return;
  }

  members.delete(member);

  if (members.size === 0) {
    timelineMembers.delete(timelineId);
  }
};

/**
 * @param {string} timelineId
 * @param {{ state: string }} except
 * @return {boolean}
 */
const timelineHasConnectedMember = (timelineId, except) => {
  const members = timelineMembers.get(timelineId);

  if (!members) {
    return false;
  }

  let connected = false;

  members.forEach(member => {
    if (member !== except && member.state === 'connected') {
      connected = true;
    }
  });

  return connected;
};

/**
 * @param {function(): void} done
 * @return {boolean}
 */
const fallbackIsCurrent = done => typeof done.current !== 'function' || done.current();

/**
 * @param {function(): void} done
 * @param {unknown} [error]
 */
const finishFallbackChain = (done, error) => {
  if (typeof done === 'function') {
    done(error);
  }
};

const fallbackStatus = (error) => {
  if (!error || typeof error !== 'object') {
    return null;
  }

  const status = error.response && error.response.status;

  return typeof status === 'number' ? status : null;
};

// 429 ends this series. A later poll is the single retry; reset headers stay in P1-D.
// Other HTTP failures leave the generation free to fetch the next independent endpoint.
const fallbackRateLimited = error => fallbackStatus(error) === 429;

const continueIndependentFallback = (done, error, next) => {
  if (!fallbackIsCurrent(done) || fallbackRateLimited(error)) {
    finishFallbackChain(done, error);
    return;
  }

  next();
};

/**
 * @param {string} timelineId
 * @param {string} channelName
 * @param {Object.<string, string>} params
 * @param {Object} options
 * @param {function(Function, Function, Function): void} [options.fallback]
 * @param {function(object): boolean} [options.accept]
 * @return {function(): void}
 */
export const connectTimelineStream = (timelineId, channelName, params = {}, options = {}) =>
  connectStream(channelName, params, (dispatch, getState) => {
    const locale = getState().getIn(['meta', 'locale']);
    const member = {
      state: 'new',
      generation: 0,
      timer: null,
      activeGeneration: null,
      catchUpSerial: 0,
    };

    trackTimeline(timelineId, member);

    const isCurrentDisconnect = generation => member.state === 'disconnected' && member.generation === generation;

    const clearTimer = () => {
      if (member.timer !== null) {
        clearTimeout(member.timer);
        member.timer = null;
      }
    };

    const scheduleFallback = (generation, delay) => {
      if (!isCurrentDisconnect(generation) || member.timer !== null) {
        return;
      }

      member.timer = setTimeout(() => {
        member.timer = null;

        if (!isCurrentDisconnect(generation)) {
          return;
        }

        runFallback(generation);
      }, delay);
    };

    const runFallback = generation => {
      if (!isCurrentDisconnect(generation) || typeof options.fallback !== 'function' || member.activeGeneration === generation) {
        return;
      }

      member.activeGeneration = generation;

      let settled = false;
      const done = () => {
        if (settled) {
          return;
        }

        settled = true;

        if (member.activeGeneration === generation) {
          member.activeGeneration = null;
        }

        if (!isCurrentDisconnect(generation)) {
          return;
        }

        scheduleFallback(generation, 20000 + randomUpTo(20000));
      };

      done.current = () => isCurrentDisconnect(generation);
      done.trackFlight = (cancel) => {
        if (member.fallbackFlightCancel && member.fallbackFlightCancel !== cancel) {
          member.fallbackFlightCancel();
        }

        member.fallbackFlightCancel = typeof cancel === 'function' ? cancel : null;
      };

      try {
        options.fallback(dispatch, getState, done);
      } catch (error) {
        done();
      }
    };

    const cancelReconnectRecovery = () => {
      if (member.fallbackFlightCancel) {
        member.fallbackFlightCancel();
        member.fallbackFlightCancel = null;
      }

      if (member.flightCancel) {
        member.flightCancel();
        member.flightCancel = null;
      }

      if (member.recovery) {
        member.recovery.cancel();
        member.recovery = null;
      }
    };

    // The old fallback series stays stopped. Emoji mute reports whether it
    // actually refreshed notifications. This generation then does at most one
    // independent read, and one announcements read, unless that result is 429.
    const recoverUserReconnectGaps = () => {
      cancelReconnectRecovery();

      const serial = ++member.catchUpSerial;
      const current = () => member.state === 'connected' && member.catchUpSerial === serial;
      const recovery = openNotificationRecovery();

      member.recovery = recovery;

      const announcements = () => {
        if (!current()) {
          return;
        }

        dispatch(fetchAnnouncements((error) => {
          if (!current() || fallbackRateLimited(error)) {
            return;
          }
        }));
      };

      const notifications = () => {
        if (!current()) {
          return;
        }

        const notificationState = getState().get('notifications');

        if (!notificationState || typeof notificationState.get !== 'function') {
          announcements();
          return;
        }

        member.flightCancel = followRecoveryNotificationFlight(member, (error) => {
          member.flightCancel = null;

          if (!current() || fallbackRateLimited(error)) {
            return;
          }

          dispatch(expandNotifications({}, (nextError) => {
            if (!current() || fallbackRateLimited(nextError)) {
              return;
            }

            announcements();
          }));
        }, recovery.watchedFlight);
      };

      recovery.listen((result) => {
        if (!current()) {
          return;
        }

        if (result === 'limited') {
          return;
        }

        if (result === 'success') {
          announcements();
          return;
        }

        notifications();
      });

      const sync = dispatch(syncEmojiMutes({
        verify: true,
        reconnect: true,
        notificationRecovery: recovery,
      }));
      const settled = sync && typeof sync.then === 'function' ? sync : Promise.resolve();

      settled.catch(() => {}).then(() => {
        if (!recovery.reported && !recovery.cancelled) {
          recovery.report('skipped');
        }
      }).catch(() => {});
    };

    const handlers = {
      onConnect() {
        if (member.state === 'disposed') {
          return;
        }

        // A repeated open while already connected is not a connection boundary.
        if (member.state === 'connected') {
          clearTimer();
          return;
        }

        const reconnecting = member.state === 'disconnected';

        member.state = 'connected';
        clearTimer();
        dispatch(connectTimeline(timelineId));

        if (channelName === 'user') {
          // A reconnect reports through the recovery below. A second sync here
          // would confirm the preference early and start another notification read.
          if (!reconnecting) {
            dispatch(syncEmojiMutes({ verify: false, reconnect: false })).catch(() => {});
          }

          dispatch(scheduleFiltersRefresh());
          dispatch(retryFilterReconciliation());
          dispatch(refreshExternalFeedCapability());

          if (reconnecting) {
            dispatch(reconcileHeldExternalBoosts({ begin: true, force: true }));
            dispatch(resumeExternalFeedViews({ cause: 'recheck' }));
          } else {
            dispatch(reconcileOpenExternalViews());
          }

          dispatch(bindExternalFeedVisibility());
        }

        if (channelName === 'list' && params.list) {
          if (reconnecting) {
            dispatch(resumeExternalFeedViews({
              cause: 'recheck',
              keys: [`list:${params.list}`],
              targets: [{ type: 'list', id: String(params.list) }],
            }));
          } else {
            dispatch(reconcileExternalFeedView(`list:${params.list}`));
          }
        }

        if (reconnecting) {
          if (channelName === 'user') {
            dispatch(expandHomeTimeline({ visibilities: getHomeVisibilities(getState()), externalReconnect: true }));
            recoverUserReconnectGaps(dispatch, getState);
          }

          if (channelName === 'direct' && !timelineHasConnectedMember(timelineId, member)) {
            dispatch(recoverConversations());
          }

          if (channelName === 'list' && params.list) {
            dispatch(expandListTimeline(params.list, { externalReconnect: true }));
          }
        }
      },

      onDisconnect() {
        if (member.state === 'disposed' || member.state === 'disconnected') {
          return;
        }

        member.state = 'disconnected';
        member.generation += 1;
        member.catchUpSerial += 1;
        cancelReconnectRecovery();

        if (!timelineHasConnectedMember(timelineId, member)) {
          clearDeferredExternalReconnect(timelineId);
          dispatch(disconnectTimeline(timelineId));
        }

        if (channelName === 'user') {
          noteExternalFeedOutage();
        } else if (channelName === 'list' && params.list) {
          noteExternalFeedOutage({ keys: [`list:${params.list}`] });
        }

        if (typeof options.fallback === 'function') {
          scheduleFallback(member.generation, randomUpTo(40000));
        }
      },

      onDispose() {
        if (member.state === 'disposed') {
          return;
        }

        const wasConnected = member.state === 'connected';

        member.state = 'disposed';
        member.generation += 1;
        member.catchUpSerial += 1;
        cancelReconnectRecovery();
        clearTimer();
        untrackTimeline(timelineId, member);

        if (!timelineHasConnectedMember(timelineId, member)) {
          clearDeferredExternalReconnect(timelineId);

          if (wasConnected) {
            dispatch(disconnectTimeline(timelineId));
          }
        }
      },

      onReceive (data) {
        if (member.state === 'disposed') {
          return;
        }

        switch(data.event) {
        case 'filters_changed':
          if (channelName === 'user') dispatch(scheduleFiltersRefresh());
          break;
        case 'update': {
          const status = parseWebUIData(data.payload);

          noteExternalStatusStream(status && status.id);
          dispatch(updateTimeline(timelineId, status, options.accept));
          break;
        }
        case 'status.update': {
          const status = parseWebUIData(data.payload);

          noteExternalStatusStream(status && status.id);
          dispatch(updateStatus(status));
          break;
        }
        case 'delete':
          noteExternalStatusStream(data.payload);
          dispatch(deleteFromTimelines(data.payload));
          break;
        case 'external_feed_changed':
          dispatch(receiveExternalFeedChanged(data.payload));
          break;
        case 'external_link_boost_changed':
          dispatch(receiveExternalLinkBoostChanged(data.payload));
          break;
        case 'expire':
          dispatch(expireFromTimelines(data.payload));
          break;
        case 'scheduled_status':
          dispatch(deleteScheduledStatusSuccess(data.payload));
          break;
        case 'notification':
          dispatch(updateNotifications(parseWebUIData(data.payload), messages, locale));
          break;
        case 'conversation':
          dispatch(updateConversations(parseWebUIData(data.payload)));
          break;
        case 'emoji_reaction':
          const emojiReaction = parseWebUIData(data.payload);
          dispatch(updateEmojiReaction(emojiReaction));
          break;
        case 'emoji_mutes_changed':
          dispatch(syncEmojiMutes({ changed: parseWebUIData(data.payload) })).catch(() => {});
          break;
        case 'emoji_mute_preference':
          dispatch(applyRemoteEmojiMutePreference()).catch(() => {});
          break;
        case 'announcement':
          dispatch(updateAnnouncements(parseWebUIData(data.payload)));
          break;
        case 'announcement.reaction':
          dispatch(updateAnnouncementsReaction(parseWebUIData(data.payload)));
          break;
        case 'announcement.delete':
          dispatch(deleteAnnouncement(data.payload));
          break;
        }
      },
    };

    member.release = () => handlers.onDispose();

    return handlers;
  });

/**
 * @param {Function} dispatch
 * @param {function(): void} done
 */
const refreshHomeTimelineAndNotification = (dispatch, getState, done) => {
  if (!fallbackIsCurrent(done)) {
    finishFallbackChain(done);
    return;
  }

  const visibilities = getHomeVisibilities(getState());

  // since_id cannot see an external id that landed behind the loaded top.
  // The loaded-range reconcile pages that interior with max_id.
  dispatch(resumeExternalFeedViews({ cause: 'fallback', keys: ['home'], targets: [{ type: 'home' }] }));
  dispatch(expandHomeTimeline({ visibilities }, (error) => {
    continueIndependentFallback(done, error, () => {
      dispatch(expandNotifications({ followFlight: done }, (notifyError) => {
        continueIndependentFallback(done, notifyError, () => {
          dispatch(fetchAnnouncements((announceError) => {
            finishFallbackChain(done, announceError);
          }));
        });
      }));
    });
  }));
};

const refreshListTimeline = (listId) => (dispatch, getState, done) => {
  if (typeof getState !== 'function' || !fallbackIsCurrent(done)) {
    finishFallbackChain(done);
    return;
  }

  dispatch(resumeExternalFeedViews({
    cause: 'fallback',
    keys: [`list:${listId}`],
    targets: [{ type: 'list', id: String(listId) }],
  }));
  dispatch(expandListTimeline(listId, {}, (error) => {
    finishFallbackChain(done, error);
  }));
};

/**
 * @return {function(): void}
 */
// Disposes every live timeline subscription, including its fallback timer.
export const disposeStreamingTimelineMembersForTests = () => {
  const live = [];

  timelineMembers.forEach(members => {
    members.forEach(member => live.push(member));
  });

  live.forEach(member => {
    if (member.state !== 'disposed' && typeof member.release === 'function') {
      member.release();
    }
  });
};

export const connectUserStream = () =>
  connectTimelineStream('home', 'user', {}, { fallback: refreshHomeTimelineAndNotification });

/**
 * @param {string} domain
 * @param {Object} options
 * @param {boolean} [options.onlyMedia]
 * @param {boolean} [options.withoutMedia]
 * @param {boolean} [options.withoutBot]
 * @return {function(): void}
 */
export const connectDomainStream = (domain, { onlyMedia, withoutMedia, withoutBot } = {}) =>
  connectTimelineStream(`domain${withoutBot ? ':nobot' : ':bot'}${withoutMedia ? ':nomedia' : ''}${onlyMedia ? ':media' : ''}:${domain}`, `public:domain${withoutBot ? ':nobot' : ':bot'}${withoutMedia ? ':nomedia' : ''}${onlyMedia ? ':media' : ''}`, { domain: domain });

/**
 * @param {string} id
 * @param {Object} options
 * @param {boolean} [options.onlyMedia]
 * @param {boolean} [options.withoutMedia]
 * @param {string} [options.tagged]
 * @return {function(): void}
 */
export const connectGroupStream = (id, { onlyMedia, withoutMedia, tagged } = {}) =>
  connectTimelineStream(`group:${id}${withoutMedia ? ':nomedia' : ''}${onlyMedia ? ':media' : ''}${tagged ? `:${tagged}` : ''}`, `group${withoutMedia ? ':nomedia' : ''}${onlyMedia ? ':media' : ''}`, { id: id, tagged: tagged });

/**
 * @param {Object} options
 * @param {boolean} [options.onlyRemote]
 * @param {boolean} [options.onlyMedia]
 * @param {boolean} [options.withoutMedia]
 * @param {boolean} [options.withoutBot]
 * @return {function(): void}
 */
export const connectPublicStream = ({ onlyMedia, withoutMedia, withoutBot, onlyRemote } = {}) =>
  connectTimelineStream(`public${onlyRemote ? ':remote' : ''}${withoutBot ? ':nobot' : ':bot'}${withoutMedia ? ':nomedia' : ''}${onlyMedia ? ':media' : ''}`, `public${onlyRemote ? ':remote' : ''}${withoutBot ? ':nobot' : ':bot'}${withoutMedia ? ':nomedia' : ''}${onlyMedia ? ':media' : ''}`);

/**
 * @param {string} columnId
 * @param {string} tagName
 * @param {function(object): boolean} accept
 * @return {function(): void}
 */
export const connectHashtagStream = (columnId, tagName, accept) =>
  connectTimelineStream(`hashtag:${columnId}`, 'hashtag', { tag: tagName }, { accept });

/**
 * @return {function(): void}
 */
export const connectDirectStream = () =>
  connectTimelineStream('direct', 'direct');

/**
 * @param {string} listId
 * @return {function(): void}
 */
export const connectListStream = listId =>
  connectTimelineStream(`list:${listId}`, 'list', { list: listId }, { fallback: refreshListTimeline(listId) });
