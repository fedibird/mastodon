# frozen_string_literal: true

class UserSettingsDecorator
  attr_reader :user, :settings

  def initialize(user, legacy_writer: nil)
    @user = user
    @legacy_writer = legacy_writer
  end

  def update(settings)
    @settings = settings
    process_update
    profile_change?
  end

  private

  PROFILE_KEYS = %w(
    setting_noindex
    setting_hide_network
    setting_hide_statuses_count
    setting_hide_following_count
    setting_hide_followers_count
    setting_enable_reaction
  ).freeze

  NESTED_KEYS = %w(
    notification_emails
    interactions
  ).freeze

  BOOLEAN_KEYS = %w(
    default_sensitive
    follow_modal
    unfollow_modal
    subscribe_modal
    unsubscribe_modal
    follow_tag_modal
    unfollow_tag_modal
    boost_modal
    delete_modal
    post_reference_modal
    add_reference_modal
    unselect_reference_modal
    delete_scheduled_status_modal
    missing_alt_text_modal
    auto_play_avatar
    auto_play_emoji
    auto_play_header
    auto_play_media
    expand_spoilers
    reduce_motion
    disable_swiping
    system_font_ui
    noindex
    hide_network
    aggregate_reblogs
    show_application
    advanced_layout
    use_blurhash
    use_pending_items
    trends
    crop_images
    crop_card_images
    card_reactions_single_line
    card_collapse_long_text
    confirm_domain_block
    show_follow_button_on_timeline
    show_subscribe_button_on_timeline
    show_followed_by
    follow_button_to_list_adder
    show_navigation_panel
    show_quote_button
    show_bookmark_button
    show_share_button
    show_target
    place_tab_bar_at_bottom
    show_tab_bar_label
    enable_federated_timeline
    enable_limited_timeline
    enable_personal_timeline
    enable_local_timeline
    enable_reaction
    compact_reaction
    disable_reaction_streaming
    show_reply_tree_button
    hide_statuses_count
    hide_following_count
    hide_followers_count
    disable_joke_appearance
    theme_public
    enable_status_reference
    match_visibility_of_references
    hexagon_avatar
    heart_avatar
    burst_avatar
    enable_empty_column
    fullscreen_on_start
    hide_bot_on_public_timeline
    confirm_follow_from_bot
    show_reload_button
    disable_post
    disable_reactions
    disable_follow
    disable_unfollow
    disable_block
    disable_domain_block
    disable_clear_all_notifications
    disable_account_delete
    disable_relative_time
    disable_report
    hide_direct_from_timeline
    hide_personal_from_timeline
    hide_personal_from_account
    hide_privacy_meta
    hide_link_preview
    hide_photo_preview
    hide_video_preview
    enable_wide_emoji
    enable_wide_emoji_reaction
    unlocked_for_official_app
    use_low_resolution_thumbnails
    use_fullsize_avatar_on_detail
    use_fullsize_header_on_detail
    hide_statuses_count_from_yourself
    hide_following_count_from_yourself
    hide_followers_count_from_yourself
    hide_subscribing_count_from_yourself
    hide_following_from_yourself
    hide_followers_from_yourself
    hide_joined_date_from_yourself
    hide_reaction_counter
    hide_list_of_emoji_reactions_to_posts
    hide_list_of_favourites_to_posts
    hide_list_of_reblogs_to_posts
    hide_list_of_referred_by_to_posts
    hide_reblogged_by
    enable_status_polling
    enable_status_polling_intersection
    disable_auto_focus_to_emoji_search
    emoji_picker_prefer_personal
    emoji_picker_disable_personal
    emoji_picker_disable_standard
    emoji_picker_disable_actions
    emoji_actions_disable_personal_remove
    emoji_mute_disable_actions
    emoji_mute_enabled
    emoji_mute_modal
    emoji_picker_lazy_load_standard
    show_composer_posting_style_selector
  ).freeze

  STRING_KEYS = %w(
    default_privacy
    default_language
    emoji_reaction_fallback_policy
    emoji_preview_click_action
    theme
    display_media
    translation_preferred_mode
    show_translation_bar
    new_features_policy
    enable_reboost
    theme_instance_ticker
    content_font_size
    info_font_size
    content_emoji_reaction_size
    composer_font_size
    composer_min_height
    emoji_scale
    emoji_size_in_single
    emoji_size_in_multi
    emoji_size_in_mix
    emoji_size_in_other
    picker_emoji_size
    default_search_searchability
    default_column_width
    fullscreen_default_mode
    default_expires_in
    default_expires_action
    media_display_shape
    media_display_size
    prohibited_visibilities
    prohibited_words
    max_frequently_used_emojis
  ).freeze

  INTEGER_KEYS = %w(
  ).freeze

  def profile_change?
    settings.keys.intersection(PROFILE_KEYS).any?
  end

  def process_update
    refuse_missing_legacy_writer!
    refuse_invalid_fallback_policy!
    refuse_invalid_preview_click_action!
    refuse_invalid_fullscreen_mode!
    NESTED_KEYS.each do |key|
      user.settings[key] = user.settings[key].merge coerced_settings(key) if change?(key)
    end

    STRING_KEYS.each do |key|
      next unless change?("setting_#{key}")

      value = settings["setting_#{key}"]
      if legacy_key?(key)
        @legacy_writer.update(key, value)
      else
        user.settings[key] = normalize_string_setting(key, value)
      end
    end

    BOOLEAN_KEYS.each do |key|
      next if key == EmojiMutes::Preference::KEY
      next unless change?("setting_#{key}")

      if legacy_key?(key)
        @legacy_writer.update(key, settings["setting_#{key}"])
      else
        user.settings[key] = boolean_cast_setting("setting_#{key}")
      end
    end

    # The appearance form and the preference API share this locked write.
    # It publishes the value that committed, not a before/after pair read
    # outside the lock.
    return unless change?('setting_emoji_mute_enabled')

    EmojiMutes::Preference.new(user).update!(boolean_cast_setting('setting_emoji_mute_enabled') == true)
  end

  # Reject an invalid enum before any other preference in the same form is
  # written. Never persist an unknown behavior or fall back after saving it.
  def refuse_invalid_preview_click_action!
    return unless change?('setting_emoji_preview_click_action')

    value = settings['setting_emoji_preview_click_action']
    return if %w(none close detail copy).include?(value)

    raise UserPreferences::InvalidInput, [{ 'key' => 'emoji_preview_click_action', 'code' => 'invalid_value' }]
  end

  # Reject before any key in this request is written. ask is refused while
  # the picker dialog does not exist, so the form cannot store a choice the
  # WebUI cannot answer. An invalid value is not coerced to allow and saved.
  def refuse_invalid_fallback_policy!
    return unless change?('setting_emoji_reaction_fallback_policy')

    value = settings['setting_emoji_reaction_fallback_policy']
    return if EmojiReactionCapability::FallbackPolicy.form_selectable?(value)

    raise UserPreferences::InvalidInput, [{ 'key' => 'emoji_reaction_fallback_policy', 'code' => 'invalid_value' }]
  end

  def refuse_invalid_fullscreen_mode!
    return unless change?('setting_fullscreen_default_mode')
    return if FullscreenPreferences.accepted_submission?(settings['setting_fullscreen_default_mode'])

    raise UserPreferences::InvalidInput, [{ 'key' => 'fullscreen_default_mode', 'code' => 'invalid_value' }]
  end

  def legacy_key?(key)
    @legacy_writer && UserPreferences::LegacyWriter::KEYS.include?(key)
  end

  def normalize_string_setting(key, value)
    case key
    when 'translation_preferred_mode'
      TranslationPreferences.normalize_preferred_mode(value)
    when 'show_translation_bar'
      TranslationPreferences.normalize_visibility(value, user.setting_new_features_policy)
    when 'fullscreen_default_mode'
      FullscreenPreferences.normalize(value)
    when 'media_display_shape'
      MediaDisplayPreference.shape(value)
    when 'media_display_size'
      MediaDisplayPreference.size(value)
    else
      value
    end
  end

  def boolean_cast_setting(key)
    ActiveModel::Type::Boolean.new.cast(settings[key])
  end

  def coerced_settings(key)
    coerce_values settings.fetch(key, {})
  end

  def coerce_values(params_hash)
    params_hash.transform_values { |x| ActiveModel::Type::Boolean.new.cast(x) }
  end

  def change?(key)
    !settings[key].nil?
  end

  # A nine-key write without LegacyWriter used to hit ScopedSettings and skip
  # revision. Refuse that before NESTED_KEYS, STRING_KEYS, or BOOLEAN_KEYS run.
  def refuse_missing_legacy_writer!
    return if @legacy_writer

    keys = UserPreferences::LegacyWriter::KEYS.select { |key| change?("setting_#{key}") }
    return if keys.empty?

    message = "Refusing to save #{keys.join(', ')} without a LegacyWriter"
    Rails.logger.error("[UserSettingsDecorator] #{message} caller=#{Array(caller_locations(1, 8)).join(' | ')}")
    raise MissingLegacyWriter, message
  end

  class MissingLegacyWriter < ArgumentError
  end
end
