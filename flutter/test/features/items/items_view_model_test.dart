import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_kankal/core/auth/auth_api.dart';
import 'package:flutter_kankal/core/auth/mock_auth_api.dart';
import 'package:flutter_kankal/core/auth/session.dart';
import 'package:flutter_kankal/core/diagnostics/diagnostics.dart';
import 'package:flutter_kankal/core/items/item.dart';
import 'package:flutter_kankal/core/items/items_api.dart';
import 'package:flutter_kankal/features/items/items_view_model.dart';

void main() {
  test('only the newest overlapping list load updates state', () async {
    final api = _ControlledItemsApi();
    final model = ItemsViewModel(MockAuthApi(), api, const NoopDiagnostics());
    const stale = Item(id: 'old', title: 'Old result', description: '');
    const current = Item(id: 'new', title: 'New result', description: '');

    final olderLoad = model.load();
    final newerLoad = model.load();
    api.requests[0].complete([stale]);
    await olderLoad;

    expect(model.isBusy, isTrue);
    expect(model.items, isEmpty);

    api.requests[1].complete([current]);
    await newerLoad;
    expect(model.items, [current]);
    expect(model.isBusy, isFalse);

    final thirdLoad = model.load();
    final latestLoad = model.load();
    api.requests[3].complete([current]);
    await latestLoad;
    api.requests[2].complete([stale]);
    await thirdLoad;

    expect(model.items, [current]);
    expect(model.isBusy, isFalse);
  });

  test(
    'failed signOut keeps loaded items and records actionErrorMessage',
    () async {
      final api = _ControlledItemsApi();
      final model = ItemsViewModel(
        _FailingSignOutAuth(),
        api,
        const NoopDiagnostics(),
      );
      const item = Item(id: '1', title: 'Keep me visible', description: '');

      final loadFuture = model.load();
      api.requests[0].complete([item]);
      await loadFuture;

      final signedOut = await model.signOut();
      expect(signedOut, isFalse);
      expect(model.errorMessage, isNull);
      expect(model.actionErrorMessage, isNotNull);
      expect(model.items, [item]);
    },
  );
}

class _FailingSignOutAuth implements AuthApi {
  @override
  Session? get currentSession => const Session(userId: '1', email: 'a@b.test');

  @override
  bool get supportsEmailOtp => false;

  @override
  Future<Session?> restoreSession() async => currentSession;

  @override
  Future<Session> signInWithPassword({
    required String email,
    required String password,
  }) => throw UnimplementedError();

  @override
  Future<void> requestEmailOtp({required String email}) =>
      throw UnimplementedError();

  @override
  Future<Session> signInWithEmailOtp({
    required String email,
    required String code,
  }) => throw UnimplementedError();

  @override
  Future<void> signOut() async => throw StateError('network down');
}

class _ControlledItemsApi implements ItemsApi {
  final requests = <Completer<List<Item>>>[];

  @override
  Future<List<Item>> getAll() {
    final request = Completer<List<Item>>();
    requests.add(request);
    return request.future;
  }

  @override
  Future<Item?> getById(String id) => throw UnimplementedError();

  @override
  Future<Item> create({required String title, required String description}) =>
      throw UnimplementedError();

  @override
  Future<Item?> update(Item item) => throw UnimplementedError();

  @override
  Future<bool> delete(String id) => throw UnimplementedError();
}
