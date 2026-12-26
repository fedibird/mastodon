import { Map as ImmutableMap } from 'immutable';
import api from '../../api';
import { sessionLocked } from '../../web_ui_session';
import { disconnectTimeline, TIMELINE_DELETE, TIMELINE_EXPIRE } from '../timelines';
import { importFetchedStatuses } from '../importer';
import conversations from '../../reducers/conversations';
import {
  CONVERSATIONS_READ,
  deleteConversationSuccess,
  expandConversationsSuccess,
  mountConversations,
  recoverConversations,
  unmountConversations,
  updateConversations,
} from '../conversations';

jest.mock('../../api', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../../web_ui_session', () => ({ sessionLocked: jest.fn() }));
jest.mock('../importer', () => ({
  importFetchedAccounts: () => ({ type: 'ACCOUNTS' }),
  importFetchedStatus: () => ({ type: 'STATUS' }),
  importFetchedStatuses: jest.fn(() => ({ type: 'STATUSES' })),
}));

const item = (id, status = id, unread = true) => ({
  id: String(id), unread, accounts: [{ id: '9' }], last_status: { id: String(status) },
});

describe('direct conversation recovery', () => {
  let state, get, dispatch;
  const rows = () => state.getIn(['conversations', 'items']).toJS();
  const getState = () => state;
  const disconnect = () => dispatch(disconnectTimeline('direct'));
  const reconnect = () => dispatch(recoverConversations());

  beforeEach(() => {
    jest.clearAllMocks();
    sessionLocked.mockReturnValue(false);
    get = jest.fn();
    api.mockReturnValue({ get });
    state = ImmutableMap({ meta: ImmutableMap({ access_token: 'one' }) });
    dispatch = action => {
      if (typeof action === 'function') return action(dispatch, getState);
      state = state.update('conversations', current => conversations(current, action));
      return action;
    };
    dispatch(mountConversations());
    dispatch(expandConversationsSuccess([item(1)], null, false));
  });

  it('walks forward across more than one page, even when a live event arrived first', async () => {
    disconnect();
    dispatch(updateConversations(item(24)));
    get.mockResolvedValueOnce({ data: Array.from({ length: 20 }, (_, i) => item(21 - i)) });
    get.mockResolvedValueOnce({ data: [item(24), item(23), item(22)] });
    await reconnect();
    expect(get.mock.calls.map(([url, { params }]) => [url, params.min_id])).toEqual([
      ['/api/v1/conversations', '1'], ['/api/v1/conversations', '21'],
    ]);
    expect(rows().map(row => row.id)).toEqual(Array.from({ length: 24 }, (_, i) => String(24 - i)));
    expect(state.getIn(['conversations', 'hasMore'])).toBe(false);
  });

  it('keeps newer messages, local reads and deletes when a response arrives late', async () => {
    dispatch(expandConversationsSuccess([item(2), item(3)], null, false));
    disconnect();
    get.mockResolvedValue({ data: [item(4), item(3, 8), item(2, 7), item(1, 6)] });
    const pending = reconnect();
    dispatch(updateConversations(item(1, 10)));
    dispatch(updateConversations(item(2, 7)));
    dispatch({ type: CONVERSATIONS_READ, id: '2' });
    dispatch(deleteConversationSuccess('3'));
    await pending;
    expect(rows().map(row => [row.last_status, row.unread])).toEqual([['10', true], ['7', false], ['4', true]]);
    expect(importFetchedStatuses).toHaveBeenCalledWith([{ id: '4' }]);
    dispatch(updateConversations(item(1, 6)));
    dispatch(updateConversations(item(3, 8)));
    expect(rows().map(row => row.id)).toEqual(['1', '2', '4']);
    expect(rows()[0].last_status).toBe('10');
  });

  it.each(['disconnect', 'unmount', 'token', 'lock'])('drops late results before importing on %s', async reason => {
    disconnect();
    get.mockResolvedValue({ data: [item(2)] });
    const pending = reconnect();
    if (reason === 'disconnect') disconnect();
    if (reason === 'unmount') dispatch(unmountConversations());
    if (reason === 'token') state = state.setIn(['meta', 'access_token'], 'two');
    if (reason === 'lock') sessionLocked.mockReturnValue(true);
    await pending;
    expect(importFetchedStatuses).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(1);
  });

  it.each([TIMELINE_DELETE, TIMELINE_EXPIRE])('does not reimport a removed status on %s', async type => {
    disconnect();
    get.mockResolvedValue({ data: [item(3), item(2)] });
    const pending = reconnect();
    dispatch(updateConversations(item(2)));
    dispatch({ type, id: '2', references: [] });
    await pending;
    expect(importFetchedStatuses).toHaveBeenCalledWith([{ id: '3' }]);
    expect(rows()[0].id).toBe('3');
  });

  it('accepts a later explicit unread event for the same status', () => {
    dispatch({ type: CONVERSATIONS_READ, id: '1' });
    expect(rows()[0].unread).toBe(false);
    dispatch(updateConversations(item(1)));
    expect(rows()[0].unread).toBe(true);
  });

  it('fills an initially empty list and leaves the pagination state alone', async () => {
    dispatch(deleteConversationSuccess('1'));
    disconnect();
    get.mockResolvedValueOnce({ data: [item(2)] });
    await reconnect();
    expect(get.mock.calls[0][1].params.min_id).toBe('0');
    expect(rows().map(row => row.id)).toEqual(['2']);
    expect(state.getIn(['conversations', 'hasMore'])).toBe(false);
  });

  it('does not fetch on unrelated disconnects or after the gap is closed', async () => {
    dispatch(disconnectTimeline('home'));
    await reconnect();
    expect(get).not.toHaveBeenCalled();
    disconnect();
    get.mockResolvedValueOnce({ data: [] });
    await reconnect();
    await reconnect();
    expect(get).toHaveBeenCalledTimes(1);
    expect(rows().map(row => row.id)).toEqual(['1']);
  });

  it('preserves the gap after a failure and does not poll', async () => {
    disconnect();
    get.mockRejectedValueOnce(new Error('offline'));
    await reconnect();
    expect(get).toHaveBeenCalledTimes(1);
    dispatch(updateConversations(item(3)));
    disconnect();
    get.mockResolvedValueOnce({ data: [item(3), item(2)] });
    await reconnect();
    expect(get.mock.calls[1][1].params.min_id).toBe('1');
    expect(rows().map(row => row.id)).toEqual(['3', '2', '1']);
  });
});
