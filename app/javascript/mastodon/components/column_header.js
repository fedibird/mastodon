import React from 'react';
import { connect } from 'react-redux';
import PropTypes from 'prop-types';
import { createPortal } from 'react-dom';
import classNames from 'classnames';
import { FormattedMessage, injectIntl, defineMessages } from 'react-intl';
import Icon from 'mastodon/components/icon';
import { enableEmptyColumn, defaultColumnWidth } from 'mastodon/initial_state';
import { changeTimelineLayout } from 'mastodon/actions/columns';
import { openFullscreenColumn } from 'mastodon/actions/fullscreen_column';
import { columnWidthForCardLayout, readTimelineLayout, TIMELINE_LAYOUT_OPTIONS } from 'mastodon/utils/timeline_layout';
import { captureVisibleStatusId, isFullscreenColumnEnabled, rememberFullscreenOpener } from 'mastodon/utils/fullscreen_column';
import { fullscreenScopeSupported } from 'mastodon/features/fullscreen_column/sources';
import { FullscreenColumnContext } from 'mastodon/features/fullscreen_column/context';

const messages = defineMessages({
  show: { id: 'column_header.show_settings', defaultMessage: 'Show settings' },
  hide: { id: 'column_header.hide_settings', defaultMessage: 'Hide settings' },
  moveLeft: { id: 'column_header.moveLeft_settings', defaultMessage: 'Move column to the left' },
  moveRight: { id: 'column_header.moveRight_settings', defaultMessage: 'Move column to the right' },
  layoutLabel: { id: 'column_header.layout.label', defaultMessage: 'Display mode' },
  layoutNormal: { id: 'column_header.layout.normal', defaultMessage: 'Normal' },
  layoutCard1: { id: 'column_header.layout.card_1', defaultMessage: 'Cards (1 column)' },
  layoutCard2: { id: 'column_header.layout.card_2', defaultMessage: 'Cards (2 columns)' },
  layoutCard3: { id: 'column_header.layout.card_3', defaultMessage: 'Cards (3 columns)' },
  layoutMedia: { id: 'column_header.layout.media', defaultMessage: 'Media' },
  openFullscreen: { id: 'fullscreen_column.open', defaultMessage: 'Open fullscreen' },
});

const column_width_message = [
  { id: 'x080', defaultMessage: <FormattedMessage id={'column_width.x080'} defaultMessage='80%' /> },
  { id: 'x100', defaultMessage: <FormattedMessage id={'column_width.x100'} defaultMessage='100%' /> },
  { id: 'x125', defaultMessage: <FormattedMessage id={'column_width.x125'} defaultMessage='125%' /> },
  { id: 'x150', defaultMessage: <FormattedMessage id={'column_width.x150'} defaultMessage='150%' /> },
  { id: 'x200', defaultMessage: <FormattedMessage id={'column_width.x200'} defaultMessage='200%' /> },
  { id: 'free', defaultMessage: <FormattedMessage id={'column_width.free'} defaultMessage='Free' /> },
];

const mapStateToProps = (state, { columnWidth, columnId, layoutScope }) => ({
  fullscreenEnabled: isFullscreenColumnEnabled(state),
  columnWidth: columnWidth ?? defaultColumnWidth,
  layoutMode: layoutScope === 'account' && readTimelineLayout(state, columnId, layoutScope) === 'media'
    ? 'normal' : readTimelineLayout(state, columnId, layoutScope),
});

export default @connect(mapStateToProps)
@injectIntl
class ColumnHeader extends React.PureComponent {

  static contextTypes = {
    router: PropTypes.object,
  };

