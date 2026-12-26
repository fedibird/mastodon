# frozen_string_literal: true

class Api::V1::Statuses::ReblogsController < Api::BaseController
  include Authorization

  before_action -> { doorkeeper_authorize! :write, :'write:statuses' }
  before_action :require_user!
  before_action :check_bridge, only: [:create, :destroy]
  before_action :set_reblog, only: [:create]
  before_action :set_circle, only: [:create], unless: :projection_target?

  override_rate_limit_headers :create, family: :statuses

  def create
    raise Mastodon::NotPermittedError if current_user.setting_disable_reactions

    if projection_target?
      return render json: { error: I18n.t('statuses.errors.reboost_unsupported') }, status: 422 if reboost_requested?

      return create_link_boost
    end

    @status = ReblogService.new.call(current_account, @reblog, reblog_options)

    render json: @status, serializer: REST::StatusSerializer
  rescue Mastodon::ReboostCooldownError => e
    response.headers['Retry-After'] = e.retry_after.to_s
    render json: { error: I18n.t('statuses.errors.reboost_cooldown', seconds: e.retry_after), retry_after: e.retry_after }, status: 429
  rescue Mastodon::ReboostPendingError => e
    render json: {
      error: 'reboost_pending',
      operation_id: e.operation.id.to_s,
      state: e.operation.state,
      reblog_of_id: e.operation.reblog_of_id.to_s,
    }, status: 202
  rescue Reboost::Placement::Conflict
    render json: { error: I18n.t('statuses.errors.reboost_unsupported') }, status: 409
  rescue Mastodon::ReboostDisabledError => e
    render json: { error: e.message }, status: 403
  end

  def show
    scope = ReboostOperation.where(account: current_account, reblog_of_id: params[:status_id])
    operation = if params[:operation_id].present?
                  scope.find(params[:operation_id])
                else
                  scope.order(id: :desc).first!
                end
    render json: {
      id: operation.id.to_s,
      state: operation.state,
      reblog_of_id: operation.reblog_of_id.to_s,
      new_status_id: operation.new_status_id&.to_s,
      error: operation.error_code,
    }
  end

  def destroy
    count = nil
    Reboost::Withdrawal.new(current_account, params[:status_id]).call do |status|
      @status = status
      if @status
        authorize @status, :unreblog?
        @reblog = @status.reblog
        count = [@reblog.reblogs_count - 1, 0].max
      else
        @reblog = Status.find(params[:status_id])
        raise ActiveRecord::RecordNotFound unless StatusPolicy.new(current_account, @reblog).show?
        return destroy_link_boost if projection_target?

        count = @reblog.reblogs_count
      end
    end

    relationships = StatusRelationshipsPresenter.new(
      [@status],
      current_account.id,
      reblogs_map: { @reblog.id => false },
      attributes_map: { @reblog.id => { reblogs_count: count } }
    )

    render json: @reblog, serializer: REST::StatusSerializer, relationships: relationships
  rescue Mastodon::NotPermittedError
    not_found
  end

  private

  def check_bridge
    head :service_unavailable if Mastodon::ReboostBridge.standby?
  end

  # E4-B. A projection is never handed to ReblogService. The owner's boost
  # becomes a share of the User's own link note, decided by the authenticated
  # User, not by the Account.
  def projection_target?
    @reblog.present? && ExternalBridge::ProjectionPrivacy.private_status?(@reblog)
  end

  def create_link_boost
    result = ExternalBridge::LinkSharing::Boost.call(
      user: current_user,
      status: @reblog,
      visibility: params[:visibility],
      circle_id: params[:circle_id]
    )

    render json: result.wrapper, serializer: REST::StatusSerializer
  rescue ExternalBridge::Error => e
    render_link_sharing_error(e)
  end

  def destroy_link_boost
    ExternalBridge::LinkSharing::Unboost.call(user: current_user, status: @reblog)

    relationships = StatusRelationshipsPresenter.new(
      [@reblog],
      current_account.id,
      attributes_map: { @reblog.id => { reblogs_count: @reblog.reblogs_count } }
    )

    render json: @reblog, serializer: REST::StatusSerializer, relationships: relationships
  rescue Mastodon::NotPermittedError
    not_found
  rescue ExternalBridge::Error => e
    render_link_sharing_error(e)
  end

  def render_link_sharing_error(error)
    return not_found if error.code == 'not_owner'

    render json: { error: error.code }, status: error.http_status
  end

  def set_reblog
    @reblog = Status.find(params[:status_id])
    raise ActiveRecord::RecordNotFound unless StatusPolicy.new(current_account, @reblog).show?
  rescue Mastodon::NotPermittedError
    not_found
  end

  def set_circle
    # Strong parameters discard arrays and hashes. Never interpret a dropped
    # value as permission to use the account's default audience.
    if params.key?(:visibility) && (!Status.composable_visibility?(params[:visibility]) || %w(direct personal).include?(params[:visibility]))
      raise Mastodon::ValidationError, I18n.t('status_prohibit.validations.prohibited_visibilities')
    end
    if params.key?(:circle_id) && !params[:circle_id].nil? && !params[:circle_id].to_s.match?(/\A[0-9]+\z/)
      raise Mastodon::InvalidParameterError, 'Invalid circle_id'
    end

    reblog_params[:circle] = begin
      if reblog_params[:visibility] == 'mutual'
        reblog_params[:visibility] = 'limited'
        current_account
      elsif reblog_params[:circle_id].blank?
        nil
      else
        current_account.owned_circles.find(reblog_params[:circle_id])
      end
    end
  rescue ActiveRecord::RecordNotFound
    render json: { error: I18n.t('statuses.errors.circle_not_found') }, status: 404
  end

  def reblog_params
    @reblog_params ||= params.permit(:visibility, :circle_id)
  end

  def reblog_options
    reblog_params.to_h.symbolize_keys.merge(
      reboost: reboost_requested?,
      require_existing: boolean_parameter?(:require_existing),
      idempotency: request.headers['Idempotency-Key'].presence,
      visibility_explicit: params[:visibility].present?,
      circle_explicit: params[:circle_id].present?
    )
  end

  def reboost_requested?
    boolean_parameter?(:reboost)
  end

  def boolean_parameter?(name)
    return false unless params.key?(name)

    case params[name]
    when true, 'true'
      true
    when false, 'false'
      false
    else
      raise Mastodon::InvalidParameterError, "#{name} must be true or false"
    end
  end
end
