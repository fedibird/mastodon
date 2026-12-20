# frozen_string_literal: true

require 'rails_helper'

describe Settings::TwoFactorAuthenticationMethodsController do
  render_views

  let(:user) { Fabricate(:user) }

  describe 'POST #disable' do
    before do
      user.update!(otp_secret: User.generate_otp_secret, otp_required_for_login: true)
      user.generate_otp_backup_codes!
      user.save!
      sign_in user, scope: :user
    end

    it 'keeps the enrolled factor and codes without a recent challenge' do
      expect do
        post :disable
      end.to_not change { [user.reload.otp_enabled?, user.otp_secret, user.otp_backup_codes] }

      expect(response).to render_template('auth/challenges/new')
    end

    it 'removes the factor and codes after a recent challenge' do
      post :disable, session: { challenge_passed_at: Time.now.utc }

      expect(response).to redirect_to(settings_otp_authentication_path)
      expect(user.reload.otp_enabled?).to be false
      expect(user.otp_secret).to be_nil
      expect(user.otp_backup_codes).to be_empty
    end
  end

  describe 'GET #index' do
    context 'when signed in' do
      before do
        sign_in user, scope: :user
      end

      describe 'when user has enabled otp' do
        before do
          user.update(otp_required_for_login: true)
        end

        it 'returns http success' do
          get :index

          expect(response).to have_http_status(200)
        end
      end

      describe 'when user has not enabled otp' do
        before do
          user.update(otp_required_for_login: false)
        end

        it 'redirects to enable otp' do
          get :index

          expect(response).to redirect_to(settings_otp_authentication_path)
        end
      end
    end

    context 'when not signed in' do
      it 'redirects' do
        get :index

        expect(response).to redirect_to '/auth/sign_in'
      end
    end
  end
end
