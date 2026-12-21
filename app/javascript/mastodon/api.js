import { parseWebUIData } from 'mastodon/web_ui_assets';
import { requestUrl, strictWebUI } from 'mastodon/web_ui_origin';
import { checkWebUISession, sessionLocked } from './web_ui_session';
import axios from 'axios';
import LinkHeader from 'http-link-header';
import ready from './ready';
import { currentEmojiMuteFetchGeneration, stampEmojiMuteFetchPayload } from './features/emoji/emoji_mute_fetch_stamp';

export const getLinks = response => {
  const value = response.headers.link;

  if (!value) {
    return { refs: [] };
  }

  if (!strictWebUI) return LinkHeader.parse(value);

  try {
    const links = LinkHeader.parse(value);
    links.refs = links.refs.filter(link => {
      try {
        requestUrl(link.uri);
        return true;
      } catch {
        return false;
      }
    });
    return links;
  } catch {
    return { refs: [] };
  }
};

let csrfHeader = {};

function setCSRFHeader() {
  const csrfToken = document.querySelector('meta[name=csrf-token]');
  if (csrfToken) {
    csrfHeader['X-CSRF-Token'] = csrfToken.content;
  }
}

ready(setCSRFHeader);

export default getState => {
  const client = axios.create({
    headers: Object.assign({}, csrfHeader, getState ? {
      'Authorization': `Bearer ${getState().getIn(['meta', 'access_token'], '')}`,
    } : {}),

    transformResponse: [function (data) {
      try {
        return parseWebUIData(data);
      } catch(Exception) {
        return data;
      }
    }],
  });

  // Status bodies are projected with the effect mode that was current when
  // the request started, including timeline and context reads.
  client.interceptors.request.use(config => {
    if (strictWebUI) {
      if (sessionLocked()) throw new axios.Cancel('Session expired');
      if (config.baseURL) throw new TypeError('Unexpected WebUI API base URL');
      config.url = requestUrl(config.url);
    }

    config.emojiMuteFetchGeneration = currentEmojiMuteFetchGeneration();
    return config;
  });
  client.interceptors.response.use(response => {
    const generation = response && response.config && response.config.emojiMuteFetchGeneration;

    if (generation !== undefined && response.data) {
      stampEmojiMuteFetchPayload(response.data, generation);
    }

    return response;
  }, error => {
    if (strictWebUI && error.response?.status === 401) checkWebUISession();
    return Promise.reject(error);
  });

  return client;
};
