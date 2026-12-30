# frozen_string_literal: true

require 'rails_helper'

# Check the wire document, not a synthetic JSON-LD hash. These tests exercise
# outgoing serialization and standalone cryptographic verification, not the
# permission to admit or forward a relayed activity.
RSpec.describe 'ActivityPub outgoing RDF contract', type: :service do
  include JsonLdHelper

  let(:author) { Fabricate(:account, user: Fabricate(:user)) }
  let(:peer) do
    Fabricate(:account, username: 'rdf_peer', domain: 'rdf.example',
                        protocol: :activitypub, uri: 'https://rdf.example/users/peer',
                        inbox_url: 'https://rdf.example/inbox')
  end
  let(:status) { Fabricate(:status, account: author, visibility: :public, language: 'ja', text: 'Hello') }
  let(:remote_status) { Fabricate(:status, account: peer, uri: 'https://rdf.example/notes/1', visibility: :public) }
  let(:tag_manager) { ActivityPub::TagManager.instance }

  def wire_payload(record, serializer, **options)
    JSON.parse(ActiveModelSerializers::SerializableResource.new(
      record, serializer: serializer, adapter: ActivityPub::Adapter, **options
    ).to_json)
  end

  def expect_valid_rdf(payload, type)
    expect(payload.fetch('type')).to eq(type)
    expect(canonicalize(payload)).to be_present
  end

  def expect_valid_signature(payload, signer = author)
    # Resolve only the known test key. Do not bypass RDF conversion, signature
    # verification, or the production relay admission checks.
    allow(tag_manager).to receive(:uri_to_resource).and_call_original
    allow(tag_manager).to receive(:uri_to_resource)
      .with("#{tag_manager.uri_for(signer)}#main-key", Account).and_return(signer)
    expect(ActivityPub::FetchRemoteKeyService).not_to receive(:new)

    signed = ActivityPub::LinkedDataSignature.new(payload).sign!(signer)
    expect(signed.dig('signature', 'signatureValue')).to be_present
    expect(ActivityPub::LinkedDataSignature.new(signed).verify_account!).to eq(signer)
  end

  it 'serializes a Note with a language map' do
    payload = wire_payload(status, ActivityPub::NoteSerializer)
    expect_valid_rdf(payload, 'Note')
    expect(payload.fetch('contentMap')).to have_key('ja')
  end

  it 'signs a public Create' do
    payload = wire_payload(ActivityPub::ActivityPresenter.from_status(status), ActivityPub::ActivitySerializer)
    expect_valid_rdf(payload, 'Create')
    expect(payload.dig('object', 'id')).to eq(tag_manager.uri_for(status))
    expect(payload.fetch('to')).to include(ActivityPub::TagManager::COLLECTIONS[:public])
    expect_valid_signature(payload)
  end

  it 'signs a quoted Note within Create' do
    quoted = Fabricate(:status, account: author, visibility: :public)
    status.update!(quote_id: quoted.id)
    payload = wire_payload(ActivityPub::ActivityPresenter.from_status(status.reload), ActivityPub::ActivitySerializer)
    expect_valid_rdf(payload, 'Create')
    expect(payload.dig('object', 'quoteUri')).to eq(tag_manager.uri_for(quoted))
    expect(payload.dig('object', '_misskey_quote')).to eq(tag_manager.uri_for(quoted))
    expect_valid_signature(payload)
  end

  it 'signs a Question Create' do
    poll = Fabricate(:poll, account: author)
    question = Fabricate(:status, account: author, visibility: :public, poll: poll)
    payload = wire_payload(ActivityPub::ActivityPresenter.from_status(question), ActivityPub::ActivitySerializer)
    expect_valid_rdf(payload, 'Create')
    expect(payload.dig('object', 'type')).to eq('Question')
    expect_valid_signature(payload)
  end

  it 'signs a poll Update' do
    poll = Fabricate(:poll, account: author)
    question = Fabricate(:status, account: author, visibility: :public, poll: poll)
    payload = wire_payload(question, ActivityPub::UpdatePollSerializer)
    expect_valid_rdf(payload, 'Update')
    expect(payload.dig('object', 'type')).to eq('Question')
    expect_valid_signature(payload)
  end

  context 'with a local boost of a remote status' do
    let(:boost) { Fabricate(:status, account: author, reblog: remote_status, visibility: :public, text: '') }

    it 'signs an Announce with a URI object' do
      payload = wire_payload(ActivityPub::ActivityPresenter.from_status(boost), ActivityPub::ActivitySerializer)
      expect_valid_rdf(payload, 'Announce')
      expect(payload.fetch('object')).to eq(remote_status.uri)
      expect_valid_signature(payload)
    end

    it 'signs an Undo of that Announce' do
      payload = wire_payload(boost, ActivityPub::UndoAnnounceSerializer)
      expect_valid_rdf(payload, 'Undo')
      expect(payload.dig('object', 'type')).to eq('Announce')
      expect(payload.dig('object', 'object')).to eq(remote_status.uri)
      expect_valid_signature(payload)
    end
  end

  it 'serializes a Person actor with its public key' do
    payload = wire_payload(author, ActivityPub::ActorSerializer)
    expect_valid_rdf(payload, 'Person')
    expect(payload.dig('publicKey', 'owner')).to eq(tag_manager.uri_for(author))
  end

  it 'signs a profile Update' do
    payload = wire_payload(author, ActivityPub::UpdateSerializer)
    expect_valid_rdf(payload, 'Update')
    expect(payload.dig('object', 'type')).to eq('Person')
    expect_valid_signature(payload)
  end

  it 'serializes an advertised Group actor' do
    group = Fabricate(:account, username: 'rdf_contract_group', actor_type: 'Group')
    advertisement = ActivityPub::GroupProtocolAdvertisement
    ClimateControl.modify(advertisement::EMIT_ENV => 'true', advertisement::ACTOR_IDS_ENV => group.id.to_s) do
      payload = wire_payload(group, ActivityPub::ActorSerializer)
      expect_valid_rdf(payload, 'Group')
      expect(payload.fetch('fedibirdGroupProtocols')).to eq([advertisement::MENTION_FOLLOW_ANNOUNCE_IRI])
    end
  end

  it 'signs an actor Delete' do
    payload = wire_payload(author, ActivityPub::DeleteActorSerializer)
    expect_valid_rdf(payload, 'Delete')
    expect(payload.fetch('object')).to eq(tag_manager.uri_for(author))
    expect_valid_signature(payload)
  end

  context 'with a favourite' do
    let(:favourite) { Fabricate(:favourite, account: author, status: remote_status) }

    it 'serializes a Like' do
      payload = wire_payload(favourite, ActivityPub::LikeSerializer)
      expect_valid_rdf(payload, 'Like')
      expect(payload.fetch('object')).to eq(remote_status.uri)
    end

    it 'serializes Undo Like' do
      payload = wire_payload(favourite, ActivityPub::UndoLikeSerializer)
      expect_valid_rdf(payload, 'Undo')
      expect(payload.dig('object', 'type')).to eq('Like')
    end
  end

  context 'with a unicode emoji reaction' do
    # Serializer fixture: no reaction service or remote delivery side effects.
    let(:reaction) { EmojiReaction.new(id: 123, account: author, status: remote_status, name: '👍') }

    %w(Like EmojiReact).each do |type|
      it "signs the #{type} representation" do
        payload = wire_payload(reaction, ActivityPub::EmojiReactionSerializer, type: type)
        expect_valid_rdf(payload, type)
        expect(payload.fetch('object')).to eq(remote_status.uri)
        expect(payload.fetch('content')).to eq('👍')
        expect_valid_signature(payload)
      end
    end

    it 'signs Undo emoji reaction' do
      payload = wire_payload(reaction, ActivityPub::UndoEmojiReactionSerializer)
      expect_valid_rdf(payload, 'Undo')
      expect(payload.dig('object', 'content')).to eq('👍')
      expect_valid_signature(payload)
    end
  end

  context 'with a follow' do
    let(:follow) { author.follow!(peer) }

    it 'serializes Follow' do
      payload = wire_payload(follow, ActivityPub::FollowSerializer)
      expect_valid_rdf(payload, 'Follow')
      expect(payload.fetch('object')).to eq(peer.uri)
    end

    it 'serializes Undo Follow' do
      payload = wire_payload(follow, ActivityPub::UndoFollowSerializer)
      expect_valid_rdf(payload, 'Undo')
      expect(payload.dig('object', 'type')).to eq('Follow')
    end
  end

  context 'with an incoming follow request' do
    let(:request) { peer.request_follow!(author, uri: 'https://rdf.example/follows/1') }

    it 'serializes Accept Follow' do
      payload = wire_payload(request, ActivityPub::AcceptFollowSerializer)
      expect_valid_rdf(payload, 'Accept')
      expect(payload.dig('object', 'id')).to eq(request.uri)
    end

    it 'serializes Reject Follow' do
      payload = wire_payload(request, ActivityPub::RejectFollowSerializer)
      expect_valid_rdf(payload, 'Reject')
      expect(payload.dig('object', 'id')).to eq(request.uri)
    end
  end

  context 'with a block' do
    let(:block) { author.block!(peer) }

    it 'serializes Block' do
      payload = wire_payload(block, ActivityPub::BlockSerializer)
      expect_valid_rdf(payload, 'Block')
      expect(payload.fetch('object')).to eq(peer.uri)
    end

    it 'serializes Undo Block' do
      payload = wire_payload(block, ActivityPub::UndoBlockSerializer)
      expect_valid_rdf(payload, 'Undo')
      expect(payload.dig('object', 'type')).to eq('Block')
    end
  end

  it 'serializes Add for a featured status' do
    payload = wire_payload(status, ActivityPub::AddSerializer)
    expect_valid_rdf(payload, 'Add')
    expect(payload.fetch('object')).to eq(tag_manager.uri_for(status))
  end

  it 'serializes Remove for a featured status' do
    payload = wire_payload(status, ActivityPub::RemoveSerializer)
    expect_valid_rdf(payload, 'Remove')
    expect(payload.fetch('object')).to eq(tag_manager.uri_for(status))
  end
end
