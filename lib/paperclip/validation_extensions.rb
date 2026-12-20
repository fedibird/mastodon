# frozen_string_literal: true

# Monkey-patch various Paperclip validators for Ruby 3.0 compatibility

module Paperclip
  module Validators
    module AttachmentContentTypeValidatorExtensions
      def mark_invalid(record, attribute, types)
        record.errors.add attribute, :invalid, **options.merge({ types: types.join(', ') })
      end
    end

    module AttachmentPresenceValidatorExtensions
      def validate_each(record, attribute, _value)
        if record.send("#{attribute}_file_name").blank?
          record.errors.add(attribute, :blank, **options)
        end
      end
    end

    module AttachmentFileNameValidatorExtensions
      def mark_invalid(record, attribute, patterns)
        record.errors.add attribute, :invalid, options.merge({ names: patterns.join(', ') })
      end
    end
  end
end

Paperclip::Validators::AttachmentContentTypeValidator.prepend(Paperclip::Validators::AttachmentContentTypeValidatorExtensions)
Paperclip::Validators::AttachmentPresenceValidator.prepend(Paperclip::Validators::AttachmentPresenceValidatorExtensions)
Paperclip::Validators::AttachmentFileNameValidator.prepend(Paperclip::Validators::AttachmentFileNameValidatorExtensions)
