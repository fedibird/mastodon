# frozen_string_literal: true

require 'rails_helper'

RSpec.describe TimelineEmojis do
  let(:domain) { 'emoji.example' }
  let(:author) { Fabricate(:account, domain: domain, note: ':note:') }
  let(:post) { Fabricate(:status, account: author, text: ':blob::missing::blob:', spoiler_text: ':off:') }
  let(:emoji) { Fabricate(:custom_emoji, domain: domain, shortcode: 'blob') }

  def payload(item)
    ActiveModelSerializers::SerializableResource.new(item, serializer: REST::CustomEmojiSerializer).to_json
  end

  it 'uses one exact lookup for the page and preserves order, domain and disabled filtering' do
    local = Fabricate(:custom_emoji, shortcode: 'blob', domain: nil)
    other = Fabricate(:status, text: ':blob:')
    note = Fabricate(:custom_emoji, domain: domain, shortcode: 'note')
    Fabricate(:custom_emoji, domain: domain, shortcode: 'off', disabled: true)
    expected = payload(emoji)
    page = [post, other]
    allow(EntityCache.instance).to receive(:emoji).and_raise('unexpected cache lookup')
    queries = []
    listener = lambda do |*, event|
      queries << event[:sql] if event[:sql].include?('FROM "custom_emojis"')
    end

    ActiveSupport::Notifications.subscribed(listener, 'sql.active_record') do
      TimelineLinkLookups.for_page(page, preload_emojis: true) do
        found = CustomEmoji.from_text(':note::blob::off::missing::blob:', domain)
        expect(found.map(&:id)).to eq([note.id, emoji.id])
        expect(payload(found.last)).to eq(expected)
        expect(CustomEmoji.from_text(':blob:').map(&:id)).to eq([local.id])
      end
    end

    expect(queries.size).to eq(1)
    expect(TimelineLinkLookups.page_emojis).to be_nil
  end

  it 'does not fold differently cased shortcodes into one cache identity' do
    lower = emoji
    upper = Fabricate(:custom_emoji, domain: domain, shortcode: 'Blob')
    post.text = ':Blob::blob:'
    page = described_class.new([post])
    expect(page.fetch(%w(Blob blob), domain).map(&:id)).to eq([upper.id, lower.id])
  end

  it 'rechecks disabled and replaced rows on the next page' do
    emoji.update!(disabled: true)
    lookup = -> { described_class.new([post]).fetch(['blob'], domain) { raise 'unexpected fallback' } }
    expect(lookup.call).to be_empty
    emoji.destroy!
    replacement = Fabricate(:custom_emoji, domain: domain, shortcode: 'blob')
    expect(lookup.call.map(&:id)).to eq([replacement.id])
  end

  it 'keeps uncovered keys on the existing lookup path' do
    stub_const('TimelineEmojis::MAX_KEYS', 1)
    expect(described_class.new([post]).fetch(%w(blob note), domain) { :fallback }).to eq(:fallback)
  end

  it 'reuses immutable paths but never signed URLs or paths from a different file' do
    stub_const('TimelineEmojis::PATHS', {})
    emoji
    page = described_class.new([post])
    row = page.fetch(['blob'], domain).first
    expect(page.image_url(row, :original, 'https://a.example/') { '/one' }).to eq('/one')
    expect(page.image_url(row, :original, 'https://a.example/') { raise 'miss' }).to eq('/one')
    expect(page.image_url(row, :static, 'https://a.example/') { '/file?expires=1' }).to eq('/file?expires=1')
    expect(page.image_url(row, :static, 'https://a.example/') { '/file?expires=2' }).to eq('/file?expires=2')
    expect(page.image_url(row, :original, 'https://b.example/') { '/other' }).to eq('/other')
    row.image_file_name = 'replacement.png'
    expect(page.image_url(row, :original, 'https://a.example/') { '/two' }).to eq('/two')
  end
end
