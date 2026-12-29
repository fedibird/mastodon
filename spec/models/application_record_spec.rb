# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ApplicationRecord do
  it 'uses the default mode for records cached before strict loading modes existed' do
    account = Account.new
    account.remove_instance_variable(:@strict_loading_mode)
    expect(account.strict_loading_mode).to eq(:all)
  end

  it 'preserves an explicit strict loading mode' do
    account = Account.new
    account.strict_loading!(mode: :n_plus_one_only)
    expect(account.strict_loading_mode).to eq(:n_plus_one_only)
  end
end
