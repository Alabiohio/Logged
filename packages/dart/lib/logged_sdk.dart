import 'dart:async';
import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

typedef LoggedBatchSender = Future<LoggedBatchResponse> Function(
  Uint8List body,
  String idempotencyKey,
);

class LoggedBatchResponse {
  const LoggedBatchResponse({
    required this.statusCode,
    required this.body,
    this.headers = const {},
  });

  final int statusCode;
  final Uint8List body;
  final Map<String, String> headers;
}

class LoggedRejectedEvent {
  const LoggedRejectedEvent({
    required this.index,
    required this.code,
    required this.message,
    this.requestId,
  });

  final int index;
  final String code;
  final String message;
  final String? requestId;

  factory LoggedRejectedEvent.fromJson(Map<String, Object?> value) {
    final index = value['index'];
    final error = value['error'];
    if (index is! int || error is! Map<String, Object?>) {
      throw const LoggedProtocolException('Rejected event detail is malformed.');
    }
    final code = error['code'];
    final message = error['message'];
    if (code is! String || code.isEmpty || message is! String || message.isEmpty) {
      throw const LoggedProtocolException('Rejected event error must include code and message.');
    }
    final requestId = error['requestId'];
    if (requestId != null && requestId is! String) {
      throw const LoggedProtocolException('Rejected event requestId must be a string.');
    }
    return LoggedRejectedEvent(
      index: index,
      code: code,
      message: message,
      requestId: requestId as String?,
    );
  }
}

sealed class LoggedException implements Exception {
  const LoggedException(this.message);
  final String message;
  @override
  String toString() => message;
}

class LoggedValidationException extends LoggedException {
  const LoggedValidationException(super.message, {this.code = 'INVALID_EVENT'});
  final String code;
}

class LoggedQueueFullException extends LoggedException {
  const LoggedQueueFullException(int capacity)
      : super('Logged event queue is full (capacity $capacity).');
}

class LoggedClientClosedException extends LoggedException {
  const LoggedClientClosedException() : super('Logged client is closed or closing.');
}

class LoggedDeliveryException extends LoggedException {
  const LoggedDeliveryException(super.message);
}

class LoggedApiException extends LoggedException {
  const LoggedApiException({
    required this.statusCode,
    required this.retryable,
    required String message,
    this.code,
    this.droppedEvents = const [],
  }) : super(message);

  final int statusCode;
  final String? code;
  final bool retryable;
  final List<Map<String, Object?>> droppedEvents;
}

class LoggedProtocolException extends LoggedException {
  const LoggedProtocolException(super.message);
}

class LoggedPartialBatchException extends LoggedException {
  LoggedPartialBatchException(this.rejectedEvents)
      : super('Logged rejected ${rejectedEvents.length} event(s) from a partially accepted batch.');
  final List<LoggedRejectedEvent> rejectedEvents;
}

class LoggedClient {
  LoggedClient({
    required LoggedBatchSender sender,
    this.environment,
    this.batchSize = 100,
    this.maxBatchBytes = _maxRequestBytes,
    this.maxQueueSize = 1000,
    this.maxRetries = 3,
    this.retryBaseDelay = const Duration(milliseconds: 250),
    this.retryMaxDelay = const Duration(seconds: 5),
  }) : _sender = sender {
    if (environment != null &&
        !const {'development', 'staging', 'production'}.contains(environment)) {
      throw ArgumentError.value(environment, 'environment', 'Unsupported Logged environment.');
    }
    if (batchSize < 1 || batchSize > _maxEvents ||
        maxBatchBytes < 1 || maxBatchBytes > _maxRequestBytes ||
        maxQueueSize < 1 || maxRetries < 0 || maxRetries > 10 ||
        retryBaseDelay.isNegative || retryMaxDelay < retryBaseDelay) {
      throw ArgumentError('Client configuration contains an out-of-range value.');
    }
  }

  static const int _maxEvents = 100;
  static const int _maxRequestBytes = 256 * 1024;
  static const Set<String> _levels = {'log', 'debug', 'info', 'success', 'warn', 'error'};
  static const Set<int> _retryableStatuses = {408, 425, 429, 500, 502, 503, 504};
  static const Map<String, int> _stringLimits = {
    'source': 64,
    'url': 2048,
    'pathname': 2048,
    'stack': 51200,
    'release': 256,
    'serverName': 256,
    'traceId': 256,
    'spanId': 256,
    'transaction': 256,
  };
  static const Map<String, int> _objectLimits = {
    'metadata': 51200,
    'tags': 16384,
    'contexts': 16384,
    'exception': 51200,
  };
  static final Random _secureRandom = Random.secure();

