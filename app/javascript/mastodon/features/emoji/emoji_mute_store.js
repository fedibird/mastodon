import api from 'mastodon/api';
import initialState from 'mastodon/initial_state_data';
import { emojiMuteBypassEnabled } from './emoji_mute_boot_bypass';
import { bindEmojiMuteFetchGeneration } from './emoji_mute_fetch_stamp';
import {
  currentEmojiMuteBoot,
  noteEmojiMuteDisabledLocally,
  noteEmojiMuteEnabledLocally,
  resetEmojiMuteBootForTests,
} from './emoji_mute_availability';

// Memory only. The definition, replacement text, and access token are not
// written to localStorage. `observedRevision` is the newest change we have
// seen. `appliedRevision` is the document actually stored. Reaction events
// wait until the applied document has caught up.

const REVISION = /^(?:0|[1-9]\d*)$/;

function decimalRevision(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  }

  if (typeof value === 'string' && REVISION.test(value)) {
    return value;
  }

  return null;
}
// Axios has no request timeout by default. A stalled request must release
// the initial/stream revision gate to a retryable error state.
const EMOJI_MUTES_GET_TIMEOUT_MS = 20000;
const EMOJI_MUTE_PREFERENCE_TIMEOUT_MS = 20000;

let observedRevision = null;
let appliedRevision = null;
let mutes = [];
let request = null;
let settled = false;
// True after this viewer has a complete applied document or a confirmed OFF
// snapshot. A newer observed revision or a failed refresh does not clear it.
let snapshotEstablished = false;
// A display snapshot can be the previous OFF list. This is true only after
// an enabled rules document for the current boot has actually been adopted.
let enabledRulesAdopted = false;
// Collection revision does not change when effects turn off. This is the
// mode the visible reactions were projected with.
let projectionEffectsEnabled = false;
let projectionGeneration = 0;

function setProjectionEffects(enabled) {
  const next = enabled === true;

  if (projectionGeneration === 0 || projectionEffectsEnabled !== next) {
    projectionGeneration += 1;
  }

  projectionEffectsEnabled = next;
}
let enabledRulesFetchOwned = false;
let adoptionSerial = 0;
let notificationFetchEpoch = 0;
let requestVersion = 0;
let sessionVersion = 0;
// 401/403 are not cleared by a repeated stream event for the revision we
// already hold. Only a GET that adopts a current document lifts this.
let authorizationFailure = null;
let viewerSignedInOverride = null;
let temporaryIgnore = false;
let preferenceConfirming = false;
let preferenceConfirmGeneration = 0;
const documentListeners = new Set();

function rulesFetchSkipped() {
  return emojiMuteBypassEnabled() || temporaryIgnore || currentEmojiMuteBoot().availability === 'disabled';
}

export function emojiMuteTemporarilyIgnored() {
  return temporaryIgnore;
}

function viewerIsSignedIn() {
  if (viewerSignedInOverride !== null) {
    return viewerSignedInOverride;
  }

  return Boolean(accessToken || me);
}

function notifyEmojiMuteDocument() {
  documentListeners.forEach(listener => {
    try {
      listener();
    } catch (error) {
      // A picker subscriber must not block document adoption.
    }
  });
}

export function subscribeEmojiMuteDocument(listener) {
  documentListeners.add(listener);

  return () => {
    documentListeners.delete(listener);
  };
}

// Tests simulate a signed-in viewer without boot JSON. Production leaves this
// unset and uses the page's account metadata.
export function setEmojiMuteViewerSignedInForTests(signedIn) {
  viewerSignedInOverride = signedIn === null || signedIn === undefined ? null : Boolean(signedIn);
  notifyEmojiMuteDocument();
}

// A notification list that was cleared, blocked, or filtered must not be
// filled again by a mute refresh that started before that action.
export function invalidateEmojiMuteNotificationFetches() {
  notificationFetchEpoch += 1;
}

export function emojiMuteNotificationFetchEpoch() {
  return notificationFetchEpoch;
}

const me = initialState?.meta?.me;
const accessToken = initialState?.meta?.access_token;

export function compareRevision(left, right) {
  const a = String(left);
  const b = String(right);

  if (a === b) {
    return 0;
  }

  if (a.length === b.length) {
    return a > b ? 1 : -1;
  }

  return a.length > b.length ? 1 : -1;
}

export function currentEmojiMutes() {
  return mutes;
}

