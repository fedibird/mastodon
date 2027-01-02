# frozen_string_literal: true

class Api::V1::Accounts::StatusesController < Api::BaseController
  before_action -> { authorize_if_got_token! :read, :'read:statuses' }
  before_action :set_account

  after_action :insert_pagination_headers, unless: -> { truthy_param?(:pinned) }

  def index
    @statuses = truthy_param?(:fetch) ? fetch_statuses : load_statuses

    return render_statuses if @statuses.empty? || compact?

    TimelineLinkLookups.for_page(@statuses, authenticated: current_user.present?, preload_emojis: current_user.nil?) { render_statuses }
  end

  private

  def render_statuses
    if compact?
      render json: CompactStatusesPresenter.new(statuses: @statuses), serializer: REST::CompactStatusesSerializer, application_name: doorkeeper_token&.application&.name
    else
      account_ids = @statuses.filter(&:quote?).map { |status| status.quote.account_id }.uniq

      render json: @statuses, each_serializer: REST::StatusSerializer, page_accounts: {}.compare_by_identity, relationships: StatusRelationshipsPresenter.new(@statuses, current_user&.account_id), account_relationships: AccountRelationshipsPresenter.new(account_ids, current_user&.account_id), application_name: doorkeeper_token&.application&.name
    end
  end

  def set_account
    @account = Account.find(params[:account_id])
  end

  def load_statuses
    @account.suspended? ? [] : cached_account_statuses
  end

  def cached_account_statuses
    return cache_collection(tagged_account_statuses, Status) if tagged_id_first_eligible?

    page = params_slice(:max_id, :since_id, :min_id)
    return cache_collection(gallery_page(page), Status) if include_external_media? && !truthy_param?(:pinned)

    statuses = truthy_param?(:pinned) ? pinned_statuses : account_statuses_feed.relation

    if page[:min_id].present? && account_status_id_page?
      cache_collection(account_statuses_after_min_id(statuses, page), Status)
    elsif page[:since_id].present? && current_account.nil? && account_status_id_page?
      cache_collection(public_statuses_since_id(statuses, page), Status)
    else
      cache_collection_paginated_by_id(
        statuses,
        Status,
        limit_param(DEFAULT_STATUSES_LIMIT),
        page
      )
    end
  end

  # Legacy media uses JOIN + DISTINCT, opt-in media uses AccountGalleryPage,
  # and pinned has its own relation. Only ordinary tag pages use this path.
  def tagged_id_first_eligible?
    params[:tagged].present? && !truthy_param?(:pinned) && !truthy_param?(:only_media)
  end

  def tagged_account_statuses
    tag = Tag.find_normalized(params[:tagged])
    return [] if tag.nil?

    AccountStatusesTaggedQuery.new(
      candidate_scope: tagged_candidate_scope,
      tag_id: tag.id,
      limit: limit_param(DEFAULT_STATUSES_LIMIT),
      page: params_slice(:max_id, :since_id, :min_id),
      filters: {
        exclude_replies: truthy_param?(:exclude_replies),
        exclude_reblogs: truthy_param?(:exclude_reblogs),
      }
    ).records
  end

  def tagged_candidate_scope
    account_statuses_feed.permission_scope
  end

  # Same permission and request filters as the rows returned above. Seek uses
  # this object for a point lookup. viewer_filters stays off so mute and block
  # choices do not change the profile timeline.
  def account_statuses_feed
    @account_statuses_feed ||= AccountStatusesFeed.new(
      @account,
      current_account,
      exclude_replies: truthy_param?(:exclude_replies),
      exclude_reblogs: truthy_param?(:exclude_reblogs),
      tagged: params[:tagged],
      only_media: truthy_param?(:only_media),
      include_external_media: include_external_media?,
      hide_personal: current_user&.setting_hide_personal_from_account
    )
  end

  def gallery_page(page)
    AccountGalleryPage.new(
      account_id: @account.id,
      scope: account_statuses_feed.relation(include_media: false),
      viewer: current_account,
      tagged: params[:tagged].present?,
      limit: limit_param(DEFAULT_STATUSES_LIMIT),
      page: page
    ).records
  end

  # OFFSET 0 keeps PostgreSQL from flattening the account's ID range into
  # the visibility query and walking statuses_pkey across all accounts.
  # Do not limit the inner scan: the permitted feed must filter rows first.
  def public_statuses_since_id(statuses, page)
    candidates = @account.statuses.paginate_by_max_id(nil, page[:max_id], page[:since_id]).offset(0)
    statuses.from(candidates, :statuses).reorder(id: :desc).limit(limit_param(DEFAULT_STATUSES_LIMIT))
  end

  # `id > min_id` alone lets the planner walk statuses_pkey. With account_id
  # fixed, a tuple lower bound is the same predicate and can use an existing
  # account_id/id index. Pinned, media, and tag scopes stay on the generic paginator.
  def account_status_id_page?
    !truthy_param?(:pinned) && !truthy_param?(:only_media) && params[:tagged].blank?
  end

  def account_statuses_after_min_id(statuses, page)
    scope = statuses.where(
      '(statuses.account_id, statuses.id) > (?, ?)',
      @account.id,
      Integer(page[:min_id])
    )
    scope = scope.where(Status.arel_table[:id].lt(Integer(page[:max_id]))) if page[:max_id].present?
    scope.reorder(account_id: :asc, id: :asc).limit(limit_param(DEFAULT_STATUSES_LIMIT)).reverse
  end

  def fetch_statuses
    @account.suspended? || current_account.nil? || !current_account.following?(@account) ? [] : cached_fetch_account_statuses
  end

  def cached_fetch_account_statuses
    statuses = ActivityPub::FetchOutboxService.new.call(@account, limit: limit_param(DEFAULT_STATUSES_LIMIT))&.permitted_for(@account, current_account) || Status.none

    statuses.merge!(only_media_scope)  if truthy_param?(:only_media)
    statuses.merge!(no_replies_scope)  if truthy_param?(:exclude_replies)
    statuses.merge!(no_reblogs_scope)  if truthy_param?(:exclude_reblogs)
    statuses.merge!(hashtag_scope)     if params[:tagged].present?
    statuses.merge!(no_personal_scope) if current_user&.setting_hide_personal_from_account

    cache_collection(statuses, Status)
  end

  def permitted_account_statuses
    @account.permitted_statuses(current_account)
  end

  def compact?
    truthy_param?(:compact)
  end

  def only_media_scope
    account_statuses_feed.media_scope
  end

  def include_external_media?
    truthy_param?(:only_media) && truthy_param?(:include_external_media) && !current_user&.setting_hide_video_preview
  end

  def pinned_scope
    @account.pinned_statuses.permitted_for(@account, current_account).without_unreleased_pages
  end

  # The pin relation replaces the account feed. Media, replies, boosts, the
  # tag, and the viewer's hide-personal setting still apply on top of it.
  def pinned_statuses
    statuses = pinned_scope
    statuses.merge!(only_media_scope)  if truthy_param?(:only_media)
    statuses.merge!(no_replies_scope)  if truthy_param?(:exclude_replies)
    statuses.merge!(no_reblogs_scope)  if truthy_param?(:exclude_reblogs)
    statuses.merge!(hashtag_scope)     if params[:tagged].present?
    statuses.merge!(no_personal_scope) if current_user&.setting_hide_personal_from_account
    statuses
  end

  def no_replies_scope
    Status.include_expired.without_replies
  end

  def no_reblogs_scope
    Status.include_expired.without_reblogs
  end

  def hashtag_scope
    tag = Tag.find_normalized(params[:tagged])

    if tag
      Status.include_expired.tagged_with(tag.id)
    else
      Status.none
    end
  end

  def no_personal_scope
    Status.include_expired.without_personal_visibility
  end

  def pagination_params(core_params)
    params.slice(:limit, :only_media, :include_external_media, :exclude_replies, :exclude_reblogs, :tagged, :compact).permit(:limit, :only_media, :include_external_media, :exclude_replies, :exclude_reblogs, :tagged, :compact).merge(core_params)
  end

  def insert_pagination_headers
    set_pagination_headers(next_path, prev_path)
  end

  def next_path
    if records_continue?
      api_v1_account_statuses_url pagination_params(max_id: pagination_max_id)
    end
  end

  def prev_path
    unless @statuses.empty?
      api_v1_account_statuses_url pagination_params(min_id: pagination_since_id)
    end
  end

  def records_continue?
    @statuses.size == limit_param(DEFAULT_STATUSES_LIMIT)
  end

  def pagination_max_id
    @statuses.last.id
  end

  def pagination_since_id
    @statuses.first.id
  end
end
