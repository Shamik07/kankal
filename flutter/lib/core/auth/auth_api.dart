import 'session.dart';

abstract interface class AuthApi {
  Session? get currentSession;

  bool get supportsEmailOtp;

  Future<Session?> restoreSession();

  Future<Session> signInWithPassword({
    required String email,
    required String password,
  });

  Future<void> requestEmailOtp({required String email});

  Future<Session> signInWithEmailOtp({
    required String email,
    required String code,
  });

  Future<void> signOut();
}
