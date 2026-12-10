import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:kankal_ui/kankal_ui.dart';

import '../core/auth/auth_api.dart';
import '../core/auth/mock_auth_api.dart';
import '../core/diagnostics/diagnostics.dart';
import '../core/items/items_api.dart';
import '../core/items/mock_items_api.dart';
import '../features/auth/sign_in_view.dart';
import '../features/items/item_editor_view.dart';
import '../features/items/items_view.dart';
import 'demo_account.dart';
import 'routes.dart';

class AppServices {
  AppServices({
    AuthApi? authApi,
    ItemsApi? itemsApi,
    Diagnostics? diagnostics,
    DemoAccount? demoAccount,
    this.sessionExpiredListenable,
  }) : authApi = authApi ?? MockAuthApi(),
       itemsApi = itemsApi ?? MockItemsApi(),
       demoAccount =
           demoAccount ?? (authApi == null ? DemoAccount.defaults : null),
       diagnostics =
           diagnostics ??
           (kDebugMode ? const LocalDiagnostics() : const NoopDiagnostics());

  final AuthApi authApi;
  final ItemsApi itemsApi;
  final DemoAccount? demoAccount;
  final Diagnostics diagnostics;
  final Listenable? sessionExpiredListenable;
}

class KankalApp extends StatefulWidget {
  const KankalApp({super.key, this.services});

  final AppServices? services;

  @override
  State<KankalApp> createState() => _KankalAppState();
}

class _KankalAppState extends State<KankalApp> {
  final GlobalKey<NavigatorState> _navigatorKey = GlobalKey<NavigatorState>();
  late AppServices services = widget.services ?? AppServices();
  bool _hydrating = true;

  @override
  void initState() {
    super.initState();
    services.sessionExpiredListenable?.addListener(_handleSessionExpired);
    _hydrate();
  }

  @override
  void didUpdateWidget(covariant KankalApp oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.services != oldWidget.services) {
      services.sessionExpiredListenable?.removeListener(_handleSessionExpired);
      services = widget.services ?? AppServices();
      services.sessionExpiredListenable?.addListener(_handleSessionExpired);
      _hydrate();
    }
  }

  @override
  void dispose() {
    services.sessionExpiredListenable?.removeListener(_handleSessionExpired);
    super.dispose();
  }

  void _handleSessionExpired() {
    if (!mounted) return;
    _navigatorKey.currentState?.pushNamedAndRemoveUntil(
      AppRoutes.signIn,
      (_) => false,
    );
  }

  void _hydrate() {
    _hydrating = true;
    var completedSync = false;
    final activeServices = services;
    unawaited(
      activeServices.authApi
          .restoreSession()
          .then((_) {
            completedSync = true;
            if (mounted && identical(services, activeServices) && _hydrating) {
              setState(() => _hydrating = false);
            }
          })
          .catchError((Object error, StackTrace stack) {
            completedSync = true;
            activeServices.diagnostics.recordError(
              DiagnosticEvent.appError,
              error,
              stack,
            );
            if (mounted && identical(services, activeServices) && _hydrating) {
              setState(() => _hydrating = false);
            }
          }),
    );
    if (completedSync) {
      _hydrating = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_hydrating) {
      return MaterialApp(
        key: const ValueKey('hydrating-app'),
        title: 'Kankal',
        theme: AppTheme.light,
        darkTheme: AppTheme.dark,
        home: Scaffold(
          appBar: AppBar(title: const Text('Kankal')),
          body: const Padding(
            padding: EdgeInsets.all(24),
            child: AppSkeletonList(label: 'Checking your session'),
          ),
        ),
      );
    }

    return MaterialApp(
      key: const ValueKey('ready-app'),
      navigatorKey: _navigatorKey,
      title: 'Kankal',
      theme: AppTheme.light,
      darkTheme: AppTheme.dark,
      initialRoute:
          services.authApi.currentSession == null
              ? AppRoutes.signIn
              : AppRoutes.items,
      onGenerateRoute: (settings) {
        switch (settings.name) {
          case AppRoutes.signIn:
            return MaterialPageRoute<void>(
              settings: settings,
              builder:
                  (_) => SignInView(
                    authApi: services.authApi,
                    demoAccount: services.demoAccount,
                    diagnostics: services.diagnostics,
                  ),
            );
          case AppRoutes.items:
            if (services.authApi.currentSession == null) {
              return MaterialPageRoute<void>(
                settings: const RouteSettings(name: AppRoutes.signIn),
                builder:
                    (_) => SignInView(
                      authApi: services.authApi,
                      demoAccount: services.demoAccount,
                      diagnostics: services.diagnostics,
                    ),
              );
            }
            return MaterialPageRoute<void>(
              settings: settings,
              builder:
                  (_) => ItemsView(
                    authApi: services.authApi,
                    itemsApi: services.itemsApi,
                    diagnostics: services.diagnostics,
                  ),
            );
          case AppRoutes.editItem:
            if (services.authApi.currentSession == null) {
              return MaterialPageRoute<void>(
                settings: const RouteSettings(name: AppRoutes.signIn),
                builder:
                    (_) => SignInView(
                      authApi: services.authApi,
                      demoAccount: services.demoAccount,
                      diagnostics: services.diagnostics,
                    ),
              );
            }
            return MaterialPageRoute<void>(
              settings: settings,
              builder:
                  (_) => ItemEditorView(
                    itemsApi: services.itemsApi,
                    itemId: settings.arguments as String?,
                    diagnostics: services.diagnostics,
                  ),
            );
          default:
            return MaterialPageRoute<void>(
              builder:
                  (_) => SignInView(
                    authApi: services.authApi,
                    demoAccount: services.demoAccount,
                    diagnostics: services.diagnostics,
                  ),
            );
        }
      },
    );
  }
}
