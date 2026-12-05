// The generation is read from the mute store without importing it. The store
// imports the API client, and the client stamps responses.
let readGeneration = () => 0;

export function bindEmojiMuteFetchGeneration(reader) {
  readGeneration = typeof reader === 'function' ? reader : (() => 0);
}

export function currentEmojiMuteFetchGeneration() {
  return readGeneration();
}

const looksLikeStatus = value => !!(
  value && typeof value === 'object' && !Array.isArray(value) && (
    Object.prototype.hasOwnProperty.call(value, 'content') ||
    Object.prototype.hasOwnProperty.call(value, 'emoji_reactions') ||
    Object.prototype.hasOwnProperty.call(value, 'reblog') ||
    Object.prototype.hasOwnProperty.call(value, 'emoji_mutes_revision')
  )
);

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

  if (looksLikeStatus(data)) {
    data.emoji_mute_fetch_generation = generation;

    if (data.reblog) {
      stampEmojiMuteFetchPayload(data.reblog, generation);
    }

    if (data.quote) {
      stampEmojiMuteFetchPayload(data.quote, generation);
    }

    return data;
  }

  ['ancestors', 'descendants', 'references', 'statuses', 'referenced_statuses'].forEach(key => {
    if (Array.isArray(data[key])) {
      stampEmojiMuteFetchPayload(data[key], generation);
    }
  });

  if (data.status && typeof data.status === 'object') {
    stampEmojiMuteFetchPayload(data.status, generation);
  }

  return data;
}
