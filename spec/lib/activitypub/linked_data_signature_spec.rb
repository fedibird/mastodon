require 'rails_helper'

RSpec.describe ActivityPub::LinkedDataSignature do
  include JsonLdHelper

  let!(:sender) { Fabricate(:account, uri: 'http://example.com/alice') }

  let(:raw_json) do
    {
      '@context' => 'https://www.w3.org/ns/activitystreams',
      'id' => 'http://example.com/hello-world',
      'type' => 'Note',
      'content' => 'Hello world',
    }
  end

  let(:signed_json) { raw_json.merge('signature' => signature) }
  let(:json) { signed_json }

  subject { described_class.new(json) }

  before do
    stub_jsonld_contexts!
  end

  describe '#verify_account!' do
    context 'when signature matches' do
      let(:raw_signature) do
        {
          'creator' => 'http://example.com/alice',
          'created' => '2017-09-23T20:21:34Z',
        }
      end

      let(:signature) { raw_signature.merge('type' => 'RsaSignature2017', 'signatureValue' => sign(sender, raw_signature, raw_json)) }

      it 'returns creator' do
        expect(subject.verify_account!).to eq sender
      end
    end

    context 'when signature has an expiration' do
      let(:raw_signature) do
        {
          'creator' => 'http://example.com/alice',
          'created' => '2025-01-01T00:00:00Z',
          'expires' => expires,
        }
      end

      let(:signature) { raw_signature.merge('type' => 'RsaSignature2017', 'signatureValue' => sign(sender, raw_signature, raw_json)) }

      around do |example|
        travel_to(Time.utc(2025, 1, 2, 0)) { example.run }
      end

      context 'with a future expiration' do
        let(:expires) { '2025-01-03T00:00:00Z' }

        it 'returns the creator' do
          expect(subject.verify_account!).to eq sender
        end
      end

      context 'with an expired signature' do
        let(:expires) { '2025-01-01T23:59:59Z' }

        it 'rejects it' do
          expect(subject.verify_account!).to be_nil
        end
      end

      context 'with expiration equal to the current time' do
        let(:expires) { '2025-01-02T00:00:00Z' }

        it 'rejects it' do
          expect(subject.verify_account!).to be_nil
        end
      end

      context 'when a signed expiration is removed' do
        let(:expires) { '2025-01-03T00:00:00Z' }
        let(:json) { signed_json.merge('signature' => signature.without('expires')) }

        it 'rejects the modified signature' do
          expect(subject.verify_account!).to be_nil
        end
      end

      context 'with malformed expiration' do
        let(:expires) { '2025-01-03T00:00:00Z' }
        let(:json) { signed_json.merge('signature' => signature.merge('expires' => 'not-a-time')) }

        it 'rejects it' do
          expect(ActivityPub::TagManager.instance).not_to receive(:uri_to_resource)
          expect(subject.verify_account!).to be_nil
        end
      end
    end

    context 'with unsupported JSON-LD features' do
      let(:raw_signature) do
        {
          'creator' => 'http://example.com/alice',
          'created' => '2017-09-23T20:21:34Z',
        }
      end

      let(:signature) { raw_signature.merge('type' => 'RsaSignature2017', 'signatureValue' => sign(sender, raw_signature, raw_json)) }

      it 'accepts the unmodified signed document' do
        expect(subject.verify_account!).to eq sender
      end

      %w(@graph @included @reverse).each do |keyword|
        it "rejects #{keyword} before canonicalization and key lookup" do
          document = signed_json.merge('object' => [{ keyword => {} }])
          verifier = described_class.new(document)

          expect { verifier.check_jsonld_limits!(document) }.to raise_error(JsonLdHelper::InvalidLdDocument, 'Unsupported JSON-LD keyword')
          expect(verifier).not_to receive(:ambiguous_jsonld_structure?)
          expect(ActivityPub::StrictRdfCanonicalizer).not_to receive(:new)
          expect(ActivityPub::TagManager.instance).not_to receive(:uri_to_resource)

          expect(verifier.verify_account!).to be_nil
        end
      end

      it 'rejects excessive node count before canonicalization and key lookup' do
        document = signed_json.merge('object' => Array.new(1_001, 'value'))
        verifier = described_class.new(document)

        expect { verifier.check_jsonld_limits!(document) }.to raise_error(JsonLdHelper::InvalidLdDocument, 'JSON-LD node limit exceeded')
        expect(verifier).not_to receive(:ambiguous_jsonld_structure?)
        expect(ActivityPub::StrictRdfCanonicalizer).not_to receive(:new)
        expect(ActivityPub::TagManager.instance).not_to receive(:uri_to_resource)

        expect(verifier.verify_account!).to be_nil
      end

      it 'rejects an invalid signature encoding before key lookup' do
        document = signed_json.merge('signature' => signature.merge('signatureValue' => 'invalid'))

        expect(ActivityPub::TagManager.instance).not_to receive(:uri_to_resource)
        expect(described_class.new(document).verify_account!).to be_nil
      end
    end

    context 'with JSON-LD input limits' do
      it 'accepts exactly 1,000 nodes' do
        expect { check_jsonld_limits!({ 'items' => Array.new(998, 'value') }) }.not_to raise_error
      end

      it 'rejects 1,001 nodes' do
        expect { check_jsonld_limits!({ 'items' => Array.new(999, 'value') }) }.to raise_error(JsonLdHelper::InvalidLdDocument, 'JSON-LD node limit exceeded')
      end

      it 'accepts nesting at depth 100' do
        document = 100.times.reduce('value') { |child, _| { 'object' => child } }
        expect { check_jsonld_limits!(document) }.not_to raise_error
      end

      it 'rejects nesting beyond depth 100' do
        document = 101.times.reduce('value') { |child, _| [child] }
        expect { check_jsonld_limits!(document) }.to raise_error(JsonLdHelper::InvalidLdDocument, 'JSON-LD depth limit exceeded')
      end
    end

    context 'with strict RDF validation' do
      let(:raw_signature) do
        {
          'creator' => 'http://example.com/alice',
          'created' => '2017-09-23T20:21:34Z',
        }
      end

      let(:signature) { raw_signature.merge('type' => 'RsaSignature2017', 'signatureValue' => sign(sender, raw_signature, raw_json)) }

      it 'rejects an invalid document IRI before key lookup' do
        document = signed_json.merge('id' => 'http://example.com/not valid')
        expect(ActivityPub::TagManager.instance).not_to receive(:uri_to_resource)
        expect(described_class.new(document).verify_account!).to be_nil
      end

      it 'rejects an invalid language tag before key lookup' do
        document = signed_json.merge('contentMap' => { 'en_US' => 'Hello' })
        expect(ActivityPub::TagManager.instance).not_to receive(:uri_to_resource)
        expect(described_class.new(document).verify_account!).to be_nil
      end

      it 'rejects an invalid signature timestamp literal before key lookup' do
        document = signed_json.merge('signature' => signature.merge('created' => 'not-a-date'))
        expect(ActivityPub::TagManager.instance).not_to receive(:uri_to_resource)
        expect(described_class.new(document).verify_account!).to be_nil
      end

      it 'accepts a signature over valid multilingual content' do
        document = raw_json.merge('contentMap' => { 'ja' => 'こんにちは', 'en' => 'Hello' })
        signed = described_class.new(document).sign!(sender)
        expect(described_class.new(signed).verify_account!).to eq sender
      end

      it 'accepts a signature over a JSON-LD list with blank nodes' do
        document = raw_json.merge(
          '@context' => [raw_json['@context'], { 'parts' => { '@id' => 'https://example.com/ns#parts', '@container' => '@list' } }],
          'parts' => %w(first second third)
        )
        signed = described_class.new(document).sign!(sender)
        expect(described_class.new(signed).verify_account!).to eq sender
      end
    end

    context 'when local account record is missing a public key' do
      let(:raw_signature) do
        {
          'creator' => 'http://example.com/alice',
          'created' => '2017-09-23T20:21:34Z',
        }
      end

      let(:signature) { raw_signature.merge('type' => 'RsaSignature2017', 'signatureValue' => sign(sender, raw_signature, raw_json)) }

      let(:service_stub) { instance_double(ActivityPub::FetchRemoteKeyService) }

      before do
        # Ensure signature is computed with the old key
        signature

        # Unset key
        old_key = sender.public_key
        sender.update!(private_key: '', public_key: '')

        allow(ActivityPub::FetchRemoteKeyService).to receive(:new).and_return(service_stub)

        allow(service_stub).to receive(:call).with('http://example.com/alice') do
          sender.update!(public_key: old_key)
          sender
        end
      end

      it 'fetches key and returns creator' do
        expect(subject.verify_account!).to eq sender
        expect(service_stub).to have_received(:call).with('http://example.com/alice').once
      end
    end

    context 'when signature is missing' do
      let(:signature) { nil }

      it 'returns nil' do
        expect(subject.verify_account!).to be_nil
      end
    end

    context 'when signature is tampered' do
      let(:raw_signature) do
        {
          'creator' => 'http://example.com/alice',
          'created' => '2017-09-23T20:21:34Z',
        }
      end

      let(:signature) { raw_signature.merge('type' => 'RsaSignature2017', 'signatureValue' => 's69F3mfddd99dGjmvjdjjs81e12jn121Gkm1') }

      it 'returns nil' do
        expect(subject.verify_account!).to be_nil
      end
    end

    context 'when an attribute has been removed from the document' do
      let(:signature) { raw_signature.merge('type' => 'RsaSignature2017', 'signatureValue' => sign(sender, raw_signature, raw_json)) }
      let(:json) { signed_json.without('content') }

      let(:raw_signature) do
        {
          'creator' => 'http://example.com/alice',
          'created' => '2017-09-23T20:21:34Z',
        }
      end

      it 'returns nil' do
        expect(subject.verify_account!).to be_nil
      end
    end

    context 'when an attribute has been added to the document' do
      let(:signature) { raw_signature.merge('type' => 'RsaSignature2017', 'signatureValue' => sign(sender, raw_signature, raw_json)) }
      let(:json) { signed_json.merge('attributedTo' => 'http://example.com/bob') }

      let(:raw_signature) do
        {
          'creator' => 'http://example.com/alice',
          'created' => '2017-09-23T20:21:34Z',
        }
      end

      it 'returns nil' do
        expect(subject.verify_account!).to be_nil
      end
    end

    context 'when an existing attribute has been changed' do
      let(:signature) { raw_signature.merge('type' => 'RsaSignature2017', 'signatureValue' => sign(sender, raw_signature, raw_json)) }
      let(:json) { signed_json.merge('content' => 'oops') }

      let(:raw_signature) do
        {
          'creator' => 'http://example.com/alice',
          'created' => '2017-09-23T20:21:34Z',
        }
      end

      it 'returns nil' do
        expect(subject.verify_account!).to be_nil
      end
    end
  end

  describe '#sign!' do
    subject { described_class.new(raw_json).sign!(sender) }

    it 'returns a hash with a signature, the expected context, and the signature can be verified', :aggregate_failures do
      expect(subject).to be_a Hash
      expect(subject['signature']).to be_a Hash
      expect(subject['signature']['signatureValue']).to be_present
      expect(Array(subject['@context'])).to include('https://w3id.org/security/v1')
      expect(described_class.new(subject).verify_account!).to eq sender
    end
  end

  def sign(from_account, options, document)
    options_hash   = Digest::SHA256.hexdigest(canonicalize(options.merge('@context' => ActivityPub::LinkedDataSignature::CONTEXT)))
    document_hash  = Digest::SHA256.hexdigest(canonicalize(document))
    to_be_verified = options_hash + document_hash
    Base64.strict_encode64(from_account.keypair.sign(OpenSSL::Digest.new('SHA256'), to_be_verified))
  end
end
