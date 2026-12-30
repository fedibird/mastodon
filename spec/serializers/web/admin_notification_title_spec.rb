# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Web::NotificationSerializer, 'admin notification titles' do
  let(:sender) { Fabricate(:account, display_name: 'Alex') }

  around { |example| I18n.with_locale(:en) { example.run } }

  it 'names the reporter' do
    report = Fabricate(:report, account: sender)
    notification = Fabricate(:notification, activity: report, type: :'admin.report', from_account: sender)

    expect(described_class.new(notification).title).to eq 'Alex reported a post'
  end

  it 'names the newly registered account' do
    notification = Fabricate(:notification, activity: sender, type: :'admin.sign_up', from_account: sender)

    expect(described_class.new(notification).title).to eq 'Alex signed up'
  end
end
