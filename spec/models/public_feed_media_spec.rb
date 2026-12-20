# frozen_string_literal: true

require 'rails_helper'

RSpec.describe PublicFeed, type: :model do
  subject(:feed) { described_class.new(nil, only_media: true) }

  it 'excludes null status IDs explicitly on the attachment index' do
    expect(feed.relation.to_sql).to include('"media_attachments"."status_id" IS NOT NULL')
  end

  it 'paginates public posts once per status across multiple attachments' do
    older = Fabricate(:status)
    text = Fabricate(:status)
    newer = Fabricate(:status)
    private_post = Fabricate(:status, visibility: :private)
    [older, newer, newer, private_post].each { |status| attach_remote_test_image(status) }

    expect(feed.get(2).map(&:id)).to eq([newer.id, older.id])
    expect(feed.get(1, newer.id).map(&:id)).to eq([older.id])
    expect(feed.get(1, nil, nil, older.id).map(&:id)).to eq([newer.id])
    expect(described_class.new(nil, without_media: true).get(2).map(&:id)).to eq([text.id])
    expect(described_class.new(nil, only_media: true, without_media: true).get(2)).to be_empty
  end
end