export function appliedEmojiMuteRevision() {
  return appliedRevision;
}

export function observedEmojiMuteRevision() {
  return observedRevision;
}

// A resolved empty document is different from a not-yet-fetched document.
// Both the initial display gate and the stream/reaction guards use this.
export function emojiMuteAuthorizationFailure() {
  return authorizationFailure;
}

export function blockEmojiMuteAuthorization(failure) {
  authorizationFailure = failure === 'forbidden' ? 'forbidden' : 'unauthorized';
  notifyEmojiMuteDocument();
}

export function emojiMuteDisplaySnapshotEstablished() {
  return snapshotEstablished && appliedRevision !== null;
}

export function emojiMuteEnabledRulesAdopted() {
  return enabledRulesAdopted && currentEmojiMuteBoot().availability === 'enabled';
}

export function emojiMuteOffProjectionActive() {
  return snapshotEstablished && !projectionEffectsEnabled;
}

export function emojiMuteProjectionGeneration() {
  return projectionGeneration;
}

export function emojiMuteRulesRequestInFlight() {
  return request !== null;
}

export function emojiMuteRulesRequest() {
  return request;
}

export function emojiMuteEnabledRulesFetchOwned() {
  return enabledRulesFetchOwned && request !== null;
}

export function noteEmojiMuteEnabledRulesFetch() {
  enabledRulesFetchOwned = true;
}

export function emojiMuteAdoptionSerial() {
  return adoptionSerial;
}

export function emojiMuteDocumentReady() {
  if (rulesFetchSkipped()) {
    return true;
  }

  // The applied snapshot stays usable while a refresh is in flight, failed,
  // or merely announced. The observed gap stays open for the next reconnect
  // or revision event. A viewer that has never adopted a document does not
  // take this path.
  if (snapshotEstablished && appliedRevision !== null) {
    return true;
  }

  if (preferenceConfirming) {
    return false;
  }

  if (authorizationFailure) {
    return false;
  }

  if (!viewerIsSignedIn()) {
    return true;
  }

  return settled && appliedRevision !== null &&
    (observedRevision === null || compareRevision(appliedRevision, observedRevision) >= 0);
}

function releaseEmojiMutePreferenceConfirmation() {
  preferenceConfirmGeneration += 1;
  preferenceConfirming = false;
}

export function beginEmojiMutePreferenceConfirmation() {
  preferenceConfirming = true;
  preferenceConfirmGeneration += 1;
  requestVersion += 1;
  request = null;

  // Known OFF is already a display snapshot. Keep it while the preference
  // read is in flight. Only an unverified viewer drops settled state.
  if (currentEmojiMuteBoot().availability === 'disabled') {
    if (appliedRevision === null) {
      appliedRevision = '0';
    }

    mutes = [];
    settled = true;
    snapshotEstablished = true;
  } else if (!snapshotEstablished) {
    settled = false;
  }

  notifyEmojiMuteDocument();
  return preferenceConfirmGeneration;
}

export function emojiMutePreferenceConfirmationCurrent(generation) {
  return generation === preferenceConfirmGeneration;
}

export function endEmojiMutePreferenceConfirmation(generation) {
  if (generation !== preferenceConfirmGeneration) {
    return false;
  }

  releaseEmojiMutePreferenceConfirmation();
  notifyEmojiMuteDocument();
  return true;
}

export function emojiMutePreferenceConfirming() {
  return preferenceConfirming;
}

export function abandonEmojiMutePreferenceConfirmation() {
  if (!preferenceConfirming) {
    return false;
  }

  releaseEmojiMutePreferenceConfirmation();
  notifyEmojiMuteDocument();
  return true;
}

// Invalidate outstanding GETs before an account boundary is crossed. No
// credential, definition or replacement text is persisted in browser storage.
export function resetEmojiMuteSession() {
  sessionVersion += 1;
  requestVersion += 1;
  appliedPreferenceRevision = '0';
  releaseEmojiMutePreferenceConfirmation();
  beginEmojiMutePreferenceRead();
  observedRevision = null;
  appliedRevision = null;
  mutes = [];
  request = null;
  settled = false;
  snapshotEstablished = false;
  enabledRulesAdopted = false;
  enabledRulesFetchOwned = false;
  projectionEffectsEnabled = false;
  projectionGeneration = 0;
  adoptionSerial = 0;
  authorizationFailure = null;
  temporaryIgnore = false;
  invalidateEmojiMuteNotificationFetches();
  notifyEmojiMuteDocument();
}

