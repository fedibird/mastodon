// The generation is read from the mute store without importing it. The store
// imports the API client, and the client stamps responses.
let readGeneration = () => 0;

export function bindEmojiMuteFetchGeneration(reader) {
  readGeneration = typeof reader === 'function' ? reader : (() => 0);
}

export function currentEmojiMuteFetchGeneration() {
  return readGeneration();
}

// Content alone is not a status. Announcements and other HTML payloads
// also have content, and must not receive a fetch generation.
const looksLikeStatus = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.id === undefined || value.id === null) {
    return false;
  }

  if (Object.prototype.hasOwnProperty.call(value, 'emoji_reactions') ||
      Object.prototype.hasOwnProperty.call(value, 'reblog') ||
      Object.prototype.hasOwnProperty.call(value, 'quote') ||
      Object.prototype.hasOwnProperty.call(value, 'emoji_mutes_revision')) {
    return true;
  }

  return Object.prototype.hasOwnProperty.call(value, 'account') &&
    (Object.prototype.hasOwnProperty.call(value, 'created_at') || Object.prototype.hasOwnProperty.call(value, 'visibility'));
};

// Tag a status payload with the effect-mode generation captured when its
// HTTP request started. Nested boosts and quotes share that request.
export function stampEmojiMuteFetchPayload(data, generation) {
  if (generation === null || generation === undefined || !data || typeof data !== 'object') {
    return data;
  }

  if (Array.isArray(data)) {
    data.forEach(item => stampEmojiMuteFetchPayload(item, generation));
    return data;
  }

  // Compact search returns statuses as { statuses, referenced_statuses }.
  if (data.statuses && typeof data.statuses === 'object' && !Array.isArray(data.statuses)) {
    stampEmojiMuteFetchPayload(data.statuses, generation);
  }

  ['ancestors', 'descendants', 'references', 'statuses', 'referenced_statuses'].forEach(key => {
    if (Array.isArray(data[key])) {
      stampEmojiMuteFetchPayload(data[key], generation);
    }
  });

  if (data.status && typeof data.status === 'object') {
    stampEmojiMuteFetchPayload(data.status, generation);
  }

  if (data.last_status && typeof data.last_status === 'object') {
    stampEmojiMuteFetchPayload(data.last_status, generation);
  }

  if (!looksLikeStatus(data)) {
    return data;
  }

  data.emoji_mute_fetch_generation = generation;

  if (data.reblog) {
    stampEmojiMuteFetchPayload(data.reblog, generation);
  }

  if (data.quote) {
    stampEmojiMuteFetchPayload(data.quote, generation);
  }

  return data;
}