  final LoggedBatchSender _sender;
  final String? environment;
  final int batchSize;
  final int maxBatchBytes;
  final int maxQueueSize;
  final int maxRetries;
  final Duration retryBaseDelay;
  final Duration retryMaxDelay;
  final List<Map<String, Object?>> _queue = [];
  _PendingBatch? _pending;
  Future<void>? _activeDrain;
  bool _closing = false;
  bool _closed = false;

  int get bufferedCount => _queue.length;

  Future<void> logEvent(Map<String, Object?> input) async {
    _ensureOpen();
    final event = _normalize(input);
    if (_serializeBatch([event]).length > maxBatchBytes) {
      throw const LoggedValidationException(
        'Event exceeds the configured request byte limit.',
        code: 'REQUEST_TOO_LARGE',
      );
    }
    if (_queue.length >= maxQueueSize) throw LoggedQueueFullException(maxQueueSize);
    _queue.add(event);
    final batch = _selectBatch();
    if (_queue.length >= batchSize || (batch.isNotEmpty && batch.length < _queue.length)) {
      await _drain();
    }
  }

  Future<void> log(
    String level,
    String message, {
    Map<String, Object?> fields = const {},
  }) {
    return logEvent({...fields, 'level': level, 'message': message});
  }

  Future<void> info(String message, {Map<String, Object?> fields = const {}}) =>
      log('info', message, fields: fields);

  Future<void> warn(String message, {Map<String, Object?> fields = const {}}) =>
      log('warn', message, fields: fields);

  Future<void> error(String message, {Map<String, Object?> fields = const {}}) =>
      log('error', message, fields: fields);

  Future<void> captureException(
    Object error,
    StackTrace stackTrace, {
    Map<String, Object?> fields = const {},
  }) {
    final text = error.toString();
    return logEvent({
      ...fields,
      'level': 'error',
      'message': text,
      'stack': stackTrace.toString(),
      'exception': {
        'name': error.runtimeType.toString(),
        'message': text,
        'stack': stackTrace.toString(),
      },
    });
  }

  Future<void> flush() async {
    _ensureOpen();
    await _drain();
  }

  Future<void> close() async {
    if (_closed) return;
    if (_closing) throw const LoggedClientClosedException();
    _closing = true;
    try {
      await _drain();
      _closed = true;
    } finally {
      _closing = false;
    }
  }

  Future<void> _drain() {
    final active = _activeDrain;
    if (active != null) return active;
    late final Future<void> operation;
    operation = _performDrain().whenComplete(() {
      if (identical(_activeDrain, operation)) _activeDrain = null;
    });
    _activeDrain = operation;
    return operation;
  }

  Future<void> _performDrain() async {
    final rejected = <LoggedRejectedEvent>[];
    while (_queue.isNotEmpty) {
      _pending ??= _createPending();
      final batch = _pending!;
      final response = await _deliver(batch);
      final payload = _decodeObject(response.body);
      final accepted = payload['accepted'];
      final queued = payload['queued'];
      final rejectedCount = payload['rejected'];
      final rejectedValues = payload['rejectedEvents'];
      if (payload['success'] != true ||
          accepted is! int || queued is! int || rejectedCount is! int ||
          rejectedValues is! List ||
          accepted < 0 || accepted > batch.events.length ||
          queued < 0 || queued > accepted ||
          rejectedCount != rejectedValues.length ||
          accepted + rejectedCount != batch.events.length) {
        throw const LoggedProtocolException('Response counts do not match the submitted batch.');
      }
      final details = rejectedValues.map((value) {
        if (value is! Map<String, Object?>) {
          throw const LoggedProtocolException('Rejected event detail is not an object.');
        }
        return LoggedRejectedEvent.fromJson(value);
      }).toList(growable: false);
      final indexes = details.map((item) => item.index).toSet();
      if (indexes.length != details.length ||
          details.any((item) => item.index < 0 || item.index >= batch.events.length)) {
        throw const LoggedProtocolException('Rejected event indexes are invalid or duplicated.');
      }
      _queue.removeRange(0, batch.events.length);
      _pending = null;
      rejected.addAll(details);
    }
    if (rejected.isNotEmpty) throw LoggedPartialBatchException(rejected);
  }

