import "dart:io";
import "package:flutter_test/flutter_test.dart";
import "package:flutter/material.dart";
import "package:http/http.dart" as http;
import "package:flutter_hbb/cathe_rental.dart";
class LocalClient extends http.BaseClient {
  final http.Client inner = http.Client();
  @override Future<http.StreamedResponse> send(http.BaseRequest request) {
    final uri = Uri.parse("http://127.0.0.1:${Platform.environment['CATHE_TEST_PORT']}${request.url.path}");
    final local = http.Request(request.method, uri)..headers.addAll(request.headers)..bodyBytes = (request as http.Request).bodyBytes;
    return inner.send(local);
  }
  @override void close() => inner.close();
}
Future<void> verifyDeniedForm(WidgetTester tester, String password, String order) async {
  var opened = 0;
  await tester.pumpWidget(MaterialApp(home: CatheRentalPage(clientFactory: LocalClient.new, openDesktop: (_) async { opened++; })));
  await tester.enterText(find.byType(TextField).at(0), "tenant@example.test");
  await tester.enterText(find.byType(TextField).at(1), password);
  await tester.enterText(find.byType(TextField).at(2), order);
  var sawBusy = false;
  await tester.runAsync(() async {
    await tester.tap(find.text("登录并连接"));
    await tester.pump();
    sawBusy = tester.widget<FilledButton>(find.byType(FilledButton)).onPressed == null;
    for (var i = 0; i < 150; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 100));
      await tester.pump();
      if (tester.widget<FilledButton>(find.byType(FilledButton)).onPressed != null) break;
    }
  });
  expect(sawBusy, isTrue);
  expect(tester.widget<FilledButton>(find.byType(FilledButton)).onPressed, isNotNull);
  expect(tester.widget<TextField>(find.byType(TextField).at(1)).controller!.text, isEmpty);
  expect(opened, 0);
  expect(find.text("已发起连接，请查看远程桌面窗口。"), findsNothing);
  expect(find.text("正在验证订单…"), findsNothing);
}
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  HttpOverrides.global = null;
  test("worker rejects incorrect password", () async {
    final client = LocalClient();
    await expectLater(RentalApi(client).authorize("tenant@example.test", "incorrect-password", Platform.environment["CATHE_TEST_ORDER"]!), throwsA(isA<RentalError>()));
    client.close();
  });
  test("worker rejects another or nonexistent order", () async {
    final client = LocalClient();
    final actual = Platform.environment["CATHE_TEST_ORDER"]!;
    final fake = actual == "0000000000000000" ? "1111111111111111" : "0000000000000000";
    await expectLater(RentalApi(client).authorize("tenant@example.test", "a-long-test-password", fake), throwsA(isA<RentalError>()));
    client.close();
  });
  test("Dart client authorizes against isolated real worker", () async {
    final client = LocalClient();
    final target = await RentalApi(client).authorize("tenant@example.test", "a-long-test-password", Platform.environment["CATHE_TEST_ORDER"]!);
    expect(target.id, "123456789");
    expect(target.password, "FakeDesk123");
    client.close();
  });
  testWidgets("form authorizes through isolated real worker", (tester) async {
    final opened = <RentalTarget>[];
    await tester.pumpWidget(MaterialApp(home: CatheRentalPage(clientFactory: LocalClient.new, openDesktop: (target) async { opened.add(target); })));
    await tester.enterText(find.byType(TextField).at(0), "tenant@example.test");
    await tester.enterText(find.byType(TextField).at(1), "a-long-test-password");
    await tester.enterText(find.byType(TextField).at(2), Platform.environment["CATHE_TEST_ORDER"]!);
    await tester.runAsync(() async {
      await tester.tap(find.text("登录并连接"));
      for (var i = 0; i < 150 && opened.isEmpty; i++) {
        await tester.pump();
        await Future<void>.delayed(const Duration(milliseconds: 100));
      }
    });
    await tester.pump();
    expect(opened, hasLength(1));
    expect(opened.single.id, "123456789");
    expect(find.text("已发起连接，请查看远程桌面窗口。"), findsOneWidget);
  });
  testWidgets("form rejects incorrect password via real worker", (tester) async {
    await verifyDeniedForm(tester, "incorrect-password", Platform.environment["CATHE_TEST_ORDER"]!);
  });
  testWidgets("form rejects wrong order via real worker", (tester) async {
    final actual = Platform.environment["CATHE_TEST_ORDER"]!;
    final fake = actual == "0000000000000000" ? "1111111111111111" : "0000000000000000";
    await verifyDeniedForm(tester, "a-long-test-password", fake);
  });
  test("expired local order is rejected by real worker", () async {
    final port = Platform.environment["CATHE_TEST_PORT"]!;
    final expired = await http.post(Uri.parse("http://127.0.0.1:$port/test/expire"));
    expect(expired.statusCode, 204);
    final client = LocalClient();
    await expectLater(RentalApi(client).authorize("tenant@example.test", "a-long-test-password", Platform.environment["CATHE_TEST_ORDER"]!), throwsA(isA<RentalError>()));
    client.close();
  });
  testWidgets("form rejects expired order via real worker", (tester) async {
    await verifyDeniedForm(tester, "a-long-test-password", Platform.environment["CATHE_TEST_ORDER"]!);
  });
}
