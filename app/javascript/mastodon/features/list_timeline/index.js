import React, { Fragment } from 'react';
import { connect } from 'react-redux';
import PropTypes from 'prop-types';
import ImmutablePropTypes from 'react-immutable-proptypes';
import StatusListContainer from '../ui/containers/status_list_container';
import Column from '../../components/column';
import ColumnBackButton from '../../components/column_back_button';
import ColumnHeader from '../../components/column_header';
import EmojiMuteColumnLandmark from '../../components/emoji_mute_column_landmark';
import { EmojiMutedPlain } from '../../components/emoji_muted_html';
import { addColumn, removeColumn, moveColumn } from '../../actions/columns';
import { FormattedMessage, defineMessages, injectIntl } from 'react-intl';
import { connectListStream } from '../../actions/streaming';
import { closeExternalFeedView, nextFeedOwner, openExternalFeedView, resumeExternalFeedViews } from '../../actions/external_feeds';
import { expandListTimeline } from '../../actions/timelines';
import { expandWindowedHistory } from '../../actions/windowed_history';
import { listHistoryContract } from '../../windowed_history/sources';
import { fetchList, deleteList, updateList } from '../../actions/lists';
import { openModal } from '../../actions/modal';
import MissingIndicator from '../../components/missing_indicator';
import LoadingIndicator from '../../components/loading_indicator';
import Icon from 'mastodon/components/icon';
import RadioButton from 'mastodon/components/radio_button';
import { defaultColumnWidth } from 'mastodon/initial_state';
import { listPortableComposerEligible } from '../compose/portable_composer_eligibility';
import { DEFAULT_TIMELINE_SPLIT_RATIO } from 'mastodon/components/timeline_splitter';
import PortableComposer from '../compose/portable_composer';
import ColumnDropHint from '../compose/components/column_drop_hint';
import PortableComposerToggle from '../compose/components/portable_composer_toggle';
import { captureVisibleStatusAnchor, columnNodeFromRef, scheduleStatusAnchorRestore } from '../compose/components/portable_composer_scroll';
import { selectPortableComposerVisible } from 'mastodon/selectors/composer';
import { changeSetting } from '../../actions/settings';
import { changeColumnParams } from '../../actions/columns';
import StatusTimelineSplitController, { clampTimelineSplitRatio } from '../ui/components/status_timeline_split_controller';
import { readTimelineLayout } from 'mastodon/utils/timeline_layout';

const messages = defineMessages({
  columnTitle: { id: 'column.lists', defaultMessage: 'Lists' },
  deleteMessage: { id: 'confirmations.delete_list.message', defaultMessage: 'Are you sure you want to permanently delete this list?' },
  deleteConfirm: { id: 'confirmations.delete_list.confirm', defaultMessage: 'Delete' },
  followed:   { id: 'lists.replies_policy.followed', defaultMessage: 'Any followed user' },
  none:    { id: 'lists.replies_policy.none', defaultMessage: 'No one' },
  list:  { id: 'lists.replies_policy.list', defaultMessage: 'Members of the list' },
  splitUnavailable: { id: 'timeline.split_list_unavailable', defaultMessage: 'This list is already split in another column' },
});

const listComposerId = (id, columnId) => (
  columnId ? `portable:list-column:${columnId}` : `portable:list-route:${id}`
);

const mapStateToProps = (state, { columnId, params }) => {
  const uuid = columnId;
  const columns = state.getIn(['settings', 'columns']);
  const index = columns ? columns.findIndex(c => c.get('uuid') === uuid) : -1;
  const columnWidth = (columnId && index >= 0) ? columns.get(index).getIn(['params', 'columnWidth']) : state.getIn(['settings', 'list', 'columnWidth']);
  const composerId = listComposerId(params.id, columnId);
  const onlyMedia = readTimelineLayout(state, columnId, 'list') === 'media';
  const activeTimelineId = `list:${params.id}${onlyMedia ? ':media' : ''}`;

  return {
    list: state.getIn(['lists', params.id]),
    hasUnread: state.getIn(['timelines', activeTimelineId, 'unread']) > 0,
    onlyMedia,
    columnWidth: columnWidth ?? defaultColumnWidth,
    splitRatio: clampTimelineSplitRatio(state.getIn(['settings', 'list', 'splitRatio'], DEFAULT_TIMELINE_SPLIT_RATIO)),
    composerVisible: selectPortableComposerVisible(state, composerId),
  };
};

export default @connect(mapStateToProps)
@injectIntl
class ListTimeline extends React.PureComponent {

  static contextTypes = {
    router: PropTypes.object,
  };

