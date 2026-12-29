import { createSelector } from 'reselect';
import { List as ImmutableList, Map as ImmutableMap } from 'immutable';
import { me, enableLimitedTimeline, hideDirectFromTimeline, hidePersonalFromTimeline, maxFrequentlyUsedEmojis } from '../initial_state';
import { buildCustomEmojis, categoriesFromEmojis } from 'mastodon/features/emoji/emoji';
import { getFrequentlyUsedEmojiIds } from 'mastodon/features/emoji/frequently_used_emojis';
import { toServerSideType } from 'mastodon/utils/filters';
import { mediaStatusFiltered } from 'mastodon/utils/media_filter_visibility';

const getAccountBase         = (state, id) => state.getIn(['accounts', id], null);
const getAccountCounters     = (state, id) => state.getIn(['accounts_counters', id], null);
const getAccountRelationship = (state, id) => state.getIn(['relationships', id], null);
const getAccountMoved        = (state, id) => state.getIn(['accounts', state.getIn(['accounts', id, 'moved'])]);

export const makeGetAccount = () => {
  return createSelector([getAccountBase, getAccountCounters, getAccountRelationship, getAccountMoved], (base, counters, relationship, moved) => {
    if (base === null) {
      return null;
    }

    return base.merge(counters).withMutations(map => {
      map.set('relationship', relationship);
      map.set('moved', moved);
    });
  });
};

const filterContexts = new WeakMap();
const emptyFilters = ImmutableMap();

const getFilters = (state, { contextType }) => {
  if (!contextType) return null;

  const serverSideType = toServerSideType(contextType);
  const filters = state.get('filters', emptyFilters);
  const now = Date.now();
  let contexts = filterContexts.get(filters);
  if (!contexts) {
    contexts = new Map();
    filterContexts.set(filters, contexts);
  }
  const cached = contexts.get(serverSideType);
  if (cached && now >= cached.at && now < cached.expiresAt) return cached.filters;

  let nextExpiry = Infinity;
  const active = filters.filter(filter => {
    const context = filter.get('context');
    const expiresAt = filter.get('expires_at');

    if (!context || !context.includes(serverSideType) || expiresAt !== null && !(expiresAt > now)) return false;
    if (expiresAt !== null) nextExpiry = Math.min(nextExpiry, Number(expiresAt));
    return true;
  });
  // Shared by row selectors until definitions or the next absolute expiry
  // change. Otherwise every unrelated Redux action re-renders every row.
  contexts.set(serverSideType, { filters: active, expiresAt: nextExpiry, at: now });
  return active;
};

