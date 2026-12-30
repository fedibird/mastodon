import React from 'react';
import { Link } from 'react-router-dom';
import PropTypes from 'prop-types';
import ImmutablePropTypes from 'react-immutable-proptypes';
import { List as ImmutableList } from 'immutable';
import { defineMessages, injectIntl } from 'react-intl';
import classNames from 'classnames';
import Overlay from 'react-overlays/Overlay';
import CustomEmojiText from 'mastodon/components/custom_emoji_text';
import Icon from 'mastodon/components/icon';
import { createOverlayRefBridge } from '../overlay_ref';
import { textNeedsCustomEmojiCatalog } from 'mastodon/features/emoji/custom_emoji_demand';
import { claimEscape } from 'mastodon/utils/overlay_layers';
import { fullscreenOverlayContainer } from 'mastodon/utils/overlay_portal';

const messages = defineMessages({
  label: { id: 'compose_form.posting_style.label', defaultMessage: 'Posting style' },
  usual: { id: 'compose_form.posting_style.usual', defaultMessage: 'Usual settings' },
  placeOnly: { id: 'compose_form.posting_style.place_only', defaultMessage: 'This place only' },
  none: { id: 'compose_form.posting_style.none', defaultMessage: 'No style' },
  noneHint: { id: 'compose_form.posting_style.none_hint', defaultMessage: 'Don’t apply a posting style' },
  defaultStar: { id: 'compose_form.posting_style.default_star', defaultMessage: 'Save as the default for this place' },
  defaultStarOn: { id: 'compose_form.posting_style.default_star_on', defaultMessage: 'Remove the default for this place' },
  settings: { id: 'compose_form.posting_style.settings', defaultMessage: 'Posting style settings' },
  destination: { id: 'compose_form.posting_style.destination', defaultMessage: 'Destination {label}' },
  explicitNone: { id: 'compose_form.posting_style.explicit_none', defaultMessage: 'Post without a style' },
  applyStyle: { id: 'compose_form.posting_style.apply_style', defaultMessage: 'Use {name}' },
  pending: { id: 'compose_form.posting_style.pending', defaultMessage: 'Checking the destination' },
  failed: { id: 'compose_form.posting_style.failed', defaultMessage: 'Can’t post because the destination could not be verified' },
  failedError: { id: 'compose_form.posting_style.failed_error', defaultMessage: 'Couldn’t reach the destination. Choose the style again or retry.' },
  failedUnsupported: { id: 'compose_form.posting_style.failed_unsupported', defaultMessage: 'This destination isn’t supported, so you can’t post.' },
  retry: { id: 'compose_form.posting_style.retry', defaultMessage: 'Retry' },
  catalogFailed: { id: 'compose_form.posting_style.catalog_failed', defaultMessage: 'Couldn’t load posting styles.' },
  catalogRetry: { id: 'compose_form.posting_style.catalog_retry', defaultMessage: 'Reload posting styles' },
  catalogLoading: { id: 'compose_form.posting_style.catalog_loading', defaultMessage: 'Loading posting styles' },
  defaultLabel: { id: 'compose_form.posting_style.default_label', defaultMessage: 'Default for this place' },
  defaultUse: { id: 'compose_form.posting_style.default_use', defaultMessage: 'Always use this style here' },
  defaultNone: { id: 'compose_form.posting_style.default_none', defaultMessage: 'Don’t use a style here' },
  defaultAuto: { id: 'compose_form.posting_style.default_auto', defaultMessage: 'Return to automatic selection' },
  defaultSaved: { id: 'compose_form.posting_style.default_saved', defaultMessage: 'This place uses this style by default' },
  defaultNoneSaved: { id: 'compose_form.posting_style.default_none_saved', defaultMessage: 'This place does not use a style' },
  defaultUnavailable: { id: 'compose_form.posting_style.default_unavailable', defaultMessage: 'The saved style for this place isn’t available' },
  defaultMark: { id: 'compose_form.posting_style.default_mark', defaultMessage: 'Default' },
  defaultSaving: { id: 'compose_form.posting_style.default_saving', defaultMessage: 'Saving the default for this place' },
  defaultFailed: { id: 'compose_form.posting_style.default_failed', defaultMessage: 'Couldn’t save the default for this place.' },
  defaultLoadFailed: { id: 'compose_form.posting_style.default_load_failed', defaultMessage: 'Couldn’t load the default for this place.' },
  defaultRetry: { id: 'compose_form.posting_style.default_retry', defaultMessage: 'Reload the default for this place' },
  defaultBlocked: { id: 'compose_form.posting_style.default_blocked', defaultMessage: 'This draft’s destination isn’t confirmed, so the default for this place can’t be changed.' },
  unapplied: { id: 'compose_form.posting_style.unapplied', defaultMessage: 'Not applied: {fields}' },
  conflict: { id: 'compose_form.posting_style.conflict', defaultMessage: 'Can’t post because visibility does not meet the destination' },
  fieldPrivacy: { id: 'compose_form.posting_style.field.privacy', defaultMessage: 'visibility' },
  fieldLanguage: { id: 'compose_form.posting_style.field.language', defaultMessage: 'language' },
  fieldSpoiler: { id: 'compose_form.posting_style.field.spoiler', defaultMessage: 'content warning' },
  fieldSensitive: { id: 'compose_form.posting_style.field.sensitive', defaultMessage: 'sensitive media' },
  fieldDestination: { id: 'compose_form.posting_style.field.destination', defaultMessage: 'destination' },
  once: { id: 'compose_form.posting_style.once', defaultMessage: 'Only for this post' },
  usageOnce: { id: 'compose_form.posting_style.usage_once', defaultMessage: 'Only for this post. After posting, returns to {target}.' },
  usageKeep: { id: 'compose_form.posting_style.usage_keep', defaultMessage: 'Keep using this choice after posting.' },
  keepAction: { id: 'compose_form.posting_style.usage_keep_action', defaultMessage: 'Keep using' },
  onceAction: { id: 'compose_form.posting_style.usage_once_action', defaultMessage: 'Only this post' },
  returnUsual: { id: 'compose_form.posting_style.return_usual', defaultMessage: 'Return to the usual style' },
  saveUsual: { id: 'compose_form.posting_style.save_usual', defaultMessage: 'Set as usual style' },
  returnPlace: { id: 'compose_form.posting_style.return_place', defaultMessage: 'This place’s default: {target}' },
  returnDedicated: { id: 'compose_form.posting_style.return_dedicated', defaultMessage: 'The style for this place: {target}' },
  returnGlobal: { id: 'compose_form.posting_style.return_global', defaultMessage: 'Usual style: {target}' },
  returnNone: { id: 'compose_form.posting_style.return_none', defaultMessage: 'No style' },
  resolving: { id: 'compose_form.posting_style.resolving', defaultMessage: 'Checking the usual style' },
  resolveFailed: { id: 'compose_form.posting_style.resolve_failed', defaultMessage: 'Couldn’t load the usual style.' },
  resolveRetry: { id: 'compose_form.posting_style.resolve_retry', defaultMessage: 'Retry loading the usual style' },
  usualUnavailable: { id: 'compose_form.posting_style.usual_unavailable', defaultMessage: 'The usual style isn’t available' },
  placeUnavailable: { id: 'compose_form.posting_style.place_unavailable', defaultMessage: 'The saved style for this place isn’t available' },
  context: { id: 'compose_form.posting_style.context', defaultMessage: 'Posting destination' },
  selected: { id: 'compose_form.posting_style.selected', defaultMessage: 'Selected' },
});

