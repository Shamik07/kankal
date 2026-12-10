import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import 'app/app.dart';
import 'core/diagnostics/diagnostics.dart';
import 'core/workspace/workspace_client.dart';

const _apiUrl = String.fromEnvironment('KANKAL_API_URL');

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  final diagnostics =
      kDebugMode ? const LocalDiagnostics() : const NoopDiagnostics();
  FlutterError.onError = (details) {
    diagnostics.recordError(
      DiagnosticEvent.appError,
      details.exception,
      details.stack ?? StackTrace.current,
    );
    FlutterError.presentError(details);
  };
  PlatformDispatcher.instance.onError = (error, stack) {
    diagnostics.recordError(DiagnosticEvent.appError, error, stack);
    return false;
  };

  final services =
      _apiUrl.isEmpty
          ? AppServices(diagnostics: diagnostics)
          : () {
            final expiredNotifier = ValueNotifier<int>(0);
            final workspace = WorkspaceClient(
              baseUrl: _apiUrl,
              onSessionExpired: () => expiredNotifier.value += 1,
            );
            return AppServices(
              authApi: workspace.authApi,
              itemsApi: workspace.itemsApi,
              diagnostics: diagnostics,
              sessionExpiredListenable: expiredNotifier,
            );
          }();

  runApp(KankalApp(services: services));
}
