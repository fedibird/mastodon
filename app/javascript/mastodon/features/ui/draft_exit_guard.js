import { defineMessages } from 'react-intl';

const messages = defineMessages({
  beforeUnload: { id: 'ui.beforeunload', defaultMessage: 'Your draft will be lost if you leave Mastodon.' },
});

function requestConfirmation(message, event) {
  event.preventDefault();
  // Some browsers still require returnValue. Others show their own text.
  event.returnValue = message;
}

export function draftExitGuard({ isComposing, hasComposingText, hasMediaAttachments, intl }) {
  if (!isComposing || !(hasComposingText || hasMediaAttachments)) return null;

  return requestConfirmation.bind(null, intl.formatMessage(messages.beforeUnload));
}
