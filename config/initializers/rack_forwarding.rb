# frozen_string_literal: true

# Keep the Rack 2 proxy contract. The public edge sets X-Forwarded-*,
# but existing deployments may pass the client's Forwarded header through.
Rack::Request.forwarded_priority = [:x_forwarded]
