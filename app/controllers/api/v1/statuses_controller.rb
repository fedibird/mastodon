# frozen_string_literal: true

class Api::V1::StatusesController < Api::BaseController
  include Authorization

  before_action -> { authorize_if_got_token! :read, :'read:statuses' }, except: [:create, :update, :destroy, :expire]
  before_action -> { doorkeeper_authorize! :write, :'write:statuses' }, only:   [:create, :update, :destroy, :expire]
  before_action :require_user!, except:      [:index, :show, :context, :updated]
  before_action :check_statuses_limit, only: [:index]
  before_action :set_statuses, only:         [:index]
  before_action :set_updated_statuses, only: [:updated]
  before_action :set_status, only:           [:show, :context]
  before_action :prepare_status_create, only: [:create]

  override_rate_limit_headers :create, family: :statuses
  override_rate_limit_headers :update, family: :statuses

  # This API was originally unlimited, pagination cannot be introduced without
  # breaking backwards-compatibility. Arbitrarily high number to cover most
  # conversations as quasi-unlimited, it would be too much work to render more
  # than this anyway
  CONTEXT_LIMIT = 4_096
  DURATION_RE = /^(?:(?<year>\d+)y)?(?:(?<month>\d+)m(?=[\do])o?)?(?:(?<day>\d+)d)?(?:(?<hour>\d+)h)?(?:(?<minute>\d+)m)?$/

  def index
    render_collection
  end

  def show
    cache_if_unauthenticated!
    @status = cache_collection([@status], Status).first
    render json: @status, serializer: REST::StatusSerializer
  end

  def updated
    render_collection
  end

  def context
    cache_if_unauthenticated!
    ancestors_results   = @status.in_reply_to_id.nil? ? [] : @status.ancestors(CONTEXT_LIMIT, current_account&.id)
    descendants_results = @status.descendants(CONTEXT_LIMIT, current_account&.id)
    references_results  = @status.thread_references(CONTEXT_LIMIT, current_account&.id)

    unless ActiveModel::Type::Boolean.new.cast(status_params[:with_reference])
      ancestors_results   = (ancestors_results + references_results).sort_by {|status| status.id }
      references_results  = []
    end

    loaded_ancestors    = cache_collection(ancestors_results, Status)
    loaded_descendants  = cache_collection(descendants_results, Status)
    loaded_references   = cache_collection(references_results, Status)

    @context = ::Context.new(ancestors: loaded_ancestors, descendants: loaded_descendants, references: loaded_references )
    statuses = [@status] + @context.ancestors + @context.descendants + @context.references
    with_page_lookups(statuses) do
      account_ids = statuses.filter(&:quote?).map { |status| status.quote.account_id }.uniq

      render json: @context, serializer: REST::ContextSerializer, relationships: StatusRelationshipsPresenter.new(statuses, current_user&.account_id), account_relationships: AccountRelationshipsPresenter.new(account_ids, current_user&.account_id), application_name: doorkeeper_token&.application&.name
    end
  end

  def create
    ExternalBridge::Visibility.reject_composable!(params[:visibility])
    ExternalBridge::Visibility.reject_composable!(params[:visibility_ex])

    sender = @posting_resolution.account
    delegated = @posting_resolution.delegated?
    interaction = @delegated_interaction
    @status = PostStatusService.new.call(sender,
                                         text: delegated ? interaction.text : status_params[:status],
                                         thread: delegated ? interaction.thread : @thread,
                                         circle: delegated ? nil : @circle,
                                         media_ids: status_params[:media_ids],
                                         sensitive: status_params[:sensitive],
                                         spoiler_text: status_params[:spoiler_text],
                                         visibility: delegated ? PostingIdentity::DelegatedTextPost.resolved_visibility(@posting_resolution, status_params) : status_params[:visibility],
                                         language: status_params[:language],
                                         scheduled_at: delegated ? nil : @scheduled_at,
                                         expires_at: delegated ? nil : @expires_at,
                                         expires_action: delegated ? nil : status_params[:expires_action],
                                         application: doorkeeper_token.application,
                                         poll: delegated ? nil : status_params[:poll],
                                         idempotency: idempotency_for_sender,
                                         with_rate_limit: true,
                                         quote_id: delegated ? interaction.quote_id : status_params[:quote_id].presence,
                                         status_reference_ids: delegated ? [] : Array(status_params[:status_reference_ids]).uniq.map(&:to_i),
                                         status_reference_urls: delegated ? [] : (status_params[:status_reference_urls] || []),
                                         searchability: status_params[:searchability],
                                         audience_account_id: delegated ? interaction.audience_account_id : status_params[:audience_account_id],
                                         allowed_mentions: delegated ? interaction.allowed_mentions : status_params[:allowed_mentions],
                                         posting_audit: delegated ? posting_audit_payload : nil
    )

    render json: @status, serializer: @status.is_a?(ScheduledStatus) ? REST::ScheduledStatusSerializer : REST::StatusSerializer
  rescue PostStatusService::UnexpectedMentionsError => e
    unexpected_accounts = ActiveModel::Serializer::CollectionSerializer.new(
      e.accounts,
      serializer: REST::AccountSerializer
    )
    render json: { error: e.message, unexpected_accounts: unexpected_accounts }, status: 422
  end

  def update
    ExternalBridge::Visibility.reject_composable!(params[:visibility])
    ExternalBridge::Visibility.reject_composable!(params[:visibility_ex])
    reject_unreleased_status_attributes!
    raise Mastodon::NotPermittedError if current_user.setting_disable_post

    sender = session_sender_account!
    @status = Status.where(account: sender).find(params[:id])
    raise ActiveRecord::RecordNotFound if ExternalBridge::ProjectionPrivacy.hidden_from?(@status, current_user.id)
    authorize @status, :update?

    @status = UpdateStatusService.new.call(@status, current_account.id, edit_options)

    render json: @status, serializer: REST::StatusSerializer
  end

  def destroy
    @status = Status.include_expired.where(account_id: current_account.id).find(status_params[:id])
    authorize @status, :destroy?
    if ExternalBridge::ProjectionPrivacy.private_status?(@status)
      raise ActiveRecord::RecordNotFound unless ExternalBridge::ProjectionAccess.allow?(current_user.id, @status)

      status_id = @status.id.to_s
      ExternalBridge::ProjectionPurge.purge_status!(@status)
      render json: { id: status_id }
      return
    end

    # Explicit redraft cannot safely reuse media that an open report still
    # needs. Refuse before discard so the post and its attachments stay put.
    # A report filed after this check can still make RemovalWorker keep the
    # row; the client must stop waiting instead of detaching that media.
    if explicit_redraft_request? && @status.reported?
      render json: { error: I18n.t('statuses.errors.redraft_reported') }, status: :conflict
      return
    end

    @status.account.statuses_count = @status.account.statuses_count - 1
    payload = redraft_destroy_payload(@status)

    @status.discard
    # Normal deletes already enqueue redraft: true. Leave that policy alone.
    RemovalWorker.perform_async(@status.id, { 'redraft' => true })

    render json: payload
  end

  def expire
    @status = Status.include_expired.where(account_id: current_account.id).find(status_params[:id])
    authorize @status, :destroy?

    RemovalWorker.perform_async(@status.id, { 'mark_expired' => true })
    @status.account.statuses_count = @status.account.statuses_count - 1

    @status.expired_at = Time.now # Dummy for immediate reflection
    render json: @status, serializer: REST::StatusSerializer
  end

  private

  def render_collection
    @statuses = cache_collection(@statuses, Status)
    with_page_lookups(@statuses) do
      render json: @statuses, each_serializer: REST::StatusSerializer, account_tag_pages: AccountTagPage::Pages.prefetch(@statuses)
    end
  end

  # The updated endpoint and conversations can exceed a normal timeline.
  # Bound the extra associations and Redis pipeline without truncating results.
  def with_page_lookups(statuses, &block)
    return yield unless statuses.size.between?(2, DEFAULT_STATUSES_LIMIT * 2)

    TimelineLinkLookups.for_page(statuses, authenticated: current_user.present?, &block)
  end

  def set_statuses
    @statuses = Status.permitted_statuses_from_ids(status_ids, current_account&.id)
  end

  def set_updated_statuses
    updated_status_ids = ActiveRecord::Base.connection.select_values(ActiveRecord::Base.sanitize_sql_array([
      "select s.id from statuses s join json_to_recordset(:json) u(id bigint, updated_at timestamp without time zone) on s.id = u.id left join status_stats st on s.id = st.status_id where date_trunc('milliseconds', greatest(coalesce(st.updated_at, s.updated_at), s.updated_at)) > date_trunc('milliseconds', u.updated_at)",
      json: Oj.dump(id_and_updated_at_pairs)]));
    @statuses = updated_status_ids.present? ? Status.permitted_statuses_from_ids(updated_status_ids, current_account&.id) : Status.none
  end

  def id_and_updated_at_pairs
    default_updated_at = updated_statuses_params[:updated_at] || Time.now.utc.iso8601
    updated_statuses_params[:d].map { |p| { updated_at: default_updated_at }.merge(p) }
  end

  def set_status
    @status = Status.include_expired.find(status_params[:id])
    if @status.ap_page? || ExternalBridge::ProjectionPrivacy.hidden_from?(@status, current_user&.id)
      render json: { error: 'Not Found' }, status: :not_found
      return
    end

    @status.resolve_reference!
    authorize @status, :show?
  rescue Mastodon::NotPermittedError
    not_found
  end

  def set_thread
    @thread = status_params[:in_reply_to_id].blank? ? nil : Status.find(status_params[:in_reply_to_id])
  rescue ActiveRecord::RecordNotFound
    render json: { error: I18n.t('statuses.errors.in_reply_not_found') }, status: 404
  end

  def set_circle
    @circle = begin
      if status_params[:visibility] == 'mutual'
        status_params[:visibility] = 'limited'
        current_account
      elsif status_params[:circle_id].blank?
        nil
      else
        current_account.owned_circles.find(status_params[:circle_id])
      end
    end
  rescue ActiveRecord::RecordNotFound
    render json: { error: I18n.t('statuses.errors.circle_not_found') }, status: 404
  end

  def set_schedule
    @scheduled_at = status_params[:scheduled_at]&.to_datetime&.to_time || (status_params[:scheduled_in].blank? ? nil : Time.now.utc + status_params[:scheduled_in].to_i.seconds)
  end

  def set_expire
    expires_in =
      if status_params.has_key?(:expires_in)
        status_params[:expires_in].blank? ? nil : status_params[:expires_in].to_i.seconds
      elsif (match = current_user.setting_default_expires_in.match(DURATION_RE))
        year, month, day, hour, minute = match.to_a.values_at(1,2,3,4,5).map(&:to_i)
        seconds = (year.years + month.months + day.days + hour.hours + minute.minutes).to_i.seconds
        seconds < 1.minutes ? nil : seconds
      else
        nil
      end

    @expires_at = status_params[:expires_at] || (expires_in.nil? ? nil : (@scheduled_at || Time.now.utc) + expires_in)
  end

  def check_statuses_limit
    raise(Mastodon::ValidationError) if status_ids.size > DEFAULT_STATUSES_LIMIT
  end

  def status_ids
    Array(statuses_params[:id]).concat(Array(statuses_params[:ids])).uniq.map(&:to_i)
  end

  def statuses_params
    params.permit(id: [], ids: [])
  end

  def updated_statuses_params 
    params.permit(:updated_at, d: [:id, :updated_at])
  end

  # Delegated replies are resolved for the granting account after the
  # sender is fixed. Circle, schedule, and expiry lookups stay on the
  # signed-in account and are not used for a delegated post.
  def prepare_status_create
    reject_unreleased_status_attributes!
    raise Mastodon::NotPermittedError if current_user.setting_disable_post

    @posting_resolution = PostingIdentity::SendGuard.resolve!(
      user: current_user,
      account_id: params[:account_id],
      posting_identity_id: params[:posting_identity_id],
      purpose: :create
    )

    if @posting_resolution.delegated?
      @delegated_interaction = PostingIdentity::DelegatedTextPost.resolve!(
        resolution: @posting_resolution,
        viewer: current_account,
        params: status_params
      )
      @thread = nil
      @circle = nil
      @scheduled_at = nil
      @expires_at = nil
    else
      set_thread
      set_circle
      set_schedule
      set_expire
    end
  end

  # Local posts keep idempotency:status:<account>:<key>. A delegated post
  # adds the grantee so it cannot collide with the account owner's own key
  # or with another person posting as the same account.
  def posting_audit_payload
    {
      grantee_user_id: current_user.id,
      delegation_id: @posting_resolution.delegation.id,
      posting_account_id: @posting_resolution.account.id,
    }
  end

  def idempotency_for_sender
    raw = request.headers['Idempotency-Key'].presence
    return raw unless @posting_resolution.delegated?
    return nil if raw.nil?

    "delegated:grantee:#{current_user.id}:#{raw}"
  end

  # Client-supplied account ids are not a sender. Edits keep the signed-in
  # account; a delegated id is rejected by purpose :session.
  def session_sender_account!
    PostingIdentity::SendGuard.call!(
      user: current_user,
      account_id: params[:account_id],
      posting_identity_id: params[:posting_identity_id]
    )
  end

  # These names stay out of status_params until the page API exists.
  # A client that sends them must not look like it created or edited a page.
  def reject_unreleased_status_attributes!
    return unless params.key?(:post_title) || params.key?(:ap_object_type)

    raise Mastodon::ValidationError, I18n.t('statuses.errors.unreleased_activity_object')
  end

  def explicit_redraft_request?
    ActiveModel::Type::Boolean.new.cast(params[:redraft])
  end

  # Capture text, ALT, and media URLs before discard. The worker still loads
  # the discarded row itself, so this snapshot does not strip delivery data.
  def redraft_destroy_payload(status)
    ActiveModelSerializers::SerializableResource.new(
      status,
      serializer: REST::StatusSerializer,
      source_requested: true,
      scope: current_user,
      scope_name: :current_user
    ).as_json
  end

  def status_params
    params.permit(
      :id,
      :status,
      :in_reply_to_id,
      :circle_id,
      :sensitive,
      :spoiler_text,
      :visibility,
      :audience_account_id,
      :language,
      :scheduled_in,
      :scheduled_at,
      :quote_id,
      :expires_in,
      :expires_at,
      :expires_action,
      :with_reference,
      :searchability,
      :posting_context_account_id,
      :posting_context_key,
      :posting_context_revision,
      allowed_mentions: [],
      media_ids: [],
      poll: [
        :multiple,
        :hide_totals,
        :expires_in,
        options: [],
      ],
      media_attributes: [
        :id,
        :thumbnail,
        :description,
        :focus,
      ],
      status_reference_ids: [],
      status_reference_urls: []
    )
  end

  # Only fields Mastodon 4.2 allows a status edit to change. Visibility,
  # reply, quote, references, circle, searchability, and expiry stay out
  # of this hash even when a client sends them.
  def edit_options
    options = {}
    options[:text] = status_params[:status] if params.key?(:status)
    options[:spoiler_text] = status_params[:spoiler_text] if params.key?(:spoiler_text)
    options[:sensitive] = status_params[:sensitive] if params.key?(:sensitive)
    options[:language] = status_params[:language] if params.key?(:language)
    options[:media_ids] = status_params[:media_ids] if params.key?(:media_ids)
    options[:media_attributes] = status_params[:media_attributes] if params.key?(:media_attributes)
    options[:poll] = status_params[:poll] if params.key?(:poll)
    options
  end

  def pagination_params(core_params)
    params.slice(:limit).permit(:limit).merge(core_params)
  end
end
