import React, { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import PropTypes from 'prop-types';
import { List } from 'immutable';
import { injectIntl, FormattedMessage } from 'react-intl';
import { isProgrammaticTopScroll } from 'mastodon/scroll';
import { externalPlayerUrl } from 'mastodon/utils/fullscreen_external_media';
import { EmojiMutedPlain } from 'mastodon/components/emoji_muted_html';
import Icon from 'mastodon/components/icon';
import { mediaAspectRatio } from 'mastodon/utils/media_display';
import { isTopOverlayLayer, registerOverlayLayer } from 'mastodon/utils/overlay_layers';
import { BrowseContext, messages, PostAlt } from './browse_controls';

const widths = { small: 146, medium: 216, large: 326, max: 768 };
const readerWidths = { small: 420, medium: 560, large: 720, max: 920 };

// Keep this breakpoint in sync with fullscreen_column.scss. CSS owns the
// layout; JS only uses it to avoid scrolling the vertical timeline in a strip.
const portraitPreview = () => !!window.matchMedia?.('(max-width: 740px) and (orientation: portrait)')?.matches;
const activePreviewStrip = node => portraitPreview() && node?.closest('.fullscreen-gallery[data-preview-active]');

function keepTileVisible (node, scroller, horizontal) {
  if (!node || !scroller) return;
  const frame = scroller.getBoundingClientRect();
  const bounds = node.getBoundingClientRect();
  if (horizontal) {
    if (bounds.left < frame.left + 4) scroller.scrollLeft += bounds.left - frame.left - 4;
    else if (bounds.right > frame.right - 4) scroller.scrollLeft += bounds.right - frame.right + 4;
  } else if (bounds.top < frame.top || bounds.bottom > frame.bottom) {
    scroller.scrollTop += bounds.top - frame.top - 8;
  }
}

export const thumbnailRatio = (aspect, original) => original ? Math.max(0.5, Math.min(2.4, aspect || 1)) : 1;

// Size by available space and aspect ratio alone. A later arrival must
// never change the widths of the photos already in the row.
export function fittedThumbnailWidth (available, target) {
  const gap = 10; // .fullscreen-gallery__tiles
  const count = Math.floor((available + gap) / (target * 0.92 + gap));
  return count > 1 ? Math.min(target, Math.floor((available + gap) / count) - gap) : target;
}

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
    const external = props?.mediaExternal && sequence.external?.[props.mediaRowKey];
    const allowed = !(props?.warningTitles?.length || props?.warningTitles?.size) || props?.mediaFilterRevealed;
    const item = Number.isInteger(index) ? sequence.media.get(index) : (allowed && external?.item || null);

    return { child, tile, item, rowKey: item && (props.mediaRowKey || item.get('id')), id: item && item.get('id'), statusId: item && (external?.statusId || sequence.statusIds.get(index)) };
  });
}