  Future<LoggedBatchResponse> _deliver(_PendingBatch batch) async {
    for (var attempt = 0; attempt <= maxRetries; attempt++) {
      late LoggedBatchResponse response;
      try {
        response = await _sender(Uint8List.fromList(batch.body), batch.idempotencyKey);
      } catch (error) {
        if (attempt >= maxRetries) {
          throw LoggedDeliveryException(
            'Unable to deliver batch after ${attempt + 1} attempt(s).',
          );
        }
        await Future<void>.delayed(_backoff(attempt));
        continue;
      }
      if (response.statusCode >= 200 && response.statusCode < 300) return response;

      final retryable = _retryableStatuses.contains(response.statusCode);
      final apiError = _parseApiError(response, retryable);
      if (!retryable || attempt >= maxRetries) {
        if (!retryable) {
          _queue.removeRange(0, batch.events.length);
          _pending = null;
        }
        throw LoggedApiException(
          statusCode: apiError.statusCode,
          code: apiError.code,
          retryable: retryable,
          message: apiError.message,
          droppedEvents: retryable ? const [] : batch.events,
        );
      }
      await Future<void>.delayed(
        _backoff(attempt, _header(response.headers, 'retry-after')),
      );
    }
    throw const LoggedDeliveryException('Unable to deliver batch after exhausting retries.');
  }

  _PendingBatch _createPending() {
    final events = _selectBatch();
    if (events.isEmpty) {
      throw const LoggedValidationException(
        'A buffered event cannot fit in the configured request size.',
        code: 'REQUEST_TOO_LARGE',
      );
    }
    return _PendingBatch(
      body: Uint8List.fromList(_serializeBatch(events)),
      idempotencyKey: 'dart_${_randomHex(16)}',
      events: events,
    );
  }

  List<Map<String, Object?>> _selectBatch() {
    final selected = <Map<String, Object?>>[];
    for (final event in _queue.take(batchSize)) {
      final candidate = [...selected, event];
      if (_serializeBatch(candidate).length > maxBatchBytes) break;
      selected.add(event);
    }
    return selected;
  }

