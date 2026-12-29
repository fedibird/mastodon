# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Admin::DashboardController, type: :controller do
  render_views

  let(:viewer) { user_with_role('Owner') }
  let(:stop) { (Time.now.to_i - 15) / 60 }

  before do
    allow(Time).to receive(:now).and_return(Time.now.utc.change(sec: 30))
    sign_in viewer
    allow(Admin::SystemCheck).to receive(:perform).and_return([])
    allow(OnlineActivityMinute).to receive(:enabled?).and_return(true)
  end

  it 'returns a private, bounded chart with missing minutes absent and zeros intact' do
    [stop - 61, stop - 60, stop - 1, stop].each do |minute|
      OnlineActivityMinute.create!(minute: minute, streaming: 123, api: 9, reading: 0, interaction: 7)
    end
    get :index, params: { online_hours: '99999999999999999' }
    expect(response).to have_http_status(:ok)
    expect(response.headers['Cache-Control']).to include('no-store')
    chart = Nokogiri::HTML(response.body).at_css('#online-activity')
    expect(chart['data-size']).to eq('60')
    expect(JSON.parse(chart['data-rows'])).to eq([[stop - 60, 123, 9, 0, 7], [stop - 1, 123, 9, 0, 7]])
    expect(chart.css('.online-activity__card').size).to eq(4)
    expect(chart.at_css('.online-activity__time')['dir']).to eq('ltr')
    expect(chart.at_css('input[type="range"]')['dir']).to eq('ltr')
  end

  it 'shows an empty state and restricts navigation to the retention period' do
    get :index, params: { online_hours: '24', online_before: '1' }
    chart = Nokogiri::HTML(response.body).at_css('#online-activity')
    expect(chart['data-size']).to eq('1440')
    expect(chart['data-start'].to_i).to be_within(1).of(Time.now.to_i / 60 - 43_200)
    expect(chart.at_css('.online-activity__empty')).to be_present
  end

  it 'avoids history queries when disabled' do
    allow(OnlineActivityMinute).to receive(:enabled?).and_return(false)
    expect(Admin::OnlineActivityChart).not_to receive(:new)
    get :index
    expect(response).to have_http_status(:ok)
    expect(response.body).not_to include('id="online-activity"')
  end

  it 'keeps consecutive windows adjacent and rejects malformed parameters' do
    chart = Admin::OnlineActivityChart.new(hours: '6', before: ['0'])
    expect(chart.size).to eq(360)
    older = Admin::OnlineActivityChart.new(hours: '6', before: chart.previous_stop.to_s)
    expect(older.stop_minute).to eq(chart.start_minute)
    expect(older.next_stop).to eq(chart.stop_minute)
  end

  context 'without dashboard access' do
    let(:viewer) { Fabricate(:user) }

    it 'authorizes before looking up counts' do
      expect(Admin::OnlineActivityChart).not_to receive(:new)
      get :index
      expect(response).to have_http_status(:forbidden)
      expect(response.body).not_to include('online-activity')
    end
  end
end
