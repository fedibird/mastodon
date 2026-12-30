import { fromJS } from 'immutable';

import api from '../api';
import { locale as interfaceLocale } from '../initial_state';
import { sessionPostingIdentityId } from '../posting_identity/identity';
import { isExternalProjectionStatus } from '../utils/external_visibility';
import { copyText } from '../utils/clipboard';
import { PRIMARY_COMPOSER_ID } from '../utils/composer';
import { legacyTranslationPair, sameLanguagePair, viewerTranslationPair } from '../utils/translation_view';

import { SETTING_CHANGE, saveSettings } from './settings';
import { deleteFromTimelines, expireFromTimelines } from './timelines';
import { fetchRelationshipsFromStatus, fetchRelationshipsFromStatuses } from './accounts';
import { importFetchedStatus, importFetchedStatuses, importFetchedAccount } from './importer';
import { noteStatusVisibility, restoreVisibleEmojiMuteStatus } from './emoji_mutes';
import { stampEmojiMuteFetchPayload } from '../features/emoji/emoji_mute_fetch_stamp';
import { emojiMuteProjectionGeneration } from '../features/emoji/emoji_mute_store';
import { statusSourceSignature, translationSourceSignature } from './importer/normalizer';
import { ensureComposeIsVisible, getContextReference, setComposeToStatus } from './compose';
import { openModal } from './modal';
import { showAlert, showAlertForError } from './alerts';
import { prepareRedraftMedia } from './redraft_media';
import { createComposer, targetComposerAction } from './composer';
import { selectComposer, selectPortableComposerSeed } from '../selectors/composer';
import { getActiveFullscreenComposerId } from '../utils/fullscreen_column';
import { capturedComposerDestination } from './fullscreen_column';

export const STATUS_FETCH_REQUEST = 'STATUS_FETCH_REQUEST';
export const STATUS_FETCH_SUCCESS = 'STATUS_FETCH_SUCCESS';
export const STATUS_FETCH_FAIL    = 'STATUS_FETCH_FAIL';

export const STATUSES_FETCH_REQUEST = 'STATUSES_FETCH_REQUEST';
export const STATUSES_FETCH_SUCCESS = 'STATUSES_FETCH_SUCCESS';
export const STATUSES_FETCH_FAIL    = 'STATUSES_FETCH_FAIL';

export const PROCESSING_STATUSES_FETCH_REQUEST = 'PROCESSING_STATUSES_FETCH_REQUEST';
export const PROCESSING_STATUSES_FETCH_SUCCESS = 'PROCESSING_STATUSES_FETCH_SUCCESS';
export const PROCESSING_STATUSES_FETCH_FAIL    = 'PROCESSING_STATUSES_FETCH_FAIL';

export const INTERSECTION_STATUS_ADD     = 'INTERSECTION_STATUS_ADD';
export const INTERSECTION_STATUS_REMOVE  = 'INTERSECTION_STATUS_REMOVE';
export const INTERSECTION_STATUS_REFRESH = 'INTERSECTION_STATUS_REFRESH';

export const STATUS_DELETE_REQUEST = 'STATUS_DELETE_REQUEST';
export const STATUS_DELETE_SUCCESS = 'STATUS_DELETE_SUCCESS';
export const STATUS_DELETE_FAIL    = 'STATUS_DELETE_FAIL';

export const STATUS_EXPIRE_REQUEST = 'STATUS_EXPIRE_REQUEST';
export const STATUS_EXPIRE_SUCCESS = 'STATUS_EXPIRE_SUCCESS';
export const STATUS_EXPIRE_FAIL    = 'STATUS_EXPIRE_FAIL';

export const CONTEXT_FETCH_REQUEST = 'CONTEXT_FETCH_REQUEST';
export const CONTEXT_FETCH_SUCCESS = 'CONTEXT_FETCH_SUCCESS';
export const CONTEXT_FETCH_FAIL    = 'CONTEXT_FETCH_FAIL';