  static propTypes = {
    composerId: PropTypes.string,
    params: PropTypes.object.isRequired,
    dispatch: PropTypes.func.isRequired,
    columnId: PropTypes.string,
    hasUnread: PropTypes.bool,
    onlyMedia: PropTypes.bool,
    multiColumn: PropTypes.bool,
    columnWidth: PropTypes.string,
    splitRatio: PropTypes.number,
    composerVisible: PropTypes.bool,
    list: PropTypes.oneOfType([ImmutablePropTypes.map, PropTypes.bool]),
    intl: PropTypes.object.isRequired,
    location: PropTypes.shape({
      key: PropTypes.string,
    }),
  };

  handlePin = () => {
    const { columnId, dispatch } = this.props;

    if (columnId) {
      dispatch(removeColumn(columnId));
    } else {
      dispatch(addColumn('LIST', { id: this.props.params.id }));
      this.context.router.history.push('/');
    }
  }

  handleMove = (dir) => {
    const { columnId, dispatch } = this.props;
    dispatch(moveColumn(columnId, dir));
  }

  handleSplitRatioCommit = (ratio) => {
    this.props.dispatch(changeSetting(['list', 'splitRatio'], ratio));
  }

  bindExternalFeed (id) {
    this.externalFeedOwner = this.externalFeedOwner || nextFeedOwner();
    this.externalFeedKey = `list:${id}`;
    this.externalFeedToken = this.props.dispatch(openExternalFeedView(this.externalFeedKey, {
      owner: this.externalFeedOwner,
      targets: [{ type: 'list', id: String(id) }],
    }));
  }

  componentDidMount () {
    const { dispatch } = this.props;
    const { id } = this.props.params;

    this.bindExternalFeed(id);
    dispatch(fetchList(id));
    dispatch(expandListTimeline(id, { onlyMedia: this.props.onlyMedia }));

    this.disconnect = dispatch(connectListStream(id));
  }

  componentWillReceiveProps (nextProps) {
    const { dispatch } = this.props;
    const { id } = nextProps.params;

    if (id !== this.props.params.id) {
      if (this.disconnect) {
        this.disconnect();
        this.disconnect = null;
      }

      if (this.externalFeedToken) {
        dispatch(closeExternalFeedView(this.externalFeedKey, this.externalFeedToken, this.externalFeedOwner));
        this.externalFeedToken = null;
      }

      this.bindExternalFeed(id);
      dispatch(fetchList(id));
      dispatch(expandListTimeline(id, { onlyMedia: nextProps.onlyMedia }));

      this.disconnect = dispatch(connectListStream(id));
    }
  }

  componentDidUpdate (prevProps) {
    this.restoreComposerScroll(prevProps);

    if (prevProps.onlyMedia !== this.props.onlyMedia && prevProps.params.id === this.props.params.id) {
      this.props.dispatch(expandListTimeline(this.props.params.id, { onlyMedia: this.props.onlyMedia }));
    }
  }

  componentWillUnmount () {
    if (this.externalFeedToken) {
      this.props.dispatch(closeExternalFeedView(this.externalFeedKey, this.externalFeedToken, this.externalFeedOwner));
      this.externalFeedToken = null;
    }

    if (this.cancelStatusAnchor) {
      this.cancelStatusAnchor();
      this.cancelStatusAnchor = null;
    }

    if (this.disconnect) {
      this.disconnect();
      this.disconnect = null;
    }
  }

  bindColumn = (column) => {
    this.column = column;
    this.columnNode = columnNodeFromRef(column);

    if (this.forwardColumnRef) {
      this.forwardColumnRef(column);
    }

    // The landmark mounts before this ref. Apply the label it already computed
    // without rendering the timeline again.
    if (column && this.landmarkLabel !== undefined && typeof column.setLandmarkLabel === 'function') {
      column.setLandmarkLabel(this.landmarkLabel, this.landmarkSource);
    }
  }

  listColumn = () => this.column;

  holdLandmark = (label, source) => {
    this.landmarkLabel = label;
    this.landmarkSource = source || null;
  };

  restoreComposerScroll = (prevProps) => {
    if (prevProps.params.id !== this.props.params.id) {
      this.statusAnchor = null;
      return;
    }

    const wasMounted = listPortableComposerEligible() && prevProps.composerVisible;
    const isMounted = listPortableComposerEligible() && this.props.composerVisible;

    if (wasMounted === isMounted) {
      return;
    }

    if (this.cancelStatusAnchor) {
      this.cancelStatusAnchor();
    }

    this.cancelStatusAnchor = scheduleStatusAnchorRestore(this.statusAnchor);
    this.statusAnchor = null;
  }

  refreshColumn = () => {
    const { dispatch } = this.props;
    const { id } = this.props.params;

    dispatch(expandListTimeline(id, { onlyMedia: this.props.onlyMedia }));
    dispatch(resumeExternalFeedViews({
      keys: [`list:${id}`],
      targets: [{ type: 'list', id: String(id) }],
    }));
  }

