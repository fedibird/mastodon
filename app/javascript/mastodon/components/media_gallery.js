import React from 'react';
import ImmutablePropTypes from 'react-immutable-proptypes';
import PropTypes from 'prop-types';
import { is } from 'immutable';
import IconButton from './icon_button';
import { defineMessages, injectIntl, FormattedMessage } from 'react-intl';
import { isIOS } from '../is_mobile';
import classNames from 'classnames';
import { autoPlayMedia, cropImages, displayMedia, useBlurhash, useLowResolutionThumbnails, maxAttachments } from '../initial_state';
import { debounce } from 'lodash';
import AltTextBadge from 'mastodon/components/alt_text_badge';
import { attachmentAccessibility } from 'mastodon/utils/translation_view';
import Blurhash from 'mastodon/components/blurhash';
import Thumbhash from 'mastodon/components/thumbhash';
import { mediaGalleryAspectRatio } from 'mastodon/utils/media_gallery_layout';
import { withEmojiMuteTextIndex } from 'mastodon/components/emoji_muted_html';
import { presentEmojiMutePlain } from 'mastodon/features/emoji/emoji_mute_text';
import { bindEmojiMuteElementSource } from 'mastodon/features/emoji/emoji_mute_sources';

class WithEmojiMuteSource extends React.PureComponent {

  static propTypes = {
    source: PropTypes.string,
    children: PropTypes.element,
  };

  bind = node => {
    if (node) {
      this.node = node;
    }

    if (this.node && typeof this.props.source === 'string') {
      bindEmojiMuteElementSource(this.node, this.props.source);
    }
  }

  componentDidMount () {
    this.bind(this.node);
  }

  componentDidUpdate (prevProps) {
    if (prevProps.source !== this.props.source) {
      this.bind(this.node);
    }
  }

  render () {
    return React.cloneElement(this.props.children, { ref: this.bind });
  }

}

const messages = defineMessages({
  toggle_visible: { id: 'media_gallery.toggle_visible', defaultMessage: '{number, plural, one {Hide image} other {Hide images}}' },
});

class Item extends React.PureComponent {

  static propTypes = {
    attachment: ImmutablePropTypes.map.isRequired,
    lang: PropTypes.string,
    translationMode: PropTypes.string,
    sourceLang: PropTypes.string,
    targetLang: PropTypes.string,
    standalone: PropTypes.bool,
    index: PropTypes.number.isRequired,
    size: PropTypes.number.isRequired,
    onClick: PropTypes.func.isRequired,
    displayWidth: PropTypes.number,
    visible: PropTypes.bool.isRequired,
    autoplay: PropTypes.bool,
    emojiMuteTextIndex: PropTypes.object,
  };

  static defaultProps = {
    standalone: false,
    index: 0,
    size: 1,
  };

  state = {
    loaded: false,
  };

  handleMouseEnter = (e) => {
    if (this.hoverToPlay()) {
      e.target.play();
    }
  }

  handleMouseLeave = (e) => {
    if (this.hoverToPlay()) {
      e.target.pause();
      e.target.currentTime = 0;
    }
  }

  getAutoPlay() {
    return this.props.autoplay || autoPlayMedia;
  }

  hoverToPlay () {
    const { attachment } = this.props;
    return !this.getAutoPlay() && attachment.get('type') === 'gifv';
  }

  handleClick = (e) => {
    const { index, onClick } = this.props;

    if (e.button === 0 && !(e.ctrlKey || e.metaKey)) {
      if (this.hoverToPlay()) {
        e.target.pause();
        e.target.currentTime = 0;
      }
      e.preventDefault();
      onClick(index);
    }

    e.stopPropagation();
  }

  handleImageLoad = () => {
    this.setState({ loaded: true });
  }