  static propTypes = {
    intl: PropTypes.object.isRequired,
    title: PropTypes.node,
    icon: PropTypes.string,
    active: PropTypes.bool,
    multiColumn: PropTypes.bool,
    extraButton: PropTypes.node,
    showBackButton: PropTypes.bool,
    children: PropTypes.node,
    pinned: PropTypes.bool,
    placeholder: PropTypes.bool,
    onPin: PropTypes.func,
    onMove: PropTypes.func,
    onClick: PropTypes.func,
    appendContent: PropTypes.node,
    collapseIssues: PropTypes.bool,
    columnWidth: PropTypes.string,
    onWidthChange: PropTypes.func,
    layoutScope: PropTypes.string,
    columnId: PropTypes.string,
    layoutMode: PropTypes.string,
    dispatch: PropTypes.func,
    fullscreenEnabled: PropTypes.bool.isRequired,
    fullscreenKind: PropTypes.string,
    fullscreenParams: PropTypes.object,
  };

  state = {
    collapsed: true,
    animating: false,
  };

  historyBack = () => {
    if (window.history && window.history.length === 1) {
      this.context.router.history.push('/');
    } else {
      this.context.router.history.goBack();
    }
  }

  handleToggleClick = (e) => {
    e.stopPropagation();
    this.setState({ collapsed: !this.state.collapsed, animating: true });
  }

  handleTitleClick = () => {
    this.props.onClick();
  }

  handleMoveLeft = () => {
    this.props.onMove(-1);
  }

  handleMoveRight = () => {
    this.props.onMove(1);
  }

  handleBackClick = () => {
    this.historyBack();
  }

  handleCloseClick = () => {
    this.context.router.history.push('/empty');
  }

  handleTransitionEnd = () => {
    this.setState({ animating: false });
  }

  handlePin = () => {
    if (!this.props.pinned) {
      this.context.router.history.replace('/');
    }

    this.props.onPin();
  }

  handleChangeWidth = e => {
    e.stopPropagation();
    if (this.props.onWidthChange) {
      this.props.onWidthChange(e.target.value);
    }
  }

  handleOpenFullscreen = (event) => {
    event.preventDefault();
    event.stopPropagation();
    const { columnId, layoutScope, fullscreenKind, fullscreenParams, dispatch, title, icon } = this.props;

    const router = this.context.router;
    const pathname = router && router.history ? router.history.location.pathname : undefined;

    rememberFullscreenOpener(event.currentTarget);
    dispatch(openFullscreenColumn({
      columnId,
      layoutScope,
      fullscreenKind,
      params: fullscreenParams,
      pathname,
      title: typeof title === 'string' ? title : '',
      icon,
      anchorStatusId: captureVisibleStatusId(event.currentTarget),
    }));
  }

  handleChangeLayout = (event) => {
    event.stopPropagation();
    const { columnId, layoutScope, dispatch, multiColumn, columnWidth } = this.props;

    if (!layoutScope || !dispatch) {
      return;
    }

    const layoutMode = event.target.value;
    const adjustedWidth = multiColumn ? columnWidthForCardLayout(layoutMode, columnWidth) : columnWidth;

    // Preserve free / already-wide columns and make the optional width
    // upgrade atomic with the layout change. Standalone settings are also
    // handled by the same action.
    dispatch(changeTimelineLayout({
      columnId,
      scope: layoutScope,
      layoutMode,
      columnWidth: adjustedWidth !== columnWidth ? adjustedWidth : undefined,
    }));
  }

  setHeaderRef = node => {
    this.headerNode = node;
  }

  findTabsBarPortal = () => {
    // The authenticated WebUI can be detached during emoji-mute revision
    // verification. document.getElementById cannot search that subtree.
    const privacyRoot = this.headerNode?.closest('.emoji-mutes-privacy-portal');
    return privacyRoot?.querySelector('#tabs-bar__portal') || document.getElementById('tabs-bar__portal');
  }

  // On mobile the tab-bar portal may not exist during the first render.
  // Never schedule React updates from render: that can recurse before the
  // sibling TabsBar commits its DOM node.
  componentDidMount () {
    this.reconcileTabsBarPortal();
  }

  componentDidUpdate () {
    this.reconcileTabsBarPortal();
  }

  componentWillUnmount () {
    this.disconnectTabsBarPortalObserver();
  }

  disconnectTabsBarPortalObserver = () => {
    if (this.tabsBarPortalObserver) {
      this.tabsBarPortalObserver.disconnect();
      this.tabsBarPortalObserver = null;
    }
  }

