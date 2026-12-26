import { fromJS } from 'immutable';

import { makeGetStatus } from '../index';

jest.mock('../../initial_state', () => ({
  me: 'me',
  enableLimitedTimeline: false,
  hideDirectFromTimeline: false,
  hidePersonalFromTimeline: false,
  maxFrequentlyUsedEmojis: 16,
}));

jest.mock('mastodon/features/emoji/emoji', () => ({
  buildCustomEmojis: () => [],
  categoriesFromEmojis: () => [],
}));

const getStatus = makeGetStatus();

const warnFilter = {
  id: '1',
  title: 'spoiler',
  context: ['home'],
  filter_action: 'warn',
  expires_at: null,
};

const buildState = ({ filters = {}, status, reblog, account, reblogAccount }) => fromJS({
  filters,
  statuses: {
    [status.id]: status,
    ...(reblog ? { [reblog.id]: reblog } : {}),
  },
  accounts: {
    [account.id]: account,
    ...(reblogAccount ? { [reblogAccount.id]: reblogAccount } : {}),
  },
  relationships: {},
});

const otherAccount = { id: 'other' };
const selfAccount = { id: 'me' };

const baseStatus = (overrides = {}) => ({
  id: 's1',
  account: otherAccount.id,
  reblog: null,
  quote_id: null,
  filtered: [{ filter: '1' }],
  ...overrides,
});