  render () {
    const { attachment, index, size, standalone, displayWidth, visible } = this.props;

    let width  = 50;
    let height = 100;
    let top    = 'auto';
    let left   = 'auto';
    let bottom = 'auto';
    let right  = 'auto';
    let badges = [];

    if (size === 1) {
      width = 100;
    }

    if (size === 3 && index > 0) {
      height = 50;
    } else if (size >= 4) {
      height = 1 / Math.floor((size + 1) / 2) * 100;
    }

    if (size === 2) {
      if (index === 0) {
        right = '2px';
      } else {
        left = '2px';
      }
    } else if (size === 3) {
      if (index === 0) {
        right = '2px';
      } else if (index > 0) {
        left = '2px';
      }

      if (index === 1) {
        bottom = '2px';
      } else if (index > 1) {
        top = '2px';
      }
    } else if (size >= 4) {
      if (index % 2 === 0) {
        right = '2px';
      }

      if (index % 2 === 1) {
        left = '2px';
      }

      if (index < 2) {
        bottom = '2px';
      } else if (index < 4) {
        top = '2px';
      } else {
        top = `${Math.floor(index / 2) * 4 - 2}px`;
      }
    }

    const accessible = attachmentAccessibility(attachment, {
      mode: this.props.translationMode || (attachment.getIn(['translation', 'description']) ? 'translated' : 'original'),
      sourceLang: this.props.sourceLang || this.props.lang || '',
      targetLang: this.props.targetLang || '',
    });
    const description = presentEmojiMutePlain(accessible.text, this.props.emojiMuteTextIndex);
    const originalDescription = presentEmojiMutePlain(accessible.original, this.props.emojiMuteTextIndex);
    const translatedDescription = presentEmojiMutePlain(accessible.translated, this.props.emojiMuteTextIndex);
    const descriptionLang = accessible.lang || this.props.lang;
    const descriptionSource = typeof accessible.text === 'string' ? accessible.text : '';

    if (description?.length > 0) {
      badges.push(
        <AltTextBadge
          key='alt'
          description={description}
          originalDescription={originalDescription}
          translatedDescription={translatedDescription}
          rawOriginal={typeof accessible.original === 'string' ? accessible.original : descriptionSource}
          rawTranslated={typeof accessible.translated === 'string' ? accessible.translated : ''}
          sourceLang={this.props.sourceLang || this.props.lang}
          targetLang={this.props.targetLang}
          mode={this.props.translationMode || (accessible.translated ? 'translated' : 'original')}
        />,
      );
    }

    let thumbnail = '';

    if (attachment.get('type') === 'unknown') {
      return (
        <div className={classNames('media-gallery__item', { standalone })} key={attachment.get('id')} style={{ left: left, top: top, right: right, bottom: bottom, width: `${width}%`, height: size > 4 ? `calc(${height}% - 4px)` : `${height}%` }}>
          <WithEmojiMuteSource source={descriptionSource}>
            <a className='media-gallery__item-thumbnail' href={attachment.get('remote_url') || attachment.get('url')} style={{ cursor: 'pointer' }} title={description} lang={descriptionLang} target='_blank' rel='noopener noreferrer'>
              {attachment.get('thumbhash') ?
                <Thumbhash
                  hash={attachment.get('thumbhash')}
                  className='media-gallery__preview'
                  dummy={!useBlurhash}
                />
                : attachment.get('blurhash') ?
                  <Blurhash
                    hash={attachment.get('blurhash')}
                    className='media-gallery__preview'
                    dummy={!useBlurhash}
                  />
                  : null
              }
            </a>
          </WithEmojiMuteSource>
        </div>
      );
    } else if (attachment.get('type') === 'image') {
      const previewUrl   = attachment.get('preview_url');
      const previewWidth = attachment.getIn(['meta', 'small', 'width']);

      const originalUrl   = attachment.get('url');
      const originalWidth = attachment.getIn(['meta', 'original', 'width']);

      const hasSize = typeof originalWidth === 'number' && typeof previewWidth === 'number';

      const srcSet = !useLowResolutionThumbnails && hasSize && originalUrl && previewUrl ? `${originalUrl} ${originalWidth}w, ${previewUrl} ${previewWidth}w` : null;
      const sizes  = hasSize && (displayWidth > 0) ? `${displayWidth * (width / 100)}px` : null;

      const focusX = attachment.getIn(['meta', 'focus', 'x']) || 0;
      const focusY = attachment.getIn(['meta', 'focus', 'y']) || 0;
      const x      = ((focusX /  2) + .5) * 100;
      const y      = ((focusY / -2) + .5) * 100;

      thumbnail = (
        <a
          className='media-gallery__item-thumbnail'
          href={attachment.get('remote_url') || originalUrl}
          onClick={this.handleClick}
          target='_blank'
          rel='noopener noreferrer'
        >
          <WithEmojiMuteSource source={descriptionSource}>
            <img
              src={previewUrl}
              srcSet={srcSet}
              sizes={sizes}
              alt={description}
              title={description}
              lang={descriptionLang}
              style={{ objectPosition: `${x}% ${y}%` }}
              onLoad={this.handleImageLoad}
            />
          </WithEmojiMuteSource>
        </a>
      );
    } else if (attachment.get('type') === 'gifv') {
      const autoPlay = !isIOS() && this.getAutoPlay();

      badges.push(<span key='gif' className='media-gallery__alt__label media-gallery__alt__label--non-interactive'>GIF</span>);

      thumbnail = (
        <div className={classNames('media-gallery__gifv', { autoplay: autoPlay })}>
          <WithEmojiMuteSource source={descriptionSource}>
            <video
              className='media-gallery__item-gifv-thumbnail'
              aria-label={description}
              title={description}
              lang={descriptionLang}
              role='application'
              src={attachment.get('url')}
              onClick={this.handleClick}
              onMouseEnter={this.handleMouseEnter}
              onMouseLeave={this.handleMouseLeave}
              autoPlay={autoPlay}
              loop
              muted
            />
          </WithEmojiMuteSource>
        </div>
      );
    }

    return (
      <div className={classNames('media-gallery__item', { standalone })} key={attachment.get('id')} style={{ left: left, top: top, right: right, bottom: bottom, width: `${width}%`, height: size > 4 ? `calc(${height}% - 4px)` : `${height}%` }}>
        {attachment.get('thumbhash') ?
          <Thumbhash
            hash={attachment.get('thumbhash')}
            dummy={!useBlurhash}
            className={classNames('media-gallery__preview', {
              'media-gallery__preview--hidden': visible && this.state.loaded,
            })}
          />
          : attachment.get('blurhash') ?
            <Blurhash
              hash={attachment.get('blurhash')}
              dummy={!useBlurhash}
              className={classNames('media-gallery__preview', {
                'media-gallery__preview--hidden': visible && this.state.loaded,
              })}
            />
            : null
        }

        {visible && thumbnail}

        {badges && (
          <div className='media-gallery__item__badges'>
            {badges}
          </div>
        )}
      </div>
    );
  }

}

