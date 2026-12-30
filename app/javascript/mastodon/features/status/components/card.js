import { browserHref } from 'mastodon/web_ui_origin';
import React from 'react';
import PropTypes from 'prop-types';
import Immutable from 'immutable';
import ImmutablePropTypes from 'react-immutable-proptypes';
import { FormattedMessage } from 'react-intl';
import punycode from 'punycode';
import classnames from 'classnames';
import Icon from 'mastodon/components/icon';
import { useBlurhash } from 'mastodon/initial_state';
import Blurhash from 'mastodon/components/blurhash';
import Thumbhash from 'mastodon/components/thumbhash';
import { debounce } from 'lodash';
import { withEmojiMuteTextIndex } from 'mastodon/components/emoji_muted_html';
import { bindEmojiMuteElementSource, bindEmojiMuteHtmlSources } from 'mastodon/features/emoji/emoji_mute_sources';
import { presentEmojiMutePlain } from 'mastodon/features/emoji/emoji_mute_text';

const IDNA_PREFIX = 'xn--';

const decodeIDNA = domain => {
  return domain
    .split('.')
    .map(part => part.indexOf(IDNA_PREFIX) === 0 ? punycode.decode(part.slice(IDNA_PREFIX.length)) : part)
    .join('.');
};

const getHostname = url => {
  const parser = document.createElement('a');
  parser.href = url;
  return parser.hostname;
};

const trim = (text, len) => {
  const cut = text.indexOf(' ', len);

  if (cut === -1) {
    return text;
  }

  return text.substring(0, cut) + (text.length > len ? '…' : '');
};

const domParser = new DOMParser();

const EMBED_TEXT_SKIP = new Set(['SCRIPT', 'STYLE']);
const EMBED_READABLE = ['alt', 'title', 'aria-label', 'aria-description', 'aria-valuetext'];

// Provider embed HTML keeps its URLs and the existing autoplay query.
// Only text nodes and readable labels are projected.
const projectEmbedDisplay = (html, index) => {
  if (!html || !index || index.active !== true) {
    return html;
  }

  const parsed = domParser.parseFromString(html, 'text/html');
  const body = parsed.body;
  const walker = parsed.createTreeWalker(body, NodeFilter.SHOW_TEXT, null);
  const texts = [];
  let current = walker.nextNode();

  while (current) {
    texts.push(current);
    current = walker.nextNode();
  }

  texts.forEach(node => {
    const parent = node.parentElement;

    if (parent && EMBED_TEXT_SKIP.has(parent.tagName)) {
      return;
    }

    const next = presentEmojiMutePlain(node.nodeValue || '', index);

    if (next !== undefined && next !== null && next !== node.nodeValue) {
      node.nodeValue = next;
    }
  });

  body.querySelectorAll(EMBED_READABLE.map(name => `[${name}]`).join(',')).forEach(element => {
    EMBED_READABLE.forEach(name => {
      const value = element.getAttribute(name);

      if (!value) {
        return;
      }

      const next = presentEmojiMutePlain(value, index);

      if (next !== undefined && next !== null && next !== value) {
        element.setAttribute(name, next);
      }
    });
  });

  return body.innerHTML;
};

const addAutoPlay = html => {
  const document = domParser.parseFromString(html, 'text/html').documentElement;
  const iframe = document.querySelector('iframe');

  if (iframe) {
    if (iframe.src.indexOf('?') !== -1) {
      iframe.src += '&';
    } else {
      iframe.src += '?';
    }

    iframe.src += 'autoplay=1&auto_play=1';

    // DOM parser creates html/body elements around original HTML fragment,
    // so we need to get innerHTML out of the body and not the entire document
    return document.querySelector('body').innerHTML;
  }

  return html;
};

class Card extends React.PureComponent {

  static contextTypes = {
    router: PropTypes.object,
  };

  static propTypes = {
    card: ImmutablePropTypes.map,
    maxDescription: PropTypes.number,
    onOpenMedia: PropTypes.func.isRequired,
    compact: PropTypes.bool,
    defaultWidth: PropTypes.number,
    cacheWidth: PropTypes.func,
    sensitive: PropTypes.bool,
    quote: PropTypes.bool,
    emojiMuteTextIndex: PropTypes.object,
  };

