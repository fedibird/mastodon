import React from 'react';
import PropTypes from 'prop-types';
import { connect } from 'react-redux';
import { FormattedMessage } from 'react-intl';
import { List as ImmutableList } from 'immutable';
import StatusList from 'mastodon/components/status_list';
import StatusListContainer from 'mastodon/features/ui/containers/status_list_container';
import { FULLSCREEN_CARD_MIN_WIDTH, FULLSCREEN_FLOW_MIN_WIDTH, layoutModeForPresentation, fullscreenScaleFactor } from 'mastodon/utils/fullscreen_column';
import { scrollTopDeltaForVisualDelta, usedCssZoom } from 'mastodon/utils/css_zoom';
import { mixTimelineView } from 'mastodon/mix/view';
import { me } from 'mastodon/initial_state';
import { expandFullscreenSource, startFullscreenSource } from '../expand';

const empty = ImmutableList();

const mapStateToProps = (state, { session }) => {
  const source = session.get('source');
  const kind = source.get('kind');
  const presentation = session.get('presentation');
  const accountId = source.get('accountId');
  const blocked = accountId && (state.getIn(['accounts', accountId, 'suspended']) || state.getIn(['relationships', accountId, 'blocked_by']));
  const statusList = state.getIn(['status_lists', source.get('listKey')]);
  const emojiList = state.getIn(['emoji_reactioned_statuses', 'lists', source.get('listKey')]);

  return {
    source,
    presentation,
    viewId: session.get('viewId'),
    composerId: session.get('composerId'),
    anchorStatusId: session.get('anchorStatusId'),
    anchorRevision: session.get('anchorRevision'),
    anchorRowId: session.get('anchorRowId'),
    anchorOffset: session.get('anchorOffset'),
    statusLists: kind === 'status_list' && statusList?.get('queryKey') === source.get('queryKey') ? statusList : null,
    emojiList: kind === 'emoji_reactions' && emojiList?.get('queryKey') === source.get('queryKey') ? emojiList : null,
    statuses: state.get('statuses'),
    accountItems: kind === 'account' && !blocked ? state.getIn(['timelines', source.get('dataTimelineId'), 'items'], empty) : empty,
    accountFeatured: kind === 'account' && !blocked && source.get('featuredTimelineId') ? state.getIn(['timelines', source.get('featuredTimelineId'), 'items'], empty) : null,
    accountLoading: kind === 'account' ? state.getIn(['timelines', source.get('dataTimelineId'), 'isLoading']) : false,
    accountHasMore: kind === 'account' && !blocked ? state.getIn(['timelines', source.get('dataTimelineId'), 'hasMore']) : false,
    mixTimeline: kind === 'mix' ? state.getIn(['mix_timelines', source.get('mixColumnKey')]) : null,
    filters: state.get('filters'),
    filterMatches: state.get('filterMatches'),
    mediaTimeline: kind === 'account_media' && !blocked ? state.getIn(['timelines', source.get('dataTimelineId')]) : null,
  };
};

class FullscreenStream extends React.PureComponent {

  static propTypes = {
    dispatch: PropTypes.func.isRequired,
    session: PropTypes.object.isRequired,
    source: PropTypes.object,
    presentation: PropTypes.object,
    viewId: PropTypes.string,
    composerId: PropTypes.string,
    anchorStatusId: PropTypes.string,
    anchorRevision: PropTypes.number,
    anchorRowId: PropTypes.string,
    anchorOffset: PropTypes.number,
    onFullscreenMedia: PropTypes.func,
    statusLists: PropTypes.object,
    emojiList: PropTypes.object,
    statuses: PropTypes.object,
    accountItems: PropTypes.object,
    accountFeatured: PropTypes.object,
    accountLoading: PropTypes.bool,
    accountHasMore: PropTypes.bool,
    mixTimeline: PropTypes.object,
    filters: PropTypes.object,
    filterMatches: PropTypes.object,
    mediaTimeline: PropTypes.object,
  };

