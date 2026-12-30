import {
  REBLOG_REQUEST,
  REBLOG_FAIL,
  REBOOST_COOLDOWN,
  REBOOST_OPERATION,
  UNREBLOG_REQUEST,
  UNREBLOG_FAIL,
  FAVOURITE_REQUEST,
  FAVOURITE_FAIL,
  UNFAVOURITE_REQUEST,
  UNFAVOURITE_FAIL,
  BOOKMARK_REQUEST,
  BOOKMARK_FAIL,
  UNBOOKMARK_REQUEST,
  UNBOOKMARK_FAIL,
  EMOJI_REACTION_REQUEST,
  EMOJI_REACTION_FAIL,
  UN_EMOJI_REACTION_REQUEST,
  UN_EMOJI_REACTION_FAIL,
  EMOJI_REACTION_UPDATE,
} from '../actions/interactions';
import {
  STATUS_MUTE_SUCCESS,
  STATUS_UNMUTE_SUCCESS,
  STATUS_REVEAL,
  STATUS_HIDE,
  STATUS_COLLAPSE,
  STATUS_TRANSLATE_SUCCESS,
  STATUS_TRANSLATE_UNDO,
  STATUS_TRANSLATE_REQUEST,
  STATUS_TRANSLATE_FAIL,
  STATUS_TRANSLATE_SET_MODE,
  STATUS_TRANSLATION_ASSUMPTION,
  STATUS_TRANSLATION_TARGET,
} from '../actions/statuses';
import { TIMELINE_DELETE } from '../actions/timelines';
import { STATUS_IMPORT, STATUSES_IMPORT, STATUSES_ANNOTATE } from '../actions/importer';
import { EXTERNAL_LINK_BOOST_CHANGED } from '../actions/external_boosts';
import compareId from '../compare_id';
import { protectBoostState, revisionOfImmutable } from '../external_boosts/revision';
import { normalizeStatusTranslation } from '../actions/importer/normalizer';
import { me } from '../initial_state';
import { Map as ImmutableMap, List, fromJS } from 'immutable';
import { guardImportedReactions, projectStatusReactions, projectStreamReaction, reactionTokenStale, revisionStale } from '../features/emoji/emoji_mute_projection';
import { appliedEmojiMuteRevision, currentEmojiMutes, emojiMuteOffProjectionActive, emojiMuteProjectionGeneration, emojiReactionEventsAccepted, observedEmojiMuteRevision } from '../features/emoji/emoji_mute_store';
import { emojiReactionsForStatus } from '../utils/emoji_reactions';
import { EMOJI_MUTES_APPLY } from '../actions/emoji_mutes';

const protectEmojiReactionProjection = (previous, status) => (
  guardImportedReactions(previous, status, currentEmojiMutes(), emojiReactionEventsAccepted(), appliedEmojiMuteRevision(), observedEmojiMuteRevision(), emojiMuteOffProjectionActive(), emojiMuteProjectionGeneration())
);

const importStatus = (state, status) => {
  if (state.getIn([status.in_reply_to_id, 'replies_count'], null) === 0) {
    state = state.setIn([status.in_reply_to_id, 'replies_count'], 1);
  }
  // A projection of the signed-in user carries a revision beside `reblogged`.
  // An older payload keeps the pair already applied; everything else in it is
  // imported as before. A status with no revision is not touched.
  const previous = state.get(status.id);
  let next = fromJS(protectEmojiReactionProjection(previous, protectBoostState(previous, status)));
  const operation = previous && previous.get('reboost_operation');

  if (operation && status.reboost_operation === undefined) {
    next = next.set('reboost_operation', operation);
  }

  if (Object.prototype.hasOwnProperty.call(status, 'reboost_retry_after')) {
    const seconds = Number(status.reboost_retry_after);

    next = Number.isFinite(seconds) && seconds > 0 ? next.set('reboost_retry_until', Date.now() + (seconds * 1000)) : next.delete('reboost_retry_until');
  } else if (previous && previous.get('reboost_retry_until')) {
    next = next.set('reboost_retry_until', previous.get('reboost_retry_until'));
  }

  return state.set(status.id, next);
};

const importStatuses = (state, statuses) =>
  state.withMutations(mutable => statuses.forEach(status => importStatus(mutable, status)));