export const STATUS_MUTE_REQUEST = 'STATUS_MUTE_REQUEST';
export const STATUS_MUTE_SUCCESS = 'STATUS_MUTE_SUCCESS';
export const STATUS_MUTE_FAIL    = 'STATUS_MUTE_FAIL';

export const STATUS_UNMUTE_REQUEST = 'STATUS_UNMUTE_REQUEST';
export const STATUS_UNMUTE_SUCCESS = 'STATUS_UNMUTE_SUCCESS';
export const STATUS_UNMUTE_FAIL    = 'STATUS_UNMUTE_FAIL';

export const STATUS_REVEAL   = 'STATUS_REVEAL';
export const STATUS_HIDE     = 'STATUS_HIDE';
export const STATUS_COLLAPSE = 'STATUS_COLLAPSE';

export const STATUS_TRANSLATE_REQUEST = 'STATUS_TRANSLATE_REQUEST';
export const STATUS_TRANSLATE_SUCCESS = 'STATUS_TRANSLATE_SUCCESS';
export const STATUS_TRANSLATE_FAIL    = 'STATUS_TRANSLATE_FAIL';
export const STATUS_TRANSLATE_UNDO    = 'STATUS_TRANSLATE_UNDO';
export const STATUS_TRANSLATE_SET_MODE = 'STATUS_TRANSLATE_SET_MODE';
export const STATUS_TRANSLATION_ASSUMPTION = 'STATUS_TRANSLATION_ASSUMPTION';
export const STATUS_TRANSLATION_TARGET = 'STATUS_TRANSLATION_TARGET';

export const REDRAFT = 'REDRAFT';

export const STATUS_FETCH_SOURCE_REQUEST = 'STATUS_FETCH_SOURCE_REQUEST';
export const STATUS_FETCH_SOURCE_SUCCESS = 'STATUS_FETCH_SOURCE_SUCCESS';
export const STATUS_FETCH_SOURCE_FAIL    = 'STATUS_FETCH_SOURCE_FAIL';

const messages = {
  editConfirm: { id: 'confirmations.edit.confirm', defaultMessage: 'Edit' },
  editMessage: { id: 'confirmations.edit.message', defaultMessage: 'Editing now will overwrite the message you are currently composing. Are you sure you want to proceed?' },
  redraftReportedTitle: { id: 'compose.redraft_media.reported_title', defaultMessage: 'Cannot redraft' },
  redraftReported: { id: 'compose.redraft_media.reported', defaultMessage: 'This post is part of an open report, so it cannot be deleted and redrafted. Edit it instead.' },
};

export const updateStatus = status => dispatch => dispatch(importFetchedStatus(status));

export function fetchStatusRequest(id, skipLoading) {
  return {
    type: STATUS_FETCH_REQUEST,
    id,
    skipLoading,
  };
};

export function fetchStatus(id, force = false) {
  return (dispatch, getState) => {
    const skipLoading = !force && getState().getIn(['statuses', id], null) !== null && !getState().getIn(['statuses', id, 'needs_fetch'], false);

    dispatch(fetchContext(id));

    if (skipLoading) {
      dispatch(restoreVisibleEmojiMuteStatus(id));
      return;
    }

    dispatch(fetchStatusRequest(id, skipLoading));

    const fetchGeneration = emojiMuteProjectionGeneration();

    api(getState).get(`/api/v1/statuses/${id}`).then(response => {
      const status = stampEmojiMuteFetchPayload(response.data, fetchGeneration);
      dispatch(importFetchedStatus(status));
      // The first rules refresh can finish before the detail arrives. If
      // that response crossed modes, its reactions were withheld and the
      // refresh could not have seen the new status. Restore only that id.
      if (fetchGeneration !== emojiMuteProjectionGeneration() && getState().getIn(['statuses', id, 'emoji_reactions_withheld']) === true) {
        dispatch(restoreVisibleEmojiMuteStatus(id));
      }
      dispatch(fetchRelationshipsFromStatus(status));
      dispatch(fetchStatusSuccess(skipLoading));
    }).catch(error => {
      dispatch(fetchStatusFail(id, error, skipLoading));
    });
  };
};

