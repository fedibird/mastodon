# frozen_string_literal: true

require 'rails_helper'

# rubocop:disable Metrics/BlockLength

RSpec.describe 'custom emoji outbound JSON-LD' do
  include JsonLdHelper

  let(:reactor) { Fabricate(:user).account }
  let(:category) { Fabricate(:custom_emoji_category, name: 'Animals') }
  let(:meta_emoji) do
    Fabricate(
      :custom_emoji,
      shortcode: 'meta',
      category: category,
      alternate_name: 'Metacat',
      ruby: 'めた',
      copy_permission: :allow,
      license: 'https://creativecommons.org/licenses/by/4.0/',
      aliases: %w(cat meta),
      related_links: ['https://example.com/related'],
      usage_info: 'personal use',
      creator: 'Artist',
      description: 'A cat',
      copyright_notice: 'Copyright Artist',
      credit_text: 'Art by Artist',
      is_based_on: 'https://example.com/original',
      sensitive: true,
      misskey_license: 'CC BY'
    )
  end
  let(:plain_emoji) { Fabricate(:custom_emoji, shortcode: 'plain') }

  before { stub_jsonld_contexts! }

  def add_follower(domain, reaction_type)
    follower = Fabricate(
      :account,
      username: "follower-#{reaction_type}",
      domain: domain,
      protocol: :activitypub,
      inbox_url: "https://#{domain}/inbox",
      uri: "https://#{domain}/users/follower"
    )
    Follow.create!(account: follower, target_account: reactor)
    Node.create!(domain: domain, info: { 'emoji_reaction_type' => reaction_type }, nodeinfo: { 'a' => 1 }, last_fetched_at: Time.now.utc)
    follower
  end

  def reaction_for(emoji_name, emoji: nil, text: 'hello')
    status = Fabricate(:status, account: reactor, text: text, visibility: :public)
    EmojiReaction.create!(account: reactor, status: status, name: emoji_name, custom_emoji: emoji)
  end

  def signed_json(record, serializer, **options)
    probe = Object.new.extend(Payloadable)
    probe.serialize_payload(record, serializer, **options.merge(signer: reactor))
  end

  def expect_verified(json)
    expect(ActivityPub::LinkedDataSignature.new(json).verify_account!).to eq reactor
  end

  def emoji_tag(json)
    tags = json['tag'] || json.dig('object', 'tag')
    Array(tags).find { |tag| tag.is_a?(Hash) && tag['type'] == 'Emoji' }
  end

  describe 'safe RDF' do
    it 'still rejects an undefined property as a blank node predicate' do
      document = {
        '@context' => 'https://www.w3.org/ns/activitystreams',
        'id' => 'https://example.com/notes/1',
        'type' => 'Note',
        'unknownExtension' => 'value',
      }

      expect { canonicalize(document) }.to raise_error(JSON::LD::JsonLdError, /Blank node predicate/)
    end

    it 'keeps relayed LD delivery disabled' do
      expect(ActivityPub::ProcessCollectionService::RELAYED_LD_DELIVERY_ENABLED).to be false
    end
  end

  describe 'emoji reactions' do
    before do
      add_follower('custom.example', 'custom')
      add_follower('unicode.example', 'unicode')
    end

    it 'signs a unicode Like, EmojiReact, and Undo and enqueues both deliveries' do
      reaction = reaction_for('👍')

      expect_verified(signed_json(reaction, ActivityPub::EmojiReactionSerializer, type: 'Like'))
      expect_verified(signed_json(reaction, ActivityPub::EmojiReactionSerializer, type: 'EmojiReact'))
      expect_verified(signed_json(reaction, ActivityPub::UndoEmojiReactionSerializer, type: 'Like'))

      delivered = enqueue(reaction, 'create')
      expect(delivered.map { |row| [row[:inbox], row[:type]] }).to contain_exactly(
        ['https://custom.example/inbox', 'Like'],
        ['https://unicode.example/inbox', 'EmojiReact']
      )
      delivered.each { |row| expect_verified(row[:json]) }
    end

    it 'signs a custom emoji without metadata and enqueues Like' do
      reaction = reaction_for(plain_emoji.shortcode, emoji: plain_emoji, text: 'plain')

      json = signed_json(reaction, ActivityPub::EmojiReactionSerializer, type: 'Like')
      expect(emoji_tag(json).keys).to include('id', 'type', 'name', 'icon')
      expect_verified(json)
      expect_verified(signed_json(reaction, ActivityPub::UndoEmojiReactionSerializer, type: 'Like'))

      delivered = enqueue(reaction, 'create')
      expect(delivered.map { |row| row[:type] }.uniq).to eq ['Like']
      expect(delivered.map { |row| row[:inbox] }).to contain_exactly('https://custom.example/inbox', 'https://unicode.example/inbox')
    end

    it 'signs metadata that used to expand to blank node predicates without renaming the fields' do
      reaction = reaction_for(meta_emoji.shortcode, emoji: meta_emoji, text: 'hello :meta:')

      %w(Like EmojiReact).each do |type|
        json = signed_json(reaction, ActivityPub::EmojiReactionSerializer, type: type)
        expect(emoji_metadata(json)).to be true
        expect_verified(json)
      end
      undo = signed_json(reaction, ActivityPub::UndoEmojiReactionSerializer, type: 'Like')
      expect(emoji_metadata(undo)).to be true
      expect_verified(undo)

      delivered = enqueue(reaction, 'delete')
      expect(delivered.map { |row| row[:type] }.uniq).to eq ['Undo']
      expect(delivered.map { |row| row[:inbox] }).to contain_exactly('https://custom.example/inbox', 'https://unicode.example/inbox')
      delivered.each { |row| expect_verified(row[:json]) }
    end
  end

  describe 'status distribution' do
    let(:status) { Fabricate(:status, account: reactor, text: 'hello :meta:', visibility: :public) }

    before { meta_emoji }

    it 'signs Create and Update notes that embed the same emoji serializer' do
      create_worker = ActivityPub::DistributionWorker.new
      create_worker.instance_variable_set(:@status, status)
      create_worker.instance_variable_set(:@account, reactor)
      create_json = Oj.load(create_worker.send(:payload, nil))
      expect(emoji_metadata(create_json)).to be true
      expect_verified(create_json)

      status.update_columns(edited_at: Time.now.utc)
      update_worker = ActivityPub::StatusUpdateDistributionWorker.new
      update_worker.instance_variable_set(:@status, status)
      update_worker.instance_variable_set(:@account, reactor)
      update_json = Oj.load(update_worker.send(:payload, nil))
      expect(update_json['type']).to eq 'Update'
      expect(emoji_metadata(update_json)).to be true
      expect_verified(update_json)
    end
  end

  describe 'emoji document' do
    it 'keeps the activitystreams context on the emoji resource itself' do
      meta_emoji
      json = JSON.parse(
        ActiveModelSerializers::SerializableResource.new(
          meta_emoji,
          serializer: ActivityPub::EmojiSerializer,
          adapter: ActivityPub::Adapter
        ).to_json
      )

      expect(json['@context']).to be_an(Array)
      expect(json['@context'].first).to eq 'https://www.w3.org/ns/activitystreams'
      expect(json['@context'].second).to include(
        'relatedLinks' => 'schema:relatedLink',
        'isBasedOn' => 'schema:isBasedOnUrl',
        'description' => 'schema:description',
        'creator' => 'schema:creator'
      )
      expect(json['creator']).to eq 'Artist'
      expect(json).not_to have_key('schema')
      expect { canonicalize(json) }.not_to raise_error
    end
  end

  def enqueue(reaction, action)
    Sidekiq::Testing.fake! do
      ActivityPub::DeliveryWorker.jobs.clear
      ActivityPub::CustomEmojiDistributionWorker.new.perform(reaction.id, action)
      ActivityPub::DeliveryWorker.jobs.map do |job|
        body, _account_id, inbox = job['args']
        json = Oj.load(body)
        { inbox: inbox, type: json['type'], json: json }
      end
    end
  end

  def emoji_metadata(json)
    tag = emoji_tag(json)
    expect(tag['relatedLinks']).to eq ['https://example.com/related']
    expect(tag['isBasedOn']).to eq 'https://example.com/original'
    expect(tag['description']).to eq 'A cat'
    expect(tag['creator']).to eq 'Artist'
    expect(tag['alternateName']).to eq 'Metacat'
    expect(tag.dig('@context', 'creator')).to eq 'schema:creator'
    expect(tag['@context'].keys).to contain_exactly('schema', 'creator')
    vocabulary = json['@context'].find { |entry| entry.is_a?(Hash) }
    expect(vocabulary).to include(
      'relatedLinks' => 'schema:relatedLink',
      'isBasedOn' => 'schema:isBasedOnUrl',
      'description' => 'schema:description'
    )
    true
  end
end
# rubocop:enable Metrics/BlockLength
