import { Map as ImmutableMap, fromJS } from 'immutable';

jest.mock('mastodon/initial_state_data', () => ({
  meta: {
    me: '1',
    access_token: 'token',
    emoji_mute_enabled: true,
    emoji_mute_enabled_known: true,
    emoji_mute_enabled_explicit: true,
  },
}));

jest.mock('mastodon/api', () => {
  const get = jest.fn();
  const patch = jest.fn();
  return { __esModule: true, default: jest.fn(() => ({ get, patch })) };
});

jest.mock('mastodon/features/emoji/emoji_mute_boot_bypass', () => ({
  emojiMuteBypassEnabled: jest.fn(() => false),
}));

import api from 'mastodon/api';
import { STATUS_IMPORT, importFetchedStatuses } from 'mastodon/actions/importer';
import { fetchStatus } from 'mastodon/actions/statuses';
import reducer from 'mastodon/reducers/emoji_mutes';
import statusesReducer from 'mastodon/reducers/statuses';
import {
  EMOJI_MUTES_APPLY,
  EMOJI_MUTES_DISABLE,
  applyRemoteEmojiMutePreference,
  ignoreEmojiMutesThisView,
  restoreVisibleEmojiMuteStatus,
  retryEmojiMuteLoad,
  syncEmojiMutes,
} from 'mastodon/actions/emoji_mutes';
import { createMuteAndSync, deleteMuteAndSync, retryMuteSync } from '../emoji_actions/mute_follow_up';
import {
  appliedEmojiMuteRevision,
  currentEmojiMutes,
  emojiMuteDocumentReady,
  emojiMuteEnabledRulesAdopted,
  installEmojiMutesForTests,
  observedEmojiMuteRevision,
  resetEmojiMuteStoreForTests,
} from '../emoji_mute_store';
import { noteEmojiMuteDisabledLocally, noteEmojiMuteEnabledLocally, resetEmojiMuteBootForTests } from '../emoji_mute_availability';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const hideThumb = {
  id: 'up',
  emoji: { kind: 'unicode', native: '👍' },
  replacement: '[up]',
  effects: {
    replace_in_text: true,
    hide_reactions: true,
    hide_in_picker: true,
    reject_reactions_to_own_posts: true,
  },
};

const statusBody = (id, revision, names) => ({
  id,
  content: '<p>hello</p>',
  account: '1',
  emojis: [],
  media_attachments: [],
  mentions: [],
  tags: [],
  emoji_mutes_revision: revision,
  emoji_reactions: names.map(name => ({ name, count: 1, account_ids: ['2'] })),
  emoji_reactions_count: names.length,
});

const httpError = status => Object.assign(new Error(String(status)), { response: { status } });

