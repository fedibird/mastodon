# frozen_string_literal: true

require 'rails_helper'

# rubocop:disable Metrics/BlockLength

RSpec.describe 'custom emoji metadata term aliases' do
  let(:icon) { { 'type' => 'Image', 'url' => 'https://emoji.example/meta.png' } }

  before do
    allow_any_instance_of(CustomEmoji).to receive(:download_image!) do |emoji|
      emoji.image = File.open(Rails.root.join('spec/fixtures/files/emojo.png'))
    end
  end

  def remote_account
    Fabricate(
      :account,
      username: 'artist',
      domain: 'emoji.example',
      protocol: :activitypub,
      uri: 'https://emoji.example/users/artist',
      inbox_url: 'https://emoji.example/inbox'
    )
  end

  def tag(extra)
    {
      'id' => 'https://emoji.example/emojis/meta',
      'type' => 'Emoji',
      'name' => ':meta:',
      'icon' => icon,
    }.merge(extra)
  end

  it 'stores the serializer field names and the older context names' do
    account = remote_account
    activity = ActivityPub::Activity::Create.new({ 'type' => 'Create', 'object' => {} }, account)
    activity.send(:process_emoji, tag('alternateName' => 'Metacat', 'relatedLinks' => ['https://example.com/related'], 'isBasedOnUrl' => 'https://example.com/original'))

    emoji = CustomEmoji.find_by!(shortcode: 'meta', domain: 'emoji.example')
    expect(emoji.alternate_name).to eq 'Metacat'
    expect(emoji.related_links).to eq ['https://example.com/related']
    expect(emoji.is_based_on).to eq 'https://example.com/original'

    service = ActivityPub::ProcessCustomEmojiService.new
    service.instance_variable_set(:@json, tag('alternate_name' => 'Old', 'alternateName' => 'New', 'relatedLink' => ['https://example.com/old'], 'relatedLinks' => ['https://example.com/new'], 'isBasedOn' => 'https://example.com/kept', 'isBasedOnUrl' => 'https://example.com/other'))
    service.instance_variable_set(:@uri, 'https://emoji.example/emojis/meta')
    service.instance_variable_set(:@shortcode, 'meta')
    service.instance_variable_set(:@domain, 'emoji.example')
    service.send(:process_emoji)

    emoji.reload
    expect(emoji.alternate_name).to eq 'Old'
    expect(emoji.related_links).to eq ['https://example.com/old']
    expect(emoji.is_based_on).to eq 'https://example.com/kept'
  end

  it 'merges an update from relatedLinks without clearing fields the tag omits' do
    account = remote_account
    Fabricate(
      :custom_emoji,
      shortcode: 'meta',
      domain: account.domain,
      uri: 'https://emoji.example/emojis/meta',
      description: 'keep me',
      related_links: ['https://example.com/previous']
    )
    service = ActivityPub::ProcessStatusUpdateService.new
    service.instance_variable_set(:@account, account)
    service.send(:process_emoji_tag, tag('relatedLinks' => ['https://example.com/next'], 'alternateName' => 'Metacat'))

    emoji = CustomEmoji.find_by!(shortcode: 'meta', domain: account.domain)
    expect(emoji.related_links).to eq ['https://example.com/next']
    expect(emoji.alternate_name).to eq 'Metacat'
    expect(emoji.description).to eq 'keep me'
  end
end
# rubocop:enable Metrics/BlockLength
