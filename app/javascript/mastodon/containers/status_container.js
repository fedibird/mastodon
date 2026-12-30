import React from 'react';
import { connect } from 'react-redux';
import Status from '../components/status';
import { makeGetStatus, makeGetPictureInPicture } from '../selectors';
import {
  replyCompose,
  quoteCompose,
  mentionCompose,
  directCompose,
  addReference,
  addReferenceToComposer,
  removeReference,
} from '../actions/compose';
import { dispatchFullscreenCompose, fullscreenModalScope, setFullscreenComposerOpen } from '../actions/fullscreen_column';
import { createComposer, targetComposerAction } from '../actions/composer';
import { selectComposer, selectPortableComposerSeed } from '../selectors/composer';
import {
  reblog,
  reboost,
  checkReboostOperation,
  favourite,
  bookmark,
  unreblog,
  unfavourite,
  unbookmark,
  pin,
  unpin,
  addEmojiReaction,
  removeEmojiReaction,
} from '../actions/interactions';
import {
  muteStatus,
  unmuteStatus,
  deleteStatus,
  expireStatus,
  requestEditStatus,
  hideStatus,
  revealStatus,
  toggleStatusCollapse,
  translateStatus,
  setStatusTranslationMode,
} from '../actions/statuses';
import {
  followAccount,
  unfollowAccount,
  subscribeAccount,
  unsubscribeAccount,
  unmuteAccount,
  unblockAccount,
} from '../actions/accounts';
import {
  blockDomain,
  unblockDomain,
} from '../actions/domain_blocks';

import { initMuteModal } from '../actions/mutes';
import { initBlockModal } from '../actions/blocks';
import { initBoostModal } from '../actions/boosts';
import { initReport } from '../actions/reports';
import { initAddFilter } from '../actions/filters';
import { openModal } from '../actions/modal';
import { openAccountContext } from '../actions/account_context_view';
import { deployPictureInPicture } from '../actions/picture_in_picture';
import { defineMessages, injectIntl, FormattedMessage } from 'react-intl';
import { boostModal, deleteModal, followModal, unfollowModal, subscribeModal, unsubscribeModal, confirmDomainBlock } from '../initial_state';
import { showAlertForError } from '../actions/alerts';
import { List as ImmutableList } from 'immutable';
import { me, maxReactionsPerAccount } from 'mastodon/initial_state';
import { emojiReactionsForStatus, emojiReactionAccountIds } from '../utils/emoji_reactions';

const messages = defineMessages({
  deleteConfirm: { id: 'confirmations.delete.confirm', defaultMessage: 'Delete' },
  deleteMessage: { id: 'confirmations.delete.message', defaultMessage: 'Are you sure you want to delete this status?' },
  redraftConfirm: { id: 'confirmations.redraft.confirm', defaultMessage: 'Delete & redraft' },
  redraftMessage: { id: 'confirmations.redraft.message', defaultMessage: 'Are you sure you want to delete this status and re-draft it? Favourites and boosts will be lost, and replies to the original post will be orphaned.' },
  expireConfirm: { id: 'confirmations.expire.confirm', defaultMessage: 'Expire' },
  expireMessage: { id: 'confirmations.expire.message', defaultMessage: 'Are you sure you want to expire this status?' },
  replyConfirm: { id: 'confirmations.reply.confirm', defaultMessage: 'Reply' },
  replyMessage: { id: 'confirmations.reply.message', defaultMessage: 'Replying now will overwrite the message you are currently composing. Are you sure you want to proceed?' },
  quoteConfirm: { id: 'confirmations.quote.confirm', defaultMessage: 'Quote' },
  quoteMessage: { id: 'confirmations.quote.message', defaultMessage: 'Quoting now will overwrite the message you are currently composing. Are you sure you want to proceed?' },
  blockDomainConfirm: { id: 'confirmations.domain_block.confirm', defaultMessage: 'Hide entire domain' },
  blockDomainPassphrase: { id: 'confirmations.domain_block.passphrase', defaultMessage: 'block' },
  followConfirm: { id: 'confirmations.follow.confirm', defaultMessage: 'Follow' },
  unfollowConfirm: { id: 'confirmations.unfollow.confirm', defaultMessage: 'Unfollow' },
  subscribeConfirm: { id: 'confirmations.subscribe.confirm', defaultMessage: 'Subscribe' },
  unsubscribeConfirm: { id: 'confirmations.unsubscribe.confirm', defaultMessage: 'Unsubscribe' },
});

