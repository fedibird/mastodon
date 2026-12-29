import { browserAsset } from 'mastodon/web_ui_assets';
import { autoPlayEmoji } from '../../initial_state';
import unicodeMapping from './emoji_unicode_mapping_light';
import { assetHost } from 'mastodon/utils/config';
import Trie from 'substring-trie';
import { List as ImmutableList } from 'immutable';
import { uniqCompact } from 'mastodon/utils/uniq';

const { toHiragana } = require('@koozaki/romaji-conv');

const trie = new Trie(Object.keys(unicodeMapping));

// Convert to file names from emojis. (For different variation selector emojis)
const emojiFilenames = (emojis) => {
  return emojis.map(v => unicodeMapping[v].filename);
};

// Emoji requiring extra borders depending on theme
const darkEmoji = emojiFilenames(['🎱', '🐜', '⚫', '🖤', '⬛', '◼️', '◾', '◼️', '✒️', '▪️', '💣', '🎳', '📷', '📸', '♣️', '🕶️', '✴️', '🔌', '💂‍♀️', '📽️', '🍳', '🦍', '💂', '🔪', '🕳️', '🕹️', '🕋', '🖊️', '🖋️', '💂‍♂️', '🎤', '🎓', '🎥', '🎼', '♠️', '🎩', '🦃', '📼', '📹', '🎮', '🐃', '🏴', '🐞', '🕺', '📱', '📲', '🚲', '🪮', '🐦‍⬛']);
const lightEmoji = emojiFilenames(['👽', '⚾', '🐔', '☁️', '💨', '🕊️', '👀', '🍥', '👻', '🐐', '❕', '❔', '⛸️', '🌩️', '🔊', '🔇', '📃', '🌧️', '🐏', '🍚', '🍙', '🐓', '🐑', '💀', '☠️', '🌨️', '🔉', '🔈', '💬', '💭', '🏐', '🏳️', '⚪', '⬜', '◽', '◻️', '▫️', '🪽', '🪿']);

const emojiFilename = (filename) => {
  const borderedEmoji = (document.body && document.body.classList.contains('theme-mastodon-light')) ? lightEmoji : darkEmoji;
  return borderedEmoji.includes(filename) ? (filename + '_border') : filename;
};

const emojifyTextNode = (node, customEmojis, domain, options) => {
  const VS15 = 0xFE0E;
  const VS16 = 0xFE0F;

  let str = node.textContent;

  const fragment = new DocumentFragment();
  let i = 0;

  for (;;) {
    let unicode_emoji;

    // Skip to the next potential emoji to replace (either custom emoji or custom emoji :shortcode:
    if (customEmojis === null) {
      while (i < str.length && !(unicode_emoji = trie.search(str.slice(i)))) {
        i += str.codePointAt(i) < 65536 ? 1 : 2;
      }
    } else {
      while (i < str.length && str[i] !== ':' && !(unicode_emoji = trie.search(str.slice(i)))) {
        i += str.codePointAt(i) < 65536 ? 1 : 2;
      }
    }

    // We reached the end of the string, nothing to replace
    if (i === str.length) {
      break;
    }

    let rend, replacement = '';
    if (str[i] === ':') {
      rend = str.indexOf(':', i + 1) + 1;

      // no matching ending ':', skip
      if (!rend) {
        i++;
        continue;
      }

      // Custom emoji shortcodes may be adjacent to other text or other shortcodes.
      // Keep the editable value canonical; display transports add U+200B where
      // Mastodon-compatible consumers need an explicit boundary.
      const shortcode = str.slice(i, rend);
      const custom_emoji = customEmojis[shortcode];

      // not a recognized shortcode, skip
      if (!custom_emoji) {
        i++;
        continue;
      }

      // now got a replacee as ':shortcode:'
      // if you want additional emoji handler, add statements below which set replacement and return true.
      const filename = browserAsset(autoPlayEmoji ? custom_emoji.url : custom_emoji.static_url);

      if (!filename) {
        i++;
        continue;
      }
      const striped_shortcode = shortcode.slice(1, -1);
      const alt = shortcode;
      const title = custom_emoji.alternate_name ?? striped_shortcode;

      replacement = document.createElement('img');
      replacement.setAttribute('draggable', 'false');
      replacement.setAttribute('class', 'emojione custom-emoji');
      replacement.setAttribute('alt', alt);
      replacement.setAttribute('title', title);
      replacement.setAttribute('src', filename);
      replacement.setAttribute('data-shortcode', striped_shortcode);
      replacement.setAttribute('data-original', browserAsset(custom_emoji.url) || filename);
      replacement.setAttribute('data-static', browserAsset(custom_emoji.static_url) || filename);

      // Local mute identity is the row id at the moment this HTML is built.
      // A later row that reuses the shortcode must not be read back from the
      // current emoji list. Remote images keep domain + shortcode only; their
      // cache id is not an identity.
      //
      // Status and account HTML keep the author domain passed into emojify.
      // Polls and announcements pass identity: 'row' because each REST emoji
      // row's domain is itself the remote mute identity (null means local).
      const rowDomain = custom_emoji.domain === null || custom_emoji.domain === undefined || custom_emoji.domain === ''
        ? ''
        : String(custom_emoji.domain);
      const useRowIdentity = options && options.identity === 'row';
      const writtenDomain = useRowIdentity ? rowDomain : domain;
      const localEmoji = useRowIdentity ? writtenDomain === '' : (rowDomain === '' && !domain);
      const emojiId = custom_emoji.id;

      replacement.setAttribute('data-domain', writtenDomain || '');

      if (localEmoji && emojiId !== null && emojiId !== undefined && emojiId !== '') {
        replacement.setAttribute('data-emoji-id', String(emojiId));
      }
    } else { // start of an unicode emoji
      rend = i + unicode_emoji.length;

      // If the matched character was followed by VS15 (for selecting text presentation), skip it.
      if (str.codePointAt(rend - 1) !== VS16 && str.codePointAt(rend) === VS15) {
        i = rend + 1;
        continue;
      }

      const { filename, shortCode } = unicodeMapping[unicode_emoji];
      const title = shortCode ? `:${shortCode}:` : '';

      const isSystemTheme = !!document.body?.classList.contains('theme-system');

      const theme = (isSystemTheme || document.body?.classList.contains('theme-mastodon-light')) ? 'light' : 'dark';

      const imageFilename = emojiFilename(filename, theme);

      const img = document.createElement('img');
      img.setAttribute('draggable', 'false');
      img.setAttribute('class', 'emojione');
      img.setAttribute('alt', unicode_emoji);
      img.setAttribute('title', title);
      img.setAttribute('src', `${assetHost}/emoji/${imageFilename}.svg`);

      if (isSystemTheme && imageFilename !== emojiFilename(filename, 'dark')) {
        replacement = document.createElement('picture');

        const source = document.createElement('source');
        source.setAttribute('media', '(prefers-color-scheme: dark)');
        source.setAttribute('srcset', `${assetHost}/emoji/${emojiFilename(filename, 'dark')}.svg`);
        replacement.appendChild(source);
        replacement.appendChild(img);
      } else {
        replacement = img;
      }
    }

    fragment.append(document.createTextNode(str.slice(0, i)));
    fragment.append(replacement);
    str = str.slice(rend);
    i = 0;
  }

  fragment.append(document.createTextNode(str));
  node.parentElement.replaceChild(fragment, node);
};

