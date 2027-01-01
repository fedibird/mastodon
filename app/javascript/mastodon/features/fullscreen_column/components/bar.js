import React from 'react';
import PropTypes from 'prop-types';
import { defineMessages, injectIntl } from 'react-intl';
import Icon from 'mastodon/components/icon';
import { claimEscape, registerOverlayLayer } from 'mastodon/utils/overlay_layers';
import { BrowseControls } from './browse_controls';

const messages = defineMessages({
  source: { id: 'fullscreen_column.source', defaultMessage: 'Timeline source' },
  options: { id: 'fullscreen_column.options', defaultMessage: 'Display options' },
  open: { id: 'fullscreen_column.open', defaultMessage: 'Open fullscreen' },
  close: { id: 'fullscreen_column.close', defaultMessage: 'Close fullscreen' },
  back: { id: 'fullscreen_column.back', defaultMessage: 'Back' },
  compose: { id: 'fullscreen_column.compose', defaultMessage: 'Post' },
  appearance: { id: 'fullscreen_column.appearance', defaultMessage: 'Display' },
  normal: { id: 'fullscreen_column.appearance.normal', defaultMessage: 'Standard' },
  card: { id: 'fullscreen_column.appearance.card', defaultMessage: 'Cards' },
  media: { id: 'fullscreen_column.appearance.media', defaultMessage: 'Media' },
  columns: { id: 'fullscreen_column.columns', defaultMessage: 'Columns' },
  columnCount: { id: 'fullscreen_column.column_count', defaultMessage: '{count} columns' },
  scale: { id: 'fullscreen_column.scale', defaultMessage: 'Size' },
  small: { id: 'fullscreen_column.scale.small', defaultMessage: 'Small' },
  medium: { id: 'fullscreen_column.scale.medium', defaultMessage: 'Medium' },
  large: { id: 'fullscreen_column.scale.large', defaultMessage: 'Large' },
  max: { id: 'fullscreen_column.scale.max', defaultMessage: 'Maximum' },
});

const APPEARANCES = [
  ['normal', messages.normal],
  ['card', messages.card],
  ['media', messages.media],
];

class FullscreenColumnBar extends React.PureComponent {

  static propTypes = {
    intl: PropTypes.object.isRequired,
    title: PropTypes.string,
    sourceKey: PropTypes.string,
    choices: PropTypes.array,
    onSelectSource: PropTypes.func,
    sourceDisabled: PropTypes.bool,
    appearance: PropTypes.string,
    columns: PropTypes.number,
    scale: PropTypes.string,
    supportsStatusLayout: PropTypes.bool,
    supportsComposer: PropTypes.bool,
    supportsMediaControls: PropTypes.bool,
    canGoBack: PropTypes.bool,
    mediaShape: PropTypes.string,
    mediaSize: PropTypes.string,
    mediaVisibility: PropTypes.string,
    onAppearance: PropTypes.func,
    onColumns: PropTypes.func,
    onScale: PropTypes.func,
    onReaderSize: PropTypes.func,
    onMediaShape: PropTypes.func,
    onMediaSize: PropTypes.func,
    onMediaVisibility: PropTypes.func,
    onCompose: PropTypes.func,
    onBack: PropTypes.func,
    onClose: PropTypes.func.isRequired,
  };

  state = { optionsOpen: false };

  componentDidMount () {
    document.addEventListener('pointerdown', this.handleOutside);
  }

  componentDidUpdate (_previousProps, previousState) {
    if (previousState.optionsOpen === this.state.optionsOpen) return;
    this.releaseOptions?.();
    this.releaseOptions = this.state.optionsOpen
      ? registerOverlayLayer({ id: 'fullscreen-options', priority: 25, onEscape: this.escapeOptions })
      : null;
  }

  componentWillUnmount () {
    this.releaseOptions?.();
    document.removeEventListener('pointerdown', this.handleOutside);
  }

  setBar = node => {
    this.bar = node;
  };

  handleOutside = event => {
    if (this.state.optionsOpen && this.bar && !this.bar.contains(event.target)) this.closeOptions();
  };