const StyleIcon = ({ icon, customEmojis }) => {
  if (!icon) {
    return null;
  }

  const emojis = customEmojis && customEmojis.reduce ? customEmojis : ImmutableList();

  return (
    <span className='compose-form__style-icon' aria-hidden='true'>
      <CustomEmojiText text={String(icon)} customEmojis={emojis} />
    </span>
  );
};

StyleIcon.propTypes = {
  icon: PropTypes.string,
  customEmojis: ImmutablePropTypes.list,
};

const fieldMessage = {
  privacy: messages.fieldPrivacy,
  language: messages.fieldLanguage,
  spoiler: messages.fieldSpoiler,
  sensitive: messages.fieldSensitive,
  destination: messages.fieldDestination,
};

let pickerSequence = 0;

const destinationLabel = style => {
  if (!style || !style.getIn) {
    return null;
  }

  const kind = style.getIn(['target', 'kind']);
  const label = style.getIn(['target', 'label']);

  if (kind === 'none' || !label) {
    return null;
  }

  return label;
};

class UserPostingStylePicker extends React.PureComponent {

  static propTypes = {
    intl: PropTypes.object.isRequired,
    styles: ImmutablePropTypes.list,
    selectedId: PropTypes.string,
    snapshot: ImmutablePropTypes.map,
    unapplied: ImmutablePropTypes.list,
    destinationStatus: PropTypes.string,
    destinationFailure: PropTypes.string,
    visibilityConflict: PropTypes.bool,
    onSelect: PropTypes.func.isRequired,
    onRetry: PropTypes.func,
    onSaveDefault: PropTypes.func,
    onUseNoStyle: PropTypes.func,
    onResetDefault: PropTypes.func,
    onRetryAssignment: PropTypes.func,
    emptyLabel: PropTypes.oneOf(['usual', 'place']),
    compact: PropTypes.bool,
    showDefaults: PropTypes.bool,
    assignmentFetchStatus: PropTypes.string,
    assignmentStatus: PropTypes.string,
    assignmentStyleId: PropTypes.string,
    assignmentFailure: PropTypes.string,
    defaultsBlocked: PropTypes.bool,
    header: PropTypes.bool,
    showStyleControls: PropTypes.bool,
    contextDetails: PropTypes.node,
    placeLabel: PropTypes.string,
    customEmojis: ImmutablePropTypes.list,
    catalogFailed: PropTypes.bool,
    catalogRefreshFailed: PropTypes.bool,
    catalogLoading: PropTypes.bool,
    onRetryCatalog: PropTypes.func,
    usageMode: PropTypes.string,
    selectionKind: PropTypes.string,
    resolvingUsual: PropTypes.bool,
    resolutionPhase: PropTypes.string,
    resolutionScope: PropTypes.string,
    returnStyleName: PropTypes.string,
    onNeedCustomEmojis: PropTypes.func,
    onSetUsage: PropTypes.func,
    onReturnToUsual: PropTypes.func,
    onSaveUsual: PropTypes.func,
    onRetryResolution: PropTypes.func,
    recoveryOnly: PropTypes.bool,
    recoveryStyleId: PropTypes.string,
  };