export function beginEmojiMuteEnabledFetch() {
  // Confirmed OFF is a snapshot even if this tab has not copied it yet.
  // The rules GET that follows must not make the module look unfetched.
  if (currentEmojiMuteBoot().availability === 'disabled') {
    if (appliedRevision === null) {
      appliedRevision = '0';
    }

    mutes = [];
    settled = true;
    snapshotEstablished = true;
  }

  noteEmojiMuteEnabledLocally();
  releaseEmojiMutePreferenceConfirmation();
  beginEmojiMutePreferenceRead();
  temporaryIgnore = false;
  requestVersion += 1;
  request = null;
  authorizationFailure = null;
  enabledRulesAdopted = false;

  // Turning the feature on must not erase a snapshot the viewer is already
  // showing. The rules GET replaces it only when a complete document arrives.
  if (!snapshotEstablished) {
    settled = false;
    appliedRevision = null;
    mutes = [];
  }

  notifyEmojiMuteDocument();
}

export function applyEmojiMuteDisabledDocument(explicit = false, options = {}) {
  noteEmojiMuteDisabledLocally(explicit);
  releaseEmojiMutePreferenceConfirmation();

  // A list that shares the in-flight preference read must not invalidate
  // that read. A newer preference revision still has to be able to land.
  if (!options.keepPreferenceGeneration) {
    beginEmojiMutePreferenceRead();
  }
  temporaryIgnore = false;
  requestVersion += 1;
  request = null;
  settled = true;
  snapshotEstablished = true;
  enabledRulesAdopted = false;
  setProjectionEffects(false);
  appliedRevision = appliedRevision || '0';
  // Effects-off does not move the collection. A newer notice that has not
  // been fetched yet stays the watermark.
  if (observedRevision === null || compareRevision(appliedRevision, observedRevision) > 0) {
    observedRevision = appliedRevision;
  }
  mutes = [];
  authorizationFailure = null;
  notifyEmojiMuteDocument();
}

export function ignoreEmojiMutesForThisView() {
  temporaryIgnore = true;
  beginEmojiMutePreferenceRead();
  releaseEmojiMutePreferenceConfirmation();
  requestVersion += 1;
  request = null;
  settled = true;
  snapshotEstablished = false;
  enabledRulesAdopted = false;
  appliedRevision = appliedRevision || '0';
  observedRevision = appliedRevision;
  mutes = [];
  authorizationFailure = null;
  notifyEmojiMuteDocument();
}

export function clearEmojiMuteTemporaryIgnore() {
  if (!temporaryIgnore) {
    return;
  }

  temporaryIgnore = false;
  settled = false;
  snapshotEstablished = false;
  enabledRulesAdopted = false;
  enabledRulesFetchOwned = false;
  appliedRevision = null;
  mutes = [];
  notifyEmojiMuteDocument();
}

export function emojiReactionEventsAccepted() {
  if (!viewerIsSignedIn()) {
    return true;
  }

  return emojiMuteDocumentReady();
}

// The mute list uses Preference#as_json (`enabled`). Older create responses
// used `emoji_mute_enabled`. Only a strict false turns effects off; a missing
// field still applies the rules.
function documentPreference(document) {
  if (!document || typeof document !== 'object') {
    return null;
  }

  if (document.enabled === true || document.enabled === false) {
    return document.enabled;
  }

  if (document.emoji_mute_enabled === true || document.emoji_mute_enabled === false) {
    return document.emoji_mute_enabled;
  }

  return null;
}

const EFFECT_KEYS = ['replace_in_text', 'reject_reactions_to_own_posts', 'hide_reactions', 'hide_in_picker'];

function presentLocalId(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0;
  }

  return typeof value === 'string' && /^[1-9]\d*$/.test(value);
}

function presentEmojiIdentity(emoji) {
  if (!emoji || typeof emoji !== 'object' || Array.isArray(emoji)) {
    return false;
  }

  if (emoji.kind === 'unicode') {
    return typeof emoji.native === 'string' && emoji.native !== '';
  }

  if (emoji.kind === 'custom' && emoji.scope === 'local') {
    return presentLocalId(emoji.custom_emoji_id);
  }

  if (emoji.kind === 'custom' && emoji.scope === 'remote') {
    return typeof emoji.domain === 'string' && emoji.domain !== '' && typeof emoji.shortcode === 'string' && emoji.shortcode !== '';
  }

  return false;
}

