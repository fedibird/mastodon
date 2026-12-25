jest.mock('../../api', () => ({ __esModule: true, default: jest.fn(), getLinks: () => ({ refs: [] }) }));
jest.mock('../../web_ui_origin', () => ({ ...jest.requireActual('../../web_ui_origin'), strictWebUI: true }));
jest.mock('../importer', () => ({
  ...jest.requireActual('../importer'),
  importFetchedStatuses: jest.fn(() => ({ type: 'TEST_IMPORT' })),
  importFetchedAccounts: () => ({ type: 'TEST_ACCOUNTS' }),
}));
jest.mock('../markers', () => ({ submitMarkers: () => ({ type: 'TEST_MARKERS' }) }));

import { fromJS } from 'immutable';

import api from '../../api';
import timelines from '../../reducers/timelines';
import { importFetchedStatuses } from '../importer';
import { expandHomeTimeline, disconnectTimeline, TIMELINE_UPDATE } from '../timelines';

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
    get = jest.fn(() => new Promise(resolve => {
      reply = resolve;
    }));
    api.mockReturnValue({ get });
    importFetchedStatuses.mockClear();
  });

  it.each([true, false])('closes just the leading gap on confirmed overlap (compact=%s)', async compact => {
    expect(await read([anchor], { compact })).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][1].params.since_id).toBe(beforeAnchor);
    expect(items()).toEqual([anchor, '70', null, '50']);
    expect(importFetchedStatuses).toHaveBeenCalledWith([]);
  });

  it('joins a fallback page with the old boundary without importing it twice', async () => {
    expect(await read([newer, anchor], { reconnect: false })).toBeNull();
    expect(get.mock.calls[0][1].params.since_id).toBe(beforeAnchor);
    expect(items()).toEqual([newer, anchor, '70', null, '50']);
    expect(importFetchedStatuses).toHaveBeenCalledWith([{ id: newer }]);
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
    state = state.setIn(['timelines', 'home', 'online'], true);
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