export const makeGetStatus = () => {
  return createSelector(
    [
      (state, { id }) =>                               state.getIn(['statuses', id], null),
      (state, { id }) => state.getIn(['accounts',      state.getIn(['statuses', id,                                                                             'account'])], null),
      (state, { id }) => state.getIn(['accounts',      state.getIn(['statuses', id,                                                                             'account']), 'moved'], null),
      (state, { id }) => state.getIn(['relationships', state.getIn(['statuses', id,                                                                             'account'])], null),

      (state, { id }) =>                               state.getIn(['statuses', state.getIn(['statuses', id,                                      'reblog'])], null),
      (state, { id }) => state.getIn(['accounts',      state.getIn(['statuses', state.getIn(['statuses', id,                                      'reblog']),   'account'])], null),
      (state, { id }) => state.getIn(['accounts',      state.getIn(['statuses', state.getIn(['statuses', id,                                      'reblog']),   'account']), 'moved'], null),
      (state, { id }) => state.getIn(['relationships', state.getIn(['statuses', state.getIn(['statuses', id,                                      'reblog']),   'account'])], null),

      (state, { id }) =>                               state.getIn(['statuses', state.getIn(['statuses', id,                                      'quote_id'])], null),
      (state, { id }) => state.getIn(['accounts',      state.getIn(['statuses', state.getIn(['statuses', id,                                      'quote_id']), 'account'])], null),
      (state, { id }) => state.getIn(['accounts',      state.getIn(['statuses', state.getIn(['statuses', id,                                      'quote_id']), 'account']), 'moved'], null),
      (state, { id }) => state.getIn(['relationships', state.getIn(['statuses', state.getIn(['statuses', id,                                      'quote_id']), 'account'])], null),

      (state, { id }) =>                               state.getIn(['statuses', state.getIn(['statuses', state.getIn(['statuses', id, 'reblog']), 'quote_id'])], null),
      (state, { id }) => state.getIn(['accounts',      state.getIn(['statuses', state.getIn(['statuses', state.getIn(['statuses', id, 'reblog']), 'quote_id']), 'account'])], null),
      (state, { id }) => state.getIn(['accounts',      state.getIn(['statuses', state.getIn(['statuses', state.getIn(['statuses', id, 'reblog']), 'quote_id']), 'account']), 'moved'], null),
      (state, { id }) => state.getIn(['relationships', state.getIn(['statuses', state.getIn(['statuses', state.getIn(['statuses', id, 'reblog']), 'quote_id']), 'account'])], null),

      getFilters,
      (state, { id }) => state.getIn(['filterMatches', 'entries', id]),
      (state, { id }) => {
        const reblogId = state.getIn(['statuses', id, 'reblog']);

        if (typeof reblogId !== 'string' && typeof reblogId !== 'number') {
          return null;
        }

        return state.getIn(['filterMatches', 'entries', String(reblogId)]) || null;
      },
      state => state.getIn(['filterMatches', 'generation'], 0),
    ],

    (
      statusBase,
      accountBase,
      moved,
      relationship,

      statusReblog,
      accountReblog,
      reblogMoved,
      reblogRelationship,

      statusQuote,
      accountQuote,
      quoteMoved,
      quoteRelationship,

      statusReblogQuote,
      accountReblogQuote,
      reblogQuoteMoved,
      reblogQuoteRelationship,

      filters,
      filterMatch,
      reblogFilterMatch,
      filterGeneration,
    ) => {
      if (!statusBase || !accountBase) {
        return null;
      }

      let matchedFilters = false;

      if ((accountReblog || accountBase).get('id') !== me && filters) {
        const overlayResults = (match) => {
          if (!match || !match.get || match.get('resultGeneration') !== filterGeneration || !match.has('filterIds')) {
            return null;
          }

          return match.get('filterIds').map(filterId => ImmutableMap({ filter: filterId }));
        };
        const ownOverlay = overlayResults(filterMatch);
        const reblogOverlay = overlayResults(reblogFilterMatch);
        let filterResults;

        if (ownOverlay) {
          filterResults = ownOverlay;
        } else if (reblogOverlay) {
          const wrapperId = String(statusBase.get('id'));
          const filterIdOf = (result) => {
            const filter = result && result.get && result.get('filter');

            if (filter && filter.get) {
              return String(filter.get('id') || '');
            }

            return filter === undefined || filter === null ? '' : String(filter);
          };
          const listed = (value) => value && value.some;
          const covered = new Set(reblogOverlay.map(filterIdOf).toArray());
          const statusRules = (statusBase.get('filtered') || ImmutableList()).filter(result => {
            const filterId = filterIdOf(result);

            if (!filterId || covered.has(filterId) || !listed(result.get('status_matches'))) {
              return false;
            }

            if (!result.get('status_matches').some(id => String(id) === wrapperId)) {
              return false;
            }

            const definition = filters.get(filterId);

            if (!definition || !definition.get) {
              return false;
            }

            // A full definition lists every status rule. A wrapper id that is
            // no longer listed is a stale page result. A payload without
            // `statuses` keeps a match that names this wrapper.
            if (definition.has('statuses')) {
              const rules = definition.get('statuses');

              if (!listed(rules) || !rules.some(rule => rule && rule.get && String(rule.get('status_id')) === wrapperId)) {
                return false;
              }
            }

            covered.add(filterId);
            return true;
          });

          filterResults = reblogOverlay.concat(statusRules);
        } else {
          filterResults = statusReblog?.get('filtered') || statusBase.get('filtered') || ImmutableList();
        }

        if (filterResults.some(result => filters.getIn([result.get('filter'), 'filter_action']) === 'hide')) {
          return null;
        }

        filterResults = filterResults.filter(result => filters.has(result.get('filter')));

        if (!filterResults.isEmpty()) {
          matchedFilters = filterResults.map(result => filters.getIn([result.get('filter'), 'title']));
        }
      }

      if (statusReblogQuote && accountReblogQuote) {
        accountReblogQuote = accountReblogQuote.withMutations(map => {
          map.set('relationship', reblogQuoteRelationship);
          map.set('moved', reblogQuoteMoved);
        });
        statusReblogQuote = statusReblogQuote.withMutations(map => {
          map.set('account', accountReblogQuote);
        });
      }

      if (statusReblog  && accountReblog) {
        accountReblog = accountReblog.withMutations(map => {
          map.set('relationship', reblogRelationship);
          map.set('moved', reblogMoved);
        });
        statusReblog = statusReblog.withMutations(map => {
          map.set('quote', statusReblogQuote);
          map.set('account', accountReblog);
        });
      }

      if (statusQuote && accountQuote) {
        accountQuote = accountQuote.withMutations(map => {
          map.set('relationship', quoteRelationship);
          map.set('moved', quoteMoved);
        });
        statusQuote = statusQuote.withMutations(map => {
          map.set('account', accountQuote);
        });
      }

      accountBase = accountBase.withMutations(map => {
        map.set('relationship', relationship);
        map.set('moved', moved);
      });

      statusBase = statusBase.withMutations(map => {
        map.set('reblog', statusReblog);
        map.set('quote', statusQuote);
        map.set('account', accountBase);
        map.set('matched_filters', matchedFilters);
      });

      return statusBase;
    },
  );
};

