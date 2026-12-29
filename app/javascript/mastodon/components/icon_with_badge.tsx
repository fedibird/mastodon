import React from 'react';
import PropTypes from 'prop-types';
import Icon from 'mastodon/components/icon';

interface Props {
  id: string;
  count: number;
  countMax: number;
  issueBadge?: boolean;
  className?: string;
}

const IconWithBadge = ({ id, count, countMax, issueBadge, className }: Props) => {
  const formatNumber = (num: number) => num > countMax ? `${countMax}+` : num;

  return (
    <i className='icon-with-badge'>
      <Icon id={id} fixedWidth className={className} />
      {count > 0 && <i className='icon-with-badge__badge'>{formatNumber(count)}</i>}
      {issueBadge && <i className='icon-with-badge__issue-badge' />}
    </i>
  );
};

IconWithBadge.propTypes = {
  id: PropTypes.string.isRequired,
  count: PropTypes.number.isRequired,
  countMax: PropTypes.number,
  issueBadge: PropTypes.bool,
  className: PropTypes.string,
};

IconWithBadge.defaultProps = {
  countMax: 40,
};

export default IconWithBadge;