  static defaultProps = {
    maxDescription: 50,
    compact: false,
  };

  state = {
    width: this.props.defaultWidth || 280,
    previewLoaded: false,
    embedded: false,
    revealed: !this.props.sensitive,
  };

  componentDidUpdate (prevProps) {
    const cardChanged = !Immutable.is(prevProps.card, this.props.card);
    const sensitiveChanged = prevProps.sensitive !== this.props.sensitive;

    if (cardChanged || sensitiveChanged) {
      const nextState = {};

      if (cardChanged) {
        nextState.embedded = false;
        nextState.previewLoaded = false;
      }

      if (sensitiveChanged) {
        nextState.revealed = !this.props.sensitive;
      }

      this.setState(nextState);
    }

    this.bindEmojiMuteSources();
  }

  bindEmojiMuteSources () {
    const { card, maxDescription } = this.props;

    if (!this.node || !card) {
      return;
    }

    const providerName = card.get('provider_name') || '';
    const providerSource = providerName.length === 0 ? decodeIDNA(getHostname(card.get('url'))) : providerName;

    bindEmojiMuteElementSource(this.node.querySelector('.status-card__title'), card.get('title') || '');
    bindEmojiMuteElementSource(this.node.querySelector('.status-card__description'), trim(card.get('description') || '', maxDescription));
    bindEmojiMuteElementSource(this.node.querySelector('.status-card__host'), providerSource);

    if (this.embedNode) {
      bindEmojiMuteHtmlSources(this.embedNode, card.get('html') || '', { readableKind: 'plain', textKind: 'plain' });
    }
  }

  componentDidMount () {
    window.addEventListener('resize', this.handleResize, { passive: true });
    this.bindEmojiMuteSources();
  }

  componentWillUnmount () {
    window.removeEventListener('resize', this.handleResize);
  }

  _setDimensions () {
    const width = this.node.offsetWidth;

    if (this.props.cacheWidth) {
      this.props.cacheWidth(width);
    }

    this.setState({ width });
  }

  handleResize = debounce(() => {
    if (this.node) {
      this._setDimensions();
    }
  }, 250, {
    trailing: true,
  });

  handlePhotoClick = () => {
    const { card, onOpenMedia } = this.props;

    onOpenMedia(
      Immutable.fromJS([
        {
          type: 'image',
          url: card.get('embed_url'),
          description: card.get('title'),
          meta: {
            original: {
              width: card.get('width'),
              height: card.get('height'),
            },
          },
        },
      ]),
      0,
    );
  };

  handleEmbedClick = () => {
    const { card } = this.props;

    if (card.get('type') === 'photo') {
      this.handlePhotoClick();
    } else {
      this.setState({ embedded: true });
    }
  }

  setRef = c => {
    this.node = c;

    if (this.node) {
      this._setDimensions();
    }
  }

  setEmbedRef = c => {
    this.embedNode = c;
    this.bindEmojiMuteSources();
  }

  handleImageLoad = () => {
    this.setState({ previewLoaded: true });
  }

  handleReveal = e => {
    e.preventDefault();
    e.stopPropagation();
    this.setState({ revealed: true });
  }

  handleOpen = e => {
    if (this.context.router && e.button === 0 && !(e.ctrlKey || e.metaKey)) {
      const { card } = this.props;
      const account_id = card.get('account_id', null);
      const status_id  = card.get('status_id', null);
      const url_suffix = card.get('url').endsWith('/references') ? '/references' : '';

      e.preventDefault();
      e.stopPropagation();

      if (status_id) {
        this.context.router.history.push(`/statuses/${status_id}${url_suffix}`);
      } else {
        this.context.router.history.push(`/accounts/${account_id}`);
      }
    }
  }

  renderVideo () {
    const { card }  = this.props;
    const content   = { __html: addAutoPlay(projectEmbedDisplay(card.get('html'), this.props.emojiMuteTextIndex)) };
    const { width } = this.state;
    const ratio     = card.get('width') / card.get('height');
    const height    = width / ratio;

    return (
      <div
        ref={this.setEmbedRef}
        className='status-card__image status-card-video'
        dangerouslySetInnerHTML={content}
        style={{ height }}
      />
    );
  }

