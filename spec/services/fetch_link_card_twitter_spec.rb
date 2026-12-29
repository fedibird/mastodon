# frozen_string_literal: true

require 'rails_helper'

RSpec.shared_context 'with X oEmbed responses' do
  let(:endpoint) { 'https://publish.x.com/oembed' }
  let(:query) { { url: 'https://x.com/i/status/123', omit_script: 'true', hide_thread: 'true', dnt: 'true' } }
  let(:payload) do
    {
      version: '1.0', type: 'rich', author_name: 'テスト',
      url: 'https://x.com/example/status/123', author_url: 'https://x.com/example',
      html: '<blockquote class="twitter-tweet" data-dnt="true"><p lang="ja">本文 &amp; test<br>次の行 <a href="https://t.co/a">pic.twitter.com/a</a></p>&mdash; author</blockquote>'
    }
  end

  def stub_post(body)
    stub_request(:get, endpoint).with(query: query, headers: { 'User-Agent' => Mastodon::Version.user_agent })
                                .to_return(body: body.to_json, headers: { 'Content-Type' => 'application/json' })
  end
end

RSpec.describe LinkCardProviders::Twitter do
  include_context 'with X oEmbed responses'

  subject(:attributes) { described_class.new('123').attributes }

  it 'does not save widgets, scripts, untrusted author links or thumbnails' do
    body = '<blockquote class="twitter-tweet"><p>Text<script>bad()</script><style>hidden</style></p></blockquote><script src="https://example.org"></script>'
    stub_post(payload.merge(html: body, author_url: 'javascript:bad()', thumbnail_url: 'https://example.org/image'))
    expect(attributes).to include(description: 'Text', author_url: 'https://x.com/example', html: '')
  end

  it 'does not follow redirects from the fixed provider' do
    stub_request(:get, endpoint).with(query: query).to_return(status: 302, headers: { 'Location' => 'https://example.org/other' })
    expect(attributes).to be_nil
  end

  it 'rejects a different post ID' do
    stub_post(payload.merge(url: 'https://x.com/example/status/1234'))
    expect(attributes).to be_nil
  end

  it 'handles a non-object JSON response' do
    stub_post([])
    expect(attributes).to be_nil
  end

  it 'ignores unexpected markup' do
    stub_post(payload.merge(html: '<blockquote><p>Other content</p></blockquote>'))
    expect(attributes).to be_nil
  end

  it 'does not accept generic oEmbed links as posts' do
    stub_post(payload.merge(type: 'link'))
    expect(attributes).to be_nil
  end
end

