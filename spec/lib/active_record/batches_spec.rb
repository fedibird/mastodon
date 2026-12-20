# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ActiveRecord::Batches do
  let(:account) { Fabricate(:account) }
  let(:followers) { Fabricate.times(3, :account).sort_by(&:id) }

  it 'walks the joined scope by account ID in either direction across batch boundaries' do
    followers.reverse_each { |follower| follower.follow!(account) }
    scope = account.followers.reorder('follows.id ASC')

    ascending = []
    scope.pluck_each(:username, batch_limit: 2) { |name| ascending << name }
    expect(ascending).to eq(followers.map(&:username))

    descending = []
    scope.pluck_each(:id, :username, batch_limit: 1, order: :desc) { |row| descending << row }
    expect(descending).to eq(followers.reverse.map { |follower| [follower.id, follower.username] })

    uppercase = []
    scope.pluck_each(:id, batch_limit: 2, order: 'DESC') { |id| uppercase << id }
    expect(uppercase).to eq(followers.reverse.map(&:id))
  end

  it 'computes the synchronization digest for each side of a follow' do
    remote = Fabricate(:account, domain: 'example.org', uri: 'https://example.org/users/alice')
    remote.follow!(account)
    account.follow!(remote)

    expect(account.remote_followers_hash('https://example.org/inbox')).to eq(Digest::SHA256.hexdigest(remote.uri))
    expect(remote.local_followers_hash).to eq(Digest::SHA256.hexdigest(ActivityPub::TagManager.instance.uri_for(account)))
  end
end
