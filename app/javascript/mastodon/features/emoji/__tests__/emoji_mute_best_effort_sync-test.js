import { Map as ImmutableMap, fromJS } from 'immutable';

jest.mock('mastodon/initial_state_data', () => ({
  meta: { me: '1', access_token: 'token', emoji_mute_enabled: true, emoji_mute_enabled_known: true, emoji_mute_enabled_explicit: true },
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
import { STATUS_IMPORT } from 'mastodon/actions/importer';
import reducer from 'mastodon/reducers/emoji_mutes';
import notificationsReducer from 'mastodon/reducers/notifications';
import statusesReducer from 'mastodon/reducers/statuses';
import {
  EMOJI_MUTES_APPLY,
  EMOJI_MUTES_CONFIRM,
  EMOJI_MUTES_DISABLE,
  EMOJI_MUTES_ENABLE,
  EMOJI_MUTES_FAIL,
  EMOJI_MUTES_LOAD,
  EMOJI_MUTES_RESET,
  EMOJI_MUTES_REVISION,
  disableEmojiMuteFeature,
  syncEmojiMutes,
} from 'mastodon/actions/emoji_mutes';
import { guardImportedReactions } from '../emoji_mute_projection';
import {
  appliedEmojiMuteRevision,
  currentEmojiMutes,
  emojiMuteDocumentReady,
  emojiReactionEventsAccepted,
  installEmojiMutesForTests,
  noteEmojiMutesChanged,
  observedEmojiMuteRevision,
  resetEmojiMuteSession,
  resetEmojiMuteStoreForTests,
} from '../emoji_mute_store';
import { currentEmojiMuteBoot, noteEmojiMuteDisabledLocally, noteEmojiMuteEnabledLocally, resetEmojiMuteBootForTests } from '../emoji_mute_availability';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const unicodeRule = (native, id = native) => ({
  id,
  emoji: { kind: 'unicode', native },
  replacement: `[${native}]`,
  effects: {
    replace_in_text: true,
    hide_reactions: true,
    hide_in_picker: true,
    reject_reactions_to_own_posts: true,
  },
});

const httpError = (status) => Object.assign(new Error(String(status)), { response: { status } });

describe('emoji mute best-effort sync', () => {
  let emojiMutes;
  let notifications;
  let statuses;

  const root = () => ImmutableMap({
    emojiMutes,
    notifications,
    statuses,
    settings: fromJS({ notifications: { quickFilter: { active: 'all' } } }),
    markers: ImmutableMap(),
    contexts: ImmutableMap(),
    timelines: ImmutableMap(),
    relationships: ImmutableMap(),
  });

  const dispatch = action => {
    if (typeof action === 'function') {
      return action(dispatch, root);
    }

    if (action && action.type) {
      emojiMutes = reducer(emojiMutes, action);
      notifications = notificationsReducer(notifications, action);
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
    notifications = notificationsReducer(undefined, { type: '@@INIT' });
    statuses = statusesReducer(undefined, { type: '@@INIT' });
  });

  const establishOn = (revision = '4', rules = [unicodeRule('👍', 'up'), unicodeRule('✨', 'spark')]) => {
    installEmojiMutesForTests({ revision, emoji_mutes: rules });
    dispatch({
      type: EMOJI_MUTES_APPLY,
      revision,
      mutes: rules,
      availability: 'enabled',
      recovered: true,
    });
  };

  it('keeps an unverified first load suppressed', () => {
    expect(emojiMutes.get('phase')).toBe('loading');
    expect(emojiMutes.get('display')).toBe('suppress');
    expect(emojiMutes.get('established')).toBe(false);
    expect(emojiMuteDocumentReady()).toBe(false);

    emojiMutes = reducer(emojiMutes, { type: EMOJI_MUTES_FAIL, failure: 'unavailable' });
    expect(emojiMutes.get('phase')).toBe('error');
    expect(emojiMutes.get('display')).toBe('suppress');
    expect(emojiMutes.get('failure')).toBe('unavailable');
  });

  it('keeps an established ON snapshot through reconnect pending, failures, and a same revision', async () => {
    establishOn();
    const rules = emojiMutes.get('rules');
    const pending = deferred();
    api().get.mockImplementation(url => (
      String(url).includes('emoji_mutes') ? pending.promise : Promise.resolve({ data: [] })
    ));

    const syncing = syncEmojiMutes({ verify: true, reconnect: true })(dispatch, root);
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('phase')).toBe('ready');
    expect(emojiMutes.get('appliedRevision')).toBe('4');
    expect(emojiMutes.get('rules')).toBe(rules);
    expect(emojiMuteDocumentReady()).toBe(true);

    pending.reject(httpError(429));
    await expect(syncing).rejects.toBeTruthy();
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('phase')).toBe('ready');
    expect(emojiMutes.get('appliedRevision')).toBe('4');
    expect(emojiMutes.get('rules')).toBe(rules);
    expect(emojiMutes.get('failure')).toBe(null);
    expect(emojiMutes.get('syncFailure')).toBe('unavailable');

    for (const status of [500, 401, 403]) {
      api().get.mockRejectedValueOnce(httpError(status));
      await expect(syncEmojiMutes({ verify: true, reconnect: true })(dispatch, root)).rejects.toBeTruthy();
      expect(emojiMutes.get('display')).toBe('apply');
      expect(emojiMutes.get('phase')).toBe('ready');
      expect(emojiMutes.get('appliedRevision')).toBe('4');
      expect(emojiMutes.get('rules')).toBe(rules);
    }

    expect(emojiMutes.get('syncFailure')).toBe('forbidden');

    const timeout = Object.assign(new Error('timeout'), { code: 'ECONNABORTED' });
    api().get.mockRejectedValueOnce(timeout);
    await expect(syncEmojiMutes({ verify: true, reconnect: true })(dispatch, root)).rejects.toBe(timeout);
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('syncFailure')).toBe('forbidden');

    api().get.mockResolvedValueOnce({ data: { revision: '4', enabled: true, emoji_mutes: 'nope' } });
    await expect(syncEmojiMutes({ verify: true, reconnect: true })(dispatch, root)).rejects.toThrow(/Invalid emoji mute document/);
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('appliedRevision')).toBe('4');
    expect(currentEmojiMutes()).toEqual([unicodeRule('👍', 'up'), unicodeRule('✨', 'spark')]);

    api().get.mockResolvedValueOnce({
      data: { revision: '4', enabled: true, emoji_mutes: [unicodeRule('👍', 'up'), unicodeRule('✨', 'spark')] },
    });
    await syncEmojiMutes({ verify: true, reconnect: true })(dispatch, root);
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('phase')).toBe('ready');
    expect(emojiMutes.get('syncPhase')).toBe('idle');
    expect(emojiMutes.get('syncFailure')).toBe(null);
    expect(emojiMutes.get('appliedRevision')).toBe('4');
  });

  it('projects a status that arrives during a failed refresh with the applied snapshot', () => {
    const rules = [unicodeRule('👍', 'up')];
    establishOn('4', rules);
    api().get.mockImplementation(() => new Promise(() => {}));
    noteEmojiMutesChanged({ revision: '9' });
    emojiMutes = reducer(emojiMutes, { type: EMOJI_MUTES_REVISION, revision: '9' });
    emojiMutes = reducer(emojiMutes, { type: EMOJI_MUTES_FAIL, failure: 'unavailable' });
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('revision')).toBe('9');
    expect(emojiMutes.get('appliedRevision')).toBe('4');

    const incoming = {
      id: 'late',
      content: 'hello 👍 ✨',
      emoji_mutes_revision: '4',
      emoji_reactions: [
        { name: '👍', count: 1, account_ids: ['2'] },
        { name: '✨', count: 1, account_ids: ['3'] },
      ],
      emoji_reactions_count: 2,
    };
    const projected = guardImportedReactions(undefined, incoming, currentEmojiMutes(), emojiReactionEventsAccepted(), appliedEmojiMuteRevision(), '9');
    expect(projected.emoji_reactions.map(group => group.name)).toEqual(['✨']);
    expect(projected.emoji_reactions_withheld).toBeUndefined();
    expect(projected.content).toBe('hello 👍 ✨');

    statuses = statusesReducer(statuses, { type: STATUS_IMPORT, status: incoming });
    expect(statuses.getIn(['late', 'emoji_reactions']).size).toBe(1);
    expect(statuses.getIn(['late', 'emoji_reactions', 0, 'name'])).toBe('✨');
  });

  it('keeps a confirmed OFF snapshot through preference pending, failure, and another OFF', async () => {
    noteEmojiMuteDisabledLocally(true);
    installEmojiMutesForTests({ revision: '2', emoji_mutes: [] });
    dispatch({ type: EMOJI_MUTES_DISABLE });
    const pending = deferred();
    api().get.mockImplementation(url => (
      url === '/api/v1/fedibird/emoji_mute_preference' ? pending.promise : Promise.resolve({ data: [] })
    ));

    const confirming = syncEmojiMutes({ verify: true, reconnect: true })(dispatch, root);
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('availability')).toBe('disabled');
    expect(emojiMutes.get('phase')).toBe('ready');
    expect(emojiReactionEventsAccepted()).toBe(true);
    expect(api().get.mock.calls.map(call => call[0])).toEqual(['/api/v1/fedibird/emoji_mute_preference']);

    pending.resolve({ data: { enabled: false, explicit: true, known: true, preference_revision: '3' } });
    await confirming;
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('availability')).toBe('disabled');
    expect(api().get.mock.calls.map(call => call[0]).filter(url => url === '/api/v1/fedibird/emoji_mutes')).toEqual([]);

    api().get.mockRejectedValueOnce(httpError(500));
    await syncEmojiMutes({ verify: true, reconnect: true })(dispatch, root);
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('phase')).toBe('ready');
    expect(emojiMutes.get('failure')).toBe(null);
    expect(emojiMutes.get('syncFailure')).toBe('unavailable');
  });

  it('keeps the previous display when a reconnect learns ON but the rules GET fails, then applies the later success', async () => {
    noteEmojiMuteDisabledLocally(true);
    dispatch({ type: EMOJI_MUTES_DISABLE });
    let rulesReads = 0;
    api().get.mockImplementation(url => {
      if (url === '/api/v1/fedibird/emoji_mute_preference') {
        return Promise.resolve({ data: { enabled: true, explicit: true, known: true, preference_revision: '8' } });
      }

      if (url === '/api/v1/fedibird/emoji_mutes') {
        rulesReads += 1;
        if (rulesReads === 1) {
          return Promise.reject(httpError(503));
        }

        return Promise.resolve({
          data: { revision: '6', enabled: true, emoji_mutes: [unicodeRule('👍', 'up')] },
        });
      }

      return Promise.resolve({ data: [] });
    });

    await syncEmojiMutes({ verify: true, reconnect: true })(dispatch, root);
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('phase')).toBe('ready');
    expect(emojiMutes.get('availability')).toBe('disabled');
    expect(rulesReads).toBe(1);

    await syncEmojiMutes({ verify: true, reconnect: true })(dispatch, root);
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('availability')).toBe('enabled');
    expect(emojiMutes.get('appliedRevision')).toBe('6');
    expect(emojiMutes.get('rules').toJS()).toEqual([unicodeRule('👍', 'up')]);
    expect(currentEmojiMuteBoot().availability).toBe('enabled');
  });

  it('keeps the current rules through a new revision until a sufficiently new document arrives', async () => {
    const original = [unicodeRule('👍', 'up')];
    establishOn('4', original);
    const first = deferred();
    const second = deferred();
    let reads = 0;
    api().get.mockImplementation(url => {
      if (url !== '/api/v1/fedibird/emoji_mutes') {
        return Promise.resolve({ data: [] });
      }

      reads += 1;
      return reads === 1 ? first.promise : second.promise;
    });

    const older = syncEmojiMutes({ changed: { revision: '5' } })(dispatch, root);
    const newer = syncEmojiMutes({ changed: { revision: '7' } })(dispatch, root);
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('revision')).toBe('7');
    expect(emojiMutes.get('appliedRevision')).toBe('4');
    expect(emojiMutes.get('rules').toJS()).toEqual(original);
    expect(observedEmojiMuteRevision()).toBe('7');

    first.resolve({ data: { revision: '5', enabled: true, emoji_mutes: [] } });
    await older;
    expect(emojiMutes.get('appliedRevision')).toBe('4');
    expect(emojiMutes.get('rules').toJS()).toEqual(original);
    expect(emojiMutes.get('display')).toBe('apply');
    expect(appliedEmojiMuteRevision()).toBe('4');

    second.resolve({ data: { revision: '7', enabled: true, emoji_mutes: [unicodeRule('✨', 'spark')] } });
    await newer;
    expect(emojiMutes.get('appliedRevision')).toBe('7');
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('phase')).toBe('ready');
    expect(emojiMutes.get('rules').toJS()).toEqual([unicodeRule('✨', 'spark')]);
    expect(currentEmojiMutes()).toEqual([unicodeRule('✨', 'spark')]);
  });

  it('does not let an older success or an older error rewind a newer snapshot', async () => {
    establishOn('4', [unicodeRule('👍', 'up')]);
    const slow = deferred();
    let emojiReads = 0;
    api().get.mockImplementation(url => {
      if (url === '/api/v1/fedibird/emoji_mutes') {
        emojiReads += 1;
        if (emojiReads === 1) {
          return slow.promise;
        }

        return Promise.resolve({
          data: { revision: '9', enabled: true, emoji_mutes: [unicodeRule('✨', 'spark')] },
        });
      }

      return Promise.resolve({ data: [] });
    });
    const pending = noteEmojiMutesChanged({ revision: '8' });
    dispatch({ type: EMOJI_MUTES_REVISION, revision: '8' });
    await syncEmojiMutes({ changed: { revision: '9' } })(dispatch, root);
    expect(emojiMutes.get('appliedRevision')).toBe('9');

    slow.resolve({ data: { revision: '8', enabled: true, emoji_mutes: [unicodeRule('👍', 'up')] } });
    await pending;
    expect(emojiMutes.get('appliedRevision')).toBe('9');
    expect(emojiMutes.get('rules').toJS()).toEqual([unicodeRule('✨', 'spark')]);
    expect(appliedEmojiMuteRevision()).toBe('9');

    const lateError = reducer(emojiMutes, { type: EMOJI_MUTES_FAIL, failure: 'unavailable' });
    expect(lateError.get('appliedRevision')).toBe('9');
    expect(lateError.get('display')).toBe('apply');
    expect(lateError.get('phase')).toBe('ready');
    expect(reducer(lateError, { type: EMOJI_MUTES_APPLY, revision: '8', mutes: [], recovered: true })).toBe(lateError);
  });

  it('applies a confirmed OFF and keeps the previous ON snapshot when that save fails', async () => {
    establishOn('4', [unicodeRule('👍', 'up')]);
    api().patch.mockResolvedValueOnce({
      data: { enabled: false, explicit: true, known: true, preference_revision: '3' },
    });
    api().get.mockResolvedValue({ data: [] });

    const saved = await dispatch(disableEmojiMuteFeature());
    expect(saved).toMatchObject({ enabled: false, applied: true });
    expect(emojiMutes.get('display')).toBe('show');
    expect(emojiMutes.get('availability')).toBe('disabled');

    noteEmojiMuteEnabledLocally();
    establishOn('5', [unicodeRule('✨', 'spark')]);
    api().patch.mockRejectedValueOnce(new Error('offline'));
    api().get.mockRejectedValueOnce(new Error('offline'));
    await expect(dispatch(disableEmojiMuteFeature())).rejects.toThrow(/offline/);
    expect(emojiMutes.get('display')).toBe('apply');
    expect(emojiMutes.get('appliedRevision')).toBe('5');
    expect(emojiMutes.get('rules').toJS()).toEqual([unicodeRule('✨', 'spark')]);
  });

  it('drops the snapshot at a viewer boundary and still suppresses the next unverified load', () => {
    establishOn();
    resetEmojiMuteSession();
    dispatch({ type: EMOJI_MUTES_RESET });
    expect(emojiMuteDocumentReady()).toBe(false);
    expect(appliedEmojiMuteRevision()).toBe(null);
    expect(currentEmojiMutes()).toEqual([]);
    expect(emojiMutes.get('display')).toBe('suppress');
    expect(emojiMutes.get('established')).toBe(false);
    expect(emojiMutes.get('phase')).toBe('loading');

    const leaked = reducer(emojiMutes, {
      type: EMOJI_MUTES_APPLY,
      revision: '4',
      mutes: [unicodeRule('👍', 'up')],
      availability: 'enabled',
    });
    resetEmojiMuteSession();
    const next = reducer(undefined, { type: EMOJI_MUTES_RESET });
    expect(next.get('display')).toBe('suppress');
    expect(next.get('rules').size).toBe(0);
    expect(leaked.get('appliedRevision')).toBe('4');
    expect(emojiReactionEventsAccepted()).toBe(false);
  });

  it('does not treat a revision notice or a confirming load as the applied document', () => {
    establishOn('4', [unicodeRule('👍', 'up')]);
    let state = reducer(emojiMutes, { type: EMOJI_MUTES_REVISION, revision: '4' });
    expect(state).toBe(emojiMutes);

    state = reducer(state, { type: EMOJI_MUTES_REVISION, revision: '5' });
    state = reducer(state, { type: EMOJI_MUTES_REVISION, revision: '5' });
    state = reducer(state, { type: EMOJI_MUTES_LOAD, verify: true });
    state = reducer(state, { type: EMOJI_MUTES_CONFIRM });
    state = reducer(state, { type: EMOJI_MUTES_ENABLE });
    expect(state.get('display')).toBe('apply');
    expect(state.get('phase')).toBe('ready');
    expect(state.get('appliedRevision')).toBe('4');
    expect(state.get('revision')).toBe('5');
    expect(state.get('rules').toJS()).toEqual([unicodeRule('👍', 'up')]);
    expect(state.get('syncPhase')).toBe('loading');
  });
});
