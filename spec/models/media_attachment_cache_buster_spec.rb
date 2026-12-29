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

  it 'queues only safe variants when a style has a signed storage URL' do
    original = 'https://media.example.org/original.jpg?original_ext=jpg'
    tiny = 'https://media.example.org/tiny.webp?1730000000'
    signed = 'https://media.example.org/small.webp?X-Amz-Expires=60&X-Amz-Signature=fixture'
    allow(media.file).to receive(:url).and_call_original
    allow(media.file).to receive(:url).with(:original).and_return(original)
    expect(media.file).to receive(:url).with(:small).at_least(:once).and_return(signed)
    allow(media.file).to receive(:url).with(:tiny).and_return(tiny)

    expect(CacheBusterWorker).to receive(:push_bulk).with(match_array([original, tiny])).once
    media.destroy!
  end

  it 'does not enqueue anything when every URL has a signature' do
    allow(media.file).to receive(:url).and_return('https://media.example.org/file?original_ext=gif&Signature=fixture')

    expect(CacheBusterWorker).not_to receive(:push_bulk)
    expect(MediaCachePurgeWorker).not_to receive(:perform_async)
    media.destroy!
  end

  it 'queues the audio and its separate Paperclip thumbnail exactly once each' do
    audio = Fabricate(:media_attachment, file: attachment_fixture('boop.mp3'))
    expect(audio.thumbnail).to be_present
    original = audio.file.url(:original)
    cover = audio.thumbnail.url(:original)
    expect(cover).not_to eq(original)

    expect(CacheBusterWorker).to receive(:push_bulk).with(match_array([original, cover])).once
    audio.destroy!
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

  it 'does not enqueue an attachment ID when the deletion is rolled back' do
    allow(CacheBuster).to receive(:media_endpoint).and_return('https://media.example.org/evict')
    id = media.id
    expect(MediaCachePurgeWorker).not_to receive(:perform_async)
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
