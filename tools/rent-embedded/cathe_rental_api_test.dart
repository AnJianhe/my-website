import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:flutter_hbb/cathe_rental.dart';
import 'dart:convert';
void main() {
  test('authorizes and logs out with mock responses', () async {
    final routes = <String>[];
    final client = MockClient((request) async {
      routes.add(request.url.pathSegments.last);
      if (request.url.path.endsWith('/login')) return http.Response(jsonEncode({'ok': true, 'token': 'a' * 64}), 200, headers: {'content-type': 'application/json'});
      if (request.url.path.endsWith('/connect')) {
        expect(request.headers['authorization'], 'Bearer ' + ('a' * 64));
        return http.Response(jsonEncode({'ok': true, 'remote': {'provider': 'rustdesk', 'id': '123456', 'password': 'testpass123'}}), 200, headers: {'content-type': 'application/json'});
      }
      return http.Response(jsonEncode({'ok': true}), 200, headers: {'content-type': 'application/json'});
    });
    final target = await RentalApi(client).authorize('test@example.invalid', 'dummy', '0000000000000000');
    expect(target.id, '123456'); expect(target.password, 'testpass123');
    expect(routes, ['login', 'connect', 'logout']); client.close();
  });
  test('rejected login never connects', () async {
    final routes = <String>[];
    final client = MockClient((request) async { routes.add(request.url.pathSegments.last); return http.Response(jsonEncode({'ok': false, 'error': 'denied'}), 401, headers: {'content-type': 'application/json'}); });
    await expectLater(RentalApi(client).authorize('test@example.invalid', 'dummy', '0000000000000000'), throwsA(isA<RentalError>()));
    expect(routes, ['login']); client.close();
  });

  test('denied order logs out and never returns target', () async {
    final routes = <String>[];
    final client = MockClient((request) async {
      final route = request.url.pathSegments.last; routes.add(route);
      if (route == 'login') return http.Response(jsonEncode({'ok': true, 'token': 'a' * 64}), 200, headers: {'content-type': 'application/json'});
      if (route == 'connect') return http.Response(jsonEncode({'ok': false, 'error': 'denied'}), 403, headers: {'content-type': 'application/json'});
      return http.Response(jsonEncode({'ok': true}), 200, headers: {'content-type': 'application/json'});
    });
    await expectLater(RentalApi(client).authorize('test@example.invalid', 'dummy', '0000000000000000'), throwsA(isA<RentalError>()));
    expect(routes, ['login', 'connect', 'logout']); client.close();
  });
  test('invalid remote response logs out', () async {
    final routes = <String>[];
    final client = MockClient((request) async {
      final route = request.url.pathSegments.last; routes.add(route);
      final body = route == 'login' ? {'ok': true, 'token': 'a' * 64} : route == 'connect' ? {'ok': true, 'remote': {'provider': 'rustdesk', 'id': 'bad id', 'password': 'testpass123'}} : {'ok': true};
      return http.Response(jsonEncode(body), 200, headers: {'content-type': 'application/json'});
    });
    await expectLater(RentalApi(client).authorize('test@example.invalid', 'dummy', '0000000000000000'), throwsA(isA<RentalError>()));
    expect(routes, ['login', 'connect', 'logout']); client.close();
  });
  test("rejects invalid login token without requesting connect", () async {
    final routes = <String>[];
    final client = MockClient((request) async {
      routes.add(request.url.pathSegments.last);
      return http.Response(jsonEncode({"ok": true, "token": "not-a-valid-token"}), 200, headers: {"content-type": "application/json"});
    });
    await expectLater(RentalApi(client).authorize("test@example.invalid", "dummy", "0000000000000000"), throwsA(isA<RentalError>()));
    expect(routes, ["login"]); client.close();
  });
  test("rejects redirect and does not forward credentials", () async {
    final routes = <String>[];
    final client = MockClient((request) async {
      routes.add(request.url.pathSegments.last);
      expect(request.followRedirects, false);
      return http.Response(jsonEncode({"ok": false}), 302, headers: {"content-type": "application/json", "location": "https://example.invalid/"});
    });
    await expectLater(RentalApi(client).authorize("test@example.invalid", "dummy", "0000000000000000"), throwsA(isA<RentalError>()));
    expect(routes, ["login"]); client.close();
  });
  test("rejects non-JSON login response", () async {
    final routes = <String>[];
    final client = MockClient((request) async {
      routes.add(request.url.pathSegments.last);
      return http.Response("not json", 200, headers: {"content-type": "text/html"});
    });
    await expectLater(RentalApi(client).authorize("test@example.invalid", "dummy", "0000000000000000"), throwsA(isA<RentalError>()));
    expect(routes, ["login"]); client.close();
  });
  test("oversized connect response is rejected and session logged out", () async {
    final routes = <String>[];
    final client = MockClient((request) async {
      final route = request.url.pathSegments.last; routes.add(route);
      if (route == "login") return http.Response(jsonEncode({"ok": true, "token": "a" * 64}), 200, headers: {"content-type": "application/json"});
      if (route == "connect") return http.Response(jsonEncode({"ok": true, "padding": "x" * 40000}), 200, headers: {"content-type": "application/json"});
      return http.Response(jsonEncode({"ok": true}), 200, headers: {"content-type": "application/json"});
    });
    await expectLater(RentalApi(client).authorize("test@example.invalid", "dummy", "0000000000000000"), throwsA(isA<RentalError>()));
    expect(routes, ["login", "connect", "logout"]); client.close();
  });
}
