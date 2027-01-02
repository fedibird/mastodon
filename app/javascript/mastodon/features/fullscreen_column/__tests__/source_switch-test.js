import { fromJS, List } from 'immutable';
import { fullscreenChoices, fullscreenAccountChoice } from '../choices';
import { fullscreenScopeSupported, resolveFullscreenSource } from '../sources';
import { openFullscreenColumn, enterFullscreenMedia, switchFullscreenSource, popFullscreenSource, rewindFullscreenToDepth, startFullscreenOnLaunch } from 'mastodon/actions/fullscreen_column';
import reducer from 'mastodon/reducers/fullscreen_column';
import { fullscreenLayerDepth } from '../overlay_history';

const intl = { formatMessage: (message, values) => message.defaultMessage.replace('{title}', values?.title || '') };
const snapshot = () => fromJS({
  meta: { me: '1', layout: 'mobile', fullscreen_default_mode: 'media', fullscreen_on_start: true },
  accounts: { 1: { acct: 'me' }, 2: { acct: 'other@example.test' } },
  settings: {
    columns: [
      { id: 'HOME', uuid: 'home' },
      { id: 'NOTIFICATIONS', uuid: 'notification' },
      { id: 'LIST', uuid: 'list', params: { id: '23' } },
      { id: 'DIRECT', uuid: 'direct' },
    ],
  },
  lists: { 23: { title: 'Friends' }, 24: { title: 'News' } },
  modal: [],
});

function harness (initial = snapshot()) {
  let state = initial;
  const dispatch = action => {
    if (typeof action === 'function') return action(dispatch, () => state);
    state = state.set('fullscreenColumn', reducer(state.get('fullscreenColumn'), action));
    return action;
  };
  return { dispatch, state: () => state };
}

describe('fullscreen navigation', () => {
  it('offers pinned and unpinned lists, and excludes non-post columns', () => {
    const choices = fullscreenChoices(snapshot(), intl);
    expect(choices.map(choice => choice.title)).toContain('Lists: Friends (pinned)');
    expect(choices.map(choice => choice.title)).toContain('Lists: News');
    expect(choices.some(choice => /notifications|direct|community|search/.test(choice.key))).toBe(false);
  });

  it.each(['notifications', 'direct', 'search', 'community'])('rejects %s at both entry and resolver', kind => {
    expect(fullscreenScopeSupported(null, kind)).toBe(false);
    expect(resolveFullscreenSource(snapshot(), { fullscreenKind: kind })).toBeNull();
  });

  it('starts once on launch, honors the default mode, and leaves deep links alone', () => {
    const h = harness();
    expect(h.dispatch(startFullscreenOnLaunch({ pathname: '/notifications' }))).toBeNull();
    expect(h.dispatch(startFullscreenOnLaunch({ pathname: '/', firstLaunch: true }))).toBeNull();
    expect(h.dispatch(startFullscreenOnLaunch({ pathname: '/getting-started' }))).toEqual(expect.any(String));
    expect(h.state().getIn(['fullscreenColumn', 'presentation', 'appearance'])).toBe('media');
    expect(h.dispatch(startFullscreenOnLaunch({ pathname: '/' }))).toBeNull();
  });

  it('rewinds multiple source layers to the requested browser history depth', () => {
    const h = harness();
    h.dispatch(openFullscreenColumn({ layoutScope: 'home', pathname: '/timelines/home' }));
    h.dispatch(switchFullscreenSource({ layoutScope: 'list', params: { id: '23' } }));
    h.dispatch(switchFullscreenSource({ layoutScope: 'list', params: { id: '24' } }));
    expect(fullscreenLayerDepth(h.state().get('fullscreenColumn'))).toBe(3);
    h.dispatch(rewindFullscreenToDepth(1));
    expect(h.state().getIn(['fullscreenColumn', 'source', 'scope'])).toBe('home');
    expect(fullscreenLayerDepth(h.state().get('fullscreenColumn'))).toBe(1);
  });

  it('switches sources without replacing the view, and returns with the original anchor and composer', () => {
    const h = harness();
    h.dispatch(openFullscreenColumn({ layoutScope: 'home', pathname: '/timelines/home' }));
    const viewId = h.state().getIn(['fullscreenColumn', 'viewId']);
    const choice = fullscreenAccountChoice(h.state(), '/accounts/2');
    expect(h.dispatch(switchFullscreenSource(choice, '42'))).toBe(true);
    const session = h.state().get('fullscreenColumn');
    expect(session.get('viewId')).toBe(viewId);
    expect(session.getIn(['source', 'accountId'])).toBe('2');
    expect(session.get('composerId')).not.toBe('fullscreen:home:/timelines/home');
    expect(fullscreenLayerDepth(session)).toBe(2);
    expect(h.dispatch(popFullscreenSource())).toBe(true);
    expect(h.state().getIn(['fullscreenColumn', 'source', 'scope'])).toBe('home');
    expect(h.state().getIn(['fullscreenColumn', 'anchorStatusId'])).toBe('42');
    expect(h.state().getIn(['fullscreenColumn', 'composerId'])).toBe('fullscreen:home:/timelines/home');
    expect(h.state().getIn(['fullscreenColumn', 'sourceHistory'])).toEqual(List());
  });
});

