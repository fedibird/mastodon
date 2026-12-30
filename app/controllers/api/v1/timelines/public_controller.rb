# frozen_string_literal: true

class Api::V1::Timelines::PublicController < Api::BaseController
  before_action -> { authorize_if_got_token! :read, :'read:statuses' }
  before_action :require_user!, only: [:show], if: :require_auth?
  after_action :insert_pagination_headers, if: -> { @page_ids.present? }

  around_action :measure_profile_cache, only: :show

  def show
    cache = anonymous_page_cache if page_cache_enabled?

    page = cache&.read
    if cache
      ProfileCacheMetrics.counts&.record(:page, page.present?)
      ActiveSupport::Notifications.instrument('anonymous_page.public_feed', hit: page.present?)
    end

    if page
      @page_ids = page.fetch(:ids)
      render body: page.fetch(:body), content_type: 'application/json'
      return
    end

    @statuses = load_statuses
    @page_ids = @statuses.map(&:id)
    cache&.prepare(@statuses)
    TimelineLinkLookups.for_page(@statuses, authenticated: current_user.present?, preload_emojis: anonymous_federated_page?) { render_statuses }

    cache&.write(response.body) if response.status == 200
  end

  private

  def page_cache_enabled?
    ENV['FEDIBIRD_PUBLIC_TIMELINE_CACHE'] == 'true' && ['', 'limit=20', 'limit=40'].include?(request.query_string)
  end

  def anonymous_page_cache
    return unless request.get? && !request.head? && request.path_info == '/api/v1/timelines/public'
    return if %w(HTTP_AUTHORIZATION HTTP_COOKIE HTTP_SIGNATURE HTTP_SIGNATURE_INPUT HTTP_TRANSFER_ENCODING).any? { |name| request.get_header(name).present? }
    return unless request.content_length.zero? && request.request_parameters.empty?
    return if request.authorization.present? || whitelist_mode? || user_signed_in? || current_account || !anonymous_federated_page?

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
