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
end

RSpec.describe TimelineEmojis, 'multi-domain lookup' do
  def post_for(domain, text)
    Fabricate(:status, account: Fabricate(:account, domain: domain), text: text)
  end

  it 'matches exact remote pairs without requiring local codes or fetching the cross product' do
    first = Fabricate(:custom_emoji, domain: 'a.example', shortcode: 'One')
    second = Fabricate(:custom_emoji, domain: 'b.example', shortcode: 'two')
    Fabricate(:custom_emoji, domain: 'a.example', shortcode: 'two')
    Fabricate(:custom_emoji, domain: 'a.example', shortcode: 'one', disabled: true)
    page = described_class.new([post_for('a.example', ':One::one:'), post_for('b.example', ':two:')])

    expect(page.fetch(%w(one One), 'a.example')).to eq([first])
    expect(page.fetch(['two'], 'b.example')).to eq([second])
    expect(page.fetch(['two'], 'a.example') { :fallback }).to eq(:fallback)
  end

  it 'preserves the local-only lookup with missing codes' do
    local = Fabricate(:custom_emoji, domain: nil, shortcode: 'local')
    page = described_class.new([post_for(nil, ':local::absent:')])
    expect(page.fetch(%w(local absent), nil)).to eq([local])
  end
end

RSpec.describe TimelineEmojis, '#image_url' do
  let(:domain) { 'emoji.example' }
  let(:post) { Fabricate(:status, account: Fabricate(:account, domain: domain), text: ':blob:') }
  let!(:emoji) { Fabricate(:custom_emoji, domain: domain, shortcode: 'blob') }

  it 'reuses immutable paths but never signed URLs or paths from a different file' do
    stub_const('TimelineEmojis::PATHS', {})
    page = described_class.new([post])
    row = page.fetch([emoji.shortcode], domain).first
    expect(page.image_url(row, :original, 'https://a.example/') { '/one' }).to eq('/one')
    expect(page.image_url(row, :original, 'https://a.example/') { raise 'miss' }).to eq('/one')
    expect(page.image_url(row, :static, 'https://a.example/') { '/file?expires=1' }).to eq('/file?expires=1')
    expect(page.image_url(row, :static, 'https://a.example/') { '/file?expires=2' }).to eq('/file?expires=2')
    expect(page.image_url(row, :original, 'https://b.example/') { '/other' }).to eq('/other')
    row.image_file_name = 'replacement.png'
    expect(page.image_url(row, :original, 'https://a.example/') { '/two' }).to eq('/two')
  end
end

RSpec.describe 'Public timeline emoji scope', type: :request do
  it 'only batches anonymous non-compact federated pages and clears the snapshot' do
    user = Fabricate(:user)
    token = Fabricate(:accessible_access_token, resource_owner_id: user.id, scopes: 'read:statuses')
    account = Fabricate(:account, domain: 'emoji.example', note: ':blob:')
    emoji = Fabricate(:custom_emoji, domain: account.domain, shortcode: 'blob')
    post = Fabricate(:status, account: account, text: ':blob:')
    allow(TimelineEmojis).to receive(:new).and_call_original

    get '/api/v1/timelines/public'
    expect(response).to have_http_status(:ok)
    item = body_as_json.find { |entry| entry[:id] == post.id.to_s }
    expect(item[:emojis].pluck(:id)).to eq([emoji.id.to_s])
    expect(item[:account][:emojis]).to eq(item[:emojis])
    expect(TimelineEmojis).to have_received(:new).once
    expect(TimelineLinkLookups.page_emojis).to be_nil

    get '/api/v1/timelines/public', params: { compact: true }
    expect(response).to have_http_status(:ok)
    get '/api/v1/timelines/public', params: { remote: true }
    expect(response).to have_http_status(:ok)
    get '/api/v1/timelines/public', headers: { 'Authorization' => "Bearer #{token.token}" }
    expect(response).to have_http_status(:ok)
    expect(TimelineEmojis).to have_received(:new).once
  end
end