  Map<String, Object?> _normalize(Map<String, Object?> input) {
    final event = _redact(input) as Map<String, Object?>;
    final level = event['level'];
    final message = event['message'];
    if (level is! String || !_levels.contains(level)) {
      throw const LoggedValidationException('Field level is not supported.', code: 'INVALID_LOG_LEVEL');
    }
    if (message is! String || message.isEmpty) {
      throw const LoggedValidationException('Field message must be a non-empty string.', code: 'INVALID_MESSAGE');
    }
    _checkString(message, 'message', 10240);

    final eventId = event['eventId'];
    if (event.containsKey('eventId')) {
      if (eventId is! String || eventId.isEmpty) {
        throw const LoggedValidationException('eventId must be a non-empty string of at most 128 UTF-8 bytes.', code: 'INVALID_EVENT_ID');
      }
      try {
        if (_utf8Length(eventId, 'eventId') > 128) {
          throw const LoggedValidationException('eventId must be a non-empty string of at most 128 UTF-8 bytes.', code: 'INVALID_EVENT_ID');
        }
      } on LoggedValidationException {
        throw const LoggedValidationException('eventId must be a non-empty string of at most 128 UTF-8 bytes.', code: 'INVALID_EVENT_ID');
      }
    }
    if (!event.containsKey('eventId')) event['eventId'] = 'evt_${_randomHex(16)}';

    final timestamp = event['timestamp'];
    if (timestamp == null && event.containsKey('timestamp')) {
      throw const LoggedValidationException('timestamp must be an ISO-8601 string.', code: 'INVALID_TIMESTAMP');
    }
    if (timestamp == null) {
      event['timestamp'] = _formatTimestamp(DateTime.now().toUtc());
    } else {
      if (timestamp is! String ||
          !RegExp(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$').hasMatch(timestamp)) {
        throw const LoggedValidationException('timestamp must be a valid ISO-8601 string.', code: 'INVALID_TIMESTAMP');
      }
      final parsed = DateTime.tryParse(timestamp);
      if (parsed == null || parsed.isAfter(DateTime.now().toUtc().add(const Duration(minutes: 5)))) {
        throw const LoggedValidationException('timestamp must be valid and no more than 5 minutes in the future.', code: 'INVALID_TIMESTAMP');
      }
      event['timestamp'] = _formatTimestamp(parsed.toUtc());
    }

    final selectedEnvironment = event['environment'] ?? environment;
    if (selectedEnvironment != null &&
        !const {'development', 'staging', 'production'}.contains(selectedEnvironment)) {
      throw const LoggedValidationException('environment must be development, staging, or production.', code: 'INVALID_ENVIRONMENT');
    }
    if (selectedEnvironment != null) event['environment'] = selectedEnvironment;
    event['source'] ??= 'client';

    for (final entry in _stringLimits.entries) {
      final value = event[entry.key];
      if (value == null) continue;
      if (value is! String) {
        throw LoggedValidationException('${entry.key} must be a string.', code: 'INVALID_FIELD');
      }
      _checkString(value, entry.key, entry.value);
    }
    for (final entry in _objectLimits.entries) {
      final value = event[entry.key];
      if (value == null) continue;
      if (value is! Map<String, Object?>) {
        throw LoggedValidationException('${entry.key} must be a JSON object.', code: 'INVALID_FIELD');
      }
      if (utf8.encode(jsonEncode(value)).length > entry.value) {
        throw LoggedValidationException('${entry.key} exceeds its serialized UTF-8 limit.', code: 'FIELD_TOO_LARGE');
      }
    }
    try {
      jsonEncode(event);
    } on Object {
      throw const LoggedValidationException('Event cannot be encoded as JSON.');
    }
    return event;
  }

  static Object? _redact(Object? value, [Set<Object>? ancestors]) {
    final seen = ancestors ?? Set<Object>.identity();
    if (value is String) {
      _utf8Length(value, 'string');
      return _redactString(value);
    }
    if (value is List) {
      if (!seen.add(value)) throw const LoggedValidationException('Event contains a circular value.');
      try {
        return value.map((item) => _redact(item, seen)).toList();
      } finally {
        seen.remove(value);
      }
    }
    if (value is Map) {
      if (!seen.add(value)) throw const LoggedValidationException('Event contains a circular value.');
      try {
        final result = <String, Object?>{};
        for (final entry in value.entries) {
          if (entry.key is! String) {
            throw const LoggedValidationException('JSON object keys must be strings.');
          }
          final key = entry.key as String;
          final normalizedKey = key.toLowerCase().replaceAll(RegExp('[^a-z0-9]'), '');
          result[key] = RegExp(
            '(password|passwd|secret|token|apikey|accesstoken|refreshtoken|authorization|bearer|cookie|sessionid|session|jwt|clientsecret|privatekey|credential|auth)',
          ).hasMatch(normalizedKey)
              ? '[REDACTED]'
              : _redact(entry.value, seen);
        }
        return result;
      } finally {
        seen.remove(value);
      }
    }
    if (value is num && !value.isFinite) {
      throw const LoggedValidationException('JSON numbers must be finite.');
    }
    if (value == null || value is bool || value is num) return value;
    throw const LoggedValidationException('Event contains a value that is not JSON serializable.');
  }

  static String _redactString(String value) {
    var result = value.replaceAllMapped(
      RegExp(r'(authorization\s*:\s*)(bearer\s*)?([A-Za-z0-9._~+/-]{4,})', caseSensitive: false),
      (match) => '${match[1]}[REDACTED]',
    );
    result = result.replaceAll(
      RegExp(r'\bBearer\s+[A-Za-z0-9._~+/-]{4,}', caseSensitive: false),
      '[REDACTED]',
    );
    return result.replaceAllMapped(
      RegExp(r'((?:api[_-]?key|client[_-]?secret|secret|token|access[_-]?token|refresh[_-]?token|session[_-]?id|password|passwd|cookie|jwt|authorization|bearer)[\s:=]+)([A-Za-z0-9._~+/-]+(?:-[A-Za-z0-9._~+/-]+)*)', caseSensitive: false),
      (match) => '${match[1]}[REDACTED]',
    );
  }

  static void _checkString(String value, String field, int limit) {
    final length = _utf8Length(value, field);
    if (length > limit) {
      throw LoggedValidationException('$field exceeds its UTF-8 byte limit.', code: 'FIELD_TOO_LARGE');
    }
  }

  static int _utf8Length(String value, String field) {
    try {
      return utf8.encode(value).length;
    } on FormatException {
      throw LoggedValidationException('$field contains invalid Unicode.', code: 'INVALID_FIELD');
    }
  }

  static Uint8List _serializeBatch(List<Map<String, Object?>> events) =>
      Uint8List.fromList(utf8.encode(jsonEncode({'events': events})));

  static Map<String, Object?> _decodeObject(Uint8List body) {
    try {
      final decoded = jsonDecode(utf8.decode(body));
      if (decoded is Map<String, Object?>) return decoded;
    } on Object {
      throw const LoggedProtocolException('Successful response is not valid JSON.');
    }
    throw const LoggedProtocolException('Successful response is not a JSON object.');
  }

  static LoggedApiException _parseApiError(LoggedBatchResponse response, bool retryable) {
    try {
      final payload = _decodeObject(response.body);
      final error = payload['error'];
      if (error is Map<String, Object?>) {
        final code = error['code'];
        final message = error['message'];
        return LoggedApiException(
          statusCode: response.statusCode,
          code: code is String ? code : null,
          retryable: retryable,
          message: message is String ? message : 'Request failed with HTTP ${response.statusCode}.',
        );
      }
    } on LoggedProtocolException {
      // Use the HTTP status when the server error body is missing or malformed.
    }
    return LoggedApiException(
      statusCode: response.statusCode,
      retryable: retryable,
      message: 'Request failed with HTTP ${response.statusCode}.',
    );
  }

  Duration _backoff(int attempt, [String? retryAfter]) {
    if (retryAfter != null) {
      final seconds = double.tryParse(retryAfter);
      if (seconds != null && seconds.isFinite) {
        final maximumSeconds = retryMaxDelay.inMicroseconds / Duration.microsecondsPerSecond;
        final boundedSeconds = seconds.clamp(0, maximumSeconds);
        return Duration(
          microseconds: (boundedSeconds * Duration.microsecondsPerSecond).round(),
        );
      }
      final date = _parseHttpDate(retryAfter);
      if (date != null) {
        final delay = date.difference(DateTime.now().toUtc());
        return delay.isNegative ? Duration.zero : (delay > retryMaxDelay ? retryMaxDelay : delay);
      }
    }
    final factor = pow(2, attempt).toDouble();
    final base = retryBaseDelay.inMicroseconds * factor;
    final jittered = base * (0.75 + Random().nextDouble() * 0.5);
    return Duration(
      microseconds: jittered.round().clamp(0, retryMaxDelay.inMicroseconds).toInt(),
    );
  }

  static String? _header(Map<String, String> headers, String name) {
    for (final entry in headers.entries) {
      if (entry.key.toLowerCase() == name.toLowerCase()) return entry.value;
    }
    return null;
  }

  static DateTime? _parseHttpDate(String value) {
    final match = RegExp(
      r'^[A-Za-z]{3},\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+GMT$',
    ).firstMatch(value);
    if (match == null) return null;
    const months = {
      'Jan': 1, 'Feb': 2, 'Mar': 3, 'Apr': 4, 'May': 5, 'Jun': 6,
      'Jul': 7, 'Aug': 8, 'Sep': 9, 'Oct': 10, 'Nov': 11, 'Dec': 12,
    };
    final month = months[match[2]];
    if (month == null) return null;
    try {
      final day = int.parse(match[1]!);
      final year = int.parse(match[3]!);
      final hour = int.parse(match[4]!);
      final minute = int.parse(match[5]!);
      final second = int.parse(match[6]!);
      if (day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
      final date = DateTime.utc(
        year,
        month,
        day,
        hour,
        minute,
        second,
      );
      return date.year == year && date.month == month && date.day == day ? date : null;
    } on FormatException {
      return null;
    }
  }

  static String _formatTimestamp(DateTime value) {
    final iso = value.toUtc().toIso8601String();
    return '${iso.substring(0, 23)}Z';
  }

  static String _randomHex(int bytes) {
    final values = List<int>.generate(bytes, (_) => _secureRandom.nextInt(256));
    return values.map((value) => value.toRadixString(16).padLeft(2, '0')).join();
  }

  void _ensureOpen() {
    if (_closing || _closed) throw const LoggedClientClosedException();
  }
}

class _PendingBatch {
  const _PendingBatch({
    required this.body,
    required this.idempotencyKey,
    required this.events,
  });

  final Uint8List body;
  final String idempotencyKey;
  final List<Map<String, Object?>> events;
}
