import {
  expandAccountMediaTimeline,
  expandAccountTimeline,
  expandAccountFeaturedTimeline,
  expandDomainTimeline,
  expandGroupTimeline,
  expandHashtagTimeline,
  expandHomeTimeline,
  expandLimitedTimeline,
  expandListTimeline,
  expandPersonalTimeline,
  expandPublicTimeline,
} from 'mastodon/actions/timelines';
import { fetchFavouritedStatuses, expandFavouritedStatuses } from 'mastodon/actions/favourites';
import { fetchBookmarkedStatuses, expandBookmarkedStatuses } from 'mastodon/actions/bookmarks';
import { fetchEmojiReactionedStatuses, expandEmojiReactionedStatuses } from 'mastodon/actions/emoji_reactions';
import { loadMixTimeline } from 'mastodon/actions/mix_timelines';
import { fetchPostingContext } from 'mastodon/actions/posting_contexts';
import { fetchAccount } from 'mastodon/actions/accounts';
import { connectPublicStream, connectDomainStream, connectGroupStream, connectHashtagStream, connectListStream } from 'mastodon/actions/streaming';
import { List as ImmutableList } from 'immutable';

const plainParams = (source) => {
  const params = source.get('expandParams');
  return params && params.toJS ? params.toJS() : {};
};

const findMix = (state, id) => {
  if (!id) {
    return null;
  }

  return state.getIn(['settings', 'mixes'], ImmutableList()).find(item => item && String(item.get('id')) === String(id)) || null;
};

export const expandFullscreenSource = (dispatch, getState, source, maxId) => {
  if (!source) {
    return;
  }

  const expand = source.get('expand');
  const params = plainParams(source);

  switch (expand) {
  case 'home':
    dispatch(expandHomeTimeline({ ...params, maxId }));
    return;
  case 'public':
    dispatch(expandPublicTimeline({ ...params, maxId }));
    return;
  case 'domain':
    dispatch(expandDomainTimeline(params.domain, { ...params, maxId }));
    return;
  case 'limited':
    dispatch(expandLimitedTimeline({ ...params, maxId }));
    return;
  case 'personal':
    dispatch(expandPersonalTimeline({ ...params, maxId }));
    return;
  case 'list':
    dispatch(expandListTimeline(params.id, { ...params, maxId }));
    return;
  case 'hashtag':
    dispatch(expandHashtagTimeline(params.id, { ...params, tags: params.tags || {}, maxId }));
    return;
  case 'group':
    dispatch(expandGroupTimeline(params.id, { ...params, maxId }));
    return;
  case 'account':
    dispatch(expandAccountTimeline(params.accountId, { ...params, maxId, onlyMedia: false }));
    return;
  case 'account_media':
    dispatch(expandAccountMediaTimeline(params.accountId, { maxId, tagged: params.tagged, includeExternalMedia: true }));
    return;
  case 'favourites':
    if (getState().getIn(['status_lists', source.get('listKey'), 'queryKey']) === source.get('queryKey')) dispatch(expandFavouritedStatuses({ listKey: source.get('listKey') }));
    return;
  case 'bookmarks':
    if (getState().getIn(['status_lists', source.get('listKey'), 'queryKey']) === source.get('queryKey')) dispatch(expandBookmarkedStatuses({ listKey: source.get('listKey') }));
    return;
  case 'emoji_reactions':
    if (getState().getIn(['emoji_reactioned_statuses', 'lists', source.get('listKey'), 'queryKey']) === source.get('queryKey')) dispatch(expandEmojiReactionedStatuses(source.get('listKey')));
    return;
  case 'mix':
    dispatch(loadMixTimeline(source.get('mixColumnKey'), findMix(getState(), source.get('mixId')), { extend: true, preserveDisplayMode: true }));
    return;
  default:
  }
};

// Opening a source that is not mounted behind the overlay must bootstrap its
// data and own its stream subscription. Normal column state/cursors are kept.
export function startFullscreenSource (dispatch, getState, source) {
  const state = getState();
  const expand = source.get('expand');
  const params = plainParams(source);
  const listKey = source.get('listKey');
  const releases = [];
  const retain = action => {
    const release = dispatch(action);
    if (typeof release === 'function') releases.push(release);
  };
  if (['favourites', 'bookmarks', 'emoji_reactions'].includes(expand)) {
    const record = expand === 'emoji_reactions' ? state.getIn(['emoji_reactioned_statuses', 'lists', listKey]) : state.getIn(['status_lists', listKey]);
    if (!record || record.get('queryKey') !== source.get('queryKey') || ((record.get('stale') || !record.get('loaded')) && !record.get('isLoading'))) {
      const fetch = { favourites: fetchFavouritedStatuses, bookmarks: fetchBookmarkedStatuses, emoji_reactions: fetchEmojiReactionedStatuses }[expand];
      dispatch(fetch({ ...params, listKey }));
    }
  } else if (expand === 'mix') {
    const mix = findMix(state, source.get('mixId'));
    if (mix && !state.getIn(['mix_timelines', source.get('mixColumnKey')])) {
      dispatch(loadMixTimeline(source.get('mixColumnKey'), mix, { preserveDisplayMode: true }));
    }
  } else {
    const key = source.get('dataTimelineId');
    const record = key && state.getIn(['timelines', key]);
    if (expand && (!record || (!record.get('isLoading') && (!record.get('online') || (!record.get('items')?.size && record.get('hasMore') !== false))))) {
      expandFullscreenSource(dispatch, getState, source);
    }
    if (params.accountId) {
      dispatch(fetchAccount(params.accountId));
      if (source.get('featuredTimelineId') && !state.getIn(['timelines', source.get('featuredTimelineId')])) {
        dispatch(expandAccountFeaturedTimeline(params.accountId, { tagged: params.tagged }));
      }
    }
    switch (expand) {
    case 'public': retain(connectPublicStream(params)); break;
    case 'domain': retain(connectDomainStream(params.domain, params)); break;
    case 'group':
      dispatch(fetchAccount(params.id));
      dispatch(fetchPostingContext(params.id));
      retain(connectGroupStream(params.id, params));
      break;
    case 'list': retain(connectListStream(params.id)); break;
    case 'hashtag': {
      const tags = params.tags || {};
      const values = key => (tags[key] || []).map(tag => tag.value);
      for (const tag of [params.id, ...values('any')]) {
        retain(connectHashtagStream(params.id, tag, status => {
          const names = (status.tags || []).map(tag => tag.name);
          return values('all').every(name => names.includes(name)) && values('none').every(name => !names.includes(name));
        }));
      }
      break;
    }
    default:
    }
  }
  return () => releases.forEach(release => release());
}
