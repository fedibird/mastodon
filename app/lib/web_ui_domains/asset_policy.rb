# frozen_string_literal: true

module WebUiDomains
  # A per-document policy. Do not install it on serializers, mailers or
  # RoutingHelper, which must continue to emit portable, canonical URLs.
  class AssetPolicy
    PATH = %r{\A/(?:packs(?:-test)?|vite/assets|system|emoji|media_proxy|avatars|headers|icons|assets|custom_emojis|images)/|\A/(?:inert\.css|badge\.png|apple-touch-icon\.png)\z}
    SAFE_QUERY = /\A(?:\d+|(?:original_ext|v)=[a-zA-Z0-9._-]+)\z/

    attr_reader :cdn, :storage, :hosts

    def initialize(context, configuration, env: ENV)
      @origin = context.access_origin
      @hosts = [configuration.web_host, configuration.local_host, *configuration.alternate_hosts, *configuration.additional_hosts].compact.uniq
      @cdn = dedicated_origin(env['CDN_HOST'])
      @storage = storage_origins(env)
    end

    # A signed URL must remain byte-for-byte identical. Only known local
    # routes with ordinary version/cache parameters may move between hosts.
    def project(value, external: false)
      return value if value.blank? || !value.is_a?(String)
      return if value.match?(/[[:cntrl:]]/)
      return value if value.start_with?('/') && !value.start_with?('//') && !value.include?('\\')
      return if value.include?('\\')

      uri = parse(value)
      return unless uri
      return value if uri.origin == @origin || dedicated?(uri.origin)
      return value if external && !@hosts.include?(uri.host.downcase.delete_suffix('.'))
      return unless @hosts.include?(uri.host.downcase) && uri.port == 443 && portable?(uri)

      "#{@origin}#{uri.request_uri}"
    end

    def apply(policy, streaming_url)
      policy.connect_src(*[:self, streaming_url, cdn, *storage].compact.uniq)
      %w(script-src style-src img-src media-src font-src child-src worker-src manifest-src).each do |directive|
        values = policy.directives[directive]
        next unless values

        values.reject! { |item| other_entrance?(item) }
      end
      policy.script_src(*["'self'", cdn, *Array(policy.directives['script-src']).grep(/\A'wasm-unsafe-eval'\z/)].compact)
    end

    private

    def portable?(uri)
      uri.path.match?(PATH) && !uri.path.match?(%r{(?:/\.\.?/|%(?:2e|2f|5c))}i) &&
        uri.fragment.nil? && (uri.query.nil? || uri.query.split('&', -1).all? { |pair| pair.match?(SAFE_QUERY) })
    end

    def storage_origins(env)
      host = if env['S3_ENABLED'] == 'true'
               env['S3_ALIAS_HOST'] || env['S3_CLOUDFRONT_HOST'] || s3_delivery_host(env)
             elsif env['SWIFT_ENABLED'] == 'true'
               env['SWIFT_OBJECT_URL']
             end
      Array(dedicated_origin(host))
    end

    # No implicit AWS endpoint. Publication requires an explicit delivery
    # host even if Paperclip could construct one from a region alone.
    def s3_delivery_host(env)
      host = env['S3_HOSTNAME']
      return if host.blank?
      return host if env.key?('S3_ENDPOINT')
      return if env['S3_BUCKET'].blank?

      "#{env['S3_BUCKET']}.#{host}"
    end

    def dedicated?(origin)
      origin == cdn || storage.include?(origin)
    end

    def dedicated_origin(value)
      return if value.blank?

      uri = parse(value.match?(%r{\A(?:https?:)?//}i) ? value : "https://#{value}")
      return unless uri && !uri.query && !uri.fragment && !@hosts.include?(uri.host.downcase) && Hostname.normalize(uri.host).ok?

      uri.origin.downcase
    end

    def other_entrance?(item)
      uri = parse(item) if item.is_a?(String)
      uri && @hosts.include?(uri.host.downcase)
    end

    def parse(value)
      uri = URI.parse(value.start_with?('//') ? "https:#{value}" : value)
      return unless uri.is_a?(URI::HTTPS) && uri.host.present? && uri.userinfo.nil?

      uri
    rescue URI::InvalidURIError
      nil
    end
  end
end
