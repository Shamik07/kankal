import 'package:stacked/stacked.dart';

import '../../core/auth/auth_api.dart';
import '../../core/diagnostics/diagnostics.dart';
import '../../core/items/item.dart';
import '../../core/items/items_api.dart';

class ItemsViewModel extends BaseViewModel {
  ItemsViewModel(this._authApi, this._itemsApi, this._diagnostics);

  final AuthApi _authApi;
  final ItemsApi _itemsApi;
  final Diagnostics _diagnostics;
  final Set<String> _deletingIds = {};
  List<Item> items = const [];
  bool hasLoaded = false;
  String? errorMessage;
  String? actionErrorMessage;
  int _latestLoadId = 0;

  bool isDeleting(String id) => _deletingIds.contains(id);

  Future<void> load() async {
    final loadId = ++_latestLoadId;
    errorMessage = null;
    setBusy(true);
    try {
      final loadedItems = await _itemsApi.getAll();
      if (loadId != _latestLoadId) return;
      items = loadedItems;
      hasLoaded = true;
      _diagnostics.record(DiagnosticEvent.itemReadSucceeded);
    } catch (error, stackTrace) {
      if (loadId != _latestLoadId) return;
      errorMessage =
          'Your items could not be loaded. Check your connection and try again.';
      _diagnostics.recordError(
        DiagnosticEvent.itemReadFailed,
        error,
        stackTrace,
      );
    } finally {
      if (loadId == _latestLoadId) setBusy(false);
    }
  }

  Future<bool> deleteItem(String id) async {
    if (_deletingIds.contains(id)) return false;
    _deletingIds.add(id);
    actionErrorMessage = null;
    notifyListeners();
    try {
      final deleted = await _itemsApi.delete(id);
      if (deleted) {
        items = items.where((entry) => entry.id != id).toList();
        _diagnostics.record(DiagnosticEvent.itemDeleteSucceeded);
        return true;
      }
      actionErrorMessage = 'This item could not be deleted.';
      _diagnostics.record(DiagnosticEvent.itemDeleteFailed);
      return false;
    } catch (error, stackTrace) {
      actionErrorMessage = 'Could not delete this item. Please try again.';
      _diagnostics.recordError(
        DiagnosticEvent.itemDeleteFailed,
        error,
        stackTrace,
      );
      return false;
    } finally {
      _deletingIds.remove(id);
      notifyListeners();
    }
  }

  Future<bool> signOut() async {
    actionErrorMessage = null;
    setBusy(true);
    try {
      await _authApi.signOut();
      _diagnostics.record(DiagnosticEvent.authSignOutSucceeded);
      return true;
    } catch (error, stackTrace) {
      actionErrorMessage = 'You could not be signed out. Please try again.';
      _diagnostics.recordError(
        DiagnosticEvent.authSignOutFailed,
        error,
        stackTrace,
      );
      return false;
    } finally {
      setBusy(false);
    }
  }
}