const makeMapStateToProps = () => {
  const getStatus = makeGetStatus();
  const getPictureInPicture = makeGetPictureInPicture();
  const getProper = (status) => status.get('reblog', null) !== null && typeof status.get('reblog') === 'object' ? status.get('reblog') : status;

  const mapStateToProps = (state, props) => {
    const status = getStatus(state, props);
    const id = !!status ? getProper(status).get('id') : null;
    const compose = props.composerId ? selectComposer(state, props.composerId) : state.get('compose');
    const references = compose ? compose.get('references') : null;
    const contextReferences = compose ? compose.get('context_references') : null;

    return {
      status,
      pictureInPicture: getPictureInPicture(state, props),
      id,
      referenced: !!(references && references.has(id)),
      contextReferenced: !!(contextReferences && contextReferences.has(id)),
      emojiReactions: emojiReactionsForStatus(status),
    };
  };

  return mapStateToProps;
};

const mergeProps = ({ status, pictureInPicture, referenced, contextReferenced, emojiReactions }, dispatchProps, ownProps) => {
  const myCount = emojiReactions.count(emojiReaction => emojiReactionAccountIds(emojiReaction).includes(me));

  let renderedStatus = status;

  if (renderedStatus && ownProps.warningTitles) {
    renderedStatus = renderedStatus.set('matched_filters', ImmutableList(ownProps.warningTitles));
  }

  return {
    ...ownProps,
    ...dispatchProps,
    status: renderedStatus,
    pictureInPicture,
    referenced,
    contextReferenced,
    emojiReactioned: myCount > 0,
    reactionLimitReached: myCount >= maxReactionsPerAccount,
  };
};