RSpec.describe FetchLinkCardService do
  include_context 'with X oEmbed responses'

  subject(:fetch_card) { described_class.new.call(status) }

  let(:url) { 'https://x.com/example/status/123?s=20' }
  let(:status) { Fabricate(:status, text: url) }

  it 'uses only the official endpoint and saves a plain link under the shared URL' do
    stub_post(payload)
    fetch_card

    expect(status.preview_cards.first).to have_attributes(
      url: url, type: 'link', title: 'テスト (@example) on X',
      description: '本文 & test 次の行 pic.twitter.com/a', author_name: 'テスト',
      author_url: 'https://x.com/example', provider_name: 'X', provider_url: 'https://x.com',
      html: '', embed_url: '', image_file_name: nil
    )
    expect(a_request(:get, url)).not_to have_been_made
  end

  it 'refreshes title-only cards and reuses complete text cards without an image' do
    card = PreviewCard.create!(url: url, title: 'X')
    request = stub_post(payload)
    fetch_card
    other = Fabricate(:status, text: url)
    described_class.new.call(other)

    expect(other.preview_cards.first).to eq(card)
    expect(card.reload.author_name).to eq('テスト')
    expect(request).to have_been_requested.once

    card.update!(updated_at: 15.days.ago)
    described_class.new.call(Fabricate(:status, text: url))
    described_class.new.call(Fabricate(:status, text: url))
    expect(request).to have_been_requested.twice
  end

  it 'refreshes an old plain text card even if it has an author and description' do
    card = PreviewCard.create!(url: url, title: 'Old', description: 'Old text', author_name: 'Old author', author_url: 'https://example.org/old')
    stub_post(payload)

    fetch_card

    expect(status.preview_cards.first).to eq(card)
    expect(card.reload).to have_attributes(author_name: 'テスト', author_url: 'https://x.com/example', provider_name: 'X')
  end

  [
    { image_file_name: 'legacy.webp', image_content_type: 'image/webp', image_file_size: 100, width: 640, height: 360 },
    { type: :video, html: '<iframe src="https://example.org/video"></iframe>', embed_url: 'https://example.org/video', width: 640, height: 360 },
    { type: :rich, html: '<blockquote>Legacy rich card</blockquote>' },
    { redirected_url: 'https://example.org/redirect' },
    { link_type: :article, published_at: 1.day.ago },
    { blurhash: 'legacy-hash', thumbhash: 'legacy-hash', image_description: 'Old alt' },
    { redirected_url: '' },
  ].each do |legacy_attributes|
    context "with legacy attributes #{legacy_attributes.keys.join(', ')}" do
      [1.day, 3.weeks].each do |age|
        it "preserves the shared legacy card and skips new shares (age: #{age.inspect})" do
          card = PreviewCard.create!(url: url, title: 'Legacy', updated_at: age.ago)
          # Exercise persisted metadata without downloading or writing a file.
          card.update_columns(legacy_attributes)
          old_status = Fabricate(:status, text: url)
          old_status.preview_cards << card
          snapshot = card.reload.attributes
          request = stub_post(payload)

          # Reprocessing an already-associated post must not detach its card.
          described_class.new.call(old_status)
          fetch_card

          expect(old_status.reload.preview_cards).to contain_exactly(card)
          expect(status.reload.preview_cards).to be_empty
          expect(card.reload.attributes).to eq(snapshot)
          expect(request).not_to have_been_requested
        end
      end
    end
  end

  it 'does not attach stale content or overwrite the old record when a post disappears' do
    card = PreviewCard.create!(url: url, title: 'Old', updated_at: 3.weeks.ago)
    stub_request(:get, endpoint).with(query: query).to_return(status: 404)
    fetch_card
    expect(status.preview_cards).to be_empty
    expect(card.reload.title).to eq('Old')
  end

  context 'with a legacy Twitter photo link' do
    let(:url) { 'https://twitter.com/example/status/123/photo/1' }

    it 'requests the same ID while retaining the original URL' do
      stub_post(payload)
      fetch_card
      expect(status.preview_cards.first).to have_attributes(url: url, author_name: 'テスト')
    end
  end

  context 'with a different site' do
    let(:url) { 'https://example.org/example/status/123' }

    it 'keeps the normal HTML and Open Graph path' do
      stub_request(:get, url).with(headers: { 'User-Agent' => "#{Mastodon::Version.user_agent} Bot" })
                             .to_return(body: '<meta property="og:title" content="Other">', headers: { 'Content-Type' => 'text/html' })
      fetch_card
      expect(status.preview_cards.first.title).to eq('Other')
    end
  end
end

RSpec.describe LinkCardProviders do
  it 'accepts post permalinks on known hosts' do
    %w(https://x.com/i/status/20 https://mobile.twitter.com/i/web/status/20 https://www.x.com/a/status/20/video/1 http://twitter.com/a/statuses/20/).each do |url|
      expect(described_class.for(url)).to be_a(LinkCardProviders::Twitter)
    end
  end

  it 'excludes lookalikes, credentials, alternate ports and other routes' do
    %w(ftp://x.com/a/status/20 https://x.com.example.org/a/status/20 https://evil.twitter.com/a/status/20 https://a@x.com/a/status/20 https://x.com:8080/a/status/20 https://x.com/a https://x.com/a/status/20/likes https://x.com/a/status/20a).each do |url|
      expect(described_class.for(url)).to be_nil
    end
  end
end
