import { defineMessages } from 'react-intl';
import { resolveFullscreenSource } from './sources';

const messages = defineMessages({
  home: { id: 'column.home', defaultMessage: 'Home' },
  public: { id: 'column.public', defaultMessage: 'Federated timeline' },
  remote: { id: 'fullscreen_column.remote', defaultMessage: 'Remote timeline' },
  limited: { id: 'column.limited', defaultMessage: 'Limited home' },
  personal: { id: 'column.personal', defaultMessage: 'Personal home' },
  favourites: { id: 'column.favourites', defaultMessage: 'Favourites' },
  bookmarks: { id: 'column.bookmarks', defaultMessage: 'Bookmarks' },
  reactions: { id: 'column.emoji_reactions', defaultMessage: 'EmojiReactions' },
  account: { id: 'column.account', defaultMessage: 'Account' },
  list: { id: 'column.lists', defaultMessage: 'Lists' },
  mix: { id: 'column.mixes', defaultMessage: 'Mix' },
  group: { id: 'column.group', defaultMessage: 'Group timeline' },
  domain: { id: 'fullscreen_column.domain', defaultMessage: 'Domain timeline' },
  pinned: { id: 'fullscreen_column.pinned_source', defaultMessage: '{title} (pinned)' },
  hashtag: { id: 'fullscreen_column.hashtag', defaultMessage: 'Hashtag timeline' },
});

const types = {
  HOME: ['home', 'home'],
  PUBLIC: ['public', 'public'],
  REMOTE: ['public', 'remote'],
  LIMITED: ['limited', 'limited'],
  PERSONAL: ['personal', 'personal'],
  FAVOURITES: ['favourited_statuses', 'favourites'],
  BOOKMARKS: ['bookmarked_statuses', 'bookmarks'],
  EMOJI_REACTIONS: ['emoji_reactioned_statuses', 'reactions'],
  LIST: ['list', 'list'],
  MIX: ['mixTimeline', 'mix'],
  GROUP: ['group', 'group'],
  DOMAIN: ['domain', 'domain'],
  HASHTAG: ['hashtag', 'hashtag'],
};

const allowed = (state, type) => {
  if (type === 'PUBLIC' || type === 'REMOTE') return state.getIn(['meta', 'enable_federated_timeline'], true);
  if (type === 'LIMITED') return state.getIn(['meta', 'enable_limited_timeline'], false);
  if (type === 'PERSONAL') return state.getIn(['meta', 'enable_personal_timeline'], false);
  return !!types[type];
};

const accountLabel = (state, id) => state.getIn(['accounts', String(id), 'acct']);

/** The switcher uses the same resolver as the column expand button. No new
 * column is pinned, and navigation never changes the background route. */
export function fullscreenChoices (state, intl) {
  const choices = [];
  const keys = new Set();
  const pinnedTypes = new Set();
  const pinnedLists = new Set();
  const pinnedMixes = new Set();
  const label = name => intl.formatMessage(messages[name]);
  const append = input => {
    const source = resolveFullscreenSource(state, input);
    if (!source || keys.has(source.sourceKey)) return;
    if (source.kind === 'mix' && !state.getIn(['mix_timelines', source.mixColumnKey])) return;
    keys.add(source.sourceKey);
    choices.push({ key: source.sourceKey, title: input.title, input });
  };

  state.getIn(['settings', 'columns'])?.forEach(column => {
    const type = column.get('id');
    if (!allowed(state, type)) return;
    const [layoutScope, message] = types[type];
    const params = column.get('params');
    const id = params?.get('id');
    let detail;
    if (type === 'LIST') detail = state.getIn(['lists', String(id), 'title']) || id;
    else if (type === 'MIX') detail = state.getIn(['settings', 'mixes'])?.find(item => String(item.get('id')) === String(id))?.get('title') || id;
    else if (type === 'GROUP') detail = accountLabel(state, id) || id;
    else if (type === 'DOMAIN') detail = params?.get('domain');
    else if (type === 'HASHTAG') detail = '#' + id;
    const name = detail ? label(message) + ': ' + detail : label(message);
    const title = intl.formatMessage(messages.pinned, { title: name });
    append({ layoutScope, columnId: column.get('uuid'), pathname: '/', title });
    pinnedTypes.add(type);
    if (type === 'LIST') pinnedLists.add(String(id));
    if (type === 'MIX') pinnedMixes.add(String(id));
  });

  for (const type of ['HOME', 'PUBLIC', 'LIMITED', 'PERSONAL', 'FAVOURITES', 'BOOKMARKS', 'EMOJI_REACTIONS']) {
    if (!allowed(state, type) || pinnedTypes.has(type)) continue;
    const [layoutScope, message] = types[type];
    const pathname = { HOME: '/timelines/home', PUBLIC: '/timelines/public', LIMITED: '/timelines/limited', PERSONAL: '/timelines/personal', FAVOURITES: '/favourites', BOOKMARKS: '/bookmarks', EMOJI_REACTIONS: '/emoji_reactions' }[type];
    append({ layoutScope, pathname, title: label(message) });
  }
  state.get('lists')?.forEach((list, id) => {
    if (!list || pinnedLists.has(String(id))) return;
    append({ layoutScope: 'list', params: { id }, pathname: '/', title: label('list') + ': ' + list.get('title') });
  });
  state.getIn(['settings', 'mixes'])?.forEach(mix => {
    const id = mix.get('id');
    if (pinnedMixes.has(String(id))) return;
    append({ layoutScope: 'mixTimeline', params: { id }, pathname: '/', title: label('mix') + ': ' + (mix.get('title') || id) });
  });
  const me = state.getIn(['meta', 'me']);
  if (me) append({ layoutScope: 'account', params: { accountId: me, posts: true }, pathname: '/', title: accountLabel(state, me) ? '@' + accountLabel(state, me) : label('account') });
  return choices;
}

export function fullscreenAccountChoice (state, path) {
  const group = path.match(/^\/timelines\/groups\/([^/?#]+)$/);
  const match = group || path.match(/^\/accounts\/([^/?#]+)(?:\/posts)?$/);
  if (!match) return null;
  let id;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  const acct = accountLabel(state, id);
  // Status account links refer to already imported account records. Keep
  // other profile/deep-link navigation in the existing detail overlay.
  if (!acct) return null;
  return group ? { layoutScope: 'group', params: { id }, pathname: '/', title: '@' + acct } : { layoutScope: 'account', params: { accountId: id, posts: true }, pathname: '/', title: '@' + acct };
}