export function fetchStatusSuccess(skipLoading) {
  return {
    type: STATUS_FETCH_SUCCESS,
    skipLoading,
  };
};

export function fetchStatusFail(id, error, skipLoading) {
  return {
    type: STATUS_FETCH_FAIL,
    id,
    error,
    skipLoading,
    skipAlert: true,
  };
};

export function fetchStatusesRequest(ids) {
  return {
    type: STATUSES_FETCH_REQUEST,
    ids,
  };
};

export function fetchStatuses(ids) {
  return (dispatch, getState) => {
    const loadedStatuses = getState().get('statuses', new Map());
    const newStatusIds = Array.from(new Set(ids)).filter(id => loadedStatuses.get(id, null) === null);

    if (newStatusIds.length === 0) {
      return;
    }

    dispatch(fetchStatusesRequest(newStatusIds));

    const fetchGeneration = emojiMuteProjectionGeneration();

    api(getState).get(`/api/v1/statuses?${newStatusIds.map(id => `ids[]=${id}`).join('&')}`).then(response => {
      const statuses = stampEmojiMuteFetchPayload(response.data, fetchGeneration);
      dispatch(importFetchedStatuses(statuses));
      dispatch(fetchRelationshipsFromStatuses(statuses));
      dispatch(fetchStatusesSuccess());
    }).catch(error => {
      dispatch(fetchStatusesFail(newStatusIds, error));
    });
  };
};

export function fetchStatusesSuccess() {
  return {
    type: STATUSES_FETCH_SUCCESS,
  };
};

export function fetchStatusesFail(ids, error) {
  return {
    type: STATUSES_FETCH_FAIL,
    ids,
    error,
    skipAlert: true,
  };
};

export function updateProcessingStatusesRequest() {
  return {
    type: PROCESSING_STATUSES_FETCH_REQUEST,
  };
};

export function updateProcessingStatuses(processingStatuses) {
  return (dispatch, getState) => {
    if (processingStatuses.isEmpty()) {
      return;
    }

    do {
      const params = processingStatuses.take(28).keySeq().map(id => `d[][id]=${id}&d[][updated_at]=${processingStatuses.get(id)}`).join('&');

      dispatch(updateProcessingStatusesRequest());

      const fetchGeneration = emojiMuteProjectionGeneration();

      api(getState).get(`/api/v1/statuses/updated?${params}`).then(response => {
        const statuses = stampEmojiMuteFetchPayload(response.data, fetchGeneration);
        dispatch(importFetchedStatuses(statuses));
        dispatch(fetchRelationshipsFromStatuses(statuses));
        dispatch(updateProcessingStatusesSuccess());
      }).catch(error => {
        dispatch(updateProcessingStatusesFail(error));
      });

      processingStatuses = processingStatuses.skip(28);
    } while (!processingStatuses.isEmpty());
  };
};

export function updateProcessingStatusesSuccess() {
  return {
    type: PROCESSING_STATUSES_FETCH_SUCCESS,
  };
};

export function updateProcessingStatusesFail(error) {
  return {
    type: PROCESSING_STATUSES_FETCH_FAIL,
    error,
    skipAlert: true,
  };
};

export function addIntersectionStatus(status) {
  return {
    type: INTERSECTION_STATUS_ADD,
    status: status,
  };
}

export function removeIntersectionStatus(status) {
  return {
    type: INTERSECTION_STATUS_REMOVE,
    status: status,
  };
}

export function refreshIntersectionStatuses() {
  return {
    type: INTERSECTION_STATUS_REFRESH,
  };
}

export function addIntersectionStatusId(id, source = 'default') {
  return (dispatch, getState) => {
    noteStatusVisibility(id, true, source);
    const status = getState().getIn(['statuses', id]);
    if (status) {
      dispatch(addIntersectionStatus(status));
    }
    dispatch(restoreVisibleEmojiMuteStatus(id));
  };
}

export function removeIntersectionStatusId(id, source = 'default') {
  return (dispatch, getState) => {
    noteStatusVisibility(id, false, source);
    const status = getState().getIn(['statuses', id]);
    if (status) {
      dispatch(removeIntersectionStatus(status));
    }
  };
}

