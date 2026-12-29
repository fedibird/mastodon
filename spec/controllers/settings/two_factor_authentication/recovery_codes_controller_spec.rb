# frozen_string_literal: true

require 'rails_helper'

describe Settings::TwoFactorAuthentication::RecoveryCodesController do
  render_views

  describe 'POST #create' do
    context 'with an existing set of recovery codes' do
      let(:user) { Fabricate(:user, otp_secret: User.generate_otp_secret, otp_required_for_login: true) }

      before do
        @previous_code = user.generate_otp_backup_codes!.first
        user.save!
        sign_in user, scope: :user
      end

      it 'keeps the previous codes until the password challenge passes' do
        expect do
          post :create, session: { challenge_passed_at: 2.hours.ago.utc }
        end.to_not change { user.reload.otp_backup_codes }

        expect(response).to render_template('auth/challenges/new')
        expect(assigns(:recovery_codes)).to be_nil
      end

      it 'replaces the codes and accepts a displayed code only once' do
        post :create, session: { challenge_passed_at: Time.now.utc }

        expect(response).to have_http_status(200)
        expect(response).to render_template(:index)
        expect(flash[:notice]).to eq 'Recovery codes successfully regenerated'
        codes = Nokogiri::HTML(response.body).css('ol.recovery-codes samp').map(&:text)
        expect(codes.size).to eq 10
        expect(codes).to eq assigns(:recovery_codes)
        expect(user.reload.invalidate_otp_backup_code!(@previous_code)).to be false
        expect(user.invalidate_otp_backup_code!(codes.first)).to be true
        user.save!
        expect(user.reload.invalidate_otp_backup_code!(codes.first)).to be false
      end
    end

    it 'redirects when not signed in' do
      post :create
      expect(response).to redirect_to '/auth/sign_in'
    end
  end
end