  reconcileTabsBarPortal = () => {
    if (!this.waitingForTabsBarPortal || this.props.multiColumn || this.props.placeholder) {
      this.disconnectTabsBarPortalObserver();
      return;
    }

    if (this.findTabsBarPortal()) {
      this.disconnectTabsBarPortalObserver();
      this.waitingForTabsBarPortal = false;
      this.forceUpdate();
      return;
    }

    // The portal can arrive later (async column / route transition). Observe
    // only while waiting, and disconnect as soon as it exists or on unmount.
    if (!this.tabsBarPortalObserver && typeof MutationObserver !== 'undefined' && document.body) {
      this.tabsBarPortalObserver = new MutationObserver(() => {
        if (this.findTabsBarPortal()) {
          this.reconcileTabsBarPortal();
        }
      });
      const privacyRoot = this.headerNode?.closest('.emoji-mutes-privacy-portal');
      this.tabsBarPortalObserver.observe(privacyRoot || document.body, { childList: true, subtree: true });
    }
  }
  render () {
    return (
      <FullscreenColumnContext.Consumer>
        {fullscreenColumn => this.renderHeader(fullscreenColumn)}
      </FullscreenColumnContext.Consumer>
    );
  }

  renderHeader (fullscreenColumn) {
    const { title, icon, active, children, pinned, multiColumn, extraButton, showBackButton, intl: { formatMessage }, placeholder, appendContent, collapseIssues, columnWidth, columnId, layoutScope, layoutMode, fullscreenEnabled, fullscreenKind } = this.props;
    const { collapsed, animating } = this.state;

    const wrapperClassName = classNames('column-header__wrapper', {
      'active': active,
    });

    const buttonClassName = classNames('column-header', {
      'active': active,
    });

    const collapsibleClassName = classNames('column-header__collapsible', {
      'collapsed': collapsed,
      'animating': animating,
    });

    const collapsibleButtonClassName = classNames('column-header__button', {
      'active': !collapsed,
    });

    let extraContent, pinButton, moveButtons, backButton, collapseButton;

    if (children) {
      extraContent = (
        <div key='extra-content' className='column-header__collapsible__extra'>
          {children}
        </div>
      );
    }

    if (multiColumn && pinned) {
      pinButton = <button key='pin-button' className='text-btn column-header__setting-btn' onClick={this.handlePin}><Icon id='times' /> <FormattedMessage id='column_header.unpin' defaultMessage='Unpin' /></button>;

      moveButtons = (
        <div key='move-buttons' className='column-header__setting-arrows'>
          <button title={formatMessage(messages.moveLeft)} aria-label={formatMessage(messages.moveLeft)} className='text-btn column-header__setting-btn' onClick={this.handleMoveLeft}><Icon id='chevron-left' /></button>
          <button title={formatMessage(messages.moveRight)} aria-label={formatMessage(messages.moveRight)} className='text-btn column-header__setting-btn' onClick={this.handleMoveRight}><Icon id='chevron-right' /></button>
        </div>
      );
    } else if (multiColumn && this.props.onPin) {
      pinButton = <button key='pin-button' className='text-btn column-header__setting-btn' onClick={this.handlePin}><Icon id='plus' /> <FormattedMessage id='column_header.pin' defaultMessage='Pin' /></button>;
    }

    if (!pinned && (multiColumn || showBackButton)) {
      backButton = multiColumn && enableEmptyColumn ? (
        <button onClick={this.handleCloseClick} className='column-header__back-button'>
          <Icon id='chevron-left' className='column-back-button__icon' fixedWidth />
          <FormattedMessage id='column_close_button.label' defaultMessage='Close' />
        </button>
      ) : (
        <button onClick={this.handleBackClick} className='column-header__back-button'>
          <Icon id='chevron-left' className='column-back-button__icon' fixedWidth />
          <FormattedMessage id='column_back_button.label' defaultMessage='Back' />
        </button>
      );
    }

    const widthButton = (
      <div className='column-settings__row' role='group' key='column-width'>
        <div className='column-width' role='group'>
          {column_width_message.map(({ id, defaultMessage }) => (
            <label key={id} className={classNames('column-width__item', { active: columnWidth === id })}>
              <input name='width' type='radio' value={id} checked={columnWidth === id} onChange={this.handleChangeWidth} />
              {defaultMessage}
            </label>
          ))}
        </div>
      </div>
    );

    // <option> must contain plain text. FormattedMessage renders a <span>
    // in react-intl v2, which is invalid inside a native select option.
    const layoutLabels = {
      normal: formatMessage(messages.layoutNormal),
      'card-1': formatMessage(messages.layoutCard1),
      'card-2': formatMessage(messages.layoutCard2),
      'card-3': formatMessage(messages.layoutCard3),
      media: formatMessage(messages.layoutMedia),
    };
    const layoutButton = layoutScope && (
      <div className='column-settings__row column-layout-settings' key='column-layout'>
        <label htmlFor={`column-layout-${columnId || layoutScope}`}>
          {formatMessage(messages.layoutLabel)}
        </label>
        <select
          id={`column-layout-${columnId || layoutScope}`}
          className='column-layout-settings__select'
          value={layoutMode}
          onChange={this.handleChangeLayout}
        >
          {TIMELINE_LAYOUT_OPTIONS.filter(mode => layoutScope !== 'account' || mode !== 'media').map(mode => <option value={mode} key={mode}>{layoutLabels[mode]}</option>)}
        </select>
      </div>
    );

    const collapsedContent = [
      extraContent,
      layoutButton,
    ];

    if (multiColumn) {
      collapsedContent.unshift(widthButton);
      collapsedContent.push(moveButtons);
      collapsedContent.push(pinButton);
    }

    // Standalone routes and pages without a dedicated settings component also
    // need a toggle when a layout selector is available.
    if (children || layoutScope || (multiColumn && this.props.onPin)) {
      collapseButton = (
        <button
          className={collapsibleButtonClassName}
          title={formatMessage(collapsed ? messages.show : messages.hide)}
          aria-label={formatMessage(collapsed ? messages.show : messages.hide)}
          aria-pressed={collapsed ? 'false' : 'true'}
          onClick={this.handleToggleClick}
        >
          <i className='icon-with-badge'>
            <Icon id='sliders' />
            {collapseIssues && <i className='icon-with-badge__issue-badge' />}
          </i>
        </button>
      );
    }

    const hasTitle = icon && title;

    const component = (
      <div className={wrapperClassName} ref={this.setHeaderRef}>
        <h1 className={buttonClassName}>
          {hasTitle && (
            <button onClick={this.handleTitleClick}>
              <Icon id={icon} fixedWidth className='column-header__icon' />
              {title}
            </button>
          )}

          {!hasTitle && backButton}

          <div className='column-header__buttons'>
            {hasTitle && backButton}
            {extraButton}
            {!fullscreenColumn && fullscreenEnabled && fullscreenScopeSupported(layoutScope, fullscreenKind) && (
              <button
                type='button'
                className='column-header__button'
                title={formatMessage(messages.openFullscreen)}
                aria-label={formatMessage(messages.openFullscreen)}
                onClick={this.handleOpenFullscreen}
              >
                <Icon id='expand' />
              </button>
            )}
            {collapseButton}
          </div>
        </h1>

        <div className={collapsibleClassName} tabIndex={collapsed ? -1 : null} onTransitionEnd={this.handleTransitionEnd}>
          <div className='column-header__collapsible-inner'>
            {(!collapsed || animating) && collapsedContent}
          </div>
        </div>

        {appendContent}
      </div>
    );

    if (multiColumn || placeholder || fullscreenColumn) {
      this.waitingForTabsBarPortal = false;
      return component;
    }

    // The tab-bar portal is created by a sibling. Until it commits, show an
    // ordinary inline header. Lifecycle/DOM observation will move it once.
    const container = this.findTabsBarPortal();
    this.waitingForTabsBarPortal = !container;
    return container ? createPortal(component, container) : component;
  }

}
