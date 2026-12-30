# frozen_string_literal: true

require 'rails_helper'

# Exercise optional extension fields through the real wire serializers. The
# key lookup stub is only for the test fixture; relay admission is not enabled.
RSpec.describe 'ActivityPub outgoing RDF extension contract', type: :service do
  include JsonLdHelper

  let(:author) { Fabricate(:account, user: Fabricate(:user)) }
  let(:peer) do
    Fabricate(:account, username: 'rdf_extension_peer', domain: 'rdf.example',
                        protocol: :activitypub, uri: 'https://rdf.example/users/peer',
                        inbox_url: 'https://rdf.example/inbox')
  end
  let(:remote_status) { Fabricate(:status, account: peer, uri: 'https://rdf.example/notes/2', visibility: :public) }
  let(:tag_manager) { ActivityPub::TagManager.instance }
  let(:emoji) do
    Fabricate(:custom_emoji, shortcode: 'rdfcat', category: Fabricate(:custom_emoji_category, name: 'Animals'),
                            alternate_name: 'Cat', ruby: 'ねこ', copy_permission: :allow,
                            aliases: %w(cat neko), license: 'CC BY 4.0', creator: 'Example Artist',
                            description: 'A cat', copyright_notice: 'Example copyright', credit_text: 'Example credit',
                            usage_info: 'Use with credit', related_links: ['https://rdf.example/credits'],
                            is_based_on: 'https://rdf.example/source', sensitive: true,
                            meta: { 'misskey_license' => 'Example license text' })
  end
  let(:emoji_status) do
    emoji
    Fabricate(:status, account: author, visibility: :public, text: 'Hello :rdfcat:', language: 'ja')
  end

  def wire_payload(record, serializer, **options)
    JSON.parse(ActiveModelSerializers::SerializableResource.new(
      record, serializer: serializer, adapter: ActivityPub::Adapter, **options
    ).to_json)
  end

  def create_payload(status, **options)
    wire_payload(ActivityPub::ActivityPresenter.from_status(status), ActivityPub::ActivitySerializer, **options)
  end

  def expect_safe_rdf(payload)
    expect(canonicalize(payload)).to be_present
  end

  def expect_signature(payload, signer = author)
    expect_safe_rdf(payload)
    allow(tag_manager).to receive(:uri_to_resource).and_call_original
    allow(tag_manager).to receive(:uri_to_resource)
      .with("#{tag_manager.uri_for(signer)}#main-key", Account).and_return(signer)
    expect(ActivityPub::FetchRemoteKeyService).not_to receive(:new)

    signed = ActivityPub::LinkedDataSignature.new(payload).sign!(signer)
    expect(signed.dig('signature', 'creator')).to eq("#{tag_manager.uri_for(signer)}#main-key")
    expect(signed.dig('signature', 'signatureValue')).to be_present
    expect(ActivityPub::LinkedDataSignature.new(signed).verify_account!).to eq(signer)
  end

  def emoji_tag(node)
    node.fetch('tag').find { |tag| tag['type'] == 'Emoji' && tag['name'] == ':rdfcat:' }
  end

  def expect_scoped_creator(payload, tag)
    expect(tag).to be_present
    expect(tag.fetch('creator')).to eq('Example Artist')
    expect(tag.fetch('@context')).to include('creator' => 'schema:creator')
    expect(Array(payload.fetch('@context')).grep(Hash).any? { |ctx| ctx['creator'] == 'schema:creator' }).to be(false)
  end

  it 'serializes a standalone Emoji with all populated extension metadata' do
    emoji.category
    payload = wire_payload(emoji, ActivityPub::EmojiSerializer)
    expect(payload).to include(
      'type' => 'Emoji', 'name' => ':rdfcat:', 'category' => 'Animals',
      'alternateName' => 'Cat', 'ruby' => 'ねこ', 'creator' => 'Example Artist',
      'license' => 'https://creativecommons.org/licenses/by/4.0/', 'description' => 'A cat', 'sensitive' => true,
      'keywords' => %w(cat neko), 'relatedLinks' => ['https://rdf.example/credits'],
      'usageInfo' => 'Use with credit', 'copyrightNotice' => 'Example copyright',
      'creditText' => 'Example credit', 'isBasedOn' => 'https://rdf.example/source',
      'copyPermission' => 'allow'
    )
    expect(payload.dig('_misskey_license', 'freeText')).to eq('Example license text')
    expect_safe_rdf(payload)
  end

  it 'signs a Create containing an Emoji with a scoped creator term' do
    payload = create_payload(emoji_status)
    expect_scoped_creator(payload, emoji_tag(payload.fetch('object')))
    expect_signature(payload)
  end

  it 'signs a profile Update containing that Emoji' do
    emoji
    author.update!(display_name: 'Example :rdfcat:')
    payload = wire_payload(author.reload, ActivityPub::UpdateSerializer)
    expect_scoped_creator(payload, emoji_tag(payload.fetch('object')))
    expect_signature(payload)
  end

  it 'signs a Group profile Update with an Emoji and an advertised protocol' do
    emoji
    group = Fabricate(:account, username: 'rdf_extension_group', actor_type: 'Group', display_name: 'Group :rdfcat:')
    advertisement = ActivityPub::GroupProtocolAdvertisement
    ClimateControl.modify(advertisement::EMIT_ENV => 'true', advertisement::ACTOR_IDS_ENV => group.id.to_s) do
      payload = wire_payload(group, ActivityPub::UpdateSerializer)
      expect(payload.dig('object', 'fedibirdGroupProtocols')).to eq([advertisement::MENTION_FOLLOW_ANNOUNCE_IRI])
      expect_scoped_creator(payload, emoji_tag(payload.fetch('object')))
      expect_signature(payload, group)
    end
  end

  context 'with a custom emoji reaction' do
    let(:reaction) { EmojiReaction.new(id: 124, account: author, status: remote_status, custom_emoji: emoji, name: emoji.shortcode) }

    %w(Like EmojiReact).each do |type|
      it "signs the #{type} representation with metadata" do
        payload = wire_payload(reaction, ActivityPub::EmojiReactionSerializer, type: type)
        expect(payload.fetch('type')).to eq(type)
        expect_scoped_creator(payload, emoji_tag(payload))
        expect_signature(payload)
      end
    end

    it 'signs Undo with metadata on the nested Emoji' do
      payload = wire_payload(reaction, ActivityPub::UndoEmojiReactionSerializer)
      expect(payload.fetch('type')).to eq('Undo')
      expect_scoped_creator(payload, emoji_tag(payload.fetch('object')))
      expect_signature(payload)
    end
  end

  it 'signs a Create with an image, focus, hashes, and ALT text' do
    media = Fabricate(:media_attachment, account: author, status: emoji_status, description: '画像の説明')
    media.update!(focus: '0.25,-0.5', blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj', thumbhash: 'ExampleThumbhash')
    payload = create_payload(emoji_status.reload)
    attachment = payload.fetch('object').fetch('attachment').first
    expect(attachment).to include('type' => 'Document', 'name' => '画像の説明',
                                  'focalPoint' => [0.25, -0.5], 'blurhash' => media.blurhash,
                                  'thumbhash' => media.thumbhash)
    expect(attachment.fetch('width')).to be_positive
    expect(attachment.fetch('height')).to be_positive
    expect_scoped_creator(payload, emoji_tag(payload.fetch('object')))
    expect_signature(payload)
  end

  it 'signs a Create combining expiry, a quote, references, and an Emoji' do
    quote = Fabricate(:status, account: author, visibility: :public, text: 'Quote')
    expiry = 2.days.from_now.change(usec: 0)
    emoji_status.update!(quote_id: quote.id)
    emoji_status.create_status_expire!(expires_at: expiry, action: :mark)
    emoji_status.reference_relationships.create!(target_status: remote_status)
    payload = create_payload(emoji_status.reload)
    note = payload.fetch('object')
    expect(payload.fetch('expiry')).to eq(expiry.iso8601)
    expect(note.fetch('expiry')).to eq(expiry.iso8601)
    expect(note.fetch('quoteUri')).to eq(tag_manager.uri_for(quote))
    expect(note.dig('references', 'first', 'items')).to include(remote_status.uri)
    expect_scoped_creator(payload, emoji_tag(note))
    expect_signature(payload)
  end

  [['https://rdf.example/app', 'https://rdf.example/app'], ['./', nil]].each do |website, expected|
    it "signs a Create with generator website #{website.inspect}" do
      application = Fabricate(:application)
      application.update_columns(website: website)
      author.user.settings.show_application = true
      emoji_status.update!(application: application)
      payload = create_payload(emoji_status.reload)
      generator = payload.fetch('object').fetch('generator')
      expect(generator).to include('type' => 'Application', 'name' => application.name, 'url' => expected)
      expect_signature(payload)
    end
  end

  it 'builds a signed edited-status Update in the real distribution worker' do
    peer.follow!(author)
    emoji_status.update!(edited_at: Time.current.change(usec: 0))
    captured = []
    allow(ActivityPub::DeliveryWorker).to receive(:push_bulk) do |inboxes, &block|
      jobs = inboxes.map { |inbox| block.call(inbox) }
      captured.concat(jobs)
      jobs.map { SecureRandom.hex(12) }
    end
    ClimateControl.modify(AUTHORIZED_FETCH: 'false') do
      ActivityPub::StatusUpdateDistributionWorker.new.perform(emoji_status.id)
    end
    expect(captured.size).to eq(1)
    json, sender_id, inbox = captured.first
    payload = JSON.parse(json)
    expect(sender_id).to eq(author.id)
    expect(inbox).to eq(peer.inbox_url)
    expect(payload.fetch('type')).to eq('Update')
    expect(payload.dig('object', 'updated')).to eq(emoji_status.edited_at.iso8601)
    expect_scoped_creator(payload, emoji_tag(payload.fetch('object')))
    expect(payload.dig('signature', 'signatureValue')).to be_present
    allow(tag_manager).to receive(:uri_to_resource).and_call_original
    allow(tag_manager).to receive(:uri_to_resource)
      .with("#{tag_manager.uri_for(author)}#main-key", Account).and_return(author)
    expect(ActivityPub::FetchRemoteKeyService).not_to receive(:new)
    expect(ActivityPub::LinkedDataSignature.new(payload).verify_account!).to eq(author)
  end
end
