# frozen_string_literal: true

require 'sidekiq_unique_jobs/web' if ENV['ENABLE_SIDEKIQ_UNIQUE_JOBS_UI'] == true
require 'sidekiq-scheduler/web'

module RedirectWithVary
  def build_response(req)
    super.tap do |response|
      response.headers['Vary'] = 'Origin, Accept'
    end
  end
end

def redirect_with_vary(path)
  redirect(path, status: 301).extend(RedirectWithVary)
end

Rails.application.routes.draw do
  root 'home#index'

  mount LetterOpenerWeb::Engine, at: 'letter_opener' if Rails.env.development?

  get 'health', to: 'health#show'
  get 'oauth/bluesky/client-metadata', to: 'oauth/bluesky/client_metadata#show', as: :oauth_bluesky_client_metadata, defaults: { format: :json }
  get 'oauth/bluesky/jwks', to: 'oauth/bluesky/jwks#show', as: :oauth_bluesky_jwks, defaults: { format: :json }

  authenticate :user, lambda { |user| user.functional? && user.can?(:view_devops) } do
    mount Sidekiq::Web, at: 'sidekiq', as: :sidekiq
    mount PgHero::Engine, at: 'pghero', as: :pghero
  end

  use_doorkeeper do
    controllers authorizations: 'oauth/authorizations',
                authorized_applications: 'oauth/authorized_applications',
                token_info: 'oauth/token_info',
                tokens: 'oauth/tokens'
  end

  scope path: '.well-known' do
    scope module: :well_known do
      get 'host-meta', to: 'host_meta#show', as: :host_meta, defaults: { format: 'xml' }
      get 'nodeinfo', to: 'nodeinfo#index', as: :nodeinfo, defaults: { format: 'json' }
      get 'webfinger', to: 'webfinger#show', as: :webfinger
      get 'keybase-proof-config', to: 'keybase_proof_config#show'
    end
    get 'change-password', to: redirect('/auth/edit')
  end

  get '/nodeinfo/2.0', to: 'well_known/nodeinfo#show', as: :nodeinfo_schema

  get 'manifest', to: 'manifests#show', defaults: { format: 'json' }
  get 'intent', to: 'intents#show'
  get 'custom.css', to: 'custom_css#show', as: :custom_css

  resource :instance_actor, path: 'actor', only: [:show] do
    resource :inbox, only: [:create], module: :activitypub
    resource :outbox, only: [:show], module: :activitypub
  end

  devise_scope :user do
    get '/invite/:invite_code', to: 'auth/registrations#new', as: :public_invite

    namespace :auth do
      resource :setup, only: [:show, :update], controller: :setup
      resource :challenge, only: [:create], controller: :challenges
      get 'sessions/security_key_options', to: 'sessions#webauthn_options'
    end
  end

  devise_for :users, path: 'auth', format: false, controllers: {
    omniauth_callbacks: 'auth/omniauth_callbacks',
    sessions:           'auth/sessions',
    registrations:      'auth/registrations',
    passwords:          'auth/passwords',
    confirmations:      'auth/confirmations',
  }

  constraints ->(req) { req.format.nil? || req.format.html? } do
    get '/users/:username', to: redirect_with_vary('/@%{username}')
    get '/users/:username/following', to: redirect_with_vary('/@%{username}/following')
    get '/users/:username/followers', to: redirect_with_vary('/@%{username}/followers')
    get '/users/:username/statuses/:id', to: redirect_with_vary('/@%{username}/%{id}')
  end

  get '/authorize_follow', to: redirect { |_, request| "/authorize_interaction?#{request.params.to_query}" }

  resources :accounts, path: 'users', controller: 'activitypub/accounts', only: [:show], param: :username do
    get :remote_follow,  to: 'remote_follow#new'
    post :remote_follow, to: 'remote_follow#create'

    resources :statuses, controller: 'activitypub/statuses', only: [:show] do
      member do
        get :activity
        get :embed
      end

      resources :replies, only: [:index], module: :activitypub
      resources :references, only: [:index], module: :activitypub
      resources :emoji_reactions, only: [:index], module: :activitypub
    end

    resources :followers, only: [:index], controller: 'activitypub/follower_accounts'
    resources :following, only: [:index], controller: 'activitypub/following_accounts'
    resource :follow, only: [:create], controller: :account_follow
    resource :unfollow, only: [:create], controller: :account_unfollow

    resource :outbox, only: [:show], module: :activitypub
    resource :inbox, only: [:create], module: :activitypub
    resource :claim, only: [:create], module: :activitypub
    resources :collections, only: [:show], module: :activitypub
    resource :followers_synchronization, only: [:show], module: :activitypub
  end

  resource :inbox, only: [:create], module: :activitypub
  resources :contexts, only: [:show], module: :activitypub

  constraints(username: %r{[^@/.]+}) do
    with_options to: 'accounts#show' do
      get '/@:username', as: :short_account
      get '/@:username/with_replies', as: :short_account_with_replies
      get '/@:username/media', as: :short_account_media
      get '/@:username/tagged/:tag', as: :short_account_tag
      get '/@:username/tagged/:tag/media', as: :short_account_tag_media
    end
  end

  constraints(account_username: %r{[^@/.]+}) do
    get '/@:account_username/following', to: 'following_accounts#index', as: :short_account_following_index
    get '/@:account_username/followers', to: 'follower_accounts#index', as: :short_account_followers_index
    get '/@:account_username/:id', to: 'statuses#show', as: :short_account_status
    get '/@:account_username/:id/history', to: 'statuses#history', as: :history_short_account_status
    get '/@:account_username/:id/embed', to: 'statuses#embed', as: :embed_short_account_status
    get '/@:account_username/:id/references', to: 'statuses#references', as: :references_short_account_status
  end

  get  '/interact/:id', to: 'remote_interaction#new', as: :remote_interaction
  post '/interact/:id', to: 'remote_interaction#create'

  get '/explore', to: 'directories#index', as: :explore
  get '/server_explore', to: 'server_directories#index', as: :server_explore
  get '/settings', to: redirect('/settings/profile')

  namespace :settings do
    resource :profile, only: [:show, :update] do
      resources :pictures, only: :destroy
    end

    get :preferences, to: redirect('/settings/preferences/appearance')

    namespace :preferences do
      resource :appearance, only: [:show, :update], controller: :appearance
      resource :composer, only: [:show, :update], controller: :composer
      resource :notifications, only: [:show, :update]
      resource :safety, only: [:show, :update], controller: :safety
      resource :other, only: [:show, :update], controller: :other
    end

    namespace :custom_emojis do
      resource :settings, only: [:show, :update]
      resource :personal_set, only: :show, controller: :personal_sets
      resource :mutes, only: :show, controller: :mutes
    end

    # Old settings paths. String redirects ignore the request query string,
    # and these actions do not read a submitted secret.
    get 'external_credentials', to: redirect('/settings/external_services', status: 302)
    post 'deepl_credentials', to: redirect('/settings/external_services/deepl', status: 303)
    delete 'deepl_credentials/:id', to: redirect('/settings/external_services/deepl', status: 303)

    resources :external_services, only: [:index, :new]
    get 'external_services/rss', to: 'external_services/rss#show', as: :external_services_rss
    post 'external_services/rss/subscriptions', to: 'external_services/rss_subscriptions#create', as: :external_services_rss_subscriptions
    post 'external_services/rss/subscriptions/:id/pause', to: 'external_services/rss_subscriptions#pause', as: :pause_external_services_rss_subscription
    post 'external_services/rss/subscriptions/:id/resume', to: 'external_services/rss_subscriptions#resume', as: :resume_external_services_rss_subscription
    delete 'external_services/rss/subscriptions/:id', to: 'external_services/rss_subscriptions#destroy', as: :external_services_rss_subscription
    get 'external_services/rss/subscription_deletions/:id', to: 'external_services/rss_subscription_deletions#show', as: :external_services_rss_subscription_deletion
    post 'external_services/rss/subscription_deletions/:id/retry', to: 'external_services/rss_subscription_deletions#retry', as: :retry_external_services_rss_subscription_deletion
    post 'external_services/rss/subscription_deletions/:id/dismiss', to: 'external_services/rss_subscription_deletions#dismiss', as: :dismiss_external_services_rss_subscription_deletion
    patch 'external_services/rss/subscriptions/:id/feed_routes', to: 'external_services/rss_feed_routes#update', as: :external_services_rss_subscription_feed_routes
    patch 'external_services/rss/subscriptions/:id/presentation', to: 'external_services/rss_subscriptions#update', as: :external_services_rss_subscription_presentation
    post 'external_services/feed_route_lists', to: 'external_services/feed_route_lists#create', as: :external_services_feed_route_lists
    get 'external_services/bluesky', to: 'external_services/bluesky#show', as: :external_services_bluesky
    post 'external_services/bluesky/authorize', to: 'external_services/bluesky_authorizations#create', as: :external_services_bluesky_authorize
    get 'external_services/bluesky/callback', to: 'external_services/bluesky_callbacks#show', as: :external_services_bluesky_callback
    delete 'external_services/bluesky/identities/:id', to: 'external_services/bluesky_identities#destroy', as: :external_services_bluesky_identity
    post 'external_services/bluesky/identities/:id/check', to: 'external_services/bluesky_identities#check', as: :check_external_services_bluesky_identity
    get 'external_services/deepl', to: 'external_services/deepl#show', as: :external_services_deepl
    post 'external_services/deepl/credential', to: 'external_services/deepl_credentials#create', as: :external_services_deepl_credential
    delete 'external_services/deepl/credentials/:id', to: 'external_services/deepl_credentials#destroy', as: :external_services_deepl_credential_record

    resource :import, only: [:show, :create]
    resource :export, only: [:show, :create]

    namespace :exports, constraints: { format: :csv } do
      resources :follows, only: :index, controller: :following_accounts
      resources :blocks, only: :index, controller: :blocked_accounts
      resources :mutes, only: :index, controller: :muted_accounts
      resources :lists, only: :index, controller: :lists
      resources :domain_blocks, only: :index, controller: :blocked_domains
      resources :bookmarks, only: :index, controller: :bookmarks
      resources :account_subscribings, only: :index, controller: :account_subscribings
    end

    resources :two_factor_authentication_methods, only: [:index] do
      collection do
        post :disable
      end
    end

    resource :otp_authentication, only: [:show, :create], controller: 'two_factor_authentication/otp_authentication'

    resources :webauthn_credentials, only: [:index, :new, :create, :destroy],
              path: 'security_keys',
              controller: 'two_factor_authentication/webauthn_credentials' do

      collection do
        get :options
      end
    end

    namespace :two_factor_authentication do
      resources :recovery_codes, only: [:create]
      resource :confirmation, only: [:new, :create]
    end

    resources :identity_proofs, only: [:index, :new, :create, :destroy]

    resources :applications, except: [:edit] do
      member do
        post :regenerate
      end
    end

    resource :delete, only: [:show, :destroy]
    resource :migration, only: [:show, :create]

    namespace :migration do
      resource :redirect, only: [:new, :create, :destroy]
    end

    resources :aliases, only: [:index, :create, :destroy]
    resources :sessions, only: [:destroy]
    resources :featured_tags, only: [:index, :create, :destroy]
    resources :favourite_domains, only: [:index, :create, :destroy]
    resources :favourite_tags, only: [:index, :create, :destroy]
    resources :posting_identity_links, only: [:index, :create] do
      member do
        post :cancel
      end
    end
    resource :posting_identity_approval, only: [:new, :create] do
      post :preview
    end
    resources :posting_identity_request_allowances, only: [:create] do
      member do
        post :revoke
      end
    end
    resources :posting_identity_grants, only: [] do
      member do
        post :revoke
        post :unlink
      end
    end
    resources :group_creation_requests, only: [:index, :new, :create, :show] do
      collection do
        post :confirm
        get :review
        get :draft_icon, format: false
        delete :draft, action: :destroy_draft
      end
      member do
        post :cancel
        get :icon, format: false
      end
    end
    resources :managed_groups, only: [:index, :show] do
      member do
        post :appoint_moderator
        post :revoke_moderator
        post :resign_moderator
        post :offer_transfer
        post :cancel_transfer
      end
    end
    post 'group_owner_transfer_offers/:offer_id/accept', to: 'managed_groups#accept_transfer', as: :accept_group_owner_transfer_offer
    resources :user_posting_contexts, except: [:show] do
      member do
        post :duplicate
        get :confirm_destroy
      end
      collection do
        post :preview
        post :update_usual
      end
    end
    resources :user_posting_context_assignments, only: [:index] do
      member do
        post :release
        post :decline
      end
    end
    resources :follow_tags, except: [:show]
    resources :account_subscribes, except: [:show]
    resources :domain_subscribes, except: [:show]
    resources :keyword_subscribes, except: [:show]
    resources :login_activities, only: [:index]
  end

  resources :media, only: [:show] do
    get :player
  end

  resources :tags,   only: [:show]
  resources :emojis, only: [:show]
  resources :emoji_reactions, only: [:show]
  resources :invites, only: [:index, :create, :destroy]
  resources :filters, except: [:show] do
    resources :statuses, only: [:index], controller: 'filters/statuses' do
      collection do
        post :batch
      end
    end
  end
  resources :generators, only: [:show]
  resource :relationships, only: [:show, :update]
  resource :statuses_cleanup, controller: :statuses_cleanup, only: [:show, :update]
  resource :first_aid, controller: :first_aid, only: [:show] do
    post :reset_server_settings
    post :reset_web_settings
    post :reset_frequently_used_emojis
    post :reset_counters
    post :reset_home_feed
  end

  get '/public', to: 'public_timelines#show', as: :public_timeline
  get '/external_source_icons/:id/:fingerprint', to: 'external_source_icons#show', as: :external_source_icon, format: false, constraints: { id: /\d+/, fingerprint: /[0-9a-f]{64}/ }
  get '/media_proxy/:id/(*any)', to: 'media_proxy#show', as: :media_proxy, format: false
  get '/backups/:id/download', to: 'backups#download', as: :download_backup, format: false

  resource :authorize_interaction, only: [:show, :create]
  resource :share, only: [:show, :create]

  namespace :admin do
    get '/dashboard', to: 'dashboard#index'

    resources :domain_allows, only: [:new, :create, :show, :destroy]
    resources :domain_blocks, only: [:new, :create, :show, :destroy, :update, :edit]

    resources :email_domain_blocks, only: [:index, :new, :create, :destroy]
    resources :action_logs, only: [:index]
    resources :moderation_evidence_snapshots, only: [:index, :show], path: 'moderation_evidence'
    resources :moderation_metrics, only: [:show], path: 'moderation_metrics'
    resources :warning_presets, except: [:new]

    resources :announcements, except: [:show] do
      member do
        post :publish
        post :unpublish
      end
    end

    resource :settings, only: [:edit, :update]
    resource :external_content_settings, only: [:edit, :update]
    resources :site_uploads, only: [:destroy]

    resources :invites, only: [:index, :create, :destroy] do
      collection do
        post :deactivate_all
      end
    end

    resources :relays, only: [:index, :new, :create, :destroy] do
      member do
        post :enable
        post :disable
      end
    end

    resources :webhooks do
      member do
        post :enable
        post :disable
      end

      resource :secret, only: [], controller: 'webhooks/secrets' do
        post :rotate
      end
    end

    resources :instances, only: [:index, :show], constraints: { id: /[^\/]+/ } do
      member do
        post :clear_delivery_errors
        post :restart_delivery
        post :stop_delivery
      end
    end

    resources :rules
    resources :roles, except: :show

    resources :action_reviews, only: [:index, :show] do
      member do
        post :approve
        post :reject
      end
    end
    resource :action_review_settings, only: [:edit, :update]

    resources :group_creation_requests, only: [:index, :show] do
      member do
        post :approve
        post :reject
        get :icon
        post :retry_icon
        post :retry_initial_follow
      end
    end
    resources :managed_groups, only: [:index, :show] do
      resource :registration_invite_policy, only: [:update], controller: 'managed_groups/registration_invite_policies'
    end
    resource :group_registration_invite_defaults, only: [:edit, :update]

    resources :reports, only: [:index, :show] do
      member do
        post :assign_to_self
        post :unassign
        post :reopen
        post :resolve
      end

      resources :reported_statuses, only: [:create]
    end

    resources :report_notes, only: [:create, :destroy]

    resources :accounts, only: [:index, :show, :destroy] do
      member do
        post :enable
        post :unsensitive
        post :unsilence
        post :unsuspend
        post :redownload
        post :remove_avatar
        post :remove_header
        post :memorialize
        post :approve
        post :reject
      end

      resource :change_email, only: [:show, :update]
      resource :reset, only: [:create]
      resource :action, only: [:new, :create], controller: 'account_actions'
      resources :statuses, only: [:index, :show, :create, :update, :destroy]
      resources :relationships, only: [:index]

      resource :confirmation, only: [:create] do
        collection do
          post :resend
        end
      end

      resource :priority, only: [] do
        member do
          post :default
          post :high
          post :low
        end
      end

      resource :type, only: [] do
        member do
          post :person
          post :service
          post :group
        end
      end
    end

    resources :pending_accounts, only: [:index] do
      collection do
        post :approve_all
        post :reject_all
        post :batch
      end
    end

    resources :users, only: [] do
      resource :role, only: [:show, :update], controller: 'users/roles'
      resource :two_factor_authentication, only: [:destroy]
      resource :sign_in_token_authentication, only: [:create, :destroy]
    end

    resources :custom_emojis, only: [:index, :new, :create, :update, :edit] do
      collection do
        post :batch
      end
    end

    resources :ip_blocks, only: [:index, :new, :create] do
      collection do
        post :batch
      end
    end

    resources :account_moderation_notes, only: [:create, :destroy]
    resource :follow_recommendations, only: [:show, :update]

    resources :tags, only: [:index, :show, :update] do
      collection do
        post :approve_all
        post :reject_all
        post :batch
      end
    end

    namespace :trends do
      resources :links, only: [:index] do
        collection do
          post :batch
        end
      end

      resources :tags, only: [:index] do
        collection do
          post :batch
        end
      end

      resources :statuses, only: [:index] do
        collection do
          post :batch
        end
      end

      namespace :links do
        resources :preview_card_providers, only: [:index], path: :publishers do
          collection do
            post :batch
          end
        end
      end
    end

    resources :push_subscription_blocks, except: [:show] do
      member do
        post :enable
        post :disable
      end
    end
  end

  get '/admin', to: redirect('/admin/dashboard', status: 302)

  namespace :api, format: false do
    # OEmbed
    get '/oembed', to: 'oembed#show', as: :oembed

    # Identity proofs
    get :proofs, to: 'proofs#index'

    # JSON / REST API
    namespace :v1 do
      namespace :statuses do
        get :updated
      end

      resources :statuses, only: [:index, :create, :show, :update, :destroy] do
        scope module: :statuses do
          resources :reblogged_by, controller: :reblogged_by_accounts, only: :index
          resource :reblog_wrapper, only: :show, controller: :reblog_wrappers
          resources :favourited_by, controller: :favourited_by_accounts, only: :index
          resources :emoji_reactioned_by, controller: :emoji_reactioned_by, only: :index
          resources :referred_by, controller: :referred_by_statuses, only: :index
          resources :mentioned_by, controller: :mentioned_by_accounts, only: :index
          resource :reblog, only: :create
          get :reboost_operation, to: 'reblogs#show'
          post :unreblog, to: 'reblogs#destroy'

          resource :favourite, only: :create
          post :unfavourite, to: 'favourites#destroy'

          resource :bookmark, only: :create
          post :unbookmark, to: 'bookmarks#destroy'

          resource :mute, only: :create
          post :unmute, to: 'mutes#destroy'

          resource :pin, only: :create
          post :unpin, to: 'pins#destroy'

          resources :emoji_reactions, only: [:update, :destroy], constraints: { id: %r{[^/]+} }
          post :emoji_unreaction, to: 'emoji_reactions#destroy'

          # compatibility for glitch social
          post '/react/:id', to: 'emoji_reactions#update', constraints: { id: %r{[^/]+} }
          post '/unreact/:id', to: 'emoji_reactions#destroy', constraints: { id: %r{[^/]+} }

          resource :history, only: :show
          resource :source, only: :show

          post :translate, to: 'translations#create'
        end

        member do
          get :context
          post :expire
        end
      end

      namespace :timelines do
        resource :home, only: :show, controller: :home
        resource :public, only: :show, controller: :public
        resources :tag, only: :show
        resources :list, only: :show
        resources :group, only: :show
        resource :personal, only: :show, controller: :personal
        resource :seek, only: :create, controller: :seek
        resource :membership, only: :create, controller: :memberships
        resource :external_feed_capability, only: :show, controller: :external_feed_capabilities
      end

      get '/streaming', to: 'streaming#index'
      get '/streaming/(*any)', to: 'streaming#index'

      resources :custom_emojis, only: [:index, :show], constraints: { id: %r{[^/]+} } do
        member do
          post :fetch
        end
      end

      resources :suggestions, only: [:index, :destroy]
      resources :scheduled_statuses, only: [:index, :show, :update, :destroy]
      resources :preferences, only: [:index]

      namespace :emoji_sets do
        resource :personal, only: [:show, :update], controller: :personal do
          get :stock
          post :resolve
          post 'categories/:category_id/items', to: 'personal/items#create', constraints: { category_id: /[A-Za-z0-9_-]{1,64}/ }
          delete 'categories/:category_id/items', to: 'personal/items#destroy', constraints: { category_id: /[A-Za-z0-9_-]{1,64}/ }
        end
      end

      resources :announcements, only: [:index] do
        scope module: :announcements do
          resources :reactions, only: [:update, :destroy]
        end

        member do
          post :dismiss
        end
      end

      # namespace :crypto do
      #   resources :deliveries, only: :create

      #   namespace :keys do
      #     resource :upload, only: [:create]
      #     resource :query,  only: [:create]
      #     resource :claim,  only: [:create]
      #     resource :count,  only: [:show]
      #   end

      #   resources :encrypted_messages, only: [:index] do
      #     collection do
      #       post :clear
      #     end
      #   end
      # end

      resources :conversations, only: [:index, :destroy] do
        member do
          post :read
          post :unread
        end
      end

      resources :media,           only: [:create, :update, :show]
      resources :blocks,          only: [:index]
      resources :mutes,           only: [:index]
      resources :favourites,      only: [:index]
      resources :bookmarks,       only: [:index]
      get 'emoji_reactions/emojis', to: 'emoji_reaction_emojis#index'
      resources :emoji_reactions, only: [:index]
      resources :reports,         only: [:create]
      resources :trends,          only: [:index]
      namespace :trends do
        resources :tags, only: [:index]
        resources :links, only: [:index]
        resources :statuses, only: [:index]
      end
      resources :filters,         only: [:index, :create, :show, :update, :destroy]
      resources :hashtag_mutes,   only: [:index, :create, :update, :destroy]
      resources :endorsements,    only: [:index]
      resources :markers,         only: [:index, :create]
      namespace :profile do
        resource :avatar, only: :destroy
        resource :header, only: :destroy
      end

      namespace :apps do
        get :verify_credentials, to: 'credentials#show'
      end

      resources :apps, only: [:create]

      namespace :emails do
        resources :confirmations, only: [:create]
        get :check_confirmation, to: 'confirmations#check'
      end

      namespace :peers do
        get :search, to: 'search#index'
      end

      namespace :fedibird do
        namespace :emojis do
          resource :resolve, only: :create, controller: :resolve
        end
        resources :emoji_mutes, only: [:index, :create, :update, :destroy]
        resource :emoji_mute_preference, only: [:show, :update], controller: :emoji_mute_preferences

        post 'filters/matches', to: 'filters/matches#create'
        resource :preferences, only: [:show]
        patch 'preferences', to: 'preferences#update'
        post 'preferences/reset', to: 'preferences#reset'
        get 'preferences/schema', to: 'preferences/schema#show'

        resource :translation_languages, only: [:show]
        resources :posting_identities, only: :index do
          collection do
            post :interaction
          end
        end
        resources :user_posting_contexts, only: :index
        resource :user_posting_context_assignment, only: [:show, :update, :destroy], controller: 'user_posting_context_assignments', path: 'user_posting_context_assignments'

        resources :accounts, only: [] do
          resource :posting_context, only: :show, module: :accounts, controller: :posting_contexts
          resource :posting_context_revalidation, only: [:show, :create], path: 'posting_context/revalidation', module: :accounts, controller: :posting_context_revalidations
        end

        resources :reading_bookmarks, only: [:index, :show, :create, :update, :destroy] do
          collection do
            get :capabilities
          end
        end

        resources :post_drafts, only: [:index, :show, :create, :update, :destroy]
      end

      resource :instance, only: [:show] do
        scope module: :instances do
          resources :peers, only: [:index]
          resources :rules, only: [:index]
          resources :domain_blocks, only: [:index]
          resource :privacy_policy, only: [:show]
          resource :extended_description, only: [:show]
          resource :translation_languages, only: [:show]
          resource :languages, only: [:show]
          resource :activity, only: [:show], controller: :activity
        end
      end

      namespace :domain_blocks do
        resource :preview, only: [:show]
      end

      resource :domain_blocks, only: [:show, :create, :destroy]

      namespace :external_bridge do
        namespace :rss do
          resources :subscriptions, only: [:index, :create, :update, :destroy] do
            member do
              post :pause
              post :resume
              post :restore
            end
            resources :statuses, only: :index, module: :subscriptions
          end

          resources :subscription_deletions, only: [:index, :show] do
            member do
              post :retry
            end
          end
        end
      end

      resource :directory,       only: [:show]
      resource :group_directory, only: [:show]

      resources :follow_requests, only: [:index] do
        member do
          post :authorize
          post :reject
        end
      end

      resources :notifications, only: [:index, :show] do
        collection do
          post :clear
          get :unread_count
        end

        member do
          post :dismiss
        end
      end

      namespace :accounts do
        get :verify_credentials, to: 'credentials#show'
        patch :update_credentials, to: 'credentials#update'
        resource :search, only: :show, controller: :search
        resource :lookup, only: :show, controller: :lookup
        resources :relationships, only: :index
        resources :familiar_followers, only: :index
        resources :subscribing, only: :index, controller: 'subscribing_accounts'
      end

      resources :accounts, only: [:index, :create, :show] do
        resources :statuses, only: :index, controller: 'accounts/statuses'
        resources :followers, only: :index, controller: 'accounts/follower_accounts'
        resources :following, only: :index, controller: 'accounts/following_accounts'
        resources :lists, only: :index, controller: 'accounts/lists'
        resources :circles, only: :index, controller: 'accounts/circles'
        resources :identity_proofs, only: :index, controller: 'accounts/identity_proofs'
        resources :featured_tags, only: :index, controller: 'accounts/featured_tags'
        resources :conversations, only: :index, controller: 'accounts/conversations'

        member do
          post :follow
          post :unfollow
          post :remove_from_followers
          post :subscribe
          post :unsubscribe
          post :block
          post :unblock
          post :mute
          post :unmute
        end

        resource :pin, only: :create, controller: 'accounts/pins'
        post :unpin, to: 'accounts/pins#destroy'
        resource :note, only: :create, controller: 'accounts/notes'
      end

      resources :tags, only: [:show] do
        member do
          post :follow
          post :unfollow
        end
      end

      resources :followed_tags, only: [:index]

      resources :lists, only: [:index, :create, :show, :update, :destroy] do
        resource :accounts, only: [:show, :create, :destroy], controller: 'lists/accounts'
        resource :subscribes, only: [:show, :create, :destroy], controller: 'lists/subscribes'

        member do
          post :favourite
          post :unfavourite
        end
    end

      resources :circles, only: [:index, :create, :show, :update, :destroy] do
        resource :accounts, only: [:show, :create, :destroy], controller: 'circles/accounts'
      end

      namespace :featured_tags do
        get :suggestions, to: 'suggestions#index'
      end

      resources :featured_tags, only: [:index, :create, :destroy]
      resources :favourite_domains, only: [:index, :create, :show, :update, :destroy]
      resources :favourite_tags, only: [:index, :create, :show, :update, :destroy]
      resources :follow_tags, only: [:index, :create, :show, :update, :destroy]
      resources :domain_subscribes, only: [:index, :create, :show, :update, :destroy]
      resources :keyword_subscribes, only: [:index, :create, :show, :update, :destroy]

      resources :polls, only: [:create, :show] do
        resources :votes, only: :create, controller: 'polls/votes'
      end

      namespace :push do
        resource :subscription, only: [:create, :show, :update, :destroy]
      end

      namespace :admin do # rubocop:disable Metrics/BlockLength
        resources :accounts, only: [:index, :show, :destroy] do
          member do
            post :enable
            post :unsensitive
            post :unsilence
            post :unsuspend
            post :approve
            post :reject
          end

          resource :action, only: [:create], controller: 'account_actions'
        end

        resources :reports, only: [:index, :update, :show] do
          member do
            post :assign_to_self
            post :unassign
            post :reopen
            post :resolve
          end
        end

        resources :domain_allows, only: [:index, :show, :create, :destroy]
        resources :domain_blocks, only: [:index, :show, :create, :update, :destroy]
        resources :email_domain_blocks, only: [:index, :show, :create, :destroy]
        resources :canonical_email_blocks, only: [:index, :create, :show, :destroy] do
          collection do
            post :test
          end
        end
        resources :ip_blocks, only: [:index, :show, :create, :update, :destroy]
        resources :tags, only: [:index, :show, :update]

        namespace :trends do
          resources :tags, only: [:index] do
            member do
              post :approve
              post :reject
            end
          end

          resources :links, only: [:index] do
            member do
              post :approve
              post :reject
            end
          end

          resources :statuses, only: [:index] do
            member do
              post :approve
              post :reject
            end
          end

          namespace :links do
            resources :preview_card_providers, only: [:index], path: :publishers do
              member do
                post :approve
                post :reject
              end
            end
          end
        end

        post :measures, to: 'measures#create'
        post :dimensions, to: 'dimensions#create'
        post :retention, to: 'retention#create'
      end
    end

    namespace :v2 do
      get '/search', to: 'search#index', as: :search

      resources :media, only: [:create]
      resources :suggestions, only: [:index]
      resource :instance, only: [:show]
      resources :filters, only: [:index, :create, :show, :update, :destroy] do
        scope module: :filters do
          resources :keywords, only: [:index, :create]
          resources :statuses, only: [:index, :create]
        end
      end
  
      namespace :filters do
        resources :keywords, only: [:show, :update, :destroy]
        resources :statuses, only: [:show, :destroy]
      end

      namespace :admin do
        resources :accounts, only: [:index]
      end
    end

    namespace :web do
      resource :settings, only: [:update]
      resources :embeds, only: [:show]
      resources :push_subscriptions, only: [:create] do
        member do
          put :update
        end
      end
    end
  end

  get '/web/(*any)', to: 'home#index', as: :web

  get '/about',        to: 'about#show'
  get '/about/more',   to: 'about#more'
  get '/terms',        to: 'about#terms'

  match '/', via: [:post, :put, :patch, :delete], to: 'application#raise_not_found', format: false
  match '*unmatched_route', via: :all, to: 'application#raise_not_found', format: false
end
