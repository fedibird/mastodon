# frozen_string_literal: true

require 'rails_helper'

RSpec.shared_context 'domain page fixtures' do
  let(:domain) { 'sparse.example' }
  let(:viewer) { Fabricate(:account) }
  let(:author) { Fabricate(:account, domain: domain, actor_type: 'Person') }
  let(:other) { Fabricate(:account, domain: 'elsewhere.example') }
  let(:feed) { PublicFeed.new(viewer, domain: domain) }

  before do
    stub_const('PublicFeed::DomainPage::FAST_SPAN', 0)
    stub_const('PublicFeed::DomainPage::PROBE_SIZE', 2)
    stub_const('PublicFeed::DomainPage::MAX_PROBE_SIZE', 4)
    stub_const('PublicFeed::DomainPage::BATCH_SIZE', 2)
  end

  def page_ids(source = feed, max: nil, since: nil, min: nil)
    expected = source.relation.to_a_paginated_by_id(3, max_id: max, since_id: since, min_id: min).map(&:id)
    actual = source.get(3, max, since, min).map(&:id)
    expect(actual).to eq(expected)
    actual
  end
end

RSpec.describe PublicFeed::DomainPage, 'pagination' do
  include_context 'domain page fixtures'

  it 'refills across domains and discarded candidates with exclusive cursors in both directions' do
    first = Fabricate(:status, account: other)
    Fabricate(:status, account: other)
    posts = Array.new(5) { Fabricate(:status, account: author) }
    Fabricate(:status, account: author, visibility: :private)
    3.times { Fabricate(:status, account: author, in_reply_to_id: first.id, in_reply_to_account_id: other.id, reply: true) }
    Fabricate(:status, account: other)
    last = Fabricate(:status, account: other)

    expect(page_ids).to eq(posts.last(3).reverse.map(&:id))
    page_ids(feed, max: posts.last.id, since: posts.first.id)
    page_ids(feed, min: first.id, max: last.id)
    page_ids(feed, min: posts[1].id, max: posts[4].id)
    page_ids(feed, since: posts[-2].id)
    expect(feed.get(0)).to be_empty
  end

  it 'keeps viewer, bot, media and visibility checks in the final query' do
    muted = Fabricate(:account, domain: domain)
    viewer.mute!(muted)
    with_media = Fabricate(:status, account: author)
    Fabricate(:media_attachment, status: with_media, account: author)
    Fabricate(:status, account: muted)
    Fabricate(:status, account: Fabricate(:account, domain: domain, actor_type: 'Service'))
    Fabricate(:status, account: author, visibility: :direct)
    Fabricate(:status, account: author, visibility: :unlisted)
    2.times { Fabricate(:status, account: other) }
    expect(page_ids(PublicFeed.new(viewer, domain: domain, without_bot: true))).to eq([with_media.id])
    expect(page_ids(PublicFeed.new(viewer, domain: domain, only_media: true))).to eq([with_media.id])
    page_ids(PublicFeed.new(viewer, domain: domain, without_media: true))
    page_ids(PublicFeed.new(nil, domain: domain))
  end
end

RSpec.describe PublicFeed::DomainPage, 'guards and membership' do
  include_context 'domain page fixtures'

  it 'returns no results for a blocked domain' do
    viewer.block_domain!(domain)
    Fabricate(:status, account: author)
    2.times { Fabricate(:status, account: other) }
    expect(described_class).not_to receive(:new)
    expect(page_ids).to be_empty
  end

  it 'checks exact seek membership without walking earlier pages' do
    post = Fabricate(:status, account: author)
    hidden = Fabricate(:status, account: author, visibility: :private)
    outside = Fabricate(:status, account: other)
    expect(feed).not_to receive(:get)
    reader = TimelineSeek::FeedReader.new(feed)
    expect(reader.contains?(post.id)).to be(true)
    expect(reader.contains?(hidden.id)).to be(false)
    expect(reader.contains?(outside.id)).to be(false)
  end

  it 'does not fall back to the global feed when a domain is exhausted' do
    3.times { Fabricate(:status, account: other) }
    author
    expect(page_ids).to be_empty
  end

  it 'restores the outer statement timeout on success and cancellation' do
    connection = Status.connection
    author
    connection.execute('SET LOCAL statement_timeout = 250')
    feed.get(1)
    expect(connection.select_value('SHOW statement_timeout')).to eq('250ms')
    allow(feed).to receive(:scoped_relation) { connection.execute('SELECT pg_sleep(0.5)') }
    expect { feed.get(1) }.to raise_error(described_class::Unavailable)
    expect(connection.select_value('SHOW statement_timeout')).to eq('250ms')
  end

  it 'rejects a concurrent identical request without waiting' do
    page = described_class.new(domain, nil, {}, 20)
    # Transactional fixtures pin the Active Record connection across threads.
    PG.connect(Status.connection.raw_connection.conninfo_hash.compact) do |peer|
      peer.transaction do
        peer.exec_params('SELECT pg_advisory_xact_lock($1::bigint)', [page.send(:lock_id)])
        expect { page.fetch { nil } }.to raise_error(described_class::Unavailable, 'busy')
        expect(described_class.new(domain, nil, {}, 20, max_id: 12).fetch { nil }).to eq([])
      end
    end
  end