const GalleryCell = ({ row, mode, original, gridWidth, size, active, order, onSelect }) => {
  const { child, tile, item, id } = row;
  const read = mode === 'read';
  const aspect = item && mediaAspectRatio(item);
  const ratio = thumbnailRatio(aspect, original);
  const style = { '--tile-ratio': ratio, order };
  if (original && gridWidth) {
    style['--thumb-width'] = fittedThumbnailWidth(gridWidth, widths[size] * ratio) / ratio + 'px';
  }
  let contents = child;
  if (tile && (tile.props?.mediaRowKey || tile.props?.attachment)) {
    const props = { fullscreenTile: true, fullscreenReader: read };
    if (read) props[tile === child ? 'shape' : 'mediaShape'] = 'original';
    const clone = React.cloneElement(tile, props);
    contents = child === tile ? clone : React.cloneElement(child, {}, clone);
  }

  function select(event) {
    const external = item?.get('type')?.startsWith('external_');
    if (!item || (read && !external) || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey ||
        !event.target.closest('.timeline-media-tile__open')) return;

    event.preventDefault();
    event.stopPropagation();
    onSelect(!external && mode === 'grid' && aspect && aspect < 0.8 ? 'read' : 'preview', row.rowKey);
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
  gridWidth: PropTypes.number,
  size: PropTypes.string,
  active: PropTypes.bool,
  order: PropTypes.number,
  onSelect: PropTypes.func,
};

// Keep the original grid's line breaks independent of live arrivals. The
// incoming group fills backwards from the boundary, but its DOM, tab order
// and photo sequence all remain newest first. Retain only keys, never tiles.
class GalleryTiles extends React.Component {

  static propTypes = {
    rows: PropTypes.array.isRequired,
    mode: PropTypes.string,
    shape: PropTypes.string,
    size: PropTypes.string,
    requested: PropTypes.string,
    active: PropTypes.object,
    onSelect: PropTypes.func.isRequired,
  };

  state = { base: new Set() };
  root = React.createRef();

  static getDerivedStateFromProps ({ rows }, { base }) {
    const keys = rows.map(row => row.child.key);
    const first = rows.findIndex(row => !row.tile?.props.featured);
    const start = first < 0 ? rows.length : first;
    const boundary = keys.findIndex((key, index) => index >= start && base.has(key));
    const end = boundary < 0 ? start : boundary;
    return { start, end, base: new Set(keys.slice(end)) };
  }

  componentDidMount () {
    if (!window.ResizeObserver) return;
    this.observer = new window.ResizeObserver(([entry]) => {
      const width = Math.floor(entry.contentRect.width);
      if (width !== this.state.width) this.setState({ width });
    });
    this.observer.observe(this.root.current);
  }

  componentWillUnmount () {
    this.observer?.disconnect();
  }

  getSnapshotBeforeUpdate (prev) {
    const { rows, mode, shape, size, requested } = this.props;
    if (prev.mode !== mode || prev.shape !== shape || prev.size !== size || prev.requested !== requested ||
        (prev.rows.length === rows.length && prev.rows[this.state.start]?.child.key === rows[this.state.start]?.child.key)) return null;

    const horizontal = mode === 'preview' && !!activePreviewStrip(this.root.current);
    const scroller = horizontal ? this.root.current : this.root.current.closest('.scrollable');
    if (!scroller || isProgrammaticTopScroll(scroller) || (mode === 'grid' && scroller.scrollTop <= 0) ||
      (horizontal && Math.abs(scroller.scrollLeft) <= 0.5)) return null;

    const frame = scroller.getBoundingClientRect();
    for (const cell of this.root.current.querySelectorAll('.fullscreen-gallery__cell')) {
      const box = cell.getBoundingClientRect();
      if (box.height > 0 && (horizontal ? box.right > frame.left && box.left < frame.right : box.bottom > frame.top && box.top < frame.bottom)) {
        return { scroller, cell, horizontal, position: horizontal ? box.left : box.top };
      }
    }
    return null;
  }

  componentDidUpdate (prevProps, prevState, snapshot) {
    if (!snapshot || !this.root.current.contains(snapshot.cell)) return;
    const box = snapshot.cell.getBoundingClientRect();
    const delta = (snapshot.horizontal ? box.left : box.top) - snapshot.position;
    if (Math.abs(delta) > 0.5) snapshot.scroller[snapshot.horizontal ? 'scrollLeft' : 'scrollTop'] += delta;
  }

  render () {
    const { rows, mode, shape, size, active, onSelect } = this.props;
    const gridWidth = mode === 'grid' && size !== 'max' ? this.state.width : 0;
    const style = gridWidth && shape !== 'original' ? { '--thumb-width': fittedThumbnailWidth(gridWidth, widths[size]) + 'px' } : undefined;
    const { start, end } = this.state;
    const cells = (items, incoming = false) => items.map((row, index) => (
      <GalleryCell key={row.child.key} row={row} mode={mode} gridWidth={gridWidth} size={size} original={shape === 'original'} active={active === row} order={incoming ? -index : undefined} onSelect={onSelect} />
    ));

    return (
      <div className='fullscreen-gallery__groups' ref={this.root} style={style}>
        {start > 0 && <div className='fullscreen-gallery__tiles'>{cells(rows.slice(0, start))}</div>}
        {end > start && <div className='fullscreen-gallery__tiles fullscreen-gallery__tiles--incoming'>{cells(rows.slice(start, end), true)}</div>}
        <div className='fullscreen-gallery__tiles'>{cells(rows.slice(end))}</div>
      </div>
    );
  }

}

// This component is keyed by row and active state. Navigating away, hiding
// a post or opening another overlay removes the iframe rather than leaving a
// player running behind the new screen. No card HTML is injected.
const ExternalMediaPreview = ({ item, active, intl }) => {
  const card = item.get('card');
  const [playing, setPlaying] = useState(null);
  const src = active && playing?.card === card ? playing.src : null;
  const video = item.get('type') === 'external_video';
  const player = video ? externalPlayerUrl(card) : null;
  const title = card.get('title') || card.get('provider_name') || '';
  const image = item.get('preview_url');
  function play() {
    setPlaying({ card, src: player });
  }
  function stop() {
    setPlaying(null);
  }
  return (
    <div className='fullscreen-gallery__external'>
      {src ? (
        <iframe src={src} title={intl.formatMessage({ id: 'fullscreen_column.external_player', defaultMessage: 'External video player' })} sandbox='allow-scripts allow-same-origin' allow='fullscreen; encrypted-media' allowFullScreen referrerPolicy={src.startsWith('https://www.youtube-nocookie.com/') ? 'strict-origin' : 'no-referrer'} />
      ) : (
        <div className='fullscreen-gallery__external-poster'>
          {image && <img src={image} alt='' />}
          {video && player && active && <button type='button' className='fullscreen-column__choice' onClick={play}><FormattedMessage id='fullscreen_column.play_external' defaultMessage='Load external player' /></button>}
        </div>
      )}
      <div className='fullscreen-gallery__external-caption'>
        {title && <EmojiMutedPlain tag='span' plain={title} />}
        {src && <button type='button' className='fullscreen-column__choice' onClick={stop}><FormattedMessage id='fullscreen_column.stop_external' defaultMessage='Unload player' /></button>}
        <a href={card.get('url')} target='_blank' rel='noopener noreferrer'><FormattedMessage id='fullscreen_column.open_external' defaultMessage='Open original media' /></a>
      </div>
    </div>
  );
};

ExternalMediaPreview.propTypes = {
  item: PropTypes.object.isRequired,
  active: PropTypes.bool,
  intl: PropTypes.object.isRequired,
};

const FullscreenGallery = ({ children, shape, size, sequence, intl }) => {
  const { presentation, onBrowse, playbackActive = true, strictSelection = false } = useContext(BrowseContext);
  const mode = presentation.get('browseMode', 'grid');
  const requested = presentation.get('selectedMedia');
  const rows = galleryRows(children, sequence);
  const photos = rows.filter(row => !!row.id);
  // Boosts can repeat an attachment. Other layouts enter with only its ID.
  const lastPreview = useRef(null);
  const retained = mode === 'preview' && lastPreview.current?.requested === requested && lastPreview.current?.key;
  const selected = photos.find(row => row.rowKey === requested) || photos.find(row => row.rowKey === retained) || photos.find(row => row.id === requested);
  const position = photos.indexOf(selected);
  const current = strictSelection && requested && position < 0 ? null : photos[position < 0 ? 0 : position];
  const preview = mode === 'preview' && !!current;
  const external = current?.item.get('type')?.startsWith('external_');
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
    lastPreview.current = preview ? { requested, key: current.rowKey } : null;
    if (!preview) setExpanded(false);
    const scroller = root.current.closest('.scrollable');
    if (!scroller) return;
    const from = previous.current;
    const key = preview ? current.rowKey : selected?.rowKey;
    previous.current = { mode, requested, key, preview };
    if ((!requested && !preview) || (from && from.mode === mode && from.requested === requested && from.key === key && from.preview === preview)) return;
    const node = Array.from(root.current.querySelectorAll('[data-attachment]')).find(cell => cell.dataset.mediaRow === key);
    if (!node) return;

    if (preview && portraitPreview()) {
      if (!from?.preview || from.mode !== mode) {
        scroller.scrollTop += root.current.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      }
      keepTileVisible(node, root.current.querySelector('.fullscreen-gallery__groups'), true);
    } else if (read) {
      scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8;
    } else {
      keepTileVisible(node, scroller, false);
    }
    if (from && from.mode !== mode) {
      const focus = preview ? root.current.querySelector('.fullscreen-gallery__image') : node.querySelector('.timeline-media-tile__open');
      focus?.focus({ preventScroll: true });
    }
  }, [mode, requested, preview, photos.length, selected?.rowKey, current?.rowKey]);

  useEffect(() => {
    if (!preview) return undefined;
    let wasHorizontal = portraitPreview();
    const resize = () => {
      const tile = root.current?.querySelector('.fullscreen-gallery__cell[aria-current=true]');
      const horizontal = portraitPreview();
      const outer = root.current?.closest('.scrollable');
      if (horizontal && !wasHorizontal && outer) {
        outer.scrollTop += root.current.getBoundingClientRect().top - outer.getBoundingClientRect().top;
      }
      wasHorizontal = horizontal;
      const scroller = horizontal ? root.current?.querySelector('.fullscreen-gallery__groups') : outer;
      keepTileVisible(tile, scroller, horizontal);
    };
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [preview]);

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
    <div className={'fullscreen-gallery fullscreen-gallery--' + mode} ref={root} style={style} data-gallery-near-end={preview && count - index <= 5 ? 'true' : undefined} data-size={size} data-shape={shape} data-preview-active={preview || undefined}>
      {read && current && (
        <div className='fullscreen-gallery__reader-nav'>
          <button type='button' className='fullscreen-column__choice' onClick={prev} aria-label={label(messages.previous)}><Icon id='chevron-up' /></button>
          <button type='button' className='fullscreen-column__choice' onClick={next} aria-label={label(messages.next)}><Icon id='chevron-down' /></button>
        </div>
      )}
      {preview && (
        <section className={'fullscreen-gallery__preview' + (expanded ? ' fullscreen-gallery__preview--expanded' : '')} aria-label={label(messages.preview)}>
          <div className='fullscreen-gallery__stage'>
            <button type='button' className='fullscreen-gallery__step fullscreen-gallery__step--previous' onClick={prev} disabled={index === 0} aria-label={label(messages.previous)}><Icon id='chevron-left' /></button>
            {external ? (
              <ExternalMediaPreview key={current.rowKey + ':' + playbackActive} item={current.item} active={playbackActive} intl={intl} />
            ) : (
              <button type='button' className='fullscreen-gallery__image' aria-pressed={expanded} onClick={toggle} aria-label={label(messages.enlarge)}>
                {url && <img src={url} alt='' />}
              </button>
            )}
            <button type='button' className='fullscreen-gallery__step fullscreen-gallery__step--next' onClick={next} disabled={index + 1 >= count} aria-label={label(messages.next)}><Icon id='chevron-right' /></button>
          </div>
          <div className={'fullscreen-gallery__caption' + (external ? ' fullscreen-gallery__caption--external' : '')} aria-live='polite'>
            <span>{label(messages.position, { index: index + 1, count })}</span>
            {!external && <PostAlt id={current.statusId} rowKey={current.rowKey} media={List([current.item])} allowReader />}
          </div>
        </section>
      )}
      <GalleryTiles rows={rows} mode={mode} shape={shape} size={size} requested={requested} active={preview ? current : undefined} onSelect={onBrowse} />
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
