# frozen_string_literal: true

module LinkCardProviders
  class Twitter
    HOSTS = %w(x.com www.x.com mobile.x.com twitter.com www.twitter.com mobile.twitter.com).freeze
    POST_PATH = %r{\A/(?:[a-zA-Z0-9_]{1,15}|i/web)/status(?:es)?/([0-9]{1,20})(?:/(?:photo|video)/[1-4])?/?\z}
    ENDPOINT = {
      endpoint: 'https://publish.x.com/oembed?url={url}&omit_script=true&hide_thread=true&dnt=true',
      format: :json,
    }.freeze

    def self.match(uri)
      return unless HOSTS.include?(uri.host)

      post_id = uri.path[POST_PATH, 1]
      new(post_id) if post_id
    end

    def initialize(post_id)
      @post_id = post_id
    end

    # A URL has one shared PreviewCard. Never convert an old media,
    # redirected or article card in place: existing posts still use it.
    def compatible_card?(card)
      card.link? && card.width.zero? && card.height.zero? &&
        card.redirected_url.nil? && !card.link_article? &&
        card.attributes.values_at('html', 'embed_url', 'image_file_name', 'image_content_type',
                                  'image_file_size', 'image_updated_at', 'image_description',
                                  'blurhash', 'thumbhash', 'language', 'published_at').all?(&:blank?)
    end

    # Only complete plain X cards can be reused without a refresh. An
    # older text-only card can contain other OGP-derived author details.
    def refresh?(card)
      handle = card.author_url[%r{\Ahttps://x\.com/([a-zA-Z0-9_]{1,15})\z}, 1]
      card.provider_name != 'X' || card.provider_url != 'https://x.com' ||
        handle.blank? || card.author_name.blank? || card.description.blank? ||
        card.title != "#{card.author_name} (@#{handle}) on X"
    end

    def attributes
      # Pass only the numeric ID, never the original query, fragment or handle.
      embed = FetchOEmbedService.new.call("https://x.com/i/status/#{@post_id}", cached_endpoint: ENDPOINT, follow: false)
      return unless embed && embed[:type] == 'rich' && embed[:html].is_a?(String) && embed[:author_name].is_a?(String)

      handle = embed[:url].to_s[%r{\Ahttps://(?:x|twitter)\.com/([a-zA-Z0-9_]{1,15})/status/#{@post_id}\z}, 1]
      return if handle.blank? || embed[:author_name].blank?

      paragraph = Nokogiri::HTML.fragment(embed[:html]).at_css('blockquote.twitter-tweet > p')
      return unless paragraph

      paragraph.css('script, style, template, iframe').remove
      paragraph.css('br').each { |node| node.replace(' ') }
      description = paragraph.text.squish
      return if description.blank?

      {
        type: :link,
        title: "#{embed[:author_name]} (@#{handle}) on X",
        description: description,
        author_name: embed[:author_name],
        author_url: "https://x.com/#{handle}",
        provider_name: 'X',
        provider_url: 'https://x.com',
        html: '',
        embed_url: '',
      }
    end
  end
end