export function editStatus(id, routerHistory) {
  return (dispatch, getState) => {
    let status = getState().getIn(['statuses', id]);

    if (!status || status.get('visibility') === 'external') {
      return;
    }

    if (status.get('poll')) {
      status = status.set('poll', getState().getIn(['polls', status.get('poll')]));
    }

    dispatch(fetchStatusSourceRequest());
    const capturedComposerId = getActiveFullscreenComposerId();

    api(getState).get(`/api/v1/statuses/${id}/source`).then(response => {
      dispatch(fetchStatusSourceSuccess());
      const composeAction = setComposeToStatus(status, response.data.text, response.data.spoiler_text);
      const destination = capturedComposerDestination(
        capturedComposerId,
        getState().getIn(['fullscreenColumn', 'composerId']),
      );

      if (destination.composerId) {
        if (!selectComposer(getState(), destination.composerId)) {
          dispatch(createComposer(destination.composerId, selectPortableComposerSeed(getState())));
        }

        dispatch(targetComposerAction(composeAction, destination.composerId));

        if (destination.reveal) {
          dispatch({ type: 'FULLSCREEN_COLUMN_PATCH', patch: { composerOpen: true } });
        }
      } else {
        ensureComposeIsVisible(getState, routerHistory);
        dispatch(composeAction);
      }
    }).catch(error => {
      dispatch(fetchStatusSourceFail(error));
    });
  };
}

export function copyStatusSource(id) {
  return (dispatch, getState) => api(getState).get(`/api/v1/statuses/${id}/source`).then(response => {
    return copyText(response.data.text).catch(error => {
      dispatch(showAlertForError(error));
    });
  }).catch(error => {
    dispatch(showAlertForError(error));
  });
}

export function fetchStatusSourceRequest() {
  return {
    type: STATUS_FETCH_SOURCE_REQUEST,
  };
}

export function fetchStatusSourceSuccess() {
  return {
    type: STATUS_FETCH_SOURCE_SUCCESS,
  };
}

export function fetchStatusSourceFail(error) {
  return {
    type: STATUS_FETCH_SOURCE_FAIL,
    error,
  };
}

const composeHasDraft = compose => {
  if (!compose) {
    return false;
  }

  const references = compose.get('references');

  return compose.get('text', '').trim().length !== 0
    || compose.get('media_attachments').size > 0
    || !!compose.get('poll')
    || !!compose.get('quote_from')
    || !!(references && !references.isEmpty())
    || !!compose.get('scheduled')
    || compose.get('id') !== null;
};

export function requestEditStatus(status, routerHistory, intl) {
  return (dispatch, getState) => {
    const composerId = getActiveFullscreenComposerId();
    const compose = composerId ? (selectComposer(getState(), composerId) || getState().get('compose')) : getState().get('compose');
    const sameStatus = compose.get('id') === status.get('id');

    if (!sameStatus && composeHasDraft(compose)) {
      dispatch(openModal('CONFIRM', {
        message: intl.formatMessage(messages.editMessage),
        confirm: intl.formatMessage(messages.editConfirm),
        onConfirm: () => dispatch(editStatus(status.get('id'), routerHistory)),
      }));
    } else {
      dispatch(editStatus(status.get('id'), routerHistory));
    }
  };
}

// A usable delete payload lists every attachment id. Anything else is too
// incomplete to reuse, and the cached composer copy must not replace it.
const deleteResponseMedia = payload => {
  const list = payload && payload.media_attachments;

  if (!Array.isArray(list)) {
    return null;
  }

  if (list.some(item => !item || item.id === undefined || item.id === null || item.id === '')) {
    return null;
  }

  return fromJS(list);
};

export function redraft(getState, status, replyStatus, raw_text, options = {}) {
  return {
    type: REDRAFT,
    status,
    replyStatus,
    raw_text,
    context_references: getContextReference(getState, replyStatus),
    reuseMedia: options.reuseMedia === true,
    ownerIdentityId: options.ownerIdentityId || null,
    mediaUnconfirmed: options.mediaUnconfirmed === true,
  };
};