class MediaGallery extends React.PureComponent {

  static propTypes = {
    sensitive: PropTypes.bool,
    standalone: PropTypes.bool,
    media: ImmutablePropTypes.list.isRequired,
    lang: PropTypes.string,
    translationMode: PropTypes.string,
    sourceLang: PropTypes.string,
    targetLang: PropTypes.string,
    size: PropTypes.object,
    height: PropTypes.number.isRequired,
    onOpenMedia: PropTypes.func.isRequired,
    intl: PropTypes.object.isRequired,
    defaultWidth: PropTypes.number,
    cacheWidth: PropTypes.func,
    visible: PropTypes.bool,
    autoplay: PropTypes.bool,
    onToggleVisibility: PropTypes.func,
    quote: PropTypes.bool,
    cropImages: PropTypes.bool,
    emojiMuteTextIndex: PropTypes.object,
  };

  static defaultProps = {
    standalone: false,
    quote: false,
  };

  state = {
    visible: this.props.visible !== undefined ? this.props.visible : (displayMedia !== 'hide_all' && !this.props.sensitive || displayMedia === 'show_all'),
    width: this.props.defaultWidth,
  };

  componentDidMount () {
    window.addEventListener('resize', this.handleResize, { passive: true });

    // Masonry column widths settle after the first render and can change
    // without a window resize. Observe this gallery instead of only the window.
    if (this.node && window.ResizeObserver) {
      this.resizeObserver = new window.ResizeObserver(this.handleElementResize);
      this.resizeObserver.observe(this.node);
    }
  }

