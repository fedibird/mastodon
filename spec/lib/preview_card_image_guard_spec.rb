# frozen_string_literal: true

require 'rails_helper'
require 'shellwords'
require 'tmpdir'

RSpec.describe PreviewCardImageGuard do
  def run_ruby(code, deadline: 10)
    runner = described_class::Runner.new(described_class.now + deadline)
    Terrapin::CommandLine.new(RbConfig.ruby, '-e :code', runner: runner).run(code: code)
  end

  def running?(pid)
    !%w(Z X).include?(File.read("/proc/#{pid}/stat").rpartition(') ').last.split.first)
  rescue Errno::ENOENT, Errno::ESRCH
    false
  end

  it 'preserves normal STDOUT, STDERR and exit status' do
    expect(run_ruby('STDOUT.write("normal"); STDERR.write("stderr")')).to eq 'normal'
    expect { run_ruby('exit 7') }.to raise_error(Terrapin::ExitStatusError, /returned 7/)
  end

  it 'times out a shell-exited command with a TERM-resistant descendant, without signalling unrelated children' do
    stub_const('PreviewCardImageGuard::GRACE', 0.1)
    Dir.mktmpdir do |dir|
      file = File.join(dir, 'child.pid')
      unrelated = Process.spawn(RbConfig.ruby, '-e', 'sleep 15')
      code = <<~CODE
        child = fork do
          trap("TERM", "IGNORE")
          File.write(#{file.inspect}, Process.pid.to_s)
          sleep 15
        end
        exit! 0
      CODE
      start = described_class.now
      expect { run_ruby(code, deadline: 1.0) }.to raise_error(described_class::Expired)
      expect(described_class.now - start).to be < 5
      expect(File).to exist(file)
      child = Integer(File.read(file))
      20.times do
        break unless running?(child)

        sleep 0.05
      end
      expect(running?(child)).to be false
      expect(running?(unrelated)).to be true
    ensure
      if unrelated
        Process.kill('KILL', unrelated)
        Process.waitpid(unrelated)
      end
    end
  end

  it 'uses one absolute deadline across successive commands' do
    stub_const('PreviewCardImageGuard::GRACE', 0.05)
    start = described_class.now
    runner = described_class::Runner.new(start + 2)
    command = Terrapin::CommandLine.new(RbConfig.ruby, '-e :code', runner: runner)
    expect(command.run(code: 'sleep 0.75; print "ok"')).to eq 'ok'
    expect { command.run(code: 'sleep 15') }.to raise_error(described_class::Expired)
    expect(described_class.now - start).to be < 4
  end

  it 'does not install a guard runner on an ordinary attachment command' do
    expect(described_class::Runner).not_to receive(:new)
    path = Rails.root.join('spec', 'fixtures', 'files', 'attachment.jpg').to_s
    expect(Paperclip.run('identify', '-format %m :file', file: path)).to include('JPEG')
  end

  it 'bounds command output' do
    stub_const('PreviewCardImageGuard::GRACE', 0.01)
    stub_const('PreviewCardImageGuard::OUTPUT_LIMIT', 128)
    expect { run_ruby('STDOUT.write("x" * 8192)') }.to raise_error(described_class::Expired, /output limit/)
  end

  it 'restores the execution-local deadline and does not affect another thread' do
    expect(Thread.current[described_class::KEY]).to be_nil
    described_class.with_deadline(budget: 5) do
      outer = Thread.current[described_class::KEY]
      expect(Thread.new { Thread.current[described_class::KEY] }.value).to be_nil
      expect do
        described_class.with_deadline(budget: 10) do
          expect(Thread.current[described_class::KEY]).to eq outer
          raise 'failure'
        end
      end.to raise_error('failure')
      expect(Thread.current[described_class::KEY]).to eq outer
    end
    expect(Thread.current[described_class::KEY]).to be_nil
  end
end
