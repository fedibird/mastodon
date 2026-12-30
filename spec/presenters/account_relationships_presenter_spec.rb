# frozen_string_literal: true

require 'rails_helper'

RSpec.describe AccountRelationshipsPresenter do
  describe '.initialize' do
    before do
      # Supply the persisted format the presenter actually reads. The old
      # per-map Account methods were superseded by one aggregate query.
      maps = %i(following followed_by blocking muting requested domain_blocking).index_with { default_map.dup }
      Rails.cache.write("relationship:#{current_account_id}:#{account_ids.first}", maps.merge(notifying_reblogs: {}))
    end

    let(:presenter)          { AccountRelationshipsPresenter.new(account_ids, current_account_id, **options) }
    let(:current_account_id) { Fabricate(:account).id }
    let(:account_ids)        { [Fabricate(:account).id] }
    let(:extra_id)           { Fabricate(:account).id }
    let(:default_map)        { { account_ids.first => true } }

    context 'options are not set' do
      let(:options) { {} }

      it 'sets default maps' do
        expect(presenter.following).to       eq default_map
        expect(presenter.followed_by).to     eq default_map
        expect(presenter.blocking).to        eq default_map
        expect(presenter.muting).to          eq default_map
        expect(presenter.requested).to       eq default_map
        expect(presenter.domain_blocking).to eq default_map
      end
    end

    context 'options[:following_map] is set' do
      let(:options) { { following_map: { extra_id => true } } }

      it 'sets @following merged with default_map and options[:following_map]' do
        expect(presenter.following).to eq default_map.merge(options[:following_map])
      end
    end

    context 'options[:followed_by_map] is set' do
      let(:options) { { followed_by_map: { extra_id => true } } }

      it 'sets @followed_by merged with default_map and options[:followed_by_map]' do
        expect(presenter.followed_by).to eq default_map.merge(options[:followed_by_map])
      end
    end

    context 'options[:blocking_map] is set' do
      let(:options) { { blocking_map: { extra_id => true } } }

      it 'sets @blocking merged with default_map and options[:blocking_map]' do
        expect(presenter.blocking).to eq default_map.merge(options[:blocking_map])
      end
    end

    context 'options[:muting_map] is set' do
      let(:options) { { muting_map: { extra_id => true } } }

      it 'sets @muting merged with default_map and options[:muting_map]' do
        expect(presenter.muting).to eq default_map.merge(options[:muting_map])
      end
    end

    context 'options[:requested_map] is set' do
      let(:options) { { requested_map: { extra_id => true } } }

      it 'sets @requested merged with default_map and options[:requested_map]' do
        expect(presenter.requested).to eq default_map.merge(options[:requested_map])
      end
    end

    context 'options[:domain_blocking_map] is set' do
      let(:options) { { domain_blocking_map: { extra_id => true } } }

      it 'sets @domain_blocking merged with default_map and options[:domain_blocking_map]' do
        expect(presenter.domain_blocking).to eq default_map.merge(options[:domain_blocking_map])
      end
    end
  end

  describe 'uncached id query' do
    let(:viewer) { Fabricate(:account) }
    let(:target) { Fabricate(:account) }

    before do
      Rails.cache.clear
      Fabricate(:follow, account: viewer, target_account: target)
    end

    def relationship_statements
      statements = []
      callback = lambda do |*, payload|
        sql = payload[:sql].to_s
        statements << sql if sql.include?('followings as')
      end
      ActiveSupport::Notifications.subscribed(callback, 'sql.active_record') { yield }
      statements
    end

    it 'reads a cold id from the database and a fully cached id from the relationship cache' do
      cold = nil
      cold_sql = relationship_statements { cold = described_class.new([target.id], viewer.id) }
      warm = nil
      warm_sql = relationship_statements { warm = described_class.new([target.id], viewer.id) }

      expect(cold_sql.size).to eq(1)
      expect(warm_sql).to be_empty
      expect(cold.following[target.id]).to be(true)
      expect(warm.following[target.id]).to be(true)
      expect(warm.blocking[target.id]).to be_nil
    end

    it 'queries only the uncached id when another id is already cached' do
      other = Fabricate(:account)
      described_class.new([target.id], viewer.id)

      mixed = nil
      mixed_sql = relationship_statements { mixed = described_class.new([target.id, other.id], viewer.id) }

      expect(mixed_sql.size).to eq(1)
      expect(mixed.following[target.id]).to be(true)
      expect(mixed.following[other.id]).to be_nil
    end

    it 'lets an option override a cached value' do
      described_class.new([target.id], viewer.id)

      overridden = described_class.new([target.id], viewer.id, following_map: { target.id => false })

      expect(overridden.following[target.id]).to be(false)
    end

    it 'reads the database again after the relationship cache is invalidated' do
      described_class.new([target.id], viewer.id)
      expect(Rails.cache.read("relationship:#{viewer.id}:#{target.id}")).to be_a(Hash)
      Fabricate(:mute, account: viewer, target_account: target)

      refreshed = nil
      refreshed_sql = relationship_statements { refreshed = described_class.new([target.id], viewer.id) }

      expect(refreshed_sql.size).to eq(1)
      expect(refreshed.following[target.id]).to be(true)
      expect(refreshed.muting[target.id]).to be(true)
    end
  end
end
