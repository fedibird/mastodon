# frozen_string_literal: true

module Admin::CustomEmojisHelper
  def custom_emoji_image_hint
    types = CustomEmoji::IMAGE_MIME_TYPES - CustomEmoji::IMAGE_CONVERTIBLE_MIME_TYPES
    # A byte is 1/1024 KiB, so ten decimal places preserve the exact limit.
    limit = number_with_precision(CustomEmoji::LOCAL_LIMIT.fdiv(1.kilobyte), precision: 10, strip_insignificant_zeros: true)

    t('admin.custom_emojis.image_hint', kbsize: limit, types: types.map { |type| type.delete_prefix('image/').upcase }.join(', '))
  end
end
