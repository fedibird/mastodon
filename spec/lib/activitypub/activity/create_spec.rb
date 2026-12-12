require 'rails_helper'

RSpec.describe ActivityPub::Activity::Create do
  let(:sender) { Fabricate(:account, followers_url: 'http://example.com/followers', domain: 'example.com', uri: 'https://example.com/actor') }

  let(:json) do
    {
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: [ActivityPub::TagManager.instance.uri_for(sender), '#foo'].join,
      type: 'Create',
      actor: ActivityPub::TagManager.instance.uri_for(sender),
      object: object_json,
    }.with_indifferent_access
  end

  let(:delivered_to_account_id) { nil }

  let(:dereferenced_object_json) { nil }

  before do
    sender.update(uri: ActivityPub::TagManager.instance.uri_for(sender))

    stub_request(:get, 'http://example.com/attachment.png').to_return(request_fixture('avatar.txt'))
    stub_request(:get, 'http://example.com/emoji.png').to_return(body: attachment_fixture('emojo.png'))
    stub_request(:get, 'http://example.com/emojib.png').to_return(body: attachment_fixture('emojo.png'), headers: { 'Content-Type' => 'application/octet-stream' })
    stub_request(:get, 'http://example.com/object/123').to_return(body: Oj.dump(dereferenced_object_json), headers: { 'Content-Type' => 'application/activitypub+json' })
  end

  describe '#perform' do
    context 'when fetching' do
      subject { described_class.new(json, sender, delivered_to_account_id: delivered_to_account_id) }

      context 'when a Note carries a name' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#named-note'].join,
            type: 'Note',
            name: 'Not a stored title',
            content: 'Lorem ipsum',
          }
        end

        it 'does not copy the name onto the status title' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first
          expect(status.text).to eq 'Lorem ipsum'
          expect(status.post_title).to be_nil
          expect(status[:ap_object_type]).to be_nil
          expect(status.ap_object_type).to eq 'note'
        end
      end

      context 'when the object is a remote Page with a name' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#remote-page'].join,
            type: 'Page',
            name: 'Remote title',
            content: 'Remote body',
          }
        end

        it 'keeps the converted note and does not store a page' do
          stub_request(:get, 'https://example.com/actor#remote-page').to_return(status: 200, body: '')

          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first
          expect(status.post_title).to be_nil
          expect(status[:ap_object_type]).to be_nil
          expect(status.ap_page?).to be false
          expect(status.text).to include('Remote title')
        end
      end

      context 'when object publication date is below ISO8601 range' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            published: '-0977-11-03T08:31:22Z',
          }
        end

        it 'creates status with a valid creation date', :aggregate_failures do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.text).to eq 'Lorem ipsum'

          expect(status.created_at).to be_within(30).of(Time.now.utc)
        end
      end

      context 'when object publication date is above ISO8601 range' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            published: '10000-11-03T08:31:22Z',
          }
        end

        it 'creates status with a valid creation date', :aggregate_failures do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.text).to eq 'Lorem ipsum'

          expect(status.created_at).to be_within(30).of(Time.now.utc)
        end
      end

      context 'when object has been edited' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            published: '2022-01-22T15:00:00Z',
            updated: '2022-01-22T16:00:00Z',
          }
        end

        it 'creates status with appropriate creation and edition dates', :aggregate_failures do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.text).to eq 'Lorem ipsum'

          expect(status.created_at).to eq '2022-01-22T15:00:00Z'.to_datetime

          expect(status.edited?).to be true
          expect(status.edited_at).to eq '2022-01-22T16:00:00Z'.to_datetime
        end
      end

      context 'object has update date equal to creation date' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            published: '2022-01-22T15:00:00Z',
            updated: '2022-01-22T15:00:00Z',
          }
        end

        it 'creates status and does not mark it as edited' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.text).to eq 'Lorem ipsum'
          expect(status.edited?).to be false
        end
      end

      context 'when published and updated are the same instant in different offsets' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            published: '2022-01-22T16:00:00+01:00',
            updated: '2022-01-22T15:00:00Z',
          }
        end

        it 'does not mark the status edited' do
          subject.perform

          status = sender.statuses.first
          expect(status.created_at).to eq '2022-01-22T15:00:00Z'.to_datetime
          expect(status.edited?).to be false
          expect(status.edited_at).to be_nil
        end
      end

      context 'when updated is not a usable timestamp' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            published: '2022-01-22T15:00:00Z',
            updated: { '@value' => '2022-01-22T16:00:00Z' },
          }
        end

        it 'keeps the published time and does not mark the status edited' do
          subject.perform

          status = sender.statuses.first
          expect(status.created_at).to eq '2022-01-22T15:00:00Z'.to_datetime
          expect(status.edited?).to be false
        end
      end

      context 'when published is inside the ISO8601 year bounds' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            to: 'https://www.w3.org/ns/activitystreams#Public',
          }
        end

        %w(0000-01-01T00:00:00Z 9999-12-31T23:59:59Z).each do |published|
          it "stores and serializes #{published}" do
            object_json[:published] = published

            subject.perform

            status = sender.statuses.first.reload
            expect(status.created_at.iso8601).to eq published
            expect(ActivityPub::NoteSerializer.new(status).published).to eq published

            rest = REST::StatusSerializer.new(status, scope: nil, scope_name: :current_user).serializable_hash
            expect(rest[:created_at].iso8601).to eq published
          end
        end
      end

      context 'when published leaves the ISO8601 year bounds after UTC conversion' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            published: '9999-12-31T20:00:00-05:00',
          }
        end

        it 'stores the receipt time instead of the shifted year' do
          subject.perform

          expect(sender.statuses.first.created_at).to be_within(30).of(Time.now.utc)
        end
      end

      context 'when override_timestamps is set on an old published time' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            published: '2020-01-01T00:00:00Z',
            to: 'https://www.w3.org/ns/activitystreams#Public',
          }
        end

        it 'keeps the published time and assigns a current snowflake id' do
          described_class.new(json, sender, override_timestamps: true).perform

          status = sender.statuses.first
          expect(status.created_at).to eq '2020-01-01T00:00:00Z'.to_datetime
          expect(Mastodon::Snowflake.to_time(status.id)).to be_within(30).of(Time.now.utc)
        end

        it 'backdates the snowflake id when override_timestamps is absent' do
          subject.perform

          status = sender.statuses.first
          expect(status.created_at).to eq '2020-01-01T00:00:00Z'.to_datetime
          expect(Mastodon::Snowflake.to_time(status.id)).to be_within(2).of(status.created_at)
        end

        it 'does not rewrite an existing status id or created_at' do
          subject.perform
          status = sender.statuses.first
          original_id = status.id
          original_created_at = status.created_at

          expect { subject.perform }.to_not change(sender.statuses, :count)

          status.reload
          expect(status.id).to eq original_id
          expect(status.created_at).to eq original_created_at
        end
      end

      context 'when the dereferenced object carries the timestamps' do
        let(:object_json) { 'http://example.com/object/123' }
        let(:dereferenced_object_json) do
          {
            id: 'http://example.com/object/123',
            type: 'Note',
            content: 'Lorem ipsum',
            published: '2022-01-22T15:00:00Z',
            updated: '2022-01-22T16:00:00Z',
            to: 'https://www.w3.org/ns/activitystreams#Public',
          }
        end

        it 'parses published and updated from the fetched object' do
          json['published'] = '2010-01-01T00:00:00Z'

          subject.perform

          status = sender.statuses.first
          expect(status.created_at).to eq '2022-01-22T15:00:00Z'.to_datetime
          expect(status.edited_at).to eq '2022-01-22T16:00:00Z'.to_datetime
          expect(status.edited?).to be true
        end
      end

      context 'unknown object type' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Banana',
            content: 'Lorem ipsum',
          }
        end

        it 'does not create a status' do
          expect { subject.perform }.to_not change(sender.statuses, :count)
        end
      end

      context 'when object is a URI' do
        let(:object_json) { 'http://example.com/object/123' }

        let(:dereferenced_object_json) do
          {
            id: 'http://example.com/object/123',
            type: 'Note',
            content: 'Lorem ipsum',
            to: 'https://www.w3.org/ns/activitystreams#Public',
          }
        end

        it 'dereferences object from URI' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          expect(a_request(:get, 'http://example.com/object/123')).to have_been_made.once
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.account).to eq sender
          expect(status.uri).to eq 'http://example.com/object/123'
          expect(status.visibility).to eq 'public'
        end

        it 'does not fetch an object on another host' do
          json['object'] = 'http://evil.example/object/123'

          expect { subject.perform }.to_not change(sender.statuses, :count)
          expect(a_request(:get, 'http://evil.example/object/123')).to_not have_been_made
        end

        it 'does not accept a response whose id differs from the requested URI' do
          stub_request(:get, 'http://example.com/object/123').to_return(
            status: 200,
            body: Oj.dump(dereferenced_object_json.merge(id: 'http://example.com/object/999')),
            headers: { 'Content-Type' => 'application/activity+json' }
          )

          expect { subject.perform }.to_not change(sender.statuses, :count)
          # A nil result is not memoized, so Create may look the URI up again.
          # The rejected id still must not become a status.
          expect(a_request(:get, 'http://example.com/object/123')).to have_been_made.at_least_once
        end

        it 'does not follow a redirect' do
          stub_request(:get, 'http://example.com/object/123').to_return(status: 302, headers: { 'Location' => 'http://example.com/object/999' })
          stub_request(:get, 'http://example.com/object/999').to_return(status: 200, body: Oj.dump(dereferenced_object_json), headers: { 'Content-Type' => 'application/activity+json' })

          expect { subject.perform }.to_not change(sender.statuses, :count)
          expect(a_request(:get, 'http://example.com/object/999')).to_not have_been_made
        end

        it 'does not create a status when the object request is unauthorized' do
          stub_request(:get, 'http://example.com/object/123').to_return(status: 401)

          expect { subject.perform }.to raise_error(Mastodon::UnexpectedResponseError)
          expect(sender.statuses).to be_empty
          expect(a_request(:get, 'http://example.com/object/123')).to have_been_made.once
        end

        it 'does not create a second status when the same URI is received again' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)
          expect { subject.perform }.to_not change(sender.statuses, :count)

          status = sender.statuses.first
          expect(status.account).to eq sender
          expect(status.uri).to eq 'http://example.com/object/123'
        end

        it 'still signs the fetch when a local follower is available' do
          follower = Fabricate(:account)
          follower.follow!(sender)

          subject.perform

          expect(a_request(:get, 'http://example.com/object/123').with { |request| request.headers['Signature'].present? }).to have_been_made.once
        end
      end

      context 'when object is a bearcap' do
        let(:object_json) { 'bear:?u=http://example.com/object/123&t=hoge' }

        let(:dereferenced_object_json) do
          {
            id: 'http://example.com/object/123',
            type: 'Note',
            content: 'Lorem ipsum',
          }
        end

        it 'dereferences object from URI' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          expect(a_request(:get, 'http://example.com/object/123').with(headers: { 'Authorization' => 'Bearer hoge' })).to have_been_made.once
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first
          stranger = Fabricate(:account)

          expect(status).to_not be_nil
          expect(status.account).to eq sender
          expect(status.uri).to eq 'http://example.com/object/123'
          # A bearcap authorizes the GET. It is not a recipient list, so a
          # fetched object with no to/cc stays personal rather than direct.
          expect(status.visibility).to eq 'personal'
          expect(StatusPolicy.new(stranger, status).show?).to be false
          expect(StatusPolicy.new(nil, status).show?).to be false
        end

        it 'sends the bearer token and does not create a status when authorization fails' do
          stub_request(:get, 'http://example.com/object/123').to_return(status: 401)

          expect { subject.perform }.to raise_error(Mastodon::UnexpectedResponseError)
          expect(sender.statuses).to be_empty
          expect(a_request(:get, 'http://example.com/object/123').with(headers: { 'Authorization' => 'Bearer hoge' })).to have_been_made.once
        end

        it 'does not accept a bearcap whose response id differs' do
          stub_request(:get, 'http://example.com/object/123').to_return(
            status: 200,
            body: Oj.dump(dereferenced_object_json.merge(id: 'http://example.com/object/999')),
            headers: { 'Content-Type' => 'application/activity+json' }
          )

          expect { subject.perform }.to_not change(sender.statuses, :count)
          expect(a_request(:get, 'http://example.com/object/123').with(headers: { 'Authorization' => 'Bearer hoge' })).to have_been_made.at_least_once
        end
      end

      context 'standalone' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.text).to eq 'Lorem ipsum'
        end

        it 'missing to/cc stays personal' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          # Omitted to/cc used to be stored as direct because as_array(nil)
          # produced [nil] and missed the empty-audience branch. A fetch with
          # no destination is not a direct message, so it stays personal.
          expect(status.visibility).to eq 'personal'
          expect(StatusPolicy.new(Fabricate(:account), status).show?).to be false
        end
      end

      context 'public with explicit public address' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            to: 'https://www.w3.org/ns/activitystreams#Public',
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.visibility).to eq 'public'
        end
      end

      context 'public with as:Public' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            to: 'as:Public',
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.visibility).to eq 'public'
        end
      end

      context 'public with Public' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            to: 'Public',
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.visibility).to eq 'public'
        end
      end

      context 'unlisted with explicit public address' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            cc: 'https://www.w3.org/ns/activitystreams#Public',
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.visibility).to eq 'unlisted'
        end
      end

      context 'unlisted with as:Public' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            cc: 'as:Public',
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.visibility).to eq 'unlisted'
        end
      end

      context 'unlisted with Public' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            cc: 'Public',
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.visibility).to eq 'unlisted'
        end
      end

      context 'private' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            to: 'http://example.com/followers',
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.visibility).to eq 'private'
        end
      end

      context 'private with inlined Collection in audience' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            to: {
              'type': 'OrderedCollection',
              'id': 'http://example.com/followers',
              'first': 'http://example.com/followers?page=true',
            }
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.visibility).to eq 'private'
        end
      end

      context 'limited' do
        let(:recipient) { Fabricate(:account) }
        let(:follower) { Fabricate(:account) }
        let(:stranger) { Fabricate(:account) }
        let(:object_id) { [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join }

        subject { described_class.new(json, sender, delivery: true, delivered_to_account_id: recipient.id) }

        let(:object_json) do
          {
            id: object_id,
            type: 'Note',
            content: 'Lorem ipsum',
            to: [],
            cc: [],
          }
        end

        before { follower.follow!(sender) }

        it 'creates status with a silent mention' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.account).to eq sender
          expect(status.uri).to eq object_id
          expect(status.visibility).to eq 'limited'
          expect(status.mentions.map(&:account)).to eq [recipient]
          expect(status.mentions.first).to be_silent
          expect(StatusPolicy.new(recipient, status).show?).to be true
          expect(StatusPolicy.new(stranger, status).show?).to be false
          expect(StatusPolicy.new(follower, status).show?).to be false
          expect(StatusPolicy.new(nil, status).show?).to be false
        end

        it 'keeps the inbox recipient mention silent when their tag is present' do
          object_json[:tag] = { type: 'Mention', href: ActivityPub::TagManager.instance.uri_for(recipient) }

          subject.perform

          status = sender.statuses.first
          expect(status.visibility).to eq 'limited'
          expect(status.mentions.map(&:account)).to eq [recipient]
          expect(status.mentions.first).to be_silent
        end

        it 'does not turn an out-of-audience mention tag into view access' do
          object_json[:tag] = { type: 'Mention', href: ActivityPub::TagManager.instance.uri_for(stranger) }

          subject.perform

          status = sender.statuses.first
          expect(status.visibility).to eq 'limited'
          expect(status.mentions.map(&:account)).to eq [recipient]
          expect(StatusPolicy.new(stranger, status).show?).to be false
          expect(StatusPolicy.new(recipient, status).show?).to be true
        end

        it 'does not let a later Update add view access through an out-of-audience mention tag' do
          subject.perform
          status = sender.statuses.first

          update = {
            '@context': 'https://www.w3.org/ns/activitystreams',
            id: "#{status.uri}#update",
            type: 'Update',
            actor: ActivityPub::TagManager.instance.uri_for(sender),
            object: {
              id: status.uri,
              type: 'Note',
              content: 'Changed after delivery',
              updated: '2026-12-13T00:00:00Z',
              to: [],
              cc: [],
              tag: {
                type: 'Mention',
                href: ActivityPub::TagManager.instance.uri_for(stranger),
              },
            },
          }.with_indifferent_access

          ActivityPub::Activity::Update.new(update, sender, delivery: true).perform

          status.reload
          expect(status.visibility).to eq 'limited'
          expect(status.text).to include('Changed after delivery')
          expect(StatusPolicy.new(stranger, status).show?).to be false
          expect(StatusPolicy.new(recipient, status).show?).to be true
        end

        it 'still grants view access when an Update mention is in the audience' do
          subject.perform
          status = sender.statuses.first
          stranger_uri = ActivityPub::TagManager.instance.uri_for(stranger)

          update = {
            '@context': 'https://www.w3.org/ns/activitystreams',
            id: "#{status.uri}#update-audience",
            type: 'Update',
            actor: ActivityPub::TagManager.instance.uri_for(sender),
            object: {
              id: status.uri,
              type: 'Note',
              content: 'Changed for a named recipient',
              updated: '2026-12-13T00:00:00Z',
              to: [stranger_uri],
              tag: {
                type: 'Mention',
                href: stranger_uri,
              },
            },
          }.with_indifferent_access

          ActivityPub::Activity::Update.new(update, sender, delivery: true).perform

          status.reload
          expect(StatusPolicy.new(stranger, status).show?).to be true
          expect(StatusPolicy.new(recipient, status).show?).to be true
        end
      end

      context 'when an empty audience is not a personal inbox delivery' do
        let(:recipient) { Fabricate(:account) }
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            to: [],
            cc: [],
          }
        end

        it 'does not store an empty-audience shared inbox delivery with no local relevance' do
          expect { described_class.new(json, sender, delivery: true).perform }.to_not change(sender.statuses, :count)
        end

        it 'stays personal for a shared inbox delivery when a local account follows the author' do
          follower = Fabricate(:account)
          follower.follow!(sender)

          described_class.new(json, sender, delivery: true).perform

          status = sender.statuses.first
          expect(status.visibility).to eq 'personal'
          expect(status.mentions).to be_empty
          expect(StatusPolicy.new(follower, status).show?).to be false
        end

        it 'stays personal for a fetch even when a local account id is supplied' do
          described_class.new(json, sender, delivery: false, delivered_to_account_id: recipient.id).perform

          status = sender.statuses.first
          expect(status.visibility).to eq 'personal'
          expect(StatusPolicy.new(recipient, status).show?).to be false
        end

        it 'stays personal when the inbox account is not local' do
          remote = Fabricate(:account, domain: 'remote.test', uri: 'https://remote.test/users/a', protocol: :activitypub)

          described_class.new(json, sender, delivery: true, delivered_to_account_id: remote.id).perform

          status = sender.statuses.first
          expect(status.visibility).to eq 'personal'
          expect(StatusPolicy.new(remote, status).show?).to be false
        end
      end

      context 'when a fetched personal status is delivered to a personal inbox' do
        let(:recipient) { Fabricate(:account) }
        let(:stranger) { Fabricate(:account) }
        let(:object_id) { 'https://example.com/object/personal-note' }
        let(:object_json) do
          {
            id: object_id,
            type: 'Note',
            content: 'Lorem ipsum',
          }
        end

        def deliver
          described_class.new(json, sender, delivery: true, delivered_to_account_id: recipient.id).perform
        end

        it 'promotes personal to limited inside the create lock' do
          described_class.new(json, sender).perform
          status = sender.statuses.first
          expect(status.visibility).to eq 'personal'
          expect(status.uri).to eq object_id
          expect(status.account_id).to eq sender.id

          described_class.new(json, sender).with_redis_lock("create:#{object_id}") do
            expect { deliver }.to raise_error(Mastodon::RaceConditionError)
            expect(status.reload.visibility).to eq 'personal'
          end

          deliver
          status.reload
          expect(status.visibility).to eq 'limited'
          expect(status.uri).to eq object_id
          expect(status.account_id).to eq sender.id
          expect(status.mentions.find_by(account: recipient)).to be_silent
          expect(StatusPolicy.new(recipient, status).show?).to be true
          expect(StatusPolicy.new(stranger, status).show?).to be false
        end

        it 'silences an existing recipient mention when promoting' do
          described_class.new(json, sender).perform
          status = sender.statuses.first
          status.mentions.create!(account: recipient, silent: false)

          deliver

          expect(status.reload.visibility).to eq 'limited'
          expect(status.mentions.find_by(account: recipient)).to be_silent
        end

        it 'does not promote or delete mentions that another account cannot prove' do
          described_class.new(json, sender).perform
          status = sender.statuses.first
          status.mentions.create!(account: stranger, silent: false)

          deliver

          status.reload
          expect(status.visibility).to eq 'personal'
          expect(status.mentions.pluck(:account_id)).to eq [stranger.id]
          expect(StatusPolicy.new(recipient, status).show?).to be false
          expect(StatusPolicy.new(stranger, status).show?).to be false
        end

        it 'does not promote a personal row found only through atomUri' do
          atom_uri = 'tag:example.com,2026:note:personal'
          existing = Fabricate(:status, account: sender, uri: atom_uri, visibility: :personal, text: 'kept')
          object_json[:atomUri] = atom_uri
          object_json[:id] = 'https://example.com/object/different'

          deliver

          expect(existing.reload.visibility).to eq 'personal'
          expect(existing.mentions).to be_empty
          expect(sender.statuses.where(uri: 'https://example.com/object/different')).to be_empty
        end
      end

      context 'when visibility corrections still apply' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            to: 'https://www.w3.org/ns/activitystreams#Public',
            searchableBy: 'https://www.w3.org/ns/activitystreams#Public',
          }
        end

        it 'keeps a public searchable post public' do
          subject.perform

          status = sender.statuses.first
          expect(status.visibility).to eq 'public'
          expect(status.searchability).to eq 'public'
        end

        it 'downgrades a silenced public post to unlisted' do
          sender.silence!
          subject.perform

          expect(sender.statuses.first.visibility).to eq 'unlisted'
        end

        it 'downgrades a public post when subscription is denied' do
          sender.deny_subscribed = true
          sender.save!

          subject.perform

          expect(sender.statuses.first.visibility).to eq 'unlisted'
        end
      end

      context 'direct' do
        let(:recipient) { Fabricate(:account) }

        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            to: ActivityPub::TagManager.instance.uri_for(recipient),
            tag: {
              type: 'Mention',
              href: ActivityPub::TagManager.instance.uri_for(recipient),
            },
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.visibility).to eq 'direct'
        end
      end

      context 'as a reply' do
        let(:original_status) { Fabricate(:status) }

        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            inReplyTo: ActivityPub::TagManager.instance.uri_for(original_status),
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.thread).to eq original_status
          expect(status.reply?).to be true
          expect(status.in_reply_to_account).to eq original_status.account
          expect(status.conversation).to eq original_status.conversation
        end
      end

      context 'with mentions' do
        let(:recipient) { Fabricate(:account) }

        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            tag: [
              {
                type: 'Mention',
                href: ActivityPub::TagManager.instance.uri_for(recipient),
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.mentions.map(&:account)).to include(recipient)
        end
      end

      context 'with mentions missing href' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            tag: [
              {
                type: 'Mention',
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first
          expect(status).to_not be_nil
        end
      end

      context 'with media attachments' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            attachment: [
              {
                type: 'Document',
                mediaType: 'image/png',
                url: 'http://example.com/attachment.png',
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.media_attachments.map(&:remote_url)).to include('http://example.com/attachment.png')
        end
      end


      context 'with media attachments with long description' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            attachment: [
              {
                type: 'Document',
                mediaType: 'image/png',
                url: 'http://example.com/attachment.png',
                name: '*' * 1500,
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.media_attachments.map(&:description)).to include('*' * 1500)
        end
      end

      context 'with media attachments with long description as summary' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            attachment: [
              {
                type: 'Document',
                mediaType: 'image/png',
                url: 'http://example.com/attachment.png',
                summary: '*' * 1500,
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.media_attachments.map(&:description)).to include('*' * 1500)
        end
      end

      context 'with media attachments with focal points' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            attachment: [
              {
                type: 'Document',
                mediaType: 'image/png',
                url: 'http://example.com/attachment.png',
                focalPoint: [0.5, -0.7],
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.media_attachments.map(&:focus)).to include('0.5,-0.7')
        end
      end

      context 'with media attachments missing url' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            attachment: [
              {
                type: 'Document',
                mediaType: 'image/png',
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first
          expect(status).to_not be_nil
        end
      end

      context 'with hashtags' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            tag: [
              {
                type: 'Hashtag',
                href: 'http://example.com/blah',
                name: '#test',
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.tags.map(&:name)).to include('test')
        end
      end

      context 'with a trailing hashtag in the remote body' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Hello #one',
          }
        end

        it 'does not rewrite the remote body' do

          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          expect(sender.statuses.first.text).to eq 'Hello #one'
        end
      end

      context 'with featured hashtags' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            to: 'https://www.w3.org/ns/activitystreams#Public',
            tag: [
              {
                type: 'Hashtag',
                href: 'http://example.com/blah',
                name: '#test',
              },
            ],
          }
        end

        before do
          sender.featured_tags.create!(name: 'test')
        end

        it 'creates status and updates featured tag' do
          expect { subject.perform }
            .to change(sender.statuses, :count).by(1)
            .and change { sender.featured_tags.first.reload.statuses_count }.by(1)
            .and change { sender.featured_tags.first.reload.last_status_at }.from(nil).to(be_present)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.tags.map(&:name)).to include('test')
        end
      end

      context 'with hashtags missing name' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            tag: [
              {
                type: 'Hashtag',
                href: 'http://example.com/blah',
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first
          expect(status).to_not be_nil
        end
      end

      context 'with hashtags invalid name' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum',
            tag: [
              {
                type: 'Hashtag',
                href: 'http://example.com/blah',
                name: 'foo, #eh !',
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first
          expect(status).to_not be_nil
        end
      end

      context 'with emojis' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum :tinking:',
            tag: [
              {
                type: 'Emoji',
                icon: {
                  url: 'http://example.com/emoji.png',
                },
                name: 'tinking',
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.emojis.map(&:shortcode)).to include('tinking')
        end
      end

      context 'with emojis served with invalid content-type' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum :tinkong:',
            tag: [
              {
                type: 'Emoji',
                icon: {
                  url: 'http://example.com/emojib.png',
                },
                name: 'tinkong',
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first

          expect(status).to_not be_nil
          expect(status.emojis.map(&:shortcode)).to include('tinkong')
        end
      end

      context 'with emojis missing name' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum :tinking:',
            tag: [
              {
                type: 'Emoji',
                icon: {
                  url: 'http://example.com/emoji.png',
                },
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first
          expect(status).to_not be_nil
        end
      end

      context 'with emojis missing icon' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            content: 'Lorem ipsum :tinking:',
            tag: [
              {
                type: 'Emoji',
                name: 'tinking',
              },
            ],
          }
        end

        it 'creates status' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first
          expect(status).to_not be_nil
        end
      end

      context 'with poll' do
        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Question',
            content: 'Which color was the submarine?',
            oneOf: [
              {
                name: 'Yellow',
                replies: {
                  type: 'Collection',
                  totalItems: 10,
                },
              },
              {
                name: 'Blue',
                replies: {
                  type: 'Collection',
                  totalItems: 3,
                }
              },
            ],
          }
        end

        it 'creates status with a poll' do
          expect { subject.perform }.to change(sender.statuses, :count).by(1)

          status = sender.statuses.first
          expect(status).to_not be_nil
          expect(status.poll).to_not be_nil

          poll = sender.polls.first
          expect(poll).to_not be_nil
          expect(poll.status).to_not be_nil
          expect(poll.options).to eq %w(Yellow Blue)
          expect(poll.cached_tallies).to eq [10, 3]
        end
      end

      context 'when a vote to a local poll' do
        let(:poll) { Fabricate(:poll, options: %w(Yellow Blue)) }
        let!(:local_status) { Fabricate(:status, poll: poll) }

        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            name: 'Yellow',
            inReplyTo: ActivityPub::TagManager.instance.uri_for(local_status)
          }
        end

        it 'adds a vote to the poll with correct uri' do
          expect { subject.perform }.to change(poll.votes, :count).by(1)

          vote = poll.votes.first
          expect(vote).to_not be_nil
          expect(vote.uri).to eq object_json[:id]
          expect(poll.reload.cached_tallies).to eq [1, 0]
        end
      end

      context 'when a vote to an expired local poll' do
        let(:poll) do
          poll = Fabricate.build(:poll, options: %w(Yellow Blue), expires_at: 1.day.ago)
          poll.save(validate: false)
          poll
        end
        let!(:local_status) { Fabricate(:status, poll: poll) }

        let(:object_json) do
          {
            id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
            type: 'Note',
            name: 'Yellow',
            inReplyTo: ActivityPub::TagManager.instance.uri_for(local_status)
          }
        end

        it 'does not add a vote to the poll' do
          expect { subject.perform }.to_not change(poll.votes, :count)

          expect(poll.votes.first).to be_nil
        end
      end
    end

    context 'with an encrypted message' do
      let(:recipient) { Fabricate(:account) }
      let(:target_device) { Fabricate(:device, account: recipient) }

      subject { described_class.new(json, sender, delivery: true, delivered_to_account_id: recipient.id) }

      let(:object_json) do
        {
          id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
          type: 'EncryptedMessage',
          attributedTo: {
            type: 'Device',
            deviceId: '1234',
          },
          to: {
            type: 'Device',
            deviceId: target_device.device_id,
          },
          messageType: 1,
          cipherText: 'Foo',
          messageFranking: 'Baz678',
          digest: {
            digestAlgorithm: 'Bar456',
            digestValue: 'Foo123',
          },
        }
      end

      before do
        subject.perform
      end

      it 'creates an encrypted message' do
        encrypted_message = target_device.encrypted_messages.reload.first

        expect(encrypted_message).to_not be_nil
        expect(encrypted_message.from_device_id).to eq '1234'
        expect(encrypted_message.from_account).to eq sender
        expect(encrypted_message.type).to eq 1
        expect(encrypted_message.body).to eq 'Foo'
        expect(encrypted_message.digest).to eq 'Foo123'
      end

      it 'creates a message franking' do
        encrypted_message = target_device.encrypted_messages.reload.first
        message_franking  = encrypted_message.message_franking

        crypt = ActiveSupport::MessageEncryptor.new(SystemKey.current_key, serializer: Oj)
        json  = crypt.decrypt_and_verify(message_franking)

        expect(json['source_account_id']).to eq sender.id
        expect(json['target_account_id']).to eq recipient.id
        expect(json['original_franking']).to eq 'Baz678'
      end
    end

    context 'when sender is followed by local users' do
      subject { described_class.new(json, sender, delivery: true) }

      before do
        Fabricate(:account).follow!(sender)
        subject.perform
      end

      let(:object_json) do
        {
          id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
          type: 'Note',
          content: 'Lorem ipsum',
        }
      end

      it 'creates status' do
        status = sender.statuses.first

        expect(status).to_not be_nil
        expect(status.text).to eq 'Lorem ipsum'
      end
    end

    context 'when sender replies to local status' do
      let!(:local_status) { Fabricate(:status) }

      subject { described_class.new(json, sender, delivery: true) }

      before do
        subject.perform
      end

      let(:object_json) do
        {
          id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
          type: 'Note',
          content: 'Lorem ipsum',
          inReplyTo: ActivityPub::TagManager.instance.uri_for(local_status),
        }
      end

      it 'creates status' do
        status = sender.statuses.first

        expect(status).to_not be_nil
        expect(status.text).to eq 'Lorem ipsum'
      end
    end

    context 'when sender targets a local user' do
      let!(:local_account) { Fabricate(:account) }

      subject { described_class.new(json, sender, delivery: true) }

      before do
        subject.perform
      end

      let(:object_json) do
        {
          id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
          type: 'Note',
          content: 'Lorem ipsum',
          to: ActivityPub::TagManager.instance.uri_for(local_account),
        }
      end

      it 'creates status' do
        status = sender.statuses.first

        expect(status).to_not be_nil
        expect(status.text).to eq 'Lorem ipsum'
      end
    end

    context 'when sender cc\'s a local user' do
      let!(:local_account) { Fabricate(:account) }

      subject { described_class.new(json, sender, delivery: true) }

      before do
        subject.perform
      end

      let(:object_json) do
        {
          id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
          type: 'Note',
          content: 'Lorem ipsum',
          cc: ActivityPub::TagManager.instance.uri_for(local_account),
        }
      end

      it 'creates status' do
        status = sender.statuses.first

        expect(status).to_not be_nil
        expect(status.text).to eq 'Lorem ipsum'
      end
    end

    context 'when the sender has no relevance to local activity' do
      subject { described_class.new(json, sender, delivery: true) }

      before do
        subject.perform
      end

      let(:object_json) do
        {
          id: [ActivityPub::TagManager.instance.uri_for(sender), '#bar'].join,
          type: 'Note',
          content: 'Lorem ipsum',
        }
      end

      it 'does not create anything' do
        expect(sender.statuses.count).to eq 0
      end
    end
  end
end
