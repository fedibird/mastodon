import { emojiPresentation, normalizeAccount, normalizeStatus, normalizePoll, normalizeCustomEmojiDetail, rebuildTranslationEmoji, translationSourceSignature } from './normalizer';
import { revalidateUnknownFilters } from '../filter_definitions';
import { applyBoostFloor } from '../../external_boosts/revision';
import { guardImportedReactions } from '../../features/emoji/emoji_mute_projection';
import { appliedEmojiMuteRevision, currentEmojiMutes, emojiMuteOffProjectionActive, emojiMuteProjectionGeneration, emojiReactionEventsAccepted, observedEmojiMuteRevision } from '../../features/emoji/emoji_mute_store';

export const ACCOUNT_IMPORT  = 'ACCOUNT_IMPORT';
export const ACCOUNTS_IMPORT = 'ACCOUNTS_IMPORT';
export const STATUS_IMPORT   = 'STATUS_IMPORT';
export const STATUSES_IMPORT = 'STATUSES_IMPORT';
export const STATUSES_ANNOTATE = 'STATUSES_ANNOTATE';
export const POLLS_IMPORT    = 'POLLS_IMPORT';
export const FILTERS_IMPORT  = 'FILTERS_IMPORT';
export const CUSTOM_EMOJI_DETAIL_IMPORT  = 'CUSTOM_EMOJI_DETAIL_IMPORT';
export const CUSTOM_EMOJIS_DETAIL_IMPORT = 'CUSTOM_EMOJIS_DETAIL_IMPORT';

function pushUnique(array, object) {
  if (array.every(element => element.id !== object.id)) {
    array.push(object);
  }
}

const stripTranslationState = (status) => {
  delete status.translation;
  delete status.translationMode;
  delete status.translationPending;
  delete status.translationRequestId;
  delete status.translationContentSignature;
  delete status.translationStatusSignature;
  return status;
};

const wrapperHasTranslationState = (status) => !!(
  status.get('translation') ||
  status.get('translationPending') ||
  status.get('translationContentSignature') ||
  status.get('translationStatusSignature')
);

const pollForSignature = (payloadPoll, previousPoll) => {
  if (payloadPoll && typeof payloadPoll === 'object' && payloadPoll.options) {
    return payloadPoll;
  }

  return previousPoll || null;
};

// The newest share state a stream event reported for this projection id, if
// the page has seen one. See external_boosts/revision.js.
const boostFloorFor = (state, id) => {
  const floor = state.getIn(['externalBoosts', id]);

  return floor ? { revision: floor.get('revision'), reblogged: floor.get('reblogged') } : undefined;
};

export function importAccount(account) {
  return { type: ACCOUNT_IMPORT, account };
}

export function importAccounts(accounts) {
  return { type: ACCOUNTS_IMPORT, accounts };
}

export function importStatus(status) {
  return { type: STATUS_IMPORT, status };
}

export function importStatuses(statuses) {
  return { type: STATUSES_IMPORT, statuses };
}

// Filtered results and quote_muted only. The stored body, HTML, poll, reactions,
// and translation stay on the record the reducer already holds.
export function annotateStatuses(updates) {
  return { type: STATUSES_ANNOTATE, updates };
}

export function importPolls(polls) {
  return { type: POLLS_IMPORT, polls };
}

export function importFilters(filters) {
  return { type: FILTERS_IMPORT, filters };
}

export function importCustomEmojiDetail(custom_emoji) {
  return {
    type: CUSTOM_EMOJI_DETAIL_IMPORT,
    customEmojiDetail: custom_emoji,
  };
}

export function importCustomEmojisDetail(custom_emojis) {
  return {
    type: CUSTOM_EMOJIS_DETAIL_IMPORT,
    customEmojisDetail: custom_emojis,
  };
}

export function importFetchedAccount(account) {
  return importFetchedAccounts([account]);
}

