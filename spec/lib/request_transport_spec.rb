# frozen_string_literal: true

require 'rails_helper'
require 'socket'
require 'timeout'
require 'zlib'

RSpec.describe 'Request real HTTP transport' do
  around do |example|
    WebMock.disable!
    example.run
  ensure
    WebMock.enable!
  end

  def with_local_server(handler, connections: 1)
    listener = TCPServer.new('127.0.0.1', 0)
    worker = Thread.new do
      results = Array.new(connections) do
        client = listener.accept
        handler.call(client)
      ensure
        client&.close
      end
      connections == 1 ? results.first : results
    end
    worker.report_on_exception = false
    yield "http://127.0.0.1:#{listener.addr[1]}", worker
  ensure
    worker&.kill if worker&.alive?
    worker&.join
    listener&.close
  end

  def response(body, headers = {})
    fields = { 'Content-Length' => body.bytesize.to_s, 'Connection' => 'keep-alive' }.merge(headers)
    "HTTP/1.1 200 OK\r\n#{fields.map { |key, value| "#{key}: #{value}\r\n" }.join}\r\n#{body}"
  end

  it 'makes an actual POST with options, body and custom headers' do
    handler = lambda do |socket|
      headers = socket.gets("\r\n\r\n")
      body = socket.read(headers[/Content-Length: (\d+)/i, 1].to_i)
      socket.write(response('received'))
      [headers, body]
    end

    with_local_server(handler) do |url, worker|
      Request.new(:post, "#{url}/inbox", allow_local: true, body: 'payload').add_headers('X-Custom' => 'test').perform do |res|
        expect(res.code).to eq(200)
        expect(res.body_with_limit).to eq('received')
      end

      headers, body = worker.value
      expect(headers).to start_with("POST /inbox HTTP/1.1\r\n")
      expect(headers).to match(/X-Custom: test/i)
      expect(body).to eq('payload')
    end
  end

  it 'closes a non-persistent connection when the caller does not read the response body' do
    handler = lambda do |socket|
      socket.gets("\r\n\r\n")
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: keep-alive\r\n\r\n")
      socket.wait_readable(1) && socket.read_nonblock(1, exception: false).nil?
    end

    with_local_server(handler) do |url, worker|
      Request.new(:get, url, allow_local: true).perform { |res| expect(res.code).to eq(200) }
      expect(worker.value).to be(true)
    end
  end

  it 'closes an unread non-persistent connection when the caller rejects the response' do
    handler = lambda do |socket|
      socket.gets("\r\n\r\n")
      socket.write("HTTP/1.1 400 Bad Request\r\nContent-Length: 100\r\nConnection: keep-alive\r\n\r\n")
      socket.wait_readable(1) && socket.read_nonblock(1, exception: false).nil?
    end

    with_local_server(handler) do |url, worker|
      expect do
        Request.new(:get, url, allow_local: true).perform do |_res|
          raise Mastodon::LengthValidationError
        end
      end.to raise_error(Mastodon::LengthValidationError)
      expect(worker.value).to be(true)
    end
  end

  [307, 308].each do |status|
    it "does not resend a pooled POST body to another origin on #{status}" do
      received = Queue.new
      target_handler = lambda do |socket|
        headers = socket.gets("\r\n\r\n")
        received << socket.read(headers[/Content-Length: (\d+)/i, 1].to_i)
        socket.write(response('unexpected'))
      end

      with_local_server(target_handler) do |target, _target_worker|
        source_handler = lambda do |socket|
          headers = socket.gets("\r\n\r\n")
          socket.read(headers[/Content-Length: (\d+)/i, 1].to_i)
          socket.write("HTTP/1.1 #{status} Redirect\r\nLocation: #{target}/inbox\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        end

        with_local_server(source_handler) do |source, _source_worker|
          pool = RequestPool.new
          expect do
            pool.with(source) do |client|
              Request.new(:post, "#{source}/inbox", allow_local: true, http_client: client, body: 'fixture payload').perform(&:code)
            end
          end.to raise_error(HTTP::StateError)
          expect(received).to be_empty
        end
      end
    end
  end

  it 'still follows a same-origin pooled 307 POST redirect' do
    handler = lambda do |socket|
      headers = socket.gets("\r\n\r\n")
      initial_body = socket.read(headers[/Content-Length: (\d+)/i, 1].to_i)
      socket.write("HTTP/1.1 307 Temporary Redirect\r\nLocation: /new-inbox\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n")
      redirected_headers = socket.gets("\r\n\r\n")
      redirected_body = socket.read(redirected_headers[/Content-Length: (\d+)/i, 1].to_i)
      socket.write(response('received'))
      [initial_body, redirected_headers, redirected_body]
    end

    with_local_server(handler) do |url, worker|
      pool = RequestPool.new
      pool.with(url) do |client|
        Request.new(:post, "#{url}/inbox", allow_local: true, http_client: client, body: 'fixture payload').perform do |res|
          expect(res.body_with_limit).to eq('received')
        end
      end
      initial_body, headers, redirected_body = worker.value
      expect(initial_body).to eq('fixture payload')
      expect(headers).to start_with("POST /new-inbox HTTP/1.1\r\n")
      expect(redirected_body).to eq(initial_body)
    end
  end

  it 'follows a redirect requiring a cookie, respecting Domain, Path and Secure' do
    handler = lambda do |socket|
      headers = socket.gets("\r\n\r\n")
      if headers.start_with?("GET /start ")
        socket.write("HTTP/1.1 302 Found\r\nLocation: /article\r\nSet-Cookie: gate=ok; Path=/\r\nSet-Cookie: private=no; Path=/private\r\nSet-Cookie: secure=no; Secure; Path=/\r\nSet-Cookie: foreign=no; Domain=unrelated.example; Path=/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
      else
        cookies = headers[/^Cookie: (.*)\r$/i, 1].to_s.split('; ').sort
        status = cookies == %w(caller=fixture gate=ok) ? '200 OK' : '403 Forbidden'
        socket.write("HTTP/1.1 #{status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
      end
      headers
    end

    with_local_server(handler, connections: 2) do |url, worker|
      request = Request.new(:get, "#{url}/start", allow_local: true, follow: true).add_headers('Cookie' => 'caller=fixture')
      expect(request.perform(&:code)).to eq(200)
      initial, redirected = worker.value
      expect(initial).to match(/^Cookie: caller=fixture\r$/i)
      expect(redirected).to start_with("GET /article HTTP/1.1\r\n")
      expect(redirected[/^Cookie: (.*)\r$/i, 1].to_s.split('; ')).to contain_exactly('caller=fixture', 'gate=ok')
    end
  end

  it 'never restores caller cookies after a cross-origin redirect, even on returning to the original origin' do
    destination = nil
    origin = nil
    source_handler = lambda do |socket|
      headers = socket.gets("\r\n\r\n")
      if headers.start_with?("GET /start ")
        socket.write("HTTP/1.1 302 Found\r\nLocation: #{destination}/hop\r\nSet-Cookie: gate=ok; Path=/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
      else
        socket.write(response('returned', 'Connection' => 'close'))
      end
      headers
    end
    target_handler = lambda do |socket|
      headers = socket.gets("\r\n\r\n")
      socket.write("HTTP/1.1 302 Found\r\nLocation: #{origin}/return\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
      headers
    end

    with_local_server(source_handler, connections: 2) do |source, source_worker|
      origin = source
      with_local_server(target_handler) do |target, target_worker|
        destination = target
        request = Request.new(:get, "#{source}/start", allow_local: true).add_headers('Cookie' => 'caller=fixture')
        expect(request.perform { |res| res.body_with_limit }).to eq('returned')

        initial, returned = source_worker.value
        expect(initial).to match(/^Cookie: caller=fixture\r$/i)
        # Server-issued cookies are scoped by the cookie jar, not by TCP port.
        expect(target_worker.value).to match(/^Cookie: gate=ok\r$/i)
        expect(returned).to match(/^Cookie: gate=ok\r$/i)
      end
    end
  end

  it 'deletes a redirect cookie with an empty value and resets state on a repeated perform' do
    invocation = 0
    handler = lambda do |socket|
      headers = socket.gets("\r\n\r\n")
      if headers.start_with?("GET /start ")
        invocation += 1
        cookie = invocation == 1 ? "Set-Cookie: gate=ok; Path=/\r\n" : ''
        socket.write("HTTP/1.1 302 Found\r\nLocation: /next\r\n#{cookie}Content-Length: 0\r\nConnection: close\r\n\r\n")
      elsif headers.start_with?("GET /next ")
        socket.write("HTTP/1.1 302 Found\r\nLocation: /done\r\nSet-Cookie: gate=; Path=/\r\nSet-Cookie: last=ok; Path=/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
      else
        socket.write(response('done', 'Connection' => 'close'))
      end
      headers
    end

    with_local_server(handler, connections: 6) do |url, worker|
      request = Request.new(:get, "#{url}/start", allow_local: true)
      2.times { expect(request.perform { |res| res.body_with_limit }).to eq('done') }
      first, next_hop, done, second, next_again, done_again = worker.value
      expect(first).not_to match(/^Cookie:/i)
      expect(next_hop).to match(/^Cookie: gate=ok\r$/i)
      expect(done).to match(/^Cookie: last=ok\r$/i)
      expect(second).not_to match(/^Cookie:/i)
      expect(next_again).not_to match(/^Cookie:/i)
      expect(done_again).to match(/^Cookie: last=ok\r$/i)
    end
  end

  it 'keeps redirect cookies within one pooled request and never sends them on the next request' do
    handler = lambda do |socket|
      initial = socket.gets("\r\n\r\n")
      socket.write("HTTP/1.1 302 Found\r\nLocation: /next\r\nSet-Cookie: gate=ok; Path=/\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n")
      redirected = socket.gets("\r\n\r\n")
      socket.write(response('received'))
      subsequent = socket.gets("\r\n\r\n")
      socket.write(response('new'))
      [initial, redirected, subsequent]
    end

    with_local_server(handler) do |url, worker|
      pool = RequestPool.new
      pool.with(url) do |client|
        expect(Request.new(:get, "#{url}/start", allow_local: true, http_client: client).perform { |res| res.body_with_limit }).to eq('received')
      end
      pool.with(url) do |client|
        expect(Request.new(:get, "#{url}/new", allow_local: true, http_client: client).perform { |res| res.body_with_limit }).to eq('new')
      end
      initial, redirected, subsequent = worker.value
      expect(initial).not_to match(/^Cookie:/i)
      expect(redirected).to match(/^Cookie: gate=ok\r$/i)
      expect(subsequent).not_to match(/^Cookie:/i)
    end
  end

  it 'reports an invalid redirect location as an HTTP error' do
    handler = lambda do |socket|
      socket.gets("\r\n\r\n")
      socket.write("HTTP/1.1 302 Found\r\nLocation: http://[broken\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    end

    with_local_server(handler) do |url, _worker|
      expect { Request.new(:get, url, allow_local: true).perform(&:code) }.to raise_error(HTTP::Error)
    end
  end

  it 'signs a redirected GET for the new request target and host' do
    keypair = OpenSSL::PKey::RSA.generate(2048)
    key_id = 'https://local.example/actor#main-key'
    actor = double(keypair: keypair)
    allow(ActivityPub::TagManager.instance).to receive(:key_uri_for).with(actor).and_return(key_id)

    target_handler = lambda do |socket|
      headers = socket.gets("\r\n\r\n")
      socket.write(response('received'))
      headers
    end

    with_local_server(target_handler) do |target, target_worker|
      source_handler = lambda do |socket|
        socket.gets("\r\n\r\n")
        socket.write("HTTP/1.1 302 Found\r\nLocation: #{target}/new?x=1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
      end

      with_local_server(source_handler) do |source, _source_worker|
        request = Request.new(:get, "#{source}/original", allow_local: true).on_behalf_of(actor)
        request.perform { |res| expect(res.body_with_limit).to eq('received') }

        headers = target_worker.value
        expect(headers).to start_with("GET /new?x=1 HTTP/1.1\r\n")
        host = headers[/^Host: (.+)\r$/i, 1]
        expect(host).to eq(target.delete_prefix('http://'))
        expected_signature = HttpSignatureDraft.new(keypair, key_id).sign({ 'Host' => host, 'Date' => request.headers.fetch('Date') }, :get, Addressable::URI.parse("#{target}/new?x=1"))
        expect(headers[/^Signature: (.+)\r$/i, 1]).to eq(expected_signature)
        expect(expected_signature).not_to eq(request.headers.fetch('Signature'))
      end
    end
  end

  it 'sends PURGE over a real socket' do
    handler = lambda do |socket|
      headers = socket.gets("\r\n\r\n")
      socket.write(response('purged'))
      headers
    end

    with_local_server(handler) do |url, worker|
      Request.new(:purge, "#{url}/cache", allow_local: true).perform do |res|
        expect(res.body_with_limit).to eq('purged')
      end
      expect(worker.value).to start_with("PURGE /cache HTTP/1.1\r\n")
    end
  end

  it 'rejects a prematurely closed framed body rather than accepting EOF' do
    handler = lambda do |socket|
      socket.gets("\r\n\r\n")
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 20\r\nConnection: close\r\n\r\nshort")
    end

    with_local_server(handler) do |url, _worker|
      expect do
        Request.new(:get, url, allow_local: true).perform { |res| res.body_with_limit }
      end.to raise_error(HTTP::ConnectionError)
    end
  end

  it 'rejects private destinations without an explicit local exception' do
    expect { Request.new(:get, 'http://127.0.0.1:1').perform }.to raise_error(Mastodon::PrivateNetworkAddressError)
  end

  it 'rejects a private redirected destination before the next connection' do
    allow(Request.const_get(:Socket)).to receive(:private_address_exceptions).and_return([IPAddr.new('127.0.0.1')])
    handler = lambda do |socket|
      socket.gets("\r\n\r\n")
      socket.write("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.2:1/blocked\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    end

    with_local_server(handler) do |url, _worker|
      expect { Request.new(:get, url).perform }.to raise_error(Mastodon::PrivateNetworkAddressError)
    end
  end

  it 'enforces the read timeout while the local server is silent' do
    handler = lambda do |socket|
      socket.gets("\r\n\r\n")
      sleep 3
    end

    with_local_server(handler) do |url, _worker|
      expect { Request.new(:get, url, allow_local: true, timeout_options: { read_timeout: 0.2, read_deadline: 2 }).perform }.to raise_error(HTTP::TimeoutError, /after 0.2 seconds/)
    end
  end

  it 'enforces the cumulative deadline even when a server keeps sending data' do
    handler = lambda do |socket|
      socket.gets("\r\n\r\n")
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n")
      100.times do
        socket.write('x')
        sleep 0.05
      end
    rescue Errno::EPIPE, Errno::ECONNRESET
      # The cumulative deadline closes the socket mid-body.
    end

    with_local_server(handler) do |url, _worker|
      expect do
        Request.new(:get, url, allow_local: true, timeout_options: { read_timeout: 2, read_deadline: 0.4 }).perform { |res| res.body_with_limit }
      end.to raise_error(HTTP::TimeoutError, /after a total of 0.4 seconds/)
    end
  end

  it 'reuses the persistent pool connection and resets the read deadline' do
    handler = lambda do |socket|
      2.times do |i|
        socket.gets("\r\n\r\n")
        socket.write(response("reply#{i}"))
      end
    end

    with_local_server(handler) do |url, _worker|
      pool = RequestPool.new
      2.times do |i|
        pool.with(url) do |client|
          Request.new(:get, "#{url}/#{i}", allow_local: true, http_client: client, timeout_options: { read_deadline: 1 }).perform do |res|
            expect(res.body_with_limit).to eq("reply#{i}")
          end
        end
        sleep 1.1 if i.zero?
      end
    end
  end

  it 'accepts complete gzip but rejects an unfinished compression stream with valid HTTP framing' do
    compressed = Zlib.gzip('a' * 4096)
    [compressed, compressed.byteslice(0, compressed.bytesize - 8)].each_with_index do |body, index|
      handler = lambda do |socket|
        socket.gets("\r\n\r\n")
        socket.write(response(body, 'Content-Encoding' => 'gzip'))
      end

      with_local_server(handler) do |url, _worker|
        if index.zero?
          Request.new(:get, url, allow_local: true).perform do |res|
            expect(res.body_with_limit).to eq('a' * 4096)
          end
        else
          expect do
            Request.new(:get, url, allow_local: true).perform { |res| res.body_with_limit }
          end.to raise_error(Zlib::Error)
        end
      end
    end
  end

  it 'preserves bounded gzip reads for the RSS client without auto inflation' do
    compressed = Zlib.gzip('a' * 4096)
    handler = lambda do |socket|
      socket.gets("\r\n\r\n")
      socket.write(response(compressed, 'Content-Encoding' => 'gzip'))
    end

    with_local_server(handler) do |url, _worker|
      Request.new(:get, url, allow_local: true, http_client: HTTP::Client.new, follow: nil).perform do |res|
        expect(ExternalBridge::RSS::BodyReader.read!(res, received_limit: compressed.bytesize, inflated_limit: 4096)).to eq('a' * 4096)
      end
    end
    with_local_server(handler) do |url, _worker|
      Request.new(:get, url, allow_local: true, http_client: HTTP::Client.new, follow: nil).perform do |res|
        expect { ExternalBridge::RSS::BodyReader.read!(res, received_limit: compressed.bytesize, inflated_limit: 4095) }.to raise_error(ExternalBridge::Error)
      end
    end
  end

  it 'waits for writable I/O when a TLS read requests it' do
    socket = double
    allow(socket).to receive(:read_nonblock).and_return(:wait_writable, 'data')
    allow(socket).to receive(:to_io).and_return(socket)
    allow(socket).to receive(:wait_writable).and_return(true)
    factory = double(open: socket)
    timeout = PerOperationWithDeadline.new(read_timeout: 1)
    timeout.connect(factory, 'fixture', 1234)
    expect(timeout.readpartial(4)).to eq('data')
    expect(socket).to have_received(:wait_writable).once
  end

  it 'preserves the write timeout when a real peer does not read' do
    sender, receiver = Socket.pair(:UNIX, :STREAM, 0)
    sender.setsockopt(Socket::SOL_SOCKET, Socket::SO_SNDBUF, 4096)
    timeout = PerOperationWithDeadline.new(write_timeout: 0.1)
    timeout.connect(double(open: sender), 'fixture', 1234)
    expect do
      Timeout.timeout(3) { loop { timeout.write('x' * 65_536) } }
    end.to raise_error(HTTP::TimeoutError)
  ensure
    sender&.close
    receiver&.close
  end
end
