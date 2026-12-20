import { projectLinks, restoreLinks } from 'mastodon/web_ui_origin';
import React from 'react';
import ImmutablePropTypes from 'react-immutable-proptypes';
import PropTypes from 'prop-types';
import { injectIntl, defineMessages, FormattedMessage } from 'react-intl';
import { connect } from 'react-redux';
import Permalink from './permalink';
import classnames from 'classnames';
import PollContainer from 'mastodon/containers/poll_container';
import Icon from 'mastodon/components/icon';
import BilingualContent from 'mastodon/components/bilingual_content';
import TranslationBar from 'mastodon/components/translation_bar';
import { setStatusTranslationAssumption, setTranslationTargetLanguage } from 'mastodon/actions/statuses';
import { autoPlayEmoji, disableReactions, me, translationBarVisibility, translationPreferredMode, translationPrivateContentAllowed } from 'mastodon/initial_state';
import { selectAcceptedTranslationPreferences } from 'mastodon/selectors/user_preferences';
import { translationCapability, translationRequestStatus } from 'mastodon/utils/translation_languages';
import { bindHashtagMenuName, hashtagIdentityFromNode, hashtagMenuDomName, projectConcealedHashtagText, projectHashtagLabel, syncOpenHashtagMenu } from 'mastodon/features/emoji/hashtag_menu_names';
import { pairTranslationBlocks } from 'mastodon/utils/translation_blocks';
import { emojiMuteTextIndexFromState, linkTargetEmojiRemains, replaceEmojiInDisplayHtml, retainMutedEmojiLinkLabel } from 'mastodon/features/emoji/emoji_mute_text';
import { computeStatusHashtagBadges, isHashtagMenuLink, localeAwareInclude, stripMatchingTrailingHashtags } from 'mastodon/utils/status_hashtags';
import { sameLanguagePair, statusTranslationView, translationBarEffectivelyVisible, translationDisplayStatus, translationRequestPair, viewerTranslationPair } from 'mastodon/utils/translation_view';
import { attachInlineEmojiMenus, isInlineEmojiLongPressClick, openInlineEmojiMenu } from 'mastodon/features/emoji/emoji_actions/inline_emoji';

const messages = defineMessages({
  linkToAcct: { id: 'status.link_to_acct', defaultMessage: 'Link to @{acct}' },
  linkToCustomEmojiInLocal: { id: 'status.link_to_custom_emoji_in_local', defaultMessage: 'Link to :@{shortcode}:' },
  linkToCustomEmojiInRemote: { id: 'status.link_to_custom_emoji_in_remote', defaultMessage: 'Link to :@{shortcode}: in @{domain}' },
  postByAcct: { id: 'status.post_by_acct', defaultMessage: 'Post by @{acct}' },
});

const MAX_HEIGHT = 642; // 20px * 32 (+ 2px padding at the top)
const VISIBLE_COLLAPSED_HASHTAGS = 3;
const HASHTAG_COLLAPSE_THRESHOLD = 5;

const translationBarRevealed = (state, status) => {
  const overrides = state.get('translation_bar_overrides');

  return !!(overrides && typeof overrides.has === 'function' && overrides.has(status.get('id')));
};

const translationStateStatus = (status, wrapper) => translationRequestStatus(wrapper || status) || status;

const mapStateToProps = (state, ownProps) => {
  const subject = translationStateStatus(ownProps.status, ownProps.translationWrapper);
  const accepted = selectAcceptedTranslationPreferences(state);

  return {
    languages: state.getIn(['server', 'translationLanguages', 'items']),
    translationAssumption: state.getIn(['translation_assumptions', subject.get('id')]),
    translationTarget: state.getIn(['settings', 'translation', 'targetLanguage']),
    translationTargetUsage: state.getIn(['settings', 'translation', 'targetLanguageUsage']),
    translationBarRevealed: translationBarRevealed(state, subject),
    acceptedTranslationBarVisibility: accepted.visibility,
    acceptedTranslationPreferredMode: accepted.preferredMode,
    emojiMuteTextIndex: emojiMuteTextIndexFromState(state),
  };
};

const mapDispatchToProps = dispatch => ({
  onTranslationAssumption(id, source) {
    dispatch(setStatusTranslationAssumption(id, source));
  },

  onTranslationTarget(target) {
    dispatch(setTranslationTargetLanguage(target));
  },
});

const sameHashtagName = (left, right) => localeAwareInclude([left || ''], right || '');

const rangesAgree = (left, right) => (
  left.length === right.length && left.every((range, index) => range[0] === right[index][0] && range[1] === right[index][1])
);

// Case-only spelling keeps the image offsets. A length change can still place
// a shortcode that occurs once. Anything else hides the whole tag name so the
// raw shortcode is not written into an attribute.
const normalizationOffsets = text => {
  const offsets = new Array(text.length + 1);
  let index = 0;

  while (index <= text.length) {
    offsets[index] = text.slice(0, index).normalize('NFKC').length;

    const code = text.codePointAt(index);

    if (code === undefined) {
      break;
    }

    if (code > 0xFFFF) {
      offsets[index + 1] = offsets[index];
      index += 2;
    } else {
      index += 1;
    }
  }

  offsets[text.length] = text.normalize('NFKC').length;

  return offsets;
};

// ﬁle and file are the same tag, but the ligature moves every later index.
// A repeated :blob: must not make the typed copy look image-derived.
const mapNormalizedHashtagRanges = (sourceName, targetName, ranges) => {
  if (sourceName.normalize('NFKC').toLowerCase() !== targetName.normalize('NFKC').toLowerCase()) {
    return null;
  }

  if (sourceName.normalize('NFKC').length !== targetName.normalize('NFKC').length) {
    return null;
  }

  const sourceOffsets = normalizationOffsets(sourceName);
  const targetOffsets = normalizationOffsets(targetName);
  const targetAt = [];

  for (let index = 0; index <= targetName.length; index += 1) {
    const normalized = targetOffsets[index];

    if (targetAt[normalized] === undefined) {
      targetAt[normalized] = index;
    }
  }

  const mapped = [];

  for (let index = 0; index < ranges.length; index += 1) {
    const [start, end] = ranges[index];
    const normalizedStart = sourceOffsets[start];
    const normalizedEnd = sourceOffsets[end];
    const targetStart = targetAt[normalizedStart];
    const targetEnd = targetAt[normalizedEnd];

    if (normalizedStart === undefined || normalizedEnd === undefined || targetStart === undefined || targetEnd === undefined) {
      return null;
    }

    mapped.push([targetStart, targetEnd]);
  }

  return mapped;
};