export function importFetchedAccounts(accounts) {
  const normalAccounts = [];

  function processAccount(account) {
    pushUnique(normalAccounts, normalizeAccount(account));

    if (account.moved) {
      processAccount(account.moved);
    }
  }

  accounts.forEach(processAccount);

  return importAccounts(normalAccounts);
}

export function importFetchedStatus(status, options) {
  return importFetchedStatuses([status], options);
}

export function importFetchedStatuses(statuses, options = {}) {
  return (dispatch, getState) => {
    const accounts = [];
    const normalStatuses = [];
    const polls = [];
    const filters = [];
    const filterIds = new Set();

    function processStatus(status) {
      status = { ...status };

      // Rolling-deploy adapter for pre-#75 streaming Node, which attached
      // FilterResult as `filter_results`. Current Rails REST and current Node
      // streaming both emit canonical `filtered` only. Keep this copy so a
      // new WebUI against an old streaming process still hydrates hide/warn;
      // always drop the legacy key so it never lands in Redux.
      if (!status.filtered && status.filter_results) {
        status.filtered = status.filter_results;
      }

      delete status.filter_results;

      const previousForKeep = options.acceptPresentationChange === false
        ? getState().getIn(['statuses', status.id])
        : null;

      if (!(previousForKeep && options.acceptPresentationChange === false) && status.poll && status.poll.id) {
        pushUnique(polls, normalizePoll(status.poll, getState().getIn(['polls', status.poll.id])));
      }

      if (typeof status.account === 'object') {
        pushUnique(accounts, status.account);
      }

      if (status.filtered) {
        status.filtered.forEach(result => {
          if (result.filter) filterIds.add(String(typeof result.filter === 'object' ? result.filter.id : result.filter));
          if (result.filter && typeof result.filter === 'object') {
            pushUnique(filters, { ...result.filter, id: String(result.filter.id) });
          }
        });
      }

      // Fedibird statuses can carry both `reblog` and `quote`. Process each
      // independently so a quote on a boost wrapper is still imported.
      if (status.reblog && status.reblog.id) {
        processStatus(status.reblog);
      }

      if (status.quote && status.quote.id) {
        processStatus(status.quote);
      }

      const state = getState();
      const previousStatus = state.getIn(['statuses', status.id]);
      status = guardImportedReactions(previousStatus, status, currentEmojiMutes(), emojiReactionEventsAccepted(), appliedEmojiMuteRevision(), observedEmojiMuteRevision(), emojiMuteOffProjectionActive(), emojiMuteProjectionGeneration());
      const previousPoll = status.poll && status.poll.id ? state.getIn(['polls', status.poll.id]) : null;
      const domain = (typeof status.account === 'object' ? status.account.acct : state.getIn(['accounts', status.account, 'acct']))?.split('@')[1] ?? '';
      const normalizedStatus = applyBoostFloor(boostFloorFor(state, status.id), normalizeStatus(status, previousStatus, domain, previousPoll, {
        acceptPresentationChange: options.acceptPresentationChange !== false,
      }));

      // A status-level source change invalidates the in-flight translation,
      // including poll options whose titles did not change.
      if (status.poll && status.poll.id && !normalizedStatus.translationRequestId) {
        const importedPoll = polls.find(item => item.id === status.poll.id);

        if (importedPoll) {
          delete importedPoll.translationRequestId;
        }
      }

      // A personal boost keeps its translation on the wrapper, while the
      // editable source is this proper status. Drop that wrapper state when
      // the source changes. An emoji-row change keeps the translated words
      // and rebuilds their images. Counter-only refreshes keep both.
      if (previousStatus) {
        const previousSignature = translationSourceSignature(previousStatus, previousPoll);
        const nextSignature = translationSourceSignature(normalizedStatus, pollForSignature(status.poll, previousPoll));
        const emojiChanged = emojiPresentation(previousStatus.get('emojis')) !== emojiPresentation(normalizedStatus.emojis);

        if (previousSignature !== nextSignature) {
          state.get('statuses').forEach(stored => {
            if (!stored || !wrapperHasTranslationState(stored) || String(stored.get('reblog')) !== String(status.id)) {
              return;
            }

            const cleared = stripTranslationState(stored.toJS());
            cleared._translationInvalidated = true;
            const index = normalStatuses.findIndex(item => item.id === cleared.id);

            if (index === -1) {
              normalStatuses.push(cleared);
            } else {
              normalStatuses[index] = stripTranslationState(normalStatuses[index]);
              normalStatuses[index]._translationInvalidated = true;
            }
          });
        } else if (emojiChanged) {
          state.get('statuses').forEach(stored => {
            if (!stored || !stored.get('translation') || String(stored.get('reblog')) !== String(status.id)) {
              return;
            }

            const rebuilt = rebuildTranslationEmoji(stored.get('translation'), normalizedStatus.emojis || [], domain);
            const next = stored.toJS();

            if (rebuilt) {
              next.translation = rebuilt;
            } else {
              delete next.translation;
              delete next.translationMode;
            }

            next._emojiTranslationRefresh = rebuilt || false;
            const index = normalStatuses.findIndex(item => item.id === next.id);

            if (index === -1) {
              normalStatuses.push(next);
            } else if (!normalStatuses[index]._translationInvalidated) {
              normalStatuses[index] = next;
            }
          });
        }
      }

      const invalidatedIndex = normalStatuses.findIndex(item => item.id === normalizedStatus.id && item._translationInvalidated);
      const refreshIndex = normalStatuses.findIndex(item => item.id === normalizedStatus.id && item._emojiTranslationRefresh !== undefined);

      if (invalidatedIndex !== -1) {
        normalStatuses[invalidatedIndex] = stripTranslationState(normalizedStatus);
      } else if (refreshIndex !== -1) {
        const rebuilt = normalStatuses[refreshIndex]._emojiTranslationRefresh;
        const merged = normalizedStatus;

        if (rebuilt) {
          merged.translation = rebuilt;
        } else {
          delete merged.translation;
          delete merged.translationMode;
        }

        normalStatuses[refreshIndex] = merged;
      } else {
        pushUnique(normalStatuses, normalizedStatus);
      }
    }

    statuses.forEach(processStatus);
    normalStatuses.forEach(item => {
      delete item._translationInvalidated;
      delete item._emojiTranslationRefresh;
    });

    dispatch(importPolls(polls));
    dispatch(importFetchedAccounts(accounts));
    // Import Filter entities before statuses so hide/warn selectors see
    // filter_action on the same tick the status lands in Redux.
    // After baseline, simplified FilterResults cannot overwrite definitions.
    // Unknown IDs trigger bounded authoritative revalidation even offline from
    // the user stream, rather than leaving newly created hide rules unknown.
    dispatch(revalidateUnknownFilters(Array.from(filterIds)));
    dispatch(importFilters(filters));
    dispatch(importStatuses(normalStatuses));
  };
}

export function importFetchedPoll(poll) {
  return (dispatch, getState) => {
    dispatch(importPolls([normalizePoll(poll, getState().getIn(['polls', poll.id]))]));
  };
}

export function importFetchedCustomEmojiDetail(custom_emoji) {
  return importFetchedCustomEmojisDetail([custom_emoji]);
}

export function importFetchedCustomEmojisDetail(custom_emojis) {
  const normalizeCustomEmojisDetail = [];

  return dispatch => {
    function processCustomEmojiDetail(custom_emoji) {
      pushUnique(normalizeCustomEmojisDetail, normalizeCustomEmojiDetail(custom_emoji));
    }

    custom_emojis.forEach(processCustomEmojiDetail);

    dispatch(importCustomEmojisDetail(normalizeCustomEmojisDetail));
  };
}