  state = {
    open: false,
  };

  root = null;

  trigger = null;

  menuBridge = createOverlayRefBridge();

  constructor (props) {
    super(props);
    pickerSequence += 1;
    this.menuId = `posting-style-menu-${pickerSequence}`;
    this.labelId = `posting-style-label-${pickerSequence}`;
  }

  setRoot = node => {
    this.root = node;
  };

  setTrigger = node => {
    this.trigger = node;
  };

  menuNode () {
    return this.menuBridge.getNode();
  }

  findTrigger = () => this.trigger;

  overlayContainer = () => fullscreenOverlayContainer(this.findTrigger());

  componentDidUpdate (_prevProps, prevState) {
    this.requestEmojiCatalog();
    const menu = this.menuNode();

    if (!this.state.open || prevState.open || !menu) {
      return;
    }

    const selected = menu.querySelector('.compose-form__style-option.active') || menu.querySelector('.compose-form__style-option');

    if (selected) {
      selected.focus();
    }
  }

  closeMenu = ({ focusTrigger = false } = {}) => {
    this.setState({ open: false }, () => {
      if (focusTrigger && this.trigger) {
        this.trigger.focus();
      }
    });
  };

  focusOption = offset => {
    const menu = this.menuNode();

    if (!menu) {
      return;
    }

    const options = Array.from(menu.querySelectorAll('.compose-form__style-option'));

    if (options.length === 0) {
      return;
    }

    const index = options.indexOf(document.activeElement);
    let next = 0;

    if (index < 0) {
      next = offset > 0 ? 0 : options.length - 1;
    } else {
      next = (index + offset + options.length) % options.length;
    }

    options[next].focus();
  };

