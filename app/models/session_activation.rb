# frozen_string_literal: true
# == Schema Information
#
# Table name: session_activations
#
#  id                       :bigint(8)        not null, primary key
#  session_id               :string           not null
#  created_at               :datetime         not null
#  updated_at               :datetime         not null
#  user_agent               :string           default(""), not null
#  ip                       :inet
#  access_token_id          :bigint(8)
#  user_id                  :bigint(8)        not null
#  web_push_subscription_id :bigint(8)
#  issued_origin            :string
#

class SessionActivation < ApplicationRecord
  belongs_to :user, inverse_of: :session_activations
  belongs_to :access_token, class_name: 'Doorkeeper::AccessToken', dependent: :destroy, optional: true
  belongs_to :web_push_subscription, class_name: 'Web::PushSubscription', dependent: :destroy, optional: true

  delegate :token,
           to: :access_token,
           allow_nil: true

  def detection
    @detection ||= Browser.new(user_agent)
  end

  def browser
    detection.id
  end

  def platform
    detection.platform.id
  end

  attr_readonly :issued_origin
  validates :issued_origin, presence: true, unless: -> { issued_origin.nil? }

  before_create :assign_access_token
  before_save   :assign_user_agent
  before_destroy :refresh_dependents, prepend: true

  class << self
    def active?(id)
      id && where(session_id: id).exists?
    end

    def activate(**options)
      activation = create!(**options)
      purge_old
      activation
    end

    def deactivate(id)
      return unless id
      where(session_id: id).destroy_all
    end

    def purge_old
      order('created_at desc').offset(Rails.configuration.x.max_session_activations).destroy_all
    end

    def exclusive(id)
      where('session_id != ?', id).destroy_all
    end
  end

  private

  # Logout and bulk expiry may have loaded this row before another request
  # rotated the grant. Serialize with rotation before dependent: :destroy.
  def refresh_dependents
    return unless persisted?

    self.access_token_id, self.web_push_subscription_id = self.class.lock.where(id: id).pick(:access_token_id, :web_push_subscription_id)
    association(:access_token).reset
    association(:web_push_subscription).reset
  end

  def assign_user_agent
    self.user_agent = '' if user_agent.nil?
  end

  def assign_access_token
    attributes = access_token_attributes
    attributes.merge!(requires_session: true, use_refresh_token: false) if issued_origin
    self.access_token = Doorkeeper::AccessToken.create!(attributes)
  end

  def access_token_attributes
    {
      application_id: Doorkeeper::Application.find_by(superapp: true)&.id,
      resource_owner_id: user_id,
      scopes: web_session_scopes,
      expires_in: Doorkeeper.configuration.access_token_expires_in,
      use_refresh_token: Doorkeeper.configuration.refresh_token_enabled?,
    }
  end

  # Admitted browsers start with the draft scopes. Everyone else keeps the
  # historical web grant. This does not rewrite tokens that already exist.
  def web_session_scopes
    base = %w(read write follow)
    return base.join(' ') unless PostDrafts::Feature.permitted?(user)

    PostDrafts::WebSession.scope_list(base).join(' ')
  end
end
