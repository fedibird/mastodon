# frozen_string_literal: true

require 'json'

module ActivityPub
  # Request-scoped observation only. Do not store Activity, signature, JID,
  # URI or account identifiers. The fixed fields are cumulative wall times.
  class InboxTiming
    PREFIX = 'fedibird_inbox_timing '
    ENV_KEY = 'FEDIBIRD_INBOX_TIMING_SAMPLE_PERMILLE'
    SCALE = 1_000
    WINDOW_US = 60_000_000
    MAX_PER_WINDOW = 60
    CLOCK = -> { Process.clock_gettime(Process::CLOCK_MONOTONIC, :microsecond) }
    STAGES = %i(
      unknown_actor signature signature_params digest key_lookup key_guard
      key_resolution signature_crypto key_refresh upgrade delivery_reset
      collection_sync collection_prepare enqueue
    ).freeze

    def self.parse_rate(value)
      # A typo must not accidentally turn on high-volume logging.
      value.is_a?(String) && value.match?(/\A(?:0|[1-9][0-9]{0,2}|1000)\z/) ? value.to_i : 0
    end

    class Sampler
      def initialize(rate, clock: CLOCK, random: Random)
        @rate = rate
        @clock = clock
        @random = random
        @lock = Mutex.new
        @window_start = nil
        @used = 0
        @pid = nil
      end

      def start
        return unless @rate.positive?
        return if @rate < SCALE && @random.rand(SCALE) >= @rate

        now = @clock.call
        pid = Process.pid
        permitted = @lock.synchronize do
          if @pid != pid || @window_start.nil? || now - @window_start >= WINDOW_US
            @pid = pid
            @window_start = now
            @used = 0
          end

          if @used < MAX_PER_WINDOW
            @used += 1
            true
          end
        end

        InboxTiming.new(now, @rate, clock: @clock) if permitted
      rescue StandardError
        # Instrumentation must never reject an Inbox request.
        nil
      end
    end

    SAMPLER = Sampler.new(parse_rate(ENV.fetch(ENV_KEY, '0')))

    def self.start
      SAMPLER.start
    end

    def initialize(start_us, sample_permille, clock: CLOCK)
      @start_us = start_us
      @sample_permille = sample_permille
      @clock = clock
      @duration_us = Hash.new(0)
      @calls = Hash.new(0)
      @enqueue = nil
    end

    def measure(stage)
      started = safe_clock
      yield
    ensure
      record(stage, started)
    end

    def note_enqueue(result)
      @enqueue = nil.equal?(result) ? 'no_job_id' : 'job_id_returned'
    end

    def emit(logger, completed:, status:)
      finished = safe_clock
      return if finished.nil?

      logger.info(PREFIX + JSON.generate(
        version: 1,
        sample_permille: @sample_permille,
        outcome: completed ? 'completed' : 'raised',
        status: completed ? status : nil,
        total_us: [finished - @start_us, 0].max,
        stage_us: @duration_us,
        stage_calls: @calls,
        enqueue: @enqueue,
      ))
    rescue StandardError
      # A failed logger/serializer must not mask the original response/error.
      nil
    end

    private

    def safe_clock
      @clock.call
    rescue StandardError
      nil
    end

    def record(stage, started)
      return if started.nil? || !STAGES.include?(stage)

      finished = safe_clock
      return if finished.nil?

      @duration_us[stage] += [finished - started, 0].max
      @calls[stage] += 1
    rescue StandardError
      nil
    end

    # Prepend only to InboxesController, never to SignatureVerification or
    # other signed endpoints. Each disabled path delegates immediately.
    module ControllerInstrumentation
      def require_signature!
        return super unless @inbox_timing

        @inbox_timing.measure(:signature) { super }
      end

      private

      def measure_inbox_request
        @inbox_timing = InboxTiming.start
        return yield unless @inbox_timing

        completed = false
        result = yield
        completed = true
        result
      ensure
        if @inbox_timing
          emit_inbox_timing(completed)
          @inbox_timing = nil
        end
      end

      def emit_inbox_timing(completed)
        @inbox_timing.emit(Rails.logger, completed: completed, status: completed ? response.status : nil)
      rescue StandardError
        nil
      end

      def skip_unknown_actor_activity
        return super unless @inbox_timing

        @inbox_timing.measure(:unknown_actor) { super }
      end

      def signature_params
        # Only the first parse, not subsequent memoized access.
        return super unless @inbox_timing && @signature_params.nil?

        @inbox_timing.measure(:signature_params) { super }
      end

      def verify_body_digest!
        return super unless @inbox_timing

        @inbox_timing.measure(:digest) { super }
      end

      def account_from_key_id(key_id)
        return super unless @inbox_timing

        @inbox_timing.measure(:key_lookup) { super }
      end

      def stoplight_wrap_request(&block)
        return super unless @inbox_timing

        # Stoplight may reject before executing the block. Distinguish that
        # guard time from actual remote-key resolution (which may also use DB).
        @inbox_timing.measure(:key_guard) do
          super { @inbox_timing.measure(:key_resolution, &block) }
        end
      end

      def verify_signature(account, signature, compare_signed_string)
        return super unless @inbox_timing

        @inbox_timing.measure(:signature_crypto) { super }
      end

      def account_refresh_key(account)
        return super unless @inbox_timing

        @inbox_timing.measure(:key_refresh) { super }
      end

      def upgrade_account
        return super unless @inbox_timing

        @inbox_timing.measure(:upgrade) { super }
      end

      def reset_delivery_failure
        return super unless @inbox_timing

        @inbox_timing.measure(:delivery_reset) { super }
      end

      def process_collection_synchronization
        return super unless @inbox_timing

        @inbox_timing.measure(:collection_sync) { super }
      end

      def prepare_collection_synchronization(raw_params)
        return super unless @inbox_timing

        @inbox_timing.measure(:collection_prepare) { super }
      end

      def process_payload
        return super unless @inbox_timing

        result = @inbox_timing.measure(:enqueue) { super }
        @inbox_timing.note_enqueue(result)
        result
      end
    end
  end
end