const readableStatus = value => (
  value && typeof value.get === 'function' && typeof value.update === 'function' ? value : null
);

const statusForDelete = (getState, id) => {
  const stored = readableStatus(getState().getIn(['statuses', id]));

  if (!stored) {
    return null;
  }

  return stored.update('poll', poll => (poll ? getState().getIn(['polls', poll]) : null));
};

const replyStatusForDelete = (getState, status) => {
  if (!status || !status.get('in_reply_to_id')) {
    return null;
  }

  const reply = readableStatus(getState().getIn(['statuses', status.get('in_reply_to_id')]));

  if (!reply) {
    return null;
  }

  return reply.update('account', account => getState().getIn(['accounts', account]));
};

// { id } is a successful private-projection delete. Import only a real account.
const returnedAccount = data => {
  const account = data && data.account;

  if (!account || typeof account !== 'object') {
    return null;
  }

  return account;
};

export function deleteStatus(id, routerHistory, withRedraft = false) {
  return (dispatch, getState) => {
    // Capture before the request. A stream delete can remove the row while
    // the HTTP call is in flight, and a second column can deliver the same
    // delete. The captured snapshot is what a normal redraft reuses.
    const status = statusForDelete(getState, id);
    const replyStatus = replyStatusForDelete(getState, status);
    const redraftRequested = withRedraft === true && !!status && !isExternalProjectionStatus(status);
    const capturedComposerId = getActiveFullscreenComposerId();

    dispatch(deleteStatusRequest(id));

    const request = redraftRequested
      ? api(getState).delete(`/api/v1/statuses/${id}`, { params: { redraft: true } })
      : api(getState).delete(`/api/v1/statuses/${id}`);

    return request.then(response => {
      const data = response && response.data;

      dispatch(deleteStatusSuccess(id));
      dispatch(deleteFromTimelines(id));

      const account = returnedAccount(data);

      if (account) {
        dispatch(importFetchedAccount(account));
      }

      if (!redraftRequested || !status) {
        return;
      }

      dispatch(fetchStatuses(status.get('status_reference_ids', [])));

      const responseMedia = deleteResponseMedia(data);
      const cachedIds = [];
      const cachedAttachments = status.get('media_attachments');

      if (cachedAttachments && cachedAttachments.forEach) {
        cachedAttachments.forEach(item => {
          const cachedId = item && item.get('id');

          if (cachedId !== undefined && cachedId !== null && cachedId !== '') {
            cachedIds.push(String(cachedId));
          }
        });
      }

      // Missing, malformed, or partial lists are not a safe source of attachments.
      // Keep the cached copies only as an unconfirmed hold; do not invent the rest.
      const responseCoversCache = !!responseMedia && cachedIds.every(cachedId => (
        responseMedia.some(item => String(item.get('id')) === cachedId)
      ));
      const mediaUnconfirmed = !responseCoversCache;
      const redraftStatus = responseMedia && !mediaUnconfirmed
        ? status.set('media_attachments', responseMedia)
        : status;

      const destination = capturedComposerDestination(
        capturedComposerId,
        getState().getIn(['fullscreenColumn', 'composerId']),
      );
      const redraftAction = redraft(getState, redraftStatus, replyStatus, data && data.text, {
        reuseMedia: true,
        ownerIdentityId: sessionPostingIdentityId(),
        mediaUnconfirmed,
      });

      if (destination.composerId) {
        if (!selectComposer(getState(), destination.composerId)) {
          dispatch(createComposer(destination.composerId, selectPortableComposerSeed(getState())));
        }

        dispatch(targetComposerAction(redraftAction, destination.composerId));

        if (destination.reveal) {
          dispatch({ type: 'FULLSCREEN_COLUMN_PATCH', patch: { composerOpen: true } });
        }
      } else {
        dispatch(redraftAction);
      }

      if (!mediaUnconfirmed) {
        dispatch(prepareRedraftMedia(destination.composerId || PRIMARY_COMPOSER_ID));
      }

      if (!destination.composerId) {
        ensureComposeIsVisible(getState, routerHistory);
      }
    }).catch(error => {
      const reportedRedraft = redraftRequested && error.response && error.response.status === 409;

      dispatch(deleteStatusFail(id, error, reportedRedraft));

      if (reportedRedraft) {
        dispatch(showAlert(messages.redraftReportedTitle, messages.redraftReported));
      }
    });
  };
};

