jest.mock('../../api', () => ({ __esModule: true, default: jest.fn(), getLinks: () => ({ refs: [] }) }));
jest.mock('../../web_ui_origin', () => ({ ...jest.requireActual('../../web_ui_origin'), strictWebUI: true }));
jest.mock('../importer', () => ({
  ...jest.requireActual('../importer'),
  importFetchedStatuses: jest.fn(() => ({ type: 'TEST_IMPORT' })),
  importFetchedAccounts: jest.fn(() => ({ type: 'TEST_ACCOUNTS' })),
}));
jest.mock('../markers', () => ({ submitMarkers: () => ({ type: 'TEST_MARKERS' }) }));

import { fromJS } from 'immutable';

import api from '../../api';
import timelines from '../../reducers/timelines';
import { externalFeedSession } from '../../external_feeds/session';
import { importFetchedAccounts, importFetchedStatuses } from '../importer';
import { expandHomeTimeline, connectTimeline, disconnectTimeline, markAsPartial, TIMELINE_UPDATE } from '../timelines';

const anchor = '123456789012345678';
const newer = '123456789012345679';
const beforeAnchor = '123456789012345677';

describe('verified entrance home catch-up', () => {
  let state, get, reply;

  const dispatch = action => {
    if (typeof action === 'function') return action(dispatch, () => state);
    state = state.update('timelines', current => timelines(current, action));
    return action;
  };
  const items = () => state.getIn(['timelines', 'home', 'items']).toJS();
  const read = (ids, { status = 200, compact = true, during, reconnect = true } = {}) =>
    new Promise(resolve => {
      dispatch(expandHomeTimeline({ externalReconnect: reconnect }, resolve));
      if (during) during();
      const rows = ids.map(id => ({ id }));
      reply({ status, headers: {}, data: compact ? { statuses: rows, accounts: [], relationships: [] } : rows });
    });

  beforeEach(() => {
    state = fromJS({
      meta: { me: '1' },
      timelines: { home: { items: [anchor, '70', null, '50'], pendingItems: [], online: true } },
    });
    dispatch(disconnectTimeline('home'));
    dispatch(connectTimeline('home'));
    get = jest.fn(() => new Promise(resolve => {
      reply = resolve;
    }));
    api.mockReturnValue({ get });
    importFetchedStatuses.mockClear();
    importFetchedAccounts.mockClear();
  });

  it('ignores the old home cursor when leaving follow recommendations until the first page reloads', async () => {
    dispatch(markAsPartial('home'));
    const done = jest.fn();
    dispatch(expandHomeTimeline({ maxId: anchor }, done));

    expect(get).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledTimes(1);
    expect(state.getIn(['timelines', 'home', 'isPartial'])).toBe(true);

    await read([anchor], { reconnect: false });
    expect(get.mock.calls[0][1].params.max_id).toBeUndefined();
    expect(get.mock.calls[0][1].params.since_id).toBeUndefined();
    expect(items()).toEqual([anchor]);
    expect(state.getIn(['timelines', 'home', 'isPartial'])).toBe(false);
  });

  it.each(['items', 'pendingItems'])('keeps older pages available while a partial home has %s', async key => {
    dispatch(markAsPartial('home'));
    state = state.setIn(['timelines', 'home', key], fromJS([anchor]));
    const done = new Promise(resolve => dispatch(expandHomeTimeline({ maxId: anchor }, resolve)));
    expect(get.mock.calls[0][1].params.max_id).toBe(anchor);
    reply({ status: 206, headers: {}, data: [{ id: beforeAnchor }] });
    await done;
    expect(state.getIn(['timelines', 'home', 'isPartial'])).toBe(true);
  });

  it.each([true, false])('closes just the leading gap on confirmed overlap (compact=%s)', async compact => {
    expect(await read([anchor], { compact })).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][1].params.since_id).toBe(beforeAnchor);
    expect(items()).toEqual([anchor, '70', null, '50']);
    expect(importFetchedStatuses).toHaveBeenCalledWith([]);
  });

  const compactPage = (statuses, references, during) => new Promise(resolve => {
    dispatch(expandHomeTimeline({}, resolve));
    if (during) during();
    const accounts = [...statuses, ...references].map(row => ({ id: row.account }));
    reply({ status: 200, headers: {}, data: { statuses, referenced_statuses: references, accounts, relationships: [] } });
  });

  it('does not import stale bodies and accounts from a boundary-only boost', async () => {
    const boost = { id: anchor, reblog: '60', account: '1' };
    const original = { id: '60', quote: '55', account: '2' };
    const quote = { id: '55', account: '3' };
    expect(await compactPage([boost], [original, quote])).toBeNull();
    expect(importFetchedStatuses).toHaveBeenCalledWith([]);
    expect(importFetchedAccounts).toHaveBeenCalledWith([]);
    expect(items()[0]).toBe(anchor);
  });

  it('keeps shared references and the quote of a retained boost', async () => {
    const overlap = { id: anchor, quote_id: '55', account: '1', reblog: '44' };
    const fresh = { id: newer, reblog: '60', account: '2' };
    const original = { id: '60', quote: '55', account: '3' };
    const quote = { id: '55', account: '4' };
    const unused = { id: '44', account: '5' };
    expect(await compactPage([fresh, overlap], [quote, unused, original])).toBeNull();
    expect(importFetchedStatuses).toHaveBeenCalledWith([fresh, quote, original]);
    expect(importFetchedAccounts).toHaveBeenCalledWith([{ id: '2' }, { id: '4' }, { id: '3' }]);
  });

  it('preserves a live edit to a shared quote during ordinary refresh', async () => {
    const overlap = { id: anchor, quote_id: '55', account: '1' };
    const fresh = { id: newer, quote_id: '55', account: '2' };
    const quote = { id: '55', account: '4' };
    expect(await compactPage([fresh, overlap], [quote], () => externalFeedSession.noteStatus('55'))).toBeNull();
    expect(importFetchedStatuses).toHaveBeenCalledWith([fresh]);
  });

  it('joins the old boundary and keeps a fresh gap while polling', async () => {
    dispatch(disconnectTimeline('home'));
    expect(await read([newer, anchor], { reconnect: false })).toBeNull();
    expect(get.mock.calls[0][1].params.since_id).toBe(beforeAnchor);
    expect(items()).toEqual([null, newer, anchor, '70', null, '50']);
    expect(importFetchedStatuses).toHaveBeenCalledWith([{ id: newer }]);
  });

  it.each([0, 2])('keeps missing rows reachable after a fallback with %i new rows', async count => {
    dispatch(disconnectTimeline('home'));
    const early = ['123456789012345680', newer].slice(0, count);
    const previous = [...early, anchor, '70', null, '50'];
    expect(await read([...early, anchor], { reconnect: false })).toBeNull();
    expect(items()).toEqual([null, ...previous]);
    expect(state.getIn(['timelines', 'home', 'isPartial'])).toBe(false);

    dispatch(connectTimeline('home'));
    const page = Array.from({ length: 20 }, (_, i) => String(200 - i).padEnd(18, '0'));
    expect(await read(page)).toBeNull();
    expect(items()).toEqual([...page, null, ...previous]);

    const missing = ['180000000000000000', '179000000000000000'];
    const done = new Promise(resolve => dispatch(expandHomeTimeline({ maxId: page[19] }, resolve)));
    const statuses = [...missing, previous[0]].map(id => ({ id }));
    reply({ status: 200, headers: {}, data: { statuses, accounts: [], relationships: [] } });
    expect(await done).toBeNull();
    expect(items()).toEqual([...page, ...missing, ...previous]);
  });

  it('keeps distinct holes across consecutive full fallback pages', async () => {
    dispatch(disconnectTimeline('home'));
    const first = Array.from({ length: 20 }, (_, i) => String(200 - i).padEnd(18, '0'));
    const second = Array.from({ length: 20 }, (_, i) => String(300 - i).padEnd(18, '0'));
    expect(await read(first, { reconnect: false })).toBeNull();
    expect(await read(second, { reconnect: false })).toBeNull();
    expect(items()).toEqual([null, ...second, null, ...first, null, anchor, '70', null, '50']);
    dispatch(connectTimeline('home'));
    expect(await read([second[0]])).toBeNull();
    expect(items()).toEqual([...second, null, ...first, null, anchor, '70', null, '50']);
  });

  it('keeps a real gap when 20 rows do not reach the anchor', async () => {
    const page = Array.from({ length: 20 }, (_, i) => String(200 - i).padEnd(18, '0'));
    expect(await read(page)).toBeNull();
    expect(items()).toEqual([...page, null, anchor, '70', null, '50']);
  });

  it('does not infer coverage from a short or empty page', async () => {
    await read([]);
    expect(items()[0]).toBeNull();
    await read([newer]);
    expect(items().slice(0, 3)).toEqual([newer, null, anchor]);
  });

  it('keeps the gap during regeneration even with overlap', async () => {
    await read([anchor], { status: 206 });
    expect(items()[0]).toBeNull();
    expect(state.getIn(['timelines', 'home', 'isPartial'])).toBe(true);
  });

  it('never closes a gap moved by an in-flight update', async () => {
    await read([anchor], { during: () => dispatch({ type: TIMELINE_UPDATE, timeline: 'home', status: { id: newer } }) });
    expect(items().slice(0, 3)).toEqual([newer, null, anchor]);
  });

  it('does not reinsert an anchor removed during the request', async () => {
    const remove = () => {
      state = state.deleteIn(['timelines', 'home', 'items', 1]);
    };
    await read([anchor], { during: remove });
    expect(items()).toEqual([null, '70', null, '50']);
  });

  it('can fill the real gap below a full page with max_id', async () => {
    const page = Array.from({ length: 20 }, (_, i) => String(200 - i).padEnd(18, '0'));
    await read(page);
    const maxId = page[19];
    const done = new Promise(resolve => dispatch(expandHomeTimeline({ maxId }, resolve)));
    expect(get.mock.calls[1][1].params).toMatchObject({ max_id: maxId });
    expect(get.mock.calls[1][1].params.since_id).toBeUndefined();
    const missing = ['180000000000000000', '179000000000000000'];
    reply({ status: 200, headers: {}, data: { statuses: [...missing, anchor, '70'].map(id => ({ id })), accounts: [], relationships: [] } });
    expect(await done).toBeNull();
    expect(items()).toEqual([...page, ...missing, anchor, '70', null, '50']);
  });

  it('handles the pending queue without disturbing the displayed page', async () => {
    state = state.setIn(['timelines', 'home', 'pendingItems'], fromJS([null, newer]))
      .setIn(['timelines', 'home', 'items'], fromJS([anchor]));
    await read([newer]);
    expect(state.getIn(['timelines', 'home', 'pendingItems']).toJS()).toEqual([newer]);
    expect(items()).toEqual([anchor]);
  });

  it('does not confirm a gap after another disconnect', async () => {
    await read([anchor], { during: () => dispatch(disconnectTimeline('home')) });
    expect(items()[0]).toBeNull();
  });

  it('leaves ordinary refresh cursors and older gaps alone', async () => {
    state = state.deleteIn(['timelines', 'home', 'items', 0]);
    await read([]);
    expect(get.mock.calls[0][1].params.since_id).toBe(anchor);
    expect(items()).toEqual([anchor, '70', null, '50']);
  });
});
