import type { ThunkAction } from 'redux-thunk';

import api from '../api';
import type { PreferenceRootState } from '../reducers/user_preferences';
import { connectStream } from '../stream';
import { isPreferenceObject, preferenceDocument } from '../utils/preference_document';
import type { PreferenceDocument } from '../utils/preference_document';

export const USER_PREFERENCES_CONNECTED = 'USER_PREFERENCES_CONNECTED';
export const USER_PREFERENCES_DISCONNECTED = 'USER_PREFERENCES_DISCONNECTED';
export const USER_PREFERENCES_UNSUBSCRIBED = 'USER_PREFERENCES_UNSUBSCRIBED';
export const USER_PREFERENCES_EVENT = 'USER_PREFERENCES_EVENT';
export const USER_PREFERENCES_REFETCH_NEEDED = 'USER_PREFERENCES_REFETCH_NEEDED';
export const USER_PREFERENCES_FETCH_REQUEST = 'USER_PREFERENCES_FETCH_REQUEST';
export const USER_PREFERENCES_FETCH_SUCCESS = 'USER_PREFERENCES_FETCH_SUCCESS';
export const USER_PREFERENCES_FETCH_FAIL = 'USER_PREFERENCES_FETCH_FAIL';
export const USER_PREFERENCES_AUTHORIZATION_BLOCKED = 'USER_PREFERENCES_AUTHORIZATION_BLOCKED';
export const USER_PREFERENCES_DOCUMENT_ACCEPTED = 'USER_PREFERENCES_DOCUMENT_ACCEPTED';

export const PREFERENCES_PATH = '/api/v1/fedibird/preferences';
export const PREFERENCES_STREAM = 'user:preferences';

// SessionActivation#access_token_attributes grants the signed-in WebUI token
// these scopes. Initial state meta carries the token string and not the
// scope list, so the read check uses this known grant. Exact scope names
// only: `read:statuses` does not satisfy `read`.
export const WEB_UI_SESSION_SCOPES = ['read', 'write', 'follow'];

// Canonical decimal text. Leading zeros are rejected so a later length
// comparison cannot treat "09" as greater than "9". "0" stays "0".
const DECIMAL_REVISION = /^(0|[1-9][0-9]*)$/;

export type PreferenceError =
  | { kind: 'invalid_document' | 'network'; status: number | null }
  | { kind: 'authorization'; status: 401 | 403 | null };

export type PreferenceAction =
  | { type: typeof USER_PREFERENCES_CONNECTED }
  | { type: typeof USER_PREFERENCES_DISCONNECTED }
  | { type: typeof USER_PREFERENCES_UNSUBSCRIBED }
  | { type: typeof USER_PREFERENCES_REFETCH_NEEDED }
  | { type: typeof USER_PREFERENCES_EVENT; revision: string }
  | { type: typeof USER_PREFERENCES_FETCH_REQUEST; serial: number }
  | { type: typeof USER_PREFERENCES_FETCH_SUCCESS; serial: number; document: PreferenceDocument }
  | { type: typeof USER_PREFERENCES_DOCUMENT_ACCEPTED; serial: number; document: PreferenceDocument }
  | { type: typeof USER_PREFERENCES_FETCH_FAIL; serial: number; error: PreferenceError }
  | { type: typeof USER_PREFERENCES_AUTHORIZATION_BLOCKED; status: 401 | 403 | null };

type PreferenceThunk<Result> = ThunkAction<Result, PreferenceRootState, undefined, PreferenceAction>;

const quiet = (action: PreferenceAction) => Object.assign({ skipLoading: true, skipAlert: true }, action);

export const isCanonicalDecimalRevision = (value: unknown): value is string => (
  typeof value === 'string' && DECIMAL_REVISION.test(value)
);

export const preferencesReadScopeGranted = (scopes: unknown) => {
  if (!Array.isArray(scopes)) {
    return false;
  }

  return scopes.indexOf('read') !== -1 || scopes.indexOf('read:preferences') !== -1;
};

// SSE and WebSocket both hand the payload through as a JSON string. A numeric
// revision has already lost integer precision inside JSON.parse, so only a
// decimal string is accepted and it is never passed through Number.
export const parsePreferencesChangedPayload = (payload: unknown) => {
  if (typeof payload !== 'string') {
    return null;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }

  if (!isPreferenceObject(parsed)) {
    return null;
  }

  if (parsed.version !== 1) {
    return null;
  }

  if (!isCanonicalDecimalRevision(parsed.revision)) {
    return null;
  }

  if (!Array.isArray(parsed.changed_keys) || !parsed.changed_keys.every(key => typeof key === 'string')) {
    return null;
  }

  return { revision: parsed.revision };
};

const httpStatus = (error: unknown) => {
  if (typeof error !== 'object' || error === null || !('response' in error)) {
    return null;
  }

  const { response } = error;
  const status = typeof response === 'object' && response !== null && 'status' in response ? response.status : null;
  return typeof status === 'number' && Number.isInteger(status) ? status : null;
};

