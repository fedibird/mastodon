# frozen_string_literal: true

class Api::V1::Timelines::ListController < Api::BaseController
  before_action -> { doorkeeper_authorize! :read, :'read:lists' }
  before_action :require_user!
  before_action :set_list
  before_action :set_statuses

  after_action :insert_pagination_headers, unless: -> { @statuses.empty? }

  def show
    return render_statuses if @statuses.empty?

    originals = {}.compare_by_identity
    @statuses.each { |status| originals[status] = status.reblog if status.reblog? }
    TimelineLinkLookups.for_page(@statuses, authenticated: current_user.present?, list_originals: originals) { render_statuses }
  end

  private

  def render_statuses
    if compact?
      render json: CompactStatusesPresenter.new(statuses: @statuses), serializer: REST::CompactStatusesSerializer, application_name: doorkeeper_token&.application&.name
    elsif @statuses.empty?
      render json: []
    else
      account_ids = @statuses.filter(&:quote?).map { |status| status.quote.account_id }.uniq

      render json: @statuses, each_serializer: REST::StatusSerializer, list_accounts: {}.compare_by_identity, relationships: StatusRelationshipsPresenter.new(@statuses, current_user&.account_id), account_relationships: AccountRelationshipsPresenter.new(account_ids, current_user&.account_id), application_name: doorkeeper_token&.application&.name
    end
  end

  def set_list
    @list = List.where(account: current_account).find(params[:id])
  end

  def set_statuses
    @statuses = cached_list_statuses
  end

  def cached_list_statuses
    ListTimelinePreloader.call(list_statuses.to_a, current_user)
  end

  def list_statuses
    feed = list_feed
    limit = limit_param(DEFAULT_STATUSES_LIMIT)
    if ExternalBridge::Feeds::Feature.permitted?(current_user)
      ExternalBridge::Feeds::Compose.new(user: current_user, feed: feed, destination: 'list', list: @list).call(
        limit,
        params[:max_id],
        params[:since_id],
        params[:min_id],
        [],
        only_media: truthy_param?(:only_media)
      )
    else
      feed.get(limit, params[:max_id], params[:since_id], params[:min_id], [], only_media: truthy_param?(:only_media))
    end
  end

  def list_feed
    ListFeed.new(@list)
  end

  def compact?
    truthy_param?(:compact)
  end

  def insert_pagination_headers
    set_pagination_headers(next_path, prev_path)
  end

  def pagination_params(core_params)
    permitted = params.slice(:limit, :only_media).permit(:limit, :only_media)
    permitted[:compact] = params[:compact] if truthy_param?(:compact)
    permitted.merge(core_params)
  end

  def next_path
    api_v1_timelines_list_url params[:id], pagination_params(max_id: pagination_max_id)
  end

  def prev_path
    api_v1_timelines_list_url params[:id], pagination_params(min_id: pagination_since_id)
  end

  def pagination_max_id
    @statuses.last.id
  end

  def pagination_since_id
    @statuses.first.id
  end
end
