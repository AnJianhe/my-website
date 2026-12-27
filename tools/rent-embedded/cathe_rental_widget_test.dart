import "dart:async";
import "dart:convert";
import "package:http/http.dart" as http;
import "package:http/testing.dart";
import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:flutter_hbb/cathe_rental.dart";
void main() {
  testWidgets("invalid form never opens remote window", (tester) async {
    var opened = 0;
    await tester.pumpWidget(MaterialApp(home: CatheRentalPage(openDesktop: (_) async { opened++; })));
    await tester.tap(find.text("登录并连接"));
    await tester.pump();
    expect(find.text("请填写租赁邮箱、密码和 16 位订单号。"), findsOneWidget);
    expect(opened, 0);
    await tester.enterText(find.byType(TextField).at(0), "test@example.invalid");
    await tester.enterText(find.byType(TextField).at(1), "dummy");
    await tester.enterText(find.byType(TextField).at(2), "not-an-order");
    await tester.tap(find.text("登录并连接"));
    await tester.pump();
    expect(find.text("请填写租赁邮箱、密码和 16 位订单号。"), findsOneWidget);
    expect(opened, 0);
  });
  testWidgets("authorized form opens exactly one remote target", (tester) async {
    final routes = <String>[];
    final gate = Completer<void>();
    final opened = <RentalTarget>[];
    final client = MockClient((request) async {
      final route = request.url.pathSegments.last;
      routes.add(route);
      if (route == "login") await gate.future;
      final result = route == "login" ? {"ok": true, "token": "a" * 64} : route == "connect" ? {"ok": true, "remote": {"provider": "rustdesk", "id": "123456", "password": "testpass123"}} : {"ok": true};
      return http.Response(jsonEncode(result), 200, headers: {"content-type": "application/json"});
    });
    await tester.pumpWidget(MaterialApp(home: CatheRentalPage(clientFactory: () => client, openDesktop: (target) async { opened.add(target); })));
    await tester.enterText(find.byType(TextField).at(0), "test@example.invalid");
    await tester.enterText(find.byType(TextField).at(1), "dummy");
    await tester.enterText(find.byType(TextField).at(2), "0000000000000000");
    await tester.tap(find.text("登录并连接"));
    await tester.pump();
    expect(find.text("正在验证订单…"), findsOneWidget);
    expect(tester.widget<FilledButton>(find.byType(FilledButton)).onPressed, isNull);
    expect(tester.widget<TextField>(find.byType(TextField).at(1)).controller!.text, isEmpty);
    gate.complete();
    await tester.pumpAndSettle();
    expect(routes, ["login", "connect", "logout"]);
    expect(opened, hasLength(1));
    expect(opened.single.id, "123456");
    expect(find.text("已发起连接，请查看远程桌面窗口。"), findsOneWidget);
  });
  testWidgets("rejected order never opens a remote target", (tester) async {
    final routes = <String>[];
    var opened = 0;
    final client = MockClient((request) async {
      final route = request.url.pathSegments.last; routes.add(route);
      final result = route == "login" ? {"ok": true, "token": "a" * 64} : route == "connect" ? {"ok": false, "error": "订单不可用"} : {"ok": true};
      return http.Response(jsonEncode(result), route == "connect" ? 403 : 200, headers: {"content-type": "application/json"});
    });
    await tester.pumpWidget(MaterialApp(home: CatheRentalPage(clientFactory: () => client, openDesktop: (_) async { opened++; })));
    await tester.enterText(find.byType(TextField).at(0), "test@example.invalid");
    await tester.enterText(find.byType(TextField).at(1), "dummy");
    await tester.enterText(find.byType(TextField).at(2), "0000000000000000");
    await tester.tap(find.text("登录并连接"));
    await tester.pumpAndSettle();
    expect(routes, ["login", "connect", "logout"]);
    expect(opened, 0);
    expect(find.text("订单不可用"), findsOneWidget);
  });
}
