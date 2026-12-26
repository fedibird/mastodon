import { Map as ImmutableMap, List as ImmutableList, Set as ImmutableSet } from 'immutable';
import {
  CONVERSATIONS_RECOVERY_START,
  CONVERSATIONS_RECOVERY_END,
  CONVERSATIONS_RECOVERED,
  CONVERSATIONS_MOUNT,
  CONVERSATIONS_UNMOUNT,
  CONVERSATIONS_FETCH_REQUEST,
  CONVERSATIONS_FETCH_SUCCESS,
  CONVERSATIONS_FETCH_FAIL,
  CONVERSATIONS_UPDATE,
  CONVERSATIONS_READ,
  CONVERSATIONS_DELETE_SUCCESS,
} from '../actions/conversations';
import { ACCOUNT_BLOCK_SUCCESS, ACCOUNT_MUTE_SUCCESS } from 'mastodon/actions/accounts';
import { DOMAIN_BLOCK_SUCCESS } from 'mastodon/actions/domain_blocks';
import { TIMELINE_DELETE, TIMELINE_DISCONNECT, TIMELINE_EXPIRE } from '../actions/timelines';
import compareId from '../compare_id';

const initialState = ImmutableMap({
  items: ImmutableList(),
  isLoading: false,
  hasMore: true,
  mounted: 0,
  deleted: ImmutableSet(),
});

const conversationToMap = item => ImmutableMap({
  id: item.id,
  unread: item.unread,
  accounts: ImmutableList(item.accounts.map(a => a.id)),
  last_status: item.last_status ? item.last_status.id : null,
});

const mergeConversations = (state, conversations) => {
  if (conversations.length === 0) return state;

  return state.update('items', list => {
    const byId = new Map();
    list.forEach(row => byId.set(row.get('id'), row));
    conversations.forEach(item => byId.set(item.id, conversationToMap(item)));

    return ImmutableList(Array.from(byId.values())).sortBy(row => row.get('last_status'), (a, b) => {
      if (a === null || b === null) {
        return Number(a === null) - Number(b === null);
      }

      return compareId(b, a);
    });
  });
};

const clearRecovery = state => state.delete('gap').delete('removedStatuses').delete('excludedAccounts').delete('excludedDomains');

const filterConversations = (state, accountIds, domain) => {
  if (state.has('gap')) {
    state = state.update('excludedAccounts', ImmutableSet(), ids => ids.union(accountIds));
    if (domain) state = state.update('excludedDomains', ImmutableSet(), domains => domains.add(domain));
  }

  return state.update('items', list => list.filterNot(item => item.get('accounts').some(accountId => accountIds.includes(accountId))));
};

export default function conversations(state = initialState, action) {
  switch (action.type) {
  case CONVERSATIONS_FETCH_REQUEST:
    return state.set('isLoading', true);
  case CONVERSATIONS_FETCH_FAIL:
    return state.set('isLoading', false);
  case CONVERSATIONS_FETCH_SUCCESS:
    return mergeConversations(state, action.conversations).withMutations(mutable => {
      if (!action.next && !action.isLoadingRecent) mutable.set('hasMore', false);
      mutable.set('isLoading', false);
    });
  case TIMELINE_DISCONNECT:
    if (action.timeline !== 'direct' || !state.get('mounted')) return state;

    // Preserve the original cursor across interrupted recovery; each outage
    // invalidates the previous request even when its cursor is unchanged.
    return state.delete('removedStatuses').set('gap', {
      minId: state.has('gap') ? state.get('gap').minId : (state.getIn(['items', 0, 'last_status']) ?? (state.get('hasMore') ? null : '0')),
    });
  case CONVERSATIONS_RECOVERY_START:
    return state.set('removedStatuses', ImmutableSet());
  case TIMELINE_DELETE:
  case TIMELINE_EXPIRE:
    if (!state.has('removedStatuses')) return state;
    return state.update('removedStatuses', ids => ids.add(action.id).union(action.references || []));
  case CONVERSATIONS_RECOVERY_END:
    return state.delete('removedStatuses');
  case CONVERSATIONS_RECOVERED:
    return clearRecovery(mergeConversations(state, action.conversations));
  case CONVERSATIONS_UPDATE:
    return mergeConversations(state, [action.conversation]);
  case CONVERSATIONS_MOUNT:
    return state.update('mounted', count => count + 1);
  case CONVERSATIONS_UNMOUNT:
    return state.get('mounted') === 1 ? clearRecovery(state).set('mounted', 0) : state.update('mounted', count => count - 1);
  case CONVERSATIONS_READ:
    return state.update('items', list => list.map(item => {
      if (item.get('id') === action.id) {
        return item.set('unread', false);
      }

      return item;
    }));
  case ACCOUNT_BLOCK_SUCCESS:
  case ACCOUNT_MUTE_SUCCESS:
    return filterConversations(state, [action.relationship.id]);
  case DOMAIN_BLOCK_SUCCESS:
    return filterConversations(state, action.accounts, action.domain);
  case CONVERSATIONS_DELETE_SUCCESS:
    return state.update('deleted', ids => ids.add(action.id))
      .update('items', list => list.filterNot(item => item.get('id') === action.id));
  default:
    return state;
  }
};