  handleHeaderClick = () => {
    if (this.splitActions) {
      this.splitActions.handleHeaderClick();
    }

    this.refreshColumn();
  }

  handleLoadMore = maxId => {
    const { id } = this.props.params;
    this.props.dispatch(expandListTimeline(id, { maxId, onlyMedia: this.props.onlyMedia }));
  }

  handleLoadMoreHistory = (maxId, anchorId) => {
    const { id } = this.props.params;

    this.props.dispatch(expandWindowedHistory({
      sourceTimelineId: `list:${id}`,
      splitTimelineId: this.splitTimelineId,
      contract: listHistoryContract(id),
      direction: 'older',
      gapCursor: maxId,
      anchorId,
    }));
  }

  handleLoadNewerHistory = (anchorId) => {
    const { id } = this.props.params;

    this.props.dispatch(expandWindowedHistory({
      sourceTimelineId: `list:${id}`,
      splitTimelineId: this.splitTimelineId,
      contract: listHistoryContract(id),
      direction: 'newer',
      anchorId,
    }));
  }

  handleEditClick = () => {
    this.props.dispatch(openModal('LIST_EDITOR', { listId: this.props.params.id }));
  }

  handleDeleteClick = () => {
    const { dispatch, columnId, intl } = this.props;
    const { id } = this.props.params;

    dispatch(openModal('CONFIRM', {
      message: intl.formatMessage(messages.deleteMessage),
      confirm: intl.formatMessage(messages.deleteConfirm),
      onConfirm: () => {
        dispatch(deleteList(id));

        if (!!columnId) {
          dispatch(removeColumn(columnId));
        } else {
          this.context.router.history.push('/lists');
        }
      },
    }));
  }

  handleRepliesPolicyChange = ({ target }) => {
    const { dispatch } = this.props;
    const { id } = this.props.params;
    dispatch(updateList(id, undefined, false, target.value));
  }

  handleToggleComposer = (event) => {
    const { dispatch, composerVisible, columnId, params: { id } } = this.props;
    const column = event.currentTarget.closest('.column') || this.columnNode;

    this.statusAnchor = captureVisibleStatusAnchor(column);
    dispatch(changeSetting(['portableComposerVisibility', listComposerId(id, columnId)], !composerVisible));
  }

  handleWidthChange = (value) => {
    const { columnId, dispatch } = this.props;

    if (columnId) {
      dispatch(changeColumnParams(columnId, 'columnWidth', value));
    } else {
      dispatch(changeSetting(['list', 'columnWidth'], value));
    }
  }