describe('emoji mute review follow-up', () => {
  let emojiMutes;
  let statuses;
  let homeIds;

  const root = () => ImmutableMap({
    emojiMutes,
    statuses,
    notifications: ImmutableMap({ lastReadId: '0', unread: 0 }),
    settings: fromJS({ notifications: { quickFilter: { active: 'all' } } }),
    markers: ImmutableMap(),
    contexts: ImmutableMap(),
    timelines: fromJS({ home: { items: homeIds } }),
    relationships: ImmutableMap(),
    accounts: ImmutableMap(),
    polls: ImmutableMap(),
    meta: ImmutableMap({ access_token: 'token' }),
  });

  const dispatch = action => {
    if (typeof action === 'function') {
      return action(dispatch, root);
    }

    if (action && action.type) {
      emojiMutes = reducer(emojiMutes, action);
      statuses = statusesReducer(statuses, action);
    }

    return action;
  };

  beforeEach(() => {
    resetEmojiMuteStoreForTests();
    resetEmojiMuteBootForTests();
    noteEmojiMuteEnabledLocally();
    api().get.mockReset();
    api().patch.mockReset();
    emojiMutes = reducer(undefined, { type: '@@INIT' });
    statuses = statusesReducer(undefined, { type: '@@INIT' });
    homeIds = ['s1', 's2'];
  });

  const timelinesWithout = (id) => {
    homeIds = homeIds.filter(item => item !== id);
  };

  const establishOn = (revision, rules) => {
    installEmojiMutesForTests({ revision, emoji_mutes: rules });
    dispatch({
      type: EMOJI_MUTES_APPLY,
      revision,
      mutes: rules,
      availability: 'enabled',
      recovered: true,
    });
  };

  const namesOf = id => {
    const list = statuses.getIn([id, 'emoji_reactions']);

    return list && typeof list.map === 'function' ? list.map(item => item.get('name')).toJS() : [];
  };

  it('refetches a reaction stripped by old rules after the newer document is adopted', async () => {
    establishOn('4', [hideThumb]);
    const pending = deferred();
    const restored = statusBody('s1', '5', ['👍', '✨']);
    const calls = [];
    api().get.mockImplementation(url => {
      const path = String(url);
      calls.push(path);

      if (path === '/api/v1/fedibird/emoji_mutes') {
        return pending.promise;
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({ data: [restored, statusBody('s2', '5', ['👍'])] });
      }

      return Promise.resolve({ data: [] });
    });

    const syncing = syncEmojiMutes({ changed: { revision: '5' } })(dispatch, root);
    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: statusBody('s1', '5', ['👍', '✨']) });
    statuses = statusesReducer(statuses, {
      type: STATUS_IMPORT,
      status: { ...statusBody('s2', '5', ['👍']), content: '<p>updated</p>' },
    });

    expect(namesOf('s1')).toEqual(['✨']);
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('5');
    expect(statuses.getIn(['s1', 'emoji_reactions_withheld'])).toBeUndefined();
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBe('5');
    expect(namesOf('s2')).toEqual([]);
    expect(statuses.getIn(['s2', 'emoji_reactions_restore_at'])).toBe('5');
    expect(statuses.getIn(['s2', 'content'])).toBe('<p>updated</p>');

    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: statusBody('s1', '3', ['👍', '✨']) });
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('5');
    expect(namesOf('s1')).toEqual(['✨']);
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBe('5');

    pending.resolve({ data: { revision: '5', enabled: true, emoji_mutes: [] } });
    await syncing;

    expect(appliedEmojiMuteRevision()).toBe('5');
    expect(calls).toEqual(expect.arrayContaining([expect.stringContaining('/api/v1/statuses')]));
    expect(currentEmojiMutes()).toEqual([]);
    expect(emojiMutes.get('rules').size).toBe(0);
    expect(namesOf('s1')).toEqual(['👍', '✨']);
    expect(statuses.getIn(['s1', 'emoji_reactions_withheld'])).toBeUndefined();
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBeUndefined();
    expect(namesOf('s2')).toEqual(['👍']);
  });

  it('projects a newer status that arrives before the revision event and still restores it', async () => {
    establishOn('4', [hideThumb]);
    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: statusBody('s1', '5', ['👍', '✨']) });

    expect(namesOf('s1')).toEqual(['✨']);
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('5');
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBe('5');
    expect(statuses.getIn(['s1', 'emoji_reactions_withheld'])).toBeUndefined();

    const pending = deferred();
    api().get.mockImplementation(url => {
      const path = String(url);

      if (path === '/api/v1/fedibird/emoji_mutes') {
        return pending.promise;
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({ data: [statusBody('s1', '5', ['👍', '✨'])] });
      }

      return Promise.resolve({ data: [] });
    });

    const syncing = syncEmojiMutes({ changed: { revision: '5' } })(dispatch, root);
    pending.resolve({ data: { revision: '5', enabled: true, emoji_mutes: [] } });
    await syncing;

    expect(namesOf('s1')).toEqual(['👍', '✨']);
    expect(emojiMutes.get('appliedRevision')).toBe('5');
    expect(currentEmojiMutes()).toEqual([]);
  });

  it('retries the rules GET from a later enabled notice after OFF to ON failed', async () => {
    noteEmojiMuteDisabledLocally(true);
    installEmojiMutesForTests({ revision: '2', emoji_mutes: [] });
    dispatch({ type: EMOJI_MUTES_DISABLE });
    let rulesReads = 0;
    api().get.mockImplementation(url => {
      if (url === '/api/v1/fedibird/emoji_mute_preference') {
        return Promise.resolve({ data: { enabled: true, explicit: true, known: true, preference_revision: '4' } });
      }

      if (url === '/api/v1/fedibird/emoji_mutes') {
        rulesReads += 1;

        if (rulesReads === 1) {
          return Promise.reject(httpError(503));
        }

        return Promise.resolve({ data: { revision: '6', enabled: true, emoji_mutes: [hideThumb] } });
      }

      return Promise.resolve({ data: [] });
    });

    await dispatch(applyRemoteEmojiMutePreference());
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMuteEnabledRulesAdopted()).toBe(false);
    expect(rulesReads).toBe(1);

    await dispatch(applyRemoteEmojiMutePreference());

    expect(rulesReads).toBe(2);
    expect(emojiMuteEnabledRulesAdopted()).toBe(true);
    expect(appliedEmojiMuteRevision()).toBe('6');
    expect(emojiMutes.get('appliedRevision')).toBe('6');
    expect(emojiMutes.get('rules').toJS()).toEqual([hideThumb]);
    expect(currentEmojiMutes()).toEqual([hideThumb]);
    expect(emojiMutes.get('display')).toBe('apply');
  });

  it('does not let a duplicate revision notice replace the in-flight ON rules GET', async () => {
    noteEmojiMuteDisabledLocally(true);
    installEmojiMutesForTests({ revision: '4', emoji_mutes: [] });
    dispatch({ type: EMOJI_MUTES_DISABLE });
    const pending = deferred();
    let rulesReads = 0;
    api().get.mockImplementation(url => {
      if (url === '/api/v1/fedibird/emoji_mute_preference') {
        return Promise.resolve({ data: { enabled: true, explicit: true, known: true, preference_revision: '8' } });
      }

      if (url === '/api/v1/fedibird/emoji_mutes') {
        rulesReads += 1;
        return pending.promise;
      }

      return Promise.resolve({ data: [] });
    });

    const turningOn = dispatch(applyRemoteEmojiMutePreference());
    for (let step = 0; step < 20; step += 1) {
      // Let the preference read schedule the rules GET.
      // eslint-disable-next-line no-await-in-loop
      await Promise.resolve();
    }
    expect(rulesReads).toBe(1);

    await syncEmojiMutes({ changed: { revision: '4' } })(dispatch, root);
    await syncEmojiMutes({ changed: { revision: '2' } })(dispatch, root);
    expect(rulesReads).toBe(1);
    expect(emojiMutes.get('display')).toBe('show');

    pending.resolve({ data: { revision: '9', enabled: true, emoji_mutes: [hideThumb] } });
    await turningOn;

    expect(appliedEmojiMuteRevision()).toBe('9');
    expect(emojiMutes.get('appliedRevision')).toBe('9');
    expect(emojiMutes.get('rules').toJS()).toEqual([hideThumb]);
    expect(currentEmojiMutes()).toEqual([hideThumb]);
    expect(emojiMutes.get('availability')).toBe('enabled');
  });

  it('does not treat a same-revision notice after 401 as a successful sync', async () => {
    establishOn('4', [hideThumb]);
    api().get.mockRejectedValueOnce(httpError(401));
    await expect(syncEmojiMutes({ verify: true })(dispatch, root)).rejects.toBeTruthy();
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('syncFailure')).toBe('unauthorized');
    expect(emojiMutes.get('failure')).toBe(null);

    const gets = api().get.mock.calls.length;
    await syncEmojiMutes({ changed: { revision: '4' } })(dispatch, root);

    expect(api().get.mock.calls.length).toBe(gets);
    expect(emojiMutes.get('syncFailure')).toBe('unauthorized');
    expect(emojiMutes.get('phase')).toBe('ready');
    expect(emojiMutes.get('rules').toJS()).toEqual([hideThumb]);
    expect(currentEmojiMutes()).toEqual([hideThumb]);
    expect(emojiMuteDocumentReady()).toBe(true);
  });

  it('keeps the first unverified failure after ignore until an explicit retry succeeds', async () => {
    api().get.mockRejectedValueOnce(httpError(500));
    await expect(syncEmojiMutes({ bootstrap: true })(dispatch, root)).rejects.toBeTruthy();
    expect(emojiMutes.get('phase')).toBe('error');
    expect(emojiMutes.get('display')).toBe('suppress');
    expect(emojiMutes.get('established')).toBe(false);

    api().get.mockImplementation(url => (
      String(url).includes('emoji_mutes') ? Promise.resolve({ data: [] }) : Promise.resolve({ data: [] })
    ));
    await dispatch(ignoreEmojiMutesThisView());
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('availability')).toBe('temporary_ignore');
    expect(emojiMutes.get('established')).toBe(false);

    const pending = deferred();
    let rulesReads = 0;
    api().get.mockImplementation(url => {
      if (String(url).includes('emoji_mutes')) {
        rulesReads += 1;

        if (rulesReads === 1) {
          return pending.promise;
        }

        return Promise.resolve({ data: { revision: '3', enabled: true, emoji_mutes: [] } });
      }

      return Promise.resolve({ data: [] });
    });

    const retrying = dispatch(retryEmojiMuteLoad());
    expect(emojiMutes.get('display')).toBe('suppress');
    expect(emojiMutes.get('phase')).toBe('loading');
    expect(emojiMutes.get('availability')).toBe('enabled');
    expect(emojiMutes.get('established')).toBe(false);

    pending.reject(httpError(503));
    await expect(retrying).rejects.toBeTruthy();
    expect(emojiMutes.get('phase')).toBe('error');
    expect(emojiMutes.get('display')).toBe('suppress');
    expect(emojiMutes.get('failure')).toBe('unavailable');
    expect(emojiMutes.get('established')).toBe(false);

    await dispatch(retryEmojiMuteLoad());
    expect(emojiMutes.get('phase')).toBe('ready');
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('established')).toBe(true);
    expect(emojiMutes.get('appliedRevision')).toBe('3');
    expect(emojiMutes.get('rules').size).toBe(0);
    expect(currentEmojiMutes()).toEqual([]);

    api().get.mockRejectedValueOnce(httpError(500));
    await expect(syncEmojiMutes({ changed: { revision: '4' } })(dispatch, root)).rejects.toBeTruthy();
    expect(emojiMutes.get('phase')).toBe('ready');
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('syncPhase')).toBe('error');
    expect(emojiMutes.get('syncFailure')).toBe('unavailable');
    expect(emojiMutes.get('failure')).toBe(null);
  });

  it('records a stale document and a failed revision fetch without hiding the snapshot', async () => {
    establishOn('4', [hideThumb]);
    let rulesReads = 0;
    api().get.mockImplementation(url => {
      const path = String(url);

      if (path === '/api/v1/fedibird/emoji_mutes') {
        rulesReads += 1;

        if (rulesReads === 1) {
          return Promise.resolve({ data: { revision: '4', enabled: true, emoji_mutes: [hideThumb] } });
        }

        if (rulesReads === 2) {
          return Promise.reject(httpError(429));
        }

        return Promise.resolve({ data: { revision: '7', enabled: true, emoji_mutes: [] } });
      }

      return Promise.resolve({ data: [] });
    });
    await syncEmojiMutes({ changed: { revision: '6' } })(dispatch, root);

    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('phase')).toBe('ready');
    expect(emojiMutes.get('appliedRevision')).toBe('4');
    expect(emojiMutes.get('revision')).toBe('6');
    expect(emojiMutes.get('syncPhase')).toBe('error');
    expect(emojiMutes.get('syncFailure')).toBe('unavailable');
    expect(emojiMutes.get('rules').toJS()).toEqual([hideThumb]);

    await expect(syncEmojiMutes({ changed: { revision: '7' } })(dispatch, root)).rejects.toBeTruthy();
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('phase')).toBe('ready');
    expect(emojiMutes.get('syncFailure')).toBe('unavailable');
    expect(emojiMutes.get('appliedRevision')).toBe('4');

    await syncEmojiMutes({ changed: { revision: '7' } })(dispatch, root);
    expect(emojiMutes.get('appliedRevision')).toBe('7');
    expect(emojiMutes.get('syncPhase')).toBe('idle');
    expect(emojiMutes.get('syncFailure')).toBe(null);
    expect(emojiMutes.get('display')).toBe('apply');
    expect(currentEmojiMutes()).toEqual([]);
  });

  it('imports the restored status through the real importer', async () => {
    establishOn('4', [hideThumb]);
    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: statusBody('s1', '4', ['✨']) });
    const pending = deferred();
    api().get.mockImplementation(url => {
      const path = String(url);

      if (path === '/api/v1/fedibird/emoji_mutes') {
        return pending.promise;
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({ data: [statusBody('s1', '5', ['👍', '✨'])] });
      }

      return Promise.resolve({ data: [] });
    });

    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: statusBody('s1', '5', ['👍', '✨']) });
    expect(namesOf('s1')).toEqual(['✨']);
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBe('5');

    const syncing = syncEmojiMutes({ changed: { revision: '5' } })(dispatch, root);
    pending.resolve({ data: { revision: '5', enabled: true, emoji_mutes: [] } });
    await syncing;
    await dispatch(importFetchedStatuses([statusBody('s1', '5', ['👍', '✨'])]));

    expect(namesOf('s1')).toEqual(['👍', '✨']);
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBeUndefined();
  });

  const routeReads = (rules) => {
    api().get.mockImplementation(url => {
      if (url === '/api/v1/fedibird/emoji_mutes') {
        const next = rules.shift();
        return next instanceof Error ? Promise.reject(next) : Promise.resolve({ data: next });
      }

      return Promise.resolve({ data: [] });
    });
  };

  const validThumb = (revision) => ({
    revision,
    enabled: true,
    preference_revision: '4',
    emoji_mutes: [{
      id: 'up',
      revision,
      emoji: { kind: 'unicode', native: '👍' },
      effects: {
        replace_in_text: true,
        hide_reactions: true,
        hide_in_picker: true,
        reject_reactions_to_own_posts: true,
      },
      replacement: '◻',
      detail: { state: 'unavailable', kind: 'unicode' },
    }],
  });

  it('keeps the last valid rules when a 200 contains an unusable mute item', async () => {
    establishOn('4', [hideThumb]);
    const invalid = [
      { revision: '5', enabled: true, emoji_mutes: [null] },
      { revision: '5', enabled: true, emoji_mutes: [{}] },
      { revision: '5', enabled: 'yes', emoji_mutes: [] },
      { revision: '5', enabled: true, preference_revision: 'soon', emoji_mutes: [] },
    ];

    routeReads(invalid.concat([
      { revision: '5', enabled: true, emoji_mutes: [] },
      validThumb('6'),
    ]));

    for (let index = 0; index < 4; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      await expect(syncEmojiMutes({ verify: true })(dispatch, root)).rejects.toThrow(/Invalid emoji mute document/);
      expect(currentEmojiMutes()).toEqual([hideThumb]);
      expect(appliedEmojiMuteRevision()).toBe('4');
      expect(emojiMutes.get('rules').toJS()).toEqual([hideThumb]);
      expect(emojiMutes.get('display')).toBe('apply');
    }

    await syncEmojiMutes({ verify: true })(dispatch, root);
    expect(currentEmojiMutes()).toEqual([]);
    expect(emojiMutes.get('appliedRevision')).toBe('5');

    await syncEmojiMutes({ verify: true })(dispatch, root);
    expect(appliedEmojiMuteRevision()).toBe('6');
    expect(currentEmojiMutes()[0].detail).toEqual({ state: 'unavailable', kind: 'unicode' });
    expect(emojiMutes.get('rules').toJS()[0].emoji).toEqual({ kind: 'unicode', native: '👍' });
  });

  it('restores visible reactions across OFF and ON when the collection revision stays put', async () => {
    establishOn('4', [hideThumb]);
    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: statusBody('s1', '4', ['✨']) });
    statuses = statusesReducer(statuses, {
      type: STATUS_IMPORT,
      status: {
        ...statusBody('s2', '4', []),
        emoji_reactions: [{ name: 'blob', count: 1, domain: 'remote.example', url: 'https://cdn.example/blob.svg', static_url: 'https://cdn.example/blob.png', account_ids: ['2'] }],
        emoji_reactions_count: 1,
      },
    });
    const calls = [];
    api().get.mockImplementation(url => {
      const path = String(url);
      calls.push(path);

      if (path === '/api/v1/fedibird/emoji_mute_preference') {
        return Promise.resolve({ data: { enabled: false, explicit: true, known: true, preference_revision: '9' } });
      }

      if (path === '/api/v1/fedibird/emoji_mutes') {
        return Promise.resolve({
          data: { revision: '4', enabled: false, explicit: true, emoji_mutes: [hideThumb] },
        });
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({
          data: [
            statusBody('s1', '0', ['👍', '✨']),
            {
              ...statusBody('s2', '0', []),
              emoji_reactions: [{ name: 'blob', count: 1, domain: 'remote.example', url: 'https://cdn.example/blob.svg', static_url: 'https://cdn.example/blob.png', account_ids: ['2'] }],
            },
          ],
        });
      }

      return Promise.resolve({ data: [] });
    });

    await dispatch(applyRemoteEmojiMutePreference());
    expect(emojiMutes.get('display')).toBe('show');
    expect(appliedEmojiMuteRevision()).toBe('4');
    expect(namesOf('s1')).toEqual(['👍', '✨']);
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('0');
    expect(calls.some(path => path.startsWith('/api/v1/statuses'))).toBe(true);

    const statusGets = calls.filter(path => path.startsWith('/api/v1/statuses')).length;
    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: statusBody('s1', '0', ['👍', '✨', '🎉']) });
    expect(namesOf('s1')).toEqual(['👍', '✨', '🎉']);

    api().get.mockImplementation(url => {
      const path = String(url);
      calls.push(path);

      if (path === '/api/v1/fedibird/emoji_mute_preference') {
        return Promise.reject(httpError(503));
      }

      return Promise.resolve({ data: [] });
    });
    await dispatch(applyRemoteEmojiMutePreference());
    expect(emojiMutes.get('display')).toBe('show');
    expect(currentEmojiMutes()).toEqual([]);

    api().get.mockImplementation(url => {
      const path = String(url);
      calls.push(path);

      if (path === '/api/v1/fedibird/emoji_mute_preference') {
        return Promise.resolve({ data: { enabled: true, explicit: true, known: true, preference_revision: '10' } });
      }

      if (path === '/api/v1/fedibird/emoji_mutes') {
        return Promise.resolve({ data: { revision: '4', enabled: true, explicit: true, emoji_mutes: [hideThumb] } });
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({
          data: [
            statusBody('s1', '4', ['✨']),
            {
              ...statusBody('s2', '4', []),
              emoji_reactions: [{ name: 'blob', count: 1, domain: 'remote.example', url: 'https://cdn.example/blob.svg', static_url: 'https://cdn.example/blob.png', parts: [{ custom_emoji_id: '9' }], account_ids: ['2'] }],
            },
          ],
        });
      }

      return Promise.resolve({ data: [] });
    });

    await dispatch(applyRemoteEmojiMutePreference());
    expect(emojiMutes.get('display')).toBe('apply');
    expect(appliedEmojiMuteRevision()).toBe('4');
    expect(currentEmojiMutes()).toEqual([hideThumb]);
    expect(namesOf('s1')).toEqual(['✨']);
    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: statusBody('s1', '0', ['👍', '✨']) });
    expect(namesOf('s1')).toEqual(['✨']);
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('4');
    expect(calls.filter(path => path.startsWith('/api/v1/statuses')).length).toBeGreaterThan(statusGets);
    expect(statuses.getIn(['s2', 'emoji_reactions', 0, 'parts'])).toBeTruthy();
  });

  it('does not fetch a ahead status until the document at that revision is adopted', async () => {
    establishOn('4', [hideThumb]);
    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: statusBody('s1', '6', ['👍', '✨']) });
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBe('6');
    expect(statuses.getIn(['s1', 'emoji_reactions_withheld'])).toBeUndefined();
    expect(namesOf('s1')).toEqual(['✨']);

    const calls = [];
    api().get.mockImplementation(url => {
      calls.push(String(url));
      const path = String(url);

      if (path === '/api/v1/fedibird/emoji_mutes') {
        const rulesReads = calls.filter(item => item === path).length;
        let revision = '6';

        if (rulesReads === 1) {
          revision = '4';
        } else if (rulesReads === 2) {
          revision = '5';
        }
        const rules = revision === '6' ? [] : [hideThumb];
        return Promise.resolve({ data: { revision, enabled: true, emoji_mutes: rules } });
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({ data: [statusBody('s1', '6', ['👍', '✨'])] });
      }

      return Promise.resolve({ data: [] });
    });

    await syncEmojiMutes({ verify: true })(dispatch, root);
    await syncEmojiMutes({ changed: { revision: '5' } })(dispatch, root);
    expect(calls.filter(path => path.startsWith('/api/v1/statuses'))).toEqual([]);
    expect(namesOf('s1')).toEqual(['✨']);
    expect(appliedEmojiMuteRevision()).toBe('5');

    await syncEmojiMutes({ changed: { revision: '6' } })(dispatch, root);
    expect(calls.filter(path => path.startsWith('/api/v1/statuses'))).toHaveLength(1);
    expect(namesOf('s1')).toEqual(['👍', '✨']);
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBeUndefined();

    await syncEmojiMutes({ verify: true })(dispatch, root);
    expect(calls.filter(path => path.startsWith('/api/v1/statuses'))).toHaveLength(1);
  });

  it('clears a confirmed OFF sync failure when the same OFF read succeeds', async () => {
    noteEmojiMuteDisabledLocally(true);
    dispatch({ type: EMOJI_MUTES_DISABLE });
    api().get.mockRejectedValueOnce(httpError(503));
    await syncEmojiMutes({ reconnect: true })(dispatch, root);
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('syncFailure')).toBe('unavailable');

    api().get.mockResolvedValueOnce({
      data: { enabled: false, explicit: true, known: true, preference_revision: '3' },
    });
    await syncEmojiMutes({ reconnect: true })(dispatch, root);
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('availability')).toBe('disabled');
    expect(emojiMutes.get('syncPhase')).toBe('idle');
    expect(emojiMutes.get('syncFailure')).toBe(null);
  });

  it('keeps an OFF-restored reaction when a late ON status arrives', async () => {
    establishOn('4', [hideThumb]);
    await dispatch(importFetchedStatuses([statusBody('s1', '4', ['✨'])]));
    const calls = [];
    api().get.mockImplementation(url => {
      calls.push(String(url));
      const path = String(url);

      if (path === '/api/v1/fedibird/emoji_mute_preference') {
        return Promise.resolve({ data: { enabled: false, explicit: true, known: true, preference_revision: '8' } });
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({ data: [{ ...statusBody('s1', '0', ['👍', '✨']), content: '<p>off</p>' }] });
      }

      return Promise.resolve({ data: [] });
    });

    await dispatch(applyRemoteEmojiMutePreference());
    expect(namesOf('s1')).toEqual(['👍', '✨']);
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('0');

    const generation = statuses.getIn(['s1', 'emoji_reactions_projected_at']);
    await dispatch(importFetchedStatuses([{
      ...statusBody('s1', '4', ['✨']),
      content: '<p>edited</p>',
      emoji_mute_fetch_generation: Number(generation) - 1,
    }]));
    expect(namesOf('s1')).toEqual(['👍', '✨']);
    expect(statuses.getIn(['s1', 'content'])).toBe('<p>edited</p>');
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('0');
    expect(calls.some(path => path.startsWith('/api/v1/statuses'))).toBe(true);
  });

  it('keeps an ON projection when a late OFF status arrives', async () => {
    establishOn('4', [hideThumb]);
    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: statusBody('s1', '4', ['✨']) });
    api().get.mockImplementation(url => {
      const path = String(url);

      if (path === '/api/v1/fedibird/emoji_mute_preference') {
        return Promise.resolve({ data: { enabled: true, explicit: true, known: true, preference_revision: '11' } });
      }

      if (path === '/api/v1/fedibird/emoji_mutes') {
        return Promise.resolve({ data: { revision: '4', enabled: true, explicit: true, emoji_mutes: [hideThumb] } });
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({ data: [statusBody('s1', '4', ['✨'])] });
      }

      return Promise.resolve({ data: [] });
    });
    noteEmojiMuteDisabledLocally(true);
    dispatch({ type: EMOJI_MUTES_DISABLE });
    await dispatch(applyRemoteEmojiMutePreference());
    expect(namesOf('s1')).toEqual(['✨']);
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('4');

    await dispatch(importFetchedStatuses([{ ...statusBody('s1', '0', ['👍', '✨']), content: '<p>stale off</p>' }]));
    expect(namesOf('s1')).toEqual(['✨']);
    expect(statuses.getIn(['s1', 'content'])).toBe('<p>stale off</p>');
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('4');
  });

  it('keeps a restore reservation through an old import and fetches it when the status is shown', async () => {
    establishOn('4', [hideThumb]);
    await dispatch(importFetchedStatuses([statusBody('s1', '6', ['👍', '✨'])]));
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBe('6');
    await dispatch(importFetchedStatuses([statusBody('s1', '3', ['👍', '✨'])]));
    await dispatch(importFetchedStatuses([{ ...statusBody('s1', '6', ['👍', '✨']), emoji_mutes_revision: undefined, content: '<p>edited</p>' }]));
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBe('6');
    expect(namesOf('s1')).toEqual(['✨']);
    expect(statuses.getIn(['s1', 'content'])).toBe('<p>edited</p>');

    const calls = [];
    api().get.mockImplementation(url => {
      calls.push(String(url));
      const path = String(url);

      if (path === '/api/v1/fedibird/emoji_mutes') {
        return Promise.resolve({ data: { revision: '6', enabled: true, emoji_mutes: [hideThumb] } });
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({ data: [statusBody('s1', '6', ['👍', '✨'])] });
      }

      return Promise.resolve({ data: [] });
    });

    timelinesWithout('s1');
    await syncEmojiMutes({ changed: { revision: '6' } })(dispatch, root);
    expect(calls.filter(path => path.startsWith('/api/v1/statuses'))).toEqual([]);
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBe('6');

    await dispatch(restoreVisibleEmojiMuteStatus('s1'));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls.filter(path => path.startsWith('/api/v1/statuses'))).toHaveLength(1);
    expect(namesOf('s1')).toEqual(['👍', '✨']);
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBeUndefined();
  });

  it('fetches a reserved status after a failed restore and an older payload', async () => {
    establishOn('4', [hideThumb]);
    await dispatch(importFetchedStatuses([statusBody('s1', '6', ['👍', '✨'])]));
    const calls = [];
    api().get.mockImplementation(url => {
      calls.push(String(url));
      const path = String(url);

      if (path === '/api/v1/fedibird/emoji_mutes') {
        return Promise.resolve({ data: { revision: '6', enabled: true, emoji_mutes: [] } });
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.reject(httpError(500));
      }

      return Promise.resolve({ data: [] });
    });
    await syncEmojiMutes({ changed: { revision: '6' } })(dispatch, root);
    expect(calls.filter(path => path.startsWith('/api/v1/statuses')).length).toBeGreaterThan(0);
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBe('6');
    await dispatch(importFetchedStatuses([statusBody('s1', '3', ['👍'])]));
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBe('6');

    api().get.mockImplementation(url => {
      calls.push(String(url));

      if (String(url).startsWith('/api/v1/statuses')) {
        return Promise.resolve({ data: [statusBody('s1', '6', ['👍', '✨'])] });
      }

      return Promise.resolve({ data: [] });
    });
    const failedGets = calls.filter(path => path.startsWith('/api/v1/statuses')).length;
    await dispatch(restoreVisibleEmojiMuteStatus('s1'));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls.filter(path => path.startsWith('/api/v1/statuses'))).toHaveLength(failedGets + 1);
    expect(namesOf('s1')).toEqual(['👍', '✨']);
    expect(statuses.getIn(['s1', 'emoji_reactions_restore_at'])).toBeUndefined();
  });

  it('rejects an incomplete effect map and an invalid preference revision', async () => {
    establishOn('4', [hideThumb]);
    api().get.mockImplementation(url => {
      if (url === '/api/v1/fedibird/emoji_mutes') {
        return Promise.resolve({
          data: {
            revision: '5',
            enabled: true,
            emoji_mutes: [{ emoji: { kind: 'unicode', native: '👍' }, effects: {} }],
          },
        });
      }

      return Promise.resolve({ data: [] });
    });
    await expect(syncEmojiMutes({ verify: true })(dispatch, root)).rejects.toThrow(/Invalid emoji mute document/);
    expect(currentEmojiMutes()).toEqual([hideThumb]);

    api().get.mockImplementation(url => {
      if (url === '/api/v1/fedibird/emoji_mutes') {
        return Promise.resolve({
          data: {
            revision: '5',
            enabled: true,
            emoji_mutes: [{ emoji: { kind: 'custom', scope: 'local', custom_emoji_id: true }, effects: hideThumb.effects }],
          },
        });
      }

      return Promise.resolve({ data: [] });
    });
    await expect(syncEmojiMutes({ verify: true })(dispatch, root)).rejects.toThrow(/Invalid emoji mute document/);
    expect(appliedEmojiMuteRevision()).toBe('4');

    api().get.mockResolvedValueOnce({ data: { enabled: false, explicit: true, preference_revision: 'soon' } });
    await dispatch(applyRemoteEmojiMutePreference());
    expect(emojiMutes.get('display')).toBe('apply');
    expect(currentEmojiMutes()).toEqual([hideThumb]);
  });

  it('does not refetch an OFF status that is already stamped 0', async () => {
    establishOn('4', [hideThumb]);
    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: statusBody('s1', '4', ['✨']) });
    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: statusBody('s2', '4', ['✨']) });
    const calls = [];
    api().get.mockImplementation(url => {
      calls.push(String(url));
      const path = String(url);

      if (path === '/api/v1/fedibird/emoji_mute_preference') {
        return Promise.resolve({ data: { enabled: false, explicit: true, known: true, preference_revision: '8' } });
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({ data: [statusBody('s1', '0', ['👍', '✨'])] });
      }

      return Promise.resolve({ data: [] });
    });

    await dispatch(applyRemoteEmojiMutePreference());
    const afterOff = calls.filter(path => path.startsWith('/api/v1/statuses')).length;
    expect(namesOf('s1')).toEqual(['👍', '✨']);
    expect(statuses.getIn(['s2', 'emoji_mutes_revision'])).toBe('4');

    await dispatch(restoreVisibleEmojiMuteStatus('s1'));
    await dispatch(restoreVisibleEmojiMuteStatus('s1'));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls.filter(path => path.startsWith('/api/v1/statuses'))).toHaveLength(afterOff);

    await dispatch(restoreVisibleEmojiMuteStatus('s2'));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls.filter(path => path.startsWith('/api/v1/statuses'))).toHaveLength(afterOff + 1);
  });

  it('accepts a later rev 0 update after the known OFF boot', async () => {
    noteEmojiMuteDisabledLocally(true);
    await syncEmojiMutes()(dispatch, root);
    expect(emojiMutes.get('availability')).toBe('disabled');
    expect(emojiMutes.get('established')).toBe(true);

    await dispatch(importFetchedStatuses([statusBody('s1', '0', ['✨'])]));
    await dispatch(importFetchedStatuses([{
      ...statusBody('s1', '0', ['✨']),
      emoji_reactions: [
        { name: '✨', count: 2, account_ids: ['2'] },
        { name: '👍', count: 1, account_ids: ['2'] },
      ],
      emoji_reactions_count: 3,
    }]));

    expect(namesOf('s1')).toEqual(['✨', '👍']);
    expect(statuses.getIn(['s1', 'emoji_reactions', 0, 'count'])).toBe(2);
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('0');
  });

  it('accepts another rev 0 import when the confirmed rule list is empty', async () => {
    establishOn('0', []);
    await dispatch(importFetchedStatuses([statusBody('s1', '0', ['✨'])]));
    await dispatch(importFetchedStatuses([statusBody('s1', '0', ['✨', '👍'])]));
    expect(namesOf('s1')).toEqual(['✨', '👍']);
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('0');
  });

  it('recovers a detail that missed the initial refresh without accepting stale reactions', async () => {
    const detail = deferred();
    const restored = deferred();
    const requests = [];
    timelinesWithout('s1');
    api().get.mockImplementation(url => {
      if (url.endsWith('/context')) {
        return Promise.resolve({ data: { ancestors: [], descendants: [], references: [] } });
      }

      if (url === '/api/v1/statuses/s1') {
        return detail.promise;
      }

      if (url.startsWith('/api/v1/statuses?')) {
        requests.push(url);
        return restored.promise;
      }

      return Promise.resolve({ data: [] });
    });

    dispatch(fetchStatus('s1'));
    establishOn('4', [hideThumb]);
    detail.resolve({ data: statusBody('s1', '4', ['👍']) });
    await detail.promise;
    expect(statuses.getIn(['s1', 'content'])).toBe('<p>hello</p>');
    expect(namesOf('s1')).toEqual([]);
    expect(statuses.getIn(['s1', 'emoji_reactions_withheld'])).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(requests).toEqual(['/api/v1/statuses?ids[]=s1']);

    restored.resolve({ data: [statusBody('s1', '4', ['🎉'])] });
    await restored.promise;
    expect(namesOf('s1')).toEqual(['🎉']);
    expect(statuses.getIn(['s1', 'emoji_reactions_withheld'])).not.toBe(true);
    expect(requests).toHaveLength(1);
  });

  it('keeps a same-mode reaction when an older status fetch resolves after OFF, ON, OFF', async () => {
    establishOn('4', [hideThumb]);
    const late = deferred();
    let effectsOff = false;
    let preferenceRevision = '1';
    let offNames = ['👍', '✨'];

    api().get.mockImplementation(url => {
      const path = String(url);

      if (path.includes('/context')) {
        return Promise.resolve({ data: { ancestors: [], descendants: [], references: [] } });
      }

      if (path === '/api/v1/statuses/s1') {
        return late.promise;
      }

      if (path.includes('emoji_mute_preference')) {
        return Promise.resolve({
          data: { enabled: !effectsOff, explicit: true, known: true, preference_revision: preferenceRevision },
        });
      }

      if (path.includes('emoji_mutes')) {
        return Promise.resolve({
          data: { revision: '4', enabled: true, explicit: true, preference_revision: preferenceRevision, emoji_mutes: [hideThumb] },
        });
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({
          data: [statusBody('s1', effectsOff ? '0' : '4', effectsOff ? offNames : ['✨'])],
        });
      }

      return Promise.resolve({ data: [] });
    });

    await dispatch(importFetchedStatuses([statusBody('s1', '4', ['✨'])]));
    effectsOff = true;
    preferenceRevision = '2';
    await dispatch(applyRemoteEmojiMutePreference());
    expect(namesOf('s1')).toEqual(['👍', '✨']);
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('0');

    const fetching = dispatch(fetchStatus('s1', true));
    effectsOff = false;
    preferenceRevision = '3';
    await dispatch(applyRemoteEmojiMutePreference());
    expect(namesOf('s1')).toEqual(['✨']);

    effectsOff = true;
    preferenceRevision = '4';
    offNames = ['👍', '✨', '🎉'];
    await dispatch(applyRemoteEmojiMutePreference());
    expect(namesOf('s1')).toEqual(['👍', '✨', '🎉']);

    late.resolve({ data: { ...statusBody('s1', '0', ['👍', '✨']), content: '<p>late</p>' } });
    await fetching;
    expect(namesOf('s1')).toEqual(['👍', '✨', '🎉']);
    expect(statuses.getIn(['s1', 'content'])).toBe('<p>late</p>');
    expect(statuses.getIn(['s1', 'emoji_mutes_revision'])).toBe('0');
  });

  it('does not apply an older list preference over a newer confirmed preference', async () => {
    establishOn('4', [hideThumb]);
    const preference = deferred();
    const list = deferred();
    api().get.mockImplementation(url => {
      const path = String(url);

      if (path.includes('emoji_mute_preference')) {
        return preference.promise;
      }

      if (path.includes('emoji_mutes')) {
        return list.promise;
      }

      return Promise.resolve({ data: [] });
    });

    const preferenceTask = dispatch(applyRemoteEmojiMutePreference());
    const listTask = syncEmojiMutes({ verify: true })(dispatch, root);
    preference.resolve({ data: { enabled: true, explicit: true, known: true, preference_revision: '12' } });
    await preferenceTask;
    list.resolve({
      data: { revision: '4', enabled: false, explicit: true, preference_revision: '11', emoji_mutes: [hideThumb] },
    });
    await listTask;
    expect(emojiMutes.get('display')).toBe('apply');
    expect(currentEmojiMutes()).toEqual([hideThumb]);
  });

  it('applies a newer preference after an older list in the same read', async () => {
    establishOn('4', [hideThumb]);
    const preference = deferred();
    const list = deferred();
    const rulesAfter = deferred();
    let rulesReads = 0;
    api().get.mockImplementation(url => {
      const path = String(url);

      if (path.includes('emoji_mute_preference')) {
        return preference.promise;
      }

      if (path.includes('emoji_mutes')) {
        rulesReads += 1;
        return rulesReads === 1 ? list.promise : rulesAfter.promise;
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({ data: [statusBody('s1', '4', ['✨'])] });
      }

      return Promise.resolve({ data: [] });
    });

    const preferenceTask = dispatch(applyRemoteEmojiMutePreference());
    const listTask = syncEmojiMutes({ verify: true })(dispatch, root);
    list.resolve({
      data: { revision: '4', enabled: false, explicit: true, preference_revision: '11', emoji_mutes: [hideThumb] },
    });
    await listTask;
    expect(emojiMutes.get('display')).toBe('show');

    preference.resolve({ data: { enabled: true, explicit: true, known: true, preference_revision: '12' } });
    rulesAfter.resolve({
      data: { revision: '4', enabled: true, explicit: true, preference_revision: '12', emoji_mutes: [hideThumb] },
    });
    await preferenceTask;
    expect(emojiMutes.get('display')).toBe('apply');
    expect(currentEmojiMutes()).toEqual([hideThumb]);
  });

  it('keeps the observed collection revision across OFF and ignores an older ON list', async () => {
    establishOn('4', [hideThumb]);
    const pendingRules = deferred();
    const nextRules = [];
    let preference = { enabled: true, explicit: true, known: true, preference_revision: '1' };

    api().get.mockImplementation(url => {
      const path = String(url);

      if (path.includes('emoji_mute_preference')) {
        return Promise.resolve({ data: preference });
      }

      if (path.includes('emoji_mutes')) {
        if (nextRules.length > 0) {
          return Promise.resolve({ data: nextRules.shift() });
        }

        return pendingRules.promise;
      }

      return Promise.resolve({ data: [] });
    });

    const pending = syncEmojiMutes({ changed: { revision: '6' } })(dispatch, root);
    expect(emojiMutes.get('revision')).toBe('6');
    expect(observedEmojiMuteRevision()).toBe('6');

    preference = { enabled: false, explicit: true, known: true, preference_revision: '2' };
    await dispatch(applyRemoteEmojiMutePreference());
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('availability')).toBe('disabled');
    expect(emojiMutes.get('revision')).toBe('6');
    expect(emojiMutes.get('appliedRevision')).toBe('4');
    expect(observedEmojiMuteRevision()).toBe('6');
    expect(appliedEmojiMuteRevision()).toBe('4');
    expect(currentEmojiMutes()).toEqual([]);

    preference = { enabled: false, explicit: true, known: true, preference_revision: '2' };
    await dispatch(applyRemoteEmojiMutePreference());
    expect(observedEmojiMuteRevision()).toBe('6');
    expect(emojiMutes.get('revision')).toBe('6');
    expect(emojiMutes.get('display')).toBe('show');

    pendingRules.resolve({
      data: { revision: '6', enabled: true, explicit: true, preference_revision: '1', emoji_mutes: [hideThumb] },
    });
    await pending;
    expect(emojiMutes.get('display')).toBe('show');
    expect(currentEmojiMutes()).toEqual([]);

    preference = { enabled: true, explicit: true, known: true, preference_revision: '3' };
    nextRules.push({ revision: '5', enabled: true, explicit: true, preference_revision: '3', emoji_mutes: [hideThumb] });
    await dispatch(applyRemoteEmojiMutePreference());
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('availability')).toBe('disabled');
    expect(currentEmojiMutes()).toEqual([]);
    expect(observedEmojiMuteRevision()).toBe('6');
    expect(emojiMutes.get('revision')).toBe('6');

    nextRules.push({ revision: '6', enabled: true, explicit: true, preference_revision: '3', emoji_mutes: [] });
    await syncEmojiMutes({ changed: { revision: '6' } })(dispatch, root);
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('availability')).toBe('enabled');
    expect(emojiMutes.get('revision')).toBe('6');
    expect(emojiMutes.get('appliedRevision')).toBe('6');
    expect(appliedEmojiMuteRevision()).toBe('6');
    expect(currentEmojiMutes()).toEqual([]);
    expect(emojiMutes.get('rules').toJS()).toEqual([]);
  });

  const syncFromMenu = options => syncEmojiMutes(options)(dispatch, root);

  it('does not report an explicit mute as synced until the in-flight rules GET adopts it', async () => {
    establishOn('4', [hideThumb]);
    const rules = deferred();
    let rulesGets = 0;
    api().get.mockImplementation(url => {
      if (String(url).includes('emoji_mutes')) {
        rulesGets += 1;
        return rules.promise;
      }

      return Promise.resolve({ data: [] });
    });

    const background = syncEmojiMutes({ changed: { revision: '5' } })(dispatch, root);
    expect(rulesGets).toBe(1);
    const createMute = jest.fn(() => Promise.resolve({
      revision: '5',
      emoji_mute: { ...hideThumb, id: 'new' },
    }));
    const saving = createMuteAndSync({
      createMute,
      syncMutes: syncFromMenu,
      reference: hideThumb.emoji,
    });
    let settled = false;
    const tracked = saving.then(value => {
      settled = true;
      return value;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(rulesGets).toBe(1);

    rules.resolve({ data: { revision: '5', enabled: true, emoji_mutes: [hideThumb] } });
    const result = await tracked;
    await background;
    expect(result.saved).toBe(true);
    expect(result.synced).toBe(true);
    expect(createMute).toHaveBeenCalledTimes(1);
    expect(rulesGets).toBe(1);
    expect(appliedEmojiMuteRevision()).toBe('5');
    expect(emojiMutes.get('appliedRevision')).toBe('5');
    expect(emojiMutes.get('rules').toJS()).toEqual([hideThumb]);
  });

  it('keeps an explicit mute unsynced when the in-flight GET fails, then retries without another POST', async () => {
    establishOn('4', [hideThumb]);
    const rules = deferred();
    let rulesGets = 0;
    api().get.mockImplementation(url => {
      if (String(url).includes('emoji_mutes')) {
        rulesGets += 1;
        return rulesGets === 1 ? rules.promise : Promise.resolve({
          data: { revision: '5', enabled: true, emoji_mutes: [hideThumb] },
        });
      }

      return Promise.resolve({ data: [] });
    });

    const background = syncEmojiMutes({ changed: { revision: '5' } })(dispatch, root);
    const createMute = jest.fn(() => Promise.resolve({ revision: '5', emoji_mute: hideThumb }));
    const saving = createMuteAndSync({
      createMute,
      syncMutes: syncFromMenu,
      reference: hideThumb.emoji,
    });
    rules.reject(httpError(503));
    const result = await saving;
    await expect(background).rejects.toThrow('503');
    expect(result.saved).toBe(true);
    expect(result.synced).toBe(false);
    expect(appliedEmojiMuteRevision()).toBe('4');
    expect(emojiMutes.get('rules').toJS()).toEqual([hideThumb]);

    await retryMuteSync({ syncMutes: syncFromMenu, revision: '5' });
    expect(createMute).toHaveBeenCalledTimes(1);
    expect(rulesGets).toBe(2);
    expect(appliedEmojiMuteRevision()).toBe('5');
    expect(emojiMutes.get('appliedRevision')).toBe('5');
  });

  it('does not report an explicit mute as synced when the in-flight 200 is older than the saved revision', async () => {
    establishOn('4', [hideThumb]);
    const rules = deferred();
    api().get.mockImplementation(url => {
      if (String(url).includes('emoji_mutes')) {
        return rules.promise;
      }

      return Promise.resolve({ data: [] });
    });

    const background = syncEmojiMutes({ changed: { revision: '5' } })(dispatch, root);
    const saving = createMuteAndSync({
      createMute: () => Promise.resolve({ revision: '5', emoji_mute: hideThumb }),
      syncMutes: syncFromMenu,
      reference: hideThumb.emoji,
    });
    rules.resolve({ data: { revision: '4', enabled: true, emoji_mutes: [hideThumb] } });
    const result = await saving;
    await background;
    expect(result.saved).toBe(true);
    expect(result.synced).toBe(false);
    expect(appliedEmojiMuteRevision()).toBe('4');
    expect(emojiMutes.get('display')).toBe('apply');
    expect(currentEmojiMutes()).toEqual([hideThumb]);
  });

  it('does not start a second OFF recovery when a superseded rules GET resolves', async () => {
    establishOn('4', [hideThumb]);
    await dispatch(importFetchedStatuses([statusBody('s1', '4', ['✨'])]));
    const rules = deferred();
    const calls = [];
    api().get.mockImplementation(url => {
      const path = String(url);
      calls.push(path);

      if (path.includes('emoji_mutes')) {
        return rules.promise;
      }

      if (path.includes('emoji_mute_preference')) {
        return Promise.resolve({ data: { enabled: false, explicit: true, known: true, preference_revision: '8' } });
      }

      if (path.startsWith('/api/v1/statuses')) {
        return Promise.resolve({ data: [statusBody('s1', '0', ['👍', '✨'])] });
      }

      return Promise.resolve({ data: [] });
    });

    const background = syncEmojiMutes({ changed: { revision: '6' } })(dispatch, root);
    await dispatch(applyRemoteEmojiMutePreference());
    const statusGets = calls.filter(path => path.startsWith('/api/v1/statuses')).length;
    expect(statusGets).toBeGreaterThan(0);
    expect(emojiMutes.get('display')).toBe('show');

    rules.resolve({ data: { revision: '6', enabled: true, emoji_mutes: [hideThumb] } });
    await background;
    expect(calls.filter(path => path.startsWith('/api/v1/statuses'))).toHaveLength(statusGets);
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('availability')).toBe('disabled');
    expect(emojiMutes.get('syncFailure')).toBe(null);
    expect(currentEmojiMutes()).toEqual([]);
  });

  it('does not call a superseded explicit sync synced, then retries the newer revision once', async () => {
    establishOn('4', [hideThumb]);
    const first = deferred();
    const second = deferred();
    let rulesGets = 0;
    api().get.mockImplementation(url => {
      if (String(url).includes('emoji_mutes')) {
        rulesGets += 1;

        if (rulesGets === 1) {
          return first.promise;
        }

        if (rulesGets === 2) {
          return second.promise;
        }

        return Promise.resolve({ data: { revision: '6', enabled: true, emoji_mutes: [hideThumb] } });
      }

      return Promise.resolve({ data: [] });
    });

    const createMute = jest.fn(() => Promise.resolve({ revision: '5', emoji_mute: hideThumb }));
    const saving = createMuteAndSync({
      createMute,
      syncMutes: syncFromMenu,
      reference: hideThumb.emoji,
    });
    await Promise.resolve();
    expect(rulesGets).toBe(1);

    const newer = syncEmojiMutes({ changed: { revision: '6' } })(dispatch, root);
    await Promise.resolve();
    expect(rulesGets).toBe(2);

    first.resolve({ data: { revision: '5', enabled: true, emoji_mutes: [hideThumb] } });
    const saved = await saving;
    expect(saved.saved).toBe(true);
    expect(saved.synced).toBe(false);
    expect(createMute).toHaveBeenCalledTimes(1);
    expect(appliedEmojiMuteRevision()).toBe('4');
    expect(emojiMutes.get('appliedRevision')).toBe('4');

    second.reject(httpError(503));
    await expect(newer).rejects.toThrow('503');
    expect(observedEmojiMuteRevision()).toBe('6');
    expect(appliedEmojiMuteRevision()).toBe('4');
    expect(emojiMutes.get('display')).toBe('apply');

    await retryMuteSync({ syncMutes: syncFromMenu, revision: '5' });
    expect(createMute).toHaveBeenCalledTimes(1);
    expect(rulesGets).toBe(3);
    expect(appliedEmojiMuteRevision()).toBe('6');
    expect(emojiMutes.get('appliedRevision')).toBe('6');
    expect(emojiMutes.get('rules').toJS()).toEqual([hideThumb]);

    const removed = await deleteMuteAndSync({
      deleteMute: jest.fn(() => Promise.resolve({ revision: '6' })),
      syncMutes: syncFromMenu,
      mute: { id: 'up', revision: '4' },
    });
    expect(removed.saved).toBe(true);
    expect(removed.synced).toBe(true);
    expect(rulesGets).toBe(3);
  });

  it('retries the same revision when OFF rules are not yet adopted as ON', async () => {
    establishOn('6', [hideThumb]);
    let enabled = false;
    let preferenceRevision = '2';
    let rulesGets = 0;
    const failed = deferred();
    api().get.mockImplementation(url => {
      const path = String(url);

      if (path.includes('emoji_mute_preference')) {
        return Promise.resolve({
          data: { enabled, explicit: true, known: true, preference_revision: preferenceRevision },
        });
      }

      if (path.includes('emoji_mutes')) {
        rulesGets += 1;

        if (rulesGets === 1) {
          return failed.promise;
        }

        return Promise.resolve({ data: { revision: '6', enabled: true, explicit: true, preference_revision: preferenceRevision, emoji_mutes: [hideThumb] } });
      }

      return Promise.resolve({ data: [] });
    });

    await dispatch(applyRemoteEmojiMutePreference());
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('availability')).toBe('disabled');
    expect(appliedEmojiMuteRevision()).toBe('6');
    expect(emojiMuteEnabledRulesAdopted()).toBe(false);

    enabled = true;
    preferenceRevision = '3';
    const turningOn = dispatch(applyRemoteEmojiMutePreference());
    failed.reject(httpError(503));
    await turningOn;
    expect(rulesGets).toBe(1);
    expect(emojiMutes.get('display')).toBe('show');
    expect(appliedEmojiMuteRevision()).toBe('6');
    expect(emojiMuteEnabledRulesAdopted()).toBe(false);
    expect(currentEmojiMutes()).toEqual([]);

    await retryMuteSync({ syncMutes: syncFromMenu, revision: '6' });
    expect(rulesGets).toBe(2);
    expect(emojiMuteEnabledRulesAdopted()).toBe(true);
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('availability')).toBe('enabled');
    expect(emojiMutes.get('appliedRevision')).toBe('6');
    expect(emojiMutes.get('rules').toJS()).toEqual([hideThumb]);

    await retryMuteSync({ syncMutes: syncFromMenu, revision: '6' });
    expect(rulesGets).toBe(2);
  });

  it('fetches a same-revision ON notice that the OFF snapshot has not adopted', async () => {
    establishOn('6', [hideThumb]);
    let enabled = false;
    let preferenceRevision = '2';
    let rulesGets = 0;
    api().get.mockImplementation(url => {
      const path = String(url);

      if (path.includes('emoji_mute_preference')) {
        return Promise.resolve({
          data: { enabled, explicit: true, known: true, preference_revision: preferenceRevision },
        });
      }

      if (path.includes('emoji_mutes')) {
        rulesGets += 1;
        return rulesGets === 1
          ? Promise.reject(httpError(503))
          : Promise.resolve({ data: { revision: '6', enabled: true, explicit: true, preference_revision: preferenceRevision, emoji_mutes: [hideThumb] } });
      }

      return Promise.resolve({ data: [] });
    });

    await dispatch(applyRemoteEmojiMutePreference());
    enabled = true;
    preferenceRevision = '3';
    await dispatch(applyRemoteEmojiMutePreference());
    expect(emojiMuteEnabledRulesAdopted()).toBe(false);
    expect(appliedEmojiMuteRevision()).toBe('6');
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('syncFailure')).toBe('unavailable');

    const before = rulesGets;
    await syncEmojiMutes({ changed: { revision: '6' } })(dispatch, root);
    expect(rulesGets).toBe(before + 1);
    expect(emojiMuteEnabledRulesAdopted()).toBe(true);
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('appliedRevision')).toBe('6');
    expect(emojiMutes.get('syncFailure')).toBe(null);
  });
});
