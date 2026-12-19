# frozen_string_literal: true

require 'rails_helper'

describe Import::RelationshipWorker do
  let(:account) { Fabricate(:account) }
  let(:target)  { Fabricate(:account, username: 'import_target') }

  before do
    resolver = instance_double(ResolveAccountService, call: target)
    allow(ResolveAccountService).to receive(:new).and_return(resolver)
  end

  describe 'follow imports carrying an import_batch_id' do
    it 'passes the import_batch_id through to FollowService' do
      follow_service = instance_double(FollowService, call: nil)
      allow(FollowService).to receive(:new).and_return(follow_service)

      described_class.new.perform(account.id, 'import_target', 'follow', { 'import_batch_id' => 99, 'reblogs' => true })

      expect(follow_service).to have_received(:call)
        .with(account, target, hash_including(import_batch_id: 99))
    end
  end

  describe 'tracking moved accounts' do
    let(:destination) { Fabricate(:account) }

    before do
      target.update_column(:moved_to_account_id, destination.id)
    end

    it 'ends a two-account cycle without following either account or retrying' do
      destination.update_column(:moved_to_account_id, target.id)
      batch = FollowImportBatch.create!(subject: Fabricate(:moderation_subject), imported_at: Time.now.utc, mode: :merge,
                                        target_count: 0, resolved_target_count: 0, unresolved_target_count: 0)
      row = batch.targets.create!(target_key_hash: 'cycle-key', destination_domain: 'example.org', position: 0)
      FollowImport::TargetTransitionService.new.mark_queued(row)

      account
      expect do
        Timeout.timeout(5) do
          2.times { described_class.new.perform(account.id, 'import_target', 'follow', { 'follow_import_target_id' => row.id }) }
        end
      end.not_to change { [Follow.count, FollowRequest.count] }

      expect(row.reload.state).to eq 'delivery_failed'
      expect(row.failure_code).to eq 'moved_account_cycle'
    end

    it 'stops an untracked self-loop' do
      target.update_column(:moved_to_account_id, target.id)
      expect(Timeout.timeout(5) { described_class.new.perform(account.id, 'import_target', 'follow', {}) }).to be true
    end

    it 'still follows a non-cyclic destination' do
      described_class.new.perform(account.id, 'import_target', 'follow', {})
      expect(account.following?(destination)).to be true
    end
  end

  describe 'ordinary follows (no import context)' do
    it 'does not pass an import_batch_id to FollowService' do
      follow_service = instance_double(FollowService, call: nil)
      allow(FollowService).to receive(:new).and_return(follow_service)

      described_class.new.perform(account.id, 'import_target', 'follow', { 'reblogs' => true })

      expect(follow_service).to have_received(:call)
        .with(account, target, hash_excluding(:import_batch_id))
    end
  end

  describe 'when a follow-import target cannot be resolved' do
    let(:batch) do
      FollowImportBatch.create!(subject: Fabricate(:moderation_subject), imported_at: Time.now.utc, mode: :merge,
                                target_count: 0, resolved_target_count: 0, unresolved_target_count: 0)
    end
    let(:import_target) do
      t = batch.targets.create!(target_key_hash: 'unresolvable-key', destination_domain: 'unknown.example', position: 0)
      FollowImport::TargetTransitionService.new.mark_queued(t)
      t
    end

    before do
      resolver = instance_double(ResolveAccountService, call: nil)
      allow(ResolveAccountService).to receive(:new).and_return(resolver)
    end

    it 'marks the claimed target delivery_failed so it does not sit stuck at queued' do
      described_class.new.perform(account.id, 'ghost@unknown.example', 'follow', { 'follow_import_target_id' => import_target.id })

      import_target.reload
      expect(import_target.state).to eq 'delivery_failed'
      expect(import_target.failure_code).to eq 'account_unresolved'
    end

    it 'does nothing for a non-follow relationship with no follow-import target' do
      expect { described_class.new.perform(account.id, 'ghost@unknown.example', 'block', {}) }.not_to raise_error
    end

    it 'records an unresolved_or_unavailable resolve observation for a follow-import target' do
      expect {
        described_class.new.perform(account.id, 'ghost@unknown.example', 'follow', { 'follow_import_target_id' => import_target.id })
      }.to change(FollowImportTransportObservation, :count).by(1)

      observation = FollowImportTransportObservation.last
      expect(observation.phase).to eq 'resolve_account'
      expect(observation.target_id).to eq import_target.id
      expect(observation.batch_id).to eq batch.id
      expect(observation.outcome).to eq 'unresolved_or_unavailable'
      expect(observation.destination_domain).to eq 'unknown.example'
      expect(observation.error_class).to be_nil
    end
  end

  describe 'follow-import resolution observation' do
    let(:batch) do
      FollowImportBatch.create!(subject: Fabricate(:moderation_subject), imported_at: Time.now.utc, mode: :merge,
                                target_count: 0, resolved_target_count: 0, unresolved_target_count: 0)
    end
    let(:import_target) do
      t = batch.targets.create!(
        target_key_hash: FollowImportTarget.key_hash('import_target@example.com'),
        destination_domain: 'example.com',
        position: 0
      )
      FollowImport::TargetTransitionService.new.mark_queued(t)
      t
    end

    it 'retries when recording a cycle fails without reclassifying the outcome' do
      target.update_column(:moved_to_account_id, target.id)
      row = import_target
      transitions = instance_double(FollowImport::TargetTransitionService)
      allow(FollowImport::TargetTransitionService).to receive(:new).and_return(transitions)
      allow(transitions).to receive(:mark_moved_account_cycle).and_raise(ActiveRecord::RecordInvalid.new(row))

      expect do
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => row.id })
      end.to raise_error(Mastodon::RaceConditionError)
      expect(row.reload.state).to eq 'queued'
    end

    it 'skips a duplicate even when the cycle has since cleared' do
      FollowImport::TargetTransitionService.new.mark_moved_account_cycle(import_target)
      expect(FollowService).not_to receive(:new)
      described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
    end

    it 'protects a queued request even if a stale instance reports no URI' do
      stale = FollowImportTarget.find(import_target.id)
      import_target.update!(follow_request_uri: 'https://example.com/follow/1')
      FollowImport::TargetTransitionService.new.mark_moved_account_cycle(stale)
      expect(stale.reload.state).to eq 'queued'
      expect(FollowService).not_to receive(:new)
      described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
    end

    it 'resumes a saved request with a deadline without claiming delivery or resending' do
      request = FollowRequest.create!(account: account, target_account: target)
      import_target.update!(follow_request_uri: request.uri)
      expect(FollowService).not_to receive(:new)
      described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      expect(import_target.reload.state).to eq 'awaiting_response'
      expect(import_target.response_deadline_at).to be_future
      expect(import_target.delivered_at).to be_nil
      expect(import_target.follow_request_uri).to eq request.uri
    end

    it 'does not apply an old observation after release and re-claim' do
      stale = FollowImportTarget.find(import_target.id)
      transitions = FollowImport::TargetTransitionService.new
      transitions.release_queued_claim(import_target)
      transitions.mark_queued(import_target, at: stale.queued_at + 1.second)
      transitions.mark_moved_account_cycle(stale)
      expect(import_target.reload.state).to eq 'queued'
    end

    it 'does not drop the new claim while the old cycle is still unwinding' do
      transitions = FollowImport::TargetTransitionService.new
      calls = 0
      service = instance_double(FollowService)
      allow(FollowService).to receive(:new).and_return(service)
      allow(service).to receive(:call) do
        calls += 1
        if calls == 1
          transitions.release_queued_claim(import_target)
          transitions.mark_queued(import_target, at: 1.second.from_now)
          described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
          raise FollowService::MovedAccountCycleError
        end

        transitions.mark_accepted(import_target)
      end

      described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      expect(import_target.reload.state).to eq 'accepted'
    end

    def requeue_under_lock
      worker = described_class.new
      scheduled = nil
      expect(described_class).to receive(:perform_in) { |_delay, *args| scheduled = args }
      worker.with_redis_lock("follow_import:execute:#{import_target.id}:#{import_target.reload.queued_at.iso8601(6)}") do
        worker.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      end
      expect(import_target.reload.state).to eq 'queued'
      scheduled
    end

    it 'recovers the only requeued copy after its former owner stops' do
      target.update_column(:moved_to_account_id, target.id)
      args = requeue_under_lock
      described_class.new.perform(*args)
      expect(import_target.reload.failure_code).to eq 'moved_account_cycle'
    end

    it 'discards a delayed retry for a superseded claim' do
      args = requeue_under_lock
      transitions = FollowImport::TargetTransitionService.new
      transitions.release_queued_claim(import_target)
      transitions.mark_queued(import_target, at: 1.second.from_now)
      expect(FollowService).not_to receive(:new)
      described_class.new.perform(*args)
      expect(import_target.reload.state).to eq 'queued'
    end

    it 'allows acceptance after a late cycle observation' do
      transitions = FollowImport::TargetTransitionService.new
      transitions.mark_awaiting_response(import_target, follow_request_uri: 'https://example.com/follow/2', response_deadline_at: 1.day.from_now)
      transitions.mark_moved_account_cycle(import_target)
      expect(import_target.reload.state).to eq 'awaiting_response'
      transitions.mark_accepted(import_target)
      expect(import_target.reload.state).to eq 'accepted'
    end

    it 'records a resolved observation when the follow-import target resolves' do
      follow_service = instance_double(FollowService, call: nil)
      allow(FollowService).to receive(:new).and_return(follow_service)

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.to change(FollowImportTransportObservation, :count).by(1)

      observation = FollowImportTransportObservation.last
      expect(observation.phase).to eq 'resolve_account'
      expect(observation.outcome).to eq 'resolved'
      expect(observation.target_id).to eq import_target.id
      expect(observation.destination_domain).to eq 'example.com'
      expect(observation.enqueued_at).to be_within(1.second).of(import_target.queued_at)
      expect(observation.queue_wait_ms).to be >= 0
      expect(observation.request_started_at).to be_nil
      expect(observation.request_duration_ms).to be_nil
      expect(observation.metadata['duration_kind']).to eq 'resolve_path'
      expect(follow_service).to have_received(:call)
    end

    it 'does not observe ordinary follows without a follow-import target id' do
      follow_service = instance_double(FollowService, call: nil)
      allow(FollowService).to receive(:new).and_return(follow_service)

      expect {
        described_class.new.perform(account.id, 'import_target', 'follow', { 'reblogs' => true })
      }.not_to change(FollowImportTransportObservation, :count)
    end

    it 'still follows when telemetry insert fails' do
      follow_service = instance_double(FollowService, call: nil)
      allow(FollowService).to receive(:new).and_return(follow_service)
      allow(FollowImportTransportObservation).to receive(:create!).and_raise(ActiveRecord::StatementInvalid, 'boom')

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.not_to raise_error

      expect(follow_service).to have_received(:call)
    end
  end

  describe 'when a tracked follow is permanently refused' do
    let(:batch) do
      FollowImportBatch.create!(subject: Fabricate(:moderation_subject), imported_at: Time.now.utc, mode: :merge,
                                target_count: 1, resolved_target_count: 0, unresolved_target_count: 0)
    end

    def queued_target(key)
      created = batch.targets.create!(target_key_hash: key, destination_domain: 'example.com', position: batch.targets.count)
      FollowImport::TargetTransitionService.new.mark_queued(created)
      created
    end

    def refuse_follow
      follow_service = instance_double(FollowService)
      allow(follow_service).to receive(:call).and_raise(Mastodon::NotPermittedError)
      allow(FollowService).to receive(:new).and_return(follow_service)
    end

    it 'terminalizes a tracked follow-import target without retrying' do
      import_target = queued_target('refused-key')
      refuse_follow

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.not_to raise_error

      import_target.reload
      expect(import_target.state).to eq 'delivery_failed'
      expect(import_target.failure_code).to eq 'follow_not_permitted'
    end

    it 'still raises for an ordinary follow with no follow-import target id' do
      refuse_follow

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'import_batch_id' => batch.id })
      }.to raise_error(Mastodon::NotPermittedError)
    end

    it 'does not overwrite an accepted target' do
      import_target = queued_target('accepted-refused-key')
      FollowImport::TargetTransitionService.new.mark_accepted(import_target)
      refuse_follow

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.not_to raise_error

      expect(import_target.reload.state).to eq 'accepted'
      expect(import_target.failure_code).to be_nil
    end

    it 'does not rewrite an existing delivery failure' do
      import_target = queued_target('failed-refused-key')
      FollowImport::TargetTransitionService.new.mark_delivery_failed(import_target, failure_code: 'account_unresolved')
      refuse_follow

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.not_to raise_error

      import_target.reload
      expect(import_target.state).to eq 'delivery_failed'
      expect(import_target.failure_code).to eq 'account_unresolved'
    end

    it 'still raises an unknown follow error so Sidekiq can retry' do
      import_target = queued_target('transient-key')
      follow_service = instance_double(FollowService)
      allow(follow_service).to receive(:call).and_raise(HTTP::TimeoutError)
      allow(FollowService).to receive(:new).and_return(follow_service)

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.to raise_error(HTTP::TimeoutError)

      expect(import_target.reload.state).to eq 'queued'
    end
  end

  describe 'when a tracked follow ends with RecordNotFound' do
    let(:batch) do
      FollowImportBatch.create!(subject: Fabricate(:moderation_subject), imported_at: Time.now.utc, mode: :merge,
                                target_count: 1, resolved_target_count: 0, unresolved_target_count: 0)
    end

    def queued_target(key)
      created = batch.targets.create!(target_key_hash: key, destination_domain: 'example.com', position: batch.targets.count)
      FollowImport::TargetTransitionService.new.mark_queued(created)
      created
    end

    it 'terminalizes when the source account is gone' do
      import_target = queued_target('missing-source-key')

      expect {
        described_class.new.perform(-1, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.not_to raise_error

      import_target.reload
      expect(import_target.state).to eq 'delivery_failed'
      expect(import_target.failure_code).to eq 'follow_record_not_found'
    end

    it 'terminalizes when follow processing raises RecordNotFound' do
      import_target = queued_target('missing-moved-key')
      follow_service = instance_double(FollowService)
      allow(follow_service).to receive(:call).and_raise(ActiveRecord::RecordNotFound)
      allow(FollowService).to receive(:new).and_return(follow_service)

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.not_to raise_error

      import_target.reload
      expect(import_target.state).to eq 'delivery_failed'
      expect(import_target.failure_code).to eq 'follow_record_not_found'
    end

    it 'still swallows RecordNotFound for an ordinary follow' do
      follow_service = instance_double(FollowService)
      allow(follow_service).to receive(:call).and_raise(ActiveRecord::RecordNotFound)
      allow(FollowService).to receive(:new).and_return(follow_service)

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'reblogs' => true })
      }.not_to raise_error
    end

    it 'does not overwrite an accepted target' do
      import_target = queued_target('accepted-missing-key')
      FollowImport::TargetTransitionService.new.mark_accepted(import_target)

      expect {
        described_class.new.perform(-1, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.not_to raise_error

      expect(import_target.reload.state).to eq 'accepted'
      expect(import_target.failure_code).to be_nil
    end
  end

  describe 'when a tracked follow ends with RecordInvalid' do
    let(:batch) do
      FollowImportBatch.create!(subject: Fabricate(:moderation_subject), imported_at: Time.now.utc, mode: :merge,
                                target_count: 1, resolved_target_count: 0, unresolved_target_count: 0)
    end

    def queued_target(key)
      created = batch.targets.create!(target_key_hash: key, destination_domain: 'example.com', position: batch.targets.count)
      FollowImport::TargetTransitionService.new.mark_queued(created)
      created
    end

    def invalid_follow
      follow_service = instance_double(FollowService)
      allow(follow_service).to receive(:call).and_raise(ActiveRecord::RecordInvalid)
      allow(FollowService).to receive(:new).and_return(follow_service)
    end

    it 'terminalizes a tracked target when the follow limit is not exceeded' do
      import_target = queued_target('invalid-key')
      invalid_follow
      allow(FollowLimitValidator).to receive(:limit_for_account).and_return(30_000)

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.not_to raise_error

      import_target.reload
      expect(import_target.state).to eq 'delivery_failed'
      expect(import_target.failure_code).to eq 'follow_record_invalid'
    end

    it 'still swallows RecordInvalid for an ordinary follow' do
      import_target = queued_target('ordinary-invalid-key')
      invalid_follow
      allow(FollowLimitValidator).to receive(:limit_for_account).and_return(30_000)

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'import_batch_id' => batch.id })
      }.not_to raise_error

      expect(import_target.reload.state).to eq 'queued'
    end

    it 're-raises when settling the tracked target fails' do
      import_target = queued_target('invalid-boom-key')
      invalid_follow
      allow(FollowLimitValidator).to receive(:limit_for_account).and_return(30_000)
      transition = instance_double(FollowImport::TargetTransitionService)
      allow(FollowImport::TargetTransitionService).to receive(:new).and_return(transition)
      allow(transition).to receive(:mark_delivery_failed).and_raise(StandardError, 'boom')

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.to raise_error(ActiveRecord::RecordInvalid)

      expect(import_target.reload.state).to eq 'queued'
    end

    it 'does not overwrite an accepted target' do
      import_target = queued_target('accepted-invalid-key')
      FollowImport::TargetTransitionService.new.mark_accepted(import_target)
      invalid_follow
      allow(FollowLimitValidator).to receive(:limit_for_account).and_return(30_000)

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.not_to raise_error

      expect(import_target.reload.state).to eq 'accepted'
      expect(import_target.failure_code).to be_nil
    end

    it 'does not rewrite an existing delivery failure' do
      import_target = queued_target('failed-invalid-key')
      FollowImport::TargetTransitionService.new.mark_delivery_failed(import_target, failure_code: 'account_unresolved')
      invalid_follow
      allow(FollowLimitValidator).to receive(:limit_for_account).and_return(30_000)

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.not_to raise_error

      import_target.reload
      expect(import_target.state).to eq 'delivery_failed'
      expect(import_target.failure_code).to eq 'account_unresolved'
    end

    it 'still raises when the follow limit is exceeded' do
      import_target = queued_target('over-limit-key')
      invalid_follow
      allow(FollowLimitValidator).to receive(:limit_for_account).and_return(-1)

      expect {
        described_class.new.perform(account.id, 'import_target@example.com', 'follow', { 'follow_import_target_id' => import_target.id })
      }.to raise_error(ActiveRecord::RecordInvalid)

      expect(import_target.reload.state).to eq 'queued'
    end
  end

  describe 'when retries are exhausted' do
    let(:batch) do
      FollowImportBatch.create!(subject: Fabricate(:moderation_subject), imported_at: Time.now.utc, mode: :merge,
                                target_count: 1, resolved_target_count: 0, unresolved_target_count: 0)
    end

    def queued_target(key)
      created = batch.targets.create!(target_key_hash: key, destination_domain: 'example.com', position: batch.targets.count)
      FollowImport::TargetTransitionService.new.mark_queued(created)
      created
    end

    def exhaust(target_id, relationship: 'follow')
      options = target_id.nil? ? {} : { 'follow_import_target_id' => target_id }
      described_class.sidekiq_retries_exhausted_block.call(
        'args' => [account.id, 'import_target@example.com', relationship, options]
      )
    end

    it 'terminalizes a queued follow-import target' do
      import_target = queued_target('queued-key')

      exhaust(import_target.id)

      import_target.reload
      expect(import_target.state).to eq 'delivery_failed'
      expect(import_target.failure_code).to eq 'relationship_retries_exhausted'
    end

    it 'does not touch an ordinary follow that has no follow-import target id' do
      import_target = queued_target('ordinary-key')

      described_class.sidekiq_retries_exhausted_block.call(
        'args' => [account.id, 'import_target@example.com', 'follow', { 'import_batch_id' => batch.id }]
      )

      expect(import_target.reload.state).to eq 'queued'
    end

    it 'does not terminalize a non-follow relationship even when a target id is present' do
      import_target = queued_target('block-key')

      exhaust(import_target.id, relationship: 'block')

      expect(import_target.reload.state).to eq 'queued'
    end

    it 'does not raise when the follow-import target does not exist' do
      expect { exhaust(-1) }.not_to raise_error
    end

    it 'does not overwrite an accepted target' do
      import_target = queued_target('accepted-key')
      FollowImport::TargetTransitionService.new.mark_accepted(import_target)

      exhaust(import_target.id)

      expect(import_target.reload.state).to eq 'accepted'
      expect(import_target.failure_code).to be_nil
    end

    it 'does not overwrite a rejected target' do
      import_target = queued_target('rejected-key')
      FollowImport::TargetTransitionService.new.mark_rejected(import_target)

      exhaust(import_target.id)

      expect(import_target.reload.state).to eq 'rejected'
      expect(import_target.failure_code).to be_nil
    end

    it 'does not rewrite an existing delivery failure' do
      import_target = queued_target('failed-key')
      FollowImport::TargetTransitionService.new.mark_delivery_failed(import_target, failure_code: 'account_unresolved')

      exhaust(import_target.id)

      import_target.reload
      expect(import_target.state).to eq 'delivery_failed'
      expect(import_target.failure_code).to eq 'account_unresolved'
    end

    it 'lets the existing transition path record batch completion for the last non-terminal target' do
      settled = queued_target('settled-key')
      import_target = queued_target('last-key')
      FollowImport::TargetTransitionService.new.mark_accepted(settled)
      expect(batch.reload.completion_recorded?).to be false

      exhaust(import_target.id)

      expect(import_target.reload.state).to eq 'delivery_failed'
      expect(batch.reload.completion_recorded?).to be true
    end

    it 'does not raise when terminalization itself fails' do
      import_target = queued_target('boom-key')
      allow(FollowImport::TargetTransitionService).to receive(:new).and_raise(StandardError, 'boom')

      expect { exhaust(import_target.id) }.not_to raise_error
      expect(import_target.reload.state).to eq 'queued'
    end
  end
end