  componentWillUnmount () {
    window.removeEventListener('resize', this.handleResize);
    this.handleResize.cancel();
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
    }
  }

  componentWillReceiveProps (nextProps) {
    if (!is(nextProps.media, this.props.media) && nextProps.visible === undefined) {
      this.setState({ visible: displayMedia !== 'hide_all' && !nextProps.sensitive || displayMedia === 'show_all' });
    } else if (!is(nextProps.visible, this.props.visible) && nextProps.visible !== undefined) {
      this.setState({ visible: nextProps.visible });
    }
  }

  handleResize = debounce(() => {
    if (this.node) {
      this._setDimensions();
    }
  }, 250, {
    trailing: true,
  });

  handleElementResize = entries => {
    if (this.node && entries.some(entry => entry.target === this.node)) {
      this._setDimensions();
    }
  }

  handleOpen = () => {
    if (this.props.onToggleVisibility) {
      this.props.onToggleVisibility();
    } else {
      this.setState({ visible: !this.state.visible });
    }
  }

  handleClick = (index) => {
    const chosen = this.props.media.get(index);
    const chosenType = chosen && chosen.get('type');
    // The lightbox draws image, video, and gifv. Unknown stays a link in the
    // gallery; including it here inserts a blank page when paging.
    if (!chosen || (chosenType !== 'image' && chosenType !== 'gifv')) {
      return;
    }

    const modalMedia = this.props.media.filter(item => {
      const type = item.get('type');
      return type === 'image' || type === 'gifv';
    });
    const modalIndex = modalMedia.findIndex(item => item.get('id') === chosen.get('id'));

    this.props.onOpenMedia(modalMedia, modalIndex < 0 ? 0 : modalIndex);
  }

  handleRef = c => {
    this.node = c;

    if (this.node) {
      this._setDimensions();
    }
  }

  _setDimensions () {
    if (!this.node) {
      return;
    }

    const width = this.node.offsetWidth;

    // An initially detached or zero-width Masonry cell is not a useful
    // measurement. Do not cache it or enter a resize feedback loop.
    if (width <= 0 || width === this.state.width) {
      return;
    }

    if (this.props.cacheWidth) {
      this.props.cacheWidth(width);
    }

    this.setState({ width });
  }

  isFullSizeEligible() {
    const { media } = this.props;
    return media.size === 1 && media.getIn([0, 'meta', 'small', 'aspect']);
  }

  render () {
    const { media, intl, sensitive, defaultWidth, standalone, autoplay, quote } = this.props;
    const { visible } = this.state;

    const width = this.state.width || defaultWidth;

    let children, spoilerButton;

    // The browser computes height from the current width on the first paint.
    // Reuse the same ratio as the lazy-loading placeholder to avoid jumps.
    const effectiveCropImages = this.props.cropImages ?? cropImages;
    const style = { aspectRatio: String(mediaGalleryAspectRatio(media, {
      crop: effectiveCropImages, standalone, quote, maxAttachments,
    })) };

    const size     = media.take(maxAttachments).size;
    const uncached = media.every(attachment => attachment.get('type') === 'unknown');

    if (standalone && this.isFullSizeEligible()) {
      children = <Item standalone autoplay={autoplay} onClick={this.handleClick} attachment={media.get(0)} lang={this.props.lang} translationMode={this.props.translationMode} sourceLang={this.props.sourceLang} targetLang={this.props.targetLang} displayWidth={width} visible={visible} emojiMuteTextIndex={this.props.emojiMuteTextIndex} />;
    } else {
      children = media.take(maxAttachments).map((attachment, i) => <Item key={attachment.get('id')} autoplay={autoplay} onClick={this.handleClick} attachment={attachment} lang={this.props.lang} translationMode={this.props.translationMode} sourceLang={this.props.sourceLang} targetLang={this.props.targetLang} index={i} size={size} displayWidth={width} visible={visible || uncached} emojiMuteTextIndex={this.props.emojiMuteTextIndex} />);
    }

    if (uncached) {
      spoilerButton = (
        <button type='button' disabled className='spoiler-button__overlay'>
          <span className='spoiler-button__overlay__label'><FormattedMessage id='status.uncached_media_warning' defaultMessage='Not available' /></span>
        </button>
      );
    } else if (visible) {
      spoilerButton = <IconButton title={intl.formatMessage(messages.toggle_visible, { number: size })} icon='eye-slash' overlay onClick={this.handleOpen} />;
    } else {
      spoilerButton = (
        <button type='button' onClick={this.handleOpen} className='spoiler-button__overlay'>
          <span className='spoiler-button__overlay__label'>{sensitive ? <FormattedMessage id='status.sensitive_warning' defaultMessage='Sensitive content' /> : <FormattedMessage id='status.media_hidden' defaultMessage='Media hidden' />}</span>
        </button>
      );
    }

    return (
      <div className='media-gallery' style={style} ref={this.handleRef}>
        <div className={classNames('spoiler-button', { 'spoiler-button--minified': visible && !uncached, 'spoiler-button--click-thru': uncached })}>
          {spoilerButton}
        </div>

        {children}
      </div>
    );
  }

}

export default withEmojiMuteTextIndex(injectIntl(MediaGallery));
