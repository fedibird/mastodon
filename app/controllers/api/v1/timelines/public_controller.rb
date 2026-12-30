# frozen_string_literal: true

class Api::V1::Timelines::PublicController < Api::BaseController
  include AnonymousTimelineCaching

  before_action -> { authorize_if_got_token! :read, :'read:statuses' }
  before_action :require_user!, only: [:show], if: :require_auth?
  after_action :insert_pagination_headers, if: -> { @page_ids.present? }

  around_action :measure_profile_cache, only: :show

  def show
    if page_cache_enabled?
      cache = anonymous_page_cache
    else
      cache_if_unauthenticated!
    end

    render_timeline_page(cache, 'anonymous_page.public_feed', preload_emojis: anonymous_federated_page?)
  end

  private

  def page_cache_enabled?
    ENV['FEDIBIRD_PUBLIC_TIMELINE_CACHE'] == 'true' && first_page_query?
  end

  def anonymous_page_cache
    return unless request.path_info == '/api/v1/timelines/public' && anonymous_page_request? && anonymous_federated_page?

    # Localized sets session[:locale]. Do not turn a cookie-free API call into
    # a session, and never share the response headers themselves.
    request.session_options[:skip] = true
    PublicFeed::AnonymousPageCache.new(public_feed, request.base_url, request.script_name, request.format.symbol, limit_param(DEFAULT_STATUSES_LIMIT))
  end

  def anonymous_federated_page?
    !(doorkeeper_token || current_user || compact? || truthy_param?(:local) || truthy_param?(:remote) || params[:domain])
  end

  def measure_profile_cache(&block)
    return yield unless anonymous_federated_page?

    ProfileCacheMetrics.measure(-> { @page_ids.size }, &block)
  end

  def render_statuses
    if compact?
      render json: CompactStatusesPresenter.new(statuses: @statuses), serializer: REST::CompactStatusesSerializer, application_name: doorkeeper_token&.application&.name
    else
      account_ids = @statuses.filter(&:quote?).map { |status| status.quote.account_id }.uniq

      render json: @statuses, each_serializer: REST::StatusSerializer, relationships: StatusRelationshipsPresenter.new(@statuses, current_user&.account_id), account_relationships: AccountRelationshipsPresenter.new(account_ids, current_user&.account_id), application_name: doorkeeper_token&.application&.name
    end
  end

  def require_auth?
    !Setting.timeline_preview
  end

  def disable_federated_timeline?
    !(truthy_param?(:local) || params[:domain]) && (current_user && !current_user.setting_enable_federated_timeline)
  end

  def load_statuses
    return [] if disable_federated_timeline?
    
    cached_public_statuses_page
  end

  def cached_public_statuses_page
    cache_collection(public_statuses, Status)
  end

  def public_statuses
    public_feed.get(
      limit_param(DEFAULT_STATUSES_LIMIT),
      params[:max_id],
      params[:since_id],
      params[:min_id]
    )
  end

  def public_feed
    PublicFeed.new(
      current_account,
      index: truthy_param?(:index),
      local: truthy_param?(:local),
      remote: truthy_param?(:remote),
      domain: params[:domain],
      only_media: truthy_param?(:only_media),
      without_media: truthy_param?(:without_media),
      without_bot: without_bot?,
      application: doorkeeper_token&.application
    )
  end

  def without_bot?
    true & (params[:without_bot].nil? && current_user&.setting_hide_bot_on_public_timeline || truthy_param?(:without_bot))
  end

  def compact?
    truthy_param?(:compact)
  end

  def insert_pagination_headers
    set_pagination_headers(next_path, prev_path)
  end

  def pagination_params(core_params)
    params.slice(:local, :remote, :domain, :limit, :only_media, :without_media, :without_bot, :index).permit(:local, :remote, :domain, :limit, :only_media, :without_media, :without_bot, :index).merge(core_params)
  end

  def next_path
    api_v1_timelines_public_url pagination_params(max_id: pagination_max_id)
  end

  def prev_path
    api_v1_timelines_public_url pagination_params(min_id: pagination_since_id)
  end

  def pagination_max_id
    @page_ids.last
  end

  def pagination_since_id
    @page_ids.first
  end
end
