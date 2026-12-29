# frozen_string_literal: true

module Vite
  # Premailer strategy for the one stylesheet linked by the mailer layout.
  # Resolve the file from the pinned manifest, never from a URL in the message.
  class MailerStylesheet
    def initialize(root, asset, asset_host)
      file = root.join(asset.path.delete_prefix('/'))
      raise ArgumentError, 'Expected a regular Vite mailer stylesheet' unless file.lstat.file?

      css = file.binread
      raise ArgumentError, 'Vite mailer stylesheet SHA-256 mismatch' unless "sha256-#{Digest::SHA256.base64digest(css)}" == asset.integrity

      url = File.join(asset_host, asset.path)
      @urls = [asset.path, url].freeze
      # Vite emits relative font URLs next to the CSS. Email has no CSS base URL.
      @css = css.force_encoding('UTF-8').gsub(%r{url\((['"]?)\./}) { "url(#{Regexp.last_match(1)}#{File.dirname(url)}/" }.freeze
      freeze
    end

    def load(url)
      @css if @urls.include?(url)
    end
  end
end
