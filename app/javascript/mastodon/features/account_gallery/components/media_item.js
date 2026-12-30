import { browserHref } from 'mastodon/web_ui_origin';
import { List as ImmutableList } from 'immutable';
import { PostAlt } from 'mastodon/features/fullscreen_column/components/browse_controls';
import AltTextBadge from 'mastodon/components/alt_text_badge';
import Blurhash from 'mastodon/components/blurhash';
import Thumbhash from 'mastodon/components/thumbhash';
import classNames from 'classnames';
import Icon from 'mastodon/components/icon';
import { autoPlayMedia, useBlurhash } from 'mastodon/initial_state';
import { isIOS } from 'mastodon/is_mobile';
import { defaultMediaVisibility, mediaAspectRatio, mediaIsConcealed } from 'mastodon/utils/media_display';
import PropTypes from 'prop-types';
import React from 'react';
import { defineMessages, injectIntl } from 'react-intl';
import ImmutablePropTypes from 'react-immutable-proptypes';
import ImmutablePureComponent from 'react-immutable-pure-component';
import { withEmojiMuteTextIndex } from 'mastodon/components/emoji_muted_html';
import { presentEmojiMutePlain } from 'mastodon/features/emoji/emoji_mute_text';
import { rememberEmojiMuteAttributeSource } from 'mastodon/features/emoji/emoji_mute_sources';

const messages = defineMessages({
  reveal: { id: 'timeline.media.reveal', defaultMessage: 'Reveal media' },
  open: { id: 'timeline.media.open', defaultMessage: 'Open media' },
});

@injectIntl
class MediaItem extends ImmutablePureComponent {

  static propTypes = {
    attachment: ImmutablePropTypes.map.isRequired,
    fullscreenReader: PropTypes.bool,
    fullscreenTile: PropTypes.bool,
    onOpenMedia: PropTypes.func.isRequired,
    onReveal: PropTypes.func,
    shape: PropTypes.oneOf(['square', 'original']),
    visibility: PropTypes.oneOf(['hide_sensitive', 'show_all', 'hide_all']),
    intl: PropTypes.object.isRequired,
    emojiMuteTextIndex: PropTypes.object,
  };

  state = {
    revealedFor: null,
    visibility: this.props.visibility,
  };

  // Keep the same MediaItem mounted for Masonry's measurements. Reset a
  // one-time reveal before rendering with a changed visibility policy, even
  // when the user switches back to an earlier policy.
  static getDerivedStateFromProps (props, state) {
    if (props.visibility !== state.visibility) {
      return { revealedFor: null, visibility: props.visibility };
    }

    return null;
  }

  // Scope a one-time reveal to this attachment AND the active policy.
  // Avoid retaining an image reveal when switching between media modes.
  revealKey = () => {
    const { attachment, visibility } = this.props;
    return `${attachment.getIn(['status', 'id'])}:${attachment.get('id')}:${visibility || defaultMediaVisibility()}`;
  }

  handleMouseEnter = e => {
    if (this.hoverToPlay()) {
      e.target.play();
    }
  }

  handleMouseLeave = e => {
    if (this.hoverToPlay()) {
      e.target.pause();
      e.target.currentTime = 0;
    }
  }

  hoverToPlay () {
    return !autoPlayMedia && ['gifv', 'video'].includes(this.props.attachment.get('type'));
  }

  setOpen = node => {
    this.openNode = node;
    this.bindOpenLabel();
  }

  bindOpenLabel = () => {
    if (!this.openNode || this.isConcealed() || typeof this.rawDescription !== 'string') {
      return;
    }

    rememberEmojiMuteAttributeSource(this.openNode, 'aria-label', this.rawDescription);
  }

  bindVideo = node => {
    this.videoNode = node;

    if (node && typeof this.rawDescription === 'string') {
      rememberEmojiMuteAttributeSource(node, 'aria-label', this.rawDescription);
    }
  }

  bindImage = node => {
    this.imageNode = node;

    if (node && typeof this.rawDescription === 'string') {
      rememberEmojiMuteAttributeSource(node, 'alt', this.rawDescription);
    }
  }

  componentDidMount () {
    this.bindOpenLabel();
    this.bindVideo(this.videoNode);
    this.bindImage(this.imageNode);
  }

  componentDidUpdate () {
    this.bindOpenLabel();
    this.bindVideo(this.videoNode);
    this.bindImage(this.imageNode);
  }

