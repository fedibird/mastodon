# frozen_string_literal: true

require 'rails_helper'

RSpec.describe FeedManager do
  describe 'author follow lookup' do
    it 'loads follow membership and language preferences together, including unrestricted follows' do
      viewer = Fabricate(:user).account
      authors = Array.new(4) { Fabricate(:account) }
      viewer.follow!(authors[0], languages: nil)
      viewer.follow!(authors[1], languages: [])
      viewer.follow!(authors[2], languages: %w(en ja))
      statuses = authors.map { |author| Fabricate(:status, account: author) }
      statuses << Fabricate(:status, account: authors[0])
      reads = 0
      count_reads = lambda do |*, payload|
        reads += 1 if payload[:sql].match?(/\bFROM\s+"follows"/i)
      end

      data = ActiveSupport::Notifications.subscribed(count_reads, 'sql.active_record') do
        described_class.instance.send(:build_crutches, viewer.id, statuses)
      end

      expect(reads).to eq(1)
      expect(data[:following]).to eq(authors.first(3).map(&:id).index_with(true))
      expect(data[:languages]).to eq(Follow.where(account_id: viewer.id, target_account_id: authors.map(&:id)).pluck(:target_account_id, :languages).to_h)
      expect(data[:languages][authors[2].id]).to contain_exactly('en', 'ja')
      expect(data[:following]).not_to have_key(authors.last.id)
    end
  end
end
