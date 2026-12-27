// SPDX-License-Identifier: AGPL-3.0-only
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;

import 'common.dart';
import 'consts.dart';
import 'common/shared_state.dart';
import 'utils/multi_window_manager.dart';
import 'utils/platform_channel.dart';

class RentalTarget {
  final String id;
  final String password;
  const RentalTarget(this.id, this.password);
}

class RentalError implements Exception {
  final String message;
  const RentalError(this.message);
}

class RentalApi {
  static final _base = Uri.parse('https://mycathe.cn/rent/api/account/');
  final http.Client client;
  RentalApi(this.client);

  Future<Map<String, dynamic>> _post(String route,
      Map<String, String> body, {String? token}) async {
    final request = http.Request('POST', _base.resolve(route))
      ..followRedirects = false
      ..headers['content-type'] = 'application/json'
      ..body = jsonEncode(body);
    if (token != null) request.headers['authorization'] = 'Bearer $token';
    final response = await (() async {
      final stream = await client.send(request);
      if (!(stream.headers['content-type'] ?? '').startsWith('application/json')) {
        await stream.stream.listen((_) {}).cancel();
        throw const RentalError('租赁服务暂不可用，请稍后再试。');
      }
      final bytes = <int>[];
      await for (final part in stream.stream) {
        if (bytes.length + part.length > 32768) {
          throw const RentalError('租赁服务响应异常。');
        }
        bytes.addAll(part);
      }
      return (stream.statusCode, jsonDecode(utf8.decode(bytes)));
    })().timeout(const Duration(seconds: 15));
    final data = response.$2;
    if (data is! Map<String, dynamic>) {
      throw const RentalError('租赁服务响应异常。');
    }
    if (response.$1 != 200 || data['ok'] != true) {
      final error = data['error'];
      throw RentalError(error is String && error.isNotEmpty && error.length <= 180
          ? error
          : '租赁服务暂不可用，请稍后再试。');
    }
    return data;
  }

  Future<RentalTarget> authorize(String email, String password, String order) async {
    final login = await _post('login', {'email': email, 'password': password});
    final token = login['token'];
    if (token is! String || token.length != 64 || !RegExp(r'^[0-9a-f]{64}$').hasMatch(token)) {
      throw const RentalError('登录响应无效。');
    }
    try {
      final response = await _post('connect', {'no': order}, token: token);
      final remote = response['remote'];
      if (remote is! Map<String, dynamic> || remote['provider'] != 'rustdesk') {
        throw const RentalError('该订单尚未开通此客户端的远程连接。');
      }
      final id = remote['id'];
      final secret = remote['password'];
      if (id is! String || !RegExp(r'^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$').hasMatch(id) || id.contains(RegExp(r'\s')) ||
          secret is! String || !RegExp(r'^[A-Za-z0-9]{8,64}$').hasMatch(secret) || secret.contains(RegExp(r'\s'))) {
        throw const RentalError('连接参数无效。');
      }
      return RentalTarget(id, secret);
    } finally {
      try { await _post('logout', {}, token: token).timeout(const Duration(seconds: 2)); }
      catch (_) { /* The server also expires short-lived sessions. */ }
    }
  }
}

class CatheRentalPage extends StatefulWidget {
  final Future<void> Function(RentalTarget) openDesktop;
  final http.Client Function()? clientFactory;
  const CatheRentalPage({super.key, required this.openDesktop, this.clientFactory});

  @override
  State<CatheRentalPage> createState() => _CatheRentalPageState();
}

class _CatheRentalPageState extends State<CatheRentalPage> {
  final _email = TextEditingController();
  final _password = TextEditingController();
  final _order = TextEditingController();
  bool _busy = false;
  String _status = '';

  @override
  void initState() {
    super.initState();
    RemoteCountState.init();
    rustDeskWinManager.registerActiveWindowListener(onActiveWindowChanged);
    rustDeskWinManager.setMethodHandler((call, fromWindowId) async {
      if (call.method == kWindowEventShow) {
        await rustDeskWinManager.registerActiveWindow(call.arguments['id']);
      } else if (call.method == kWindowEventHide) {
        await rustDeskWinManager.unregisterActiveWindow(call.arguments['id']);
      } else if (call.method == kWindowBumpMouse) {
        return RdPlatformChannel.instance.bumpMouse(
          dx: call.arguments['dx'], dy: call.arguments['dy']);
      } else if (call.method == kWindowEventRemoteWindowCoords) {
        final windowId = int.tryParse(call.arguments.toString());
        if (windowId != null) {
          return jsonEncode(
              await rustDeskWinManager.getOtherRemoteWindowCoords(windowId));
        }
      } else if (call.method == kWindowMainWindowOnTop) {
        windowOnTop(null);
      } else if (call.method == kWindowActionRebuild) {
        reloadCurrentWindow();
      }
    });
  }

  @override
  void dispose() {
    _email.dispose();
    _password.dispose();
    _order.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_busy) return;
    final email = _email.text.trim();
    final order = _order.text.trim().toLowerCase();
    if (!email.contains('@') || _password.text.isEmpty ||
        order.length != 16 || !RegExp(r'^[0-9a-f]{16}$').hasMatch(order)) {
      setState(() => _status = '请填写租赁邮箱、密码和 16 位订单号。');
      return;
    }
    final password = _password.text;
    _password.clear();
    setState(() { _busy = true; _status = '正在验证订单…'; });
    final client = widget.clientFactory?.call() ?? http.Client();
    try {
      final target = await RentalApi(client).authorize(email, password, order);
      if (!mounted) return;
      await widget.openDesktop(target);
      if (mounted) setState(() => _status = '已发起连接，请查看远程桌面窗口。');
    } on RentalError catch (error) {
      if (mounted) setState(() => _status = error.message);
    } catch (_) {
      if (mounted) setState(() => _status = '暂时无法连接，请检查网络后重试。');
    } finally {
      client.close();
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('CATHE 租赁远程')),
    body: Center(child: SingleChildScrollView(child: ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 440),
      child: Padding(padding: const EdgeInsets.all(24), child: Column(
        children: [
          TextField(controller: _email, enabled: !_busy, maxLength: 120,
            keyboardType: TextInputType.emailAddress,
            decoration: const InputDecoration(labelText: '租赁邮箱', counterText: '')),
          TextField(controller: _password, enabled: !_busy, maxLength: 128,
            obscureText: true, enableSuggestions: false, autocorrect: false,
            decoration: const InputDecoration(labelText: '租赁密码', counterText: '')),
          TextField(controller: _order, enabled: !_busy, maxLength: 16,
            onSubmitted: (_) => _submit(),
            decoration: const InputDecoration(labelText: '租赁订单号', counterText: '')),
          const SizedBox(height: 20),
          FilledButton(onPressed: _busy ? null : _submit, child: const Text('登录并连接')),
          const SizedBox(height: 14),
          Semantics(liveRegion: true, child: Text(_status)),
          const SizedBox(height: 8),
          const Text('忘记密码？请访问 mycathe.cn/rent/my/。'),
        ],
      )),
    ))),
  );
}