  renderTimeline = (split) => {
    this.forwardColumnRef = split.setColumnRef;

    const { hasUnread, columnId, multiColumn, list, columnWidth, intl, composerVisible, onlyMedia } = this.props;
    const { id } = this.props.params;
    const pinned = !!columnId;
    const title  = list ? list.get('title') : id;
    const projectTitle = !!(list && typeof title === 'string' && title !== '');
    const visibleTitle = projectTitle ? (
      <EmojiMutedPlain tag='span' plain={title} html='' emptyLabel={intl.formatMessage(messages.columnTitle)} />
    ) : title;
    const replies_policy = list ? list.get('replies_policy') : undefined;
    const sourceTimelineId = `list:${id}`;
    const composerId = listComposerId(id, columnId);
    const portableComposer = listPortableComposerEligible() && composerVisible ? (
      <PortableComposer key={composerId} composerId={composerId} surface={{ kind: 'list', key: String(id) }} />
    ) : null;
    const emptyMessage = <FormattedMessage id='empty_column.list' defaultMessage='There is nothing in this list yet. When members of this list post new statuses, they will appear here.' />;

    this.splitTimelineId = split.splitTimelineId;
    this.splitActions = split;

    let timeline;

    if (!split.isSplit) {
      timeline = (
        <StatusListContainer
          composerId={this.props.composerId}
          columnId={columnId}
          layoutScope='list'
          trackScroll={!pinned}
          scrollKey={`list_timeline-${columnId}${onlyMedia ? '-media' : ''}`}
          timelineId={sourceTimelineId}
          dataTimelineId={onlyMedia ? `${sourceTimelineId}:media` : sourceTimelineId}
          onLoadMore={this.handleLoadMore}
          emptyMessage={emptyMessage}
          bindToDocument={!multiColumn}
          prepend={null}
          alwaysPrepend={false}
        />
      );
    } else {
      timeline = (
        <div className='timeline-split' style={{ '--timeline-split-ratio': split.ratio }}>
          <div className='timeline-split__pane timeline-split__pane--live'>
            <StatusListContainer
              composerId={this.props.composerId}
              columnId={columnId}
              layoutScope='list'
              timelineId={sourceTimelineId}
              dataTimelineId={sourceTimelineId}
              includePendingItems
              statusLimit={40}
              manageTimelineScrollState={false}
              trackIntersection={false}
              trackScroll={false}
              scrollKey={`list_timeline-${columnId}-live`}
              emptyMessage={emptyMessage}
              bindToDocument={false}
              prepend={null}
              alwaysPrepend={false}
            />
          </div>

          {split.splitter}

          <div className='timeline-split__pane timeline-split__pane--history'>
            <StatusListContainer
              composerId={this.props.composerId}
              columnId={columnId}
              layoutScope='list'
              trackScroll={multiColumn ? !pinned : false}
              scrollKey={`list_timeline-${columnId}`}
              onLoadMore={this.handleLoadMoreHistory}
              onLoadNewer={this.handleLoadNewerHistory}
              timelineId={sourceTimelineId}
              dataTimelineId={split.splitTimelineId}
              trackIntersection
              emptyMessage={emptyMessage}
              bindToDocument={false}
            />
          </div>
        </div>
      );
    }

    return (
      <Column bindToDocument={!multiColumn} ref={this.bindColumn} label={title} columnWidth={columnWidth} dropComposerId={portableComposer ? composerId : null}>
        <EmojiMuteColumnLandmark column={this.listColumn} holdLabel={this.holdLandmark} plain={typeof title === 'string' ? title : ''} html='' project={projectTitle} emptyLabel={intl.formatMessage(messages.columnTitle)} />
        <ColumnHeader
          columnId={columnId}
          layoutScope='list'
          icon='list-ul'
          active={hasUnread}
          title={visibleTitle}
          onPin={this.handlePin}
          onMove={this.handleMove}
          onClick={this.handleHeaderClick}
          pinned={pinned}
          multiColumn={multiColumn}
          extraButton={(
            <Fragment>
              {split.splitButton}
              {split.jumpButton}
              {split.bookmarkButton}
              {split.resumeButton}
              <PortableComposerToggle enabled={listPortableComposerEligible()} visible={composerVisible} onToggle={this.handleToggleComposer} />
              {split.closeLiveButton}
            </Fragment>
          )}
          columnWidth={columnWidth}
          onWidthChange={this.handleWidthChange}
        >
          <div className='column-settings__row column-header__links'>
            <button className='text-btn column-header__setting-btn' tabIndex='0' onClick={this.handleEditClick}>
              <Icon id='pencil' /> <FormattedMessage id='lists.edit' defaultMessage='Edit list' />
            </button>

            <button className='text-btn column-header__setting-btn' tabIndex='0' onClick={this.handleDeleteClick}>
              <Icon id='trash' /> <FormattedMessage id='lists.delete' defaultMessage='Delete list' />
            </button>
          </div>

          { replies_policy !== undefined && (
            <div role='group' aria-labelledby={`list-${id}-replies-policy`}>
              <span id={`list-${id}-replies-policy`} className='column-settings__section'>
                <FormattedMessage id='lists.replies_policy.title' defaultMessage='Show replies to:' />
              </span>
              <div className='column-settings__row'>
                { ['none', 'list', 'followed'].map(policy => (
                  <RadioButton name='order' key={policy} value={policy} label={intl.formatMessage(messages[policy])} checked={replies_policy === policy} onChange={this.handleRepliesPolicyChange} />
                ))}
              </div>
            </div>
          )}
        </ColumnHeader>

        {split.jumpPanel}

        {split.bookmarkPanel}

        {portableComposer ? <ColumnDropHint /> : null}

        {portableComposer ? (
          <div className='column-portable-composer'>{portableComposer}</div>
        ) : null}

        {timeline}
      </Column>
    );
  }

  render () {
    const { columnId, multiColumn, list, splitRatio, location } = this.props;
    const { id } = this.props.params;
    const sourceTimelineId = `list:${id}`;

    if (typeof list === 'undefined') {
      return (
        <Column>
          <div className='scrollable'>
            <LoadingIndicator />
          </div>
        </Column>
      );
    } else if (list === false) {
      return (
        <Column>
          <ColumnBackButton multiColumn={multiColumn} />
          <MissingIndicator />
        </Column>
      );
    }

    return (
      <StatusTimelineSplitController
        key={sourceTimelineId}
        sourceTimelineId={sourceTimelineId}
        columnId={columnId}
        multiColumn={multiColumn}
        location={location}
        splitRatio={splitRatio}
        onSplitRatioCommit={this.handleSplitRatioCommit}
        unavailableMessage={messages.splitUnavailable}
        historyContract={listHistoryContract(id)}
      >
        {this.renderTimeline}
      </StatusTimelineSplitController>
    );
  }

}