function presentRule(rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    return false;
  }

  if (!presentEmojiIdentity(rule.emoji)) {
    return false;
  }

  if (!rule.effects || typeof rule.effects !== 'object' || Array.isArray(rule.effects)) {
    return false;
  }

  // The rules GET always returns every stored effect. A missing key is not
  // a false value, and accepting it would drop a mute the viewer already has.
  const effectsValid = EFFECT_KEYS.every(key => typeof rule.effects[key] === 'boolean');

  if (!effectsValid) {
    return false;
  }

  if (rule.detail !== undefined && rule.detail !== null && (typeof rule.detail !== 'object' || Array.isArray(rule.detail))) {
    return false;
  }

  if (rule.replacement !== undefined && rule.replacement !== null && typeof rule.replacement !== 'string') {
    return false;
  }

  if (rule.revision !== undefined && rule.revision !== null && decimalRevision(rule.revision) === null) {
    return false;
  }

  return true;
}

function presentDocument(document) {
  if (!document || !Array.isArray(document.emoji_mutes) || decimalRevision(document.revision) === null) {
    return false;
  }

  if (document.enabled !== undefined && document.enabled !== true && document.enabled !== false) {
    return false;
  }

  if (document.emoji_mute_enabled !== undefined && document.emoji_mute_enabled !== true && document.emoji_mute_enabled !== false) {
    return false;
  }

  if ((document.enabled === true || document.enabled === false) &&
      (document.emoji_mute_enabled === true || document.emoji_mute_enabled === false) &&
      document.enabled !== document.emoji_mute_enabled) {
    return false;
  }

  if (document.preference_revision !== undefined && document.preference_revision !== null && document.preference_revision !== '' && decimalRevision(document.preference_revision) === null) {
    return false;
  }

  return document.emoji_mutes.every(presentRule);
}

function adopt(document, minRevision, preferenceGeneration) {
  const next = document && decimalRevision(document.revision);

  if (!document || next === null) {
    throw new Error('Invalid emoji mute document');
  }
  const preference = documentPreference(document);

  // An older list must not turn the feature on or off after a newer list.
  // Its item shape does not matter, and it must not fail the newer sync.
  if (appliedRevision !== null && compareRevision(next, appliedRevision) < 0) {
    return mutes;
  }

  if (minRevision !== null && minRevision !== undefined && compareRevision(next, String(minRevision)) < 0) {
    return mutes;
  }

  // A newer stream revision might arrive after the request was sent. A
  // response below that revision is never an authoritative document.
  if (observedRevision !== null && compareRevision(next, observedRevision) < 0) {
    return mutes;
  }

  // Reject the whole document before any snapshot field changes. An empty
  // list is valid. detail may be absent or say the emoji is unavailable.
  if (!presentDocument(document)) {
    throw new Error('Invalid emoji mute document');
  }

  // Preference GET, PATCH, and this list share preference_revision. A list
  // from before that field existed has no stamp and is ordered by the
  // collection revision alone. An older stamp must not change the snapshot.
  if (preferenceRevisionStale(document.preference_revision)) {
    return mutes;
  }

  if (preference === false) {
    // A preference read that started after this list owns the outcome.
    // Adopting this snapshot would also invalidate that newer read.
    if (preferenceGeneration !== preferenceReadGeneration) {
      return mutes;
    }

    applyEmojiMuteDisabledDocument(document.explicit === true, { keepPreferenceGeneration: true });
    appliedRevision = next;

    if (observedRevision === null || compareRevision(next, observedRevision) >= 0) {
      observedRevision = next;
    }

    notePreferenceRevision(document.preference_revision);
    notifyEmojiMuteDocument();
    return mutes;
  }

  if (preference === true && currentEmojiMuteBoot().availability !== 'enabled') {
    noteEmojiMuteEnabledLocally();
  }

  appliedRevision = next;
  mutes = document.emoji_mutes;
  notePreferenceRevision(document.preference_revision);

  if (observedRevision === null || compareRevision(appliedRevision, observedRevision) >= 0) {
    observedRevision = appliedRevision;
    settled = true;
    snapshotEstablished = true;
    enabledRulesAdopted = currentEmojiMuteBoot().availability === 'enabled';
    setProjectionEffects(preference !== false);
    authorizationFailure = null;
    adoptionSerial += 1;
  }

  notifyEmojiMuteDocument();
  return mutes;
}