export function deleteStatusRequest(id) {
  return {
    type: STATUS_DELETE_REQUEST,
    id: id,
  };
};

export function deleteStatusSuccess(id) {
  return {
    type: STATUS_DELETE_SUCCESS,
    id: id,
  };
};

export function deleteStatusFail(id, error, skipAlert = false) {
  return {
    type: STATUS_DELETE_FAIL,
    id: id,
    error: error,
    skipAlert,
  };
};

export function expireStatus(id) {
  return (dispatch, getState) => {
    getState().getIn(['statuses', id]).update('poll', poll => poll ? getState().getIn(['polls', poll]) : null);

    dispatch(expireStatusRequest(id));

    api(getState).post(`/api/v1/statuses/${id}/expire`).then(response => {
      const status = response.data;
      dispatch(importFetchedStatus(status));
      dispatch(fetchRelationshipsFromStatus(status));
      dispatch(expireStatusSuccess(id));
      dispatch(expireFromTimelines(id));
      dispatch(importFetchedAccount(response.data.account));
    }).catch(error => {
      dispatch(expireStatusFail(id, error));
    });
  };
};

export function expireStatusRequest(id) {
  return {
    type: STATUS_EXPIRE_REQUEST,
    id: id,
  };
};

export function expireStatusSuccess(id) {
  return {
    type: STATUS_EXPIRE_SUCCESS,
    id: id,
  };
};

export function expireStatusFail(id, error) {
  return {
    type: STATUS_EXPIRE_FAIL,
    id: id,
    error: error,
  };
};

export function fetchContext(id) {
  return (dispatch, getState) => {
    dispatch(fetchContextRequest(id));

    const fetchGeneration = emojiMuteProjectionGeneration();

    api(getState).get(`/api/v1/statuses/${id}/context`, { params: { with_reference: true } }).then(response => {
      stampEmojiMuteFetchPayload(response.data, fetchGeneration);
      const statuses = response.data.ancestors.concat(response.data.descendants).concat(response.data.references);
      dispatch(importFetchedStatuses(statuses));
      dispatch(fetchRelationshipsFromStatuses(statuses));
      dispatch(fetchContextSuccess(id, response.data.ancestors, response.data.descendants, response.data.references));

    }).catch(error => {
      if (error.response && error.response.status === 404) {
        dispatch(deleteFromTimelines(id));
      }

      dispatch(fetchContextFail(id, error));
    });
  };
};

export function fetchContextRequest(id) {
  return {
    type: CONTEXT_FETCH_REQUEST,
    id,
  };
};

export function fetchContextSuccess(id, ancestors, descendants, references) {
  return {
    type: CONTEXT_FETCH_SUCCESS,
    id,
    ancestors,
    descendants,
    references,
    statuses: ancestors.concat(descendants),
  };
};

export function fetchContextFail(id, error) {
  return {
    type: CONTEXT_FETCH_FAIL,
    id,
    error,
    skipAlert: true,
  };
};

export function muteStatus(id) {
  return (dispatch, getState) => {
    dispatch(muteStatusRequest(id));

    api(getState).post(`/api/v1/statuses/${id}/mute`).then(() => {
      dispatch(muteStatusSuccess(id));
    }).catch(error => {
      dispatch(muteStatusFail(id, error));
    });
  };
};

export function muteStatusRequest(id) {
  return {
    type: STATUS_MUTE_REQUEST,
    id,
  };
};

export function muteStatusSuccess(id) {
  return {
    type: STATUS_MUTE_SUCCESS,
    id,
  };
};

export function muteStatusFail(id, error) {
  return {
    type: STATUS_MUTE_FAIL,
    id,
    error,
  };
};

