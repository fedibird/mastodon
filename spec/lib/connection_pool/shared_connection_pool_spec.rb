# frozen_string_literal: true

require 'rails_helper'
require 'timeout'
require Rails.root.join('app/lib/connection_pool/shared_connection_pool')

RSpec.describe ConnectionPool::SharedConnectionPool do
  let(:connection) { Struct.new(:site) }
  let(:pool) { described_class.new(size: 2, timeout: 0.01) { |site| connection.new(site) } }

  it 'reuses a checked out connection for its host only and returns it after exceptions' do
    first = pool.with('one.example') do |client|
      pool.with('one.example') { |nested| expect(nested).to equal(client) }
      pool.with('two.example') do |other|
        expect(other.site).to eq('two.example')
        expect(other).not_to equal(client)
        expect { pool.with('three.example') {} }.to raise_error(Timeout::Error)
      end
      client
    end

    expect { pool.with('one.example') { raise 'failed request' } }.to raise_error('failed request')
    pool.with('one.example') { |client| expect(client).to equal(first) }
    expect(pool.size).to eq(2)
  end

  it 'replaces a preloaded request pool in the child and preserves the parent client' do
    skip 'fork unavailable' unless Process.respond_to?(:fork)

    parent = RequestPool.current
    site = 'https://fork.example'
    original = parent.with(site) { |client| client }
    pid = fork do
      child = RequestPool.current
      fresh = parent.with(site) { |client| client }
      reused = child.with(site) { |client| client }
      exit!(!child.equal?(parent) && !fresh.equal?(original) && reused.equal?(fresh))
    rescue StandardError => e
      warn e.full_message
      exit!(false)
    end

    status = Timeout.timeout(15) { Process.wait2(pid).last }
    expect(status).to be_success
    expect(RequestPool.current).to equal(parent)
    parent.with(site) { |client| expect(client).to equal(original) }
  rescue Timeout::Error
    if pid && !Process.waitpid(pid, Process::WNOHANG)
      Process.kill('KILL', pid)
      Process.waitpid(pid)
    end
    raise
  end
end