const mapDispatchToProps = (dispatch, { intl, contextType, composerId }) => ({

  onReply (status, router) {
    dispatch((innerDispatch, getState) => {
      if (composerId && innerDispatch(dispatchFullscreenCompose('reply', status, intl, composerId))) {
        return;
      }

      let state = getState();

      if (state.getIn(['compose', 'text']).trim().length !== 0 && state.getIn(['compose', 'dirty'])) {
        dispatch(openModal('CONFIRM', {
          message: intl.formatMessage(messages.replyMessage),
          confirm: intl.formatMessage(messages.replyConfirm),
          onConfirm: () => dispatch(replyCompose(status, router)),
        }));
      } else {
        dispatch(replyCompose(status, router));
      }
    });
  },

  onModalReblog (status, privacy) {
    if (status.get('reblogged')) {
      dispatch(unreblog(status));
    } else {
      dispatch(reblog(status, privacy));
    }
  },

  onReboost (status) {
    return dispatch(reboost(status));
  },

  onCheckReboost (status) {
    return dispatch(checkReboostOperation(status));
  },

  onUnreblog (status) {
    dispatch(unreblog(status));
  },

  onReblog (status, e) {
    if ((e && e.shiftKey) ^ !boostModal) {
      this.onModalReblog(status);
    } else {
      dispatch(initBoostModal({ status, onReblog: this.onModalReblog }));
    }
  },

  onQuote (status, router) {
    dispatch((innerDispatch, getState) => {
      if (composerId && innerDispatch(dispatchFullscreenCompose('quote', status, intl, composerId))) {
        return;
      }

      let state = getState();

      if (state.getIn(['compose', 'text']).trim().length !== 0 && state.getIn(['compose', 'dirty'])) {
        dispatch(openModal('CONFIRM', {
          message: intl.formatMessage(messages.quoteMessage),
          confirm: intl.formatMessage(messages.quoteConfirm),
          onConfirm: () => dispatch(quoteCompose(status, router)),
        }));
      } else {
        dispatch(quoteCompose(status, router));
      }
    });
  },

  onFavourite (status) {
    if (status.get('favourited')) {
      dispatch(unfavourite(status));
    } else {
      dispatch(favourite(status));
    }
  },

  onBookmark (status) {
    if (status.get('bookmarked')) {
      dispatch(unbookmark(status));
    } else {
      dispatch(bookmark(status));
    }
  },

  onPin (status) {
    if (status.get('pinned')) {
      dispatch(unpin(status));
    } else {
      dispatch(pin(status));
    }
  },

  onEmbed (status) {
    dispatch(openModal('EMBED', {
      id: status.get('id'),
      onError: error => dispatch(showAlertForError(error)),
    }));
  },

  onEdit (status, history) {
    dispatch(requestEditStatus(status, history, intl));
  },

  onDelete (status, history, withRedraft = false) {
    if (!deleteModal) {
      dispatch(deleteStatus(status.get('id'), history, withRedraft));
    } else {
      dispatch(openModal('CONFIRM', {
        message: intl.formatMessage(withRedraft ? messages.redraftMessage : messages.deleteMessage),
        confirm: intl.formatMessage(withRedraft ? messages.redraftConfirm : messages.deleteConfirm),
        onConfirm: () => dispatch(deleteStatus(status.get('id'), history, withRedraft)),
      }));
    }
  },

  onExpire (status) {
    if (!deleteModal) {
      dispatch(expireStatus(status.get('id')));
    } else {
      dispatch(openModal('CONFIRM', {
        message: intl.formatMessage(messages.expireMessage),
        confirm: intl.formatMessage(messages.expireConfirm),
        onConfirm: () => dispatch(expireStatus(status.get('id'))),
      }));
    }
  },

  onDirect (account, router) {
    dispatch((innerDispatch) => {
      if (composerId && innerDispatch(dispatchFullscreenCompose('direct', account, intl, composerId))) {
        return;
      }

      dispatch(directCompose(account, router));
    });
  },

  onMemberList (status, history) {
    history.push(`/statuses/${status.get('id')}/mentions`);
  },

  onMention (account, router) {
    dispatch((innerDispatch) => {
      if (composerId && innerDispatch(dispatchFullscreenCompose('mention', account, intl, composerId))) {
        return;
      }

      dispatch(mentionCompose(account, router));
    });
  },

  onOpenMedia (statusId, media, index, lang, timelineStatusIds, mediaSource) {
    dispatch((_, getState) => {
      dispatch(openModal('MEDIA', {
        statusId,
        media,
        index,
        lang,
        timelineStatusIds,
        mediaSource,
        fullscreenScope: fullscreenModalScope(getState()),
      }));
    });
  },

  onOpenVideo (statusId, media, options, lang) {
    dispatch((_, getState) => {
      dispatch(openModal('VIDEO', {
        statusId,
        media,
        options,
        lang,
        fullscreenScope: fullscreenModalScope(getState()),
      }));
    });
  },

  onTranslate (status, mode) {
    if (mode === 'original') {
      dispatch(setStatusTranslationMode(status.get('id'), 'original'));
    } else {
      dispatch(translateStatus(status.get('id'), mode));
    }
  },

  onBlock (status) {
    const account = status.get('account');
    dispatch(initBlockModal(account));
  },

  onUnblock (account) {
    dispatch(unblockAccount(account.get('id')));
  },

  onReport (status) {
    dispatch(initReport(status.get('account'), status));
  },

  onMute (account) {
    dispatch(initMuteModal(account));
  },

  onUnmute (account) {
    dispatch(unmuteAccount(account.get('id')));
  },

  onMuteConversation (status) {
    if (status.get('muted')) {
      dispatch(unmuteStatus(status.get('id')));
    } else {
      dispatch(muteStatus(status.get('id')));
    }
  },

  onToggleHidden (status) {
    if (status.get('hidden')) {
      dispatch(revealStatus(status.get('id')));
    } else {
      dispatch(hideStatus(status.get('id')));
    }
  },

  onToggleCollapsed (status, isCollapsed) {
    dispatch(toggleStatusCollapse(status.get('id'), isCollapsed));
  },

  onBlockDomain (domain) {
    dispatch(openModal('CONFIRM', {
      message: <FormattedMessage id='confirmations.domain_block.message' defaultMessage='Are you really, really sure you want to block the entire {domain}? In most cases a few targeted blocks or mutes are sufficient and preferable. You will not see content from that domain in any public timelines or your notifications. Your followers from that domain will be removed.' values={{ domain: <strong>{domain}</strong> }} />,
      confirm: intl.formatMessage(messages.blockDomainConfirm),
      onConfirm: () => dispatch(blockDomain(domain)),
      passphrase: confirmDomainBlock && intl.formatMessage(messages.blockDomainPassphrase),
      destructive: true,
    }));
  },

  onUnblockDomain (domain) {
    dispatch(unblockDomain(domain));
  },

  deployPictureInPicture (status, type, mediaProps) {
    dispatch(deployPictureInPicture(status.get('id'), status.getIn(['account', 'id']), type, mediaProps));
  },

  onFollow (account) {
    if (account.getIn(['relationship', 'following']) || account.getIn(['relationship', 'requested'])) {
      if (unfollowModal) {
        dispatch(openModal('CONFIRM', {
          message: <FormattedMessage id='confirmations.unfollow.message' defaultMessage='Are you sure you want to unfollow {name}?' values={{ name: <strong>@{account.get('acct')}</strong> }} />,
          confirm: intl.formatMessage(messages.unfollowConfirm),
          onConfirm: () => dispatch(unfollowAccount(account.get('id'))),
        }));
      } else {
        dispatch(unfollowAccount(account.get('id')));
      }
    } else {
      if (followModal) {
        dispatch(openModal('CONFIRM', {
          message: <FormattedMessage id='confirmations.follow.message' defaultMessage='Are you sure you want to follow {name}?' values={{ name: <strong>@{account.get('acct')}</strong> }} />,
          confirm: intl.formatMessage(messages.followConfirm),
          onConfirm: () => dispatch(followAccount(account.get('id'))),
        }));
      } else {
        dispatch(followAccount(account.get('id')));
      }
    }
  },

  onSubscribe (account) {
    if (account.getIn(['relationship', 'subscribing', '-1'], new Map).size > 0) {
      if (unsubscribeModal) {
        dispatch(openModal('CONFIRM', {
          message: <FormattedMessage id='confirmations.unsubscribe.message' defaultMessage='Are you sure you want to unsubscribe {name}?' values={{ name: <strong>@{account.get('acct')}</strong> }} />,
          confirm: intl.formatMessage(messages.unsubscribeConfirm),
          onConfirm: () => dispatch(unsubscribeAccount(account.get('id'))),
        }));
      } else {
        dispatch(unsubscribeAccount(account.get('id')));
      }
    } else {
      if (subscribeModal) {
        dispatch(openModal('CONFIRM', {
          message: <FormattedMessage id='confirmations.subscribe.message' defaultMessage='Are you sure you want to subscribe {name}?' values={{ name: <strong>@{account.get('acct')}</strong> }} />,
          confirm: intl.formatMessage(messages.subscribeConfirm),
          onConfirm: () => dispatch(subscribeAccount(account.get('id'))),
        }));
      } else {
        dispatch(subscribeAccount(account.get('id')));
      }
    }
  },

  onAddToList (account){
    dispatch(openModal('LIST_ADDER', {
      accountId: account.get('id'),
    }));
  },

  addEmojiReaction (status, name, domain, url, static_url) {
    dispatch(addEmojiReaction(status, name, domain, url, static_url));
  },

  removeEmojiReaction (status, name) {
    dispatch(removeEmojiReaction(status, name));
  },

  onAddReference (id, change) {
    if (!composerId) {
      dispatch(addReference(id, change));
      return;
    }

    dispatch((innerDispatch, getState) => {
      if (!selectComposer(getState(), composerId)) {
        innerDispatch(createComposer(composerId, selectPortableComposerSeed(getState())));
      }

      if (getState().getIn(['fullscreenColumn', 'composerId']) === composerId) {
        innerDispatch(setFullscreenComposerOpen(true));
      }

      innerDispatch(addReferenceToComposer(composerId, id, change));
    });
  },

  onRemoveReference (id) {
    if (!composerId) {
      dispatch(removeReference(id));
      return;
    }

    dispatch((innerDispatch) => {
      innerDispatch(targetComposerAction(removeReference(id), composerId));
    });
  },

  onAddFilter (status) {
    dispatch(initAddFilter(status, { contextType }));
  },

  onOpenAccountContext (hostTimelineId, target) {
    dispatch(openAccountContext({ hostTimelineId, target }));
  },

});

export default injectIntl(connect(makeMapStateToProps, mapDispatchToProps, mergeProps)(Status));
