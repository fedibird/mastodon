# frozen_string_literal: true

module WebUiDomains
  # Only a verified RequestContext may supply the origin. The token carries
  # the obligation to check the activation even if that row has disappeared.
  module TokenBinding
    def self.allowed?(token, context)
      return !context unless token.requires_session?
      return false unless context && token.accessible? && token.resource_owner_id

      SessionActivation.where(access_token_id: token.id).limit(2).pluck(:user_id, :issued_origin) ==
        [[token.resource_owner_id, context.access_origin]]
    end

    # Doorkeeper's reuse_access_token and the Push fallback both go through
    # this lookup. Revocation and account-wide cleanup must still see all rows.
    module Reuse
      def find_matching_token(relation, *args)
        super(relation&.where(requires_session: nil), *args)
      end
    end
  end
end