const annotateStatuses = (state, updates) => state.withMutations(map => {
  (updates || []).forEach(update => {
    const id = update && update.id !== undefined && update.id !== null ? String(update.id) : null;

    if (!id || !map.has(id)) {
      return;
    }

    if (update.filtered !== undefined) {
      map.setIn([id, 'filtered'], fromJS(update.filtered));
    }

    if (update.quote_muted !== undefined) {
      map.setIn([id, 'quote_muted'], update.quote_muted);
    }
  });
});

// The share state of a projection (E4). `reblogged` of such a status is ordered
// by a server revision, so the optimistic click and its rollback only act while
// no newer revision has been applied.
const hasBoostRevision = (state, id) => revisionOfImmutable(state.get(id)) !== null;

const optimisticBoost = (state, id, value) => {
  const status = state.get(id);

  return state.setIn([id, 'reblogged'], value).setIn([id, 'link_boost_optimistic'], status.getIn(['fedibird_external', 'link_boost_revision']));
};

const rollbackBoost = (state, id, value) => {
  const status = state.get(id);
  const base = status.get('link_boost_optimistic');

  if (base === undefined) {
    return state;
  }

  const unchanged = revisionOfImmutable(status) === base;

  return (unchanged ? state.setIn([id, 'reblogged'], value) : state).deleteIn([id, 'link_boost_optimistic']);
};

const applyBoostEvent = (state, action) => {
  const status = state.get(action.statusId);

  if (!status) {
    return state;
  }

  const current = revisionOfImmutable(status) || '0';

  if (compareId(action.revision, current) <= 0) {
    return state;
  }

  return state.withMutations(map => {
    map.setIn([action.statusId, 'reblogged'], action.reblogged);
    map.setIn([action.statusId, 'fedibird_external', 'link_boost_revision'], action.revision);
    map.deleteIn([action.statusId, 'link_boost_optimistic']);
  });
};

const clearQuotedStatus = (state, id) => {
  const quoted = state.get(id);

  if (!quoted || typeof quoted.set !== 'function') {
    return state;
  }

  return state.set(id, quoted.set('quote_id', null).set('quote', null));
};

const deleteStatus = (state, id, references, quotes) => {
  if (id === undefined || id === null || id === '') {
    return state;
  }

  references?.forEach(ref => {
    if (!state.has(ref)) {
      return;
    }

    state = deleteStatus(state, ref, [], []);
  });

  quotes?.forEach(ref => {
    state = clearQuotedStatus(state, ref);
  });

  return state.delete(id);
};

const updateEmojiReaction = (state, id, name, domain, url, static_url, updater) => state.update(id, status => {
  return status.update('emoji_reactions', emojiReactions => {
    const list = emojiReactions || List();
    const idx = list.findIndex(emojiReaction => emojiReaction.get('name') === name);

    if (idx > -1) {
      return list.update(idx, group => updater(group));
    }

    return list.push(updater(fromJS({ name, domain, url, static_url, count: 0, account_ids: [] })));
  });
});

const DISPLAY_KEYS = ['url', 'static_url', 'domain', 'width', 'height', 'alternate_name', 'ruby'];

const applyProjectedGroup = (group, emojiReaction) => {
  let next = group
    .set('count', emojiReaction.count)
    .set('account_ids', new List(emojiReaction.account_ids || []))
    .set('parts', fromJS(emojiReaction.parts || []));

  DISPLAY_KEYS.forEach(key => {
    if (emojiReaction[key] === undefined || emojiReaction[key] === null) {
      next = next.delete(key);
    } else {
      next = next.set(key, emojiReaction[key]);
    }
  });

  return next;
};

const updateEmojiReactionCount = (state, emojiReaction) => updateEmojiReaction(state, emojiReaction.status_id, emojiReaction.name, emojiReaction.domain, emojiReaction.url, emojiReaction.static_url, group => applyProjectedGroup(group, emojiReaction));

const addEmojiReaction = (state, id, name, domain, url, static_url) => updateEmojiReaction(state, id, name, domain, url, static_url, x => x.update('count', y => y + 1).update('account_ids', z => z.push(me)));

const removeEmojiReaction = (state, id, name, domain, url, static_url) => updateEmojiReaction(state, id, name, domain, url, static_url, x => x.update('count', y => y - 1).update('account_ids', z => z.filter(id => id !== me)));

