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
}