export function unmuteStatus(id) {
  return (dispatch, getState) => {
    dispatch(unmuteStatusRequest(id));

    api(getState).post(`/api/v1/statuses/${id}/unmute`).then(() => {
      dispatch(unmuteStatusSuccess(id));
    }).catch(error => {
      dispatch(unmuteStatusFail(id, error));
    });
  };
};

export function unmuteStatusRequest(id) {
  return {
    type: STATUS_UNMUTE_REQUEST,
    id,
  };
};

export function unmuteStatusSuccess(id) {
  return {
    type: STATUS_UNMUTE_SUCCESS,
    id,
  };
};

export function unmuteStatusFail(id, error) {
  return {
    type: STATUS_UNMUTE_FAIL,
    id,
    error,
  };
};

export function hideStatus(ids) {
  if (!Array.isArray(ids)) {
    ids = [ids];
  }

  return {
    type: STATUS_HIDE,
    ids,
  };
};

export function revealStatus(ids) {
  if (!Array.isArray(ids)) {
    ids = [ids];
  }

  return {
    type: STATUS_REVEAL,
    ids,
  };
};

export function toggleStatusCollapse(id, isCollapsed) {
  return {
    type: STATUS_COLLAPSE,
    id,
    isCollapsed,
  };
}

let translationRequestSerial = 0;

const nextTranslationRequestId = () => {
  translationRequestSerial += 1;
  return `translation-${translationRequestSerial}`;
};

const translationValue = (translation, key) => {
  if (!translation) {
    return undefined;
  }

  if (typeof translation.get === 'function') {
    return translation.get(key);
  }

  return translation[key];
};

const attachedTranslationPair = (status) => {
  const translation = status.get('translation');
  const source = translationValue(translation, 'requested_source_language');
  const target = translationValue(translation, 'requested_target_language');

  if (typeof source === 'string' && source !== '' && typeof target === 'string' && target !== '') {
    return { source, target };
  }

  return legacyTranslationPair(status, interfaceLocale);
};

export const translateStatus = (id, mode = 'translated') => (dispatch, getState) => {
  const requestedMode = mode === 'bilingual' ? 'bilingual' : 'translated';
  const state = getState();
  const status = state.getIn(['statuses', id]);

  if (status && status.get('translationPending')) {
    return Promise.resolve();
  }

  const savedTarget = state.getIn(['settings', 'translation', 'targetLanguage']);
  // A personal boost is requested by wrapper id. Its text and language live on the boosted status.
  const reblogId = status && status.get('reblog');
  const contentStatus = (typeof reblogId === 'string' || typeof reblogId === 'number') ? (state.getIn(['statuses', reblogId]) || status) : status;
  const viewerPair = viewerTranslationPair(contentStatus, state.getIn(['translation_assumptions', id]), interfaceLocale, savedTarget);
  const splitContent = !!(contentStatus && status && contentStatus.get('id') !== id);
  const contentPoll = splitContent && contentStatus.get('poll') ? state.getIn(['polls', contentStatus.get('poll')]) : null;
  const contentSignature = splitContent ? {
    full: translationSourceSignature(contentStatus, contentPoll),
    status: statusSourceSignature(contentStatus),
  } : null;
  const wrapperTranslationCurrent = !splitContent || status.get('translationContentSignature') === contentSignature.full;

  if (status && status.get('translation') && wrapperTranslationCurrent && sameLanguagePair(viewerPair, attachedTranslationPair(status))) {
    dispatch(setStatusTranslationMode(id, requestedMode));
    return Promise.resolve();
  }

  const translationRequestId = nextTranslationRequestId();
  const pollId = contentStatus ? contentStatus.get('poll') : null;
  const translationRequestIsCurrent = () => getState().getIn(['statuses', id, 'translationRequestId']) === translationRequestId;
  const translationSourceIsCurrent = () => {
    if (!contentSignature) {
      return true;
    }

    const currentState = getState();
    const currentContent = currentState.getIn(['statuses', contentStatus.get('id')]);
    const currentPoll = currentContent && currentContent.get('poll') ? currentState.getIn(['polls', currentContent.get('poll')]) : null;

    return !!currentContent && translationSourceSignature(currentContent, currentPoll) === contentSignature.full;
  };

  dispatch(translateStatusRequest(id, requestedMode, translationRequestId, pollId, contentSignature));

  return api(getState).post(`/api/v1/statuses/${id}/translate`, {
    source_language: viewerPair.source,
    target_language: viewerPair.target,
  }).then(response => {
    if (!translationRequestIsCurrent()) {
      return;
    }

    if (!translationSourceIsCurrent()) {
      dispatch(translateStatusFail(id, null, translationRequestId, pollId, true));
      return;
    }

    const currentState = getState();
    const current = currentState.getIn(['statuses', id]);
    const contentId = contentStatus && contentStatus.get('id');
    // Personal boosts are requested as the wrapper, but the emoji in the
    // text belong to the boosted status. A wrapper domain would tag the
    // translation images as the booster's emoji.
    const emojiStatus = (contentId && currentState.getIn(['statuses', contentId])) || contentStatus || current;
    const account = emojiStatus && emojiStatus.get('account');
    let accountId = account;

    if (account && typeof account.get === 'function') {
      accountId = account.get('id');
    } else if (account && typeof account === 'object') {
      accountId = account.id;
    }

    const acct = accountId ? currentState.getIn(['accounts', accountId, 'acct'], '') : '';
    const domain = typeof acct === 'string' ? (acct.split('@')[1] || '') : '';
    const translation = {
      ...response.data,
      requested_source_language: viewerPair.source,
      requested_target_language: viewerPair.target,
    };

    dispatch(translateStatusSuccess(id, translation, domain, requestedMode, translationRequestId, contentStatus && contentStatus.get('id')));
  }).catch(error => {
    if (!translationRequestIsCurrent()) {
      dispatch(translateStatusFail(id, error, translationRequestId, pollId, true));
      return;
    }

    dispatch(translateStatusFail(id, error, translationRequestId, pollId));
  });
};