const statusTranslationMode = mode => (mode === 'bilingual' || mode === 'original') ? mode : 'translated';

const statusTranslateRequest = (state, id, requestId, contentSignature) => {
  if (!state.get(id)) {
    return state;
  }

  return state.withMutations(map => {
    map.setIn([id, 'translationPending'], true);

    if (requestId) {
      map.setIn([id, 'translationRequestId'], requestId);
    }

    if (contentSignature && typeof contentSignature.full === 'string') {
      map.setIn([id, 'translationContentSignature'], contentSignature.full);
      map.setIn([id, 'translationStatusSignature'], contentSignature.status);
    }
  });
};

const translationRequestCurrent = (status, requestId) => status.get('translationRequestId') === requestId;

const statusTranslateSuccess = (state, id, translation, domain, mode, requestId, contentStatusId) => {
  const status = state.get(id);

  if (!status || !translationRequestCurrent(status, requestId)) {
    return state;
  }

  // A personal boost is authorized as the wrapper, but its text, emoji, and
  // media live on the boosted status. Keep the translation on the wrapper so
  // a different permission context cannot see it on the proper status.
  const contentStatus = contentStatusId && contentStatusId !== id ? state.get(contentStatusId) : null;

  return state.withMutations(map => {
    const normalized = normalizeStatusTranslation(translation, contentStatus || status, domain);

    if (contentStatus && Array.isArray(translation.media_attachments)) {
      normalized.media_attachments = translation.media_attachments.map(item => ({
        id: item.id,
        description: item.description,
      }));
    }

    map.setIn([id, 'translation'], fromJS(normalized));
    map.setIn([id, 'translationPending'], false);
    map.deleteIn([id, 'translationRequestId']);
    map.setIn([id, 'translationMode'], statusTranslationMode(mode));

    if (contentStatus) {
      return;
    }

    const list = map.getIn([id, 'media_attachments']);

    if (translation.media_attachments && list) {
      translation.media_attachments.forEach(item => {
        const index = list.findIndex(i => i.get('id') === item.id);

        if (index > -1) {
          map.setIn([id, 'media_attachments', index, 'translation'], fromJS({ description: item.description }));
        }
      });
    }
  });
};

const statusTranslateFail = (state, id, requestId) => {
  const status = state.get(id);

  if (!status || !translationRequestCurrent(status, requestId)) {
    return state;
  }

  return state.withMutations(map => {
    map.setIn([id, 'translationPending'], false);
    map.deleteIn([id, 'translationRequestId']);
  });
};

const statusTranslateSetMode = (state, id, mode) => {
  if (!state.get(id) || !['original', 'translated', 'bilingual'].includes(mode)) {
    return state;
  }

  return state.setIn([id, 'translationMode'], mode);
};

const statusTranslationAssumption = (state, id) => {
  if (!state.get(id)) {
    return state;
  }

  return state.withMutations(map => {
    map.setIn([id, 'translationPending'], false);
    map.deleteIn([id, 'translationRequestId']);

    if (map.getIn([id, 'translation'])) {
      map.setIn([id, 'translationMode'], 'original');
    }
  });
};

const invalidateTranslationTarget = (state) => state.withMutations(map => {
  map.forEach((status, id) => {
    if (!status || typeof status.get !== 'function') {
      return;
    }

    map.setIn([id, 'translationPending'], false);
    map.deleteIn([id, 'translationRequestId']);

    if (status.get('translation')) {
      map.setIn([id, 'translationMode'], 'original');
    }
  });
});

const statusTranslateUndo = (state, id) => {
  if (!state.get(id)) {
    return state;
  }

  return state.withMutations(map => {
    map.deleteIn([id, 'translation']);
    map.deleteIn([id, 'translationMode']);
    map.deleteIn([id, 'translationRequestId']);
    map.deleteIn([id, 'translationContentSignature']);
    map.deleteIn([id, 'translationStatusSignature']);
    map.setIn([id, 'translationPending'], false);

    const media = map.getIn([id, 'media_attachments']);

    if (media) {
      media.forEach((_item, index) => map.deleteIn([id, 'media_attachments', index, 'translation']));
    }
  });
};

const initialState = ImmutableMap();

