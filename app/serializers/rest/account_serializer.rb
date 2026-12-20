# frozen_string_literal: true

class REST::AccountSerializer < ActiveModel::Serializer
  include RoutingHelper

  attributes :id, :username, :acct, :display_name, :locked, :bot, :cat, :discoverable, :group, :created_at,
             :note, :url, :uri, :avatar, :avatar_static, :header, :header_static, :searchability,
             :followers_count, :following_count, :subscribing_count, :statuses_count, :last_status_at,
             :avatar_thumbhash, :header_thumbhash, :other_settings, :moved_acct

  has_one :moved_to_account, key: :moved, serializer: REST::AccountSerializer, if: :moved_and_not_nested?

  has_many :emojis, serializer: REST::CustomEmojiSerializer

  attribute :suspended,          if: :suspended?
  attribute :silenced,           key: :limited, if: :silenced?
  attribute :noindex,            if: :local?
  attribute :memorial,           if: :memorial?
  attribute :avatar_full,        if: :with_fullsize_avatar?
  attribute :avatar_full_static, if: :with_fullsize_avatar?
  attribute :header_full,        if: :with_fullsize_header?
  attribute :header_full_static, if: :with_fullsize_header?
  attribute :fetched,            if: :remote?
  attribute :followed_message,   if: :following?

  class AccountDecorator < SimpleDelegator
    def self.model_name
      Account.model_name
    end

    def moved?
      false
    end
  end

  class RoleSerializer < ActiveModel::Serializer
    attributes :id, :name, :color

    def id
      object.id.to_s
    end
  end

  has_many :roles, serializer: RoleSerializer, if: :local?

  class FieldSerializer < ActiveModel::Serializer
    attributes :name, :value, :verified_at

    def name
      CustomEmoji.with_compatible_boundaries(object.name, object.account.emojis)
    end

    def value
      TimelineLinkLookups.profile(object.account, object.value) do
        Formatter.instance.format_field(object.account, object.value, rest: true, emoji_compatibility: true)
      end
    end
  end

  has_many :fields

  def id
    object.id.to_s
  end

  def acct
    @acct ||= object.pretty_acct
  end

  def moved_acct
    object.moved_to_account&.pretty_acct || acct
  end

  def note
    return '' if object.suspended?

    TimelineLinkLookups.profile(object, :note) do
      Formatter.instance.simplified_format(object, rest: true, emoji_compatibility: true)
    end
  end

  def followed_message
    object.suspended? ? '' : Formatter.instance.format_message(object, object.followed_message, rest: true, emoji_compatibility: true)
  end

  def url
    ActivityPub::TagManager.instance.url_for(object)
  end

  def uri
    ActivityPub::TagManager.instance.uri_for(object)
  end

  def avatar
    if low_resolution_thumbnails?
      profile_asset_url(object.suspended? ? object.avatar.default_url : object.avatar_tiny_url, ext: object.avatar_file_name)
    else
      profile_asset_url(object.suspended? ? object.avatar.default_url : object.avatar_original_url)
    end
  end

  def avatar_static
    if low_resolution_thumbnails?
      profile_asset_url(object.suspended? ? object.avatar.default_url : object.avatar_tiny_static_url, ext: object.avatar_file_name)
    else
      profile_asset_url(object.suspended? ? object.avatar.default_url : object.avatar_static_url, ext: object.avatar_file_name)
    end
  end

  def avatar_full
    profile_asset_url(object.suspended? ? object.avatar.default_url : object.avatar_original_url)
  end

  def avatar_full_static
    profile_asset_url(object.suspended? ? object.avatar.default_url : object.avatar_static_url)
  end

  def header
    if low_resolution_thumbnails?
      profile_asset_url(object.suspended? ? object.header.default_url : object.header_tiny_url, ext: object.header_file_name)
    else
      profile_asset_url(object.suspended? ? object.header.default_url : object.header_original_url)
    end
  end

  def header_static
    if low_resolution_thumbnails?
      profile_asset_url(object.suspended? ? object.header.default_url : object.header_tiny_static_url, ext: object.header_file_name)
    else
      profile_asset_url(object.suspended? ? object.header.default_url : object.header_static_url, ext: object.header_file_name)
    end
  end

  def header_full
    profile_asset_url(object.suspended? ? object.header.default_url : object.header_original_url)
  end

  def header_full_static
    profile_asset_url(object.suspended? ? object.header.default_url : object.header_static_url)
  end

  def created_at
    object.created_at.midnight.as_json
  end

  def last_status_at
    object.last_status_at&.to_date&.iso8601
  end

  def statuses_count
    respond_to?(:current_user) && current_user && current_user.account_id == object.id && current_user&.setting_hide_statuses_count_from_yourself ? 0 : object.public_statuses_count
  end

  def following_count
    respond_to?(:current_user) && current_user && current_user.account_id == object.id && current_user&.setting_hide_following_count_from_yourself ? 0 : object.public_following_count
  end

  def followers_count
    respond_to?(:current_user) && current_user && current_user.account_id == object.id && current_user&.setting_hide_followers_count_from_yourself ? 0 : object.public_followers_count
  end

  def subscribing_count
    respond_to?(:current_user) && current_user && current_user.account_id == object.id && current_user&.setting_hide_subscribing_count_from_yourself ? 0 : object.subscribing_count
  end

  def display_name
    return '' if object.suspended?

    CustomEmoji.with_compatible_boundaries(object.display_name, object.emojis)
  end

  def locked
    object.suspended? ? false : object.locked
  end

  def bot
    object.suspended? ? false : object.bot
  end

  def cat
    object.suspended? ? false : object.cat
  end

  def discoverable
    object.suspended? ? false : object.discoverable
  end

  def moved_to_account
    object.suspended? ? nil : AccountDecorator.new(object.moved_to_account)
  end

  def emojis
    object.suspended? ? [] : object.emojis
  end

  def fields
    return [] if object.suspended?

    TimelineLinkLookups.profile(object, :fields) { object.fields }
  end

  def other_settings
    object.suspended? ? {} : object.other_settings.reject {|keys, value| Account::HIDDEN_OTHER_SETTING_KEYS.include? keys}
  end

  def suspended
    object.suspended?
  end

  def memorial
    object.memorial?
  end

  def roles
    if object.suspended? || object.user.nil?
      []
    else
      [object.user.role].compact.filter(&:highlighted?)
    end
  end

  def silenced
    object.silenced?
  end

  def noindex
    object.user_noindex?
  end

  delegate :suspended?, :silenced?, :local?, :memorial?, to: :object

  def remote?
    !object.local?
  end

  def fetched
    object.outbox_next_page_url == ''
  end

  def moved_and_not_nested?
    object.moved?
  end

  def low_resolution_thumbnails?
    return @low_resolution_thumbnails if defined?(@low_resolution_thumbnails)

    @low_resolution_thumbnails = respond_to?(:current_user) && thumbnail_preference(:setting_use_low_resolution_thumbnails)
  end

  def with_fullsize_avatar?
    low_resolution_thumbnails? && thumbnail_preference(:setting_use_fullsize_avatar_on_detail)
  end

  def with_fullsize_header?
    low_resolution_thumbnails? && thumbnail_preference(:setting_use_fullsize_header_on_detail)
  end

  def following?
    respond_to?(:current_user) && object.followed_message.present? && (current_user&.account&.following?(object) || current_user&.account&.id == object.id)
  end

  private

  # These preferences belong to the viewer, not the serialized account.
  # Cache false and nil too, but never outlive this page or share viewers.
  def thumbnail_preference(key)
    viewer = current_user
    return if viewer.nil?

    page = TimelineLinkLookups.thumbnail_preferences
    return viewer.public_send(key) unless page

    preferences = page[viewer] ||= {}
    preferences.fetch(key) { preferences[key] = viewer.public_send(key) }
  end

  # Resolve the model's source (including the suspended fallback) before
  # reuse. A static rendition can carry a different original extension.
  def profile_asset_url(source, ext: nil)
    urls = TimelineLinkLookups.profile_asset_urls
    return full_asset_url(source, ext: ext) unless urls

    urls[[source, ext]] ||= full_asset_url(source, ext: ext)
  end
end
