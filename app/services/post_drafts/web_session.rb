# frozen_string_literal: true

module PostDrafts
  # Adds the draft scopes to one WebUI session token. External application
  # tokens are never rewritten. A session created before the user
  # was admitted keeps `read write follow` until the next full page load
  # runs this, or until the user signs in again. Signing in while admitted
  # mints the scopes on the new session token directly.
  #
  # Turning the flag off, or removing a tester, does not strip draft scopes
  # from a web token that already has them and does not revoke it. The WebUI
  # stops calling because the page flag is off. The post-draft API keeps
  # accepting any token that was explicitly granted the scopes, including
  # external OAuth tokens. That contract is unchanged.
  module WebSession
    READ_SCOPE = 'read:post_drafts'
    WRITE_SCOPE = 'write:post_drafts'
    Result = Struct.new(:enabled, :reason, keyword_init: true)

    class << self
      def prepare(session_activation)
        return Result.new(enabled: false, reason: 'missing_scope') if session_activation.nil?

        # An open tab keeps the flag it loaded until the next full page load.
        # This is not a live kill switch. Turning the setting off stops the
        # next page, and it does not revoke an external OAuth token.
        unless Feature.permitted?(session_activation.user)
          return Result.new(enabled: false, reason: disabled_reason)
        end

        enabled = false
        reason = nil

        begin
          SessionActivation.transaction do
            locked = SessionActivation.lock.find_by(id: session_activation.id)

            unless locked && locked.user_id == session_activation.user_id && locked.issued_origin == session_activation.issued_origin
              reason = 'missing_scope'
              next
            end

            unless Feature.permitted?(locked.user)
              reason = disabled_reason
              next
            end

            # Re-read both rows under lock. Another tab may already have rotated
            # the grant, or a revocation may have won while we were waiting.
            token = Doorkeeper::AccessToken.lock.find_by(id: locked.access_token_id)

            unless usable_grant?(locked, token)
              reason = 'missing_scope'
              next
            end

            if granted?(token)
              session_activation.access_token = token
              enabled = true
              next
            end

            issued_at = Time.current
            remaining = (token.created_at + token.expires_in - issued_at).floor if token.expires_in
            if remaining && remaining <= 0
              reason = 'missing_scope'
              next
            end

            session_activation.access_token = rotate!(locked, token, issued_at, remaining)
            enabled = true
          end
        rescue ActiveRecord::ActiveRecordError
          session_activation.association(:access_token).reset
          return Result.new(enabled: false, reason: 'missing_scope')
        end

        return Result.new(enabled: true, reason: nil) if enabled

        Result.new(enabled: false, reason: reason || 'missing_scope')
      end

      def granted?(token)
        token.scopes.exists?(READ_SCOPE) && token.scopes.exists?(WRITE_SCOPE)
      end

      def scope_list(base)
        names = Array(base).map(&:to_s)
        names << READ_SCOPE unless names.include?(READ_SCOPE)
        names << WRITE_SCOPE unless names.include?(WRITE_SCOPE)
        names
      end

      private

      def disabled_reason
        Feature.enabled? ? 'not_admitted' : 'disabled'
      end

      def usable_grant?(activation, token)
        return false unless token&.accessible? && token.resource_owner_id == activation.user_id
        return false unless token.requires_session == (activation.issued_origin.present? ? true : nil)

        token.application_id == Doorkeeper::Application.find_by(superapp: true)&.id
      end

      def rotate!(session_activation, token, issued_at, remaining)
        replacement = Doorkeeper::AccessToken.create!(
          application_id: token.application_id,
          resource_owner_id: token.resource_owner_id,
          scopes: scope_list(token.scopes).join(' '),
          created_at: issued_at,
          expires_in: remaining,
          requires_session: token.requires_session,
          use_refresh_token: false
        )
        # Web Push authorizes updates against the session's current grant.
        # Only move this session's own subscription, in the same transaction.
        if session_activation.web_push_subscription_id
          subscription = Web::PushSubscription.lock.find_by(id: session_activation.web_push_subscription_id,
                                                           user_id: session_activation.user_id, access_token_id: token.id)
          subscription&.update!(access_token: replacement)
        end
        session_activation.update!(access_token: replacement)
        token.revoke
        replacement
      end
    end
  end
end
