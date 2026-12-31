# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'HTTP.rb URI error compatibility' do
  it 'reports malformed WebFinger destinations as Webfinger errors' do
    url = 'https://remote.test/.well-known/webfinger?resource=acct:example@remote.test'
    stub_request(:get, url).to_raise(HTTP::URI::InvalidError)

    expect { Webfinger.new('acct:example@remote.test').perform }.to raise_error(Webfinger::Error, /Invalid URI/)
    expect(a_request(:get, url)).to have_been_made.once
  end

  it 'treats malformed discovery redirects as an unavailable oEmbed endpoint' do
    url = 'https://remote.test/article'
    stub_request(:get, url).to_raise(HTTP::URI::InvalidError)

    expect(FetchOEmbedService.new.call(url)).to be_nil
    expect(a_request(:get, url)).to have_been_made.once
  end

  it 'rejects a malformed remote attachment redirect without raising or assigning a file' do
    url = 'https://remote.test/image'
    stub_request(:get, url).to_raise(HTTP::URI::InvalidError)
    attachment = MediaAttachment.new

    expect(attachment.download_file!(url)).to be_nil
    expect(attachment.file_file_name).to be_nil
    expect(a_request(:get, url)).to have_been_made.once
  end
end
