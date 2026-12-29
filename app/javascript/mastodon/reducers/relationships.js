import { ACCOUNT_NOTIFICATIONS_FAIL, ACCOUNT_NOTIFICATIONS_REQUEST, ACCOUNT_NOTIFICATIONS_SUCCESS } from '../actions/account_notifications';
import {
  HISTORY_RELATIONSHIP_TOUCH,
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
  ACCOUNT_BLOCK_QUEUE,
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
import { Map as ImmutableMap, fromJS, is as immutableIs } from 'immutable';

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
export { HISTORY_RELATIONSHIP_TOUCH };
const HISTORY_TOUCH = HISTORY_RELATIONSHIP_TOUCH;

// own: false records a request that has not changed the stored value. Blocking
// requests do not set blocking, so they must not look like a confirmed false.
const bumpHistoryTouch = (state, id, pendingDelta, fields, options = {}) => {
  if (id === undefined || id === null || id === '') {
    return state;
  }

  const own = options.own !== false;
  const key = String(id);
  const current = state.getIn([HISTORY_TOUCH, key], ImmutableMap({
    revision: 0,
    pending: ImmutableMap(),
    fields: ImmutableMap(),
  }));
  const revision = (current.get('revision') || 0) + 1;
  let pending = current.get('pending') || ImmutableMap();
  let owned = current.get('fields') || ImmutableMap();

  (fields || []).forEach(field => {
    pending = pending.set(field, Math.max(0, (pending.get(field) || 0) + pendingDelta));

    if (own) {
      owned = owned.set(field, revision);
    }
  });

  let next = current.merge({
    revision,
    pending,
    fields: owned,
  });
  const blockingPending = pending.get('blocking') || 0;

  if ((fields || []).indexOf('blocking') !== -1 && blockingPending === 0) {
    next = next.delete('blockingIntent').delete('queuedBlockIntent');
  } else if (options.intent) {
    next = next.set('blockingIntent', options.intent);
  }

  return state.setIn([HISTORY_TOUCH, key], next);
};

const FOLLOW_RELATIONSHIP_FIELDS = ['following', 'requested', 'delivery_following', 'showing_reblogs', 'notifying', 'notifying_reblogs', 'languages'];
const BLOCK_SIDE_EFFECT_FIELDS = ['following', 'requested', 'subscribing'];

const bumpHistoryTouchList = (state, ids, pendingDelta, fields) => {
  const list = ids && ids.toArray ? ids.toArray() : ids;

  (list || []).forEach(id => {
    state = bumpHistoryTouch(state, id, pendingDelta, fields);
  });

  return state;
};

// A pending notification keeps its current value in the reducer. Do not record
// that field as adopted by the page. A pending block still accepts page true.
const withoutPendingOverwrites = (state, historyFields, next) => {
  const filtered = {};

  Object.keys(historyFields || {}).forEach(id => {
    const pending = state.getIn([HISTORY_TOUCH, String(id), 'pending']);
    const intent = state.getIn([HISTORY_TOUCH, String(id), 'blockingIntent']);

    filtered[id] = (historyFields[id] || []).filter(field => {
      const count = pending && pending.get ? (pending.get(field) || 0) : 0;

      return !(count > 0 && !(field === 'blocking' && intent === 'block' && next.getIn([String(id), field]) === true));
    });
  });

  return filtered;
};

// A non-history replacement changed these values, so an older history stamp
// no longer explains them. local:true marks a success payload. Those fields
// stay page-updatable unless the action owns them. A fetch does not.
const clearReplacedHistoryStamps = (previous, next, relationships, local) => {
  (relationships || []).forEach(relationship => {
    if (!relationship || relationship.id === undefined || relationship.id === null) {
      return;
    }

    const key = String(relationship.id);
    const before = previous.get(key);
    const after = next.get(key);
    const hadStamp = previous.getIn([HISTORY_TOUCH, key, 'fetched']) || previous.getIn([HISTORY_TOUCH, key, 'localFields']);

    // A plain fetch for an account with no history metadata must not create
    // empty maps.
    if (!hadStamp && !local) {
      return;
    }

    if (!after || !after.get) {
      return;
    }

    let fetched = next.getIn([HISTORY_TOUCH, key, 'fetched']) || ImmutableMap();
    let localFields = next.getIn([HISTORY_TOUCH, key, 'localFields']) || ImmutableMap();

    const changed = (field) => !immutableIs(before && before.get ? before.get(field) : undefined, after.get(field));

    const changedFields = [];

    fetched.keySeq().forEach(field => {
      if (changed(field)) {
        fetched = fetched.delete(field);
        changedFields.push(field);
      }
    });

    ['blocking', 'muting', 'blocked_by', 'domain_blocking'].forEach(field => {
      localFields = localFields.delete(field);
    });

    if (local) {
      after.keySeq().forEach(field => {
        if (field !== 'blocking' && field !== 'muting' && field !== 'blocked_by' && field !== 'domain_blocking') {
          localFields = localFields.set(field, true);
        }
      });
    } else {
      localFields.keySeq().forEach(field => {
        if (changed(field)) {
          localFields = localFields.delete(field);
        }
      });
    }

    const touch = next.getIn([HISTORY_TOUCH, key], ImmutableMap());

    next = next.setIn([HISTORY_TOUCH, key], touch.set('fetched', fetched).set('localFields', localFields));

    // Clearing an adoption number is a non-history change. Advance only those
    // fields, so true → false → true still rejects the in-flight page. Stamps
    // that remain are not owned here, and a plain fetch with no stamp never
    // reaches this write.
    if (changedFields.length > 0) {
      next = bumpHistoryTouch(next, key, 0, changedFields);
    }
  });

  return next;
};

// Fields a history page actually received and kept. A later request number
// wins over an earlier one. Cache-filled keys are not recorded here.
const noteHistoryFields = (state, sequence, historyFields) => {
  Object.keys(historyFields || {}).forEach(id => {
    const key = String(id);
    const current = state.getIn([HISTORY_TOUCH, key], ImmutableMap());
    let fetched = current.get('fetched') || ImmutableMap();

    (historyFields[id] || []).forEach(field => {
      if ((fetched.get(field) || 0) < sequence) {
        fetched = fetched.set(field, sequence);
      }
    });

    state = state.setIn([HISTORY_TOUCH, key], current.set('fetched', fetched));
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
    const blockingIntent = previous.getIn([HISTORY_TOUCH, key, 'blockingIntent']);

    if (!pending || !pending.forEach || !before || !before.get) {
      return;
    }

    pending.forEach((count, field) => {
      if (!(count > 0)) {
        return;
      }

      // Pending block keeps a confirmed true and still accepts an explicit true.
      if (field === 'blocking' && blockingIntent === 'block') {
        if (before.get(field) === true) {
          next = next.setIn([key, field], true);
        }

        return;
      }

      // A notification toggle owns the field even when the row has no key yet.
      if ((field === 'notifying' || field === 'notifying_reblogs') && !before.has(field)) {
        next = next.deleteIn([key, field]);

        return;
      }

      if (before.has(field)) {
        next = next.setIn([key, field], before.get(field));
      }
    });
  });

  return next;
};

// A pending block that already stored true must survive a success payload for
// a different action. Restore it before stamp clearing, or the true looks
// like a change and loses its adoption number. Block and unblock success own
// blocking and do not use this.
const keepConfirmedPendingBlock = (previous, next, relationship) => {
  if (!relationship || relationship.id === undefined || relationship.id === null || !next || !next.setIn) {
    return next;
  }

  const key = String(relationship.id);
  const pending = previous.getIn([HISTORY_TOUCH, key, 'pending', 'blocking']) || 0;
  const intent = previous.getIn([HISTORY_TOUCH, key, 'blockingIntent']);
  const before = previous.get(key);

  // A transport failure may arrive after history confirmed the server block.
  // Unrelated responses do not own it. A relationship fetch or unblock can
  // still clear the value and its history stamp.
  const confirmed = previous.getIn([HISTORY_TOUCH, key, 'fetched', 'blocking']);

  if ((confirmed || (pending > 0 && intent === 'block')) && before && before.get && before.get('blocking') === true) {
    return next.setIn([key, 'blocking'], true);
  }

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
  case ACCOUNT_BLOCK_QUEUE:
    return state.setIn([HISTORY_TOUCH, String(action.id), 'queuedBlockIntent'], action.intent);
  case ACCOUNT_BLOCK_REQUEST:
    return bumpHistoryTouch(state, action.id, 1, ['blocking'], { own: false, intent: 'block' });
  case ACCOUNT_UNBLOCK_REQUEST:
    return bumpHistoryTouch(state, action.id, 1, ['blocking'], { own: false, intent: 'unblock' });
  case ACCOUNT_BLOCK_FAIL:
  case ACCOUNT_UNBLOCK_FAIL:
    return bumpHistoryTouch(state, action.id, -1, ['blocking'], { own: false });
  case ACCOUNT_BLOCK_SUCCESS:
  case ACCOUNT_UNBLOCK_SUCCESS:
    return clearReplacedHistoryStamps(state, bumpHistoryTouch(
      bumpHistoryTouch(normalizeRelationship(state, action.relationship).update('updateCount', nextRelationshipGeneration), action.relationship && action.relationship.id, -1, ['blocking']),
      action.relationship && action.relationship.id,
      0,
      BLOCK_SIDE_EFFECT_FIELDS,
    ), [action.relationship], true);
  case ACCOUNT_MUTE_SUCCESS:
  case ACCOUNT_UNMUTE_SUCCESS:
    return clearReplacedHistoryStamps(state, bumpHistoryTouch(keepConfirmedPendingBlock(state, normalizeRelationship(state, action.relationship).update('updateCount', nextRelationshipGeneration), action.relationship), action.relationship && action.relationship.id, 0, ['muting', 'muting_notifications']), [action.relationship], true);
  case ACCOUNT_NOTIFICATIONS_REQUEST:
    return action.field ? bumpHistoryTouch(state, action.id, 1, [action.field], { own: false }) : state;
  case ACCOUNT_NOTIFICATIONS_SUCCESS: {
    const normalized = action.field ? bumpHistoryTouch(normalizeRelationship(state, action.relationship), action.id, -1, [action.field]) : normalizeRelationship(state, action.relationship);

    return clearReplacedHistoryStamps(state, keepConfirmedPendingBlock(state, normalized, action.relationship), [action.relationship], true);
  }
  case ACCOUNT_NOTIFICATIONS_FAIL:
    return action.field ? bumpHistoryTouch(state, action.id, -1, [action.field], { own: false }) : state;
  case ACCOUNT_PIN_SUCCESS:
  case ACCOUNT_UNPIN_SUCCESS:
    return clearReplacedHistoryStamps(state, keepConfirmedPendingBlock(state, normalizeRelationship(state, action.relationship), action.relationship), [action.relationship], true);
  case ACCOUNT_NOTE_SUBMIT_SUCCESS:
    return clearReplacedHistoryStamps(state, bumpHistoryTouch(keepConfirmedPendingBlock(state, normalizeRelationship(state, action.relationship), action.relationship), action.relationship && action.relationship.id, 0, ['note']), [action.relationship], true);
  case ACCOUNT_FOLLOW_SUCCESS:
  case ACCOUNT_UNFOLLOW_SUCCESS:
    return clearReplacedHistoryStamps(state, bumpHistoryTouch(keepConfirmedPendingBlock(state, normalizeRelationship(state, action.relationship), action.relationship), action.relationship && action.relationship.id, -1, FOLLOW_RELATIONSHIP_FIELDS), [action.relationship], true);
  case ACCOUNT_SUBSCRIBE_SUCCESS:
  case ACCOUNT_UNSUBSCRIBE_SUCCESS:
    return clearReplacedHistoryStamps(state, bumpHistoryTouch(keepConfirmedPendingBlock(state, normalizeRelationship(state, action.relationship), action.relationship), action.relationship && action.relationship.id, -1, ['subscribing']), [action.relationship], true);
  case RELATIONSHIPS_FETCH_SUCCESS: {
    const next = keepPendingRelationshipFields(state, normalizeRelationships(state, action.relationships), action.relationships);

    if (!action.historyRequest) {
      return clearReplacedHistoryStamps(state, next, action.relationships);
    }

    return noteHistoryFields(next, action.historyRequest, withoutPendingOverwrites(state, action.historyFields, next));
  }
  case DOMAIN_BLOCK_SUCCESS:
    return bumpHistoryTouchList(setDomainBlocking(state, action.accounts, true).update('updateCount', nextRelationshipGeneration), action.accounts, 0, ['domain_blocking']);
  case DOMAIN_UNBLOCK_SUCCESS:
    return bumpHistoryTouchList(setDomainBlocking(state, action.accounts, false).update('updateCount', nextRelationshipGeneration), action.accounts, 0, ['domain_blocking']);
  default:
    return state;
  }
};
