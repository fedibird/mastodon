import React from 'react';
import { connect } from 'react-redux';
import PropTypes from 'prop-types';
import ImmutablePropTypes from 'react-immutable-proptypes';
import ImmutablePureComponent from 'react-immutable-pure-component';
import { emojiPickerDisabled } from 'mastodon/initial_state';
import { ensureCustomEmojisForPicker } from 'mastodon/actions/custom_emojis';
import { getFrequentlyUsedEmojis, getPickersEmoji } from 'mastodon/selectors';
import EmojiPickerPanel from 'mastodon/features/emoji/emoji_picker_panel';

const mapStateToProps = state => ({
  skinTone: state.getIn(['settings', 'skinTone']),
  pickersEmoji: getPickersEmoji(state),
  frequentlyUsedEmojis: getFrequentlyUsedEmojis(state),
});

const mapDispatchToProps = dispatch => ({
  onStandardActive: () => dispatch(ensureCustomEmojisForPicker()),
});

class ReactionModal extends ImmutablePureComponent {

  static propTypes = {
    pickersEmoji: ImmutablePropTypes.map,
    onPickEmoji: PropTypes.func.isRequired,
    onSkinTone: PropTypes.func.isRequired,
    onClose: PropTypes.func.isRequired,
    skinTone: PropTypes.number.isRequired,
    frequentlyUsedEmojis: PropTypes.arrayOf(PropTypes.string),
    onStandardActive: PropTypes.func,
  };

  handlePick = (emoji, event) => {
    this.props.onPickEmoji(emoji, event);
  };

  render () {
    if (emojiPickerDisabled) {
      return null;
    }

    const { pickersEmoji, onSkinTone, onClose, skinTone, frequentlyUsedEmojis, onStandardActive } = this.props;
    return (
      <div className='modal-root__modal reaction-modal'>
        <EmojiPickerPanel
          notFoundVariant='reaction'
          autoFocus={false}
          pickersEmoji={pickersEmoji}
          onPick={this.handlePick}
          onRequestClose={onClose}
          onSkinTone={onSkinTone}
          skinTone={skinTone}
          frequentlyUsedEmojis={frequentlyUsedEmojis}
          onStandardActive={onStandardActive}
        />
      </div>
    );
  }

}

export default connect(mapStateToProps, mapDispatchToProps, null, { forwardRef: true })(ReactionModal);
