# frozen_string_literal: true

class ActivityPub::DeliveryWorker
  include Sidekiq::Worker
  include RoutingHelper
  include JsonLdHelper

  STOPLIGHT_FAILURE_THRESHOLD = 10
  STOPLIGHT_COOLDOWN = 60

  sidekiq_options queue: 'push', retry: 16, dead: false

  sidekiq_retry_in { |_count, error| :kill if error.is_a?(Mastodon::DeliveryAttempt::Expired) }

  # Terminal delivery failure: only once all retries are exhausted (never on an
  # intermediate retry). Routes optional opaque delivery_tracking metadata to its
  # generic handler. Failure-tolerant.
  sidekiq_retries_exhausted do |msg|
    Mastodon::DeliveryAttempt.exhausted(msg)
    options  = msg['args'][3] || {}
    tracking = options['delivery_tracking']

    if tracking.present?
      begin
        ActiveRecord::Base.connection_pool.with_connection do
          ActivityPub::DeliveryTracking.failed(tracking)
        end
      rescue StandardError => e
        Rails.logger.warn("[ActivityPub::DeliveryWorker] retries-exhausted tracking failed: #{e.class}: #{e.message}")
      end
    end

    begin
      PostingContext::GroupDeliveryObserver.record_terminal(options)
    rescue StandardError => e
      Rails.logger.warn("[ActivityPub::DeliveryWorker] retries-exhausted group observation failed: #{e.class}")
    end
  end

  HEADERS = { 'Content-Type' => 'application/activity+json' }.freeze

  def perform(json, source_account_id, inbox_url, options = {})
    @options              = options.with_indifferent_access
    @inbox_url            = nil
    @performed            = false
    @http_response        = nil
    @delivery_request     = nil
    @request_started_at   = nil
    @request_finished_at  = nil
    @delivery_skip_reason = nil
    @stoplight_refused    = false
    started_at            = Time.now.utc
    error                 = nil

    begin
      # A DistributionWorker may have queued this Announce before an
      # unreblog or replacement. Recheck the wrapper even on late retries.
      if @options[:announce_status_id] && !Status.where(account_id: source_account_id).where.not(reblog_of_id: nil).exists?(id: @options[:announce_status_id])
        @delivery_skip_reason = 'withdrawn_announce'
        return false
      end

      # A later placement delivers this exact Undo in the ordered batch.
      # A late standalone retry must not follow the replacement Announce.
      if @options[:withdrawn_status_id] && replacement_owns_undo?(source_account_id)
        @delivery_skip_reason = 'ordered_undo'
        return false
      end

      unless @options[:bypass_availability] || DeliveryFailureTracker.available?(inbox_url)
        @delivery_skip_reason = 'availability_suppression'
        return false
      end

      @json           = json
      @source_account = Account.find(source_account_id)
      @inbox_url      = inbox_url
      @host           = Addressable::URI.parse(inbox_url).normalized_site

      perform_request

      # HTTP delivery succeeded; route optional tracking metadata to its generic
      # handler. Delivery success is only that — not follow acceptance.
      track_delivery_success! if @performed
      @performed == true
    rescue StandardError => e
      error = e
      raise
    ensure
      Mastodon::DeliveryAttempt.current&.observe(
        response: @http_response,
        started: !@delivery_request&.http_request_started_at.nil?,
        skip: @stoplight_refused ? 'stoplight' : @delivery_skip_reason,
        error: error,
        final: @performed
      )

      if @inbox_url.present? && !@stoplight_refused
        if @performed
          failure_tracker.track_success!
        else
          failure_tracker.track_failure!
        end
      end

      record_follow_import_delivery_observation(inbox_url, started_at, error)
      record_group_delivery_observation(error)
    end
  end

  private

  def replacement_owns_undo?(account_id)
    ReboostOperation.where(account_id: account_id, reblog_of_id: @options[:reblog_of_id], old_status_id: @options[:withdrawn_status_id])
                    .where.not(new_status_id: nil).exists?
  end

  def record_group_delivery_observation(error)
    PostingContext::GroupDeliveryObserver.record_attempt(
      options: @options,
      response: @http_response,
      error: error,
      skip_reason: @delivery_skip_reason,
      request_started_at: @delivery_request&.http_request_started_at
    )
  rescue StandardError => e
    Rails.logger.warn("[ActivityPub::DeliveryWorker] group observation failed: #{e.class}")
    nil
  end

  def record_follow_import_delivery_observation(inbox_url, started_at, error)
    FollowImport::DeliveryObserver.record_attempt(
      options: @options,
      inbox_url: inbox_url,
      sidekiq_queue: 'push',
      sidekiq_job_id: jid,
      worker_started_at: started_at,
      request_started_at: @request_started_at,
      request_finished_at: @request_finished_at,
      response: @http_response,
      error: error,
      skip_reason: @delivery_skip_reason,
      performed: @performed
    )
  end

  def track_delivery_success!
    tracking = @options[:delivery_tracking]
    return if tracking.blank?

    # DeliveryTracking swallows its own errors, so this never breaks/retries a
    # successful delivery.
    ActivityPub::DeliveryTracking.delivered(tracking.to_h)
  end

  def build_request(http_client)
    Request.new(:post, @inbox_url, body: @json, http_client: http_client).tap do |request|
      request.on_behalf_of(@source_account, :uri, sign_with: @options[:sign_with])
      request.add_headers(HEADERS)
      request.add_headers({ 'Collection-Synchronization' => synchronization_header }) if ENV['DISABLE_FOLLOWERS_SYNCHRONIZATION'] != 'true' && @options[:synchronize_followers]
    end
  end

  def synchronization_header
    "collectionId=\"#{account_followers_url(@source_account)}\", digest=\"#{@source_account.remote_followers_hash(@inbox_url)}\", url=\"#{account_followers_synchronization_url(@source_account)}\""
  end

  def perform_request
    entered = false
    light = Stoplight(@inbox_url) do
      entered = true
      request_pool.with(@host) do |http_client|
        @request_started_at = Time.now.utc
        @delivery_request = build_request(http_client)
        begin
          @delivery_request.perform do |response|
            @http_response = response
            raise Mastodon::UnexpectedResponseError, response unless response_successful?(response) || response_error_unsalvageable?(response) || unsalvageable_authorization_failure?(response)

            @performed = true
          end
        ensure
          @request_finished_at = Time.now.utc
        end
      end
    end

    light.with_threshold(STOPLIGHT_FAILURE_THRESHOLD)
         .with_cool_off_time(STOPLIGHT_COOLDOWN)
         .run
  rescue Stoplight::Error::RedLight
    @stoplight_refused = true unless entered
    raise
  end

  def unsalvageable_authorization_failure?(response)
    @source_account.suspended_permanently? && response.code == 401
  end

  def failure_tracker
    @failure_tracker ||= DeliveryFailureTracker.new(@inbox_url)
  end

  def request_pool
    RequestPool.current
  end
end