  anchored = false;

  setRoot = (node) => {
    this.root = node;
  };

  componentWillUnmount () {
    this.releaseSource?.();
  }

  componentDidMount () {
    this.releaseSource = this.props.dispatch((dispatch, getState) => startFullscreenSource(dispatch, getState, this.props.source));
    this.scrollToAnchor();
  }

  componentDidUpdate (previous) {
    if (previous.anchorRevision !== this.props.anchorRevision) this.anchored = false;
    this.scrollToAnchor();
  }

  scrollToAnchor () {
    const { anchorStatusId, anchorRowId, anchorOffset } = this.props;

    if (this.anchored || !anchorStatusId || !this.root || !window.CSS || !window.CSS.escape) {
      return;
    }

    const row = anchorRowId && this.root.querySelector(`article[data-id="${window.CSS.escape(anchorRowId)}"]`);
    const node = row || this.root.querySelector(`[data-id="${window.CSS.escape(anchorStatusId)}"]`);
    const scroller = this.root.querySelector('.scrollable');

    if (!node || !scroller) {
      return;
    }

    const visualDelta = node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - (row && Number.isFinite(anchorOffset) ? anchorOffset : 0);
    scroller.scrollTop += scrollTopDeltaForVisualDelta(visualDelta, usedCssZoom(scroller));
    this.anchored = true;
    if (row) row.querySelector('.media-gallery__item-thumbnail, .media-gallery__item-gifv-thumbnail')?.focus({ preventScroll: true });
  }

  handleLoadMore = (maxId) => {
    let cursor = typeof maxId === 'string' ? maxId : undefined;

    if (!cursor && this.props.source.get('expand') === 'account_media' && this.props.mediaTimeline) {
      const ids = this.props.mediaTimeline.get('items');
      cursor = ids && ids.findLast ? ids.findLast(id => id !== null) : undefined;
    }

    this.props.dispatch((dispatch, getState) => {
      expandFullscreenSource(dispatch, getState, this.props.source, cursor);
    });
  };

  statusListProps () {
    const { presentation, viewId, composerId } = this.props;
    const appearance = presentation.get('appearance');
    const scale = fullscreenScaleFactor(presentation.get('scale'));

    return {
      layoutMode: layoutModeForPresentation(presentation.toJS()),
      flowColumns: appearance === 'normal' ? Number(presentation.get('columns')) || 1 : undefined,
      columnMinWidth: appearance === 'card' ? FULLSCREEN_CARD_MIN_WIDTH : FULLSCREEN_FLOW_MIN_WIDTH,
      contentScale: appearance === 'media' ? 1 : scale,
      disableHeightCache: true,
      bindToDocument: false,
      trackScroll: false,
      scrollKey: `fullscreen:${viewId}:${this.props.source.get('sourceKey')}`,
      contextHostId: viewId,
      composerId,
      onLoadMore: this.handleLoadMore,
      suppressMediaControls: true,
      onFullscreenMedia: this.props.onFullscreenMedia,
      mediaShape: presentation.get('mediaShape'),
      mediaSize: presentation.get('mediaSize'),
      mediaVisibility: presentation.get('mediaVisibility'),
      emptyMessage: <FormattedMessage id='fullscreen_column.empty' defaultMessage='Nothing to show yet.' />,
    };
  }

  renderTimeline () {
    const { source } = this.props;
    const shared = this.statusListProps();

    return (
      <StatusListContainer
        {...shared}
        timelineId={source.get('timelineId')}
        dataTimelineId={source.get('dataTimelineId')}
        layoutScope={source.get('scope')}
        presentationOverride
        passiveView
        manageTimelineScrollState={false}
      />
    );
  }