export const translateStatusRequest = (id, mode, translationRequestId, pollId, contentSignature) => ({
  type: STATUS_TRANSLATE_REQUEST,
  id,
  mode,
  translationRequestId,
  pollId,
  contentSignature,
});

export const translateStatusSuccess = (id, translation, domain, mode, translationRequestId, contentStatusId) => ({
  type: STATUS_TRANSLATE_SUCCESS,
  id,
  translation,
  domain,
  mode,
  translationRequestId,
  contentStatusId,
});

export const translateStatusFail = (id, error, translationRequestId, pollId, skipAlert) => ({
  type: STATUS_TRANSLATE_FAIL,
  id,
  error,
  translationRequestId,
  pollId,
  ...(skipAlert ? { skipAlert: true } : {}),
});

export const undoStatusTranslation = (id, pollId) => ({
  type: STATUS_TRANSLATE_UNDO,
  id,
  pollId,
});

export const setStatusTranslationMode = (id, mode) => ({
  type: STATUS_TRANSLATE_SET_MODE,
  id,
  mode,
});

export const setStatusTranslationAssumption = (id, source) => ({
  type: STATUS_TRANSLATION_ASSUMPTION,
  id,
  source,
});

export function setTranslationTargetLanguage(target) {
  return (dispatch, getState) => {
    if (typeof target !== 'string' || target === '') {
      return;
    }

    if (getState().getIn(['settings', 'translation', 'targetLanguage']) === target) {
      return;
    }

    const usage = getState().getIn(['settings', 'translation', 'targetLanguageUsage', target], 0);
    const nextUsage = typeof usage === 'number' && Number.isFinite(usage) ? usage + 1 : 1;

    dispatch({
      type: STATUS_TRANSLATION_TARGET,
      target,
    });

    dispatch({
      type: SETTING_CHANGE,
      path: ['translation', 'targetLanguage'],
      value: target,
    });

    dispatch({
      type: SETTING_CHANGE,
      path: ['translation', 'targetLanguageUsage', target],
      value: nextUsage,
    });

    dispatch(saveSettings());
  };
}