const alignHashtagRanges = (sourceName, targetName, ranges) => {
  const sourceRanges = ranges || [];

  if (!targetName) {
    return [];
  }

  if (!sourceName || sourceName === targetName) {
    return sourceRanges;
  }

  if (!sameHashtagName(sourceName, targetName)) {
    return [];
  }

  if (!sourceRanges.length) {
    return [];
  }

  const sameOffsets = sourceName.length === targetName.length && sourceRanges.every(([start, end]) => (
    sourceName.slice(start, end) === targetName.slice(start, end)
  ));

  if (sameOffsets) {
    return sourceRanges;
  }

  const placed = [];

  for (let index = 0; index < sourceRanges.length; index += 1) {
    const slice = sourceName.slice(sourceRanges[index][0], sourceRanges[index][1]);
    const found = slice ? targetName.indexOf(slice) : -1;
    const again = found < 0 ? -1 : targetName.indexOf(slice, found + slice.length);

    if (!slice || found < 0 || again !== -1) {
      const mapped = mapNormalizedHashtagRanges(sourceName, targetName, sourceRanges);

      return mapped || [[0, targetName.length]];
    }

    placed.push([found, found + slice.length]);
  }

  return placed;
};

class StatusContent extends React.PureComponent {

  static contextTypes = {
    router: PropTypes.object,
  };

  static propTypes = {
    status: ImmutablePropTypes.map.isRequired,
    expanded: PropTypes.bool,
    showThread: PropTypes.bool,
    onExpandedToggle: PropTypes.func,
    onClick: PropTypes.func,
    onTranslate: PropTypes.func,
    translationWrapper: ImmutablePropTypes.map,
    translationPreferredMode: PropTypes.string,
    collapsable: PropTypes.bool,
    onCollapsedToggle: PropTypes.func,
    quote: PropTypes.bool,
    compactCard: PropTypes.bool,
    languages: ImmutablePropTypes.map,
    translationAssumption: PropTypes.oneOfType([PropTypes.string, ImmutablePropTypes.map]),
    translationTarget: PropTypes.string,
    translationTargetUsage: ImmutablePropTypes.map,
    translationBarRevealed: PropTypes.bool,
    acceptedTranslationBarVisibility: PropTypes.string,
    acceptedTranslationPreferredMode: PropTypes.string,
    emojiMuteTextIndex: PropTypes.shape({
      active: PropTypes.bool,
      signature: PropTypes.string,
      suppressAll: PropTypes.bool,
    }),
    onTranslationAssumption: PropTypes.func,
    onTranslationTarget: PropTypes.func,
    intl: PropTypes.object.isRequired,
  };

  state = {
    hidden: true,
    hashtagsExpanded: false,
  };

  _updateEmojiLinks () {
    this._clearEmojiLinks();
    const node = this.node;
    if (!node) return;

    this.detachInlineEmojiMenus = attachInlineEmojiMenus(node, {
      source: 'inline_status',
      statusId: this.props.status.get('id'),
      accountId: this.statusAccountIdentity().id,
    });

    this.emojiLinkNodes = Array.from(node.querySelectorAll('.custom-emoji'));
    this.emojiLinkNodes.forEach(emoji => {
      emoji.addEventListener('mouseup', this.handleEmojiMouseUp, false);
      emoji.addEventListener('click', this.handleEmojiClick, false);
      emoji.style.cursor = 'pointer';
    });
  }

  _clearEmojiLinks () {
    if (this.detachInlineEmojiMenus) {
      this.detachInlineEmojiMenus();
      this.detachInlineEmojiMenus = null;
    }
    (this.emojiLinkNodes || []).forEach(emoji => {
      emoji.removeEventListener('mouseup', this.handleEmojiMouseUp, false);
      emoji.removeEventListener('click', this.handleEmojiClick, false);
    });
    this.emojiLinkNodes = [];
  }

  handleEmojiMouseUp = e => {
    e.preventDefault();
    e.stopPropagation();
  };

