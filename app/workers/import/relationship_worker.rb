# frozen_string_literal: true

class Import::RelationshipWorker
  include Sidekiq::Worker
  include Redisable
  include Lockable

  sidekiq_options queue: 'pull', retry: 8, dead: false

  # Follow-import targets are claimed (queued) before this job runs. If every
  # retry is used after the remote account resolves — and before ActivityPub
  # delivery is reached — nothing else terminalizes them, so they stay queued.
  # Only an explicit follow_import_target_id is settled. Ordinary follow, block,
  # mute, and import jobs are ignored, and a late hook must not overwrite a
  # result that is already terminal. Failure-tolerant.
  sidekiq_retries_exhausted do |msg|
    args         = msg['args'] || []
    relationship = args[2]
    options      = args[3].is_a?(Hash) ? args[3] : {}
    target_id    = options['follow_import_target_id']

    if relationship == 'follow' && target_id.present?
      begin
        ActiveRecord::Base.connection_pool.with_connection do
          target = FollowImportTarget.find_by(id: target_id)

          if target
            FollowImport::TargetTransitionService.new.mark_delivery_failed(
              target,
              failure_code: 'relationship_retries_exhausted'
            )
          end
        end
      rescue StandardError => e
        Rails.logger.warn("[Import::RelationshipWorker] retries-exhausted follow-import terminalization failed: #{e.class}: #{e.message}")
      end
    end
  end

  def perform(account_id, target_account_uri, relationship, options)
    target_id = follow_import_target_id(relationship, options)
    claim = FollowImportTarget.find_by(id: target_id) if target_id.present?
    return if target_id.present? && !claim&.state_queued?

    expected_claim = options.delete('follow_import_claimed_at')
    return if expected_claim && expected_claim != claim&.queued_at&.iso8601(6)

    from_account   = Account.find(account_id)
    target_domain  = domain(target_account_uri)
    target_account = resolve_target_account(target_account_uri, target_domain, relationship, options)
    options.symbolize_keys!

    if target_account.nil?
      # The controlled executor already claimed this target (queued). Since the
      # remote account could not be resolved, record a terminal delivery failure
      # so it does not sit stuck at queued. Failure-tolerant.
      mark_follow_import_target_unresolved(relationship, options)
      return
    end

    case relationship
    when 'follow'
      begin
        perform_follow(from_account, target_account, options, claim) do
          # Shutdown may requeue the only copy before releasing its old lock.
          retry_options = options.stringify_keys.merge('follow_import_claimed_at' => claim.queued_at&.iso8601(6))
          self.class.perform_in(30.seconds, account_id, target_account_uri, relationship, retry_options)
        end
      rescue ActiveRecord::RecordInvalid
        raise if FollowLimitValidator.limit_for_account(from_account) < from_account.following_count

        # Upstream swallows a non-limit RecordInvalid and the job succeeds.
        # A tracked follow-import target was already claimed as queued, so that
        # success would strand it: retries-exhausted never runs. Settle it here.
        # If settling fails, re-raise so that hook can still run. Ordinary jobs
        # with no follow_import_target_id stay swallowed.
        if follow_import_target_id(relationship, options).present?
          raise unless terminalize_tracked_follow_import(relationship, options, 'follow_record_invalid')
        end
      rescue Mastodon::NotPermittedError
        # Permanent policy refusal after the account resolved (for example a
        # domain new accounts may not follow). Retrying cannot succeed. Only an
        # explicit follow-import target is settled; ordinary follows still raise.
        raise unless terminalize_tracked_follow_import(relationship, options, 'follow_not_permitted')
      end
    when 'unfollow'
      UnfollowService.new.call(from_account, target_account)
    when 'block'
      BlockService.new.call(from_account, target_account)
    when 'unblock'
      UnblockService.new.call(from_account, target_account)
    when 'mute'
      MuteService.new.call(from_account, target_account, **options)
    when 'unmute'
      UnmuteService.new.call(from_account, target_account)
    when 'account_subscribe'
      AccountSubscribeService.new.call(from_account, target_account, **options)
    when 'account_unsubscribe'
      UnsubscribeAccountService.new.call(from_account, target_account, **options)
    end
  rescue ActiveRecord::RecordNotFound
    # Ordinary jobs keep swallowing this so they do not retry a missing record.
    # A tracked follow-import target would otherwise stay queued: this return is
    # a success, so the retries-exhausted hook never runs. Source-account loss
    # and a moved-account hop that no longer exists both land here. If settling
    # that target fails, re-raise so the retries-exhausted hook can still run.
    tracked = follow_import_target_id(relationship, options).present?
    terminalized = terminalize_tracked_follow_import(relationship, options, 'follow_record_not_found')
    raise if tracked && !terminalized

    true
  end

  private

  def perform_follow(from_account, target_account, options, claim)
    follow = -> { FollowService.new.call(from_account, target_account, **options.merge(tracking_moved_account: true)) }

    if claim.nil?
      begin
        return follow.call
      rescue FollowService::MovedAccountCycleError
        return true
      end
    end

    # Serialize duplicate jobs after remote resolution, without holding a DB
    # transaction during FollowService. Recheck ownership before any Follow.
    # A released claim can be re-enqueued while its former worker unwinds.
    # Only duplicates of the same claim may coalesce.
    claimed_at = claim.queued_at
    acquired = false
    result = with_redis_lock("follow_import:execute:#{claim.id}:#{claimed_at&.iso8601(6)}", raise_on_failure: false) do
      acquired = true
      target = FollowImportTarget.find_by(id: claim.id)
      next unless target&.state_queued? && target.queued_at == claimed_at
      next if options[:import_batch_id].present? && target.batch_id != options[:import_batch_id].to_i

      # A saved URI alone does not prove delivery. Give an interrupted
      # request a response deadline without sending another Follow.
      if target.follow_request_uri.present?
        FollowImport::TargetTransitionService.new.resume_queued_request(target)
        next
      end

      begin
        follow.call
      rescue FollowService::MovedAccountCycleError
        record_moved_account_cycle!(target)
        true
      end
    end

    acquired ? result : yield
  end

  # Keep persistence errors out of the outer follow-specific rescue clauses.
  def record_moved_account_cycle!(target)
    FollowImport::TargetTransitionService.new.mark_moved_account_cycle(target)
  rescue ActiveRecord::RecordInvalid, ActiveRecord::RecordNotFound
    raise Mastodon::RaceConditionError, 'Could not record moved account cycle'
  end

  def resolve_target_account(target_account_uri, target_domain, relationship, options)
    resolve = lambda do
      stoplight_wrap_request(target_domain) { ResolveAccountService.new.call(target_account_uri, { check_delivery_availability: true }) }
    end

    target_id = follow_import_target_id(relationship, options)
    return resolve.call if target_id.blank?

    FollowImport::ResolutionObserver.observe(
      target_id: target_id,
      acct: target_account_uri,
      stoplight_wrapped: target_domain.present?,
      sidekiq_queue: 'pull',
      sidekiq_job_id: jid
    ) { resolve.call }
  end

  def follow_import_target_id(relationship, options)
    return unless relationship == 'follow'
    return if options.blank?

    options['follow_import_target_id'] || options[:follow_import_target_id]
  end

  def terminalize_tracked_follow_import(relationship, options, failure_code)
    target_id = follow_import_target_id(relationship, options)
    return false if target_id.blank?

    target = FollowImportTarget.find_by(id: target_id)
    return true if target.nil?

    FollowImport::TargetTransitionService.new.mark_delivery_failed(target, failure_code: failure_code)
    true
  rescue StandardError => e
    Rails.logger.warn("[Import::RelationshipWorker] failed to terminalize follow-import target (#{failure_code}): #{e.class}: #{e.message}")
    false
  end

  def mark_follow_import_target_unresolved(relationship, options)
    return unless relationship == 'follow'

    target_id = options[:follow_import_target_id]
    return if target_id.blank?

    target = FollowImportTarget.find_by(id: target_id)
    return if target.nil?

    FollowImport::TargetTransitionService.new.mark_delivery_failed(target, failure_code: 'account_unresolved')
  rescue StandardError => e
    Rails.logger.warn("[Import::RelationshipWorker] failed to mark unresolved follow-import target: #{e.class}: #{e.message}")
  end

  def domain(uri)
    domain = uri.is_a?(Account) ? uri.domain : uri.split('@')[1]
    TagManager.instance.local_domain?(domain) ? nil : TagManager.instance.normalize_domain(domain)
  end

  def stoplight_wrap_request(domain, &block)
    if domain.present?
      Stoplight("source:#{domain}", &block)
        .with_fallback { nil }
        .with_threshold(1)
        .with_cool_off_time(5.minutes.seconds)
        .with_error_handler { |error, handle| error.is_a?(HTTP::Error) || error.is_a?(OpenSSL::SSL::SSLError) ? handle.call(error) : raise(error) }
        .run
    else
      block.call
    end
  end
end
