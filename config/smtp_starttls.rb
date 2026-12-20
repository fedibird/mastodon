# frozen_string_literal: true

module SmtpStarttls
  def self.enabled?(key, env = ENV)
    case env[key]&.strip&.downcase
    when nil, '', 'true', '1' then true
    when 'false', '0' then false
    else raise ArgumentError, "#{key} must be true or false"
    end
  end
end