export const makeGetPictureInPicture = () => {
  return createSelector([
    (state, { id }) => state.get('picture_in_picture').statusId === id,
    (state) => state.getIn(['meta', 'layout']) !== 'mobile',
  ], (inUse, available) => ImmutableMap({
    inUse: inUse && available,
    available,
  }));
};

const getAlertsBase = state => state.get('alerts');

export const getAlerts = createSelector([getAlertsBase], (base) => {
  let arr = [];

  base.forEach(item => {
    arr.push({
      message: item.get('message'),
      message_values: item.get('message_values'),
      title: item.get('title'),
      key: item.get('key'),
      dismissAfter: 5000,
      barStyle: {
        zIndex: 200,
      },
    });
  });

  return arr;
});

export const makeGetNotification = () => {
  return createSelector([
    (_, base)             => base,
    (state, _, accountId) => state.getIn(['accounts', accountId]),
    (state, _, targetAccountId) => targetAccountId ? state.getIn(['accounts', targetAccountId]) : null,
  ], (base, account, target_account) => {
    return base.set('account', account).set('target_account', target_account);
  });
};

export const getAccountGallery = createSelector([
  (state, id, tagged) => state.getIn(['timelines', `account:${id}:media${tagged ? `:${tagged.toLocaleLowerCase()}` : ''}`, 'items'], ImmutableList()),
  state       => state.get('statuses'),
  (state, id) => state.getIn(['accounts', id]),
], (statusIds, statuses, account) => accountGalleryAttachments(statusIds, statuses, account));

// The account gallery chooses a tag locally, without modifying persisted
// account settings. This helper works for either tagged timeline's Redux IDs.
export const accountGalleryAttachments = (statusIds, statuses, account, filterInfo = {}) => {
  let medias = ImmutableList();

  if (!account) {
    return medias;
  }

  statusIds.forEach(statusId => {
    if (statusId === null) {
      medias = medias.push(null);
      return;
    }

    const status = statuses.get(statusId);
    if (status && status.get('media_attachments') && !mediaStatusFiltered(status, null, statusId, 'account', filterInfo)) {
      medias = medias.concat(status.get('media_attachments').map(media => media.set('status', status).set('account', account)));
    }
  });

  return medias;
};

// Visibilities for the home column. They follow settings.home.shows and the
// instance flags. A mix source keeps its own shows snapshot and must not use
// this selector, or changing the home column would change that mix.
export const getHomeVisibilities = createSelector(
  state => state.getIn(['settings', 'home', 'shows']),
  state => state.getIn(['externalFeeds', 'permitted']) === true,
  (shows, externalFeeds) => {
    const list = (!enableLimitedTimeline ? [
      'public',
      'unlisted',
      'private',
      'limited',
      !hideDirectFromTimeline ? 'direct'  : null,
      !hidePersonalFromTimeline ? 'personal' : null,
    ] : [
      'public',
      'unlisted',
      shows.get('private') ? 'private' : null,
      shows.get('limited') ? 'limited' : null,
      shows.get('direct') && !hideDirectFromTimeline ? 'direct'  : null,
      shows.get('personal') && !hidePersonalFromTimeline ? 'personal' : null,
    ]).filter(x => !!x);

    if (externalFeeds) {
      list.push('external');
    }

    return list;
  },
);

export const getLimitedVisibilities = createSelector(
  state => state.getIn(['settings', 'limited', 'shows']),
  shows => !enableLimitedTimeline ? [] : [
    shows.get('private') ? 'private' : null,
    shows.get('limited') ? 'limited' : null,
    shows.get('direct')  ? 'direct'  : null,
    shows.get('personal') ? 'personal' : null,
  ].filter(x => !!x),
);

export const getPersonalVisibilities = createSelector(
  state => state.getIn(['settings', 'personal', 'shows']),
);

export const getPickersEmoji = createSelector(
  state => state.get('custom_emojis'),
  custom_emojis => {
    const emojis = custom_emojis.filter(e => e.get('visible_in_picker'));

    return ImmutableMap({
      custom_emojis: buildCustomEmojis(emojis),
      categories: categoriesFromEmojis(emojis),
    });
  },
);

export const getFrequentlyUsedEmojis = createSelector([
  state => state.getIn(['settings', 'frequentlyUsedEmojis'], ImmutableMap()),
], emojiCounters => getFrequentlyUsedEmojiIds(emojiCounters, maxFrequentlyUsedEmojis));

