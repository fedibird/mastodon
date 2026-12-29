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

  def with_local_server(handler)
    listener = TCPServer.new('127.0.0.1', 0)
    worker = Thread.new do
      client = listener.accept
      handler.call(client)
    ensure
      client&.close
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
