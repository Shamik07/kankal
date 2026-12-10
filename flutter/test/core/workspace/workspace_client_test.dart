import 'dart:async';
import 'dart:convert';

import 'package:flutter_kankal/core/auth/auth_failure.dart';
import 'package:flutter_kankal/core/workspace/workspace_client.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  test(
    'WorkspaceClient signs in with opt-in bearer token and scopes CRUD calls',
    () async {
      String? seenAuthHeader;
      Map<String, dynamic>? seenSignInBody;

      final mockHttp = MockClient((request) async {
        final path = request.url.path;
        final body =
            request.body.isEmpty
                ? <String, dynamic>{}
                : jsonDecode(request.body) as Map<String, dynamic>;
        if (path.endsWith('/SignIn')) {
          seenSignInBody = body;
          return http.Response(
            jsonEncode({
              'session': {'id': '7', 'email': 'one@example.test'},
              'sessionToken': 'a' * 64,
            }),
            200,
            headers: {'content-type': 'application/json'},
          );
        }
        seenAuthHeader = request.headers['authorization'];
        if (path.endsWith('/CreateItem')) {
          return http.Response(
            jsonEncode({
              'item': {
                'id': '42',
                'title': body['title'],
                'description': body['description'],
              },
            }),
            200,
            headers: {'content-type': 'application/json'},
          );
        }
        if (path.endsWith('/ListItems')) {
          final afterId = body['afterId'] as String? ?? '';
          if (afterId.isEmpty) {
            return http.Response(
              jsonEncode({
                'items': [
                  {'id': '42', 'title': 'Native note', 'description': 'Synced'},
                ],
                'nextAfterId': '42',
              }),
              200,
              headers: {'content-type': 'application/json'},
            );
          }
          return http.Response(
            jsonEncode({
              'items': [
                {'id': '43', 'title': 'Page two note', 'description': 'Cursor'},
              ],
              'nextAfterId': '',
            }),
            200,
            headers: {'content-type': 'application/json'},
          );
        }
        if (path.endsWith('/SignOut')) {
          return http.Response('{}', 200);
        }
        return http.Response('{}', 404);
      });

      final client = WorkspaceClient(
        baseUrl: 'http://127.0.0.1:50051',
        httpClient: mockHttp,
      );

      final session = await client.authApi.signInWithPassword(
        email: 'one@example.test',
        password: 'test-password-one',
      );
      expect(session.email, 'one@example.test');
      expect(seenSignInBody?['issueBearerToken'], isTrue);

      final created = await client.itemsApi.create(
        title: 'Native note',
        description: 'Synced',
      );
      expect(created.id, '42');
      expect(seenAuthHeader, 'Bearer ${'a' * 64}');

      final all = await client.itemsApi.getAll();
      expect(all.map((item) => item.title), ['Native note', 'Page two note']);

      await client.authApi.signOut();
      expect(client.authApi.currentSession, isNull);
    },
  );

  test(
    'WorkspaceClient notifies expiry on 401 and ignores stale 401 from prior session',
    () async {
      final stale401Gate = Completer<void>();
      var expiredCount = 0;
      var signInCount = 0;

      final mockHttp = MockClient((request) async {
        final path = request.url.path;
        if (path.endsWith('/SignIn')) {
          signInCount += 1;
          return http.Response(
            jsonEncode({
              'session': {'id': '$signInCount', 'email': 'one@example.test'},
              'sessionToken': 'token-$signInCount',
            }),
            200,
            headers: {'content-type': 'application/json'},
          );
        }
        if (path.endsWith('/ListItems')) {
          if (request.headers['authorization'] == 'Bearer token-1') {
            await stale401Gate.future;
            return http.Response('{"code":"unauthenticated"}', 401);
          }
          return http.Response(
            jsonEncode({'items': <Object>[], 'nextAfterId': ''}),
            200,
            headers: {'content-type': 'application/json'},
          );
        }
        if (path.endsWith('/DeleteItem')) {
          return http.Response('{"code":"unauthenticated"}', 401);
        }
        return http.Response('{}', 200);
      });

      final client = WorkspaceClient(
        baseUrl: 'http://127.0.0.1:50051',
        httpClient: mockHttp,
        onSessionExpired: () => expiredCount += 1,
      );

      await client.authApi.signInWithPassword(
        email: 'one@example.test',
        password: 'pw',
      );
      // Start an in-flight call under session 1.
      final staleFuture = client.itemsApi.getAll();
      // Sign in again (session 2) before session 1's 401 returns.
      await client.authApi.signInWithPassword(
        email: 'one@example.test',
        password: 'pw',
      );
      stale401Gate.complete();
      await expectLater(staleFuture, throwsA(isA<AuthFailure>()));

      // Stale 401 must NOT clear session 2 or fire onSessionExpired.
      expect(client.authApi.currentSession?.userId, '2');
      expect(expiredCount, 0);

      // Active-session 401 MUST clear session and notify onSessionExpired.
      await expectLater(
        client.itemsApi.delete('1'),
        throwsA(isA<AuthFailure>()),
      );
      expect(client.authApi.currentSession, isNull);
      expect(expiredCount, 1);
    },
  );
}
