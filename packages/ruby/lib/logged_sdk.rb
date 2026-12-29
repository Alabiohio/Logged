# frozen_string_literal: true

require "json"
require "net/http"
require "openssl"
require "securerandom"
require "time"
require "timeout"
require "uri"

module LoggedSDK
  VERSION = "0.1.0"
  DEFAULT_BASE_URL = "https://logged.oheo.site"
  MAX_REQUEST_BYTES = 256 * 1024
  MAX_EVENTS = 100
  LEVELS = %w[log debug info success warn error].freeze
  ENVIRONMENTS = %w[development staging production].freeze
  RETRYABLE_STATUSES = [408, 425, 429, 500, 502, 503, 504].freeze

  class Error < StandardError; end

  class ValidationError < Error
    attr_reader :code

    def initialize(message, code: "INVALID_EVENT")
      super(message)
      @code = code
    end
  end

  class QueueFullError < Error; end
  class ClientClosedError < Error; end
  class ProtocolError < Error; end

  class DeliveryError < Error
    attr_reader :cause

    def initialize(message, cause: nil)
      super(message)
      @cause = cause
    end
  end

  class ApiError < Error
    attr_reader :status, :code, :body, :retryable, :dropped_events

    def initialize(message, status:, code: nil, body: nil, retryable: false, dropped_events: [])
      super(message)
      @status = status
      @code = code
      @body = body
      @retryable = retryable
      @dropped_events = dropped_events
    end
  end

  class PartialBatchError < Error
    attr_reader :rejected_events

    def initialize(rejected_events)
      @rejected_events = rejected_events
      super("Logged rejected #{rejected_events.length} event(s) from a partially accepted batch.")
    end
  end

  HttpResponse = Struct.new(:status, :headers, :body, keyword_init: true)
  PendingBatch = Struct.new(:body, :idempotency_key, :events, keyword_init: true)

  module EventContract
    module_function

    STRING_LIMITS = {
      "source" => 64, "url" => 2_048, "pathname" => 2_048, "stack" => 51_200,
      "release" => 256, "serverName" => 256, "traceId" => 256, "spanId" => 256,
      "transaction" => 256
    }.freeze
    OBJECT_LIMITS = {
      "metadata" => 51_200, "tags" => 16_384, "contexts" => 16_384, "exception" => 51_200
    }.freeze
    SENSITIVE_KEY = /(password|passwd|secret|token|apikey|accesstoken|refreshtoken|authorization|bearer|cookie|sessionid|session|jwt|clientsecret|privatekey|credential|auth)/i
    TOKEN_PATTERNS = [
      /(authorization\s*:\s*)(bearer\s*)?[A-Za-z0-9._~+\/=-]{4,}/i,
      /\bBearer\s+[A-Za-z0-9._~+\/=-]{4,}/i,
      /((?:api[_-]?key|client[_-]?secret|secret|token|access[_-]?token|refresh[_-]?token|session[_-]?id|password|passwd|cookie|jwt|authorization|bearer)[\s:=]+)[A-Za-z0-9._~+\/=-]+(?:-[A-Za-z0-9._~+\/=-]+)*/i
    ].freeze

    def normalize(event, environment:, api_key:, now: Time.now.utc)
      raise ValidationError, "Event must be a JSON object." unless event.is_a?(Hash)

      normalized = canonicalize(event)
      normalized = redact(normalized, api_key)
      level = normalized["level"]
      unless LEVELS.include?(level)
        raise ValidationError.new("Field 'level' must be one of log, debug, info, success, warn, or error.", code: "INVALID_LOG_LEVEL")
      end

      message = normalized["message"]
      unless message.is_a?(String) && !message.empty?
        raise ValidationError.new("Field 'message' must be a non-empty string.", code: "INVALID_MESSAGE")
      end
      validate_string(message, "message", 10_240, "FIELD_TOO_LARGE")

      if normalized.key?("eventId")
        event_id = normalized["eventId"]
        unless event_id.is_a?(String) && !event_id.empty? && valid_utf8?(event_id) && event_id.bytesize <= 128
          raise ValidationError.new("Field 'eventId' must be a non-empty string of at most 128 UTF-8 bytes.", code: "INVALID_EVENT_ID")
        end
      else
        normalized["eventId"] = "evt_#{SecureRandom.hex(16)}"
      end

      normalized["timestamp"] = normalize_timestamp(normalized["timestamp"], now) if normalized.key?("timestamp")
      normalized["timestamp"] ||= now.utc.iso8601(3)

      selected_environment = normalized["environment"]
      if selected_environment.nil?
        normalized["environment"] = environment if environment
      elsif !ENVIRONMENTS.include?(selected_environment)
        raise ValidationError.new("Field 'environment' must be development, staging, or production.", code: "INVALID_ENVIRONMENT")
      end
      normalized["source"] = "server" if normalized["source"].nil?

      STRING_LIMITS.each do |field, limit|
        value = normalized[field]
        next if value.nil?
        validate_string(value, field, limit)
      end
      OBJECT_LIMITS.each do |field, limit|
        value = normalized[field]
        next if value.nil?
        unless value.is_a?(Hash)
          raise ValidationError.new("Field '#{field}' must be a JSON object.", code: "INVALID_FIELD")
        end
        if json_bytes(value).bytesize > limit
          raise ValidationError.new("Field '#{field}' exceeds the #{limit} byte serialized UTF-8 limit.", code: "FIELD_TOO_LARGE")
        end
      end
      json_bytes(normalized)
      normalized
    rescue JSON::GeneratorError, EncodingError, TypeError => error
      raise ValidationError.new("Event contains a value that cannot be encoded as JSON: #{error.message}", code: "INVALID_EVENT")
    end

    def serialize_batch(events)
      json_bytes("events" => events)
    rescue JSON::GeneratorError, EncodingError, TypeError => error
      raise ValidationError.new("Batch cannot be encoded as JSON: #{error.message}", code: "INVALID_EVENT")
    end

    def canonicalize(value)
      case value
      when Hash
        value.each_with_object({}) do |(key, nested), result|
          unless key.is_a?(String) || key.is_a?(Symbol)
            raise ValidationError.new("Event object keys must be strings.", code: "INVALID_FIELD")
          end
          result[key.to_s] = canonicalize(nested)
        end
      when Array
        value.map { |nested| canonicalize(nested) }
      when String
        value.encode(Encoding::UTF_8)
      else
        value
      end
    end
    private_class_method :canonicalize

    def redact(value, api_key)
      case value
      when Hash
        value.each_with_object({}) do |(key, nested), result|
          compact_key = key.downcase.gsub(/[^a-z0-9]/, "")
          result[key] = if compact_key.match?(SENSITIVE_KEY)
                          "[REDACTED]"
                        else
                          redact(nested, api_key)
                        end
        end
      when Array
        value.map { |nested| redact(nested, api_key) }
      when String
        redacted = redact_tokens(value)
        api_key.empty? ? redacted : redacted.gsub(api_key, "[REDACTED]")
      else
        value
      end
    end

    def redact_tokens(value)
      TOKEN_PATTERNS.each_with_index.reduce(value.dup) do |text, (pattern, index)|
        replacement = index == 0 ? '\1[REDACTED]' : (index == 2 ? '\1[REDACTED]' : "[REDACTED]")
        text.gsub(pattern, replacement)
      end
    end
    private_class_method :redact_tokens

    def normalize_timestamp(value, now)
      unless value.is_a?(String) && /\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)\z/.match?(value)
        raise ValidationError.new("Field 'timestamp' must be a valid ISO-8601 timestamp no more than 5 minutes in the future.", code: "INVALID_TIMESTAMP")
      end
      parsed = Time.iso8601(value)
      if parsed > now + 300
        raise ValidationError.new("Field 'timestamp' must be no more than 5 minutes in the future.", code: "INVALID_TIMESTAMP")
      end
      parsed.utc.iso8601(3)
    rescue ArgumentError
      raise ValidationError.new("Field 'timestamp' must be a valid ISO-8601 timestamp no more than 5 minutes in the future.", code: "INVALID_TIMESTAMP")
    end
    private_class_method :normalize_timestamp

    def validate_string(value, field, limit, code = "FIELD_TOO_LARGE")
      unless value.is_a?(String) && valid_utf8?(value)
        raise ValidationError.new("Field '#{field}' must be a valid UTF-8 string.", code: "INVALID_FIELD")
      end
      if value.bytesize > limit
        raise ValidationError.new("Field '#{field}' exceeds the #{limit} byte UTF-8 limit.", code: code)
      end
    end
    private_class_method :validate_string

    def valid_utf8?(value)
      value.encode(Encoding::UTF_8).valid_encoding?
    rescue EncodingError
      false
    end
    private_class_method :valid_utf8?

    def json_bytes(value)
      JSON.generate(value, allow_nan: false).encode(Encoding::UTF_8)
    end
    private_class_method :json_bytes
  end

  class Client
    attr_reader :environment

    def initialize(api_key: ENV["LOGGED_API_KEY"], base_url: nil, environment: nil, timeout: nil,
                   batch_size: 100, max_batch_bytes: MAX_REQUEST_BYTES, max_queue_size: 1_000,
                   flush_interval: 0.1, max_retries: 3, retry_base_delay: 0.25,
                   retry_max_delay: 5.0, on_error: nil, request_sender: nil, sleeper: nil,
                   random: Random.new)
      raise ArgumentError, "api_key must be a non-empty string." unless api_key.is_a?(String) && !api_key.strip.empty?
      raise ArgumentError, "api_key must not contain line breaks." if api_key.match?(/[\r\n]/)
      @api_key = api_key
      @base_url = base_url || ENV["LOGGED_BASE_URL"] || DEFAULT_BASE_URL
      @environment = environment || ENV["LOGGED_ENVIRONMENT"]
      @timeout = timeout || (ENV["LOGGED_TIMEOUT"] && Float(ENV["LOGGED_TIMEOUT"])) || 10.0
      validate_config(batch_size, max_batch_bytes, max_queue_size, flush_interval, max_retries,
                      retry_base_delay, retry_max_delay)
      if @environment && !ENVIRONMENTS.include?(@environment)
        raise ArgumentError, "environment must be development, staging, or production."
      end
      @endpoint = endpoint_for(@base_url)
      @batch_size = batch_size
      @max_batch_bytes = max_batch_bytes
      @max_queue_size = max_queue_size
      @flush_interval = flush_interval
      @max_retries = max_retries
      @retry_base_delay = retry_base_delay
      @retry_max_delay = retry_max_delay
      @on_error = on_error
      @request_sender = request_sender || method(:send_http)
      @sleeper = sleeper || ->(duration) { sleep(duration) }
      @random = random
      @queue = []
      @pending = nil
      @mutex = Mutex.new
      @condition = ConditionVariable.new
      @delivery_mutex = Mutex.new
      @closed = false
      @closing = false
      @worker = Thread.new { timer_loop } if @flush_interval.positive?
    end

    def buffered_count
      @mutex.synchronize { @queue.length }
    end

    def log_event(event)
      flush_now = @mutex.synchronize do
        ensure_open!
        normalized = EventContract.normalize(event, environment: @environment, api_key: @api_key)
        single_size = EventContract.serialize_batch([normalized]).bytesize
        if single_size > @max_batch_bytes
          raise ValidationError.new("Event exceeds the #{@max_batch_bytes} byte batch request limit.", code: "REQUEST_TOO_LARGE")
        end
        if @queue.length >= @max_queue_size
          raise QueueFullError, "Local event queue is full (#{@max_queue_size}); flush before adding more events."
        end
        @queue << normalized
        @condition.broadcast
        should_flush_locked?
      end
      drain if flush_now
      nil
    end

    %w[log debug info success warn error].each do |level|
      define_method(level) do |message, metadata: nil, **fields|
        event = { "level" => level, "message" => message }
        event["metadata"] = metadata unless metadata.nil?
        log_event(event.merge(fields))
      end
    end
    alias warning warn

    def capture_exception(exception, metadata: nil, **fields)
      raise ArgumentError, "exception must be an Exception." unless exception.is_a?(Exception)
      stack = Array(exception.backtrace).join("\n")
      event = {
        "level" => "error",
        "message" => exception.message.empty? ? exception.class.name : exception.message,
        "stack" => stack,
        "exception" => { "name" => exception.class.name, "message" => exception.message, "stack" => stack }
      }
      event["metadata"] = metadata unless metadata.nil?
      log_event(event.merge(fields))
    end

    def exception(exception = $!, metadata: nil, **fields)
      raise ArgumentError, "exception() requires an exception or an active exception context." unless exception
      capture_exception(exception, metadata: metadata, **fields)
    end

    def flush
      @mutex.synchronize { ensure_open! }
      drain
    end

    def close
      @mutex.synchronize do
        return nil if @closed
        raise ClientClosedError, "Logged client is already closing." if @closing
        @closing = true
        @condition.broadcast
      end
      begin
        drain
        @mutex.synchronize do
          @closed = true
          @closing = false
          @condition.broadcast
        end
        @worker.join if @worker && @worker != Thread.current
        nil
      rescue PartialBatchError
        @mutex.synchronize do
          @closed = true
          @closing = false
          @condition.broadcast
        end
        @worker.join if @worker && @worker != Thread.current
        raise
      rescue StandardError
        @mutex.synchronize do
          @closing = false
          @condition.broadcast
        end
        raise
      end
    end

    private

    def validate_config(batch_size, max_batch_bytes, max_queue_size, flush_interval, max_retries, retry_base, retry_max)
      raise ArgumentError, "timeout must be positive." unless @timeout.is_a?(Numeric) && @timeout.positive? && @timeout.finite?
      raise ArgumentError, "batch_size must be between 1 and 100." unless batch_size.is_a?(Integer) && (1..MAX_EVENTS).cover?(batch_size)
      raise ArgumentError, "max_batch_bytes must be between 1 and #{MAX_REQUEST_BYTES}." unless max_batch_bytes.is_a?(Integer) && (1..MAX_REQUEST_BYTES).cover?(max_batch_bytes)
      raise ArgumentError, "max_queue_size must be positive." unless max_queue_size.is_a?(Integer) && max_queue_size.positive?
      raise ArgumentError, "flush_interval must be finite and non-negative." unless flush_interval.is_a?(Numeric) && flush_interval.finite? && flush_interval >= 0
      raise ArgumentError, "max_retries must be between 0 and 10." unless max_retries.is_a?(Integer) && (0..10).cover?(max_retries)
      unless [retry_base, retry_max].all? { |delay| delay.is_a?(Numeric) && delay.finite? && delay >= 0 }
        raise ArgumentError, "retry delays must be finite and non-negative."
      end
    end

    def endpoint_for(base_url)
      uri = URI.parse(base_url)
      unless %w[http https].include?(uri.scheme) && uri.host && !uri.userinfo && !uri.query && !uri.fragment
        raise ArgumentError, "base_url must be an absolute HTTP or HTTPS URL without credentials, query, or fragment."
      end
      uri.path = "#{uri.path.to_s.sub(%r{/+\z}, '')}/api/v2/logs"
      uri
    rescue URI::InvalidURIError
      raise ArgumentError, "base_url must be an absolute HTTP or HTTPS URL without credentials, query, or fragment."
    end

    def send_http(uri, request, timeout)
      http = Net::HTTP.new(uri.host, uri.port)
      http.use_ssl = uri.scheme == "https"
      http.open_timeout = timeout
      http.read_timeout = timeout
      http.write_timeout = timeout if http.respond_to?(:write_timeout=)
      response = http.start { |connection| connection.request(request) }
      HttpResponse.new(status: response.code.to_i, headers: response.each_header.to_h, body: response.body.to_s)
    end

    def should_flush_locked?
      return true if @queue.length >= @batch_size
      selected = make_batch_locked
      return false unless selected
      selected.events.length < @queue.length || EventContract.serialize_batch(@queue).bytesize >= @max_batch_bytes
    end

    def make_batch_locked
      return @pending if @pending
      selected = []
      @queue.first(@batch_size).each do |event|
        candidate = selected + [event]
        break if EventContract.serialize_batch(candidate).bytesize > @max_batch_bytes
        selected = candidate
      end
      return nil if selected.empty?
      @pending = PendingBatch.new(
        body: EventContract.serialize_batch(selected),
        idempotency_key: "rb_#{SecureRandom.hex(16)}",
        events: selected
      )
    end

    def drain
      rejected_events = []
      @delivery_mutex.synchronize do
        loop do
          batch = @mutex.synchronize { make_batch_locked }
          break unless batch
          response = deliver(batch)
          validate_success!(response, batch.events.length)
          rejected_events.concat(response.body["rejectedEvents"])
          @mutex.synchronize do
            @queue.shift(batch.events.length)
            @pending = nil
            @condition.broadcast
          end
        end
      end
      raise PartialBatchError, rejected_events unless rejected_events.empty?
      nil
    end

    def deliver(batch)
      (0..@max_retries).each do |attempt|
        request = Net::HTTP::Post.new(@endpoint.request_uri)
        request["Authorization"] = "Bearer #{@api_key}"
        request["Content-Type"] = "application/json"
        request["Accept"] = "application/json"
        request["Idempotency-Key"] = batch.idempotency_key
        request["X-Logged-SDK"] = "logged-sdk-ruby"
        request["X-Logged-SDK-Version"] = VERSION
        request.body = batch.body
        begin
          response = @request_sender.call(@endpoint, request, @timeout)
        rescue IOError, SystemCallError, SocketError, Timeout::Error, Net::ProtocolError, EOFError, OpenSSL::SSL::SSLError => error
          raise DeliveryError.new(
            "Unable to deliver batch after #{attempt + 1} attempt(s): #{safe_message(error)}",
            cause: Error.new(safe_message(error))
          ) if attempt >= @max_retries
          @sleeper.call(backoff(attempt, nil))
          next
        end
        if (200..299).cover?(response.status)
          return parse_success(response)
        end
        api_error = parse_api_error(response)
        if !RETRYABLE_STATUSES.include?(response.status) || attempt >= @max_retries
          if !RETRYABLE_STATUSES.include?(response.status)
            @mutex.synchronize do
              @queue.shift(batch.events.length)
              @pending = nil
              @condition.broadcast
            end
            api_error.dropped_events.concat(batch.events)
          end
          raise api_error
        end
        @sleeper.call(backoff(attempt, response.headers))
      end
    end

    def parse_success(response)
      payload = JSON.parse(response.body)
      unless payload.is_a?(Hash) && payload["success"] == true &&
             payload["accepted"].is_a?(Integer) && payload["queued"].is_a?(Integer) &&
             payload["rejected"].is_a?(Integer) && payload["rejectedEvents"].is_a?(Array)
        raise ProtocolError, "Logged returned a successful HTTP status with an invalid v2 response."
      end
      HttpResponse.new(status: response.status, headers: response.headers, body: payload)
    rescue JSON::ParserError, EncodingError, TypeError
      raise ProtocolError, "Logged returned a successful HTTP response that was not valid v2 JSON."
    end

    def validate_success!(response, event_count)
      payload = response.body
      unless payload["accepted"] >= 0 && payload["queued"] >= 0 &&
             payload["queued"] <= payload["accepted"] && payload["rejected"] >= 0 &&
             payload["rejected"] == payload["rejectedEvents"].length &&
             payload["accepted"] + payload["rejected"] == event_count
        raise ProtocolError, "Logged returned event counts that do not match the submitted batch."
      end
      indexes = payload["rejectedEvents"].map do |item|
        unless item.is_a?(Hash) && item["index"].is_a?(Integer) &&
               (0...event_count).cover?(item["index"]) && item["error"].is_a?(Hash) &&
               item["error"]["code"].is_a?(String) && !item["error"]["code"].empty? &&
               item["error"]["message"].is_a?(String) && !item["error"]["message"].empty?
          raise ProtocolError, "Logged returned malformed rejected event details."
        end
        item["index"]
      end
      raise ProtocolError, "Logged returned duplicate rejected event indexes." unless indexes.uniq.length == indexes.length
    end

    def parse_api_error(response)
      body = JSON.parse(response.body)
      details = body.is_a?(Hash) && body["error"].is_a?(Hash) ? body["error"] : {}
      message = details["message"].is_a?(String) ? safe_string(details["message"]) : "Logged returned HTTP #{response.status}."
      ApiError.new(
        message,
        status: response.status,
        code: details["code"].is_a?(String) ? safe_string(details["code"]) : nil,
        body: EventContract.redact(body, @api_key),
        retryable: RETRYABLE_STATUSES.include?(response.status)
      )
    rescue JSON::ParserError, EncodingError, TypeError
      ApiError.new("Logged returned HTTP #{response.status}.", status: response.status, retryable: RETRYABLE_STATUSES.include?(response.status))
    end

    def backoff(attempt, headers)
      retry_after = retry_after_seconds(headers || {})
      return [retry_after, @retry_max_delay].min unless retry_after.nil?
      exponential = @retry_base_delay * (2**attempt)
      [exponential + @random.rand * exponential * 0.25, @retry_max_delay].min
    end

    def retry_after_seconds(headers)
      value = headers.find { |key, _| key.to_s.downcase == "retry-after" }&.last
      return nil unless value
      begin
        [Float(value), 0.0].max
      rescue ArgumentError, TypeError
        begin
          [Time.httpdate(value).to_f - Time.now.to_f, 0.0].max
        rescue ArgumentError
          nil
        end
      end
    end

    def timer_loop
      loop do
        state = @mutex.synchronize do
          @condition.wait(@mutex) while @closing && !@closed
          if @closed
            :stop
          else
            @condition.wait(@mutex) while @queue.empty? && !@closed && !@closing
            @condition.wait(@mutex) while @closing && !@closed
            if @closed
              :stop
            else
              deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + @flush_interval
              while !@closed && !@closing && !@queue.empty?
                remaining = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
                break if remaining <= 0
                @condition.wait(@mutex, remaining)
              end
              @condition.wait(@mutex) while @closing && !@closed
              if @closed
                :stop
              else
                !@queue.empty?
              end
            end
          end
        end
        break if state == :stop
        next unless state
        begin
          flush
        rescue StandardError => error
          report_background_error(error)
        end
      end
    end

    def report_background_error(error)
      if @on_error
        @on_error.call(error)
      else
        Kernel.warn("logged-sdk: background flush failed: #{safe_message(error)}")
      end
    rescue StandardError
      nil
    end

    def ensure_open!
      raise ClientClosedError, "Logged client is closed." if @closed || @closing
    end

    def safe_message(error)
      safe_string(error.message.to_s)
    end

    def safe_string(value)
      EventContract.redact(value, @api_key)
    end
  end
end
