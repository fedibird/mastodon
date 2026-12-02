# frozen_string_literal: true

require 'rails_helper'

# rubocop:disable Metrics/BlockLength

RSpec.describe 'custom emoji outbound JSON-LD' do
  include JsonLdHelper

  def dc_creator
    'http://purl.org/dc/terms/creator'
  end

  def schema_creator
    'http://schema.org#creator'
  end

  def emoji_type
    'http://joinmastodon.org/ns#Emoji'
  end

  def signature_value_iri
    'https://w3id.org/security#signatureValue'
  end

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

  def expanded_nodes(json, type_iri)
    found = []
    walk = lambda do |node|
      case node
      when Hash
        found << node if Array(node['@type']).include?(type_iri)
        node.each_value { |value| walk.call(value) }
      when Array
        node.each { |value| walk.call(value) }
      end
    end
    walk.call(JSON::LD::API.expand(json, documentLoader: method(:load_jsonld_context)))
    found
  end

  def signature_node(json)
    found = []
    walk = lambda do |node|
      case node
      when Hash
        found << node if node.key?(signature_value_iri)
        node.each_value { |value| walk.call(value) }
      when Array
        node.each { |value| walk.call(value) }
      end
    end
    walk.call(JSON::LD::API.expand(json, documentLoader: method(:load_jsonld_context)))
    found.first
  end

  def emoji_node(json)
    expanded_nodes(json, emoji_type).first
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

      created = enqueue(reaction, 'create')
      like = created.find { |row| row[:type] == 'Like' && row[:inbox] == 'https://custom.example/inbox' }
      expect(emoji_metadata(like[:json])).to be true
      expect_verified(like[:json])
    end

    it 'uses the formatted summary when misskey license is blank and keeps the explicit license' do
      summary_emoji = Fabricate(
        :custom_emoji,
        shortcode: 'sum',
        license: 'https://creativecommons.org/licenses/by/4.0/',
        creator: 'Artist',
        description: 'A cat'
      )
      reaction = reaction_for(summary_emoji.shortcode, emoji: summary_emoji, text: 'hello :sum:')
      json = signed_json(reaction, ActivityPub::EmojiReactionSerializer, type: 'Like')
      tag = emoji_tag(json)

      expect(tag['license']).to eq 'https://creativecommons.org/licenses/by/4.0/'
      expect(tag.dig('_misskey_license', 'freeText')).to eq Formatter.instance.format_summary(summary_emoji)
      expect(tag['_misskey_license']).to have_key('freeText')
      expect_verified(json)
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
      expect(emoji_tag(create_json)['category']).to eq 'Animals'
      expect(emoji_tag(create_json)['license']).to eq 'https://creativecommons.org/licenses/by/4.0/'
      expect_verified(create_json)

      status.update_columns(edited_at: Time.now.utc)
      update_worker = ActivityPub::StatusUpdateDistributionWorker.new
      update_worker.instance_variable_set(:@status, status)
      update_worker.instance_variable_set(:@account, reactor)
      update_json = Oj.load(update_worker.send(:payload, nil))
      expect(update_json['type']).to eq 'Update'
      expect(emoji_metadata(update_json)).to be true
      expect(emoji_tag(update_json)['category']).to eq 'Animals'
      expect_verified(update_json)
    end
  end

  describe 'profile update' do
    let(:account) { Fabricate(:user).account }

    def delivered_update(target)
      follower = Fabricate(
        :account,
        username: "profile-#{target.id}",
        domain: "profile-#{target.id}.example",
        protocol: :activitypub,
        inbox_url: "https://profile-#{target.id}.example/inbox",
        uri: "https://profile-#{target.id}.example/users/follower"
      )
      Follow.create!(account: follower, target_account: target)
      Sidekiq::Testing.fake! do
        ActivityPub::DeliveryWorker.jobs.clear
        ActivityPub::UpdateDistributionWorker.new.perform(target.id)
        job = ActivityPub::DeliveryWorker.jobs.find { |entry| entry['args'][2] == follower.inbox_url }
        Oj.load(job['args'].first)
      end
    end

    it 'keeps the signature creator as a security id when the profile emoji has an author name' do
      meta_emoji
      account.update!(display_name: 'Name :meta:', note: 'Bio :meta:')
      json = delivered_update(account)
      extension = json['@context'].find { |entry| entry.is_a?(Hash) }
      signature = signature_node(json)
      emoji = emoji_node(json)

      expect(json['type']).to eq 'Update'
      expect(json['@context']).to include('https://w3id.org/security/v1')
      expect(extension).not_to have_key('creator')
      expect(emoji_tag(json).dig('@context', 'creator')).to eq 'schema:creator'
      expect(signature[dc_creator]).to eq [{ '@id' => "#{ActivityPub::TagManager.instance.uri_for(account)}#main-key" }]
      expect(signature).not_to have_key(schema_creator)
      expect(emoji[schema_creator]).to eq [{ '@value' => 'Artist' }]
      expect(ActivityPub::LinkedDataSignature.new(json).verify_account!).to eq account
    end

    it 'does not add a creator term when the profile emoji has no author name' do
      plain_emoji
      account.update!(display_name: 'Name :plain:', note: 'Bio :plain:')
      json = delivered_update(account)
      extension = json['@context'].find { |entry| entry.is_a?(Hash) }

      expect(extension).not_to have_key('creator')
      expect(emoji_tag(json)).not_to have_key('@context')
      expect(signature_node(json)[dc_creator]).to eq [{ '@id' => "#{ActivityPub::TagManager.instance.uri_for(account)}#main-key" }]
      expect(signature_node(json)).not_to have_key(schema_creator)
      expect(emoji_node(json)).not_to have_key(schema_creator)
      expect(ActivityPub::LinkedDataSignature.new(json).verify_account!).to eq account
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

    it 'omits the creator term from a standalone emoji that has no author name' do
      json = JSON.parse(
        ActiveModelSerializers::SerializableResource.new(
          plain_emoji,
          serializer: ActivityPub::EmojiSerializer,
          adapter: ActivityPub::Adapter
        ).to_json
      )
      vocabulary = json['@context'].find { |entry| entry.is_a?(Hash) }

      expect(vocabulary).not_to have_key('creator')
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
    expect(tag['_misskey_license']).to eq('freeText' => 'CC BY')
    expect(tag.dig('@context', 'creator')).to eq 'schema:creator'
    expect(tag['@context'].keys).to contain_exactly('schema', 'creator')
    vocabulary = json['@context'].find { |entry| entry.is_a?(Hash) }
    expect(vocabulary).to include(
      'relatedLinks' => 'schema:relatedLink',
      'isBasedOn' => 'schema:isBasedOnUrl',
      'description' => 'schema:description'
    )
    expect(vocabulary).not_to have_key('creator')
    true
  end
end
# rubocop:enable Metrics/BlockLength
