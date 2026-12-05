# frozen_string_literal: true

require 'rails_helper'

RSpec.describe REST::CompactStatusesSerializer do
  def preloaded(ids)
    records = Status.where(id: ids).index_by(&:id)
    Status.preload_cacheable_associations(records.values)
    ids.map { |id| records[id] }
  end

  def render_compact(records, user)
    JSON.parse(
      ActiveModelSerializers::SerializableResource.new(
        CompactStatusesPresenter.new(statuses: records),
        serializer: described_class,
        adapter: :attributes,
        scope: user,
        scope_name: :current_user
      ).to_json
    )
  end

  # Cached query-cache hits are included. The low-overlap refetch was one of those.
  def statements_during
    captured = []
    callback = lambda do |*, payload|
      sql = payload[:sql].to_s
      next if payload[:name] == 'SCHEMA'
      next if sql.match?(/\A(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE SAVEPOINT|RELEASE)\b/i)

      captured << { 'sql' => sql, 'cached' => payload[:cached] || payload[:name] == 'CACHE' }
    end
    ActiveSupport::Notifications.subscribed(callback, 'sql.active_record') { yield }
    captured
  end

  def sql_of(statements)
    statements.map { |statement| statement.fetch('sql') }
  end

  def nested_status(record, user)
    JSON.parse(
      ActiveModelSerializers::SerializableResource.new(
        record,
        serializer: REST::StatusSerializer,
        adapter: :attributes,
        relationships: StatusRelationshipsPresenter.new([record], user&.account_id),
        account_relationships: AccountRelationshipsPresenter.new([], user&.account_id),
        scope: user,
        scope_name: :current_user
      ).to_json
    )
  end

  describe 'request-local records' do
    let(:viewer) { Fabricate(:user) }
    let(:author_a) { Fabricate(:account, username: 'authora') }
    let(:author_b) { Fabricate(:account, username: 'authorb') }
    let(:author_c) { Fabricate(:account, username: 'authorc') }

    before { Rails.cache.clear }

    it 'reuses preloaded accounts and keeps relationship state, visibility, and repeated authors' do
      first = Fabricate(:status, account: author_a, text: 'alpha visible', visibility: :public)
      second = Fabricate(:status, account: author_a, text: 'alpha again', visibility: :private)
      third = Fabricate(:status, account: author_b, text: 'beta', visibility: :unlisted)
      Fabricate(:follow, account: viewer.account, target_account: author_a)
      Fabricate(:favourite, account: viewer.account, status: first)
      page = preloaded([first.id, second.id, third.id])

      sql = statements_during { @json = render_compact(page, viewer) }
      text = sql_of(sql)

      expect(text.grep(/FROM "accounts"/)).to be_empty
      expect(text.grep(/FROM "users"/)).to be_empty
      expect(text.grep(/FROM "account_stats"/)).to be_empty
      expect(sql.count { |statement| statement.fetch('cached') && statement.fetch('sql').include?('FROM "accounts"') }).to eq(0)
      expect(text.count { |statement| statement.include?('followings as') }).to eq(1)

      statuses = @json.fetch('statuses')
      expect(statuses.map { |row| row.fetch('id') }).to eq([first.id, second.id, third.id].map(&:to_s))
      expect(statuses.map { |row| row.fetch('visibility') }).to eq(%w(public private unlisted))
      expect(statuses.map { |row| row.fetch('account') }.uniq).to eq([author_a.id, author_b.id].map(&:to_s))
      expect(statuses.first.fetch('content')).to include('alpha visible')
      expect(statuses.first.fetch('favourited')).to be(true)
      expect(statuses.second.fetch('favourited')).to be(false)
      expect(statuses.first.fetch('reblog')).to be_nil

      expect(@json.fetch('referenced_statuses')).to eq([])
      expect(@json.fetch('accounts').map { |row| row.fetch('id') }).to eq([author_a.id, author_b.id].sort.map(&:to_s))
      relationships = @json.fetch('relationships')
      expect(relationships.map { |row| row.fetch('id') }).to eq(@json.fetch('accounts').map { |row| row.fetch('id') })
      followed = relationships.find { |row| row.fetch('id') == author_a.id.to_s }
      other = relationships.find { |row| row.fetch('id') == author_b.id.to_s }
      expect(followed.fetch('following')).to be(true)
      expect(other.fetch('following')).to be(false)
      expect(followed.fetch('blocking')).to be(false)
      expect(followed.fetch('account_subscribing')).to eq({})

      nested = nested_status(page.first, viewer)
      expect(statuses.first.fetch('content')).to eq(nested.fetch('content'))
      expect(statuses.first.fetch('spoiler_text')).to eq(nested.fetch('spoiler_text'))
      expect(statuses.first.fetch('favourited')).to eq(nested.fetch('favourited'))
    end

    it 'does not repeat the relationship aggregate once every id is cached' do
      status = Fabricate(:status, account: author_a, text: 'cached rel')
      page = preloaded([status.id])
      render_compact(page, viewer)

      sql = statements_during { render_compact(page, viewer) }
      text = sql_of(sql)

      expect(text.join).not_to include('followings as')
      expect(text.grep(/FROM "users"/)).to be_empty
      expect(text.grep(/FROM "account_stats"/)).to be_empty
      expect(text.grep(/FROM "accounts"/)).to be_empty
    end

    it 'keeps one row for an in-page quote, an outside quote, a boost, and a second-hop quote' do
      outside = Fabricate(:status, account: author_c, text: 'outside target', visibility: :public)
      quoted = Fabricate(:status, account: author_b, text: 'quoted in page', visibility: :public)
      quoter = Fabricate(:status, account: author_a, text: 'quotes both', visibility: :public, quote: quoted)
      outer = Fabricate(:status, account: author_c, text: 'second hop', visibility: :public)
      middle = Fabricate(:status, account: author_b, text: 'middle hop', visibility: :public, quote: outer)
      hopper = Fabricate(:status, account: author_a, text: 'hops', visibility: :public, quote: middle)
      original = Fabricate(:status, account: author_b, text: 'boosted', visibility: :public, quote: outside)
      boost = Fabricate(:status, account: author_a, text: '', visibility: :public, reblog: original)
      page = preloaded([quoter.id, quoted.id, hopper.id, boost.id])

      @json = render_compact(page, viewer)

      rows = @json.fetch('statuses').index_by { |row| row.fetch('id') }
      expect(rows[quoter.id.to_s].fetch('quote')).to eq(quoted.id.to_s)
      expect(rows[quoter.id.to_s].fetch('quote_id')).to eq(quoted.id.to_s)
      expect(rows[quoted.id.to_s].fetch('account')).to eq(author_b.id.to_s)
      expect(rows[hopper.id.to_s].fetch('quote')).to eq(middle.id.to_s)
      expect(rows[boost.id.to_s].fetch('reblog')).to eq(original.id.to_s)
      expect(rows[boost.id.to_s].fetch('account')).to eq(author_a.id.to_s)

      referenced = @json.fetch('referenced_statuses')
      expect(referenced.map { |row| row.fetch('id') }).to eq([middle.id, original.id, outside.id].sort.reverse.map(&:to_s))
      expect(referenced.map { |row| row.fetch('id') }).not_to include(outer.id.to_s)
      middle_row = referenced.find { |row| row.fetch('id') == middle.id.to_s }
      expect(middle_row.fetch('quote')).to eq(outer.id.to_s)
      expect(middle_row.fetch('quote_id')).to eq(outer.id.to_s)
      expect(middle_row.fetch('visibility')).to eq('public')
      outside_row = referenced.find { |row| row.fetch('id') == outside.id.to_s }
      expect(outside_row.fetch('content')).to include('outside target')
      expect(outside_row.fetch('account')).to eq(author_c.id.to_s)

      account_ids = @json.fetch('accounts').map { |row| row.fetch('id') }
      expect(account_ids).to eq([author_a.id, author_b.id, author_c.id].sort.map(&:to_s))
      expect(@json.fetch('relationships').map { |row| row.fetch('id') }).to eq(account_ids)
    end

    it 'omits a discarded quote without dropping the quote id' do
      target = Fabricate(:status, account: author_b, text: 'gone', visibility: :public)
      quoter = Fabricate(:status, account: author_a, text: 'stale quote', visibility: :public, quote: target)
      target.discard
      page = preloaded([quoter.id])

      json = render_compact(page, viewer)
      row = json.fetch('statuses').first

      expect(row.fetch('quote')).to be_nil
      expect(row).not_to have_key('quote_id')
      expect(json.fetch('referenced_statuses')).to eq([])
      expect(json.fetch('accounts').map { |account| account.fetch('id') }).to eq([author_a.id.to_s])
    end

    it 'returns an empty contract for an anonymous viewer and for no rows' do
      status = Fabricate(:status, account: author_a, text: 'public row', visibility: :public)
      anonymous = render_compact(preloaded([status.id]), nil)
      empty = render_compact([], nil)

      expect(anonymous.fetch('relationships')).to eq([])
      expect(anonymous.fetch('statuses').first.fetch('account')).to eq(author_a.id.to_s)
      expect(anonymous.fetch('statuses').first).not_to have_key('favourited')
      expect(empty).to eq('statuses' => [], 'referenced_statuses' => [], 'accounts' => [], 'relationships' => [])
    end
  end

  describe 'account payloads' do
    def account_contract(account, user)
      JSON.parse(
        REST::AccountSerializer.new(account, root: false, scope: user, scope_name: :current_user).to_json
      )
    end

    def relationship_contract(account, user, presenter)
      JSON.parse(
        REST::RelationshipSerializer.new(
          account,
          root: false,
          relationships: presenter,
          scope: user,
          scope_name: :current_user
        ).to_json
      )
    end

    it 'matches AccountSerializer for a local user, a remote account, and a userless group' do
      local_user = Fabricate(:user, account: Fabricate(:account, username: 'localauthor'))
      local_user.settings['noindex'] = true
      local_user.settings['hide_statuses_count'] = true
      local_user.settings['hide_followers_count'] = true
      shown = UserRole.create!(name: 'Visible helper', permissions_as_keys: %w(manage_reports), highlighted: true, color: '#336699')
      local_user.update_columns(role_id: shown.id)
      remote = Fabricate(:account, username: 'remoteauthor', domain: 'remote.example', uri: 'https://remote.example/users/remoteauthor')
      group = Fabricate(:account, username: 'plainuserless', actor_type: 'Group')
      viewer = Fabricate(:user)
      [local_user.account, remote, group].each do |account|
        Fabricate(:status, account: account, text: "post by #{account.username}", visibility: :public)
      end
      page = preloaded(Status.where(account_id: [local_user.account_id, remote.id, group.id]).pluck(:id))

      json = render_compact(page, viewer)
      accounts = json.fetch('accounts').index_by { |row| row.fetch('id') }

      [local_user.account, remote, group].each do |account|
        expect(accounts.fetch(account.id.to_s)).to eq(account_contract(Account.find(account.id), viewer))
      end
      local_row = accounts.fetch(local_user.account_id.to_s)
      expect(local_row.fetch('noindex')).to be(true)
      expect(local_row.fetch('roles')).to eq([{ 'id' => shown.id.to_s, 'name' => 'Visible helper', 'color' => '#336699' }])
      expect(local_row.fetch('statuses_count')).to eq(0)
      expect(local_row.fetch('followers_count')).to eq(0)
      expect(accounts.fetch(group.id.to_s).fetch('roles')).to eq([])
      expect(accounts.fetch(remote.id.to_s)).not_to have_key('noindex')
      expect(accounts.fetch(remote.id.to_s)).not_to have_key('roles')
    end

    it 'matches RelationshipSerializer for follow, block, mute, and subscribe' do
      viewer = Fabricate(:user)
      followed = Fabricate(:account, username: 'followedacct')
      blocked = Fabricate(:account, username: 'blockedacct')
      muted = Fabricate(:account, username: 'mutedacct')
      Fabricate(:follow, account: viewer.account, target_account: followed)
      Fabricate(:block, account: viewer.account, target_account: blocked)
      Fabricate(:mute, account: viewer.account, target_account: muted)
      AccountSubscribe.create!(account: viewer.account, target_account: followed, show_reblogs: true)
      [followed, blocked, muted].each do |account|
        Fabricate(:status, account: account, text: 'visible', visibility: :public)
      end
      ids = [followed.id, blocked.id, muted.id]
      page = preloaded(Status.where(account_id: ids).pluck(:id))
      Rails.cache.clear
      expected = AccountRelationshipsPresenter.new(ids, viewer.account_id)
      expected_rows = [followed, blocked, muted].map { |account| relationship_contract(account, viewer, expected) }
      Rails.cache.clear

      json = render_compact(page, viewer)
      actual = json.fetch('relationships').index_by { |row| row.fetch('id') }

      expected_rows.each do |row|
        expect(actual.fetch(row.fetch('id'))).to eq(row)
      end
      expect(actual.fetch(followed.id.to_s).fetch('following')).to be(true)
      expect(actual.fetch(blocked.id.to_s).fetch('blocking')).to be(true)
      expect(actual.fetch(muted.id.to_s).fetch('muting')).to be(true)
      expect(actual.fetch(followed.id.to_s).fetch('account_subscribing')).to be_a(Hash)
      expect(actual.fetch(followed.id.to_s).fetch('account_subscribing')).not_to eq({})
    end
  end
end
