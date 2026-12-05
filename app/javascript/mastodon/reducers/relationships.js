import { ACCOUNT_NOTIFICATIONS_SUCCESS } from '../actions/account_notifications';
import {
  ACCOUNT_FOLLOW_SUCCESS,
  ACCOUNT_FOLLOW_REQUEST,
  ACCOUNT_FOLLOW_FAIL,
  ACCOUNT_UNFOLLOW_SUCCESS,
  ACCOUNT_UNFOLLOW_REQUEST,
  ACCOUNT_UNFOLLOW_FAIL,
  ACCOUNT_SUBSCRIBE_SUCCESS,
  ACCOUNT_SUBSCRIBE_REQUEST,
  ACCOUNT_SUBSCRIBE_FAIL,
  ACCOUNT_UNSUBSCRIBE_SUCCESS,
  ACCOUNT_UNSUBSCRIBE_REQUEST,
  ACCOUNT_UNSUBSCRIBE_FAIL,
  ACCOUNT_BLOCK_SUCCESS,
  ACCOUNT_BLOCK_REQUEST,
  ACCOUNT_BLOCK_FAIL,
  ACCOUNT_UNBLOCK_SUCCESS,
  ACCOUNT_UNBLOCK_REQUEST,
  ACCOUNT_UNBLOCK_FAIL,
  ACCOUNT_MUTE_SUCCESS,
  ACCOUNT_UNMUTE_SUCCESS,
  ACCOUNT_PIN_SUCCESS,
  ACCOUNT_UNPIN_SUCCESS,
  RELATIONSHIPS_FETCH_SUCCESS,
} from '../actions/accounts';
import {
  DOMAIN_BLOCK_SUCCESS,
  DOMAIN_UNBLOCK_SUCCESS,
} from '../actions/domain_blocks';
import {
  ACCOUNT_NOTE_SUBMIT_SUCCESS,
} from '../actions/account_notes';
import { Map as ImmutableMap, fromJS } from 'immutable';

const normalizeRelationship = (state, relationship) => {
  const { account_subscribing: subscribing, ...other_relationship } = relationship;
  return state.set(relationship.id, fromJS({ subscribing, ...other_relationship }));
};

const normalizeRelationships = (state, relationships) => {
  relationships.forEach(relationship => {
    state = normalizeRelationship(state, relationship);
  });

  return state;
};

const setDomainBlocking = (state, accounts, blocking) => {
  return state.withMutations(map => {
    accounts.forEach(id => {
      map.setIn([id, 'domain_blocking'], blocking);
    });
  });
};

const nextRelationshipGeneration = (count) => (typeof count === 'number' && !Number.isNaN(count) ? count : 0) + 1;

// One counter per account the signed-in user has operated on. pending keeps an
// optimistic follow or subscription until that request settles. revision moves
// on every start, success, and failure, so a value that returns to where it
// started is still a newer local change. This is not updateCount: block and
// domain changes still own that generation.
export const HISTORY_RELATIONSHIP_TOUCH = '__historyTouch';
const HISTORY_TOUCH = HISTORY_RELATIONSHIP_TOUCH;

const bumpHistoryTouch = (state, id, pendingDelta, fields, confirm) => {
  if (id === undefined || id === null || id === '') {
    return state;
  }

  const key = String(id);
  const current = state.getIn([HISTORY_TOUCH, key], ImmutableMap({
    revision: 0,
    pending: ImmutableMap(),
    fields: ImmutableMap(),
  }));
  const revision = (current.get('revision') || 0) + 1;
  let pending = current.get('pending') || ImmutableMap();
  let owned = current.get('fields') || ImmutableMap();

  let confirmed = current.get('confirmed') || ImmutableMap();

  (fields || []).forEach(field => {
    pending = pending.set(field, Math.max(0, (pending.get(field) || 0) + pendingDelta));
    owned = owned.set(field, revision);

    if (confirm) {
      confirmed = confirmed.set(field, revision);
    }
  });

  return state.setIn([HISTORY_TOUCH, key], current.merge({
    revision,
    pending,
    fields: owned,
    confirmed,
  }));
};

const FOLLOW_RELATIONSHIP_FIELDS = ['following', 'requested', 'delivery_following', 'showing_reblogs', 'notifying', 'notifying_reblogs', 'languages'];
const BLOCK_SIDE_EFFECT_FIELDS = ['following', 'requested', 'subscribing'];

const bumpHistoryTouchList = (state, ids, pendingDelta, fields, confirm) => {
  const list = ids && ids.toArray ? ids.toArray() : ids;

  (list || []).forEach(id => {
    state = bumpHistoryTouch(state, id, pendingDelta, fields, confirm);
  });

  return state;
};

const noteHistoryAdoption = (state, relationships) => {
  (relationships || []).forEach(relationship => {
    if (!relationship || relationship.id === undefined || relationship.id === null) {
      return;
    }

    const key = String(relationship.id);
    const current = state.getIn([HISTORY_TOUCH, key], ImmutableMap());
    const complete = ['blocking', 'blocked_by', 'muting', 'domain_blocking'].every(flag => typeof relationship[flag] === 'boolean');
    let next = current.set('adopted', (current.get('adopted') || 0) + 1);

    if (complete) {
      next = next.set('confirmedAdopted', (current.get('confirmedAdopted') || 0) + 1);
    }

    state = state.setIn([HISTORY_TOUCH, key], next);
  });

  return state;
};

