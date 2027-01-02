# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ActivityPub::InboxesController, type: :controller do
  let(:remote_account) { nil }

  before do
    allow(controller).to receive(:signed_request_account).and_return(remote_account)
  end

  describe 'POST #create' do
    context 'with signature' do
      let(:remote_account) { Fabricate(:account, domain: 'example.com', protocol: :activitypub) }

      before do
        post :create, body: '{}'
      end

      it 'returns http accepted' do
        expect(response).to have_http_status(202)
      end

      context 'for a specific account' do
        let(:account) { Fabricate(:account) }

        subject(:response) { post :create, params: { account_username: account.username }, body: '{}' }

        context 'when account is permanently suspended' do
          before do
            account.suspend!
            account.deletion_request.destroy
          end

          it 'returns http gone' do
            expect(response).to have_http_status(410)
          end
        end

        context 'when account is temporarily suspended' do
          before do
            account.suspend!
          end

          it 'returns http accepted' do
            expect(response).to have_http_status(202)
          end
        end
      end
    end

    context 'with Collection-Synchronization header' do
      let(:remote_account)             { Fabricate(:account, followers_url: 'https://example.com/followers', domain: 'example.com', uri: 'https://example.com/actor', protocol: :activitypub) }
      let(:synchronization_collection) { remote_account.followers_url }
      let(:synchronization_url)        { 'https://example.com/followers-for-domain' }
      let(:synchronization_hash)       { 'somehash' }
      let(:synchronization_header)     { "collectionId=\"#{synchronization_collection}\", digest=\"#{synchronization_hash}\", url=\"#{synchronization_url}\"" }

      before do
        allow(ActivityPub::FollowersSynchronizationWorker).to receive(:perform_async).and_return(nil)
        allow_any_instance_of(Account).to receive(:local_followers_hash).and_return('somehash')

        request.headers['Collection-Synchronization'] = synchronization_header
        post :create, body: '{}'
      end

      context 'with mismatching target collection' do
        let(:synchronization_collection) { 'https://example.com/followers2' }

        it 'does not start a synchronization job' do
          expect(ActivityPub::FollowersSynchronizationWorker).not_to have_received(:perform_async)
        end
      end

      context 'with mismatching domain in partial collection attribute' do
        let(:synchronization_url) { 'https://example.org/followers' }

        it 'does not start a synchronization job' do
          expect(ActivityPub::FollowersSynchronizationWorker).not_to have_received(:perform_async)
        end
      end

      context 'with matching digest' do
        it 'does not start a synchronization job' do
          expect(ActivityPub::FollowersSynchronizationWorker).not_to have_received(:perform_async)
        end
      end

      context 'with mismatching digest' do
        let(:synchronization_hash) { 'wronghash' }

        it 'starts a synchronization job' do
          expect(ActivityPub::FollowersSynchronizationWorker).to have_received(:perform_async)
        end
      end

      it 'returns http accepted' do
        expect(response).to have_http_status(202)
      end
    end

    context 'without signature' do
      before do
        post :create, body: '{}'
      end

      it 'returns http not authorized' do
        expect(response).to have_http_status(401)
      end
    end

    context 'with sampled synchronous timing' do
      let(:remote_account) { Fabricate(:account, domain: 'example.com', uri: 'https://example.com/actor', inbox_url: 'https://example.com/inbox', protocol: :activitypub) }
      let(:entries) { [] }

      before do
        allow(ActivityPub::InboxTiming).to receive(:start).and_return(ActivityPub::InboxTiming.new(ActivityPub::InboxTiming::CLOCK.call, 10))
        allow(Rails.logger).to receive(:info).and_wrap_original do |original, *args, &block|
          line = args.first
          if line.is_a?(String) && line.start_with?(ActivityPub::InboxTiming::PREFIX)
            entries << line
          else
            original.call(*args, &block)
          end
        end
      end

      def timing_entry
        expect(entries.size).to eq(1)
        JSON.parse(entries.first.delete_prefix(ActivityPub::InboxTiming::PREFIX))
      end

      def sign_body(body, digest: Digest::SHA256.base64digest(body))
        date = Time.now.utc.httpdate
        request.headers['Date'] = date
        request.headers['Digest'] = "SHA-256=#{digest}"
        signed = "date: #{date}\ndigest: SHA-256=#{digest}"
        signature = Base64.strict_encode64(OpenSSL::PKey::RSA.new(remote_account.private_key).sign(OpenSSL::Digest.new('SHA256'), signed))
        request.headers['Signature'] = "keyId=\"#{remote_account.uri}#main-key\",algorithm=\"rsa-sha256\",headers=\"date digest\",signature=\"#{signature}\""
        allow(controller).to receive(:signed_request_account).and_call_original
      end

      it 'measures real signature, digest, database key lookup and enqueue without leaking payload or identifiers' do
        body = '{"private_marker":"secret-value"}'
        sign_body(body)
        expect(ActivityPub::ProcessingWorker).to receive(:perform_async).with(remote_account.id, body, nil).once.and_return('private-job-id')

        post :create, body: body

        expect(response).to have_http_status(202)
        data = timing_entry
        expect(data).to include('status' => 202, 'enqueue' => 'job_id_returned', 'outcome' => 'completed')
        expect(data['stage_calls']).to include('unknown_actor' => 1, 'signature' => 1, 'signature_params' => 1, 'digest' => 1, 'key_lookup' => 1, 'signature_crypto' => 1, 'upgrade' => 1, 'delivery_reset' => 1, 'collection_sync' => 1, 'enqueue' => 1)
        expect(data['stage_calls']).not_to have_key('key_resolution')
        expect(data['stage_calls']).not_to have_key('collection_prepare')
        expect(entries.first).not_to include(remote_account.uri, 'secret-value', 'private-job-id', 'main-key')
      end

      it 'measures the executed remote-key fallback without adding another fetch or enqueue' do
        sign_body('{}')
        allow(ActivityPub::TagManager.instance).to receive(:uri_to_resource).with("#{remote_account.uri}#main-key", Account).and_return(nil)
        service = instance_double(ActivityPub::FetchRemoteKeyService)
        allow(ActivityPub::FetchRemoteKeyService).to receive(:new).and_return(service)
        expect(service).to receive(:call).with("#{remote_account.uri}#main-key", id: false, suppress_errors: false).once.and_return(remote_account)
        expect(ActivityPub::ProcessingWorker).to receive(:perform_async).with(remote_account.id, '{}', nil).once.and_return('job')

        post :create, body: '{}'

        expect(response).to have_http_status(202)
        expect(timing_entry['stage_calls']).to include('key_lookup' => 1, 'key_guard' => 1, 'key_resolution' => 1, 'signature_crypto' => 1, 'enqueue' => 1)
      end

      it 'preserves the remote-key failure response without enqueuing' do
        sign_body('{}')
        allow(ActivityPub::TagManager.instance).to receive(:uri_to_resource).with("#{remote_account.uri}#main-key", Account).and_return(nil)
        service = instance_double(ActivityPub::FetchRemoteKeyService)
        allow(ActivityPub::FetchRemoteKeyService).to receive(:new).and_return(service)
        expect(service).to receive(:call).with("#{remote_account.uri}#main-key", id: false, suppress_errors: false).once.and_raise(HTTP::ConnectionError, 'private fetch failure')
        expect(ActivityPub::ProcessingWorker).not_to receive(:perform_async)
        expect(ActivityPub::PriorityProcessingWorker).not_to receive(:perform_async)

        post :create, body: '{}'

        expect(response).to have_http_status(401)
        data = timing_entry
        expect(data['stage_calls']).to include('key_lookup' => 1, 'key_guard' => 1, 'key_resolution' => 1)
        expect(data['stage_calls']).not_to have_key('enqueue')
        expect(entries.first).not_to include('private fetch failure')
      end

      it 'does not emit measurement logs or affect enqueue when disabled' do
        allow(ActivityPub::InboxTiming).to receive(:start).and_return(nil)
        expect(ActivityPub::ProcessingWorker).to receive(:perform_async).with(remote_account.id, '{}', nil).once.and_return('job')

        post :create, body: '{}'

        expect(response).to have_http_status(202)
        expect(entries).to be_empty
      end

      it 'preserves digest rejection before key resolution or enqueue' do
        sign_body('{}', digest: Digest::SHA256.base64digest('different'))
        expect(ActivityPub::ProcessingWorker).not_to receive(:perform_async)
        expect(ActivityPub::PriorityProcessingWorker).not_to receive(:perform_async)

        post :create, body: '{}'

        expect(response).to have_http_status(401)
        data = timing_entry
        expect(data['stage_calls']).to include('digest' => 1, 'signature' => 1)
        expect(data['stage_calls']).not_to have_key('key_lookup')
        expect(data['stage_calls']).not_to have_key('enqueue')
      end

      it 'preserves the priority path and a nil client result' do
        allow(remote_account).to receive(:high_priority?).and_return(true)
        expect(ActivityPub::PriorityProcessingWorker).to receive(:perform_async).with(remote_account.id, '{}', nil).once.and_return(nil)

        post :create, body: '{}'

        expect(response).to have_http_status(202)
        expect(timing_entry).to include('enqueue' => 'no_job_id')
      end

      it 'reports the early unknown-actor acceptance without claiming an enqueue' do
        body = '{"type":"Delete","actor":"https://unknown.example/actor","object":"https://unknown.example/actor"}'
        expect(ActivityPub::ProcessingWorker).not_to receive(:perform_async)
        expect(ActivityPub::PriorityProcessingWorker).not_to receive(:perform_async)

        post :create, body: body

        expect(response).to have_http_status(202)
        data = timing_entry
        expect(data).to include('status' => 202, 'enqueue' => nil)
        expect(data['stage_calls']).to include('unknown_actor' => 1)
        expect(data['stage_calls']).not_to have_key('signature')
      end

      it 'measures collection header parsing, including its handled parse failure' do
        request.headers['Collection-Synchronization'] = 'not-a-valid-header'
        expect(ActivityPub::ProcessingWorker).to receive(:perform_async).with(remote_account.id, '{}', nil).once.and_return('job')
        expect(ActivityPub::FollowersSynchronizationWorker).not_to receive(:perform_async)

        post :create, body: '{}'

        expect(response).to have_http_status(202)
        expect(timing_entry['stage_calls']).to include('collection_sync' => 1, 'collection_prepare' => 1, 'enqueue' => 1)
      end

      it 'does not change a response when measurement logging fails' do
        allow(Rails.logger).to receive(:info).and_wrap_original do |original, *args, &block|
          raise IOError if args.first.is_a?(String) && args.first.start_with?(ActivityPub::InboxTiming::PREFIX)

          original.call(*args, &block)
        end
        expect(ActivityPub::ProcessingWorker).to receive(:perform_async).with(remote_account.id, '{}', nil).once.and_return('job')

        post :create, body: '{}'

        expect(response).to have_http_status(202)
      end

      it 'does not change a handled exception when a synchronous step raises' do
        allow(DeliveryFailureTracker).to receive(:reset!).and_raise(ActiveRecord::RecordNotFound)
        expect(ActivityPub::ProcessingWorker).not_to receive(:perform_async)

        post :create, body: '{}'

        expect(response).to have_http_status(404)
        data = timing_entry
        expect(data).to include('outcome' => 'raised', 'status' => nil, 'enqueue' => nil)
        expect(data['stage_calls']).to include('delivery_reset' => 1)
      end
    end
  end
end
