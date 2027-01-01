import React, { createContext, useContext, useReducer, useRef } from 'react';
import PropTypes from 'prop-types';
import { defineMessages, injectIntl } from 'react-intl';
import { me } from 'mastodon/initial_state';
import Icon from 'mastodon/components/icon';
import { EmojiMutedPlain } from 'mastodon/components/emoji_muted_html';
import { mediaAspectRatio } from 'mastodon/utils/media_display';
import { FULLSCREEN_SCALES, FULLSCREEN_SCALE_OPTIONS } from 'mastodon/utils/fullscreen_column';
import { claimEscape } from 'mastodon/utils/overlay_layers';

export const BrowseContext = createContext(null);


export const messages = defineMessages({
  grid: { id: 'fullscreen_column.grid', defaultMessage: 'Grid' },
  preview: { id: 'fullscreen_column.preview', defaultMessage: 'Preview' },
  read: { id: 'fullscreen_column.read', defaultMessage: 'Read vertically' },
  ratio: { id: 'fullscreen_column.ratio', defaultMessage: 'Original ratio' },
  square: { id: 'fullscreen_column.square', defaultMessage: 'Square' },
  normal: { id: 'fullscreen_column.normal_visibility', defaultMessage: 'Normal' },
  show: { id: 'fullscreen_column.show_all', defaultMessage: 'Show all' },
  hide: { id: 'fullscreen_column.hide_all', defaultMessage: 'Hide all media' },
  visibility: { id: 'fullscreen_column.visibility', defaultMessage: 'Sensitive media' },
  more: { id: 'fullscreen_column.more', defaultMessage: 'More display options' },
  showAlt: { id: 'fullscreen_column.show_alt', defaultMessage: 'Show all image descriptions' },
  hideAlt: { id: 'fullscreen_column.hide_alt', defaultMessage: 'Hide all image descriptions' },
  postAlt: { id: 'fullscreen_column.post_alt', defaultMessage: 'Image descriptions for this post' },
  previous: { id: 'fullscreen_column.previous', defaultMessage: 'Previous image' },
  next: { id: 'fullscreen_column.next', defaultMessage: 'Next image' },
  enlarge: { id: 'fullscreen_column.enlarge', defaultMessage: 'Enlarge image' },
  smaller: { id: 'fullscreen_column.smaller', defaultMessage: 'Smaller' },
  larger: { id: 'fullscreen_column.larger', defaultMessage: 'Larger' },
  position: { id: 'fullscreen_column.position', defaultMessage: '{index} of {count} loaded images' },
});

// A global command replaces every exception, including overrides on offscreen
// posts. A local command never changes the default for incoming posts.
export function altReducer (state, { id }) {
  if (id === undefined) return { all: !state.all, exceptions: new Set() };

  const exceptions = new Set(state.exceptions);
  if (exceptions.has(id)) exceptions.delete(id);
  else exceptions.add(id);

  return { ...state, exceptions };
}

export const altExpanded = (state, id) => state.all !== state.exceptions.has(id);

const altKey = () => 'fedibird:fullscreen:alt:' + me;

function initialAlt () {
  let all = false;
  try {
    all = !!me && window.localStorage.getItem(altKey()) === '1';
  } catch {
    // Storage can be disabled. This view still owns a session preference.
  }
  return { all, exceptions: new Set() };
}

export const BrowseProvider = ({ children, presentation, onBrowse, playbackActive = true, strictSelection = false }) => {
  const [alt, toggle] = useReducer(altReducer, null, initialAlt);
  const toggleAll = () => {
    toggle({});
    try {
      if (me) window.localStorage.setItem(altKey(), alt.all ? '0' : '1');
    } catch {
      // Keep the in-memory preference.
    }
  };

  return (
    <BrowseContext.Provider value={{ alt, toggle, toggleAll, presentation, onBrowse, playbackActive, strictSelection }}>
      {children}
    </BrowseContext.Provider>
  );
};

BrowseProvider.propTypes = {
  children: PropTypes.node,
  presentation: PropTypes.object.isRequired,
  onBrowse: PropTypes.func.isRequired,
  playbackActive: PropTypes.bool,
  strictSelection: PropTypes.bool,
};

const PostDescriptions = ({ intl, id, media, rowKey, allowReader }) => {
  const context = useContext(BrowseContext);
  if (!context || !id || !media) return null;

  const described = media.filter(item => item && item.get('description'));
  const tall = allowReader && media.find(item => item && item.get('type') === 'image' && (mediaAspectRatio(item) || 1) < 0.8);
  if (!described.size && !tall) return null;

  const expanded = altExpanded(context.alt, id);
  function stop(event) {
    event.stopPropagation();
  }
  function toggle() {
    context.toggle({ id });
  }
  function read() {
    context.onBrowse('read', rowKey || tall.get('id'));
  }

  return (
    <div className='fullscreen-alt' onClick={stop} role='presentation'>
      {!!described.size && (
        <button type='button' className='fullscreen-column__choice' aria-pressed={expanded} aria-label={intl.formatMessage(messages.postAlt)} onClick={toggle}>
          ALT
        </button>
      )}
      {tall && (
        <button type='button' className='fullscreen-column__choice' onClick={read}>
          <Icon id='align-justify' /> {intl.formatMessage(messages.read)}
        </button>
      )}
      {expanded && described.map(item => (
        <EmojiMutedPlain key={item.get('id')} tag='p' plain={item.get('description')} html='' />
      ))}
    </div>
  );
};

