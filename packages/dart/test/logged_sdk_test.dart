import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:logged_sdk/logged_sdk.dart';
import 'package:test/test.dart';

void main() {
  group('shared v2 fixtures', () {
    test('valid single and batch fixtures normalize and submit', () async {
      final sender = _RecordingSender();
      final client = LoggedClient(sender: sender.send, batchSize: 10);
      final single = await _fixture('valid/single-event.json');
      await client.logEvent(single);
      final batch = await _fixture('valid/batch.json');
      for (final event in batch['events']! as List) {
        await client.logEvent(Map<String, Object?>.from(event as Map));
      }
      await client.flush();

      expect(sender.requests, hasLength(1));
      final envelope = jsonDecode(utf8.decode(sender.requests.single.body)) as Map;
      final events = envelope['events'] as List;
      expect(events, hasLength(3));
      expect(events[0]['eventId'], 'evt_checkout_01');
      expect(events[1]['eventId'], 'evt_batch_01');
      expect(events[0]['source'], 'server');
      await client.close();
    });

    test('invalid partial-batch event and timestamp fixture are rejected', () async {
      final client = LoggedClient(sender: _RecordingSender().send);
      final partial = await _fixture('invalid/partial-batch.json');
      final invalidEvent = Map<String, Object?>.from((partial['events']! as List)[1] as Map);
      await expectLater(
        client.logEvent(invalidEvent),
        throwsA(isA<LoggedValidationException>().having((error) => error.code, 'code', 'INVALID_LOG_LEVEL')),
      );
      final invalidTimestamp = await _fixture('invalid/invalid-timestamp.json');
      await expectLater(
        client.logEvent(invalidTimestamp),
        throwsA(isA<LoggedValidationException>().having((error) => error.code, 'code', 'INVALID_TIMESTAMP')),
      );
      await client.close();
    });
  });

  test('retry preserves serialized batch and idempotency key', () async {
    final sender = _RecordingSender(responses: [
      LoggedBatchResponse(
        statusCode: 503,
        headers: const {'Retry-After': '0'},
        body: Uint8List(0),
      ),
      _success(1),
    ]);
    final client = LoggedClient(
      sender: sender.send,
      batchSize: 1,
      retryBaseDelay: Duration.zero,
      retryMaxDelay: Duration.zero,
    );
    await client.info('retry me');
    expect(sender.requests, hasLength(2));
    expect(sender.requests[0].body, orderedEquals(sender.requests[1].body));
    expect(sender.requests[0].key, sender.requests[1].key);
    await client.close();
  });

  test('sender mutation cannot change the pending retry body', () async {
    final requests = <({Uint8List body, String key})>[];
    var attempt = 0;
    final client = LoggedClient(
      batchSize: 1,
      retryBaseDelay: Duration.zero,
      retryMaxDelay: Duration.zero,
      sender: (body, key) async {
        requests.add((body: Uint8List.fromList(body), key: key));
        attempt++;
        if (attempt == 1) {
          body.fillRange(0, body.length, 0);
          return LoggedBatchResponse(
            statusCode: 503,
            headers: const {'Retry-After': '0'},
            body: Uint8List(0),
          );
        }
        return _success(1);
      },
    );
    await client.info('immutable pending bytes');
    expect(requests, hasLength(2));
    expect(requests[0].body, orderedEquals(requests[1].body));
    expect(requests[0].key, requests[1].key);
    await client.close();
  });

  test('bounded queue, explicit flush, and close are visible', () async {
    final sender = _RecordingSender();
    final client = LoggedClient(
      sender: sender.send,
      batchSize: 2,
      maxQueueSize: 1,
    );
    await client.info('queued');
    await expectLater(client.info('overflow'), throwsA(isA<LoggedQueueFullException>()));
    expect(client.bufferedCount, 1);
    await client.flush();
    expect(client.bufferedCount, 0);
    await client.close();
    await expectLater(client.info('after close'), throwsA(isA<LoggedClientClosedException>()));
  });

  test('partial server rejection is reported after acknowledgment', () async {
    final sender = _RecordingSender(responses: [
      LoggedBatchResponse(
        statusCode: 202,
        body: Uint8List.fromList(utf8.encode(jsonEncode({
          'success': true,
          'accepted': 0,
          'queued': 0,
          'rejected': 1,
          'rejectedEvents': [
            {
              'index': 0,
              'error': {'code': 'INVALID_EVENT', 'message': 'rejected'},
            },
          ],
        }))),
      ),
    ]);
    final client = LoggedClient(sender: sender.send, batchSize: 1);
    await expectLater(
      client.info('server rejects'),
      throwsA(
        isA<LoggedPartialBatchException>().having(
          (error) => error.rejectedEvents.single.code,
          'rejection code',
          'INVALID_EVENT',
        ),
      ),
    );
    expect(client.bufferedCount, 0);
    await client.close();
  });

  test('redacts private values before relay sender receives the batch', () async {
    final sender = _RecordingSender();
    final client = LoggedClient(sender: sender.send, batchSize: 1);
    await client.info(
      'access_token=secret-value',
      fields: {
        'metadata': {
          'nested': {'password': 'hidden-value'},
        },
      },
    );
    final body = utf8.decode(sender.requests.single.body);
    expect(body, isNot(contains('secret-value')));
    expect(body, isNot(contains('hidden-value')));
    expect(body, contains('[REDACTED]'));
    await client.close();
  });
}

Future<Map<String, Object?>> _fixture(String path) async {
  final file = File('../../conformance/v2/$path');
  final decoded = jsonDecode(await file.readAsString());
  return Map<String, Object?>.from(decoded as Map);
}

LoggedBatchResponse _success(int count) => LoggedBatchResponse(
      statusCode: 202,
      body: Uint8List.fromList(utf8.encode(jsonEncode({
        'success': true,
        'accepted': count,
        'queued': count,
        'rejected': 0,
        'rejectedEvents': [],
      }))),
    );

class _RecordingSender {
  _RecordingSender({List<LoggedBatchResponse>? responses})
      : _responses = responses ?? [];

  final List<LoggedBatchResponse> _responses;
  final requests = <({Uint8List body, String key})>[];

  Future<LoggedBatchResponse> send(Uint8List body, String key) async {
    requests.add((body: Uint8List.fromList(body), key: key));
    if (_responses.isNotEmpty) return _responses.removeAt(0);
    final envelope = jsonDecode(utf8.decode(body)) as Map;
    return _success((envelope['events'] as List).length);
  }
}
