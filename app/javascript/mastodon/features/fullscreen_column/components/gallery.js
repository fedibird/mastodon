import React, { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import PropTypes from 'prop-types';
import { List } from 'immutable';
import { injectIntl } from 'react-intl';
import Icon from 'mastodon/components/icon';
import { mediaAspectRatio } from 'mastodon/utils/media_display';
import { isTopOverlayLayer, registerOverlayLayer } from 'mastodon/utils/overlay_layers';
import { BrowseContext, messages, PostAlt } from './browse_controls';

const widths = { small: 146, medium: 216, large: 326, max: 768 };
const readerWidths = { small: 420, medium: 560, large: 720, max: 920 };

export const thumbnailRatio = (aspect, original) => original ? Math.max(0.5, Math.min(2.4, aspect || 1)) : 1;

// The sequence excludes hidden, filtered and unacknowledged media. Never
// navigate based on the unfiltered status store or retain a stale attachment.
export function galleryRows (children, sequence) {
  const account = new Map();
  if (!sequence.positions) sequence.media.forEach((item, index) => account.set(item, index));

  return React.Children.toArray(children).map(child => {
    const tile = child.props.attachment ? child : child.props.children;
    const props = tile && tile.props;
    let index;
    if (props && props.attachment) {
      index = account.get(props.attachment);
    } else if (props && sequence.positions && (!(props.warningTitles?.length || props.warningTitles?.size) || props.mediaFilterRevealed)) {
      index = sequence.positions[props.mediaRowKey];
    }
    const item = Number.isInteger(index) ? sequence.media.get(index) : null;

    return { child, tile, item, rowKey: item && (props.mediaRowKey || item.get('id')), id: item && item.get('id'), statusId: item && sequence.statusIds.get(index) };
  });
}

const GalleryCell = ({ row, mode, original, active, onSelect }) => {
  const { child, tile, item, id } = row;
  const read = mode === 'read';
  const aspect = item && mediaAspectRatio(item);
  const ratio = thumbnailRatio(aspect, original);
  const style = { '--tile-ratio': ratio };
  let contents = child;
  if (tile && (tile.props?.mediaRowKey || tile.props?.attachment)) {
    const props = { fullscreenTile: true, fullscreenReader: read };
    if (read) props[tile === child ? 'shape' : 'mediaShape'] = 'original';
    const clone = React.cloneElement(tile, props);
    contents = child === tile ? clone : React.cloneElement(child, {}, clone);
  }

  function select(event) {
    if (!item || read || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey ||
        !event.target.closest('.timeline-media-tile__open')) return;

    event.preventDefault();
    event.stopPropagation();
    onSelect(mode === 'grid' && aspect && aspect < 0.8 ? 'read' : 'preview', row.rowKey);
  }

  return (
    <div className='fullscreen-gallery__cell' style={style} data-attachment={id} data-media-row={row.rowKey} aria-current={active || undefined} onClickCapture={select} role='presentation'>
      {contents}
    </div>
  );
};

GalleryCell.propTypes = {
  row: PropTypes.object.isRequired,
  mode: PropTypes.string,
  original: PropTypes.bool,
  active: PropTypes.bool,
  onSelect: PropTypes.func,
};

const FullscreenGallery = ({ children, shape, size, sequence, intl }) => {
  const { presentation, onBrowse } = useContext(BrowseContext);
  const mode = presentation.get('browseMode', 'grid');
  const requested = presentation.get('selectedMedia');
  const rows = galleryRows(children, sequence);
  const photos = rows.filter(row => !!row.id);
  // Boosts can repeat an attachment. Other layouts enter with only its ID.
  const selected = photos.find(row => row.rowKey === requested) || photos.find(row => row.id === requested);
  const position = photos.indexOf(selected);
  const current = photos[position < 0 ? 0 : position];
  const preview = mode === 'preview' && !!current;
  const read = mode === 'read';
  const [expanded, setExpanded] = useState(false);
  const root = useRef(null);
  const previous = useRef(null);
  const label = intl.formatMessage;
  const style = {
    '--thumb-width': (preview ? 100 : widths[size]) + 'px',
    '--reader-width': readerWidths[presentation.get('readerSize', 'medium')] + 'px',
  };
  function toggle() {
    setExpanded(value => !value);
  }
  const move = step => {
    if (!current) return;
    let index = Math.max(0, position);
    if (read) {
      const scroller = root.current.closest('.scrollable');
      const top = scroller.getBoundingClientRect().top + 48;
      const visible = Array.from(root.current.querySelectorAll('[data-attachment]')).find(cell => cell.getBoundingClientRect().bottom > top);
      if (visible) index = photos.findIndex(row => row.rowKey === visible.dataset.mediaRow);
    }

    const target = photos[index + step];
    if (!target) return;
    if (read && target.rowKey === requested) {
      const cells = root.current.querySelectorAll('[data-attachment]');
      cells[index + step]?.scrollIntoView({ block: 'start' });
    } else {
      onBrowse(mode, target.rowKey);
    }
  };
  function prev() {
    move(-1);
  }
  function next() {
    move(1);
  }

  useLayoutEffect(() => {
    if (!preview) setExpanded(false);
    const scroller = root.current.closest('.scrollable');
    if (!scroller) return;
    const from = previous.current;
    previous.current = { mode, requested };
    if (!requested || (from && from.mode === mode && from.requested === requested)) return;
    const node = Array.from(root.current.querySelectorAll('[data-attachment]')).find(cell => cell.dataset.mediaRow === selected?.rowKey);
    if (!node) return;

    const frame = scroller.getBoundingClientRect();
    const bounds = node.getBoundingClientRect();
    if (read || bounds.top < frame.top || bounds.bottom > frame.bottom) {
      scroller.scrollTop += bounds.top - frame.top - 8;
    }
    if (from && from.mode !== mode) {
      const focus = preview ? root.current.querySelector('.fullscreen-gallery__image') : node.querySelector('.timeline-media-tile__open');
      focus?.focus({ preventScroll: true });
    }
  }, [mode, requested, preview, photos.length, selected?.rowKey]);

  useEffect(() => {
    if (!preview || !expanded) return undefined;
    return registerOverlayLayer({ id: 'fullscreen-photo', priority: 30, onEscape: () => setExpanded(false) });
  }, [expanded, preview]);

  useEffect(() => {
    if ((!preview && !read) || root.current.closest('[inert]')) return undefined;
    const handleKey = event => {
      if (root.current.closest('[inert]') || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey ||
          !isTopOverlayLayer(expanded ? 'fullscreen-photo' : 'fullscreen-column') ||
          event.target.closest?.('textarea, input, select, [contenteditable=true]')) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        move(event.key === 'ArrowLeft' ? -1 : 1);
      } else if (read && event.code === 'Space' && !event.target.closest?.('button:not(.timeline-media-tile__open)')) {
        event.preventDefault();
        const scroller = root.current.closest('.scrollable');
        scroller.scrollBy(0, scroller.clientHeight * (event.shiftKey ? -0.85 : 0.85));
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  });

  const url = current && (current.item.get('type') === 'image' && current.item.get('url') || current.item.get('preview_url'));
  const count = photos.length;
  const index = Math.max(0, position);
  return (
    <div className={'fullscreen-gallery fullscreen-gallery--' + mode} ref={root} style={style} data-gallery-near-end={preview && count - index <= 5 ? 'true' : undefined} data-size={size} data-shape={shape}>
      {read && current && (
        <div className='fullscreen-gallery__reader-nav'>
          <button type='button' className='fullscreen-column__choice' onClick={prev} aria-label={label(messages.previous)}><Icon id='chevron-up' /></button>
          <button type='button' className='fullscreen-column__choice' onClick={next} aria-label={label(messages.next)}><Icon id='chevron-down' /></button>
        </div>
      )}
      {preview && (
        <section className={'fullscreen-gallery__preview' + (expanded ? ' fullscreen-gallery__preview--expanded' : '')} aria-label={label(messages.preview)}>
          <div className='fullscreen-gallery__stage'>
            <button type='button' onClick={prev} disabled={index === 0} aria-label={label(messages.previous)}><Icon id='chevron-left' /></button>
            <button type='button' className='fullscreen-gallery__image' aria-pressed={expanded} onClick={toggle} aria-label={label(messages.enlarge)}>
              {url && <img src={url} alt='' />}
            </button>
            <button type='button' onClick={next} disabled={index + 1 >= count} aria-label={label(messages.next)}><Icon id='chevron-right' /></button>
          </div>
          <div className='fullscreen-gallery__caption' aria-live='polite'>
            <span>{label(messages.position, { index: index + 1, count })}</span>
            <PostAlt id={current.statusId} rowKey={current.rowKey} media={List([current.item])} allowReader />
          </div>
        </section>
      )}
      <div className='fullscreen-gallery__tiles'>
        {rows.map(row => (
          <GalleryCell key={row.child.key} row={row} mode={mode} original={shape === 'original'} active={preview && current === row} onSelect={onBrowse} />
        ))}
      </div>
    </div>
  );
};

FullscreenGallery.propTypes = {
  children: PropTypes.node,
  intl: PropTypes.object.isRequired,
  shape: PropTypes.string,
  size: PropTypes.string,
  sequence: PropTypes.object.isRequired,
};

export default injectIntl(FullscreenGallery);