PostDescriptions.propTypes = {
  intl: PropTypes.object.isRequired,
  id: PropTypes.string,
  media: PropTypes.object,
  rowKey: PropTypes.string,
  allowReader: PropTypes.bool,
};

export const PostAlt = injectIntl(PostDescriptions);

export const BrowseControls = ({ intl, onMediaShape, onMediaSize, onMediaVisibility, onReaderSize, onScale }) => {
  const context = useContext(BrowseContext);
  const menu = useRef(null);
  if (!context) return null;

  const { presentation, onBrowse, alt, toggleAll } = context;
  const label = intl.formatMessage;
  const mode = presentation.get('browseMode', 'grid');
  const selected = presentation.get('selectedMedia');
  const media = presentation.get('appearance') === 'media';
  const shape = presentation.get('mediaShape');
  const policy = presentation.get('mediaVisibility');
  const reader = media && mode === 'read';
  const sizeKey = reader ? 'readerSize' : (media && 'mediaSize') || 'scale';
  const sizes = sizeKey === 'scale' ? FULLSCREEN_SCALE_OPTIONS : ['small', 'medium', 'large', 'max'];
  const index = sizes.indexOf(presentation.get(sizeKey));
  const resize = { readerSize: onReaderSize, mediaSize: onMediaSize, scale: onScale }[sizeKey];
  let sizeLabel = Math.round((FULLSCREEN_SCALES[presentation.get('scale')] || 1) * 100) + '%';
  if (media) sizeLabel = label(sizeMessages[index]);
  if (reader) sizeLabel = [420, 560, 720, 920][index] + 'px';
  const change = value => {
    menu.current.open = false;
    onMediaVisibility(value);
  };
  function switchMode(event) {
    onBrowse(event.currentTarget.value, selected);
  }
  function switchShape() {
    onMediaShape(shape === 'original' ? 'square' : 'original');
  }
  function shrink() {
    resize(sizes[index - 1]);
  }
  function grow() {
    resize(sizes[index + 1]);
  }
  function setPolicy(event) {
    change(event.currentTarget.value);
  }
  function blur(event) {
    if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
  }
  function escape(event) {
    if (event.key === 'Escape' && menu.current.open) {
      claimEscape(event);
      menu.current.open = false;
      menu.current.querySelector('summary').focus();
    }
  }

  return (
    <>
      {media && (
        <div className='fullscreen-column__group'>
          {['grid', 'preview', 'read'].map(value => (
            <button type='button' className='fullscreen-column__choice' key={value} aria-pressed={mode === value} value={value} onClick={switchMode}>
              {label(messages[value])}
            </button>
          ))}
        </div>
      )}
      {media && !reader && (
        <button type='button' className='fullscreen-column__choice' aria-pressed={shape === 'original'} onClick={switchShape}>
          {label(shape === 'original' ? messages.ratio : messages.square)}
        </button>
      )}
      {(!media || mode !== 'preview') && (
        <div className='fullscreen-column__group'>
          <button type='button' className='fullscreen-column__choice' aria-label={label(messages.smaller)} disabled={index <= 0} onClick={shrink}>−</button>
          <span className='fullscreen-column__size'>{sizeLabel}</span>
          <button type='button' className='fullscreen-column__choice' aria-label={label(messages.larger)} disabled={index >= 3} onClick={grow}>+</button>
        </div>
      )}
      <button type='button' className='fullscreen-column__choice' aria-pressed={alt.all} title={label(alt.all ? messages.hideAlt : messages.showAlt)} aria-label={label(alt.all ? messages.hideAlt : messages.showAlt)} onClick={toggleAll}>
        <Icon id={alt.all ? 'lock' : 'unlock'} /> ALT
      </button>
      <div className='fullscreen-column__group' role='group' aria-label={label(messages.visibility)}>
        <span className='fullscreen-column__policy'>{label(messages.visibility)}</span>
        <button type='button' className='fullscreen-column__choice' aria-pressed={policy === 'hide_sensitive'} value='hide_sensitive' onClick={setPolicy}><Icon id='eye-slash' /> {label(messages.normal)}</button>
        <button type='button' className='fullscreen-column__choice' aria-pressed={policy === 'show_all'} value='show_all' onClick={setPolicy}><Icon id='eye' /> {label(messages.show)}</button>
        <details ref={menu} onKeyDown={escape} onBlur={blur}>
          <summary className='fullscreen-column__choice' aria-label={label(messages.more)}><Icon id='ellipsis-h' />{policy === 'hide_all' && label(messages.hide)}</summary>
          <button type='button' className='fullscreen-column__hide' value='hide_all' onClick={setPolicy}>{label(messages.hide)}</button>
        </details>
      </div>
    </>
  );
};

const sizeMessages = Object.values(defineMessages({
  small: { id: 'fullscreen_column.scale.small', defaultMessage: 'Small' },
  medium: { id: 'fullscreen_column.scale.medium', defaultMessage: 'Medium' },
  large: { id: 'fullscreen_column.scale.large', defaultMessage: 'Large' },
  max: { id: 'fullscreen_column.scale.max', defaultMessage: 'Maximum' },
}));

BrowseControls.propTypes = {
  intl: PropTypes.object.isRequired,
  onMediaShape: PropTypes.func.isRequired,
  onMediaSize: PropTypes.func.isRequired,
  onMediaVisibility: PropTypes.func.isRequired,
  onReaderSize: PropTypes.func.isRequired,
  onScale: PropTypes.func.isRequired,
};
