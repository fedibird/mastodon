# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ActivityPub::Activity::Create, 'remote conversation timeout' do
  let(:sender) { Fabricate(:account, domain: 'remote.example', uri: 'https://remote.example/users/a', followers_url: 'https://remote.example/users/a/followers') }
  let(:follower) { Fabricate(:account) }
  let(:context_uri) { 'https://remote.example/contexts/c' }
  let(:note_uri) { 'https://remote.example/posts/n' }
  let(:parent_uri) { 'https://remote.example/posts/p' }
  let(:note) do
    {
      'type' => 'Note', 'id' => note_uri, 'attributedTo' => sender.uri,
      'content' => 'A public reply', 'inReplyTo' => parent_uri,
      'to' => ['https://www.w3.org/ns/activitystreams#Public'],
      'cc' => [sender.followers_url], 'context' => context_uri, 'conversation' => context_uri,
    }
  end
  let(:activity) do
    {
      '@context' => 'https://www.w3.org/ns/activitystreams', 'id' => "#{note_uri}/activity",
      'type' => 'Create', 'actor' => sender.uri, 'object' => note,
    }
  end

  before do
    # The test suite runs Sidekiq inline. Exercise the follow-up worker
    # separately so the simulated outage cannot run inside the receiver.
    allow(ThreadResolveWorker).to receive(:perform_async)
    allow(ActivityPub::FetchConversationInboxWorker).to receive(:perform_in).and_return('scheduled')
    allow(DistributionWorker).to receive(:perform_async)
    Fabricate(:follow, account: follower, target_account: sender)
    stub_request(:get, context_uri).to_raise(HTTP::TimeoutError.new('Connect timed out after 5 seconds'))
  end

  def receive_note
    ActivityPub::ProcessingWorker.new.perform(sender.id, JSON.generate(activity))
  end

  it 'stores one public reply despite context timeout and queues parent resolution' do
    expect { receive_note }.to change { Status.where(uri: note_uri).count }.by(1)
    status = Status.find_by!(uri: note_uri)
    expect(status.text).to eq 'A public reply'
    expect(status).to be_public_visibility
    expect(status).to be_reply
    expect(status.conversation.uri).to eq context_uri
    expect(status.conversation.inbox_url).to eq('')
    expect(ThreadResolveWorker).to have_received(:perform_async).with(status.id, parent_uri).once
    expect { receive_note }.not_to change(Status, :count)
    expect(a_request(:get, context_uri)).to have_been_made.once
  end

  it 'retries only the inbox lookup and ignores duplicate completions' do
    receive_note
    status = Status.find_by!(uri: note_uri)
    conversation = status.conversation
    expect(ActivityPub::FetchConversationInboxWorker).to have_received(:perform_in).with(1.minute, status.id, conversation.id).once
    inbox = 'https://remote.example/inbox'
    stub_request(:get, context_uri).to_return(body: { id: context_uri, inbox: inbox }.to_json, headers: { 'Content-Type' => 'application/activity+json' })
    2.times { ActivityPub::FetchConversationInboxWorker.new.perform(status.id, conversation.id) }
    expect(conversation.reload.inbox_url).to eq inbox
    expect(a_request(:get, context_uri)).to have_been_made.twice
  end

  it 'does not infer an inbox from a mismatched ID or foreign URL' do
    receive_note
    status = Status.find_by!(uri: note_uri)
    conversation = status.conversation
    [{ id: "#{context_uri}/other", inbox: 'https://remote.example/inbox' },
     { id: context_uri, inbox: 'https://elsewhere.example/inbox' }].each do |document|
      stub_request(:get, context_uri).to_return(body: document.to_json, headers: { 'Content-Type' => 'application/activity+json' })
      ActivityPub::FetchConversationInboxWorker.new.perform(status.id, conversation.id)
      expect(conversation.reload.inbox_url).to eq('')
    end
  end

  it 'does not fetch an inbox for a missing status' do
    receive_note
    status = Status.find_by!(uri: note_uri)
    status.destroy!
    ActivityPub::FetchConversationInboxWorker.new.perform(status.id, status.conversation_id)
    expect(a_request(:get, context_uri)).to have_been_made.once
  end

  it 'uses the original verified inbox if the lookup succeeds' do
    inbox = 'https://remote.example/inbox'
    stub_request(:get, context_uri).to_return(body: { id: context_uri, inbox: inbox }.to_json, headers: { 'Content-Type' => 'application/activity+json' })
    receive_note
    expect(Status.find_by!(uri: note_uri).conversation.inbox_url).to eq inbox
    expect(ActivityPub::FetchConversationInboxWorker).not_to have_received(:perform_in)
  end

  it 'keeps retrying a restricted delivery' do
    note['to'] = [sender.followers_url]
    expect { receive_note }.to raise_error(HTTP::TimeoutError)
    expect(Status.exists?(uri: note_uri)).to be false
  end

  it 'keeps retrying a conversation addressed as a recipient' do
    note['cc'] << context_uri
    expect { receive_note }.to raise_error(HTTP::TimeoutError)
  end

  it 'keeps retrying a cross-origin context' do
    note['context'] = note['conversation'] = 'https://remote.example:8443/contexts/c'
    stub_request(:get, note['context']).to_raise(HTTP::TimeoutError)
    expect { receive_note }.to raise_error(HTTP::TimeoutError)
  end

  it 'keeps retrying a missing primary object' do
    activity['object'] = note_uri
    stub_request(:get, note_uri).to_raise(HTTP::TimeoutError)
    expect { receive_note }.to raise_error(HTTP::TimeoutError)
    expect(Status.exists?(uri: note_uri)).to be false
  end

  it 'rejects an unauthenticated actor before attempting context fetch' do
    activity['actor'] = 'https://elsewhere.example/users/b'
    receive_note
    expect(Status.exists?(uri: note_uri)).to be false
    expect(a_request(:get, context_uri)).not_to have_been_made
  end

  it 'queues distribution once even when quote lookup also fails' do
    note['quoteUri'] = 'https://quotes.example/posts/q'
    allow(ResolveURLService).to receive(:new).and_return(instance_double(ResolveURLService, call: nil))
    2.times { receive_note }
    expect(DistributionWorker).to have_received(:perform_async).with(Status.find_by!(uri: note_uri).id).once
  end

  it 'keeps the status if inbox enrichment times out again' do
    receive_note
    status = Status.find_by!(uri: note_uri)
    expect { ActivityPub::FetchConversationInboxWorker.new.perform(status.id, status.conversation_id) }.to raise_error(HTTP::TimeoutError)
    expect(status.reload.text).to eq 'A public reply'
    expect(status.conversation.inbox_url).to eq('')
  end

  it 'leaves a previously verified conversation inbox intact' do
    inbox = 'https://remote.example/known'
    Conversation.create!(uri: context_uri, inbox_url: inbox)
    receive_note
    expect(Status.find_by!(uri: note_uri).conversation.inbox_url).to eq inbox
    expect(a_request(:get, context_uri)).not_to have_been_made
  end

  it 'restarts an abandoned lookup on a new public reply after the lease' do
    receive_note
    first = Status.find_by!(uri: note_uri)
    conversation = first.conversation
    first.destroy!
    travel 6.minutes do
      # Redis expiry follows server time, independent of the Rails test clock.
      RedisConfiguration.with { |redis| redis.del("activitypub:context-recovery:#{conversation.id}") }
      note['id'] = 'https://remote.example/posts/next'
      receive_note
      second = Status.find_by!(uri: note['id'])
      expect(second.conversation_id).to eq conversation.id
      expect(ActivityPub::FetchConversationInboxWorker).to have_received(:perform_in).with(1.minute, second.id, conversation.id)
    end
  end

  it 'does not enqueue a second lookup during the same outage' do
    receive_note
    note['id'] = 'https://remote.example/posts/second'
    receive_note
    expect(ActivityPub::FetchConversationInboxWorker).to have_received(:perform_in).once
  end

  it 'rolls back the placeholder if saving the status fails' do
    allow(Status).to receive(:create!).and_raise(ActiveRecord::RecordInvalid.new(Status.new))
    receive_note
    expect(Conversation.exists?(uri: context_uri)).to be false
    expect(ActivityPub::FetchConversationInboxWorker).not_to have_received(:perform_in)
  end

  it 'does not treat a pending inbox as verified on a restricted delivery' do
    receive_note
    note['id'] = 'https://remote.example/posts/restricted'
    note['to'] = [sender.followers_url]
    expect { receive_note }.to raise_error(HTTP::TimeoutError)
    expect(Status.exists?(uri: note['id'])).to be false
  end

  it 'distinguishes a verified document without an inbox from a pending lookup' do
    receive_note
    status = Status.find_by!(uri: note_uri)
    stub_request(:get, context_uri).to_return(body: { id: context_uri }.to_json, headers: { 'Content-Type' => 'application/activity+json' })
    ActivityPub::FetchConversationInboxWorker.new.perform(status.id, status.conversation_id)
    expect(status.conversation.inbox_url).to be_nil
  end

  it 'recovers a failed enqueue on duplicate Create without distributing twice' do
    worker = ActivityPub::FetchConversationInboxWorker
    allow(worker).to receive(:perform_in).and_raise('queue unavailable')
    expect { receive_note }.to raise_error(RuntimeError, 'queue unavailable')
    status = Status.find_by!(uri: note_uri)
    allow(worker).to receive(:perform_in).and_return('scheduled')
    expect { receive_note }.not_to change(Status, :count)
    expect(worker).to have_received(:perform_in).twice
    expect(DistributionWorker).to have_received(:perform_async).with(status.id).once
  end

  it 'recovers from the surviving public reply when the first was deleted' do
    receive_note
    first = Status.find_by!(uri: note_uri)
    conversation = first.conversation
    note['id'] = 'https://remote.example/posts/second'
    receive_note
    first.destroy!
    inbox = 'https://remote.example/inbox'
    stub_request(:get, context_uri).to_return(body: { id: context_uri, inbox: inbox }.to_json, headers: { 'Content-Type' => 'application/activity+json' })
    ActivityPub::FetchConversationInboxWorker.new.perform(first.id, conversation.id)
    expect(conversation.reload.inbox_url).to eq inbox
  end

  it 'retries temporary HTTP failures but keeps the post on a permanent error' do
    receive_note
    status = Status.find_by!(uri: note_uri)
    worker = ActivityPub::FetchConversationInboxWorker.new
    [429, 503].each do |code|
      stub_request(:get, context_uri).to_return(status: code)
      expect { worker.perform(status.id, status.conversation_id) }.to raise_error(Mastodon::UnexpectedResponseError)
    end
    stub_request(:get, context_uri).to_return(status: 404)
    worker.perform(status.id, status.conversation_id)
    expect(status.conversation.inbox_url).to eq('')
  end

  it 'rechecks older eligible posts beyond a page of unrelated origins' do
    receive_note
    status = Status.find_by!(uri: note_uri)
    conversation = status.conversation
    foreign = Fabricate(:account, domain: 'other.example', uri: 'https://other.example/users/a')
    replies = 16.times.map do |i|
      Fabricate(:status, account: foreign, conversation: conversation, uri: "https://other.example/post/#{i}", visibility: :public)
    end
    worker = ActivityPub::FetchConversationInboxWorker
    worker.new.perform(nil, conversation.id)
    cursor = replies.map(&:id).min
    expect(worker).to have_received(:perform_in).with(5.seconds, nil, conversation.id, cursor).once
    expect(a_request(:get, context_uri)).to have_been_made.once
    inbox = 'https://remote.example/inbox'
    stub_request(:get, context_uri).to_return(body: { id: context_uri, inbox: inbox }.to_json, headers: { 'Content-Type' => 'application/activity+json' })
    worker.new.perform(nil, conversation.id, cursor)
    expect(conversation.reload.inbox_url).to eq(inbox)
  end
end