  handleMenuKey = event => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.focusOption(1);
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.focusOption(-1);
      return;
    }

    if (event.key !== 'Enter' && event.key !== ' ') {
      return;
    }

    const option = event.target.closest('.compose-form__style-option');
    const menu = this.menuNode();

    if (!option || !menu || !menu.contains(option)) {
      return;
    }

    event.preventDefault();
    option.click();
  };

  componentDidMount () {
    document.addEventListener('mousedown', this.handleDocumentClick);
    document.addEventListener('keydown', this.handleDocumentKey);
    this.requestEmojiCatalog();
  }

  requestEmojiCatalog () {
    const { onNeedCustomEmojis, showStyleControls, styles, returnStyleName } = this.props;

    if (!onNeedCustomEmojis || showStyleControls === false) {
      return;
    }

    const chunks = [returnStyleName];

    if (styles && styles.forEach) {
      styles.forEach(style => {
        if (style && style.get) {
          chunks.push(style.get('name'), style.get('icon'));
        }
      });
    }

    if (chunks.some(value => textNeedsCustomEmojiCatalog(value))) {
      onNeedCustomEmojis();
    }
  }

  componentWillUnmount () {
    document.removeEventListener('mousedown', this.handleDocumentClick);
    document.removeEventListener('keydown', this.handleDocumentKey);
  }

  handleDocumentClick = event => {
    if (!this.state.open) {
      return;
    }

    if (this.root && this.root.contains(event.target)) {
      return;
    }

    const menu = this.menuNode();

    if (menu && menu.contains(event.target)) {
      return;
    }

    this.setState({ open: false });
  };

  handleDocumentKey = event => {
    if (event.key === 'Escape' && this.state.open) {
      claimEscape(event);
      this.closeMenu({ focusTrigger: true });
    }
  };

  handleToggle = () => {
    this.setState(state => ({ open: !state.open }));
  };

  handleSelect = event => {
    const styleId = event.currentTarget.getAttribute('data-style-id');

    this.closeMenu({ focusTrigger: true });
    this.props.onSelect(styleId || null);
  };

  handleSaveDefault = () => {
    const { onSaveDefault, selectedId, assignmentFetchStatus, defaultsBlocked } = this.props;

    if (!onSaveDefault || !selectedId || assignmentFetchStatus === 'saving' || defaultsBlocked) {
      return;
    }

    onSaveDefault(selectedId);
  };

  handleUseNoStyle = () => {
    const { onUseNoStyle, assignmentFetchStatus, defaultsBlocked } = this.props;

    if (!onUseNoStyle || assignmentFetchStatus === 'saving' || defaultsBlocked) {
      return;
    }

    onUseNoStyle();
  };

  handleKeepUsage = () => {
    if (this.props.onSetUsage) {
      this.props.onSetUsage('keep');
    }
  };

  handleOnceUsage = () => {
    if (this.props.onSetUsage) {
      this.props.onSetUsage('once');
    }
  };

  handleExplicitNone = () => {
    if (this.props.onSelect) {
      this.props.onSelect(null);
    }
  };

  handleRecoveryStyle = () => {
    if (this.props.onSelect && this.props.recoveryStyleId) {
      this.props.onSelect(this.props.recoveryStyleId);
    }
  };

  handleResetDefault = () => {
    const { onResetDefault, assignmentFetchStatus, defaultsBlocked } = this.props;

    if (!onResetDefault || assignmentFetchStatus === 'saving' || defaultsBlocked) {
      return;
    }

    onResetDefault();
  };

  currentStyle () {
    const { styles, selectedId, snapshot } = this.props;

    if (!selectedId) {
      return null;
    }

    if (snapshot && snapshot.get && snapshot.get('id') === selectedId) {
      return snapshot;
    }

    return styles && styles.find(style => style.get('id') === selectedId);
  }

  isPlaceDefault (styleId) {
    const { assignmentFetchStatus, assignmentStatus, assignmentStyleId } = this.props;

    if (assignmentFetchStatus !== 'ready') {
      return false;
    }

    if (!styleId) {
      return assignmentStatus === 'none';
    }

    return assignmentStatus === 'style' && assignmentStyleId === styleId;
  }

  handleStarClick = event => {
    event.preventDefault();
    event.stopPropagation();

    const { onSaveDefault, onUseNoStyle, onResetDefault, defaultsBlocked, assignmentFetchStatus } = this.props;

    if (defaultsBlocked || assignmentFetchStatus !== 'ready') {
      return;
    }

    const styleId = event.currentTarget.getAttribute('data-style-id') || '';

    if (this.isPlaceDefault(styleId)) {
      if (onResetDefault) {
        onResetDefault();
      }

      return;
    }

    if (styleId) {
      if (onSaveDefault) {
        onSaveDefault(styleId);
      }

      return;
    }

    if (onUseNoStyle) {
      onUseNoStyle();
    }
  };

  renderStar (styleId) {
    const { intl, showDefaults, onSaveDefault, onUseNoStyle, onResetDefault, defaultsBlocked, assignmentFetchStatus } = this.props;

    if (this.props.showStyleControls === false || !showDefaults || !onSaveDefault || !onUseNoStyle || !onResetDefault) {
      return null;
    }

    const pressed = this.isPlaceDefault(styleId);
    const disabled = assignmentFetchStatus !== 'ready' || Boolean(defaultsBlocked);

    return (
      <button
        type='button'
        className='compose-form__style-star'
        data-style-id={styleId || ''}
        aria-pressed={pressed}
        aria-label={intl.formatMessage(pressed ? messages.defaultStarOn : messages.defaultStar)}
        disabled={disabled}
        onClick={this.handleStarClick}
      >
        <span aria-hidden='true'>{pressed ? '★' : '☆'}</span>
      </button>
    );
  }

  renderOption (style) {
    const { intl, selectedId } = this.props;
    const id = style ? style.get('id') : null;
    const label = style ? destinationLabel(style) : null;
    const purpose = style ? style.get('purpose') : '';
    const icon = style ? style.get('icon') : '';
    const name = style ? style.get('name') : this.emptyOptionLabel();
    const selected = selectedId === id || (!selectedId && !style);

    return (
      <div className='compose-form__style-row' key={id || 'none'}>
        <button
          type='button'
          role='menuitemradio'
          data-style-id={id || ''}
          aria-checked={selected}
          className={classNames('compose-form__style-option', { active: selected })}
          onClick={this.handleSelect}
        >
          <span className='compose-form__style-option-main'>
            {style ? <StyleIcon icon={icon} customEmojis={this.props.customEmojis} /> : <Icon id='circle-o' fixedWidth aria-hidden='true' />}
            <span className='compose-form__style-name'>{name}</span>
            {selected ? <span className='compose-form__style-mark' aria-hidden='true'>✓</span> : null}
          </span>
          {style ? null : <span className='compose-form__style-purpose'>{intl.formatMessage(messages.noneHint)}</span>}
          {purpose ? <span className='compose-form__style-purpose'>{purpose}</span> : null}
          {label ? <span className='compose-form__style-destination'>{intl.formatMessage(messages.destination, { label })}</span> : null}
        </button>
        {this.renderStar(id || '')}
      </div>
    );
  }

  emptyOptionLabel () {
    return this.props.intl.formatMessage(messages.none);
  }

  failureMessage () {
    const { intl, destinationFailure } = this.props;

    if (destinationFailure === 'unsupported') {
      return intl.formatMessage(messages.failedUnsupported);
    }

    if (destinationFailure === 'error') {
      return intl.formatMessage(messages.failedError);
    }

    return intl.formatMessage(messages.failed);
  }

  savedStyleMatches () {
    const { assignmentFetchStatus, assignmentStatus, assignmentStyleId, selectedId } = this.props;

    return assignmentFetchStatus === 'ready'
      && assignmentStatus === 'style'
      && Boolean(selectedId)
      && assignmentStyleId === selectedId;
  }

  renderDefaultFailure () {
    const { intl, assignmentFetchStatus, assignmentFailure, onRetryAssignment } = this.props;

    if (assignmentFailure === 'save') {
      return <p className='compose-form__style-notice'>{intl.formatMessage(messages.defaultFailed)}</p>;
    }

    if (assignmentFetchStatus !== 'failed') {
      return null;
    }

    return (
      <React.Fragment>
        <p className='compose-form__style-notice'>{intl.formatMessage(messages.defaultLoadFailed)}</p>
        {onRetryAssignment ? (
          <button type='button' className='compose-form__style-retry' onClick={onRetryAssignment}>
            {intl.formatMessage(messages.defaultRetry)}
          </button>
        ) : null}
      </React.Fragment>
    );
  }

  renderDefaultActions () {
    const {
      intl,
      compact,
      showDefaults,
      assignmentFetchStatus,
      onSaveDefault,
      onUseNoStyle,
      onResetDefault,
      defaultsBlocked,
    } = this.props;

    if (this.props.showStyleControls === false || !showDefaults || !onSaveDefault || !onUseNoStyle || !onResetDefault) {
      return null;
    }

    if (!assignmentFetchStatus || assignmentFetchStatus === 'idle') {
      return null;
    }

    const failure = this.renderDefaultFailure();

    // Simple mode keeps the text area clear. The three saved-default
    // actions appear in the open style menu, separate from its radios.
    if (compact && !this.state.open) {
      return failure;
    }

    const saving = assignmentFetchStatus === 'saving';
    const blocked = Boolean(defaultsBlocked);

    if (!blocked && !saving && !failure) {
      return null;
    }

    return (
      <div className='compose-form__style-defaults'>
        {blocked ? <p className='compose-form__style-default-status'>{intl.formatMessage(messages.defaultBlocked)}</p> : null}
        {saving ? <p className='compose-form__style-default-status'>{intl.formatMessage(messages.defaultSaving)}</p> : null}
        {failure}
      </div>
    );
  }

  collectNotices () {
    const { intl, unapplied, destinationStatus, visibilityConflict } = this.props;
    const notices = [];

    if (destinationStatus === 'pending' || destinationStatus === 'needs_resolve') {
      notices.push(intl.formatMessage(messages.pending));
    } else if (destinationStatus === 'failed') {
      notices.push(this.failureMessage());
    }

    if (visibilityConflict) {
      notices.push(intl.formatMessage(messages.conflict));
    }

    const fields = unapplied ? unapplied.filter(field => fieldMessage[field]).toArray() : [];

    if (fields.length > 0) {
      notices.push(intl.formatMessage(messages.unapplied, {
        fields: fields.map(field => intl.formatMessage(fieldMessage[field])).join(', '),
      }));
    }

    return notices;
  }

  returnTargetText () {
    const { intl, resolutionPhase, resolutionScope, returnStyleName } = this.props;

    if (!resolutionPhase || resolutionPhase === 'pending' || resolutionPhase === 'failed') {
      return null;
    }

    if (resolutionPhase === 'unavailable') {
      return intl.formatMessage(resolutionScope === 'place' ? messages.placeUnavailable : messages.usualUnavailable);
    }

    const target = returnStyleName || intl.formatMessage(messages.returnNone);

    if (resolutionScope === 'place') {
      return intl.formatMessage(messages.returnPlace, { target });
    }

    if (resolutionScope === 'dedicated') {
      return intl.formatMessage(messages.returnDedicated, { target });
    }

    if (resolutionScope === 'global' || resolutionScope === 'global_unfit') {
      return intl.formatMessage(messages.returnGlobal, { target });
    }

    return target;
  }

  recoveryText () {
    const { intl, selectionKind, resolutionScope } = this.props;

    if (selectionKind === 'failed') {
      return intl.formatMessage(messages.resolveFailed);
    }

    if (selectionKind === 'unavailable') {
      return intl.formatMessage(resolutionScope === 'place' ? messages.placeUnavailable : messages.usualUnavailable);
    }

    return intl.formatMessage(messages.resolving);
  }

  renderRecovery () {
    const { intl, onRetryResolution, onSelect, recoveryStyleId, returnStyleName } = this.props;

    return (
      <div className='compose-form__style compose-form__style--header' ref={this.setRoot} data-posting-style-picker='recovery'>
        <p className='compose-form__style-usage'>{this.recoveryText()}</p>
        <div className='compose-form__style-usage-actions'>
          {onRetryResolution ? (
            <button type='button' className='compose-form__style-retry' onClick={onRetryResolution}>
              {intl.formatMessage(messages.resolveRetry)}
            </button>
          ) : null}
          {recoveryStyleId && onSelect ? (
            <button type='button' className='compose-form__style-retry' onClick={this.handleRecoveryStyle}>
              {intl.formatMessage(messages.applyStyle, { name: returnStyleName || intl.formatMessage(messages.usual) })}
            </button>
          ) : null}
          {onSelect ? (
            <button type='button' className='compose-form__style-retry' onClick={this.handleExplicitNone}>
              {intl.formatMessage(messages.explicitNone)}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  renderUsageStatus () {
    const { intl, usageMode, resolutionPhase, resolvingUsual } = this.props;

    if (resolutionPhase === undefined && !this.props.onSetUsage && !this.props.onReturnToUsual && !this.props.onRetryResolution) {
      return null;
    }

    let text = null;

    if (resolutionPhase === 'failed') {
      text = intl.formatMessage(messages.resolveFailed);
    } else if (resolutionPhase === 'pending' || resolvingUsual) {
      text = intl.formatMessage(messages.resolving);
    } else if (usageMode === 'once') {
      text = intl.formatMessage(messages.usageOnce, { target: this.returnTargetText() || intl.formatMessage(messages.returnNone) });
    } else if (usageMode === 'keep') {
      text = intl.formatMessage(messages.usageKeep);
    } else {
      text = this.returnTargetText();
    }

    if (!text) {
      return null;
    }

    return <p className='compose-form__style-usage'>{text}</p>;
  }

  renderUsageActions () {
    const { intl, usageMode, selectionKind, onSetUsage, onReturnToUsual, onSaveUsual, onRetryResolution, resolutionPhase } = this.props;

    if (!onSetUsage && !onReturnToUsual && !onSaveUsual && !onRetryResolution) {
      return null;
    }

    const actions = [];

    if (resolutionPhase === 'failed' && onRetryResolution) {
      actions.push(
        <button type='button' className='compose-form__style-retry' key='retry' onClick={onRetryResolution}>
          {intl.formatMessage(messages.resolveRetry)}
        </button>,
      );
    }

    if ((usageMode === 'once' || usageMode === 'keep') && onSetUsage) {
      actions.push(usageMode === 'once' ? (
        <button type='button' className='compose-form__style-retry' key='keep' onClick={this.handleKeepUsage}>
          {intl.formatMessage(messages.keepAction)}
        </button>
      ) : (
        <button type='button' className='compose-form__style-retry' key='once' onClick={this.handleOnceUsage}>
          {intl.formatMessage(messages.onceAction)}
        </button>
      ));
    }

    if ((usageMode === 'once' || usageMode === 'keep') && onReturnToUsual) {
      actions.push(
        <button type='button' className='compose-form__style-retry' key='return' onClick={onReturnToUsual}>
          {intl.formatMessage(messages.returnUsual)}
        </button>,
      );
    }

    if (onSaveUsual && (selectionKind === 'style' || selectionKind === 'none')) {
      actions.push(
        <button type='button' className='compose-form__style-retry' key='save' onClick={onSaveUsual}>
          {intl.formatMessage(messages.saveUsual)}
        </button>,
      );
    }

    if (actions.length === 0) {
      return null;
    }

    return <div className='compose-form__style-usage-actions'>{actions}</div>;
  }

  renderNotices () {
    const { intl, destinationStatus, onRetry } = this.props;
    const notices = this.collectNotices();

    if (notices.length === 0) {
      return null;
    }

    return (
      <div className='compose-form__style-notices'>
        {notices.map(notice => (
          <p key={notice} className='compose-form__style-notice'>{notice}</p>
        ))}
        {destinationStatus === 'failed' && onRetry ? (
          <button type='button' className='compose-form__style-retry' onClick={onRetry}>
            {intl.formatMessage(messages.retry)}
          </button>
        ) : null}
      </div>
    );
  }

  renderStylePanel = ({ props }) => {
    const { ref: popperRef, style, ...overlayProps } = props;

    this.menuBridge.syncPopperRef(popperRef);

    return (
      <div
        {...overlayProps}
        ref={this.menuBridge.compose}
        style={{ ...style, width: 'min(22rem, calc(100vw - 16px))' }}
        className='compose-portal-menu compose-form__style-menu compose-form__style-menu--sectioned compose-form__style-overlay'
      >
        {this.styleMenuBody}
      </div>
    );
  };

  renderStyleOverlay (controls, catalogProblem, catalogPending, contextDetails) {
    if (!this.state.open) {
      return null;
    }

    const { intl } = this.props;

    this.styleMenuBody = (
      <React.Fragment>
        {controls ? (
          <div
            id={this.menuId}
            className='compose-form__style-options'
            role='menu'
            tabIndex={-1}
            aria-labelledby={this.labelId}
            onKeyDown={this.handleMenuKey}
          >
            {this.renderOption(null)}
            {this.props.styles && this.props.styles.map(style => this.renderOption(style))}
          </div>
        ) : null}
        {catalogProblem ? (
          <div data-posting-style-catalog='failed'>
            <p className='compose-form__style-notice'>{intl.formatMessage(messages.catalogFailed)}</p>
            {this.props.onRetryCatalog ? (
              <button type='button' className='compose-form__style-retry' onClick={this.props.onRetryCatalog}>
                {intl.formatMessage(messages.catalogRetry)}
              </button>
            ) : null}
          </div>
        ) : null}
        {catalogPending ? <p className='compose-form__style-notice'>{intl.formatMessage(messages.catalogLoading)}</p> : null}
        {this.renderNotices()}
        {this.renderUsageActions()}
        {contextDetails ? (
          <React.Fragment>
            <div className='compose-form__style-separator' />
            <div className='compose-form__style-context'>{contextDetails}</div>
          </React.Fragment>
        ) : null}
        <Link className='compose-form__style-settings compose-form__style-settings-button' to='/settings/posting-styles' onClick={this.closeMenu}>
          <Icon id='gear' fixedWidth aria-hidden='true' />
          <span>{intl.formatMessage(messages.settings)}</span>
          <Icon id='chevron-right' fixedWidth aria-hidden='true' />
        </Link>
      </React.Fragment>
    );

    return (
      <Overlay show placement='bottom' flip target={this.findTrigger} container={this.overlayContainer} popperConfig={{ strategy: 'fixed' }}>
        {this.renderStylePanel}
      </Overlay>
    );
  }

  renderHeader () {
    const { intl, contextDetails, placeLabel } = this.props;
    const controls = this.props.showStyleControls !== false && !this.props.catalogFailed && !this.props.catalogLoading;
    const current = this.currentStyle();
    const icon = controls && current ? current.get('icon') : '';
    const saved = controls && this.savedStyleMatches();
    const once = controls && Boolean(this.props.selectedId) && !saved;
    let name = intl.formatMessage(messages.context);

    if (controls) {
      name = current ? current.get('name') : this.emptyOptionLabel();
    } else if (placeLabel) {
      name = placeLabel;
    } else if (current && destinationLabel(current)) {
      name = destinationLabel(current);
    }
    const notices = this.collectNotices();
    const defaultActions = controls ? this.renderDefaultActions() : null;
    const catalogProblem = Boolean(this.props.catalogFailed || this.props.catalogRefreshFailed);
    const catalogPending = Boolean(this.props.catalogLoading);

    return (
      <div className='compose-form__style compose-form__style--header compose-form__style--compact' ref={this.setRoot} data-posting-style-picker='true'>
        <div className='compose-form__style-label' id={this.labelId}>{intl.formatMessage(controls ? messages.label : messages.context)}</div>
        <button
          type='button'
          className='compose-form__style-button'
          aria-expanded={this.state.open}
          aria-haspopup='menu'
          aria-controls={this.state.open ? this.menuId : undefined}
          ref={this.setTrigger}
          onClick={this.handleToggle}
        >
          <StyleIcon icon={icon} customEmojis={this.props.customEmojis} />
          <span className='compose-form__style-name'>{name}</span>
          {saved ? <span className='compose-form__style-default-mark' aria-hidden='true'>★</span> : null}
          {saved ? <span className='sr-only'>{intl.formatMessage(messages.defaultMark)}</span> : null}
          {once ? <span className='sr-only'>{intl.formatMessage(messages.once)}</span> : null}
          {(notices.length > 0 || catalogProblem) ? <span className='compose-form__style-warning' aria-hidden='true'>!</span> : null}
          <span className='compose-form__style-caret' aria-hidden='true'>▾</span>
        </button>
        {(notices.length > 0 || catalogProblem) ? (
          <span className='sr-only' role='status'>
            {catalogProblem ? intl.formatMessage(messages.catalogFailed) : ''}
            {notices.join(' ')}
          </span>
        ) : null}
        {defaultActions}
        {controls ? this.renderUsageStatus() : null}
        {this.renderStyleOverlay(controls, catalogProblem, catalogPending, contextDetails)}
      </div>
    );
  }

  render () {
    if (this.props.recoveryOnly) {
      return this.renderRecovery();
    }

    if (this.props.header) {
      return this.renderHeader();
    }

    const { intl, compact } = this.props;
    const current = this.currentStyle();
    const icon = current ? current.get('icon') : '';
    const name = current ? current.get('name') : this.emptyOptionLabel();
    const label = destinationLabel(current);
    const defaultActions = this.renderDefaultActions();

    return (
      <div className={classNames('compose-form__style', { 'compose-form__style--compact': compact })} ref={this.setRoot} data-posting-style-picker='true'>
        <div className='compose-form__style-label' id={this.labelId}>{intl.formatMessage(messages.label)}</div>
        <button
          type='button'
          className='compose-form__style-button'
          aria-expanded={this.state.open}
          aria-haspopup='menu'
          aria-controls={this.state.open ? this.menuId : undefined}
          ref={this.setTrigger}
          onClick={this.handleToggle}
        >
          <StyleIcon icon={icon} customEmojis={this.props.customEmojis} />
          <span className='compose-form__style-name'>{name}</span>
          {compact && this.savedStyleMatches() ? <span className='compose-form__style-default-mark'>{intl.formatMessage(messages.defaultMark)}</span> : null}
          {compact ? <span className='compose-form__style-caret' aria-hidden='true'>▾</span> : null}
        </button>
        {label ? <div className='compose-form__style-current-destination'>{intl.formatMessage(messages.destination, { label })}</div> : null}
        {this.renderUsageStatus()}
        {defaultActions}
        {this.state.open ? null : this.renderNotices()}
        {this.renderStyleOverlay(true, this.props.catalogRefreshFailed, false, null)}
      </div>
    );
  }

}

export class UserPostingStyleCatalogNotice extends React.PureComponent {

  static propTypes = {
    intl: PropTypes.object.isRequired,
    onRetry: PropTypes.func.isRequired,
  };

  render () {
    const { intl, onRetry } = this.props;

    return (
      <div className='compose-form__style' data-posting-style-catalog='failed'>
        <p className='compose-form__style-notice'>{intl.formatMessage(messages.catalogFailed)}</p>
        <button type='button' className='compose-form__style-retry' onClick={onRetry}>
          {intl.formatMessage(messages.catalogRetry)}
        </button>
      </div>
    );
  }

}

export default injectIntl(UserPostingStylePicker);
export const IntlUserPostingStyleCatalogNotice = injectIntl(UserPostingStyleCatalogNotice);