describe('makeGetStatus FilterResult pipeline', () => {
  it('keeps a warn-filtered status and sets matched_filters to the filter title', () => {
    const state = buildState({
      filters: { 1: warnFilter },
      status: baseStatus(),
      account: otherAccount,
    });

    const result = getStatus(state, { id: 's1', contextType: 'home' });

    expect(result).not.toBeNull();
    expect(result.get('matched_filters').toJS()).toEqual(['spoiler']);
    expect(result.getIn(['filtered', 0, 'filter'])).toEqual('1');
  });

  it('returns null for a hide filter in the current context', () => {
    const state = buildState({
      filters: { 1: { ...warnFilter, filter_action: 'hide' } },
      status: baseStatus(),
      account: otherAccount,
    });

    expect(getStatus(state, { id: 's1', contextType: 'home' })).toBeNull();
  });

  it('does not apply a filter whose context does not match', () => {
    const state = buildState({
      filters: { 1: { ...warnFilter, context: ['notifications'] } },
      status: baseStatus(),
      account: otherAccount,
    });

    const result = getStatus(state, { id: 's1', contextType: 'home' });

    expect(result).not.toBeNull();
    expect(result.get('matched_filters')).toEqual(false);
  });

  it('does not apply an expired filter', () => {
    const state = buildState({
      filters: { 1: { ...warnFilter, expires_at: Date.now() - 60_000 } },
      status: baseStatus(),
      account: otherAccount,
    });

    const result = getStatus(state, { id: 's1', contextType: 'home' });

    expect(result).not.toBeNull();
    expect(result.get('matched_filters')).toEqual(false);
  });

  it('collects titles from multiple matched filters', () => {
    const state = buildState({
      filters: {
        1: warnFilter,
        2: { id: '2', title: 'politics', context: ['home'], filter_action: 'warn', expires_at: null },
      },
      status: baseStatus({ filtered: [{ filter: '1' }, { filter: '2' }] }),
      account: otherAccount,
    });

    const result = getStatus(state, { id: 's1', contextType: 'home' });

    expect(result.get('matched_filters').toJS()).toEqual(['spoiler', 'politics']);
  });

  it('ignores unknown filter IDs without crashing', () => {
    const state = buildState({
      filters: { 1: warnFilter },
      status: baseStatus({ filtered: [{ filter: 'missing' }] }),
      account: otherAccount,
    });

    const result = getStatus(state, { id: 's1', contextType: 'home' });

    expect(result).not.toBeNull();
    expect(result.get('matched_filters')).toEqual(false);
  });

  it('uses a current reblog overlay, then the wrapper status-id rule, before raw filtered', () => {
    const select = makeGetStatus();
    const props = { id: 's1', contextType: 'home' };
    const hide = { id: '9', title: 'Spam', context: ['home'], filter_action: 'hide', expires_at: null };
    const reblogAccount = { id: 'author' };
    const base = buildState({
      filters: { 1: warnFilter, 9: hide },
      status: baseStatus({
        filtered: [{ filter: '9', status_matches: ['s1'] }],
        reblog: 's2',
      }),
      reblog: {
        id: 's2',
        account: reblogAccount.id,
        reblog: null,
        quote_id: null,
        filtered: [{ filter: '1' }],
      },
      account: otherAccount,
      reblogAccount,
    });
    const hiding = base.set('filterMatches', fromJS({
      generation: 2,
      entries: { s2: { resultGeneration: 2, filterIds: ['9'] } },
    }));

    expect(select(hiding, props)).toBeNull();

    const cleared = hiding.setIn(['filterMatches', 'entries', 's2', 'filterIds'], fromJS([]));
    const ruled = select(cleared, props);

    expect(ruled).toBeNull();
    expect(select(cleared, props)).toBe(ruled);

    const withoutRule = cleared.setIn(['statuses', 's1', 'filtered'], fromJS([]));
    const shown = select(withoutRule, props);

    expect(shown).not.toBeNull();
    expect(shown.get('matched_filters')).toEqual(false);
    expect(select(withoutRule, props)).toBe(shown);

    const ownEmpty = withoutRule.setIn(['filterMatches', 'entries', 's1'], fromJS({
      resultGeneration: 2,
      filterIds: [],
    })).setIn(['filterMatches', 'entries', 's2', 'filterIds'], fromJS(['9']));

    expect(select(ownEmpty, props)).not.toBeNull();

    const stale = hiding.setIn(['filterMatches', 'generation'], 3);

    expect(select(stale, props).get('matched_filters').toJS()).toEqual(['spoiler']);
  });

  it('ignores an original-post status id and a wrapper rule the definition no longer lists', () => {
    const select = makeGetStatus();
    const props = { id: 's1', contextType: 'home' };
    const hide = {
      id: '9',
      title: 'Spam',
      context: ['home'],
      filter_action: 'hide',
      expires_at: null,
      keywords: [{ keyword: 'kept', whole_word: false }],
      statuses: [{ id: 'fs1', status_id: 's1' }],
    };
    const reblogAccount = { id: 'author' };
    const stateFor = (statusMatches, definition) => buildState({
      filters: { 1: warnFilter, 9: definition },
      status: baseStatus({
        filtered: [{ filter: '9', status_matches: statusMatches }],
        reblog: 's2',
      }),
      reblog: {
        id: 's2',
        account: reblogAccount.id,
        reblog: null,
        quote_id: null,
        filtered: [{ filter: '1' }],
      },
      account: otherAccount,
      reblogAccount,
    }).set('filterMatches', fromJS({
      generation: 2,
      entries: { s2: { resultGeneration: 2, filterIds: [] } },
    }));

    expect(select(stateFor(['s1'], hide), props)).toBeNull();
    expect(select(stateFor(['s2'], hide), props)).not.toBeNull();
    expect(select(stateFor(['s2', 's1'], hide), props)).toBeNull();
    expect(select(stateFor(['s1'], { ...hide, statuses: [{ id: 'fs-other', status_id: 'other' }] }), props)).not.toBeNull();

    const shared = stateFor(['s1'], {
      ...warnFilter,
      statuses: [{ id: 'fs-warn', status_id: 's1' }],
    }).setIn(['statuses', 's1', 'filtered'], fromJS([{ filter: '1', status_matches: ['s1'] }]))
      .setIn(['filterMatches', 'entries', 's2', 'filterIds'], fromJS(['1']));
    const warned = select(shared, props);

    expect(warned).not.toBeNull();
    expect(warned.get('matched_filters').toArray()).toEqual(['spoiler']);
  });

  it('uses the reblog FilterResult when the outer status is a reblog', () => {
    const reblogAccount = { id: 'author' };
    const state = buildState({
      filters: { 1: warnFilter },
      status: baseStatus({ filtered: [], reblog: 's2' }),
      reblog: {
        id: 's2',
        account: reblogAccount.id,
        reblog: null,
        quote_id: null,
        filtered: [{ filter: '1' }],
      },
      account: otherAccount,
      reblogAccount,
    });

    const result = getStatus(state, { id: 's1', contextType: 'home' });

    expect(result.get('matched_filters').toJS()).toEqual(['spoiler']);
  });

  it('does not drop the current user\'s own status', () => {
    const state = buildState({
      filters: { 1: { ...warnFilter, filter_action: 'hide' } },
      status: baseStatus({ account: selfAccount.id }),
      account: selfAccount,
    });

    const result = getStatus(state, { id: 's1', contextType: 'home' });

    expect(result).not.toBeNull();
    expect(result.get('matched_filters')).toEqual(false);
  });

  it('does not apply leftover notification_filters state to timeline statuses', () => {
    const state = buildState({
      filters: {},
      status: baseStatus({ filtered: [], search_index: 'spam from a bot' }),
      account: otherAccount,
    }).set('notification_filters', fromJS([{
      id: '9',
      phrase: 'spam',
      context: ['home', 'notifications'],
      irreversible: true,
      whole_word: false,
      expires_at: null,
    }]));

    const result = getStatus(state, { id: 's1', contextType: 'home' });

    expect(result).not.toBeNull();
    expect(result.get('matched_filters')).toEqual(false);
  });
});