const keepPendingRelationshipFields = (previous, next, relationships) => {
  (relationships || []).forEach(relationship => {
    if (!relationship || relationship.id === undefined || relationship.id === null) {
      return;
    }

    const key = String(relationship.id);
    const pending = previous.getIn([HISTORY_TOUCH, key, 'pending']);
    const before = previous.get(key);

    if (!pending || !pending.forEach || !before || !before.get) {
      return;
    }

    pending.forEach((count, field) => {
      if (count > 0 && before.has(field)) {
        next = next.setIn([key, field], before.get(field));
      }
    });
  });

  return next;
};

const initialState = ImmutableMap({ updateCount: 0 });

export default function relationships(state = initialState, action) {
  switch(action.type) {
  case ACCOUNT_FOLLOW_REQUEST:
    return bumpHistoryTouch(state.getIn([action.id, 'following']) ? state : state.setIn([action.id, action.locked ? 'requested' : 'following'], true), action.id, 1, FOLLOW_RELATIONSHIP_FIELDS);
  case ACCOUNT_FOLLOW_FAIL:
    return bumpHistoryTouch(state.setIn([action.id, action.locked ? 'requested' : 'following'], false), action.id, -1, FOLLOW_RELATIONSHIP_FIELDS);
  case ACCOUNT_UNFOLLOW_REQUEST:
    return bumpHistoryTouch(state.setIn([action.id, 'following'], false), action.id, 1, FOLLOW_RELATIONSHIP_FIELDS);
  case ACCOUNT_UNFOLLOW_FAIL:
    return bumpHistoryTouch(state.setIn([action.id, 'following'], true), action.id, -1, FOLLOW_RELATIONSHIP_FIELDS);
  case ACCOUNT_SUBSCRIBE_REQUEST:
    return bumpHistoryTouch(state.setIn([action.id, 'subscribing'], true), action.id, 1, ['subscribing']);
  case ACCOUNT_SUBSCRIBE_FAIL:
    return bumpHistoryTouch(state.setIn([action.id, 'subscribing'], false), action.id, -1, ['subscribing']);
  case ACCOUNT_UNSUBSCRIBE_REQUEST:
    return bumpHistoryTouch(state.setIn([action.id, 'subscribing'], false), action.id, 1, ['subscribing']);
  case ACCOUNT_UNSUBSCRIBE_FAIL:
    return bumpHistoryTouch(state.setIn([action.id, 'subscribing'], true), action.id, -1, ['subscribing']);
  case ACCOUNT_BLOCK_REQUEST:
  case ACCOUNT_UNBLOCK_REQUEST:
    return bumpHistoryTouch(state, action.id, 1, ['blocking']);
  case ACCOUNT_BLOCK_FAIL:
  case ACCOUNT_UNBLOCK_FAIL:
    return bumpHistoryTouch(state, action.id, -1, ['blocking']);
  case ACCOUNT_BLOCK_SUCCESS:
  case ACCOUNT_UNBLOCK_SUCCESS:
    return bumpHistoryTouch(
      bumpHistoryTouch(normalizeRelationship(state, action.relationship).update('updateCount', nextRelationshipGeneration), action.relationship && action.relationship.id, -1, ['blocking'], true),
      action.relationship && action.relationship.id,
      0,
      BLOCK_SIDE_EFFECT_FIELDS,
    );
  case ACCOUNT_MUTE_SUCCESS:
  case ACCOUNT_UNMUTE_SUCCESS:
    return bumpHistoryTouch(normalizeRelationship(state, action.relationship).update('updateCount', nextRelationshipGeneration), action.relationship && action.relationship.id, 0, ['muting', 'muting_notifications'], true);
  case ACCOUNT_NOTIFICATIONS_SUCCESS:
  case ACCOUNT_PIN_SUCCESS:
  case ACCOUNT_UNPIN_SUCCESS:
  case ACCOUNT_NOTE_SUBMIT_SUCCESS:
    return normalizeRelationship(state, action.relationship);
  case ACCOUNT_FOLLOW_SUCCESS:
  case ACCOUNT_UNFOLLOW_SUCCESS:
    return bumpHistoryTouch(normalizeRelationship(state, action.relationship), action.relationship && action.relationship.id, -1, FOLLOW_RELATIONSHIP_FIELDS);
  case ACCOUNT_SUBSCRIBE_SUCCESS:
  case ACCOUNT_UNSUBSCRIBE_SUCCESS:
    return bumpHistoryTouch(normalizeRelationship(state, action.relationship), action.relationship && action.relationship.id, -1, ['subscribing']);
  case RELATIONSHIPS_FETCH_SUCCESS:
    return noteHistoryAdoption(keepPendingRelationshipFields(state, normalizeRelationships(state, action.relationships), action.relationships), action.relationships);
  case DOMAIN_BLOCK_SUCCESS:
    return bumpHistoryTouchList(setDomainBlocking(state, action.accounts, true).update('updateCount', nextRelationshipGeneration), action.accounts, 0, ['domain_blocking'], true);
  case DOMAIN_UNBLOCK_SUCCESS:
    return bumpHistoryTouchList(setDomainBlocking(state, action.accounts, false).update('updateCount', nextRelationshipGeneration), action.accounts, 0, ['domain_blocking'], true);
  default:
    return state;
  }
};
