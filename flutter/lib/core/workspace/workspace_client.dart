import 'dart:convert';

import 'package:http/http.dart' as http;

import '../auth/auth_api.dart';
import '../auth/auth_failure.dart';
import '../auth/session.dart';
import '../items/item.dart';
import '../items/items_api.dart';

abstract interface class TokenStore {
  Future<String?> readToken();
  Future<void> writeToken(String? token);
}

final class MemoryTokenStore implements TokenStore {
  String? _token;

  @override
  Future<String?> readToken() async => _token;

  @override
  Future<void> writeToken(String? token) async {
    _token = token;
  }
}

/// Pure-Dart Connect Unary JSON client for the Rust WorkspaceService.
final class WorkspaceClient {
  WorkspaceClient({
    required String baseUrl,
    this.servicePackage = 'kankal.workspace.v1',
    http.Client? httpClient,
    TokenStore? tokenStore,
  }) : _baseUrl = baseUrl.replaceAll(RegExp(r'/+$'), ''),
       _ownsHttp = httpClient == null,
       _http = httpClient ?? http.Client(),
       _tokens = tokenStore ?? MemoryTokenStore();

  final String _baseUrl;
  final String servicePackage;
  final bool _ownsHttp;
  final http.Client _http;
  final TokenStore _tokens;
  Session? _session;
  String? _bearerToken;

  late final AuthApi authApi = _WorkspaceAuthApi(this);
  late final ItemsApi itemsApi = _WorkspaceItemsApi(this);

  void close() {
    if (_ownsHttp) {
      _http.close();
    }
  }

  Future<Map<String, dynamic>> _call(
    String method,
    Map<String, dynamic> body, {
    bool requireAuth = true,
  }) async {
    final headers = <String, String>{'content-type': 'application/json'};
    final token = _bearerToken ?? await _tokens.readToken();
    if (requireAuth && token != null && token.isNotEmpty) {
      headers['authorization'] = 'Bearer $token';
    }
    final uri = Uri.parse('$_baseUrl/$servicePackage.WorkspaceService/$method');
    final response = await _http
        .post(uri, headers: headers, body: jsonEncode(body))
        .timeout(const Duration(seconds: 8));
    if (response.statusCode == 401) {
      _session = null;
      _bearerToken = null;
      await _tokens.writeToken(null);
      throw const AuthFailure(AuthFailureReason.invalidCredentials);
    }
    if (response.statusCode == 404) {
      throw const _WorkspaceNotFound();
    }
    if (response.statusCode != 200) {
      throw StateError('workspace_rpc_failed_${response.statusCode}');
    }
    if (response.body.isEmpty) {
      return <String, dynamic>{};
    }
    return jsonDecode(response.body) as Map<String, dynamic>;
  }
}

final class _WorkspaceNotFound implements Exception {
  const _WorkspaceNotFound();
}

final class _WorkspaceAuthApi implements AuthApi {
  _WorkspaceAuthApi(this._client);

  final WorkspaceClient _client;

  @override
  Session? get currentSession => _client._session;

  @override
  bool get supportsEmailOtp => false;

  @override
  Future<Session?> restoreSession() async {
    final saved = await _client._tokens.readToken();
    if (saved == null || saved.isEmpty) return null;
    _client._bearerToken = saved;
    try {
      final res = await _client._call('GetSession', const {});
      final raw = res['session'] as Map<String, dynamic>?;
      if (raw == null) return null;
      return _client._session = Session(
        userId: raw['id'] as String,
        email: raw['email'] as String,
      );
    } on AuthFailure {
      return null;
    }
  }

  @override
  Future<Session> signInWithPassword({
    required String email,
    required String password,
  }) async {
    final res = await _client._call('SignIn', {
      'email': email,
      'password': password,
      'issueBearerToken': true,
    }, requireAuth: false);
    final raw = res['session'] as Map<String, dynamic>?;
    final token = res['sessionToken'] as String? ?? '';
    if (raw == null || token.isEmpty) {
      throw StateError('incomplete_sign_in_response');
    }
    _client._bearerToken = token;
    await _client._tokens.writeToken(token);
    return _client._session = Session(
      userId: raw['id'] as String,
      email: raw['email'] as String,
    );
  }

  @override
  Future<void> requestEmailOtp({required String email}) async {
    throw const AuthFailure(AuthFailureReason.invalidCredentials);
  }

  @override
  Future<Session> signInWithEmailOtp({
    required String email,
    required String code,
  }) async {
    throw const AuthFailure(AuthFailureReason.invalidOtp);
  }

  @override
  Future<void> signOut() async {
    try {
      await _client._call('SignOut', const {});
    } finally {
      _client._session = null;
      _client._bearerToken = null;
      await _client._tokens.writeToken(null);
    }
  }
}

final class _WorkspaceItemsApi implements ItemsApi {
  _WorkspaceItemsApi(this._client);

  final WorkspaceClient _client;

  Item _parseItem(Map<String, dynamic> raw) => Item(
    id: raw['id'] as String,
    title: raw['title'] as String,
    description: (raw['description'] as String?) ?? '',
  );

  @override
  Future<List<Item>> getAll() async {
    final collected = <Item>[];
    var afterId = '';
    for (var page = 0; page < 10; page++) {
      final res = await _client._call('ListItems', {
        'limit': 100,
        if (afterId.isNotEmpty) 'afterId': afterId,
      });
      final list = res['items'] as List<dynamic>? ?? const [];
      final batch =
          list
              .map((entry) => _parseItem(entry as Map<String, dynamic>))
              .toList();
      collected.addAll(batch);
      final nextCursor = (res['nextAfterId'] as String? ?? '').trim();
      if (nextCursor.isEmpty || batch.isEmpty || nextCursor == afterId) {
        break;
      }
      afterId = nextCursor;
    }
    return collected;
  }

  @override
  Future<Item?> getById(String id) async {
    final all = await getAll();
    for (final item in all) {
      if (item.id == id) return item;
    }
    return null;
  }

  @override
  Future<Item> create({
    required String title,
    required String description,
  }) async {
    final res = await _client._call('CreateItem', {
      'title': title,
      'description': description,
    });
    return _parseItem(res['item'] as Map<String, dynamic>);
  }

  @override
  Future<Item?> update(Item item) async {
    try {
      final res = await _client._call('UpdateItem', {
        'id': item.id,
        'title': item.title,
        'description': item.description,
      });
      return _parseItem(res['item'] as Map<String, dynamic>);
    } on _WorkspaceNotFound {
      return null;
    }
  }

  @override
  Future<bool> delete(String id) async {
    try {
      await _client._call('DeleteItem', {'id': id});
      return true;
    } on _WorkspaceNotFound {
      return false;
    }
  }
}
