import React from 'react';
import PropTypes from 'prop-types';
import scheduleIdleTask from '../features/ui/util/schedule_idle_task';
import getRectFromEntry from '../features/ui/util/get_rect_from_entry';

// Diff these props in the "unrendered" state
const updateOnPropsForUnrendered = ['id', 'index', 'listLength', 'cachedHeight'];

// Compact cards keep their 4px vertical margins outside the article and
// inside the masonry slot. Freezing only the article box drops those
// margins when the row unrenders, so the slot shrinks by 8px and the
// column below jumps until the row is rendered again.
export const heightToPreserve = (articleHeight, slotHeight) => (
  typeof slotHeight === 'number' && slotHeight > articleHeight ? slotHeight : articleHeight
);

export default class IntersectionObserverArticle extends React.Component {

  static propTypes = {
    intersectionObserverWrapper: PropTypes.object.isRequired,
    id: PropTypes.oneOfType([PropTypes.string, PropTypes.number]),
    statusId: PropTypes.oneOfType([PropTypes.string, PropTypes.number]),
    index: PropTypes.oneOfType([PropTypes.string, PropTypes.number]),
    listLength: PropTypes.oneOfType([PropTypes.string, PropTypes.number]),
    saveHeightKey: PropTypes.string,
    cachedHeight: PropTypes.number,
    contentScale: PropTypes.number,
    onHeightChange: PropTypes.func,
    children: PropTypes.node,
    tabIndex: PropTypes.string,
    onIntersectionChange: PropTypes.func,
    onBeforeLayoutChange: PropTypes.func,
  };

  static defaultProps = {
    tabIndex: '0',
  };

  state = {
    isHidden: false, // set to true in requestIdleCallback to trigger un-render
  }

  shouldComponentUpdate (nextProps, nextState) {
    const isUnrendered = !this.state.isIntersecting && (this.state.isHidden || this.props.cachedHeight);
    const willBeUnrendered = !nextState.isIntersecting && (nextState.isHidden || nextProps.cachedHeight);
    if (!!isUnrendered !== !!willBeUnrendered) {
      // If we're going from rendered to unrendered (or vice versa) then update
      return true;
    }
    // If we are and remain hidden, diff based on props
    if (isUnrendered) {
      return !updateOnPropsForUnrendered.every(prop => nextProps[prop] === this.props[prop]);
    }
    // Else, assume the children have changed
    return true;
  }

  componentDidMount () {
    const { intersectionObserverWrapper, id } = this.props;

    intersectionObserverWrapper.observe(
      id,
      this.node,
      this.handleIntersection,
    );

    this.componentMounted = true;
  }

  componentWillUnmount () {
    const { intersectionObserverWrapper, id, statusId, onIntersectionChange } = this.props;

    // unobserve removes the callback without reporting that the row left.
    if (onIntersectionChange) {
      onIntersectionChange(id, false, null, statusId);
    }

    intersectionObserverWrapper.unobserve(id, this.node);
    this.componentMounted = false;
  }

  handleIntersection = (entry) => {
    const { id, onIntersectionChange } = this.props;
    if (entry.isIntersecting && !this.state.isIntersecting) this.props.onBeforeLayoutChange?.();

    if (onIntersectionChange) {
      onIntersectionChange(id, entry.isIntersecting, entry, this.props.statusId);
    }

    this.entry = entry;

    scheduleIdleTask(this.calculateHeight);
    this.setState(this.updateStateAfterIntersection);
  }

  updateStateAfterIntersection = (prevState) => {
    if (prevState.isIntersecting !== false && !this.entry.isIntersecting) {
      scheduleIdleTask(this.hideIfNotIntersecting);
    }
    return {
      isIntersecting: this.entry.isIntersecting,
      isHidden: false,
    };
  }

  masonrySlotHeight = (articleHeight) => {
    const layoutItem = this.node && this.node.closest && this.node.closest('[data-layout-key]');

    if (!layoutItem || layoutItem === this.node) {
      return articleHeight;
    }

    return heightToPreserve(articleHeight, layoutItem.getBoundingClientRect().height);
  }

  calculateHeight = () => {
    // A row that is already unrendered no longer has its natural box.
    // Measuring it would freeze the collapsed placeholder instead.
    if (!this.componentMounted || !this.entry || this.state.isHidden) {
      return;
    }

    const { onHeightChange, saveHeightKey, id } = this.props;
    // save the height of the fully-rendered element (this is expensive
    // on Chrome, where we need to fall back to getBoundingClientRect)
    // DOMRect includes fullscreen CSS zoom. A placeholder's CSS height
    // receives that same zoom again when painted.
    this.height = this.masonrySlotHeight(getRectFromEntry(this.entry).height) / (this.props.contentScale || 1);

    if (onHeightChange && saveHeightKey) {
      onHeightChange(saveHeightKey, id, this.height);
    }
  }

  hideIfNotIntersecting = () => {
    if (!this.componentMounted) {
      return;
    }

    // When the browser gets a chance, test if we're still not intersecting,
    // and if so, set our isHidden to true to trigger an unrender. The point of
    // this is to save DOM nodes and avoid using up too much memory.
    // See: https://github.com/mastodon/mastodon/issues/2900
    this.setState((prevState) => ({ isHidden: !prevState.isIntersecting }));
  }

  handleRef = (node) => {
    this.node = node;
  }

  render () {
    const { children, id, index, listLength, cachedHeight, tabIndex } = this.props;
    const { isIntersecting, isHidden } = this.state;

    if (!isIntersecting && (isHidden || cachedHeight)) {
      return (
        <article
          ref={this.handleRef}
          aria-posinset={index + 1}
          aria-setsize={listLength}
          style={{ height: `${this.height || cachedHeight}px`, opacity: 0, overflow: 'hidden' }}
          data-id={id}
          tabIndex={tabIndex}
        >
          {children && React.cloneElement(children, { hidden: true })}
        </article>
      );
    }

    return (
      <article ref={this.handleRef} aria-posinset={index + 1} aria-setsize={listLength} data-id={id} tabIndex={tabIndex}>
        {children && React.cloneElement(children, { hidden: false })}
      </article>
    );
  }

}