export function loadEmojiMutes(options = {}) {
  if (rulesFetchSkipped()) {
    const changed = !settled || appliedRevision === null;
    settled = true;
    appliedRevision = appliedRevision || '0';
    if (emojiMuteBypassEnabled() || temporaryIgnore || currentEmojiMuteBoot().availability === 'disabled') {
      mutes = [];
    }

    if (currentEmojiMuteBoot().availability === 'disabled') {
      snapshotEstablished = true;
    }

    if (changed) {
      notifyEmojiMuteDocument();
    }

    return Promise.resolve(mutes);
  }

  if (!viewerIsSignedIn()) {
    const changed = !settled || appliedRevision === null;
    settled = true;
    appliedRevision = appliedRevision || '0';

    if (changed) {
      notifyEmojiMuteDocument();
    }

    return Promise.resolve(mutes);
  }

  if (request && !options.force) {
    return request;
  }

  const headers = {};

  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  const version = ++requestVersion;
  const session = sessionVersion;
  const preferenceGeneration = preferenceReadGeneration;
  const pending = api().get('/api/v1/fedibird/emoji_mutes', { headers, timeout: EMOJI_MUTES_GET_TIMEOUT_MS }).then(response => {
    // Force refresh, session reset, or another user's request superseded us.
    // The old promise may finish, but it must not mutate the module document.
    if (session !== sessionVersion || version !== requestVersion) {
      pending.superseded = true;
      return mutes;
    }

    if (options.strict && appliedRevision !== null &&
        (!response.data || !REVISION.test(String(response.data.revision)) ||
         compareRevision(String(response.data.revision), appliedRevision) < 0)) {
      throw new Error('Emoji mute revision did not reach the verified version');
    }

    return adopt(response.data, options.minRevision, preferenceGeneration);
  }).finally(() => {
    if (request === pending) {
      request = null;

      if (!enabledRulesAdopted) {
        enabledRulesFetchOwned = false;
      }
    }
  });

  request = pending;
  return pending;
}

export function noteEmojiMutesChanged(payload) {
  if (preferenceConfirming || rulesFetchSkipped()) {
    return Promise.resolve(mutes);
  }

  const next = decimalRevision(payload && payload.revision);

  if (next === null) {
    return Promise.resolve(mutes);
  }

  let changed = false;

  if (observedRevision === null || compareRevision(next, observedRevision) > 0) {
    observedRevision = next;
    settled = false;
    changed = true;
  }

  const onRulesUnadopted = currentEmojiMuteBoot().availability === 'enabled' && !enabledRulesAdopted;

  if (appliedRevision !== null && compareRevision(appliedRevision, observedRevision) >= 0 && !onRulesUnadopted) {
    if (!settled) {
      changed = true;
    }

    settled = true;

    if (changed) {
      notifyEmojiMuteDocument();
    }

    return Promise.resolve(mutes);
  }

  // A duplicate notice for the revision already being fetched must not
  // replace that request. A newer revision still starts its own GET.
  if (!changed && request) {
    return request;
  }

  if (changed) {
    notifyEmojiMuteDocument();
  }

  return loadEmojiMutes({ force: true, minRevision: observedRevision });
}

export function resetEmojiMuteStoreForTests() {
  viewerSignedInOverride = null;
  temporaryIgnore = false;
  preferenceReadGeneration = 0;
  appliedPreferenceRevision = '0';
  resetEmojiMuteBootForTests();
  resetEmojiMuteSession();
  notificationFetchEpoch = 0;
}

let preferenceReadGeneration = 0;
let appliedPreferenceRevision = '0';

export function emojiMuteRequestVersion() {
  return requestVersion;
}

export function emojiMutePreferenceGeneration() {
  return preferenceReadGeneration;
}

export function beginEmojiMutePreferenceRead() {
  preferenceReadGeneration += 1;
  return preferenceReadGeneration;
}

export function emojiMutePreferenceReadCurrent(generation) {
  return generation === preferenceReadGeneration;
}

export function preferenceRevisionStale(revision) {
  if (revision === undefined || revision === null || revision === '') {
    return false;
  }

  const next = decimalRevision(revision);

  if (next === null) {
    return true;
  }

  return compareRevision(next, appliedPreferenceRevision) < 0;
}

export function notePreferenceRevision(revision) {
  if (revision === undefined || revision === null || revision === '') {
    return;
  }

  const next = decimalRevision(revision);

  if (next === null) {
    return;
  }

  if (compareRevision(next, appliedPreferenceRevision) > 0) {
    appliedPreferenceRevision = next;
  }
}