export default function statuses(state = initialState, action) {
  switch(action.type) {
  case STATUS_IMPORT:
    return importStatus(state, action.status);
  case STATUSES_IMPORT:
    return importStatuses(state, action.statuses);
  case STATUSES_ANNOTATE:
    return annotateStatuses(state, action.updates);
  case FAVOURITE_REQUEST:
    return state.setIn([action.status.get('id'), 'favourited'], true);
  case FAVOURITE_FAIL:
    return state.get(action.status.get('id')) === undefined ? state : state.setIn([action.status.get('id'), 'favourited'], false);
  case UNFAVOURITE_REQUEST:
    return state.get(action.status.get('id')) === undefined ? state : state.setIn([action.status.get('id'), 'favourited'], false);
  case UNFAVOURITE_FAIL:
    return state.get(action.status.get('id')) === undefined ? state : state.setIn([action.status.get('id'), 'favourited'], true);
  case BOOKMARK_REQUEST:
    return state.get(action.status.get('id')) === undefined ? state : state.setIn([action.status.get('id'), 'bookmarked'], true);
  case BOOKMARK_FAIL:
    return state.get(action.status.get('id')) === undefined ? state : state.setIn([action.status.get('id'), 'bookmarked'], false);
  case UNBOOKMARK_REQUEST:
    return state.get(action.status.get('id')) === undefined ? state : state.setIn([action.status.get('id'), 'bookmarked'], false);
  case UNBOOKMARK_FAIL:
    return state.get(action.status.get('id')) === undefined ? state : state.setIn([action.status.get('id'), 'bookmarked'], true);
  case EMOJI_MUTES_APPLY:
    if (action.sameDocument || action.hideShrunk) {
      return state;
    }

    return state.withMutations(map => {
      map.forEach((status, id) => {
        if (!status || typeof status.get !== 'function') {
          return;
        }

        const currentRevision = status.get('emoji_mutes_revision');
        const incomingRevision = action.revision === null || action.revision === undefined ? null : String(action.revision);

        if (currentRevision !== null && currentRevision !== undefined && incomingRevision !== null && revisionStale(currentRevision, incomingRevision)) {
          return;
        }

        const reactions = status.get('emoji_reactions');

        if (!reactions || typeof reactions.toJS !== 'function') {
          return;
        }

        const projected = projectStatusReactions(reactions.toJS(), action.mutes || []);

        if (!projected) {
          return;
        }

        map.setIn([id, 'emoji_reactions'], fromJS(projected));
        map.setIn([id, 'emoji_reactions_count'], projected.reduce((sum, group) => sum + Number(group.count || 0), 0));

        if (incomingRevision !== null && (currentRevision === null || currentRevision === undefined || revisionStale(currentRevision, incomingRevision) || String(currentRevision) !== incomingRevision)) {
          if (currentRevision === null || currentRevision === undefined || !revisionStale(currentRevision, incomingRevision)) {
            map.setIn([id, 'emoji_mutes_revision'], incomingRevision);
          }
        }
      });
    });
  case EMOJI_REACTION_UPDATE: {
    const id = action.emojiReaction.status_id;

    if (state.get(id) === undefined) {
      return state;
    }

    if (reactionTokenStale(state.getIn([id, 'emoji_reactions_cache_token']), action.emojiReaction.cache_token)) {
      return state;
    }

    const projected = projectStreamReaction(action.emojiReaction, action.emojiMuteRules);
    let next = projected.hidden
      ? state.update(id, status => status.update('emoji_reactions', emojiReactions => (emojiReactions || List()).filter(emojiReaction => emojiReaction.get('name') !== projected.payload.name)))
      : updateEmojiReactionCount(state, projected.payload);

    // Streaming updates change the projected groups without replacing the
    // status. Keep the compact counter in sync with the visible group counts.
    const visibleCount = emojiReactionsForStatus(next.get(id)).reduce(
      (sum, group) => sum + (group && typeof group.get === 'function' ? Number(group.get('count') || 0) : 0), 0,
    );
    next = next.setIn([id, 'emoji_reactions_count'], visibleCount);

    if (action.emojiReaction.cache_token) {
      next = next.setIn([id, 'emoji_reactions_cache_token'], String(action.emojiReaction.cache_token));
    }

    return next;
  }
  case EMOJI_REACTION_REQUEST:
  case UN_EMOJI_REACTION_FAIL:
    if (!action.emojiReactionHidden && state.get(action.status.get('id')) !== undefined) {
      state = addEmojiReaction(state, action.status.get('id'), action.name, action.domain, action.url, action.static_url);
    }
    return state;
  case UN_EMOJI_REACTION_REQUEST:
  case EMOJI_REACTION_FAIL:
    if (state.get(action.status.get('id')) !== undefined) {
      state = removeEmojiReaction(state, action.status.get('id'), action.name, action.domain, action.url, action.static_url);
    }
    return state;
  case EXTERNAL_LINK_BOOST_CHANGED:
    return applyBoostEvent(state, action);
  case REBOOST_COOLDOWN:
    return state.has(action.statusId) ? state.setIn([action.statusId, 'reboost_retry_until'], action.until) : state;
  case REBOOST_OPERATION:
    if (!state.has(action.statusId)) {
      return state;
    }

    if (!action.operation) {
      return state.deleteIn([action.statusId, 'reboost_operation']);
    }

    // A 202 acknowledges the operation, not the optimistic normal boost.
    if (action.operation.pendingNormal) {
      state = state.setIn([action.statusId, 'reblogged'], false);
    }
    return state.setIn([action.statusId, 'reboost_operation'], ImmutableMap({
      id: action.operation.id === undefined || action.operation.id === null ? null : String(action.operation.id),
      state: action.operation.state,
    }));
  case REBLOG_REQUEST:
    if (hasBoostRevision(state, action.status.get('id'))) {
      return optimisticBoost(state, action.status.get('id'), true);
    }
    return state.setIn([action.status.get('id'), 'reblogged'], true);
  case REBLOG_FAIL:
    if (hasBoostRevision(state, action.status.get('id'))) {
      return rollbackBoost(state, action.status.get('id'), false);
    }
    return state.get(action.status.get('id')) === undefined ? state : state.setIn([action.status.get('id'), 'reblogged'], false);
  case UNREBLOG_REQUEST:
    if (hasBoostRevision(state, action.status.get('id'))) {
      return optimisticBoost(state, action.status.get('id'), false);
    }
    return state.get(action.status.get('id')) === undefined ? state : state.setIn([action.status.get('id'), 'reblogged'], false);
  case UNREBLOG_FAIL:
    if (action.pendingNormal) {
      return state;
    }
    if (hasBoostRevision(state, action.status.get('id'))) {
      return rollbackBoost(state, action.status.get('id'), true);
    }
    return state.get(action.status.get('id')) === undefined ? state : state.setIn([action.status.get('id'), 'reblogged'], true);
  case STATUS_MUTE_SUCCESS:
    return state.setIn([action.id, 'muted'], true);
  case STATUS_UNMUTE_SUCCESS:
    return state.setIn([action.id, 'muted'], false);
  case STATUS_REVEAL:
    return state.withMutations(map => {
      action.ids.forEach(id => {
        if (!(state.get(id) === undefined)) {
          map.setIn([id, 'hidden'], false);
        }
      });
    });
  case STATUS_HIDE:
    return state.withMutations(map => {
      action.ids.forEach(id => {
        if (!(state.get(id) === undefined)) {
          map.setIn([id, 'hidden'], true);
        }
      });
    });
  case STATUS_COLLAPSE:
    return state.setIn([action.id, 'collapsed'], action.isCollapsed);
  case TIMELINE_DELETE:
    return deleteStatus(state, action.id, action.references, action.quotes);
  case STATUS_TRANSLATE_REQUEST:
    return statusTranslateRequest(state, action.id, action.translationRequestId, action.contentSignature);
  case STATUS_TRANSLATE_SUCCESS:
    return statusTranslateSuccess(state, action.id, action.translation, action.domain, action.mode, action.translationRequestId, action.contentStatusId);
  case STATUS_TRANSLATE_FAIL:
    return statusTranslateFail(state, action.id, action.translationRequestId);
  case STATUS_TRANSLATE_SET_MODE:
    return statusTranslateSetMode(state, action.id, action.mode);
  case STATUS_TRANSLATE_UNDO:
    return statusTranslateUndo(state, action.id);
  case STATUS_TRANSLATION_ASSUMPTION:
    return statusTranslationAssumption(state, action.id);
  case STATUS_TRANSLATION_TARGET:
    return invalidateTranslationTarget(state);
  default:
    return state;
  }
};