  handleClick = e => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey) {
      return;
    }

    e.preventDefault();

    if (this.isConcealed()) {
      this.setState({ revealedFor: this.revealKey() });
      this.props.onReveal?.(this.props.attachment);
    } else {
      this.props.onOpenMedia(this.props.attachment);
    }
  }

  isConcealed () {
    const status = this.props.attachment.get('status');
    const policy = this.props.visibility || defaultMediaVisibility();
    const sensitive = status && status.get('sensitive');
    return mediaIsConcealed(policy, sensitive, this.state.revealedFor === this.revealKey());
  }

  render () {
    const { attachment, shape, intl } = this.props;
    const status = attachment.get('status');
    const rawDescription = attachment.get('description');
    this.rawDescription = typeof rawDescription === 'string' ? rawDescription : undefined;
    const description = typeof rawDescription === 'string' ? presentEmojiMutePlain(rawDescription, this.props.emojiMuteTextIndex) : rawDescription;
    const type = attachment.get('type');
    const original = shape === 'original';
    const concealed = this.isConcealed();
    const aspect = original ? mediaAspectRatio(attachment) : null;
    const itemStyle = aspect ? { aspectRatio: String(aspect) } : undefined;
    const blurred = concealed && useBlurhash && (attachment.get('blurhash') || attachment.get('thumbhash'));

    let content;
    if (!concealed) {
      if (['audio', 'video', 'image'].includes(type)) {
        const preview = (this.props.fullscreenReader && type === 'image' && attachment.get('url')) || attachment.get('preview_url') ||
          (type === 'image' ? attachment.get('url') : attachment.getIn(['account', 'avatar_static']));
        if (preview) {
          const focusX = attachment.getIn(['meta', 'focus', 'x']) || 0;
          const focusY = attachment.getIn(['meta', 'focus', 'y']) || 0;
          const x = ((focusX / 2) + 0.5) * 100;
          const y = ((focusY / -2) + 0.5) * 100;
          content = <img ref={this.bindImage} src={preview} alt={description || ''} style={{ objectPosition: `${x}% ${y}%` }} loading='lazy' />;
        }
      } else if (type === 'gifv') {
        content = (
          <video
            className='media-gallery__item-gifv-thumbnail'
            aria-label={description || undefined}
            ref={this.bindVideo}
            role='application'
            src={attachment.get('url')}
            onMouseEnter={this.handleMouseEnter}
            onMouseLeave={this.handleMouseLeave}
            autoPlay={!isIOS() && autoPlayMedia}
            loop
            muted
          />
        );
      }
    }

    return (
      <div className='account-gallery__item timeline-media-tile timeline-media-tile--account'>
        <div className='timeline-media-tile__preview'>
          <a
            className={classNames('timeline-media-tile__open', { 'timeline-media-tile__open--original': original })}
            style={itemStyle}
            href={browserHref(status.get('url'))}
            onClick={this.handleClick}
            target='_blank'
            rel='noopener noreferrer'
            ref={this.setOpen}
            aria-label={concealed ? intl.formatMessage(messages.reveal) : (description || intl.formatMessage(messages.open))}
          >
            {blurred && (attachment.get('blurhash') ?
              <Blurhash hash={attachment.get('blurhash')} className='media-gallery__preview' /> :
              <Thumbhash hash={attachment.get('thumbhash')} className='media-gallery__preview' />)}
            {content || (!blurred && <span className='timeline-media-tile__placeholder'>
              <Icon id={concealed ? 'eye-slash' : type === 'audio' ? 'music' : 'file-o'} />
            </span>)}
            {blurred && <span className='timeline-media-tile__concealed-icon'><Icon id='eye-slash' /></span>}
            {!concealed && ['audio', 'video'].includes(type) && <span className='timeline-media-tile__play'><Icon id={type === 'audio' ? 'music' : 'play'} /></span>}
          </a>
          {!this.props.fullscreenTile && description && <div className='media-gallery__item__badges'><AltTextBadge description={description} rawOriginal={typeof rawDescription === 'string' ? rawDescription : undefined} /></div>}
        </div>
        {this.props.fullscreenTile && !concealed && description && <PostAlt id={status.get('id')} media={ImmutableList([attachment])} />}
      </div>
    );
  }

}

export default withEmojiMuteTextIndex(MediaItem);
