# frozen_string_literal: true

require 'rails_helper'

RSpec.describe RSS::TagSerializer do
  describe '.render' do
    it 'serializes the translated hashtag description as plain XML text' do
      tag = Tag.new(name: 'test')

      I18n.with_locale(:ja) do
        xml = described_class.render(tag, [])
        description = Nokogiri::XML(xml, &:strict).at_xpath('/rss/channel/description')

        expect(description.text).to include('#test')
        expect(description.text).not_to include('<strong>')
        expect(description.element_children).to be_empty
      end
    end
  end
end
