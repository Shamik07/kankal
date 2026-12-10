import 'dart:async';

import 'package:flutter/material.dart';
import 'package:kankal_ui/kankal_ui.dart';
import 'package:stacked/stacked.dart';

import '../../app/routes.dart';
import '../../core/auth/auth_api.dart';
import '../../core/diagnostics/diagnostics.dart';
import '../../core/items/item.dart';
import '../../core/items/items_api.dart';
import 'items_view_model.dart';

class ItemsView extends StatelessWidget {
  const ItemsView({
    super.key,
    required this.authApi,
    required this.itemsApi,
    this.diagnostics = const NoopDiagnostics(),
  });

  final AuthApi authApi;
  final ItemsApi itemsApi;
  final Diagnostics diagnostics;

  @override
  Widget build(
    BuildContext context,
  ) => ViewModelBuilder<ItemsViewModel>.reactive(
    viewModelBuilder: () => ItemsViewModel(authApi, itemsApi, diagnostics),
    onViewModelReady: (model) => unawaited(model.load()),
    builder:
        (context, model, _) => Scaffold(
          appBar: AppBar(
            title: const Text('Your items'),
            actions: [
              TextButton.icon(
                onPressed: model.isBusy ? null : () => _signOut(context, model),
                icon: const Icon(Icons.logout),
                label: const Text('Sign out'),
              ),
              const SizedBox(width: 8),
            ],
          ),
          body: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 960),
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (model.errorMessage != null ||
                        (model.isBusy && !model.hasLoaded) ||
                        model.items.isNotEmpty) ...[
                      LayoutBuilder(
                        builder:
                            (context, constraints) => Align(
                              alignment: Alignment.centerRight,
                              child: AppButton(
                                label: 'New item',
                                icon: Icons.add,
                                onPressed:
                                    (model.isBusy && !model.hasLoaded) ||
                                            model.errorMessage != null
                                        ? null
                                        : () => _openEditor(context, model),
                                expand: constraints.maxWidth < 560,
                              ),
                            ),
                      ),
                      const SizedBox(height: 16),
                    ],
                    if (model.errorMessage != null)
                      Expanded(
                        child: AppErrorState(
                          title: 'Something went wrong',
                          message: model.errorMessage!,
                          onRetry: model.load,
                        ),
                      )
                    else if (model.isBusy && !model.hasLoaded)
                      const Expanded(
                        child: AppSkeletonList(label: 'Loading your items'),
                      )
                    else if (model.items.isEmpty)
                      Expanded(
                        child: AppEmptyState(
                          title: 'Nothing here yet',
                          message: 'Create an item to start your list.',
                          icon: Icons.checklist,
                          action: AppButton(
                            label: 'Create first item',
                            icon: Icons.add,
                            onPressed: () => _openEditor(context, model),
                          ),
                        ),
                      )
                    else
                      Expanded(
                        child: ListView.separated(
                          itemCount: model.items.length,
                          separatorBuilder: (_, _) => const SizedBox(height: 8),
                          itemBuilder: (context, index) {
                            final current = model.items[index];
                            return _ItemCard(
                              item: current,
                              isDeleting: model.isDeleting(current.id),
                              onEdit: () => _edit(context, model, current),
                              onDelete: () => _delete(context, model, current),
                            );
                          },
                        ),
                      ),
                  ],
                ),
              ),
            ),
          ),
        ),
  );

  Future<void> _signOut(BuildContext context, ItemsViewModel model) async {
    final ok = await model.signOut();
    if (!context.mounted) return;
    if (ok || authApi.currentSession == null) {
      await Navigator.of(
        context,
      ).pushNamedAndRemoveUntil(AppRoutes.signIn, (_) => false);
      return;
    }
    if (model.actionErrorMessage != null) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(model.actionErrorMessage!)));
    }
  }

  void _openEditor(
    BuildContext context,
    ItemsViewModel model, {
    String? itemId,
  }) {
    ScaffoldMessenger.of(context).clearSnackBars();
    unawaited(
      Navigator.of(
        context,
      ).pushNamed(AppRoutes.editItem, arguments: itemId).then((_) {
        if (context.mounted) {
          unawaited(model.load());
        }
      }),
    );
  }

  void _edit(BuildContext context, ItemsViewModel model, Item item) =>
      _openEditor(context, model, itemId: item.id);

  Future<void> _delete(
    BuildContext context,
    ItemsViewModel model,
    Item item,
  ) async {
    final confirm = await showDialog<bool>(
      context: context,
      builder:
          (dialogContext) => AppConfirmationDialog(
            title: 'Delete this item?',
            message: '“${item.title}” will be removed from your workspace.',
            cancelLabel: 'Keep item',
            confirmLabel: 'Delete',
            isDestructive: true,
            onCancel: () => Navigator.pop(dialogContext, false),
            onConfirm: () => Navigator.pop(dialogContext, true),
          ),
    );
    if (confirm != true) return;
    final deleted = await model.deleteItem(item.id);
    if (!context.mounted) return;
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(
        SnackBar(
          content: Text(
            deleted
                ? 'Item deleted'
                : (model.actionErrorMessage ?? 'Could not delete this item.'),
          ),
        ),
      );
  }
}

class _ItemCard extends StatelessWidget {
  const _ItemCard({
    required this.item,
    required this.isDeleting,
    required this.onEdit,
    required this.onDelete,
  });

  final Item item;
  final bool isDeleting;
  final VoidCallback onEdit;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Card(
      child: LayoutBuilder(
        builder: (context, constraints) {
          if (constraints.maxWidth < 520) {
            return Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(item.title, style: theme.textTheme.titleMedium),
                  if (item.description.isNotEmpty) ...[
                    const SizedBox(height: 4),
                    Text(
                      item.description,
                      style: theme.textTheme.bodyMedium?.copyWith(
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                    ),
                  ],
                  const SizedBox(height: 8),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.end,
                    children: _actions(),
                  ),
                ],
              ),
            );
          }

          return ListTile(
            contentPadding: const EdgeInsets.symmetric(
              horizontal: 16,
              vertical: 8,
            ),
            title: Text(item.title),
            subtitle: item.description.isEmpty ? null : Text(item.description),
            trailing: Row(mainAxisSize: MainAxisSize.min, children: _actions()),
          );
        },
      ),
    );
  }

  List<Widget> _actions() => [
    IconButton(
      tooltip: 'Edit ${item.title}',
      onPressed: isDeleting ? null : onEdit,
      icon: const Icon(Icons.edit_outlined),
    ),
    IconButton(
      tooltip: 'Delete ${item.title}',
      onPressed: isDeleting ? null : onDelete,
      icon: const Icon(Icons.delete_outline),
    ),
  ];
}