  renderStatusList (record) {
    const { presentation, statuses } = this.props;
    const media = presentation.get('appearance') === 'media';

    return (
      <StatusList
        {...this.statusListProps()}
        statusIds={(record && record.get('items')) || empty}
        hasMore={!!(record && (record.get('next') || record.get('hasMore')))}
        isLoading={!!(record && record.get('isLoading'))}
        mediaStatuses={media ? statuses : null}
      />
    );
  }

  renderAccount () {
    const { presentation, statuses, accountItems, accountFeatured, accountLoading, accountHasMore } = this.props;
    const media = presentation.get('appearance') === 'media';

    return (
      <StatusList
        {...this.statusListProps()}
        timelineId='account'
        statusIds={accountItems || empty}
        featuredStatusIds={accountFeatured}
        hasMore={accountHasMore}
        isLoading={accountLoading}
        mediaStatuses={media ? statuses : null}
      />
    );
  }

  currentMixView () {
    const { mixTimeline, statuses, filters, filterMatches } = this.props;
    return mixTimelineView(mixTimeline, statuses, filters, me, undefined, filterMatches);
  }

  mixContextType = (id) => {
    const view = this.currentMixView();
    return view && view.contextById ? view.contextById[id] : null;
  }

  mixWarnings = (id) => {
    const view = this.currentMixView();
    return (view && view.warningsById && view.warningsById[id]) || [];
  }

  renderMix () {
    const { statuses, presentation } = this.props;
    const view = this.currentMixView();
    const media = presentation.get('appearance') === 'media';

    return (
      <StatusList
        {...this.statusListProps()}
        timelineId='mix'
        statusIds={view && view.statusIds ? view.statusIds : empty}
        filterStatusIds={view && view.reconciliationIds}
        hasMore={!!(view && view.hasMore)}
        isLoading={!!(view && (view.waiting || view.running))}
        mediaStatuses={media ? statuses : null}
        contextTypeForId={this.mixContextType}
        warningTitlesForId={this.mixWarnings}
      />
    );
  }

  renderAccountMedia () {
    const { mediaTimeline, statuses, source } = this.props;

    // Use the same mixed-media gallery and filter/visibility context as the
    // other fullscreen sources, without sharing the old profile tab's cursor.
    return (
      <StatusList
        {...this.statusListProps()}
        timelineId='account'
        dataTimelineId={source.get('dataTimelineId')}
        statusIds={mediaTimeline?.get('items', empty) || empty}
        hasMore={!!mediaTimeline?.get('hasMore')}
        isLoading={!!mediaTimeline?.get('isLoading')}
        mediaStatuses={statuses}
      />
    );
  }


  render () {
    const kind = this.props.source.get('kind');
    const appearance = this.props.presentation.get('appearance');
    const scalable = appearance !== 'media' && ['timeline', 'status_list', 'emoji_reactions', 'account', 'mix'].includes(kind);
    const scale = scalable ? fullscreenScaleFactor(this.props.presentation.get('scale')) : 1;
    let body = null;

    if (kind === 'timeline') {
      body = this.renderTimeline();
    } else if (kind === 'status_list') {
      body = this.renderStatusList(this.props.statusLists);
    } else if (kind === 'emoji_reactions') {
      body = this.renderStatusList(this.props.emojiList);
    } else if (kind === 'account') {
      body = this.renderAccount();
    } else if (kind === 'mix') {
      body = this.renderMix();
    } else if (kind === 'account_media') {
      body = this.renderAccountMedia();

    }

    return (
      <div className='fullscreen-column__stream' ref={this.setRoot} data-appearance={appearance} data-columns={this.props.presentation.get('columns')}>
        <div
          className='fullscreen-column__scale'
          // Flex stretch already accounts for zoom on both axes.
          style={scale === 1 ? undefined : { zoom: scale, ...(scale < 1 ? { '--fullscreen-touch-target': 24 / scale + 'px' } : {}) }}
        >
          {body}
        </div>
      </div>
    );
  }

}

export default connect(mapStateToProps)(FullscreenStream);
