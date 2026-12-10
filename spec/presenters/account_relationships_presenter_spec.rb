# frozen_string_literal: true

require 'rails_helper'

RSpec.describe AccountRelationshipsPresenter do
  describe '.initialize' do
    let(:presenter)          { AccountRelationshipsPresenter.new(account_ids, current_account_id, **options) }
    let(:current_account_id) { Fabricate(:account).id }
    let(:account_ids)        { [Fabricate(:account).id] }

    context 'options are not set' do
      let(:options) { {} }

      it 'leaves relationship maps empty when nothing is stored' do
        expect(presenter.following).to eq({})
        expect(presenter.followed_by).to eq({})
        expect(presenter.blocking).to eq({})
        expect(presenter.muting).to eq({})
        expect(presenter.requested).to eq({})
        expect(presenter.domain_blocking).to eq({})
      end
    end

    context 'options[:following_map] is set' do
      let(:options) { { following_map: { 2 => true } } }

      it 'merges options[:following_map]' do
        expect(presenter.following).to eq(options[:following_map])
      end
    end

    context 'options[:followed_by_map] is set' do
      let(:options) { { followed_by_map: { 3 => true } } }

      it 'merges options[:followed_by_map]' do
        expect(presenter.followed_by).to eq(options[:followed_by_map])
      end
    end

    context 'options[:blocking_map] is set' do
      let(:options) { { blocking_map: { 4 => true } } }

      it 'merges options[:blocking_map]' do
        expect(presenter.blocking).to eq(options[:blocking_map])
      end
    end

    context 'options[:muting_map] is set' do
      let(:options) { { muting_map: { 5 => true } } }

      it 'merges options[:muting_map]' do
        expect(presenter.muting).to eq(options[:muting_map])
      end
    end

    context 'options[:requested_map] is set' do
      let(:options) { { requested_map: { 6 => true } } }

      it 'merges options[:requested_map]' do
        expect(presenter.requested).to eq(options[:requested_map])
      end
    end

    context 'options[:domain_blocking_map] is set' do
      let(:options) { { domain_blocking_map: { 7 => true } } }

      it 'merges options[:domain_blocking_map]' do
        expect(presenter.domain_blocking).to eq(options[:domain_blocking_map])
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