  setOptionsButton = node => {
    this.optionsButton = node;
  };

  toggleOptions = () => this.setState(state => ({ optionsOpen: !state.optionsOpen }));

  closeOptions = () => this.setState({ optionsOpen: false });

  escapeOptions = () => {
    this.closeOptions();
    this.optionsButton?.focus();
  };

  handleOptionsKey = event => {
    if (event.key === 'Escape' && this.state.optionsOpen) {
      claimEscape(event);
      this.escapeOptions();
    }
  };

  handleSelect = event => {
    this.closeOptions();
    this.props.onSelectSource(event.currentTarget.value);
  };

  handleChoice = (event) => {
    const name = event.currentTarget.getAttribute('data-choice');
    const value = event.currentTarget.getAttribute('data-value');

    if (name === 'appearance') {
      this.props.onAppearance(value);
    } else if (name === 'columns') {
      this.props.onColumns(Number(value));
    } else if (name === 'scale') {
      this.props.onScale(value);
    }
  }

  renderChoice (name, value, label, active) {
    return (
      <button
        type='button'
        key={value}
        className={`fullscreen-column__choice${active ? ' active' : ''}`}
        aria-pressed={active}
        data-choice={name}
        data-value={value}
        onClick={this.handleChoice}
      >
        {label}
      </button>
    );
  }

  render () {
    const {
      intl,
      title,
      sourceKey,
      choices = [],
      sourceDisabled,
      appearance,
      columns,
      supportsStatusLayout,
      supportsComposer,
      supportsMediaControls,
      canGoBack,
      onClose,
    } = this.props;
    const label = intl.formatMessage;
    const statusLayout = supportsStatusLayout && appearance !== 'media';

    return (
      <div className='fullscreen-column__bar' ref={this.setBar} onKeyDown={this.handleOptionsKey} role='presentation'>
        {canGoBack && (
          <button type='button' className='fullscreen-column__text-button' aria-label={label(messages.back)} onClick={this.props.onBack}>
            <Icon id='chevron-left' />
          </button>
        )}
        <select className='fullscreen-column__title' aria-label={label(messages.source)} title={title} value={sourceKey} onChange={this.handleSelect} disabled={sourceDisabled}>
          {!choices.some(choice => choice.key === sourceKey) && <option value={sourceKey}>{title || label(messages.source)}</option>}
          {choices.map(choice => <option value={choice.key} key={choice.key}>{choice.title}</option>)}
        </select>
        <button type='button' className='fullscreen-column__options-toggle' aria-label={label(messages.options)} title={label(messages.options)} aria-expanded={this.state.optionsOpen} aria-controls='fullscreen-display-options' onClick={this.toggleOptions} ref={this.setOptionsButton}>
          <Icon id='sliders' />
        </button>
        <div id='fullscreen-display-options' className={`fullscreen-column__controls${this.state.optionsOpen ? ' fullscreen-column__controls--open' : ''}`}>
          {supportsStatusLayout && (
            <div className='fullscreen-column__group' role='group' aria-label={label(messages.appearance)}>
              {APPEARANCES.map(([value, message]) => this.renderChoice('appearance', value, label(message), appearance === value))}
            </div>
          )}
          {statusLayout && (
            <div className='fullscreen-column__group' role='group' aria-label={label(messages.columns)}>
              {[1, 2, 3].map(count => this.renderChoice('columns', count, label(messages.columnCount, { count }), Number(columns) === count))}
            </div>
          )}
          {supportsMediaControls && <BrowseControls {...this.props} />}
        </div>
        {supportsComposer && (
          <button type='button' className='fullscreen-column__text-button' title={label(messages.compose)} aria-label={label(messages.compose)} onClick={this.props.onCompose}>
            <Icon id='pencil' />
          </button>
        )}
        <button
          type='button'
          className='fullscreen-column__close'
          title={label(messages.close)}
          aria-label={label(messages.close)}
          onClick={onClose}
        >
          <Icon id='compress' />
        </button>
      </div>
    );
  }

}

export { messages as fullscreenColumnMessages };
export default injectIntl(FullscreenColumnBar);