// Other slices must not handle FETCH_SUCCESS themselves. The user_preferences
// reducer accepts or rejects that action first. This publishes the same
// document only when that reducer kept it for this serial.
export function publishAcceptedPreferenceDocument(requestSerial: number, document: PreferenceDocument): PreferenceThunk<boolean> {
  return (dispatch, getState) => {
    const prefs = getState().get('user_preferences');

    if (!prefs || prefs.get('acceptedSerial') !== requestSerial || prefs.get('document') !== document) {
      return false;
    }

    dispatch(quiet({
      type: USER_PREFERENCES_DOCUMENT_ACCEPTED,
      serial: requestSerial,
      document,
    }));

    return true;
  };
}

// GET /api/v1/fedibird/preferences returns { version, preferences } and does
// not include a revision. lastEventRevision is the highest accepted
// preferences_changed revision, not a confirmed revision of the stored
// document. Redis Pub/Sub does not replay, so a missed event is recovered
// only by fetching again when the stream connects or reconnects. One GET is
// in flight for this subscription; a newer connect or event queues a single
// follow-up. Request serials come from the store's issuedSerial, which
// survives unmount, so a remounted subscription cannot reuse a serial still
// belonging to a previous in-flight response.
export function connectUserPreferences(scopes: readonly string[] = WEB_UI_SESSION_SCOPES): PreferenceThunk<() => void> {
  return (dispatch, getState) => {
    if (getState().getIn(['user_preferences', 'authorizationBlocked'])) {
      return () => {};
    }

    const token = getState().getIn(['meta', 'access_token'], '');

    if (!token || !preferencesReadScopeGranted(scopes)) {
      dispatch(quiet({
        type: USER_PREFERENCES_AUTHORIZATION_BLOCKED,
        status: null,
      }));

      return () => {};
    }

    let disposed = false;
    let blocked = false;
    let inFlight = false;
    let followUp = false;

    const fail = (requestSerial: number, error: PreferenceError) => {
      dispatch(quiet({
        type: USER_PREFERENCES_FETCH_FAIL,
        serial: requestSerial,
        error,
      }));
    };

    const currentRequest = (requestSerial: number) => (
      !disposed && getState().getIn(['user_preferences', 'issuedSerial']) === requestSerial
    );

    const fetchDocument = () => {
      if (disposed || blocked) {
        return null;
      }

      if (getState().getIn(['user_preferences', 'authorizationBlocked'])) {
        blocked = true;
        return null;
      }

      if (inFlight) {
        followUp = true;
        dispatch(quiet({ type: USER_PREFERENCES_REFETCH_NEEDED }));
        return null;
      }

      inFlight = true;
      followUp = false;
      const requestSerial = getState().getIn(['user_preferences', 'issuedSerial'], 0) + 1;

      dispatch(quiet({
        type: USER_PREFERENCES_FETCH_REQUEST,
        serial: requestSerial,
      }));

      return api(getState).get<unknown>(PREFERENCES_PATH).then((response) => {
        inFlight = false;

        if (!currentRequest(requestSerial)) {
          return null;
        }

        const document = preferenceDocument(response && response.data);

        const responseStatus = response && Number.isInteger(response.status) ? response.status : null;

        if (!document) {
          fail(requestSerial, { kind: 'invalid_document', status: responseStatus });
        } else {
          dispatch(quiet({
            type: USER_PREFERENCES_FETCH_SUCCESS,
            serial: requestSerial,
            document,
          }));
          dispatch(publishAcceptedPreferenceDocument(requestSerial, document));
        }

        if (!disposed && followUp && !blocked) {
          followUp = false;
          fetchDocument();
        }

        return null;
      }).catch((error: unknown) => {
        inFlight = false;

        if (!currentRequest(requestSerial)) {
          return null;
        }

        const status = httpStatus(error);

        if (status === 401 || status === 403) {
          blocked = true;
          followUp = false;
          fail(requestSerial, { kind: 'authorization', status });
          return null;
        }

        fail(requestSerial, { kind: 'network', status });

        if (!disposed && followUp && !blocked) {
          followUp = false;
          fetchDocument();
        }

        return null;
      });
    };

    const stop = dispatch(connectStream(PREFERENCES_STREAM, {}, () => ({
      onConnect() {
        if (disposed) {
          return;
        }

        dispatch(quiet({ type: USER_PREFERENCES_CONNECTED }));
        fetchDocument();
      },

      onDisconnect() {
        if (disposed) {
          return;
        }

        dispatch(quiet({ type: USER_PREFERENCES_DISCONNECTED }));
      },

      onReceive(data) {
        if (disposed || !data || data.event !== 'preferences_changed') {
          return;
        }

        const event = parsePreferencesChangedPayload(data.payload);

        if (!event) {
          return;
        }

        dispatch(quiet({
          type: USER_PREFERENCES_EVENT,
          revision: event.revision,
        }));
        fetchDocument();
      },
    })));

    return () => {
      if (disposed) {
        return;
      }

      disposed = true;
      followUp = false;
      dispatch(quiet({ type: USER_PREFERENCES_UNSUBSCRIBED }));

      if (typeof stop === 'function') {
        stop();
      }
    };
  };
}
