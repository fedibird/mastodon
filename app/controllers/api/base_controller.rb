# frozen_string_literal: true

class Api::BaseController < ApplicationController
  DEFAULT_STATUSES_LIMIT = 20
  DEFAULT_ACCOUNTS_LIMIT = 40

  include RateLimitHeaders
  include AccessTokenTrackingConcern
  include ApiCachingConcern

  prepend_before_action :verify_web_ui_token!

  vary_by 'Authorization'

  skip_before_action :store_current_location
  skip_before_action :require_functional!, unless: :whitelist_mode?

  before_action :assign_external_bridge_viewer
  before_action :require_authenticated_user!, if: :disallow_unauthenticated_api_access?
  before_action :require_not_suspended!
  before_action :set_cache_headers
  around_action :measure_status_cache, if: -> { ENV['FEDIBIRD_API_CACHE_METRICS'] == 'true' }
  after_action :record_online_activity, if: -> { OnlineActivity.enabled? }

  protect_from_forgery with: :null_session

  content_security_policy do |p|
    # Set every directive that does not have a fallback
    p.default_src :none
    p.frame_ancestors :none
    p.form_action :none

    # Disable every directive with a fallback to cut on response size
    p.base_uri false
    p.font_src false
    p.img_src false
    p.style_src false
    p.media_src false
    p.frame_src false
    p.manifest_src false
    p.connect_src false
    p.script_src false
    p.child_src false
    p.worker_src false
  end

  rescue_from ActiveRecord::RecordInvalid, Mastodon::ValidationError do |e|
    render json: { error: e.to_s }, status: 422
  end

  rescue_from ActiveRecord::RecordNotUnique do
    render json: { error: 'Duplicate record' }, status: 422
  end

  rescue_from Date::Error do
    render json: { error: 'Invalid date supplied' }, status: 422
  end

  rescue_from ActiveRecord::RecordNotFound do
    render json: { error: 'Record not found' }, status: 404
  end

  rescue_from HTTP::Error, Mastodon::UnexpectedResponseError do
    render json: { error: 'Remote data could not be fetched' }, status: 503
  end

  rescue_from OpenSSL::SSL::SSLError do
    render json: { error: 'Remote SSL certificate could not be verified' }, status: 503
  end

  rescue_from Mastodon::NotPermittedError do
    render json: { error: 'This action is not allowed' }, status: 403
  end

  rescue_from Mastodon::EmojiReactionPolicyError do |error|
    body = { error: error.message, error_code: error.error_code }
    body[:details] = error.details if error.details.present?
    render json: body, status: error.http_status
  end

  rescue_from Seahorse::Client::NetworkingError do |e|
    Rails.logger.warn "Storage server error: #{e}"
    render json: { error: 'There was a temporary problem serving your request, please try again' }, status: 503
  end

  rescue_from Mastodon::RaceConditionError, Stoplight::Error::RedLight do
    render json: { error: 'There was a temporary problem serving your request, please try again' }, status: 503
  end

  rescue_from PublicFeed::DomainPage::Unavailable do
    response.cache_control.replace(no_store: true)
    response.headers['Retry-After'] = '10'
    render json: { error: 'Domain timeline temporarily unavailable' }, status: 503
  end

  rescue_from Mastodon::RateLimitExceededError do
    render json: { error: I18n.t('errors.429') }, status: 429
  end

  rescue_from ActionController::ParameterMissing, Mastodon::InvalidParameterError do |e|
    render json: { error: e.to_s }, status: 400
  end

  def doorkeeper_unauthorized_render_options(error: nil)
    { json: { error: (error.try(:description) || 'Not authorized') } }
  end

  def doorkeeper_forbidden_render_options(*)
    { json: { error: 'This action is outside the authorized scopes' } }
  end

  protected

  def set_pagination_headers(next_path = nil, prev_path = nil)
    links = []
    links << [next_path, [%w(rel next)]] if next_path
    links << [prev_path, [%w(rel prev)]] if prev_path
    response.headers['Link'] = LinkHeader.new(links) unless links.empty?
  end

  def limit_param(default_limit, max_limit = nil)
    return default_limit unless params[:limit]

    [params[:limit].to_i.abs, max_limit || (default_limit * 2)].min
  end

  def params_slice(*keys)
    params.slice(*keys).permit(*keys)
  end

  def measure_status_cache(&block)
    group = ProfileCacheMetrics::GROUPS[controller_path]
    return yield unless group && request.get? && !request.head?

    ProfileCacheMetrics.set(counts: ProfileCacheMetrics::Counts.new) do
      block.call.tap { report_status_cache(group) if response.successful? }
    end
  end

  def report_status_cache(group)
    viewer = if current_user
               :authenticated
             elsif doorkeeper_token
               :application
             else
               :anonymous
             end
    probes = ProfileCacheMetrics.counts
    Rails.logger.info("api_cache_v1 group=#{group} viewer=#{viewer} #{probes.summary} #{probes.ratio(:page)}")
  rescue StandardError
    # A metrics failure must not affect the response or retry the action.
    nil
  end

  def record_online_activity
    # Use the already resolved token owner only. Never load an account for metrics.
    return unless response.successful? && @current_resource_owner && doorkeeper_token&.accessible?

    account_id = @current_resource_owner.account_id
    OnlineActivity.record('api', account_id)
    OnlineActivity.record('interaction', account_id) if interaction_request?
    OnlineActivity.record('reading', account_id) if marker_advanced?
  rescue StandardError
    # Do not change an API response on a metrics failure.
    nil
  end

  def interaction_request?
    case controller_path
    when 'api/v1/statuses', 'api/v1/statuses/favourites', 'api/v1/statuses/reblogs'
      action_name == 'create'
    when 'api/v1/statuses/emoji_reactions'
      action_name == 'update'
    end
  end

  def marker_advanced?
    false
  end

  def verify_web_ui_token!
    context = WebUiDomains::Middleware.strict_context(request)
    token = doorkeeper_token
    if token
      return if WebUiDomains::TokenBinding.allowed?(token, context) && (!context || web_ui_owner_matches?(token))
    else
      return unless context && (request.authorization.present? || params.key?(:access_token) || params.key?(:bearer_token))
    end

    response.cache_control.replace(no_store: true)
    render json: { error: 'Invalid access token' }, status: 401
  end

  def web_ui_owner_matches?(token)
    cookie_user = warden.user(:user)
    cookie_user.nil? || cookie_user.id == token.resource_owner_id
  end

  def current_resource_owner
    @current_resource_owner ||= User.find(doorkeeper_token.resource_owner_id) if doorkeeper_token
  end

  def current_user
    return current_resource_owner if WebUiDomains::Middleware.strict_context(request) && !is_a?(Api::Web::BaseController)

    current_resource_owner || super
  rescue ActiveRecord::RecordNotFound
    nil
  end

  def require_authenticated_user!
    render json: { error: 'This method requires an authenticated user' }, status: 401 unless current_user
  end

  def require_not_suspended!
    render json: { error: 'Your login is currently disabled' }, status: 403 if current_user&.account&.suspended?
  end

  def require_user!
    if !current_user
      render json: { error: 'This method requires an authenticated user' }, status: 422
    elsif !current_user.confirmed?
      render json: { error: 'Your login is missing a confirmed e-mail address' }, status: 403
    elsif !current_user.approved?
      render json: { error: 'Your login is currently pending approval' }, status: 403
    elsif !current_user.functional?
      render json: { error: 'Your login is currently disabled' }, status: 403
    else
      update_user_sign_in
    end
  end

  # Redefine `require_functional!` to properly output JSON instead of HTML redirects
  def require_functional!
    return if current_user.functional?

    require_user!
  end

  def render_empty
    render json: {}, status: 200
  end

  def authorize_if_got_token!(*scopes)
    doorkeeper_authorize!(*scopes) if doorkeeper_token
  end

  def set_cache_headers
    response.headers['Cache-Control'] = 'no-cache, no-store, max-age=0, must-revalidate'
  end

  def disallow_unauthenticated_api_access?
    ENV['DISALLOW_UNAUTHENTICATED_API_ACCESS'] == 'true' || Rails.configuration.x.whitelist_mode
  end

  def application
    doorkeeper_token&.application
  end

  def mastodon_for_ios?
    application&.name == 'Mastodon for iOS'
  end

  def mastodon_for_android?
    application&.name == 'Mastodon for Android'
  end

end
