# frozen_string_literal: true

require 'rails_helper'

RSpec.describe CustomEmoji, 'local image size' do
  subject(:emoji) do
    described_class.new(shortcode: 'test', image_file_name: 'test.png', image_content_type: 'image/png', image_file_size: size)
  end

  context 'one byte below the limit' do
    let(:size) { described_class::LOCAL_LIMIT - 1 }

    it 'accepts the image' do
      expect(emoji).to be_valid
    end
  end

  context 'at the exclusive limit' do
    let(:size) { described_class::LOCAL_LIMIT }

    it 'adds the size error to both the attachment and its size' do
      expect(emoji).not_to be_valid
      expect(emoji.errors.of_kind?(:image, :less_than)).to be(true)
      expect(emoji.errors.of_kind?(:image_file_size, :less_than)).to be(true)
    end
  end
end
