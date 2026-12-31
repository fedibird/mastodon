# frozen_string_literal: true

require 'ipaddr'
require 'socket'
require 'resolv'

# Use our own timeout class to avoid using HTTP.rb's timeout block
# around the Socket#open method, since we use our own timeout blocks inside
# that method
#
# Also changes how the read timeout behaves so that it is cumulative (closer
# to HTTP::Timeout::Global, but still having distinct timeouts for other
# operation types)
class PerOperationWithDeadline < HTTP::Timeout::PerOperation
  READ_DEADLINE = 30

  def initialize(read_deadline: READ_DEADLINE, **options)
    super(**options)

    @read_deadline = read_deadline
  end

  def connect(socket_class, host, port, nodelay: false)
    @socket = socket_class.open(host, port)
    @socket.setsockopt(Socket::IPPROTO_TCP, Socket::TCP_NODELAY, 1) if nodelay
  end

  # Reset deadline when the connection is re-used for different requests
  def reset_counter
    @deadline = nil
  end

  # Read data from the socket
  def readpartial(size, buffer = nil)
    @deadline ||= Process.clock_gettime(Process::CLOCK_MONOTONIC) + @read_deadline

    timeout = false
    loop do
      result = @socket.read_nonblock(size, buffer, exception: false)

      return :eof if result.nil?

      remaining_time = @deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
      raise HTTP::TimeoutError, "Read timed out after a total of #{@read_deadline} seconds" if remaining_time <= 0
      raise HTTP::TimeoutError, "Read timed out after #{@read_timeout} seconds" if timeout
      return result unless result == :wait_readable || result == :wait_writable

      # marking the socket for timeout. Why is this not being raised immediately?
      # it seems there is some race-condition on the network level between calling
      # #read_nonblock and #wait_readable, in which #read_nonblock signalizes waiting
      # for reads, and when waiting for x seconds, it returns nil suddenly without completing
      # the x seconds. In a normal case this would be a timeout on wait/read, but it can
      # also mean that the socket has been closed by the server. Therefore we "mark" the
      # socket for timeout and try to read more bytes. If it returns :eof, it's all good, no
      # timeout. Else, the first timeout was a proper timeout.
      # This hack has to be done because io/wait#wait_readable doesn't provide a value for when
      # the socket is closed by the server, and HTTP::Parser doesn't provide the limit for the chunks.
      wait_time = [remaining_time, @read_timeout].min
      ready = result == :wait_readable ? @socket.to_io.wait_readable(wait_time) : @socket.to_io.wait_writable(wait_time)
      timeout = !ready
    end
  end
end

