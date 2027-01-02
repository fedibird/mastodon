# frozen_string_literal: true

module Paperclip
  class ResponseWithLimitAdapter < AbstractAdapter
    def self.register
      Paperclip.io_adapters.register self do |target|
        target.is_a?(ResponseWithLimit)
      end
    end

    def initialize(target, options = {})
      super
      cache_current_values
    end

    private

    def cache_current_values
      # For preview images, do not let the URL or Content-Disposition select
      # a decoder through the temporary file's extension.
      @original_filename = @target.allowed_image_types ? 'preview' : truncated_filename
      @tempfile = copy_to_tempfile(@target)
      if @target.allowed_image_types
        validate_image
      else
        @content_type = ContentTypeDetector.new(@tempfile.path).detect
      end
    rescue StandardError
      @tempfile&.close(true)
      raise
    end

    def validate_image
      type = FastImage.type(@tempfile.path)
      @content_type = { jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' }[type]
      detected_type = Marcel::MimeType.for(Pathname.new(@tempfile.path))
      detected_type = 'image/png' if detected_type == 'image/apng'
      raise Paperclip::Error, 'Unsupported preview image format' unless @target.allowed_image_types.include?(@content_type) && detected_type == @content_type

      width, height = FastImage.size(@tempfile.path)
      limit = type == :gif ? Attachmentable::GIF_MATRIX_LIMIT : Attachmentable::MAX_MATRIX_LIMIT
      raise Mastodon::DimensionsValidationError, 'Invalid preview image dimensions' unless width&.positive? && height&.positive? && width * height <= limit

      @original_filename = "preview.#{type}"
    end

    def copy_to_tempfile(source)
      bytes_read = 0

      source.response.body.each do |chunk|
        bytes_read += chunk.bytesize

        destination.write(chunk)
        chunk.clear

        raise Mastodon::LengthValidationError if bytes_read > source.limit
      end

      destination.rewind
      destination
    rescue StandardError
      destination.close(true)
      raise
    ensure
      source.response.connection.close
    end

    def truncated_filename
      filename = filename_from_content_disposition.presence || filename_from_path.presence || 'data'
      extension = File.extname(filename)
      basename = File.basename(filename, extension)
      [basename[...20], extension[..4]].compact_blank.join
    end

    def filename_from_content_disposition
      disposition = @target.response.headers['content-disposition']
      disposition&.match(/filename="([^"]*)"/)&.captures&.first
    end

    def filename_from_path
      @target.response.uri.path.split('/').last
    end
  end
end
