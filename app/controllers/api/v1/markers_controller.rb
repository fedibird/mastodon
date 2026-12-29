# frozen_string_literal: true

class Api::V1::MarkersController < Api::BaseController
  before_action -> { doorkeeper_authorize! :read, :'read:statuses' }, only: [:index]
  before_action -> { doorkeeper_authorize! :write, :'write:statuses' }, except: [:index]

  before_action :require_user!

  def index
    @markers = current_user.markers.where(timeline: Array(params[:timeline])).index_by(&:timeline)
    render json: serialize_map(@markers)
  end

  def create
    Marker.transaction(requires_new: true) do
      @markers = {}

      resource_params.each_pair do |timeline, timeline_params|
        @markers[timeline] = current_user.markers.find_or_initialize_by(timeline: timeline)
        @markers[timeline].update!(timeline_params)
      end
    end

    render json: serialize_map(@markers)
  rescue ActiveRecord::RecordNotUnique => e
    raise unless e.cause.is_a?(PG::UniqueViolation) && e.cause.result.error_field(PG::Result::PG_DIAG_CONSTRAINT_NAME) == 'index_markers_on_user_id_and_timeline'

    render_concurrent_create
  rescue ActiveRecord::StaleObjectError
    render_conflict
  end

  private

  def render_concurrent_create
    # The entire write rolled back. Only acknowledge positions already stored for every requested timeline.
    requested = resource_params.to_h
    @markers = current_user.markers.where(timeline: requested.keys).index_by(&:timeline)

    return render_conflict unless requested.all? { |timeline, attrs| @markers[timeline] && @markers[timeline].last_read_id.to_s == attrs[:last_read_id].to_s }

    render json: serialize_map(@markers)
  end

  def render_conflict
    render json: { error: 'Conflict during update, please try again' }, status: 409
  end

  def serialize_map(map)
    serialized = {}

    map.each_pair do |key, value|
      serialized[key] = ActiveModelSerializers::SerializableResource.new(value, serializer: REST::MarkerSerializer).as_json
    end

    Oj.dump(serialized)
  end

  def marker_advanced?
    action_name == 'create' && @markers.values.any? do |marker|
      marker.saved_change_to_last_read_id? && marker.last_read_id > marker.last_read_id_before_last_save.to_i
    end
  end

  def resource_params
    params.slice(*Marker::TIMELINES).permit(*Marker::TIMELINES.map { |timeline| { timeline.to_sym => [:last_read_id] } })
  end
end
