# frozen_string_literal: true

require 'rails_helper'
require Rails.root.join('lib/vite/mailer_stylesheet')

RSpec.describe Premailer::Rails::Hook do
  let(:css) { 'p { color: #123456; }' }

  around do |example|
    original = Premailer::Rails.config[:strategies]
    example.run
  ensure
    Premailer::Rails.config[:strategies] = original
  end

  def mail_with_stylesheet(url)
    Mail.new(content_type: 'text/html; charset=UTF-8', body: %(<html><head><link rel="stylesheet" href="#{url}"></head><body><p>日本語</p></body></html>))
  end

  it 'inlines the local stylesheet in the application Webpacker strategy' do
    Dir.mktmpdir do |root|
      Pathname.new(root).join('public').mkdir
      Pathname.new(root).join('public/mailer.css').write(css)
      allow(Rails).to receive(:root).and_return(Pathname.new(root))
      allow(Webpacker.dev_server).to receive(:running?).and_return(false)
      Premailer::Rails.config[:strategies] = [PremailerWebpackStrategy]
      mail = mail_with_stylesheet('/mailer.css')

      described_class.perform(mail)

      expect(Nokogiri::HTML(mail.decoded).at_css('p')['style']).to include('#123456')
      expect(mail.decoded).to include('日本語')
    end
  end

  it 'inlines the pinned Vite strategy and rejects an unapproved stylesheet URL' do
    Dir.mktmpdir do |root|
      file = Pathname.new(root).join('mailer.css')
      file.write(css)
      asset = Struct.new(:path, :integrity).new('/mailer.css', "sha256-#{Digest::SHA256.base64digest(css)}")
      Premailer::Rails.config[:strategies] = [Vite::MailerStylesheet.new(Pathname.new(root), asset, 'https://cdn.example.test')]
      mail = mail_with_stylesheet('https://cdn.example.test/mailer.css')

      described_class.perform(mail)

      expect(Nokogiri::HTML(mail.decoded).at_css('p')['style']).to include('#123456')
      expect(mail.decoded).to include('日本語')
      expect { described_class.perform(mail_with_stylesheet('https://other.example.test/mailer.css')) }.to raise_error(Premailer::Rails::CSSHelper::FileNotFound)
      expect(a_request(:get, 'https://other.example.test/mailer.css')).not_to have_been_made
    end
  end
end
