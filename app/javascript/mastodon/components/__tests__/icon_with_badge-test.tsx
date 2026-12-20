import React from 'react';
import { render } from '@testing-library/react';

import IconWithBadge from 'mastodon/components/icon_with_badge';

describe('IconWithBadge', () => {
  it('keeps the issue indicator independent from the unread count', () => {
    const { container } = render(<IconWithBadge id='bell' count={0} issueBadge />);

    expect(container.querySelector('.fa-bell.fa-fw')).not.toBeNull();
    expect(container.querySelector('.icon-with-badge__badge')).toBeNull();
    expect(container.querySelector('.icon-with-badge__issue-badge')).not.toBeNull();
  });

  it('uses the default limit and respects a custom limit', () => {
    const { container, rerender } = render(<IconWithBadge id='bell' count={41} />);
    expect(container.textContent).toBe('40+');

    rerender(<IconWithBadge id='bell' count={5} countMax={5} />);
    expect(container.textContent).toBe('5');

    rerender(<IconWithBadge id='bell' count={6} countMax={5} />);
    expect(container.textContent).toBe('5+');
  });
});