  render () {
    const { card, maxDescription, compact, quote } = this.props;
    const { width, embedded, revealed } = this.state;

    if (card === null) {
      return null;
    }

    const providerName = card.get('provider_name');
    const providerSource = providerName.length === 0 ? decodeIDNA(getHostname(card.get('url'))) : providerName;
    const provider    = presentEmojiMutePlain(providerSource, this.props.emojiMuteTextIndex);
    const titleText = presentEmojiMutePlain(card.get('title') || '', this.props.emojiMuteTextIndex);
    const descriptionText = presentEmojiMutePlain(trim(card.get('description') || '', maxDescription), this.props.emojiMuteTextIndex);
    const horizontal  = (!compact && card.get('width') > card.get('height') && (card.get('width') + 100 >= width)) || card.get('type') !== 'link' || embedded;
    const interactive = card.get('type') !== 'link';
    const className   = classnames('status-card', { horizontal, compact, interactive });
    const title       = interactive ? <a className='status-card__title' href={browserHref(card.get('url'))} title={titleText} rel='noopener noreferrer' target='_blank'><strong>{titleText}</strong></a> : <strong className='status-card__title' title={titleText}>{titleText}</strong>;
    const ratio       = card.get('width') / card.get('height');
    let height      = (compact && !embedded) ? (width / (16 / 9)) : (width / ratio);

    if (quote && height) {
      height /= 2;
    }

    const description = (
      <div className='status-card__content'>
        {title}
        {!(horizontal || compact) && <p className='status-card__description'>{descriptionText}</p>}
        <span className='status-card__host'>{provider}</span>
      </div>
    );

    let embed  = '';
    const previewClassName = classnames('status-card__image-preview', {
      'status-card__image-preview--hidden': revealed && this.state.previewLoaded,
    });
    let canvas = null;

    if (card.get('thumbhash')) {
      canvas = <Thumbhash hash={card.get('thumbhash')} className={previewClassName} dummy={!useBlurhash} />;
    } else if (card.get('blurhash')) {
      canvas = <Blurhash hash={card.get('blurhash')} className={previewClassName} dummy={!useBlurhash} />;
    }

    let thumbnail = <img src={card.get('image')} alt='' style={{ width: horizontal ? width : null, height: horizontal ? height : null, visibility: revealed ? null : 'hidden' }} onLoad={this.handleImageLoad} className='status-card__image-image' />;
    let spoilerButton = (
      <button type='button' onClick={this.handleReveal} className='spoiler-button__overlay'>
        <span className='spoiler-button__overlay__label'><FormattedMessage id='status.sensitive_warning' defaultMessage='Sensitive content' /></span>
      </button>
    );
    spoilerButton = (
      <div className={classnames('spoiler-button', { 'spoiler-button--minified': revealed })}>
        {spoilerButton}
      </div>
    );

    if (interactive) {
      if (embedded) {
        embed = this.renderVideo();
      } else {
        let iconVariant = 'play';

        if (card.get('type') === 'photo') {
          iconVariant = 'search-plus';
        }

        embed = (
          <div className='status-card__image'>
            {canvas}
            {thumbnail}

            {revealed && (
              <div className='status-card__actions'>
                <div>
                  <button onClick={this.handleEmbedClick}><Icon id={iconVariant} /></button>
                  {horizontal && <a href={browserHref(card.get('url'))} target='_blank' rel='noopener noreferrer'><Icon id='external-link' /></a>}
                </div>
              </div>
            )}
            {!revealed && spoilerButton}
          </div>
        );
      }

      return (
        <div className={className} ref={this.setRef} onClick={revealed ? null : this.handleReveal} role={revealed ? 'button' : null}>
          {embed}
          {!compact && description}
        </div>
      );
    } else if (card.get('image')) {
      embed = (
        <div className='status-card__image'>
          {canvas}
          {thumbnail}
        </div>
      );
    } else {
      embed = (
        <div className='status-card__image'>
          <Icon id='file-text' />
        </div>
      );
    }

    return (
      <a href={browserHref(card.get('url'))} className={className} target='_blank' rel='noopener noreferrer' onClick={card.get('account_id', null) ? this.handleOpen : null} ref={this.setRef}>
        {embed}
        {description}
      </a>
    );
  }

}

export default withEmojiMuteTextIndex(Card);
