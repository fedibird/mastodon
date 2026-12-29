# frozen_string_literal: true

require 'net/ldap'
require 'devise/strategies/authenticatable'

module Devise
  module Strategies
    class TwoFactorLdapAuthenticatable < Authenticatable
      def valid?
        valid_for_params_auth? && mapping.to.respond_to?(:authenticate_with_ldap)
      end

      def authenticate!
        resource = mapping.to.authenticate_with_ldap(params[scope])

        if resource && !resource.two_factor_enabled?
          success!(resource)
        else
          fail(:invalid)
        end
      end

      protected

      def valid_params?
        super && params[scope][:password].present?
      end
    end
  end
end

Warden::Strategies.add(:two_factor_ldap_authenticatable, Devise::Strategies::TwoFactorLdapAuthenticatable)
