import { draftExitGuard } from '../features/ui/draft_exit_guard';

describe('draft exit confirmation', () => {
  const intl = { formatMessage: jest.fn(() => '未送信の投稿があります') };

  it.each([
    [false, false, false],
    [false, true, false],
    [false, false, true],
    [false, true, true],
    [true, false, false],
  ])('does not warn for composing=%s text=%s attachments=%s', (isComposing, hasComposingText, hasMediaAttachments) => {
    expect(draftExitGuard({ isComposing, hasComposingText, hasMediaAttachments, intl })).toBeNull();
  });

  it.each([[true, false], [false, true], [true, true]])('keeps warning after cancellation for text=%s attachments=%s', (hasComposingText, hasMediaAttachments) => {
    const props = { isComposing: true, hasComposingText, hasMediaAttachments, intl, dispatch: jest.fn() };
    const guard = draftExitGuard(props);
    expect(intl.formatMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'ui.beforeunload' }));
    props.isComposing = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const event = { preventDefault: jest.fn() };
      guard(event);
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(event.returnValue).toBe('未送信の投稿があります');
    }
    expect(props.dispatch).not.toHaveBeenCalled();
  });
});
