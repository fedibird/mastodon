# frozen_string_literal: true

require 'rails_helper'

RSpec.describe RSSBuilder do
  it 'serializes SafeBuffer text as XML text in the channel and items' do
    text = ActiveSupport::SafeBuffer.new('A & B <tag>')
    link = ActiveSupport::SafeBuffer.new('https://example.org/?a=1&b=2')
    feed = described_class.new.title(text).description(text).link(link).image(link).logo(link)
    feed.item { |item| item.title(text).description(text).link(link) }

    xml = Nokogiri::XML(feed.to_xml, &:strict)
    expect(xml.xpath('//title[not(parent::image)] | //description').map(&:text)).to eq([text] * 4)
    expect(xml.xpath('//link[not(parent::image)] | //guid | //url').map(&:text)).to eq([link] * 4)
  end
end
