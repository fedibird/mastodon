import compareId from '../compare_id';
import { sessionLocked } from '../web_ui_session';
import api, { getLinks } from '../api';
import {
  importFetchedAccounts,
  importFetchedStatuses,
  importFetchedStatus,
} from './importer';

export const CONVERSATIONS_MOUNT   = 'CONVERSATIONS_MOUNT';
export const CONVERSATIONS_UNMOUNT = 'CONVERSATIONS_UNMOUNT';

export const CONVERSATIONS_FETCH_REQUEST = 'CONVERSATIONS_FETCH_REQUEST';
export const CONVERSATIONS_FETCH_SUCCESS = 'CONVERSATIONS_FETCH_SUCCESS';
export const CONVERSATIONS_FETCH_FAIL    = 'CONVERSATIONS_FETCH_FAIL';
export const CONVERSATIONS_UPDATE        = 'CONVERSATIONS_UPDATE';

export const CONVERSATIONS_RECOVERY_START = 'CONVERSATIONS_RECOVERY_START';
export const CONVERSATIONS_RECOVERY_END = 'CONVERSATIONS_RECOVERY_END';
export const CONVERSATIONS_RECOVERED = 'CONVERSATIONS_RECOVERED';
export const CONVERSATIONS_READ = 'CONVERSATIONS_READ';

export const CONVERSATIONS_DELETE_REQUEST = 'CONVERSATIONS_DELETE_REQUEST';
export const CONVERSATIONS_DELETE_SUCCESS = 'CONVERSATIONS_DELETE_SUCCESS';
export const CONVERSATIONS_DELETE_FAIL    = 'CONVERSATIONS_DELETE_FAIL';

export const mountConversations = () => ({
  type: CONVERSATIONS_MOUNT,
});

export const unmountConversations = () => ({
  type: CONVERSATIONS_UNMOUNT,
});

export const markConversationRead = conversationId => (dispatch, getState) => {
  dispatch({
    type: CONVERSATIONS_READ,
    id: conversationId,
  });

  api(getState).post(`/api/v1/conversations/${conversationId}/read`);
};

const canImportConversation = (state, item, current, fromRequest) => {
  if (state.getIn(['conversations', 'removedStatuses'])?.has(item.last_status?.id)) return false;
  if (state.getIn(['conversations', 'deleted'])?.has(item.id)) return false;

  const previous = current?.get('last_status');
  if (!previous) return true;

  const incoming = item.last_status?.id;
  // A removed latest status may legitimately expose an older one.
  if (!incoming || compareId(incoming, previous) < 0) return !!state.get('statuses') && !state.hasIn(['statuses', previous]);

  // A live unread event can be an explicit change made on another device.
  return !fromRequest || incoming !== previous || current.get('unread') || !item.unread;
};

const filterIncoming = (state, rows) => {
  const byId = new Map();
  state.getIn(['conversations', 'items']).forEach(row => byId.set(row.get('id'), row));
  return rows.filter(item => canImportConversation(state, item, byId.get(item.id), true));
};

const importConversations = (dispatch, conversations) => {
  dispatch(importFetchedAccounts(conversations.reduce((aggr, item) => aggr.concat(item.accounts), [])));
  dispatch(importFetchedStatuses(conversations.map(item => item.last_status).filter(Boolean)));
};

const PAGE_SIZE = 20;

export const recoverConversations = () => async (dispatch, getState) => {
  const gap = getState().getIn(['conversations', 'gap']);
  const token = getState().getIn(['meta', 'access_token']);
  const current = () => !sessionLocked() && getState().getIn(['meta', 'access_token']) === token && getState().getIn(['conversations', 'gap']) === gap;
  if (!gap || !token || !current() || getState().hasIn(['conversations', 'removedStatuses'])) return;

  dispatch({ type: CONVERSATIONS_RECOVERY_START });
  const rows = new Map();
  let cursor = gap.minId;
  try {
    // min_id returns the nearest newer page, newest first. Never follow
    // an absolute Link URL or advance past an unfilled gap on failure.
    while (current()) {
      const params = { min_id: cursor || undefined, limit: PAGE_SIZE };
      const response = await api(getState).get('/api/v1/conversations', { params }).catch(() => null);
      // Keep the cursor for the next reconnect, without polling on failure.
      if (!response || !current()) return;
      const { data } = response;

      data.forEach(item => rows.set(item.id, item));
      if (!cursor || data.length < PAGE_SIZE) break;
      const next = data[0].last_status?.id;
      if (!next || compareId(next, cursor) <= 0) return;
      cursor = next;
    }

    if (!current()) return;
    const conversations = filterIncoming(getState(), Array.from(rows.values()));
    if (conversations.length) importConversations(dispatch, conversations);
    dispatch({ type: CONVERSATIONS_RECOVERED, conversations });
  } finally {
    if (getState().getIn(['conversations', 'gap']) === gap) dispatch({ type: CONVERSATIONS_RECOVERY_END });
  }
};

export const expandConversations = ({ maxId } = {}) => (dispatch, getState) => {
  const token = getState().getIn(['meta', 'access_token']);
  dispatch(expandConversationsRequest());

  const params = { max_id: maxId };

  if (!maxId) {
    params.since_id = getState().getIn(['conversations', 'items', 0, 'last_status']);
  }

  const isLoadingRecent = !!params.since_id;

  api(getState).get('/api/v1/conversations', { params })
    .then(response => {
      if (sessionLocked() || getState().getIn(['meta', 'access_token']) !== token) return;
      const next = getLinks(response).refs.find(link => link.rel === 'next');

      const conversations = filterIncoming(getState(), response.data);
      importConversations(dispatch, conversations);
      dispatch(expandConversationsSuccess(conversations, next ? next.uri : null, isLoadingRecent));
    })
    .catch(err => dispatch(expandConversationsFail(err)));
};

export const expandConversationsRequest = () => ({
  type: CONVERSATIONS_FETCH_REQUEST,
});

export const expandConversationsSuccess = (conversations, next, isLoadingRecent) => ({
  type: CONVERSATIONS_FETCH_SUCCESS,
  conversations,
  next,
  isLoadingRecent,
});

export const expandConversationsFail = error => ({
  type: CONVERSATIONS_FETCH_FAIL,
  error,
});

export const updateConversations = conversation => (dispatch, getState) => {
  const state = getState();
  const current = state.getIn(['conversations', 'items']).find(row => row.get('id') === conversation.id);
  if (!canImportConversation(state, conversation, current, false)) return;

  dispatch(importFetchedAccounts(conversation.accounts));

  if (conversation.last_status) {
    dispatch(importFetchedStatus(conversation.last_status));
  }

  dispatch({
    type: CONVERSATIONS_UPDATE,
    conversation,
  });
};

export const deleteConversation = conversationId => (dispatch, getState) => {
  dispatch(deleteConversationRequest(conversationId));

  api(getState).delete(`/api/v1/conversations/${conversationId}`)
    .then(() => dispatch(deleteConversationSuccess(conversationId)))
    .catch(error => dispatch(deleteConversationFail(conversationId, error)));
};

export const deleteConversationRequest = id => ({
  type: CONVERSATIONS_DELETE_REQUEST,
  id,
});

export const deleteConversationSuccess = id => ({
  type: CONVERSATIONS_DELETE_SUCCESS,
  id,
});

export const deleteConversationFail = (id, error) => ({
  type: CONVERSATIONS_DELETE_FAIL,
  id,
  error,
});