export function emojiMutePreferenceReadable(data) {
  if (!data || (data.enabled !== true && data.enabled !== false)) {
    return false;
  }

  if (data.preference_revision !== undefined && data.preference_revision !== null && data.preference_revision !== '' && decimalRevision(data.preference_revision) === null) {
    return false;
  }

  if (data.emoji_mute_enabled !== undefined && data.emoji_mute_enabled !== true && data.emoji_mute_enabled !== false) {
    return false;
  }

  if ((data.emoji_mute_enabled === true || data.emoji_mute_enabled === false) && data.emoji_mute_enabled !== data.enabled) {
    return false;
  }

  if (data.explicit !== undefined && data.explicit !== true && data.explicit !== false) {
    return false;
  }

  return true;
}

export function emojiMutePreferenceAcceptable(data) {
  return emojiMutePreferenceReadable(data) && data.explicit === true;
}

function applySavedPreference(data) {
  notePreferenceRevision(data.preference_revision);

  if (data.enabled === false) {
    applyEmojiMuteDisabledDocument(true);
  } else if (!(currentEmojiMuteBoot().availability === 'enabled' && emojiMuteDocumentReady())) {
    beginEmojiMuteEnabledFetch();
  }

  return { ...data, applied: true };
}

function preferenceNotSavedError() {
  const error = new Error('Emoji mute preference was not saved');
  error.preferenceNotSaved = true;
  return error;
}

function preferenceUnconfirmedError() {
  const error = new Error('Emoji mute preference response could not be confirmed');
  error.preferenceUnconfirmed = true;
  return error;
}

function preferenceResponseLost(error) {
  if (error && error.preferenceNotSaved) {
    return false;
  }

  if (error && error.preferenceUnconfirmed) {
    return true;
  }

  const code = error && error.response && error.response.data && Array.isArray(error.response.data.errors)
    ? error.response.data.errors[0] && error.response.data.errors[0].code
    : null;

  if (code === 'not_saved') {
    return true;
  }

  return !error || !error.response;
}

export function loadEmojiMutePreference() {
  const headers = {};

  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  return api().get('/api/v1/fedibird/emoji_mute_preference', { headers, timeout: EMOJI_MUTE_PREFERENCE_TIMEOUT_MS }).then(response => (
    response && response.data
  ));
}

function confirmSavedPreference(generation) {
  return loadEmojiMutePreference().then(data => {
    if (!emojiMutePreferenceAcceptable(data)) {
      throw preferenceNotSavedError();
    }

    if (!emojiMutePreferenceReadCurrent(generation) || preferenceRevisionStale(data.preference_revision)) {
      return { ...data, applied: false };
    }

    return applySavedPreference(data);
  });
}

export function saveEmojiMuteEnabled(enabled) {
  const headers = { 'Content-Type': 'application/json' };
  const generation = preferenceReadGeneration;

  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  return api().patch('/api/v1/fedibird/emoji_mute_preference', { enabled }, { headers, timeout: EMOJI_MUTE_PREFERENCE_TIMEOUT_MS }).then(response => {
    const data = response && response.data;

    if (!emojiMutePreferenceAcceptable(data)) {
      throw preferenceUnconfirmedError();
    }

    if (!emojiMutePreferenceReadCurrent(generation) || preferenceRevisionStale(data.preference_revision)) {
      return confirmSavedPreference(generation);
    }

    return applySavedPreference(data);
  }).catch(error => {
    if (!preferenceResponseLost(error)) {
      throw error;
    }

    return confirmSavedPreference(generation);
  });
}

export function installEmojiMutesForTests(document) {
  // No pending request from another fixture may overwrite this document.
  releaseEmojiMutePreferenceConfirmation();
  requestVersion += 1;
  sessionVersion += 1;
  appliedRevision = String(document.revision);
  observedRevision = appliedRevision;
  mutes = document.emoji_mutes || [];
  request = null;
  settled = true;
  snapshotEstablished = true;
  enabledRulesAdopted = currentEmojiMuteBoot().availability === 'enabled';
  setProjectionEffects(currentEmojiMuteBoot().availability !== 'disabled');
  authorizationFailure = null;
  notifyEmojiMuteDocument();
}

bindEmojiMuteFetchGeneration(() => projectionGeneration);
