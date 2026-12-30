# frozen_string_literal: true

class ManifestSerializer < ActiveModel::Serializer
  include RoutingHelper
  include InstanceHelper
  include ActionView::Helpers::TextHelper

  attributes :name, :short_name, :description,
             :icons, :theme_color, :background_color,
             :display, :start_url, :scope,
             :share_target, :shortcuts

  def name
    object.title
  end

  def short_name
    object.title
  end

  def description
    strip_tags(object.description.presence || I18n.t('about.about_mastodon_html'))
  end

  def icons
    if instance_presenter.app_icon.present?
      SiteUpload::ANDROID_ICON_SIZES.filter_map do |size|
        src = absolute_icon_url(app_icon_path(size))
        next if web_ui_context && src.blank?

        {
          src: src,
          sizes: "#{size}x#{size}",
          type: 'image/png',
          purpose: 'any maskable',
        }
      end
    else
      [
        {
          src: absolute_icon_url('/android-chrome-192x192.png'),
          sizes: '192x192',
          type: 'image/png',
          purpose: 'any maskable',
        },
      ]
    end
  end

  def theme_color
    '#282c37'
  end

  def background_color
    '#191b22'
  end

  def display
    'standalone'
  end

  def start_url
    "#{web_ui_context&.access_origin}/web/timelines/home"
  end

  def scope
    web_ui_context ? "#{web_ui_context.access_origin}/" : root_url
  end

  def share_target
    action = web_ui_context ? "#{scope}share" : 'share'
    {
      url_template: "#{action}?title={title}&text={text}&url={url}",
      action: action,
      method: 'GET',
      enctype: 'application/x-www-form-urlencoded',
      params: {
        title: 'title',
        text: 'text',
        url: 'url',
      },
    }
  end

  def absolute_icon_url(src)
    return if src.blank?

    return URI.join(root_url, src).to_s unless web_ui_context

    projected = web_ui_context.asset_policy.project(src)
    return if projected.blank?

    projected.start_with?('/') && !projected.start_with?('//') ? "#{web_ui_context.access_origin}#{projected}" : projected
  end

  def shortcuts
    [
      {
        name: 'New toot',
        url: '/web/statuses/new',
        icons: [
          {
            src: '/shortcuts/new-status.png',
            type: 'image/png',
            sizes: '192x192',
          },
        ],
      },
      {
        name: 'Notifications',
        url: '/web/notifications',
        icons: [
          {
            src: '/shortcuts/notifications.png',
            type: 'image/png',
            sizes: '192x192',
          },
        ],
      },
      {
        name: 'Direct messages',
        url: '/web/timelines/direct',
        icons: [
          {
            src: '/shortcuts/direct.png',
            type: 'image/png',
            sizes: '192x192',
          },
        ],
      },
    ]
  end

  private

  def web_ui_context
    instance_options[:web_ui_context]
  end
end