  handleEmojiClick = e => {
    const emoji = e.currentTarget;
    if (isInlineEmojiLongPressClick(e, emoji)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    if (openInlineEmojiMenu(emoji, {
      source: 'inline_status',
      statusId: this.props.status.get('id'),
      accountId: this.statusAccountIdentity().id,
    })) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    // Signed-out users retain the existing detail navigation.
    const { shortcode, domain } = emoji.dataset;
    if (this.context.router && shortcode) {
      e.preventDefault();
      e.stopPropagation();
      this.context.router.history.push(`/emoji_detail/${shortcode}${domain ? `@${domain}` : ''}`);
    }
  };
  _updateStatusLinks () {
    const { intl, status, collapsable, onClick, onCollapsedToggle } = this.props;
    const node = this.node;

    this._hashtagAnchorCache = new Map();

    if (!node) {
      return;
    }

    restoreLinks(node);
    const reference_link = node.querySelector('.reference-link-inline > a');
    if (reference_link && reference_link?.dataset?.statusId && !reference_link.hasReferenceClick ) {
      reference_link.addEventListener('click', this.onReferenceLinkClick.bind(this, reference_link.dataset.statusId), false);
      reference_link.setAttribute('target', '_blank');
      reference_link.setAttribute('rel', 'noopener noreferrer');
      reference_link.hasReferenceClick = true;
    }

    const links = node.querySelectorAll(':not(.reference-link-inline) > a');

    for (var i = 0; i < links.length; ++i) {
      let link = links[i];
      if (link.classList.contains('status-link')) {
        // The node survives a display change. Refresh the menu attribute so a
        // concealed name does not stay on screen, and a verified name returns.
        if (this.isHashtagLink(link) && !link.classList.contains('status__content__hashtag-badge')) {
          this.markHashtagLink(link);
        }
        continue;
      }
      link.classList.add('status-link');

      let mention = status.get('mentions').find(item => link.href === item.get('url'));

      if (link.classList.contains('custom-emoji-url-link') && link.dataset.shortcode) {
        if (linkTargetEmojiRemains(link)) {
          if (link.dataset.domain) {
            link.setAttribute('title', intl.formatMessage(messages.linkToCustomEmojiInRemote, { shortcode: link.dataset.shortcode, domain: link.dataset.domain }));
          } else {
            link.setAttribute('title', intl.formatMessage(messages.linkToCustomEmojiInLocal, { shortcode: link.dataset.shortcode }));
          }
        } else {
          retainMutedEmojiLinkLabel(link);
        }
        link.addEventListener('click', this.onCustomEmojiUrlClick.bind(this, link.dataset.shortcode, link.dataset.domain), false);
      } else if (this.isHashtagLink(link)) {
        this.markHashtagLink(link);
      } else if (link.classList.contains('account-url-link')) {
        link.setAttribute('title', intl.formatMessage(messages.linkToAcct, { acct: link.dataset.accountAcct }));
        link.addEventListener('click', this.onAccountUrlClick.bind(this, link.dataset.accountId, link.dataset.path ?? '', link.dataset.accountActorType), false);
      } else if (link.classList.contains('status-url-link') && ![status.get('uri'), status.get('url')].includes(link.href)) {
        link.setAttribute('title', intl.formatMessage(messages.postByAcct, { acct: link.dataset.statusAccountAcct }));
        link.addEventListener('click', this.onStatusUrlClick.bind(this, link.dataset.statusId, link.dataset.path ?? ''), false);
      } else if (mention) {
        if (mention.get('group', false)) {
          link.addEventListener('click', this.onGroupMentionClick.bind(this, mention), false);
        } else {
          link.addEventListener('click', this.onMentionClick.bind(this, mention), false);
        }
        link.setAttribute('title', mention.get('acct'));
      } else {
        if (!link.getAttribute('title')) {
          link.setAttribute('title', link.href);
        }
        link.classList.add('unhandled-link');
      }

      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    }

    projectLinks(node);

    if (status.get('collapsed', null) === null) {
      let collapsed =
          collapsable
          && onClick
          && node.clientHeight > MAX_HEIGHT
          && status.get('spoiler_text').length === 0;

      if(onCollapsedToggle) onCollapsedToggle(collapsed);

      status.set('collapsed', collapsed);
    }
  }

  handleMouseEnter = ({ currentTarget }) => {
    if (autoPlayEmoji) {
      return;
    }

    const emojis = currentTarget.querySelectorAll('.custom-emoji');

    for (var i = 0; i < emojis.length; i++) {
      let emoji = emojis[i];
      emoji.src = emoji.getAttribute('data-original');
    }
  }

  handleMouseLeave = ({ currentTarget }) => {
    if (autoPlayEmoji) {
      return;
    }

    const emojis = currentTarget.querySelectorAll('.custom-emoji');

    for (var i = 0; i < emojis.length; i++) {
      let emoji = emojis[i];
      emoji.src = emoji.getAttribute('data-static');
    }
  }

  componentDidMount () {
    this._updateStatusLinks();
    this._updateEmojiLinks();
  }

  componentDidUpdate () {
    this._updateStatusLinks();
    this._updateEmojiLinks();

    // The badge callback stays stable, so React does not call it again when
    // the mute display or the image ranges change. Bind the mounted nodes
    // from the ranges recorded for this render.
    this.syncHashtagBadges();
  }

  componentWillUnmount () {
    this._clearEmojiLinks();
  }

  onMentionClick = (mention, e) => {
    if (this.context.router && e.button === 0 && !(e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      this.context.router.history.push(`/accounts/${mention.get('id')}`);
    }
  }

  onGroupMentionClick = (mention, e) => {
    if (this.context.router && e.button === 0 && !(e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      this.context.router.history.push(`/timelines/groups/${mention.get('id')}`);
    }
  }

  isHashtagLink (link) {
    return isHashtagMenuLink(link);
  }

  statusAccountIdentity () {
    const account = this.props.status.get('account');

    if (!account) {
      return { id: '', name: '' };
    }

    if (typeof account === 'string') {
      return { id: account, name: '' };
    }

    if (!account.get) {
      return { id: account.id ? String(account.id) : '', name: '' };
    }

    return {
      id: account.get('id') ? String(account.get('id')) : '',
      name: account.get('username') || account.get('acct') || '',
    };
  }

  hashtagNameFromHref (link) {
    const href = link.getAttribute('href') || '';

    if (!href) {
      return '';
    }

    try {
      const url = new URL(href, window.location.origin);
      const parts = url.pathname.split('/').filter(Boolean);

      // Only the public tag routes. A user named tag must not swallow the
      // next segment and skip the stored HTML.
      if (parts.length !== 2 || (parts[0] !== 'tag' && parts[0] !== 'tags')) {
        return '';
      }

      return decodeURIComponent(parts[1]).replace(/^[#＃]/, '');
    } catch (error) {
      return '';
    }
  }

  // The visible label is already projected. A missing tags/tag segment must
  // not copy that label into the menu identity.
  hashtagAnchorsFromHtml (html) {
    if (typeof html !== 'string' || html === '') {
      return [];
    }

    if (this._hashtagAnchorCache && this._hashtagAnchorCache.has(html)) {
      return this._hashtagAnchorCache.get(html);
    }

    const template = document.createElement('template');

    template.innerHTML = html;
    const anchors = Array.from(template.content.querySelectorAll('a')).filter(isHashtagMenuLink);

    if (this._hashtagAnchorCache) {
      this._hashtagAnchorCache.set(html, anchors);
    }

    return anchors;
  }

  anchorsWithHref (html, href) {
    const cacheKey = `all:${html}`;
    let anchors = this._hashtagAnchorCache && this._hashtagAnchorCache.get(cacheKey);

    if (!anchors) {
      if (typeof html !== 'string' || html === '') {
        anchors = [];
      } else {
        const template = document.createElement('template');

        template.innerHTML = html;
        anchors = Array.from(template.content.querySelectorAll('a'));
      }

      if (this._hashtagAnchorCache) {
        this._hashtagAnchorCache.set(cacheKey, anchors);
      }
    }

    return anchors.filter(anchor => anchor.href === href);
  }

  // Same href, in the order the original HTML rendered them. Projected text
  // is not classified again: a concealed label no longer starts with #.
  hashtagLiveIndex (link) {
    const inTarget = !!link.closest('.status-translation-pair__target');
    const inBody = !!link.closest('.status__content__text');
    const region = inBody ? link.closest('.status__content__text') : link.closest('.status__content');

    if (!region) {
      return 0;
    }

    const live = Array.from(region.querySelectorAll('a')).filter(item => {
      if (item.href !== link.href) {
        return false;
      }

      if (inTarget) {
        return !!item.closest('.status-translation-pair__target');
      }

      if (item.closest('.status-translation-pair__target')) {
        return false;
      }

      return inBody || !item.closest('.status__content__text');
    });
    return live.indexOf(link);
  }

  hashtagOccurrenceIdentity (link) {
    const status = this.props.status;
    const translated = this._hashtagViewMode === 'translated' || (link && link.closest('.status-translation-pair__target'));

    if (!status || !link || translated) {
      return null;
    }

    const html = link.closest('.status__content__text') ? status.get('contentHtml') : status.get('spoilerHtml');
    const index = this.hashtagLiveIndex(link);
    const anchor = index < 0 ? null : this.anchorsWithHref(html, link.href)[index];

    if (!anchor || !isHashtagMenuLink(anchor)) {
      return null;
    }

    return hashtagIdentityFromNode(anchor);
  }

  renderedHashtagAttribute (link, name) {
    const inSpoiler = !link.closest('.status__content__text');
    const inTarget = !!link.closest('.status-translation-pair__target');
    const translated = inTarget || this._hashtagViewMode === 'translated';
    let html;

    if (link.closest('.status-translation-pair__source')) {
      html = inSpoiler ? this._sourceSpoilerHtml : this._sourceBodyHtml;
    } else if (translated) {
      html = inSpoiler ? this._targetSpoilerHtml : this._targetBodyHtml;
    } else {
      html = inSpoiler ? this._sourceSpoilerHtml : this._sourceBodyHtml;
    }

    if (typeof html !== 'string' || html === '') {
      return null;
    }

    const cacheKey = `rendered:${html}`;
    let anchors = this._hashtagAnchorCache && this._hashtagAnchorCache.get(cacheKey);

    if (!anchors) {
      const template = document.createElement('template');

      template.innerHTML = html;
      anchors = Array.from(template.content.querySelectorAll('a'));

      if (this._hashtagAnchorCache) {
        this._hashtagAnchorCache.set(cacheKey, anchors);
      }
    }

    const blockAnchor = link.closest('.status-translation-pair__target') ? this.translatedBlockAnchor(link) : null;
    const index = this.hashtagLiveIndex(link);
    const source = blockAnchor || (index < 0 ? null : anchors.filter(anchor => anchor.href === link.href)[index]);

    if (!source || !source.hasAttribute(name)) {
      return null;
    }

    return source.getAttribute(name) || '';
  }

  hashtagNameFromAnchor (anchor) {
    return hashtagIdentityFromNode(anchor).name;
  }

  // The stored original, not the projected label or the translated wording.
  // A bilingual block repeats the href, so the two copies are not two
  // occurrences of the original HTML.
  hashtagNameFromUnprojectedHtml (link) {
    const status = this.props.status;

    if (!status) {
      return '';
    }

    const html = link.closest('.status__content__text') ? status.get('contentHtml') : status.get('spoilerHtml');
    const same = this.hashtagAnchorsFromHtml(html).filter(anchor => anchor.href === link.href);

    if (same.length === 0) {
      return '';
    }

    const identities = same.map(anchor => hashtagIdentityFromNode(anchor));
    const names = identities.map(identity => identity.name);
    const nonempty = names.filter(Boolean);
    const unique = nonempty.filter((entry, index) => nonempty.indexOf(entry) === index);
    const translated = this._hashtagViewMode === 'translated' || link.closest('.status-translation-pair__target');

    // A translation can reuse one original name only when every source copy
    // has that same nonempty name. An empty neighbor stays an ordinary link.
    if (translated) {
      if (nonempty.length === names.length && unique.length === 1) {
        return identities.find(identity => identity.name === unique[0]).name;
      }

      return '';
    }

    if (names.length === 1) {
      return names[0];
    }

    // Count the original side of this content area, not one source paragraph.
    // A later paragraph is also index 0 inside its own pair, but it is not
    // the first name in the stored HTML. The spoiler stays out of the body.
    const nameIndex = this.hashtagLiveIndex(link);
    const htmlAnchors = this.anchorsWithHref(html, link.href);
    const anchor = nameIndex < 0 ? null : htmlAnchors[nameIndex];

    if (!anchor || !isHashtagMenuLink(anchor)) {
      return '';
    }

    return this.hashtagNameFromAnchor(anchor);
  }

  hashtagMenuImages (link) {
    const status = this.props.status;

    if (!status || !link) {
      return [];
    }

    const html = link.closest('.status__content__text') ? status.get('contentHtml') : status.get('spoilerHtml');
    const index = this.hashtagLiveIndex(link);
    const anchor = index < 0 ? null : this.anchorsWithHref(html, link.href)[index];
    const identity = anchor ? hashtagIdentityFromNode(anchor) : null;

    return identity && identity.images ? identity.images : [];
  }

  hashtagNameFromTags (link) {
    const tags = this.props.status && this.props.status.get('tags');
    const href = link.getAttribute('href') || '';

    if (!tags || typeof tags.find !== 'function' || !href) {
      return '';
    }

    const match = tags.find(tag => {
      const url = tag.get('url') || '';

      return url !== '' && url === href;
    });

    if (!match) {
      return '';
    }

    const fromTags = String(match.get('name') || '').replace(/^[#＃]/, '');
    const html = link.closest('.status__content__text') ? this.props.status.get('contentHtml') : this.props.status.get('spoilerHtml');
    const shared = this.hashtagAnchorsFromHtml(html).filter(anchor => anchor.href === link.href).length > 1;

    if (!shared) {
      return fromTags;
    }

    const fromHtml = this.hashtagNameFromUnprojectedHtml(link);

    return fromHtml && sameHashtagName(fromHtml, fromTags) ? fromTags : '';
  }

  hashtagImageRanges (link) {
    const trusted = this.hashtagNameFromHref(link) || this.hashtagNameFromTags(link);
    const status = this.props.status;

    if (!status) {
      return [];
    }

    const html = link.closest('.status__content__text') ? status.get('contentHtml') : status.get('spoilerHtml');
    const same = this.hashtagAnchorsFromHtml(html).filter(anchor => anchor.href === link.href);
    const identities = same.map(anchor => hashtagIdentityFromNode(anchor));
    const translated = this._hashtagViewMode === 'translated' || link.closest('.status-translation-pair__target');
    const rangesFor = identity => {
      if (!identity) {
        return [];
      }

      if (!trusted) {
        return identity.imageRanges || [];
      }

      return alignHashtagRanges(identity.name, trusted, identity.imageRanges || []);
    };
    const concealed = name => (name ? [[0, name.length]] : []);

    if (translated) {
      const pool = trusted
        ? identities.filter(identity => identity.name && sameHashtagName(identity.name, trusted))
        : identities.filter(identity => identity.name);

      if (pool.length === 0) {
        return [];
      }

      // A translation can reuse one source spelling. Different tags stay unnamed.
      if (!trusted) {
        const unique = pool.map(identity => identity.name).filter((entry, index, list) => list.indexOf(entry) === index);

        if (unique.length !== 1 || pool.length !== identities.length) {
          return [];
        }
      }

      const aligned = pool.map(identity => alignHashtagRanges(identity.name, trusted || identity.name, identity.imageRanges || []));
      const withImages = pool.some(identity => (identity.imageRanges || []).length > 0);
      const first = aligned[0] || [];

      // Same name, different image positions: do not guess, and do not write
      // the raw shortcode into the translated link.
      if (!aligned.every(ranges => rangesAgree(ranges, first))) {
        return withImages ? concealed(trusted || pool[0].name) : [];
      }

      return first;
    }

    const rangeIndex = this.hashtagLiveIndex(link);
    const anchor = rangeIndex < 0 ? null : this.anchorsWithHref(html, link.href)[rangeIndex];

    if (!anchor || !isHashtagMenuLink(anchor)) {
      return [];
    }

    return rangesFor(hashtagIdentityFromNode(anchor));
  }

  // A omitted identical target shifts later links. The pair index is the block
  // that actually rendered this link.
  translatedBlockAnchor (link) {
    const pair = link && link.closest && link.closest('.status-translation-pair');
    const blockIndex = pair ? Number(pair.getAttribute('data-block-index')) : NaN;

    if (!pair || Number.isNaN(blockIndex) || typeof this._sourceBodyHtml !== 'string' || typeof this._targetBodyHtml !== 'string') {
      return null;
    }

    const pairs = pairTranslationBlocks(this._sourceBodyHtml, this._targetBodyHtml, '', '');
    const block = pairs[blockIndex];

    if (!block || typeof block.targetHtml !== 'string') {
      return null;
    }

    const anchors = this.anchorsWithHref(block.targetHtml, link.href);

    return anchors.length === 1 ? anchors[0] : null;
  }

  // The translated anchor can be the only place an emoji image appears.
  // Its ranges describe that label. The menu action keeps the source name.
  translatedImageIdentity (link) {
    const translated = this._hashtagViewMode === 'translated' || (link && link.closest('.status-translation-pair__target'));

    if (!translated || !link) {
      return null;
    }

    const inSpoiler = !link.closest('.status__content__text');
    const html = inSpoiler ? this._targetSpoilerHtml : this._targetBodyHtml;

    if (typeof html !== 'string' || html === '') {
      return null;
    }

    const blockAnchor = this.translatedBlockAnchor(link);
    const index = this.hashtagLiveIndex(link);
    const anchor = blockAnchor || (index < 0 ? null : this.anchorsWithHref(html, link.href)[index]);

    if (!anchor || !isHashtagMenuLink(anchor)) {
      return null;
    }

    const identity = hashtagIdentityFromNode(anchor);

    if (!identity.imageRanges || identity.imageRanges.length === 0) {
      return null;
    }

    return identity;
  }

  projectHashtagLinkLabels (link, name, imageRanges) {
    if (!link) {
      return;
    }

    const suppressing = !!(this.props.emojiMuteTextIndex && this.props.emojiMuteTextIndex.suppressAll === true);

    ['title', 'aria-label', 'aria-description', 'aria-valuetext'].forEach(attr => {
      const original = this.renderedHashtagAttribute(link, attr);
      const current = link.getAttribute(attr);
      const base = original === null ? current : original;

      if (!base) {
        return;
      }

      if (!suppressing) {
        if (original !== null && original !== current) {
          link.setAttribute(attr, original);
        }

        return;
      }

      const captured = (base.match(/[#＃]\s*([^\s#＃]+)/) || [])[1] || '';
      // The first #token can include a sentence period, or be a different tag.
      // A failed alignment keeps this link's own name and image ranges.
      const spelling = captured.replace(/[.,!?;)\]。、…]+$/u, '');
      const aligned = spelling ? alignHashtagRanges(name, spelling, imageRanges || []) : [];
      const matched = aligned.length > 0;
      const labelName = matched ? spelling : (name || spelling);
      const ranges = matched ? aligned : (imageRanges || []);
      const next = projectConcealedHashtagText(base, labelName, ranges);

      if (next !== current) {
        link.setAttribute(attr, next);
      }
    });
  }

  markHashtagLink (link) {
    const name = this.hashtagNameFromHref(link) || this.hashtagNameFromTags(link) || this.hashtagNameFromUnprojectedHtml(link);
    const imageRanges = this.hashtagImageRanges(link);

    // No trusted name. Drop a binding left by an older status payload.
    // The href stays, so an ordinary or modified click still opens it.
    if (!name) {
      link.removeAttribute('data-menu-hashtag');
      const translatedImages = this.translatedImageIdentity(link);

      bindHashtagMenuName(link, '', this.props.emojiMuteTextIndex, [], translatedImages);

      if (translatedImages) {
        this.projectHashtagLinkLabels(link, translatedImages.name, translatedImages.imageRanges);
      }

      syncOpenHashtagMenu(link);
      return;
    }

    const { id, name: accountName } = this.statusAccountIdentity();
    const translatedImages = this.translatedImageIdentity(link);

    const menuImages = this.hashtagMenuImages(link);
    const menuLabel = translatedImages
      ? {
        name: translatedImages.name,
        imageRanges: translatedImages.imageRanges || [],
        images: translatedImages.images || [],
        actionImages: menuImages,
      }
      : { name, imageRanges, images: menuImages };

    link.setAttribute('data-menu-hashtag', bindHashtagMenuName(link, name, this.props.emojiMuteTextIndex, imageRanges, menuLabel));
    const occurrence = this.hashtagOccurrenceIdentity(link);
    let labelName = occurrence && occurrence.name ? occurrence.name : name;
    let labelRanges = occurrence && occurrence.imageRanges && occurrence.imageRanges.length > 0
      ? occurrence.imageRanges
      : imageRanges;

    if (translatedImages) {
      labelName = translatedImages.name;
      labelRanges = translatedImages.imageRanges;
    }

    this.projectHashtagLinkLabels(link, labelName, labelRanges);
    syncOpenHashtagMenu(link);

    if (id) {
      link.setAttribute('data-account-id', id);
    }

    if (accountName) {
      link.setAttribute('data-account-name', accountName);
    }

    const statusId = this.props.status.get('id');

    if (statusId) {
      link.setAttribute('data-status-id', statusId);
    }
  }

  onAccountUrlClick = (accountId, path, accountActorType, e) => {
    if (this.context.router && e.button === 0 && !(e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      this.context.router.history.push(`${accountActorType === 'Group' ? '/timelines/groups/' : '/accounts/'}${accountId}${path}`);
    }
  }

  onStatusUrlClick = (statusId, path, e) => {
    if (this.context.router && e.button === 0 && !(e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      this.context.router.history.push(`/statuses/${statusId}${path}`);
    }
  }

  onQuoteClick = (statusId, e) => {
    let statusUrl = `/statuses/${statusId}`;

    if (this.context.router && e.button === 0) {
      e.preventDefault();
      this.context.router.history.push(statusUrl);
    }
  }

  onReferenceLinkClick = (statusId, e) => {
    if (this.context.router && e.button === 0 && !(e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      this.context.router.history.push(`/statuses/${statusId}/references`);
    }
  }

  onCustomEmojiUrlClick = (shortcode, domain, e) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey) return;
    if (openInlineEmojiMenu(e.currentTarget, {
      source: 'inline_status',
      statusId: this.props.status.get('id'),
      accountId: this.statusAccountIdentity().id,
    })) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (this.context.router) {
      e.preventDefault();
      this.context.router.history.push(`/emoji_detail/${shortcode}${domain ? `@${domain}` : ''}`);
    }
  }

  handleMouseDown = (e) => {
    this.startXY = [e.clientX, e.clientY];
  }

  handleMouseUp = (e) => {
    if (!this.startXY) {
      return;
    }

    // Opening the emoji menu must not also open the containing status.
    if (e.target?.closest?.('.custom-emoji')) {
      this.startXY = null;
      return;
    }

    const [ startX, startY ] = this.startXY;
    const [ deltaX, deltaY ] = [Math.abs(e.clientX - startX), Math.abs(e.clientY - startY)];

    let element = e.target;
    while (element) {
      if (element.localName === 'button' || element.localName === 'a' || element.localName === 'label') {
        return;
      }
      element = element.parentNode;
    }

    if (deltaX + deltaY < 5 && e.button === 0 && this.props.onClick) {
      this.props.onClick();
    }

    this.startXY = null;
  }

  translationSubject = () => translationStateStatus(this.props.status, this.props.translationWrapper);

  // Content stays on the displayed status. A personal boost stores its
  // translation on the wrapper, which is the id the API authorized.
  translationViewStatus = () => translationDisplayStatus(this.props.status, this.props.translationWrapper);

  viewerPair = () => viewerTranslationPair(this.props.status, this.props.translationAssumption, this.props.intl.locale, this.props.translationTarget);

  currentCapability = () => translationCapability(this.props.status, this.viewerPair(), this.props.languages, {
    loggedIn: !!me,
    privateContentAllowed: translationPrivateContentAllowed,
    viewerAccountId: me,
    wrapper: this.props.translationWrapper,
  });

  handleTranslate = (mode) => {
    if (!this.props.onTranslate) {
      return;
    }

    const matchesRequest = sameLanguagePair(this.viewerPair(), translationRequestPair(this.translationViewStatus(), this.props.intl.locale));

    if (mode !== 'original' && !matchesRequest && !this.currentCapability().pairSupported) {
      return;
    }

    this.props.onTranslate(mode);
  }

  handleSourceLanguage = (source) => {
    if (this.props.onTranslationAssumption && source !== this.viewerPair().source) {
      this.props.onTranslationAssumption(this.translationSubject().get('id'), source);
    }
  }

  handleTargetLanguage = (target) => {
    if (this.props.onTranslationTarget && target !== this.viewerPair().target) {
      this.props.onTranslationTarget(target);
    }
  }

  handleExpandHashtags = () => {
    this.setState({ hashtagsExpanded: true });
  }

  badgeRefFor (name, index, imageRanges, images) {
    if (!this._badgeRefs) {
      this._badgeRefs = new Map();
    }

    const key = `${index}:${name}`;

    if (!this._badgeRanges) {
      this._badgeRanges = new Map();
    }

    if (!this._badgeImages) {
      this._badgeImages = new Map();
    }

    this._badgeRanges.set(key, imageRanges || []);
    this._badgeImages.set(key, images || []);

    let ref = this._badgeRefs.get(key);

    if (!ref) {
      ref = node => {
        if (!this._badgeNodes) {
          this._badgeNodes = new Map();
        }

        if (!node) {
          this._badgeNodes.delete(key);
          return;
        }

        const imageRanges = this._badgeRanges ? (this._badgeRanges.get(key) || []) : [];
        const images = this._badgeImages ? (this._badgeImages.get(key) || []) : [];

        this._badgeNodes.set(key, { node, name, imageRanges, images });
        bindHashtagMenuName(node, name, this.props.emojiMuteTextIndex, imageRanges, { name, imageRanges, images });
      };
      this._badgeRefs.set(key, ref);
    }

    return ref;
  }

  syncHashtagBadges () {
    if (!this._badgeNodes) {
      return;
    }

    this._badgeNodes.forEach((entry, key) => {
      const imageRanges = this._badgeRanges ? (this._badgeRanges.get(key) || []) : [];
      const images = this._badgeImages ? (this._badgeImages.get(key) || []) : [];

      if (entry.node.isConnected) {
        bindHashtagMenuName(entry.node, entry.name, this.props.emojiMuteTextIndex, imageRanges, { name: entry.name, imageRanges, images });
        this._badgeNodes.set(key, { node: entry.node, name: entry.name, imageRanges, images });
        syncOpenHashtagMenu(entry.node);
      }
    });
  }

  renderHashtagBadges (hashtags, visible) {
    if (!visible || !hashtags || hashtags.length === 0) {
      return null;
    }

    const { hashtagsExpanded } = this.state;
    const collapse = !hashtagsExpanded && hashtags.length >= HASHTAG_COLLAPSE_THRESHOLD;
    const revealedHashtags = collapse ? hashtags.slice(0, VISIBLE_COLLAPSED_HASHTAGS) : hashtags;
    const { id: accountId, name: accountName } = this.statusAccountIdentity();
    const statusId = this.props.status.get('id');

    return (
      <div className='status__content__hashtag-badges'>
        {revealedHashtags.map((hashtag, index) => {
          const name = (hashtag.name || '').replace(/^[#＃]/, '');
          const imageRanges = hashtag.imageRanges || [];

          return (
            <a
              key={`${hashtag.name}:${index}`}
              href={hashtag.href || undefined}
              className='status__content__hashtag-badge status-link'
              target='_blank'
              rel='noopener noreferrer'
              ref={this.badgeRefFor(name, index, imageRanges, hashtag.images || [])}
              data-menu-hashtag={hashtagMenuDomName(name, this.props.emojiMuteTextIndex, imageRanges)}
              data-account-id={accountId || undefined}
              data-account-name={accountName || undefined}
              data-status-id={statusId || undefined}
            >
              {`${((hashtag.text || '').match(/^[#＃]/) || ['#'])[0]}${projectHashtagLabel(name, imageRanges, this.props.emojiMuteTextIndex, hashtag.images)}`}
            </a>
          );
        })}
        {collapse && (
          <button type='button' className='status__content__hashtag-more' onClick={this.handleExpandHashtags}>
            <FormattedMessage id='hashtags.and_other' defaultMessage='…and {count, plural, other {# more}}' values={{ count: hashtags.length - VISIBLE_COLLAPSED_HASHTAGS }} />
          </button>
        )}
      </div>
    );
  }

  renderMainText (viewMode, sourceHtml, targetHtml, sourceLang, targetLang, visible = true) {
    const textClass = classnames('status__content__text', {
      'status__content__text--visible': visible,
      'translate': viewMode !== 'bilingual',
    });

    if (viewMode === 'bilingual') {
      return (
        <BilingualContent
          className={textClass}
          sourceHtml={sourceHtml}
          targetHtml={targetHtml}
          sourceLang={sourceLang}
          targetLang={targetLang}
        />
      );
    }

    const showTranslation = viewMode === 'translated' && targetHtml;
    const html = showTranslation ? targetHtml : sourceHtml;
    const lang = showTranslation ? (targetLang || sourceLang) : sourceLang;

    return (
      <div className={textClass} lang={lang} dangerouslySetInnerHTML={{ __html: html }} />
    );
  }

  renderSpoilerText (viewMode, sourceHtml, targetHtml, sourceLang, targetLang) {
    if (viewMode === 'bilingual' && targetHtml) {
      return (
        <React.Fragment>
          <span className='status-translation-pair__source translate' lang={sourceLang} dir='auto' dangerouslySetInnerHTML={{ __html: sourceHtml }} />
          {' '}
          <span className='status-translation-pair__target' lang={targetLang} dir='auto' dangerouslySetInnerHTML={{ __html: targetHtml }} />
        </React.Fragment>
      );
    }

    const showTranslation = viewMode === 'translated' && targetHtml;
    const html = showTranslation ? targetHtml : sourceHtml;
    const lang = showTranslation ? (targetLang || sourceLang) : sourceLang;

    return <span dangerouslySetInnerHTML={{ __html: html }} lang={lang} className='translate' />;
  }

  handleSpoilerClick = (e) => {
    e.preventDefault();

    if (this.props.onExpandedToggle) {
      // The parent manages the state
      this.props.onExpandedToggle();
    } else {
      this.setState({ hidden: !this.state.hidden });
    }
  }

  setRef = (c) => {
    this.node = c;
  }

  render () {
    const { status, quote, intl, compactCard } = this.props;

    const hidden = this.props.onExpandedToggle ? !this.props.expanded : this.state.hidden;
    const renderReadMore = this.props.onClick && status.get('collapsed');
    const renderViewThread = this.props.showThread && (
      status.get('in_reply_to_id') && status.get('in_reply_to_account_id') === status.getIn(['account', 'id'])
    );
    const renderShowPoll = !compactCard && !!status.get('poll');
    const translated = this.translationViewStatus();
    const viewerPair = this.viewerPair();
    const requestPair = translationRequestPair(translated, intl.locale);
    const pairMatchesRequest = sameLanguagePair(viewerPair, requestPair);
    const capability = this.currentCapability();
    const showResult = !!translated.get('translation') && pairMatchesRequest;

    const translationView = statusTranslationView(translated);
    const viewMode = pairMatchesRequest ? translationView.mode : 'original';

    this._hashtagViewMode = viewMode;
    const sourceLang = pairMatchesRequest ? (translationView.sourceLang || status.get('language') || '') : (status.get('language') || '');
    const targetLang = translationView.targetLang;
    const sourceHtml = status.get('contentHtml');
    const targetHtml = translated.getIn(['translation', 'contentHtml']);
    const sourceHashtagParts = typeof sourceHtml === 'string'
      ? computeStatusHashtagBadges(sourceHtml, status.get('tags'))
      : { html: sourceHtml, hashtags: [], trailing: [] };
    const sourceBodyHtml = sourceHashtagParts.html;
    const targetBodyHtml = (viewMode === 'translated' || viewMode === 'bilingual') && typeof targetHtml === 'string'
      ? stripMatchingTrailingHashtags(sourceHashtagParts.trailing, targetHtml)
      : targetHtml;
    const contentVisible = status.get('spoiler_text').length === 0 || !hidden;
    const hashtagBadges = this.renderHashtagBadges(sourceHashtagParts.hashtags, contentVisible);
    const sourceSpoilerHtml = status.get('spoilerHtml');
    const targetSpoilerHtml = translated.getIn(['translation', 'spoilerHtml']);

    this._sourceBodyHtml = sourceBodyHtml;
    this._sourceSpoilerHtml = sourceSpoilerHtml;
    this._targetBodyHtml = targetBodyHtml;
    this._targetSpoilerHtml = targetSpoilerHtml;
    // Mute replacement is a view of the stored HTML. Hashtag badges stay on
    // the original string, and the status record is not rewritten.
    const presentHtml = html => replaceEmojiInDisplayHtml(html, this.props.emojiMuteTextIndex);
    const displaySourceHtml = presentHtml(sourceBodyHtml);
    const displayTargetHtml = presentHtml(targetBodyHtml);
    const displaySourceSpoilerHtml = presentHtml(sourceSpoilerHtml);
    const displayTargetSpoilerHtml = presentHtml(targetSpoilerHtml);
    const language = viewMode === 'original' ? sourceLang : (targetLang || sourceLang);
    const preferredMode = this.props.translationPreferredMode || this.props.acceptedTranslationPreferredMode || translationPreferredMode;
    const barVisibility = this.props.acceptedTranslationBarVisibility || translationBarVisibility;
    const classNames = classnames('status__content', {
      'status__content--with-action': this.props.onClick && this.context.router,
      'status__content--with-spoiler': status.get('spoiler_text').length > 0,
      'status__content--collapsed': renderReadMore,
    });

    const showThreadButton = (
      <button className='status__content__read-more-button' onClick={this.props.onClick}>
        <FormattedMessage id='status.show_thread' defaultMessage='Show thread' />
      </button>
    );

    const readMoreButton = (
      <button className='status__content__read-more-button' onClick={this.props.onClick} key='read-more'>
        <FormattedMessage id='status.read_more' defaultMessage='Read more' /><Icon id='angle-right' fixedWidth />
      </button>
    );

    const showPollButton = (
      <button className='status__content__read-more-button' onClick={this.props.onClick} key='show-poll'>
        <FormattedMessage id='status.show_poll' defaultMessage='Show poll' /><Icon id='angle-right' fixedWidth />
      </button>
    );

    const pollContainer = (
      <PollContainer pollId={status.get('poll')} lang={language} sourceLang={sourceLang} targetLang={targetLang} translationMode={viewMode} disabled={disableReactions} />
    );

    const mainText = this.renderMainText(viewMode, displaySourceHtml, displayTargetHtml, sourceLang, targetLang, contentVisible);
    const spoilerText = this.renderSpoilerText(viewMode, displaySourceSpoilerHtml, displayTargetSpoilerHtml, sourceLang, targetLang);

    const translateButton = !compactCard && translationBarEffectivelyVisible({
      visibility: barVisibility,
      revealed: this.props.translationBarRevealed,
      source: viewerPair.source,
      target: viewerPair.target,
      translationLanguages: this.props.languages,
    }) && (
      <TranslationBar
        status={translated}
        translation={translated.get('translation')}
        mode={viewMode}
        pending={translationView.pending}
        preferredMode={preferredMode}
        viewerSource={viewerPair.source}
        viewerTarget={viewerPair.target}
        detectedSource={showResult ? (translated.getIn(['translation', 'detected_source_language']) || '') : ''}
        showResult={showResult}
        translationLanguages={this.props.languages}
        targetLanguageUsage={this.props.translationTargetUsage}
        pairSupported={capability.pairSupported}
        languagesKnown={capability.languagesKnown}
        statusTranslatable={capability.allowsRequest}
        canRequest={!!this.props.onTranslate}
        onSelect={this.handleTranslate}
        onChangeSource={this.handleSourceLanguage}
        onChangeTarget={this.handleTargetLanguage}
        intl={intl}
      />
    );

    if (status.get('spoiler_text').length > 0) {
      let mentionsPlaceholder = '';

      const mentionLinks = status.get('mentions').map(item => (
        <Permalink to={`${(item.get('group', false)) ? '/timelines/groups/' : '/accounts/'}${item.get('id')}`} href={item.get('url')} key={item.get('id')} className='mention'>
          @<span>{item.get('username')}</span>
        </Permalink>
      )).reduce((aggregate, item) => [...aggregate, item, ' '], []);

      const toggleText = hidden ? <FormattedMessage id='status.show_more' defaultMessage='Show more' /> : <FormattedMessage id='status.show_less' defaultMessage='Show less' />;

      if (hidden) {
        mentionsPlaceholder = <div>{mentionLinks}</div>;
      }

      return (
        <div className={classNames} ref={this.setRef} tabIndex='0' onMouseDown={this.handleMouseDown} onMouseUp={this.handleMouseUp} onMouseEnter={this.handleMouseEnter} onMouseLeave={this.handleMouseLeave}>
          <p style={{ marginBottom: hidden && status.get('mentions').isEmpty() ? '0px' : null }}>
            {spoilerText}
            {' '}
            <button tabIndex='0' className={`status__content__spoiler-link ${hidden ? 'status__content__spoiler-link--show-more' : 'status__content__spoiler-link--show-less'}`} onClick={this.handleSpoilerClick}>{toggleText}</button>
          </p>

          {mentionsPlaceholder}

          {React.cloneElement(mainText, { tabIndex: !hidden ? 0 : null })}
          {hashtagBadges}

          {!hidden && renderShowPoll && quote ? showPollButton : pollContainer}

          {renderViewThread && showThreadButton}
          {translateButton}
        </div>
      );
    } else if (this.props.onClick) {
      const output = [
        <div className={classNames} ref={this.setRef} tabIndex='0' onMouseDown={this.handleMouseDown} onMouseUp={this.handleMouseUp} key='status-content' onMouseEnter={this.handleMouseEnter} onMouseLeave={this.handleMouseLeave}>
          {mainText}
          {hashtagBadges}

          {renderShowPoll && quote ? showPollButton : pollContainer}

          {renderViewThread && showThreadButton}
          {translateButton}
        </div>,
      ];

      if (renderReadMore) {
        output.push(readMoreButton);
      }

      return output;
    } else {
      return (
        <div className={classNames} ref={this.setRef} tabIndex='0' onMouseEnter={this.handleMouseEnter} onMouseLeave={this.handleMouseLeave}>
          {mainText}
          {hashtagBadges}

          {renderShowPoll && quote ? showPollButton : pollContainer}

          {renderViewThread && showThreadButton}
          {translateButton}
        </div>
      );
    }
  }

}

export default injectIntl(connect(mapStateToProps, mapDispatchToProps)(StatusContent));
