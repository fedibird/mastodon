# frozen_string_literal: true

# Per-preview guard; not a process-wide Terrapin or ImageMagick setting.
module PreviewCardImageGuard
  BUDGET = 60.0
  GRACE = 1.0
  POLL = 0.05
  OUTPUT_LIMIT = 8 * 1024 * 1024
  KEY = :fedibird_preview_card_image_deadline

  class Expired < Paperclip::Error; end

  def self.now
    Process.clock_gettime(Process::CLOCK_MONOTONIC)
  end

  def self.with_deadline(budget: BUDGET)
    previous = Thread.current[KEY]
    deadline = now + budget
    Thread.current[KEY] = previous ? [previous, deadline].min : deadline
    yield
  ensure
    Thread.current[KEY] = previous
  end

  module Commands
    def run(cmd, arguments = '', interpolation_values = {}, local_options = {})
      deadline = Thread.current[KEY]
      if deadline && ['identify', 'convert', 'magick identify', 'magick convert'].include?(cmd)
        local_options = local_options.merge(runner: Runner.new(deadline))
      end
      super(cmd, arguments, interpolation_values, local_options)
    end
  end

  # Terrapin supplies the already-quoted command, its environment and spawn
  # options. Preserve its Output and wait status contract; isolate the child
  # in a process group and never signal the worker or other commands.
  class Runner
    def initialize(deadline)
      @deadline = deadline
    end

    def call(command, environment = {}, options = {})
      raise Expired, 'Preview image processing deadline exceeded' if remaining <= 0

      stdout, stdout_write = IO.pipe
      stderr, stderr_write = IO.pipe
      pipes = [stdout, stderr]
      output = pipes.to_h { |io| [io, String.new(encoding: Encoding::BINARY)] }
      pid = Process.spawn(environment, command, options.merge(pgroup: true, out: stdout_write, err: stderr_write))
      stdout_write.close
      stderr_write.close

      reaped = false
      loop do
        raise Expired, 'Preview image processing deadline exceeded' if remaining <= 0

        if pipes.empty? && exited?(pid)
          # Linux keeps the child PID reserved until waitpid. Clear any
          # descendants even if they closed their descriptors, BEFORE reaping.
          signal_group('KILL', pid)
          Process.waitpid(pid)
          reaped = true
          break
        end

        interval = [remaining, POLL].min
        raise Expired, 'Preview image processing deadline exceeded' unless interval.positive?

        ready = if pipes.empty?
                  sleep(interval)
                  []
                else
                  IO.select(pipes, nil, nil, interval)&.first || []
                end
        ready.each do |io|
          data = io.read_nonblock(16 * 1024, exception: false)
          case data
          when nil
            pipes.delete(io)
            io.close
          when :wait_readable
            next
          else
            output.fetch(io) << data
            raise Expired, 'Preview image command output limit exceeded' if output.fetch(io).bytesize > OUTPUT_LIMIT
          end
        end
      end

      Terrapin::CommandLine::Output.new(output.fetch(stdout), output.fetch(stderr))
    ensure
      terminate(pid) if pid && !reaped
      [stdout, stderr, stdout_write, stderr_write].compact.each { |io| io.close unless io.closed? }
    end

    private

    def remaining
      @deadline - PreviewCardImageGuard.now
    end

    def exited?(pid)
      # Do not reap a shell that exited while its delegate still has one
      # of the pipes open. Its unreaped PID keeps the group ID from reuse.
      state = File.read("/proc/#{pid}/stat").rpartition(') ').last.split.first
      %w(Z X).include?(state)
    end

    def signal_group(signal, pid)
      Process.kill(signal, -pid) if Process.getpgid(pid) == pid
    rescue Errno::ESRCH
      nil
    end

    def terminate(pid)
      signal_group('TERM', pid)
      sleep(GRACE)
    ensure
      signal_group('KILL', pid)
      reap(pid)
    end

    def reap(pid)
      reap_deadline = PreviewCardImageGuard.now + GRACE
      until Process.waitpid(pid, Process::WNOHANG)
        if PreviewCardImageGuard.now >= reap_deadline
          # A kernel-blocked child cannot necessarily exit immediately even
          # after SIGKILL. Hand off reaping rather than block the Sidekiq job.
          Process.detach(pid)
          Rails.logger.warn('Preview image command did not exit promptly after SIGKILL')
          break
        end
        sleep(POLL)
      end
    rescue Errno::ECHILD
      nil
    end
  end
end
