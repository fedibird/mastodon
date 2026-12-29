# frozen_string_literal: true

module WebUiDomains
  class SessionResolver
    def initialize(warden)
      @warden = warden
      @origin = warden.request.get_header(Entrance::ORIGIN)
      @key = @origin ? '__Host-session_id' : '_session_id'
    end

    def resolve(user)
      return unless user

      id = @warden.cookies.signed[@key]
      id ||= @warden.raw_session['auth_id'] unless @origin
      return unless id.is_a?(String) && id.present?

      sessions = user.session_activations
      return sessions.find_by(session_id: id, issued_origin: nil) unless @origin

      # Read the activation and grant in one snapshot. A second SELECT could
      # see the old grant revoked after another tab rotated the session.
      activation = sessions.eager_load(:access_token).find_by(session_id: id, issued_origin: @origin)
      return unless activation&.access_token&.requires_session?
      return unless activation.access_token.resource_owner_id == user.id && activation.access_token.accessible?

      activation
    end

    def establish(user)
      id = resolve(user)&.session_id unless @origin
      persist(id || user.activate_session(@warden.request))
    end

    def restore(user)
      activation = resolve(user)
      unless activation
        @warden.logout
        throw :warden, message: :unauthenticated
      end

      ip = @warden.request.remote_ip
      activation.update(ip: ip) if activation.ip != ip
      persist(activation.session_id)
    end

    def logout(user)
      activation = resolve(user)
      if @origin && activation
        Ceremony.new(@origin, :registration, user.id, activation.id, @warden.raw_session).consume
      end
      activation&.destroy!
      @warden.cookies.delete(@key, path: '/', secure: secure?)
    end

    private

    def secure?
      @origin.present? || Rails.env.production? || ENV['LOCAL_HTTPS'] == 'true'
    end

    def persist(id)
      @warden.cookies.signed[@key] = {
        value: id, expires: 1.year.from_now, path: '/', httponly: true, secure: secure?, same_site: :lax
      }
    end
  end
end