it('restores the original mode and anchor across temporary media and source history', () => {
  const h = harness();
  h.dispatch(openFullscreenColumn({ layoutScope: 'home', pathname: '/timelines/home' }));
  // Our snapshot defaults to media; explicitly choose a normal presentation.
  h.dispatch({ type: 'FULLSCREEN_COLUMN_PATCH', patch: { presentation: h.state().getIn(['fullscreenColumn', 'presentation']).set('appearance', 'card').set('scale', 'dense') } });
  expect(h.dispatch(enterFullscreenMedia('media:42:0:19', '42'))).toBe(true);
  expect(fullscreenLayerDepth(h.state().get('fullscreenColumn'))).toBe(2);
  expect(h.state().getIn(['fullscreenColumn', 'presentation', 'selectedMedia'])).toBe('media:42:0:19');
  h.dispatch(switchFullscreenSource(fullscreenAccountChoice(h.state(), '/accounts/2'), '42'));
  expect(fullscreenLayerDepth(h.state().get('fullscreenColumn'))).toBe(3);
  h.dispatch(rewindFullscreenToDepth(2));
  expect(h.state().getIn(['fullscreenColumn', 'presentation', 'appearance'])).toBe('media');
  h.dispatch(rewindFullscreenToDepth(1));
  expect(h.state().getIn(['fullscreenColumn', 'presentation', 'appearance'])).toBe('card');
  expect(h.state().getIn(['fullscreenColumn', 'presentation', 'scale'])).toBe('dense');
  expect(h.state().getIn(['fullscreenColumn', 'anchorStatusId'])).toBe('42');
});

it.each([
  [undefined, 'media'], [null, 'media'], ['media', 'media'], ['source', 'media'],
  ['invalid', 'media'], ['normal', 'normal'], ['card', 'card'],
])('opens %s as %s without following the source layout', (mode, expected) => {
  for (const layout of ['normal', 'card-2', 'media']) {
    let state = snapshot().setIn(['settings', 'home', 'layoutMode'], layout)
      .setIn(['settings', 'columns', 0, 'params', 'layoutMode'], layout);
    state = mode === undefined ? state.deleteIn(['meta', 'fullscreen_default_mode']) : state.setIn(['meta', 'fullscreen_default_mode'], mode);
    for (const startup of [false, true]) {
      const h = harness(state);
      if (startup) {
        h.dispatch(startFullscreenOnLaunch({ pathname: '/timelines/home' }));
      } else {
        h.dispatch(openFullscreenColumn({ layoutScope: 'home', pathname: '/timelines/home' }));
      }
      expect(h.state().getIn(['fullscreenColumn', 'source', 'layoutMode'])).toBe(layout);
      expect(h.state().getIn(['fullscreenColumn', 'presentation', 'appearance'])).toBe(expected);
      expect(h.state().getIn(['fullscreenColumn', 'presentation', 'browseMode'])).toBe(expected === 'media' ? 'read' : 'grid');
    }
  }
});

it('uses an independent cursor for the fullscreen account gallery', () => {
  const source = resolveFullscreenSource(snapshot(), { fullscreenKind: 'account_media', pathname: '/accounts/2/media/Cats' });
  expect(source.dataTimelineId).toBe('account:2:gallery-media:cats');
  expect(source.expandParams).toEqual({ accountId: '2', tagged: 'Cats' });
  expect(source.supportsStatusLayout).toBe(false);
});