class Request
  # We enforce a 5s timeout on DNS resolving, 5s timeout on socket opening
  # and 5s timeout on the TLS handshake, meaning the worst case should take
  # about 15s in total
  TIMEOUT = { connect_timeout: 5, read_timeout: 10, write_timeout: 10, read_deadline: 30 }.freeze

  # HTTP.rb 6 bounds inflation slices (keep that behavior) but discards an
  # unfinished compression stream on EOF. Preserve HTTP.rb 5's rejection of a
  # truncated gzip/deflate body for Request clients without changing the stock
  # feature used by other HTTP clients.
  class StrictResponseInflater < HTTP::Response::Inflater
    private

    def close_zstream
      stream = zstream
      return if stream.closed?

      stream.finish if stream.total_in.positive?
    ensure
      stream&.close unless stream&.closed?
    end
  end

  class StrictAutoInflate < HTTP::Features::AutoInflate
    def stream_for(connection, encoding: Encoding::BINARY)
      HTTP::Response::Body.new(StrictResponseInflater.new(connection, max_size: max_size), encoding: encoding)
    end
  end

  # HTTP.rb's Session manages cookies across redirects, but Client does not.
  # Keep cookie state local to one perform call and delegate cookie matching
  # (including domain, path, Secure, expiration) to HTTP::CookieJar.
  class RedirectCookieJar
    def initialize(request)
      @origin = request.uri.origin
      @jar = HTTP::CookieJar.new
      @caller_cookies = HTTP::Cookie.cookie_value_to_hash(request.headers['Cookie'].to_s).map do |name, value|
        cookie = HTTP::Cookie.new(name, value, origin: @origin)
        @jar.add(cookie)
        cookie
      end
      @left_origin = false
    end

    def apply(response, request)
      response.cookies.each do |cookie|
        if cookie.value.empty?
          @jar.delete(cookie)
        else
          @jar.add(cookie)
        end
      end

      # Like Session, never restore caller-supplied credentials after leaving
      # the initial origin, even if a later redirect returns to it.
      @left_origin ||= request.uri.origin != @origin
      cookies = @jar.cookies(request.uri)
      cookies = cookies.reject { |cookie| @caller_cookies.any? { |own| own.equal?(cookie) } } if @left_origin

      if cookies.empty?
        request.headers.delete('Cookie')
      else
        request.headers['Cookie'] = cookies.map { |cookie| "#{cookie.name}=#{cookie.value}" }.join('; ')
      end
    end
  end

  HTTP::Options.register_feature(:fedibird_strict_auto_inflate, StrictAutoInflate)
  private_constant :StrictResponseInflater, :StrictAutoInflate, :RedirectCookieJar

  include RoutingHelper

  def initialize(verb, url, **options)
    raise ArgumentError if url.blank?

    @verb        = verb
    @url         = Addressable::URI.parse(url).normalize
    @http_client = options.delete(:http_client)
    @allow_local = options.delete(:allow_local)
    timeout_options = TIMEOUT.merge(options.delete(:timeout_options) || {})
    @options     = {
      follow: {
        max_hops: 3,
        on_redirect: ->(response, request) { re_sign_on_redirect(response, request) },
      },
    }.merge(options).merge(
      socket_class: use_proxy? || @allow_local ? ProxySocket : Socket,
      timeout_class: PerOperationWithDeadline,
      timeout_options: timeout_options
    )
    @options     = @options.merge(proxy_url)        if use_proxy?
    @options     = @options.merge(second_proxy_url) if use_second_proxy?
    @headers     = {}

    @signing = nil

    raise Mastodon::HostValidationError, 'Instance does not support hidden service connections' if block_hidden_service?

    set_common_headers!
    set_digest! if options.key?(:body)
  end

  def on_behalf_of(actor, key_id_format = :uri, sign_with: nil)
    raise ArgumentError, 'actor must not be nil' if actor.nil?

    key_id = ActivityPub::TagManager.instance.key_uri_for(actor)
    keypair = sign_with.present? ? OpenSSL::PKey::RSA.new(sign_with) : actor.keypair
    @signing = HttpSignatureDraft.new(keypair, key_id)

    self
  end

  def add_headers(new_headers)
    @headers.merge!(new_headers)
    self
  end

  attr_reader :http_request_started_at

  # URI string passed to the HTTP client after transport normalization.
  # ActivityPub object identifiers are compared separately and are not rewritten.
  def normalized_uri
    @url.to_s
  end

  def perform
    begin
      # Signature headers are built before this timestamp. The stamp is
      # the HTTP client send, so a signing error is not a started request.
      request_options = request_options_with_redirect_cookies
      @http_request_started_at = Time.now.utc
      # HTTP.rb recognizes PURGE but does not expose a #purge convenience method.
      response = if @verb == :purge
                   http_client.request(:purge, @url.to_s, **request_options)
                 else
                   http_client.public_send(@verb, @url.to_s, **request_options)
                 end
    rescue URI::Error => e
      # HTTP.rb 6 resolves redirect locations with stdlib URI.join, whose
      # parsing errors can escape outside the HTTP::Error hierarchy.
      @http_client&.close
      raise HTTP::URI::InvalidError, e.message
    rescue => e
      @http_client&.close
      raise e.class, "#{e.message} on #{@url}", e.backtrace[0]
    end

    begin
      yield response if block_given?
    ensure
      response.truncated_body if http_client.persistent? && !response.connection.finished_request?
      http_client.close unless http_client.persistent? && response.connection.finished_request?
    end
  end

  def headers
    (@signing ? @headers.merge('Signature' => signature) : @headers)
  end

  class << self
    def valid_url?(url)
      begin
        parsed_url = Addressable::URI.parse(url)
      rescue Addressable::URI::InvalidURIError
        return false
      end

      %w(http https).include?(parsed_url.scheme) && parsed_url.host.present?
    end

    # HTTP.rb 6's chainable methods return a Session. Non-persistent
    # sessions cannot close a response's underlying client, and persistent
    # sessions pool across origins. Request owns the connection lifetime and
    # RequestPool owns the origin boundary; keep one explicit Client here.
    def http_client(site: nil, keep_alive_timeout: 5)
      HTTP::Client.new(
        features: { fedibird_strict_auto_inflate: {} },
        persistent: site,
        keep_alive_timeout: keep_alive_timeout
      )
    end
  end

  private

  def request_options_with_redirect_cookies
    options = @options.merge(headers: headers)
    follow = options[:follow]
    follow = {} if follow == true
    return options unless follow.is_a?(Hash)

    on_redirect = follow[:on_redirect]
    cookies = nil

    options.merge(follow: follow.merge(on_redirect: lambda do |response, request|
      cookies ||= RedirectCookieJar.new(response.request)
      on_redirect&.call(response, request)
      cookies.apply(response, request)
    end))
  end

  def set_common_headers!
    @headers['User-Agent']      = Mastodon::Version.user_agent
    @headers['Host']            = @url.host
    @headers['Date']            = Time.now.utc.httpdate
    @headers['Accept-Encoding'] = 'gzip' if @verb != :head
  end

  def set_digest!
    @headers['Digest'] = "SHA-256=#{Digest::SHA256.base64digest(@options[:body])}"
  end

  def signature
    @signing.sign(@headers.without('User-Agent', 'Accept-Encoding'), @verb, @url)
  end

  def re_sign_on_redirect(_response, request)
    # Delete existing signature if there is one, since it will be invalid
    request.headers.delete('Signature')

    return unless @signing.present? && @verb == :get

    signed_headers = request.headers.to_h.slice(*@headers.keys)
    unless @headers.keys.all? { |key| signed_headers.key?(key) }
      # We have lost some headers in the process, so don't sign the new
      # request, in order to avoid issuing a valid signature with fewer
      # conditions than expected.

      Rails.logger.warn { "Some headers (#{@headers.keys - signed_headers.keys}) have been lost on redirect from {@uri} to #{request.uri}, this should not happen. Skipping signatures" }
      return
    end

    signature_value = @signing.sign(signed_headers.without('User-Agent', 'Accept-Encoding'), @verb, Addressable::URI.parse(request.uri))
    request.headers['Signature'] = signature_value
  end

  def http_client
    @http_client ||= Request.http_client
  end

  def use_proxy?
    proxy_url.present?
  end

  def proxy_url
    if hidden_service? && Rails.configuration.x.http_client_hidden_proxy.present?
      Rails.configuration.x.http_client_hidden_proxy
    else
      Rails.configuration.x.http_client_proxy
    end
  end

  def use_second_proxy?
    Rails.configuration.x.http_client_second_proxy.present? && Rails.configuration.x.domain_to_use_second_proxy.include?(Addressable::URI.parse(@url).host)
  end

  def second_proxy_url
    if hidden_service? && Rails.configuration.x.http_client_second_hidden_proxy.present?
      Rails.configuration.x.http_client_second_hidden_proxy
    else
      Rails.configuration.x.http_client_second_proxy
    end
  end

  def block_hidden_service?
    !Rails.configuration.x.access_to_hidden_service && hidden_service?
  end

  def hidden_service?
    /\.(onion|i2p)$/.match?(@url.host)
  end

  module ClientLimit
    def truncated_body(limit = 1.megabyte)
      if charset.nil?
        encoding = Encoding::BINARY
      else
        begin
          encoding = Encoding.find(charset)
        rescue ArgumentError
          encoding = Encoding::BINARY
        end
      end

      contents = String.new(encoding: encoding)

      loop do
        # HTTP.rb 6 signals a completed body with EOFError instead of nil.
        # Premature framed EOF still raises HTTP::ConnectionError.
        chunk = begin
          readpartial
        rescue EOFError
          nil
        end
        break if chunk.nil?

        contents << chunk
        chunk.clear

        break if contents.bytesize > limit
      end

      contents
    end

    def body_with_limit(limit = 1.megabyte)
      raise Mastodon::LengthValidationError if content_length.present? && content_length > limit

      contents = truncated_body(limit)
      raise Mastodon::LengthValidationError if contents.bytesize > limit
      contents
    end
  end

  if ::HTTP::Response.methods.include?(:body_with_limit) && !Rails.env.production?
    abort 'HTTP::Response#body_with_limit is already defined, the monkey patch will not be applied'
  else
    class ::HTTP::Response
      include Request::ClientLimit
    end
  end

  class Socket < TCPSocket
    class << self
      def open(host, *args)
        outer_e = nil
        port    = args.first

        addresses = []
        begin
          addresses = [IPAddr.new(host)]
        rescue IPAddr::InvalidAddressError
          Resolv::DNS.open do |dns|
            dns.timeouts = 5
            addresses = dns.getaddresses(host)
            addresses = addresses.filter { |addr| addr.is_a?(Resolv::IPv6) }.take(2) + addresses.filter { |addr| !addr.is_a?(Resolv::IPv6) }.take(2)
          end
        end

        socks = []
        addr_by_socket = {}

        addresses.each do |address|
          begin
            check_private_address(address, host)

            sock     = ::Socket.new(address.is_a?(Resolv::IPv6) ? ::Socket::AF_INET6 : ::Socket::AF_INET, ::Socket::SOCK_STREAM, 0)
            sockaddr = ::Socket.pack_sockaddr_in(port, address.to_s)

            sock.setsockopt(::Socket::IPPROTO_TCP, ::Socket::TCP_NODELAY, 1)

            sock.connect_nonblock(sockaddr)

            # If that hasn't raised an exception, we somehow managed to connect
            # immediately, close pending sockets and return immediately
            socks.each(&:close)
            return sock
          rescue IO::WaitWritable
            socks << sock
            addr_by_socket[sock] = sockaddr
          rescue => e
            outer_e = e
          end
        end

        until socks.empty?
          _, available_socks, = IO.select(nil, socks, nil, Request::TIMEOUT[:connect_timeout])

          if available_socks.nil?
            socks.each(&:close)
            raise HTTP::TimeoutError, "Connect timed out after #{Request::TIMEOUT[:connect_timeout]} seconds"
          end

          available_socks.each do |sock|
            socks.delete(sock)

            begin
              sock.connect_nonblock(addr_by_socket[sock])
            rescue Errno::EISCONN
              # Do nothing
            rescue => e
              sock.close
              outer_e = e
              next
            end

            socks.each(&:close)
            return sock
          end
        end

        if outer_e
          raise outer_e
        else
          raise SocketError, "No address for #{host}"
        end
      end

      alias new open

      def check_private_address(address, host)
        addr = IPAddr.new(address.to_s)
        return if private_address_exceptions.any? { |range| range.include?(addr) }
        raise Mastodon::PrivateNetworkAddressError, host if PrivateAddressCheck.private_address?(addr)
      end

      def private_address_exceptions
        @private_address_exceptions = begin
          (ENV['ALLOWED_PRIVATE_ADDRESSES'] || '').split(',').map { |addr| IPAddr.new(addr) }
        end
      end
    end
  end

  class ProxySocket < Socket
    class << self
      def check_private_address(_address, _host)
        # Accept connections to private addresses as HTTP proxies will usually
        # be on local addresses
        nil
      end
    end
  end

  private_constant :ClientLimit, :Socket, :ProxySocket
end
