# frozen_string_literal: true

require 'rails_helper'

RSpec.describe MediaAttachment do
  let(:media) { Fabricate(:media_attachment, file: attachment_fixture('avatar.gif')) }

  before do
    allow(CacheBuster).to receive(:media_enabled?).and_return(true)
    allow(CacheBuster).to receive(:media_endpoint).and_return(nil)
  end

  it 'captures the original and styles before Paperclip removes them' do
    paths = ([:original] | media.file.styles.keys).map { |style| media.file.url(style) }.uniq
    expect(paths.size).to be > 1
    expect(CacheBusterWorker).to receive(:push_bulk).with(paths)
    media.destroy!
  end

  it 'queues a single immutable ID for the dedicated endpoint' do
    allow(CacheBuster).to receive(:media_endpoint).and_return('https://media.example.org/evict')
    expect(CacheBusterWorker).not_to receive(:push_bulk)
    expect(MediaCachePurgeWorker).to receive(:perform_async).with(media.id.to_s)
    media.destroy!
  end

  it 'does not publish an uncommitted deletion' do
    id = media.id
    expect(CacheBusterWorker).not_to receive(:push_bulk)
    described_class.transaction(requires_new: true) do
      media.destroy!
      raise ActiveRecord::Rollback
    end
    expect(described_class.exists?(id)).to be true
  end

  it 'keeps existing deployments opt-in' do
    allow(CacheBuster).to receive(:media_enabled?).and_return(false)
    expect(CacheBusterWorker).not_to receive(:push_bulk)
    expect(MediaCachePurgeWorker).not_to receive(:perform_async)
    media.destroy!
  end

  it 'does not interrupt deletion on a queue error' do
    allow(CacheBusterWorker).to receive(:push_bulk).and_raise(StandardError)
    expect { media.destroy! }.not_to raise_error
    expect(media).to be_destroyed
  end
end