const emojifyNode = (node, customEmojis, domain, options) => {
  for (const child of Array.from(node.childNodes)) {
    switch(child.nodeType) {
    case Node.TEXT_NODE:
      emojifyTextNode(child, customEmojis, domain, options);
      break;
    case Node.ELEMENT_NODE:
      if (!child.classList.contains('invisible'))
        emojifyNode(child, customEmojis, domain, options);
      break;
    }
  }
};

const emojify = (str, customEmojis = {}, domain = '', options = {}) => {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = str;

  if (!Object.keys(customEmojis).length)
    customEmojis = null;

  emojifyNode(wrapper, customEmojis, domain, options);

  return wrapper.innerHTML;
};

export default emojify;

export const buildCustomEmojiMap = customEmojis => customEmojis.reduce((map, emoji) => {
  map[`:${emoji.get('shortcode')}:`] = emoji.toJS();
  return map;
}, {});

export const buildCustomEmojis = (customEmojis) => {
  const emojis = [];

  customEmojis.forEach(emoji => {
    const shortcode = emoji.get('shortcode');
    const url       = autoPlayEmoji ? emoji.get('url') : emoji.get('static_url');
    const name      = shortcode.replace(':', '');
    const aliases   = emoji.get('aliases', null) ?? ImmutableList();
    const ruby      = emoji.get('ruby') ?? toHiragana(name);
    const category  = emoji.get('category');
    const keywords  = uniqCompact([name, ruby, category, ...aliases.toArray()]);
    const databaseId = emoji.get('id');
    const domain = emoji.get('domain');
    // Nimble's id stays the shortcode. Mute identity is a separate field so a
    // reused shortcode is not treated as the same emoji.
    const built = {
      id: name,
      name,
      short_names: [name],
      text: '',
      emoticons: [],
      keywords: keywords,
      imageUrl: url,
      custom: true,
      customCategory: category,
    };

    if (databaseId !== null && databaseId !== undefined && databaseId !== '') {
      built.custom_emoji_id = String(databaseId);
    }

    if (typeof domain === 'string' && domain !== '') {
      built.domain = domain;
    }

    emojis.push(built);
  });

  return emojis;
};

export const categoriesFromEmojis = customEmojis => customEmojis.reduce((set, emoji) => set.add(emoji.get('category') ? `custom-${emoji.get('category')}` : 'custom'), new Set(['custom']));