end

RSpec.describe PublicFeed::DomainPage, 'range selection' do
  include_context 'domain page fixtures'

  it 'keeps scanning disjoint ranges for large domains in both directions' do
    stub_const('PublicFeed::DomainPage::AUTHOR_LIMIT', 1)
    Fabricate(:account, domain: domain)
    first = Fabricate(:status, account: other)
    7.times { Fabricate(:status, account: other) }
    posts = Array.new(3) { Fabricate(:status, account: author) }
    7.times { Fabricate(:status, account: other) }
    last = Fabricate(:status, account: other)
    expect_any_instance_of(described_class).not_to receive(:domain_ids)
    expect(page_ids(feed, max: last.id, since: first.id)).to eq(posts.reverse.map(&:id))
    expect(page_ids(feed, min: first.id, max: last.id)).to eq(posts.reverse.map(&:id))
  end

  it 'continues past a partial range with a bounded author lookup on a sparse domain' do
    posts = Array.new(3) { Fabricate(:status, account: author) }
    7.times { Fabricate(:status, account: other) }
    last = Fabricate(:status, account: author)
    expect_any_instance_of(described_class).to receive(:domain_ids).and_call_original
    expect(page_ids).to eq([last.id, posts.last.id, posts[1].id])
  end
end

RSpec.describe PublicFeed::DomainPage, 'initial interval' do
  include_context 'domain page fixtures'

  it 'fills active pages in either direction without a row-count probe' do
    stub_const('PublicFeed::DomainPage::FAST_SPAN', 1 << 40)
    posts = Array.new(6) { Fabricate(:status, account: author) }
    expect_any_instance_of(described_class).not_to receive(:append_records)
    page_ids(feed, max: posts.last.id, since: posts.first.id)
    page_ids(feed, min: posts.first.id, max: posts.last.id)
    page_ids(feed, min: posts[2].id, max: posts[4].id)
  end

  it 'resumes strictly beyond an included edge without skipping sparse IDs' do
    posts = Array.new(6) { Fabricate(:status, account: author) }
    stub_const('PublicFeed::DomainPage::FAST_SPAN', posts[5].id - posts[4].id)
    expect(page_ids).to eq(posts.last(3).reverse.map(&:id))
    stub_const('PublicFeed::DomainPage::FAST_SPAN', posts[2].id - posts[1].id)
    expect(page_ids(feed, min: posts.first.id)).to eq(posts[1..3].reverse.map(&:id))
  end

  it 'restores a minute-valued outer timeout after an empty interval' do
    author
    Status.connection.execute("SET LOCAL statement_timeout = '2min'")
    expect(feed.get(3)).to be_empty
    expect(Status.connection.select_value('SHOW statement_timeout')).to eq('2min')
  end
end

RSpec.describe PublicFeed::DomainPage, 'default probe span' do
  it 'includes the thirty-minute edge in both directions without a refill' do
    author = Fabricate(:account, domain: 'active.example')
    feed = PublicFeed.new(nil, domain: author.domain)
    start_id = 110_000_000_000_000_000
    ids = [0, 16, 30].map { |minutes| start_id + ((minutes * 60 * 1_000) << 16) }
    ids.each { |id| Fabricate(:status, id: id, account: author) }

    expect_any_instance_of(described_class).not_to receive(:append_records)
    expect(feed.get(3, ids.last + 1).map(&:id)).to eq(ids.reverse)
    expect(feed.get(3, nil, nil, ids.first - 1).map(&:id)).to eq(ids.reverse)
  end
end
