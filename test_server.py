"""Integration tests for the Futurebank server.

Run with:  python3 -m unittest -v test_server.py
"""

from __future__ import annotations

import http.cookiejar
import base64
import json
import re
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

import security
import server as fb

security.PBKDF2_ITERATIONS = 1_000


class Client:
    def __init__(self, base: str):
        self.base = base
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.pin = None

    MONEY_PATHS = (
        "/api/customer/transfers",
        "/api/customer/payments",
        "/api/customer/send",
        "/api/customer/wires",
        "/api/customer/deposits",
        "/api/customer/external-transfer",
        "/api/customer/scheduled",
    )

    def request(self, method: str, path: str, payload: dict | None = None, headers: dict | None = None):
        data = None
        all_headers = dict(headers or {})
        if payload is not None:
            if self.pin is not None and method == "POST" and (
                path in self.MONEY_PATHS
                or re.fullmatch(r"/api/customer/loans/\d+/repay", path)
            ):
                payload = dict(payload)
                payload.setdefault("pin", self.pin)
            data = json.dumps(payload).encode("utf-8")
            all_headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + path, data=data, headers=all_headers, method=method)
        try:
            with self.opener.open(req) as response:
                raw = response.read()
                return response.status, self._decode(raw), response.headers
        except urllib.error.HTTPError as exc:
            raw = exc.read()
            code = exc.code
            headers = exc.headers
            exc.close()
            return code, self._decode(raw), headers

    @staticmethod
    def _decode(raw: bytes):
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return raw.decode("utf-8", errors="replace")

    def login(self, email: str, password: str):
        return self.request("POST", "/api/auth/login", {"email": email, "password": password})


class ServerTests(unittest.TestCase):
    def setUp(self):
        fb.LOGIN_FAILURES.clear()
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "test.db"
        self.app = fb.App(self.db_path)
        self.app.init()
        self.server = fb.FuturebankServer(("127.0.0.1", 0), self.app)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        host, port = self.server.server_address[:2]
        self.base = f"http://{host}:{port}"
        self.client = Client(self.base)
        self.bootstrap()

    def bootstrap(self):
        setup = Client(self.base)
        status, body, _ = setup.request(
            "POST",
            "/api/auth/setup-admin",
            {"name": "Morgan Hale", "email": "admin@futurebank.test", "phone": "+1 (555) 010-2200",
             "password": "Admin2468"},
        )
        self.assertEqual(status, 201, body)

        status, body, _ = Client(self.base).request(
            "POST",
            "/api/auth/register",
            {"name": "Alex Morgan", "email": "alex@futurebank.test", "phone": "+1 (555) 010-4821",
             "password": "Secure2468"},
        )
        self.assertEqual(status, 201, body)
        self.alex_id = body["user"]["id"]

        status, body, _ = Client(self.base).request(
            "POST",
            "/api/auth/register",
            {"name": "Priya Shah", "email": "priya@futurebank.test", "password": "Priya2468"},
        )
        self.assertEqual(status, 201, body)
        self.priya_id = body["user"]["id"]

        admin = self.admin()

        def account(customer_id, name, kind, last4, opening, limit=0):
            status, body, _ = admin.request(
                "POST",
                "/api/admin/accounts",
                {"customerId": customer_id, "name": name, "type": kind, "last4": last4,
                 "openingBalanceCents": opening, "creditLimitCents": limit},
            )
            self.assertEqual(status, 201, body)
            return body["account"]["id"]

        account(self.alex_id, "Everyday Checking", "checking", "4821", 824_619)
        account(self.alex_id, "Savings", "savings", "7710", 1_662_123)
        account(self.alex_id, "Futurebank Card", "card", "3092", -41_287, 500_000)
        account(self.priya_id, "Everyday Checking", "checking", "5533", 312_044)
        account(self.priya_id, "Savings", "savings", "9021", 845_000)

        status, body, _ = admin.request(
            "POST",
            "/api/admin/transactions",
            {"accountId": 1, "description": "Corner Coffee", "category": "Dining",
             "amountCents": -675, "status": "completed"},
        )
        self.assertEqual(status, 201, body)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.tmp.cleanup()

    def admin(self):
        client = Client(self.base)
        status, body, _ = client.login("admin@futurebank.test", "Admin2468")
        self.assertEqual(status, 200, body)
        return client

    def customer(self):
        client = Client(self.base)
        status, body, _ = client.login("alex@futurebank.test", "Secure2468")
        self.assertEqual(status, 200, body)
        self.set_pin(client)
        return client

    def set_pin(self, client, password="Secure2468", pin="5678"):
        status, body, _ = client.request(
            "POST", "/api/customer/pin", {"pin": pin, "password": password}
        )
        self.assertEqual(status, 200, body)
        client.pin = pin

    def overview(self, client):
        status, body, _ = client.request("GET", "/api/customer/overview")
        self.assertEqual(status, 200, body)
        return body

    def find_account(self, overview, name):
        return next(item for item in overview["accounts"] if item["name"] == name)

    def money_requests(self, admin):
        status, body, _ = admin.request("GET", "/api/admin/money-requests")
        self.assertEqual(status, 200, body)
        return body["moneyRequests"]

    def pending_money_request(self, admin, kind=None, amount_cents=None):
        rows = [
            item for item in self.money_requests(admin)
            if item["status"] == "pending"
            and (kind is None or item["kind"] == kind)
            and (amount_cents is None or item["amountCents"] == amount_cents)
        ]
        self.assertEqual(len(rows), 1, rows)
        return rows[0]

    def decide_money_request(self, admin, request_id, action="approve"):
        status, body, _ = admin.request(
            "POST", f"/api/admin/money-requests/{request_id}", {"action": action}
        )
        self.assertEqual(status, 200, body)
        return body["moneyRequest"]

    def assert_neutral_notifications(self, data):
        banned = ("admin", "back office", "back-office", "approv", "review", "posted", "posting")
        for note in data["notifications"]:
            text = f"{note['title']} {note['body']}".lower()
            for word in banned:
                self.assertNotIn(word, text, note)

    # -------------------------------------------------------------- auth tests

    def test_login_and_role_guards(self):
        client = Client(self.base)
        status, body, _ = client.login("alex@futurebank.test", "wrong-password")
        self.assertEqual(status, 401)
        self.assertIn("incorrect", body["error"])

        status, body, _ = client.login("alex@futurebank.test", "Secure2468")
        self.assertEqual(status, 200)
        self.assertEqual(body["redirect"], "/")

        status, body, _ = client.request("GET", "/api/admin/overview")
        self.assertEqual(status, 403)

        admin = self.admin()
        status, body, _ = admin.request("GET", "/api/admin/overview")
        self.assertEqual(status, 200)
        self.assertEqual(body["stats"]["customers"], 2)
        self.assertEqual(body["stats"]["accounts"], 5)

    def test_page_protection(self):
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None

        anon = urllib.request.build_opener(NoRedirect())
        with anon.open(self.base + "/") as response:
            homepage = response.read().decode("utf-8")
        self.assertIn("Futurebank", homepage)
        self.assertIn("Open an account", homepage)
        self.assertIn('href="home.css"', homepage)
        self.assertIn('src="theme.js"', homepage)
        self.assertIn('href="editorial.css"', homepage)
        self.assertIn('name="color-scheme" content="light dark"', homepage)

        with urllib.request.build_opener(NoRedirect()).open(self.base + "/theme.js") as response:
            theme_js = response.read().decode("utf-8")
        self.assertIn("prefers-color-scheme", theme_js)
        self.assertIn("fb-theme", theme_js)

        with urllib.request.build_opener(NoRedirect()).open(self.base + "/editorial.css") as response:
            editorial_css = response.read().decode("utf-8")
        self.assertIn('html[data-theme="dark"]', editorial_css)
        self.assertIn("color-scheme: dark", editorial_css)

        with urllib.request.build_opener(NoRedirect()).open(
            self.base + "/fonts/dm-sans-latin.woff2"
        ) as response:
            self.assertEqual(response.status, 200)
            self.assertIn("font/woff2", response.headers.get("Content-Type", ""))
            self.assertGreater(len(response.read()), 0)

        with urllib.request.build_opener(NoRedirect()).open(self.base + "/home.html") as response:
            direct = response.read().decode("utf-8")
        self.assertIn("Futurebank", direct)
        self.assertIn("Open an account", direct)

        with self.assertRaises(urllib.error.HTTPError) as ctx:
            anon.open(self.base + "/admin")
        error = ctx.exception
        self.assertEqual(error.code, 303)
        self.assertEqual(error.headers.get("Location"), "/admin/login")
        error.close()

        # A signed-in customer never sees the back-office sign-in page.
        customer = self.customer()
        opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(customer.jar), NoRedirect()
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            opener.open(self.base + "/admin/login")
        error = ctx.exception
        self.assertEqual(error.code, 303)
        self.assertEqual(error.headers.get("Location"), "/")
        error.close()

        with opener.open(self.base + "/") as response:
            app_page = response.read().decode("utf-8")
        self.assertIn('id="supportOverlay"', app_page)
        self.assertNotIn('class="home-hero"', app_page)

    def test_password_change(self):
        client = self.customer()
        other = Client(self.base)
        status, body, _ = other.login("alex@futurebank.test", "Secure2468")
        self.assertEqual(status, 200, body)

        status, body, headers = client.request(
            "POST", "/api/auth/change-password",
            {"currentPassword": "Secure2468", "newPassword": "NewSecure2468"},
        )
        self.assertEqual(status, 200, body)

        # The session that changed the password stays; other sessions end.
        status, body, _ = client.request("GET", "/api/customer/overview")
        self.assertEqual(status, 200, body)
        status, body, _ = other.request("GET", "/api/customer/overview")
        self.assertEqual(status, 401, body)

        status, body, _ = client.login("alex@futurebank.test", "NewSecure2468")
        self.assertEqual(status, 200, body)

    def test_login_cookie_is_locked_down(self):
        client = Client(self.base)
        status, body, headers = client.login("alex@futurebank.test", "Secure2468")
        self.assertEqual(status, 200, body)
        cookie = headers.get("Set-Cookie", "")
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Strict", cookie)
        self.assertIn("Path=/", cookie)

    def test_login_throttle(self):
        fb.LOGIN_FAILURES.clear()
        client = Client(self.base)
        for _ in range(5):
            status, body, _ = client.login("alex@futurebank.test", "not-the-password")
            self.assertEqual(status, 401, body)
        status, body, _ = client.login("alex@futurebank.test", "Secure2468")
        self.assertEqual(status, 429, body)
        self.assertIn("Too many", body["error"])

    def test_origin_check(self):
        client = self.customer()
        status, body, _ = client.request(
            "POST", "/api/customer/transfers",
            {"fromId": 1, "toId": 2, "amountCents": 100},
            headers={"Origin": "https://evil.example"},
        )
        self.assertEqual(status, 403)

    # ---------------------------------------------------------- customer tests

    def test_transfer_and_payment(self):
        client = self.customer()
        admin = self.admin()
        before = self.overview(client)
        checking = self.find_account(before, "Everyday Checking")
        savings = self.find_account(before, "Savings")

        status, body, _ = client.request(
            "POST", "/api/customer/transfers",
            {"fromId": checking["id"], "toId": savings["id"], "amountCents": 10_000, "pin": "5678"},
        )
        self.assertEqual(status, 200, body)
        held = self.overview(client)
        held_checking = self.find_account(held, "Everyday Checking")
        held_savings = self.find_account(held, "Savings")
        # Submitting places a hold: balances are unchanged and the money is not available.
        self.assertEqual(held_checking["balanceCents"], checking["balanceCents"])
        self.assertEqual(held_checking["heldCents"], 10_000)
        self.assertEqual(held_checking["availableCents"], checking["availableCents"] - 10_000)
        self.assertEqual(held_savings["balanceCents"], savings["balanceCents"])
        self.assertEqual(held["totals"]["availableCents"], before["totals"]["availableCents"] - 10_000)
        self.assertEqual(len(held["transactions"]), len(before["transactions"]) + 1)
        self.assertEqual(held["transactions"][0]["status"], "pending")

        request = self.pending_money_request(admin, kind="transfer", amount_cents=10_000)
        self.assertEqual(request["status"], "pending")
        self.assertEqual(self.decide_money_request(admin, request["id"])["status"], "completed")

        after = self.overview(client)
        self.assertEqual(self.find_account(after, "Everyday Checking")["balanceCents"], checking["balanceCents"] - 10_000)
        self.assertEqual(self.find_account(after, "Everyday Checking")["availableCents"], checking["balanceCents"] - 10_000)
        self.assertEqual(self.find_account(after, "Savings")["balanceCents"], savings["balanceCents"] + 10_000)
        self.assertEqual(len(after["transactions"]), len(before["transactions"]) + 2)

        status, body, _ = client.request(
            "POST", "/api/customer/payments",
            {"accountId": checking["id"], "amountCents": 2_500, "kind": "pay",
             "counterparty": "City Power & Light", "pin": "5678"},
        )
        self.assertEqual(status, 200, body)
        held = self.overview(client)
        held_checking = self.find_account(held, "Everyday Checking")
        self.assertEqual(held_checking["balanceCents"], checking["balanceCents"] - 10_000)
        self.assertEqual(held_checking["availableCents"], checking["balanceCents"] - 12_500)
        payment = self.pending_money_request(admin, kind="payment", amount_cents=2_500)
        self.assertEqual(payment["counterparty"], "City Power & Light")
        self.decide_money_request(admin, payment["id"])
        after = self.overview(client)
        self.assertEqual(self.find_account(after, "Everyday Checking")["balanceCents"], checking["balanceCents"] - 12_500)
        self.assertEqual(self.find_account(after, "Everyday Checking")["availableCents"], checking["balanceCents"] - 12_500)
        self.assertEqual(after["totals"]["holdCents"], 0)

        status, body, _ = client.request(
            "POST", "/api/customer/transfers",
            {"fromId": checking["id"], "toId": savings["id"], "amountCents": 99_999_999, "pin": "5678"},
        )
        self.assertEqual(status, 400)
        self.assertIn("available balance", body["error"].lower())

        status, body, _ = client.request(
            "POST", "/api/customer/payments",
            {"accountId": checking["id"], "amountCents": 99_999_999, "kind": "pay",
             "counterparty": "Metro Water", "pin": "5678"},
        )
        self.assertEqual(status, 400)
        self.assertIn("available balance", body["error"].lower())
        self.assert_neutral_notifications(after)

    def test_customer_cannot_reach_another_customers_account(self):
        customer = self.customer()
        # Priya's checking account is not in Alex's overview.
        names = [item["id"] for item in self.overview(customer)["accounts"]]
        self.assertNotIn(4, names)

        status, body, _ = customer.request(
            "POST", "/api/customer/payments",
            {"accountId": 4, "amountCents": 100, "kind": "send", "counterparty": "Sam"},
        )
        self.assertEqual(status, 404, body)

        status, body, _ = customer.request(
            "POST", "/api/customer/transfers",
            {"fromId": 1, "toId": 4, "amountCents": 100},
        )
        self.assertEqual(status, 404, body)

    def test_customer_cannot_use_admin_api(self):
        customer = self.customer()
        for method, path, payload in (
            ("GET", "/api/admin/customers", None),
            ("GET", "/api/admin/overview", None),
            ("GET", "/api/admin/audit", None),
            ("GET", "/api/admin/money-requests", None),
            ("POST", "/api/admin/money-requests/1", {"action": "approve"}),
            ("POST", "/api/admin/accounts", {}),
        ):
            status, body, _ = customer.request(method, path, payload)
            self.assertEqual(status, 403, f"{method} {path}: {body}")

    # ------------------------------------------------------------- admin tests

    def test_admin_creates_customer_and_account(self):
        admin = self.admin()
        status, body, _ = admin.request(
            "POST", "/api/admin/customers",
            {"name": "Jamie Rivera", "email": "jamie@example.test", "phone": "+1 555 010 9999"},
        )
        self.assertEqual(status, 201, body)
        customer_id = body["customer"]["id"]
        password = body["tempPassword"]
        self.assertTrue(password.startswith("FB-"))

        customer = Client(self.base)
        status, login_body, _ = customer.login("jamie@example.test", password)
        self.assertEqual(status, 200, login_body)
        self.assertTrue(login_body["user"]["mustChangePassword"])
        self.assertEqual(self.overview(customer)["accounts"], [])

        status, body, _ = admin.request(
            "POST", "/api/admin/accounts",
            {"customerId": customer_id, "name": "Jamie Checking", "type": "checking",
             "last4": "9012", "openingBalanceCents": 50_000},
        )
        self.assertEqual(status, 201, body)
        account_id = body["account"]["id"]

        # A temporary password must be changed before money moves.
        status, body, _ = customer.request(
            "POST", "/api/customer/payments",
            {"accountId": account_id, "amountCents": 100, "kind": "send", "counterparty": "Sam"},
        )
        self.assertEqual(status, 403, body)
        self.assertIn("temporary password", body["error"].lower())

        status, body, _ = customer.request(
            "POST", "/api/auth/change-password",
            {"currentPassword": password, "newPassword": "Jamie2468"},
        )
        self.assertEqual(status, 200, body)
        self.assertFalse(self.overview(customer)["user"]["mustChangePassword"])

        data = self.overview(customer)
        self.assertEqual(data["accounts"][0]["balanceCents"], 50_000)
        self.assertEqual(len(data["transactions"]), 1)
        self.assertEqual(data["transactions"][0]["description"], "Initial deposit")

        status, body, _ = admin.request(
            "POST", f"/api/admin/accounts/{account_id}/adjust",
            {"amountCents": -5_000, "reason": "Fee reversal"},
        )
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        self.assertEqual(data["accounts"][0]["balanceCents"], 45_000)

        status, body, _ = admin.request(
            "POST", f"/api/admin/accounts/{account_id}/status", {"status": "frozen"}
        )
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        self.assertEqual(data["accounts"][0]["status"], "frozen")

        status, body, _ = customer.request(
            "POST", "/api/customer/payments",
            {"accountId": account_id, "amountCents": 100, "kind": "send", "counterparty": "Sam"},
        )
        self.assertEqual(status, 400)
        self.assertIn("frozen", body["error"].lower())

        # Freeze/unfreeze must show up in the customer's own app immediately.
        admin.request("POST", f"/api/admin/accounts/{account_id}/status", {"status": "active"})
        self.assertEqual(self.overview(customer)["accounts"][0]["status"], "active")

    def test_customer_suspension_blocks_login_and_sessions(self):
        admin = self.admin()
        customer = self.customer()
        status, body, _ = admin.request(
            "PATCH", "/api/admin/customers/2", {"status": "suspended"}
        )
        self.assertEqual(status, 200, body)
        status, body, _ = customer.request("GET", "/api/customer/overview")
        self.assertEqual(status, 401)
        fresh = Client(self.base)
        status, body, _ = fresh.login("alex@futurebank.test", "Secure2468")
        self.assertEqual(status, 403)

    def test_admin_password_reset_ends_sessions_and_forces_change(self):
        admin = self.admin()
        customer = self.customer()

        status, body, _ = admin.request("POST", "/api/admin/customers/2/reset-password")
        self.assertEqual(status, 200, body)
        temp = body["tempPassword"]
        self.assertTrue(temp.startswith("FB-"))

        status, body, _ = customer.request("GET", "/api/customer/overview")
        self.assertEqual(status, 401, body)

        fresh = Client(self.base)
        status, login_body, _ = fresh.login("alex@futurebank.test", temp)
        self.assertEqual(status, 200, login_body)
        self.assertTrue(login_body["user"]["mustChangePassword"])

        status, body, _ = fresh.request(
            "POST", "/api/customer/transfers", {"fromId": 1, "toId": 2, "amountCents": 100}
        )
        self.assertEqual(status, 403, body)

    def test_closed_account_is_hidden_and_cannot_move_money(self):
        admin = self.admin()
        customer = self.customer()

        status, body, _ = admin.request(
            "POST", "/api/admin/accounts/1/status", {"status": "closed"}
        )
        self.assertEqual(status, 200, body)

        data = self.overview(customer)
        self.assertNotIn(1, [item["id"] for item in data["accounts"]])
        self.assertNotIn(1, [item["accountId"] for item in data["transactions"]])

        status, body, _ = customer.request(
            "POST", "/api/customer/payments",
            {"accountId": 1, "amountCents": 100, "kind": "send", "counterparty": "Sam"},
        )
        self.assertEqual(status, 400, body)
        self.assertIn("closed", body["error"].lower())

        status, body, _ = customer.request(
            "POST", "/api/customer/transfers",
            {"fromId": 1, "toId": 2, "amountCents": 100},
        )
        self.assertEqual(status, 400, body)
        self.assertIn("closed", body["error"].lower())

    def test_duplicate_customer_email_rejected(self):
        admin = self.admin()
        status, body, _ = admin.request(
            "POST", "/api/admin/customers",
            {"name": "Copy Cat", "email": "alex@futurebank.test"},
        )
        self.assertEqual(status, 409, body)
        self.assertIn("already exists", body["error"].lower())

    def test_transaction_account_change_rebalances_both_accounts(self):
        admin = self.admin()
        before = self.overview(self.customer())
        checking = self.find_account(before, "Everyday Checking")
        savings = self.find_account(before, "Savings")

        status, body, _ = admin.request(
            "POST", "/api/admin/transactions",
            {"accountId": checking["id"], "description": "Moved entry", "amountCents": 7_500},
        )
        self.assertEqual(status, 201, body)
        txn_id = body["transaction"]["id"]

        status, body, _ = admin.request(
            "PATCH", f"/api/admin/transactions/{txn_id}",
            {"accountId": savings["id"], "description": "Moved entry"},
        )
        self.assertEqual(status, 200, body)

        after = self.overview(self.customer())
        self.assertEqual(self.find_account(after, "Everyday Checking")["balanceCents"], checking["balanceCents"])
        self.assertEqual(self.find_account(after, "Savings")["balanceCents"], savings["balanceCents"] + 7_500)

        status, body, _ = admin.request("DELETE", f"/api/admin/transactions/{txn_id}")
        self.assertEqual(status, 200, body)
        after = self.overview(self.customer())
        self.assertEqual(self.find_account(after, "Savings")["balanceCents"], savings["balanceCents"])

    def test_admin_transaction_edit_and_delete_rebalances(self):
        admin = self.admin()
        baseline = self.find_account(self.overview(self.customer()), "Everyday Checking")["balanceCents"]
        status, body, _ = admin.request(
            "POST", "/api/admin/transactions",
            {"accountId": 1, "description": "Manual deposit", "category": "Adjustment",
             "amountCents": 12_345, "status": "completed"},
        )
        self.assertEqual(status, 201, body)
        txn_id = body["transaction"]["id"]
        self.assertEqual(self.find_account(self.overview(self.customer()), "Everyday Checking")["balanceCents"], baseline + 12_345)

        status, body, _ = admin.request(
            "PATCH", f"/api/admin/transactions/{txn_id}",
            {"amountCents": 20_000, "description": "Corrected deposit"},
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(self.find_account(self.overview(self.customer()), "Everyday Checking")["balanceCents"], baseline + 20_000)

        status, body, _ = admin.request("DELETE", f"/api/admin/transactions/{txn_id}")
        self.assertEqual(status, 200, body)
        self.assertEqual(self.find_account(self.overview(self.customer()), "Everyday Checking")["balanceCents"], baseline)

    def test_registration_stores_language(self):
        client = Client(self.base)
        status, body, _ = client.request(
            "POST",
            "/api/auth/register",
            {"name": "Claire Dubois", "email": "claire@futurebank.test", "password": "Claire2468",
             "language": "fr"},
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(body["user"]["language"], "fr")

        status, body, _ = client.request("GET", "/api/auth/me")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["user"]["language"], "fr")

        status, body, _ = Client(self.base).request(
            "POST",
            "/api/auth/register",
            {"name": "No Language", "email": "nolanguage@futurebank.test", "password": "NoLang2468",
             "language": "de"},
        )
        self.assertEqual(status, 400, body)
        self.assertIn("supported language", body["error"])

    def test_language_preference_persists(self):
        customer = self.customer()
        status, body, _ = customer.request(
            "POST", "/api/customer/preferences", {"language": "es"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["user"]["language"], "es")

        data = self.overview(customer)
        self.assertEqual(data["user"]["language"], "es")

        status, body, _ = customer.request(
            "POST", "/api/customer/preferences", {"language": "de"}
        )
        self.assertEqual(status, 400, body)
        self.assertIn("supported language", body["error"])

    def test_support_thread_round_trip(self):
        customer = self.customer()
        status, body, _ = customer.request(
            "POST", "/api/customer/support",
            {"subject": "Card declined", "body": "My card was declined this morning."},
        )
        self.assertEqual(status, 201, body)
        ticket_id = body["ticket"]["id"]
        initial = body["ticket"]["messages"]
        self.assertGreaterEqual(len(initial), 1)
        self.assertEqual(initial[0]["author"], "customer")
        self.assertEqual(initial[0]["body"], "My card was declined this morning.")
        for message in initial[1:]:
            self.assertEqual(message["author"], "support")
            self.assertTrue(message["auto"])
        count = len(initial)

        status, body, _ = customer.request(
            "POST", f"/api/customer/support/{ticket_id}/messages",
            {"body": "It happened twice, both under $20."},
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(len(body["ticket"]["messages"]), count + 1)
        self.assertEqual(body["ticket"]["messages"][-1]["author"], "customer")
        self.assertEqual(body["ticket"]["status"], "open")
        count += 1

        # Another customer cannot post into the thread.
        other = Client(self.base)
        other.login("priya@futurebank.test", "Priya2468")
        status, body, _ = other.request(
            "POST", f"/api/customer/support/{ticket_id}/messages", {"body": "Not mine."}
        )
        self.assertEqual(status, 404, body)

        admin = self.admin()
        status, body, _ = admin.request(
            "POST", f"/api/admin/support/{ticket_id}/reply",
            {"reply": "We have released the hold on your card.", "status": "answered"},
        )
        self.assertEqual(status, 200, body)

        data = self.overview(customer)
        ticket = next(item for item in data["support"] if item["id"] == ticket_id)
        authors = [message["author"] for message in ticket["messages"]]
        self.assertEqual([author for author in authors if author == "customer"], ["customer", "customer"])
        self.assertEqual(authors[-1], "support")
        self.assertEqual(ticket["messages"][-1]["body"], "We have released the hold on your card.")
        self.assertEqual(ticket["status"], "answered")

        status, body, _ = admin.request("GET", "/api/admin/support")
        self.assertEqual(status, 200, body)
        listed = next(item for item in body["tickets"] if item["id"] == ticket_id)
        self.assertEqual(len(listed["messages"]), count + 1)

    def test_customer_profile_and_preferences(self):
        customer = self.customer()
        status, body, _ = customer.request(
            "PATCH",
            "/api/customer/profile",
            {
                "name": "Alex Morgan",
                "phone": "+1 (555) 010-9999",
                "addressLine": "22 River Road",
                "city": "Portland",
                "state": "OR",
                "zip": "97209",
            },
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["user"]["addressLine"], "22 River Road")
        status, body, _ = customer.request(
            "POST", "/api/customer/preferences", {"hideBalances": True, "activityAlerts": False, "savingsGoalCents": 1_500_000}
        )
        self.assertEqual(status, 200, body)
        self.assertTrue(body["user"]["hideBalances"])
        self.assertFalse(body["user"]["activityAlerts"])
        self.assertEqual(body["user"]["savingsGoalCents"], 1_500_000)
        data = self.overview(customer)
        self.assertTrue(data["user"]["hideBalances"])

    def test_payee_crud_and_bill_payment(self):
        customer = self.customer()
        admin = self.admin()
        status, body, _ = customer.request(
            "POST", "/api/customer/payees", {"name": "North Gas", "category": "Gas", "accountRef": "•• 7781"}
        )
        self.assertEqual(status, 201, body)
        payee = body["payee"]
        status, body, _ = customer.request(
            "PATCH", f"/api/customer/payees/{payee['id']}", {"name": "North Gas Co", "autopay": True}
        )
        self.assertEqual(status, 200, body)
        self.assertTrue(body["payee"]["autopay"])
        data = self.overview(customer)
        account = self.find_account(data, "Everyday Checking")
        before = account["balanceCents"]
        status, body, _ = customer.request(
            "POST",
            "/api/customer/payments",
            {"accountId": account["id"], "amountCents": 2_500, "kind": "pay", "counterparty": "North Gas Co", "note": "November"},
        )
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        held = self.find_account(data, "Everyday Checking")
        self.assertEqual(held["balanceCents"], before)
        self.assertEqual(held["availableCents"], account["availableCents"] - 2_500)
        request = self.pending_money_request(admin, kind="payment", amount_cents=2_500)
        self.decide_money_request(admin, request["id"])
        data = self.overview(customer)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], before - 2_500)
        self.assert_neutral_notifications(data)
        status, body, _ = customer.request("DELETE", f"/api/customer/payees/{payee['id']}")
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        self.assertFalse([p for p in data["payees"] if p["name"] == "North Gas Co"])

    def test_send_money_to_another_customer(self):
        customer = self.customer()
        admin = self.admin()
        before = admin.request("GET", "/api/admin/accounts?q=priya%40futurebank.test")[1]["accounts"]
        priya_before = sum(a["balanceCents"] for a in before)

        data = self.overview(customer)
        account = self.find_account(data, "Everyday Checking")
        source_before = account["balanceCents"]
        status, body, _ = customer.request(
            "POST",
            "/api/customer/send",
            {"accountId": account["id"], "amountCents": 4_000, "email": "priya@futurebank.test", "note": "Dinner"},
        )
        self.assertEqual(status, 200, body)
        held = self.overview(customer)
        held_account = self.find_account(held, "Everyday Checking")
        self.assertEqual(held_account["balanceCents"], source_before)
        self.assertEqual(held_account["availableCents"], account["availableCents"] - 4_000)
        self.assertEqual(held["recentRecipients"][0]["email"], "priya@futurebank.test")
        after = admin.request("GET", "/api/admin/accounts?q=priya%40futurebank.test")[1]["accounts"]
        self.assertEqual(sum(a["balanceCents"] for a in after), priya_before)

        request = self.pending_money_request(admin, kind="send", amount_cents=4_000)
        self.assertEqual(request["recipientEmail"], "priya@futurebank.test")
        self.decide_money_request(admin, request["id"])
        data = self.overview(customer)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], source_before - 4_000)
        self.assertEqual(self.find_account(data, "Everyday Checking")["availableCents"], source_before - 4_000)
        self.assertEqual(data["recentRecipients"][0]["email"], "priya@futurebank.test")
        after = admin.request("GET", "/api/admin/accounts?q=priya%40futurebank.test")[1]["accounts"]
        self.assertEqual(sum(a["balanceCents"] for a in after), priya_before + 4_000)
        self.assertTrue(any(n["title"] == "Transfer sent" for n in data["notifications"]))

        priya = Client(self.base)
        status, body, _ = priya.login("priya@futurebank.test", "Priya2468")
        self.assertEqual(status, 200, body)
        priya_data = self.overview(priya)
        self.assertTrue(any(n["title"] == "Money received" for n in priya_data["notifications"]))
        self.assert_neutral_notifications(data)
        self.assert_neutral_notifications(priya_data)

        status, body, _ = customer.request(
            "POST",
            "/api/customer/send",
            {"accountId": account["id"], "amountCents": 100, "email": "nobody@futurebank.test"},
        )
        self.assertEqual(status, 404)

    def test_scheduled_payment_posts_when_due(self):
        customer = self.customer()
        admin = self.admin()
        data = self.overview(customer)
        account = self.find_account(data, "Everyday Checking")
        before = account["balanceCents"]
        available_before = account["availableCents"]
        status, body, _ = customer.request(
            "POST",
            "/api/customer/scheduled",
            {
                "accountId": account["id"],
                "payeeName": "Due Today Utility",
                "amountCents": 1_800,
                "nextDate": "2020-01-01T00:00:00Z",
                "cadence": "once",
            },
        )
        self.assertEqual(status, 201, body)
        data = self.overview(customer)
        held = self.find_account(data, "Everyday Checking")
        # The due payment waits as a pending hold; nothing has left the balance yet.
        self.assertEqual(held["balanceCents"], before)
        self.assertEqual(held["heldCents"], 1_800)
        self.assertEqual(held["availableCents"], available_before - 1_800)
        self.assertFalse(any(s["payeeName"] == "Due Today Utility" for s in data["scheduled"]))
        pending_rows = [
            txn for txn in data["transactions"]
            if txn["description"].startswith("Scheduled payment to Due Today Utility")
        ]
        self.assertEqual(len(pending_rows), 1)
        self.assertEqual(pending_rows[0]["status"], "pending")
        self.assertTrue(any(n["title"] == "Scheduled payment pending" for n in data["notifications"]))
        self.assertFalse(any(n["title"] == "Scheduled payment sent" for n in data["notifications"]))

        request = self.pending_money_request(admin, kind="scheduled", amount_cents=1_800)
        self.decide_money_request(admin, request["id"])
        data = self.overview(customer)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], before - 1_800)
        self.assertEqual(self.find_account(data, "Everyday Checking")["availableCents"], available_before - 1_800)
        self.assertTrue(any(
            txn["description"].startswith("Scheduled payment to Due Today Utility")
            and txn["status"] == "completed"
            for txn in data["transactions"]
        ))
        self.assertTrue(any(n["title"] == "Scheduled payment sent" for n in data["notifications"]))
        self.assert_neutral_notifications(data)

        # A due payment larger than the available balance waits for funds instead of bouncing.
        status, body, _ = customer.request(
            "POST",
            "/api/customer/scheduled",
            {
                "accountId": account["id"],
                "payeeName": "Short Funds Utility",
                "amountCents": available_before,
                "nextDate": "2020-01-01T00:00:00Z",
                "cadence": "once",
            },
        )
        self.assertEqual(status, 201, body)
        data = self.overview(customer)
        schedule = next(s for s in data["scheduled"] if s["payeeName"] == "Short Funds Utility")
        self.assertGreater(schedule["nextDate"], "2020-01-01T00:00:00Z")
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], before - 1_800)
        self.assertTrue(any(n["title"] == "Scheduled payment needs funds" for n in data["notifications"]))
        self.assertFalse(any(
            r["kind"] == "scheduled" and r["status"] == "pending"
            for r in self.money_requests(admin)
        ))

    def test_deposit_review_credits_account(self):
        customer = self.customer()
        admin = self.admin()
        data = self.overview(customer)
        account = self.find_account(data, "Everyday Checking")
        before = account["balanceCents"]
        status, body, _ = customer.request(
            "POST",
            "/api/customer/deposits",
            {"accountId": account["id"], "amountCents": 12_345, "checkNumber": "7788"},
        )
        self.assertEqual(status, 201, body)
        deposit_id = body["deposit"]["id"]
        data = self.overview(customer)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], before)
        self.assertEqual([d["status"] for d in data["deposits"] if d["id"] == deposit_id], ["pending"])

        status, body, _ = admin.request("GET", "/api/admin/deposits")
        self.assertEqual(status, 200, body)
        pending = [d for d in body["deposits"] if d["id"] == deposit_id]
        self.assertEqual(pending[0]["ownerEmail"], "alex@futurebank.test")

        status, body, _ = admin.request("POST", f"/api/admin/deposits/{deposit_id}/review", {"status": "approved"})
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], before + 12_345)
        status, body, _ = admin.request("POST", f"/api/admin/deposits/{deposit_id}/review", {"status": "approved"})
        self.assertEqual(status, 400)

    def test_support_ticket_round_trip(self):
        customer = self.customer()
        admin = self.admin()
        status, body, _ = customer.request(
            "POST", "/api/customer/support", {"subject": "Card question", "body": "Why is my card locked?"}
        )
        self.assertEqual(status, 201, body)
        ticket_id = body["ticket"]["id"]
        status, body, _ = admin.request("GET", "/api/admin/support")
        self.assertEqual(status, 200, body)
        ticket = next(t for t in body["tickets"] if t["id"] == ticket_id)
        self.assertEqual(ticket["ownerEmail"], "alex@futurebank.test")
        status, body, _ = admin.request(
            "POST", f"/api/admin/support/{ticket_id}/reply", {"reply": "It was your lock switch.", "status": "answered"}
        )
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        replied = next(t for t in data["support"] if t["id"] == ticket_id)
        self.assertEqual(replied["status"], "answered")
        self.assertEqual(replied["reply"], "It was your lock switch.")
        self.assertTrue(any(n["title"] == "Support replied" for n in data["notifications"]))

    def test_offers_budgets_and_rewards(self):
        customer = self.customer()
        status, body, _ = customer.request("POST", "/api/customer/offers/metro-market/activate")
        self.assertEqual(status, 200, body)
        self.assertTrue(body["activated"])
        data = self.overview(customer)
        offer = next(o for o in data["offers"] if o["key"] == "metro-market")
        self.assertTrue(offer["activated"])

        status, body, _ = customer.request(
            "POST", "/api/customer/budgets", {"category": "Coffee", "limitCents": 8_000}
        )
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        self.assertTrue(any(b["category"] == "Coffee" and b["limitCents"] == 8_000 for b in data["budgets"]))
        status, body, _ = customer.request("DELETE", "/api/customer/budgets/Coffee")
        self.assertEqual(status, 200, body)

        data = self.overview(customer)
        account = self.find_account(data, "Everyday Checking")
        before = account["balanceCents"]
        points_before = data["user"]["rewardPoints"]
        self.assertEqual(points_before, 0)
        status, body, _ = customer.request(
            "POST", "/api/customer/rewards/redeem", {"points": 500, "accountId": account["id"]}
        )
        self.assertEqual(status, 400, body)
        self.assertIn("points balance", body["error"])
        data = self.overview(customer)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], before)
        self.assertEqual(data["user"]["rewardPoints"], 0)

    def test_external_accounts_and_transfer(self):
        customer = self.customer()
        admin = self.admin()
        status, body, _ = customer.request(
            "POST", "/api/customer/external-accounts", {"bankName": "River Bank", "nickname": "Rainy day", "accountLast4": "7788"}
        )
        self.assertEqual(status, 201, body)
        external = body["externalAccount"]
        data = self.overview(customer)
        account = self.find_account(data, "Everyday Checking")
        before = account["balanceCents"]
        status, body, _ = customer.request(
            "POST",
            "/api/customer/external-transfer",
            {"accountId": account["id"], "externalId": external["id"], "amountCents": 5_000},
        )
        self.assertEqual(status, 200, body)
        held = self.find_account(self.overview(customer), "Everyday Checking")
        self.assertEqual(held["balanceCents"], before)
        self.assertEqual(held["availableCents"], account["availableCents"] - 5_000)
        request = self.pending_money_request(admin, kind="external", amount_cents=5_000)
        self.assertEqual(request["externalBankName"], "River Bank")
        self.decide_money_request(admin, request["id"])
        data = self.overview(customer)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], before - 5_000)
        self.assertTrue(any(n["title"] == "External transfer sent" for n in data["notifications"]))
        self.assert_neutral_notifications(data)
        status, body, _ = customer.request("DELETE", f"/api/customer/external-accounts/{external['id']}")
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        self.assertFalse(any(e["id"] == external["id"] for e in data["externalAccounts"]))

    def test_card_lock_and_session_revoke(self):
        first = self.customer()
        second = self.customer()
        data = self.overview(first)
        card = next(a for a in data["accounts"] if a["type"] == "card")
        status, body, _ = first.request("POST", f"/api/customer/accounts/{card['id']}/lock", {"locked": True})
        self.assertEqual(status, 200, body)
        data = self.overview(first)
        self.assertEqual(next(a for a in data["accounts"] if a["id"] == card["id"])["status"], "frozen")
        status, body, _ = first.request("POST", f"/api/customer/accounts/{card['id']}/lock", {"locked": False})
        self.assertEqual(status, 200, body)

        data = self.overview(second)
        others = [s for s in data["sessions"] if not s["current"]]
        self.assertGreaterEqual(len(others), 1)
        for session in others:
            status, body, _ = second.request("POST", "/api/customer/sessions/revoke", {"id": session["id"]})
            self.assertEqual(status, 200, body)
        status, body, _ = first.request("GET", "/api/customer/overview")
        self.assertEqual(status, 401)
        status, body, _ = second.request("GET", "/api/customer/overview")
        self.assertEqual(status, 200)

    def test_statement_csv_download(self):
        customer = self.customer()
        data = self.overview(customer)
        account = self.find_account(data, "Everyday Checking")
        status, body, headers = customer.request(
            "GET", f"/api/customer/statements.csv?accountId={account['id']}"
        )
        self.assertEqual(status, 200)
        self.assertIn("text/csv", headers.get("Content-Type", ""))
        self.assertIn("attachment", headers.get("Content-Disposition", ""))
        self.assertIn("Date,Description,Category,Amount (USD),Status,Reference", body)
        self.assertIn("Corner Coffee", body)

    def test_admin_customer_detail(self):
        admin = self.admin()
        status, body, _ = admin.request("GET", "/api/admin/customers?q=alex%40futurebank.test")
        self.assertEqual(status, 200, body)
        customer_id = body["customers"][0]["id"]
        status, body, _ = admin.request("GET", f"/api/admin/customers/{customer_id}")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["customer"]["email"], "alex@futurebank.test")
        self.assertEqual(len(body["accounts"]), 3)
        self.assertGreater(len(body["transactions"]), 0)
        self.assertIn("payees", body)
        self.assertIn("loginEvents", body)

    def test_account_numbers_are_ten_digits_and_unique(self):
        admin = self.admin()
        status, body, _ = admin.request("GET", "/api/admin/accounts")
        self.assertEqual(status, 200, body)
        numbers = [item["accountNumber"] for item in body["accounts"]]
        self.assertEqual(len(numbers), 5)
        self.assertTrue(all(re.fullmatch(r"\d{10}", number) for number in numbers), numbers)
        self.assertEqual(len(set(numbers)), len(numbers))

    def test_account_number_backfill_fills_missing_values(self):
        with fb.store.connect(self.db_path) as conn:
            conn.execute("UPDATE accounts SET account_number = '' WHERE id = 1")
            conn.commit()
        self.app.init()
        with fb.store.connect(self.db_path) as conn:
            row = conn.execute("SELECT account_number FROM accounts WHERE id = 1").fetchone()
        self.assertRegex(row["account_number"], r"^\d{10}$")

    def test_admin_card_records_and_validation(self):
        admin = self.admin()
        payload = {
            "customerId": self.alex_id,
            "name": "Travel Card",
            "type": "card",
            "last4": "1234",
            "creditLimitCents": 250_000,
            "cardholderName": "Alex Morgan",
            "cardBrand": "visa",
            "cardExpiry": "08/29",
        }
        status, body, _ = admin.request("POST", "/api/admin/accounts", payload)
        self.assertEqual(status, 201, body)
        card = body["account"]
        self.assertEqual(card["cardholderName"], "Alex Morgan")
        self.assertEqual(card["cardBrand"], "visa")
        self.assertEqual(card["cardExpiry"], "08/29")
        self.assertRegex(card["accountNumber"], r"^\d{10}$")

        status, body, _ = admin.request(
            "POST", "/api/admin/accounts", {**payload, "last4": "4444", "cardholderName": ""}
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(body["account"]["cardholderName"], "Alex Morgan")

        status, body, _ = admin.request(
            "POST", "/api/admin/accounts", {**payload, "last4": "5555", "cardExpiry": "13/29"}
        )
        self.assertEqual(status, 400, body)
        self.assertIn("expiry", body["error"].lower())

        status, body, _ = admin.request(
            "POST", "/api/admin/accounts", {**payload, "last4": "6666", "cardBrand": "diners"}
        )
        self.assertEqual(status, 400, body)

        status, body, _ = admin.request(
            "PATCH", f"/api/admin/accounts/{card['id']}",
            {"cardholderName": "Alexandra Morgan", "cardBrand": "mastercard", "cardExpiry": "09/30"},
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["account"]["cardholderName"], "Alexandra Morgan")
        self.assertEqual(body["account"]["cardBrand"], "mastercard")
        self.assertEqual(body["account"]["cardExpiry"], "09/30")

    def test_admin_sets_sender_and_recipient_names(self):
        admin = self.admin()
        customer = self.customer()
        account = self.find_account(self.overview(customer), "Everyday Checking")

        status, body, _ = admin.request(
            "POST", "/api/admin/transactions",
            {"accountId": account["id"], "description": "Payroll", "category": "Income",
             "amountCents": 250_000, "counterparty": "Northwind Payroll"},
        )
        self.assertEqual(status, 201, body)
        credit_id = body["transaction"]["id"]
        self.assertEqual(body["transaction"]["counterparty"], "Northwind Payroll")

        status, body, _ = admin.request(
            "POST", "/api/admin/transactions",
            {"accountId": account["id"], "description": "Water bill", "category": "Bills",
             "amountCents": -1_200, "counterparty": "City Water"},
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(body["transaction"]["counterparty"], "City Water")

        data = self.overview(customer)
        credit = next(t for t in data["transactions"] if t["id"] == credit_id)
        self.assertEqual(credit["counterparty"], "Northwind Payroll")
        self.assertGreater(credit["amountCents"], 0)

        status, body, _ = admin.request("GET", "/api/admin/transactions?q=Northwind")
        self.assertEqual(status, 200, body)
        self.assertTrue(any(t["counterparty"] == "Northwind Payroll" for t in body["transactions"]))

        status, body, _ = admin.request(
            "PATCH", f"/api/admin/transactions/{credit_id}", {"counterparty": "Northwind LLC"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["transaction"]["counterparty"], "Northwind LLC")

    def test_deposit_approval_records_sender_name(self):
        customer = self.customer()
        admin = self.admin()
        account = self.find_account(self.overview(customer), "Everyday Checking")
        status, body, _ = customer.request(
            "POST", "/api/customer/deposits", {"accountId": account["id"], "amountCents": 5_000}
        )
        self.assertEqual(status, 201, body)
        deposit_id = body["deposit"]["id"]

        status, body, _ = admin.request(
            "POST", f"/api/admin/deposits/{deposit_id}/review",
            {"status": "approved", "senderName": "Dana Whitfield"},
        )
        self.assertEqual(status, 200, body)

        data = self.overview(customer)
        posted = next(t for t in data["transactions"] if t["counterparty"] == "Dana Whitfield")
        self.assertEqual(posted["description"], "Deposit from Dana Whitfield")
        self.assertEqual(posted["amountCents"], 5_000)

    def test_profile_photo_upload_fetch_and_remove(self):
        customer = self.customer()
        admin = self.admin()
        png = base64.b64encode(
            base64.b64decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
            )
        ).decode("ascii")
        data_url = f"data:image/png;base64,{png}"

        status, body, _ = customer.request("PATCH", "/api/customer/avatar", {"dataUrl": data_url})
        self.assertEqual(status, 200, body)
        self.assertTrue(body["user"]["hasAvatar"])
        self.assertTrue(body["user"]["avatarUpdatedAt"])

        status, body, headers = customer.request("GET", "/api/customer/avatar")
        self.assertEqual(status, 200)
        self.assertIn("image/png", headers.get("Content-Type", ""))

        status, body, headers = admin.request(
            "GET", f"/api/admin/customers/{self.alex_id}/avatar"
        )
        self.assertEqual(status, 200)
        self.assertIn("image/png", headers.get("Content-Type", ""))

        self.assertTrue(self.overview(customer)["user"]["hasAvatar"])

        status, body, _ = customer.request(
            "PATCH", "/api/customer/avatar", {"dataUrl": "data:text/plain;base64,aGk="}
        )
        self.assertEqual(status, 400, body)

        status, body, _ = customer.request(
            "PATCH", "/api/customer/avatar", {"dataUrl": "data:image/jpeg;base64,aGVsbG8="}
        )
        self.assertEqual(status, 400, body)

        status, body, _ = customer.request("DELETE", "/api/customer/avatar")
        self.assertEqual(status, 200, body)
        self.assertFalse(body["user"]["hasAvatar"])

        status, body, _ = customer.request("GET", "/api/customer/avatar")
        self.assertEqual(status, 404)

        status, body, _ = customer.request("GET", f"/api/admin/customers/{self.alex_id}/avatar")
        self.assertEqual(status, 403)

    def test_admin_setup_runs_once(self):
        status, body, _ = Client(self.base).request(
            "POST",
            "/api/auth/setup-admin",
            {"name": "Second Admin", "email": "second@futurebank.test", "password": "Second2468"},
        )
        self.assertEqual(status, 409, body)

    def test_registration_creates_a_real_customer(self):
        status, body, _ = Client(self.base).request(
            "POST",
            "/api/auth/register",
            {"name": "Robin Lee", "email": "robin@futurebank.test", "password": "Robin2468"},
        )
        self.assertEqual(status, 201, body)
        self.assertFalse(body["user"]["mustChangePassword"])
        robin_id = body["user"]["id"]

        client = Client(self.base)
        status, body, _ = client.login("robin@futurebank.test", "Robin2468")
        self.assertEqual(status, 200, body)
        data = self.overview(client)
        self.assertEqual(data["accounts"], [])
        self.assertEqual(data["wires"], [])
        self.assertIsNone(data["cardRequest"])

        # Customers cannot open their own accounts; only the back office can.
        status, body, _ = client.request(
            "POST", "/api/customer/accounts", {"type": "checking", "name": "Robin Checking"}
        )
        self.assertEqual(status, 404, body)
        self.assertEqual(self.overview(client)["accounts"], [])

        admin = self.admin()
        status, body, _ = admin.request(
            "POST", "/api/admin/accounts",
            {"customerId": robin_id, "name": "Robin Checking", "type": "checking",
             "last4": "6104", "openingBalanceCents": 42_500},
        )
        self.assertEqual(status, 201, body)

        data = self.overview(client)
        self.assertEqual(len(data["accounts"]), 1)
        self.assertEqual(data["accounts"][0]["name"], "Robin Checking")
        self.assertEqual(data["accounts"][0]["balanceCents"], 42_500)

        status, body, _ = client.request(
            "POST", "/api/auth/register",
            {"name": "Copy", "email": "robin@futurebank.test", "password": "Robin2468"},
        )
        self.assertEqual(status, 409, body)

    def test_customer_wire_needs_review_before_money_moves(self):
        customer = self.customer()
        admin = self.admin()
        data = self.overview(customer)
        checking = self.find_account(data, "Everyday Checking")
        start = checking["balanceCents"]

        status, body, _ = customer.request(
            "POST", "/api/customer/wires",
            {"accountId": checking["id"], "recipientName": "Dana Whitfield",
             "bankName": "Harbor Credit Union", "routingNumber": "021000021",
             "accountNumber": "000123456789", "amountCents": 100_000,
             "accountType": "savings", "recipientAddress": "18 Harbor Way, Portland, OR 97201",
             "swiftCode": "HARBUS33", "purpose": "Invoice 41"},
        )
        self.assertEqual(status, 201, body)
        wire = body["wire"]
        self.assertEqual(wire["status"], "pending")
        self.assertEqual(wire["accountLast4"], "6789")
        self.assertEqual(wire["accountType"], "savings")
        self.assertEqual(wire["recipientAddress"], "18 Harbor Way, Portland, OR 97201")
        self.assertEqual(wire["swiftCode"], "HARBUS33")
        self.assertEqual(wire["purpose"], "Invoice 41")
        self.assertNotIn("accountNumber", wire)

        # Nothing has moved yet.
        data = self.overview(customer)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], start)
        self.assertEqual(len(data["wires"]), 1)

        status, body, _ = admin.request("GET", "/api/admin/wires")
        self.assertEqual(status, 200, body)
        pending = [w for w in body["wires"] if w["id"] == wire["id"]]
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["accountNumber"], "000123456789")
        self.assertEqual(pending[0]["ownerName"], "Alex Morgan")

        status, body, _ = admin.request(
            "POST", f"/api/admin/wires/{wire['id']}", {"action": "approve"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["wire"]["status"], "sent")

        data = self.overview(customer)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], start - 100_000)
        self.assertEqual(data["wires"][0]["status"], "sent")
        self.assertTrue(any(
            txn["description"].startswith("Wire to Dana Whitfield")
            and txn["amountCents"] == -100_000
            for txn in data["transactions"]
        ))
        self.assertTrue(any(n["title"] == "Wire transfer sent" for n in data["notifications"]))

        # A decided wire cannot be decided again.
        status, body, _ = admin.request(
            "POST", f"/api/admin/wires/{wire['id']}", {"action": "decline"}
        )
        self.assertEqual(status, 400, body)

    def test_saved_transfer_recipients(self):
        customer = self.customer()
        checking = self.find_account(self.overview(customer), "Everyday Checking")

        status, body, _ = customer.request("GET", "/api/customer/beneficiaries")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["beneficiaries"], [])

        payload = {
            "name": "Nora Fields", "bankName": "First Harbor Bank", "accountType": "savings",
            "address": "44 Bay Street, Boston, MA 02110", "routingNumber": "011000015",
            "accountNumber": "5566778899", "swiftCode": "FHBKUS44",
        }
        status, body, _ = customer.request("POST", "/api/customer/beneficiaries", payload)
        self.assertEqual(status, 201, body)
        saved = body["beneficiary"]
        self.assertEqual(saved["name"], "Nora Fields")
        self.assertEqual(saved["accountType"], "savings")
        self.assertEqual(saved["accountLast4"], "8899")
        self.assertEqual(saved["swiftCode"], "FHBKUS44")

        # The same account cannot be saved twice.
        status, body, _ = customer.request("POST", "/api/customer/beneficiaries", payload)
        self.assertEqual(status, 400, body)

        data = self.overview(customer)
        self.assertEqual(len(data["beneficiaries"]), 1)

        status, body, _ = customer.request(
            "POST", "/api/customer/wires",
            {"accountId": checking["id"], "beneficiaryId": saved["id"],
             "recipientName": "Nora Fields", "bankName": "First Harbor Bank",
             "routingNumber": "011000015", "accountNumber": "5566778899",
             "amountCents": 12_500},
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(body["wire"]["recipientName"], "Nora Fields")

        # Another customer cannot touch the saved recipient.
        priya = Client(self.base)
        status, body, _ = priya.login("priya@futurebank.test", "Priya2468")
        self.assertEqual(status, 200, body)
        status, body, _ = priya.request("DELETE", f"/api/customer/beneficiaries/{saved['id']}")
        self.assertEqual(status, 404, body)

        status, body, _ = customer.request("DELETE", f"/api/customer/beneficiaries/{saved['id']}")
        self.assertEqual(status, 200, body)
        self.assertEqual(self.overview(customer)["beneficiaries"], [])

    def test_transfer_can_save_a_new_recipient(self):
        customer = self.customer()
        checking = self.find_account(self.overview(customer), "Everyday Checking")
        status, body, _ = customer.request(
            "POST", "/api/customer/wires",
            {"accountId": checking["id"], "recipientName": "Iris Voss",
             "bankName": "Northline Bank", "routingNumber": "021000021",
             "accountNumber": "4455667788", "amountCents": 5_000,
             "saveBeneficiary": True},
        )
        self.assertEqual(status, 201, body)
        data = self.overview(customer)
        self.assertEqual(len(data["beneficiaries"]), 1)
        self.assertEqual(data["beneficiaries"][0]["name"], "Iris Voss")
        self.assertEqual(data["beneficiaries"][0]["accountLast4"], "7788")

    def test_admin_sets_starting_transaction_description(self):
        admin = self.admin()
        status, body, _ = admin.request(
            "POST", "/api/admin/accounts",
            {"customerId": self.priya_id, "name": "Priya Reserve", "type": "savings",
             "last4": "1234", "openingBalanceCents": 88_800,
             "openingDescription": "Wire from abroad"},
        )
        self.assertEqual(status, 201, body)
        account_id = body["account"]["id"]

        priya = Client(self.base)
        status, body, _ = priya.login("priya@futurebank.test", "Priya2468")
        self.assertEqual(status, 200, body)
        data = self.overview(priya)
        rows = [t for t in data["transactions"] if t["accountId"] == account_id]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["description"], "Wire from abroad")
        self.assertEqual(rows[0]["amountCents"], 88_800)

    def test_customer_wire_decline_and_cancel(self):
        customer = self.customer()
        admin = self.admin()
        checking = self.find_account(self.overview(customer), "Everyday Checking")
        start = checking["balanceCents"]

        def submit():
            status, body, _ = customer.request(
                "POST", "/api/customer/wires",
                {"accountId": checking["id"], "recipientName": "Owen Marsh",
                 "bankName": "Second National", "routingNumber": "111000025",
                 "accountNumber": "9911223344", "amountCents": 25_000},
            )
            self.assertEqual(status, 201, body)
            return body["wire"]

        declined = submit()
        held = self.find_account(self.overview(customer), "Everyday Checking")
        self.assertEqual(held["balanceCents"], start)
        self.assertEqual(held["availableCents"], checking["availableCents"] - 25_000)
        status, body, _ = admin.request(
            "POST", f"/api/admin/wires/{declined['id']}", {"action": "decline"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["wire"]["status"], "declined")
        self.assertEqual(
            self.find_account(self.overview(customer), "Everyday Checking")["availableCents"],
            checking["availableCents"],
        )

        cancelled = submit()
        self.assertEqual(
            self.find_account(self.overview(customer), "Everyday Checking")["availableCents"],
            checking["availableCents"] - 25_000,
        )
        status, body, _ = customer.request(
            "POST", f"/api/customer/wires/{cancelled['id']}/cancel"
        )
        self.assertEqual(status, 200, body)

        status, body, _ = customer.request(
            "POST", f"/api/customer/wires/{cancelled['id']}/cancel"
        )
        self.assertEqual(status, 400, body)

        data = self.overview(customer)
        statuses = {w["id"]: w["status"] for w in data["wires"]}
        self.assertEqual(statuses[declined["id"]], "declined")
        self.assertEqual(statuses[cancelled["id"]], "cancelled")
        final_account = self.find_account(data, "Everyday Checking")
        self.assertEqual(final_account["balanceCents"], start)
        self.assertEqual(final_account["availableCents"], checking["availableCents"])
        self.assertTrue(any(n["title"] == "Wire transfer not completed" for n in data["notifications"]))
        self.assertTrue(any(n["title"] == "Wire transfer cancelled" for n in data["notifications"]))
        self.assert_neutral_notifications(data)

        # A wire larger than the balance is refused up front.
        status, body, _ = customer.request(
            "POST", "/api/customer/wires",
            {"accountId": checking["id"], "recipientName": "Too Much",
             "bankName": "Second National", "routingNumber": "111000025",
             "accountNumber": "9911223344", "amountCents": start + 1},
        )
        self.assertEqual(status, 400, body)

        # A short routing number is refused.
        status, body, _ = customer.request(
            "POST", "/api/customer/wires",
            {"accountId": checking["id"], "recipientName": "Bad Routing",
             "bankName": "Second National", "routingNumber": "123",
             "accountNumber": "9911223344", "amountCents": 1_000},
        )
        self.assertEqual(status, 400, body)

    def test_card_request_is_approved_by_the_back_office(self):
        priya = Client(self.base)
        status, body, _ = priya.login("priya@futurebank.test", "Priya2468")
        self.assertEqual(status, 200, body)
        admin = self.admin()
        self.assertFalse(any(a["type"] == "card" for a in self.overview(priya)["accounts"]))

        status, body, _ = priya.request(
            "POST", "/api/customer/card-requests",
            {"cardBrand": "mastercard", "cardholderName": "Priya Shah"},
        )
        self.assertEqual(status, 201, body)
        request = body["cardRequest"]
        self.assertEqual(request["status"], "pending")

        status, body, _ = priya.request(
            "POST", "/api/customer/card-requests",
            {"cardBrand": "visa", "cardholderName": "Priya Shah"},
        )
        self.assertEqual(status, 409, body)

        overview = self.overview(priya)
        self.assertEqual(overview["cardRequest"]["status"], "pending")
        self.assertFalse(any(a["type"] == "card" for a in overview["accounts"]))

        status, body, _ = admin.request("GET", "/api/admin/card-requests")
        self.assertEqual(status, 200, body)
        queued = [r for r in body["cardRequests"] if r["id"] == request["id"]]
        self.assertEqual(len(queued), 1)
        self.assertEqual(queued[0]["ownerEmail"], "priya@futurebank.test")

        status, body, _ = admin.request(
            "POST", f"/api/admin/card-requests/{request['id']}",
            {"action": "approve", "creditLimitCents": 350_000},
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["cardRequest"]["status"], "approved")

        overview = self.overview(priya)
        cards = [a for a in overview["accounts"] if a["type"] == "card"]
        self.assertEqual(len(cards), 1)
        card = cards[0]
        self.assertEqual(card["cardBrand"], "mastercard")
        self.assertEqual(card["cardholderName"], "Priya Shah")
        self.assertEqual(card["creditLimitCents"], 350_000)
        self.assertEqual(card["balanceCents"], 0)
        self.assertEqual(card["status"], "active")
        self.assertRegex(card["last4"], r"^\d{4}$")
        self.assertRegex(card["accountNumber"], r"^\d{10}$")
        self.assertRegex(card["cardExpiry"], r"^(0[1-9]|1[0-2])/\d{2}$")
        self.assertEqual(overview["cardRequest"]["status"], "approved")
        self.assertTrue(any(n["title"] == "Your card is ready" for n in overview["notifications"]))

        status, body, _ = priya.request(
            "POST", "/api/customer/card-requests",
            {"cardBrand": "visa", "cardholderName": "Priya Shah"},
        )
        self.assertEqual(status, 400, body)
        self.assertIn("already have a card", body["error"].lower())

    def test_card_request_can_be_declined_or_withdrawn(self):
        status, body, _ = Client(self.base).request(
            "POST",
            "/api/auth/register",
            {"name": "Nina Okafor", "email": "nina@futurebank.test", "password": "Nina2468"},
        )
        self.assertEqual(status, 201, body)
        nina_id = body["user"]["id"]
        admin = self.admin()
        admin.request(
            "POST", "/api/admin/accounts",
            {"customerId": nina_id, "name": "Nina Checking", "type": "checking",
             "last4": "4400", "openingBalanceCents": 90_000},
        )
        nina = Client(self.base)
        nina.login("nina@futurebank.test", "Nina2468")

        status, body, _ = nina.request(
            "POST", "/api/customer/card-requests", {"cardBrand": "visa"}
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(body["cardRequest"]["cardholderName"], "Nina Okafor")
        declined_id = body["cardRequest"]["id"]

        status, body, _ = admin.request(
            "POST", f"/api/admin/card-requests/{declined_id}", {"action": "decline"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["cardRequest"]["status"], "declined")
        self.assertEqual(self.overview(nina)["cardRequest"]["status"], "declined")
        self.assertFalse(any(a["type"] == "card" for a in self.overview(nina)["accounts"]))

        status, body, _ = nina.request(
            "POST", "/api/customer/card-requests", {"cardBrand": "discover"}
        )
        self.assertEqual(status, 201, body)
        withdrawn_id = body["cardRequest"]["id"]
        status, body, _ = nina.request(
            "POST", f"/api/customer/card-requests/{withdrawn_id}/cancel"
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(self.overview(nina)["cardRequest"]["status"], "cancelled")

        # A card request needs an open account first.
        status, body, _ = Client(self.base).request(
            "POST",
            "/api/auth/register",
            {"name": "Unfunded Person", "email": "unfunded@futurebank.test", "password": "Unfunded2468"},
        )
        self.assertEqual(status, 201, body)
        unfunded = Client(self.base)
        unfunded.login("unfunded@futurebank.test", "Unfunded2468")
        status, body, _ = unfunded.request(
            "POST", "/api/customer/card-requests", {"cardBrand": "visa"}
        )
        self.assertEqual(status, 400, body)

    def test_temporary_password_blocks_wires_and_card_requests(self):
        admin = self.admin()
        status, body, _ = admin.request(
            "POST", "/api/admin/customers",
            {"name": "Temp Person", "email": "temp@futurebank.test"},
        )
        self.assertEqual(status, 201, body)
        temp_id = body["customer"]["id"]
        password = body["tempPassword"]
        status, body, _ = admin.request(
            "POST", "/api/admin/accounts",
            {"customerId": temp_id, "name": "Temp Checking", "type": "checking",
             "last4": "3311", "openingBalanceCents": 10_000},
        )
        self.assertEqual(status, 201, body)
        account_id = body["account"]["id"]

        temp = Client(self.base)
        status, body, _ = temp.login("temp@futurebank.test", password)
        self.assertEqual(status, 200, body)

        status, body, _ = temp.request(
            "POST", "/api/customer/wires",
            {"accountId": account_id, "recipientName": "Sam", "bankName": "Bank",
             "routingNumber": "021000021", "accountNumber": "12345678", "amountCents": 500},
        )
        self.assertEqual(status, 403, body)
        self.assertIn("temporary password", body["error"].lower())

        status, body, _ = temp.request(
            "POST", "/api/customer/card-requests", {"cardBrand": "visa"}
        )
        self.assertEqual(status, 403, body)

    def test_loan_request_approval_and_repayment(self):
        client = self.customer()
        before = self.overview(client)
        checking = self.find_account(before, "Everyday Checking")

        status, body, _ = client.request(
            "POST", "/api/customer/loans",
            {"accountId": checking["id"], "amountCents": 120_000, "termMonths": 12,
             "purpose": "Home repair"},
        )
        self.assertEqual(status, 201, body)
        loan = body["loan"]
        self.assertEqual(loan["status"], "pending")
        self.assertEqual(loan["monthlyPaymentCents"], 10_000)
        self.assertEqual(loan["balanceCents"], 120_000)

        # A second request waits behind the first one.
        status, body, _ = client.request(
            "POST", "/api/customer/loans",
            {"accountId": checking["id"], "amountCents": 50_000, "termMonths": 6,
             "purpose": "Car repair"},
        )
        self.assertEqual(status, 409, body)

        # No money moves until it is approved.
        self.assertEqual(
            self.find_account(self.overview(client), "Everyday Checking")["balanceCents"],
            checking["balanceCents"],
        )
        status, body, _ = client.request(
            "POST", f"/api/customer/loans/{loan['id']}/repay", {"pin": "5678"}
        )
        self.assertEqual(status, 400, body)

        admin = self.admin()
        status, body, _ = admin.request("GET", "/api/admin/loans")
        self.assertEqual(status, 200, body)
        self.assertTrue(any(item["id"] == loan["id"] for item in body["loans"]))

        status, body, _ = admin.request(
            "POST", f"/api/admin/loans/{loan['id']}", {"action": "approve"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["loan"]["status"], "approved")

        after = self.overview(client)
        self.assertEqual(
            self.find_account(after, "Everyday Checking")["balanceCents"],
            checking["balanceCents"] + 120_000,
        )
        self.assertTrue(any(t["description"] == "Loan proceeds" for t in after["transactions"]))

        status, body, _ = client.request(
            "POST", f"/api/customer/loans/{loan['id']}/repay", {"pin": "0000"}
        )
        self.assertEqual(status, 401, body)

        # A repayment places a hold and waits for processing before the loan balance changes.
        status, body, _ = client.request(
            "POST", f"/api/customer/loans/{loan['id']}/repay", {}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["amountCents"], 10_000)
        self.assertEqual(body["loan"]["status"], "approved")
        self.assertEqual(body["loan"]["balanceCents"], 120_000)
        held = self.overview(client)
        held_checking = self.find_account(held, "Everyday Checking")
        self.assertEqual(held_checking["balanceCents"], checking["balanceCents"] + 120_000)
        self.assertEqual(held_checking["heldCents"], 10_000)
        self.assertEqual(held_checking["availableCents"], checking["balanceCents"] + 110_000)

        first_repay = self.pending_money_request(admin, kind="loan_repay", amount_cents=10_000)
        self.assertEqual(first_repay["loanBalanceCents"], 120_000)
        self.decide_money_request(admin, first_repay["id"])
        after = self.overview(client)
        self.assertEqual(self.find_account(after, "Everyday Checking")["balanceCents"], checking["balanceCents"] + 110_000)
        self.assertEqual(next(item for item in after["loans"] if item["id"] == loan["id"])["balanceCents"], 110_000)
        self.assertTrue(any(n["title"] == "Loan payment received" for n in after["notifications"]))

        status, body, _ = client.request(
            "POST", f"/api/customer/loans/{loan['id']}/repay", {"amountCents": 110_000}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["loan"]["balanceCents"], 110_000)
        held = self.overview(client)
        self.assertEqual(self.find_account(held, "Everyday Checking")["balanceCents"], checking["balanceCents"] + 110_000)
        self.assertEqual(self.find_account(held, "Everyday Checking")["heldCents"], 110_000)
        second_repay = self.pending_money_request(admin, kind="loan_repay", amount_cents=110_000)
        self.decide_money_request(admin, second_repay["id"])
        after = self.overview(client)
        repaid = next(item for item in after["loans"] if item["id"] == loan["id"])
        self.assertEqual(repaid["status"], "repaid")
        self.assertEqual(repaid["balanceCents"], 0)
        self.assertEqual(
            self.find_account(after, "Everyday Checking")["balanceCents"],
            checking["balanceCents"],
        )
        self.assertTrue(any(n["title"] == "Loan repaid" for n in after["notifications"]))
        self.assert_neutral_notifications(after)

    def test_loan_request_can_be_cancelled_or_declined(self):
        client = self.customer()
        checking = self.find_account(self.overview(client), "Everyday Checking")
        status, body, _ = client.request(
            "POST", "/api/customer/loans",
            {"accountId": checking["id"], "amountCents": 60_000, "termMonths": 6,
             "purpose": "Tuition"},
        )
        self.assertEqual(status, 201, body)
        first = body["loan"]
        status, body, _ = client.request(
            "POST", f"/api/customer/loans/{first['id']}/cancel", {}
        )
        self.assertEqual(status, 200, body)

        status, body, _ = client.request(
            "POST", "/api/customer/loans",
            {"accountId": checking["id"], "amountCents": 80_000, "termMonths": 6,
             "purpose": "Equipment"},
        )
        self.assertEqual(status, 201, body)
        second = body["loan"]
        admin = self.admin()
        status, body, _ = admin.request(
            "POST", f"/api/admin/loans/{second['id']}", {"action": "decline"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["loan"]["status"], "declined")
        self.assertEqual(
            self.find_account(self.overview(client), "Everyday Checking")["balanceCents"],
            checking["balanceCents"],
        )

    def test_rewards_redemption_waits_and_refunds_on_decline(self):
        customer = self.customer()
        admin = self.admin()
        conn = fb.store.connect(self.db_path)
        with conn:
            conn.execute("UPDATE users SET reward_points = 1000 WHERE id = ?", (self.alex_id,))
        conn.close()

        data = self.overview(customer)
        account = self.find_account(data, "Everyday Checking")
        self.assertEqual(data["user"]["rewardPoints"], 1000)
        before = account["balanceCents"]
        available = account["availableCents"]

        status, body, _ = customer.request(
            "POST", "/api/customer/rewards/redeem",
            {"points": 500, "accountId": account["id"], "pin": "5678"},
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["amountCents"], 625)
        held = self.overview(customer)
        self.assertEqual(held["user"]["rewardPoints"], 500)
        held_account = self.find_account(held, "Everyday Checking")
        self.assertEqual(held_account["balanceCents"], before)
        # A pending reward credit is not part of the available balance yet.
        self.assertEqual(held_account["availableCents"], available)
        self.assertEqual(held["redemptions"], [])
        pending_txn = next(t for t in held["transactions"] if t["description"] == "Rewards cash back")
        self.assertEqual(pending_txn["status"], "pending")
        self.assertEqual(pending_txn["amountCents"], 625)

        request = self.pending_money_request(admin, kind="rewards", amount_cents=625)
        self.assertEqual(request["points"], 500)
        declined = self.decide_money_request(admin, request["id"], "decline")
        self.assertEqual(declined["status"], "declined")
        refunded = self.overview(customer)
        self.assertEqual(refunded["user"]["rewardPoints"], 1000)
        refunded_account = self.find_account(refunded, "Everyday Checking")
        self.assertEqual(refunded_account["balanceCents"], before)
        self.assertEqual(refunded_account["availableCents"], available)
        self.assertEqual(refunded["redemptions"], [])
        self.assertFalse(any(t["description"] == "Rewards cash back" for t in refunded["transactions"]))
        self.assertTrue(any(n["title"] == "Rewards request not completed" for n in refunded["notifications"]))
        self.assert_neutral_notifications(refunded)

        status, body, _ = customer.request(
            "POST", "/api/customer/rewards/redeem",
            {"points": 500, "accountId": account["id"], "pin": "5678"},
        )
        self.assertEqual(status, 200, body)
        request = self.pending_money_request(admin, kind="rewards", amount_cents=625)
        approved = self.decide_money_request(admin, request["id"])
        self.assertEqual(approved["status"], "completed")
        redeemed = self.overview(customer)
        self.assertEqual(redeemed["user"]["rewardPoints"], 500)
        redeemed_account = self.find_account(redeemed, "Everyday Checking")
        self.assertEqual(redeemed_account["balanceCents"], before + 625)
        self.assertEqual(redeemed_account["availableCents"], available + 625)
        self.assertEqual(redeemed_account["heldCents"], 0)
        self.assertEqual(len(redeemed["redemptions"]), 1)
        self.assertEqual(redeemed["redemptions"][0]["points"], 500)
        self.assertEqual(redeemed["redemptions"][0]["amountCents"], 625)
        txn = next(t for t in redeemed["transactions"] if t["description"] == "Rewards cash back")
        self.assertEqual(txn["status"], "completed")
        self.assertTrue(any(n["title"] == "Rewards redeemed" for n in redeemed["notifications"]))
        self.assert_neutral_notifications(redeemed)

    def test_money_request_validation_and_holds(self):
        customer = self.customer()
        admin = self.admin()
        data = self.overview(customer)
        checking = self.find_account(data, "Everyday Checking")
        savings = self.find_account(data, "Savings")
        available = checking["availableCents"]

        for method, path, payload in (
            ("GET", "/api/admin/money-requests", None),
            ("POST", "/api/admin/money-requests/1", {"action": "approve"}),
        ):
            status, body, _ = customer.request(method, path, payload)
            self.assertEqual(status, 403, f"{method} {path}: {body}")

        # Holds cannot exceed the available balance.
        status, body, _ = customer.request(
            "POST", "/api/customer/transfers",
            {"fromId": checking["id"], "toId": savings["id"], "amountCents": 500_000, "pin": "5678"},
        )
        self.assertEqual(status, 200, body)
        status, body, _ = customer.request(
            "POST", "/api/customer/transfers",
            {"fromId": checking["id"], "toId": savings["id"], "amountCents": 400_000, "pin": "5678"},
        )
        self.assertEqual(status, 400, body)
        self.assertIn("available balance", body["error"].lower())

        status, body, _ = admin.request("GET", "/api/admin/overview")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["stats"]["pendingMoneyRequests"], 1)

        request = self.pending_money_request(admin, kind="transfer", amount_cents=500_000)

        # Decision input is validated and only pending requests can be decided.
        status, body, _ = admin.request(
            "POST", f"/api/admin/money-requests/{request['id']}", {"action": "maybe"}
        )
        self.assertEqual(status, 400, body)
        status, body, _ = admin.request(
            "POST", "/api/admin/money-requests/999999", {"action": "approve"}
        )
        self.assertEqual(status, 404, body)

        # A frozen source account blocks approval and leaves the hold pending.
        status, body, _ = admin.request(
            "POST", f"/api/admin/accounts/{checking['id']}/status", {"status": "frozen"}
        )
        self.assertEqual(status, 200, body)
        status, body, _ = admin.request(
            "POST", f"/api/admin/money-requests/{request['id']}", {"action": "approve"}
        )
        self.assertEqual(status, 400, body)
        self.assertIn("not available", body["error"].lower())
        self.assertEqual(self.pending_money_request(admin, kind="transfer")["id"], request["id"])
        status, body, _ = admin.request(
            "POST", f"/api/admin/accounts/{checking['id']}/status", {"status": "active"}
        )
        self.assertEqual(status, 200, body)

        # A frozen destination account also blocks approval.
        status, body, _ = admin.request(
            "POST", f"/api/admin/accounts/{savings['id']}/status", {"status": "frozen"}
        )
        self.assertEqual(status, 200, body)
        status, body, _ = admin.request(
            "POST", f"/api/admin/money-requests/{request['id']}", {"action": "approve"}
        )
        self.assertEqual(status, 400, body)
        self.assertIn("destination", body["error"].lower())
        status, body, _ = admin.request(
            "POST", f"/api/admin/accounts/{savings['id']}/status", {"status": "active"}
        )
        self.assertEqual(status, 200, body)

        decided = self.decide_money_request(admin, request["id"])
        self.assertEqual(decided["status"], "completed")
        for action in ("approve", "decline"):
            status, body, _ = admin.request(
                "POST", f"/api/admin/money-requests/{request['id']}", {"action": action}
            )
            self.assertEqual(status, 400, body)

        after = self.overview(customer)
        available_after = available - 500_000
        self.assertEqual(self.find_account(after, "Everyday Checking")["availableCents"], available_after)
        self.assertEqual(self.find_account(after, "Everyday Checking")["heldCents"], 0)

        # Declining a hold releases the money for other requests.
        status, body, _ = customer.request(
            "POST", "/api/customer/transfers",
            {"fromId": checking["id"], "toId": savings["id"], "amountCents": 100_000, "pin": "5678"},
        )
        self.assertEqual(status, 200, body)
        small = self.pending_money_request(admin, kind="transfer", amount_cents=100_000)
        self.decide_money_request(admin, small["id"], "decline")
        released = self.overview(customer)
        self.assertEqual(self.find_account(released, "Everyday Checking")["availableCents"], available_after)
        self.assertTrue(any(n["title"] == "Transfer not completed" for n in released["notifications"]))

        status, body, _ = customer.request(
            "POST", "/api/customer/transfers",
            {"fromId": checking["id"], "toId": savings["id"], "amountCents": 300_000, "pin": "5678"},
        )
        self.assertEqual(status, 200, body)
        big = self.pending_money_request(admin, kind="transfer", amount_cents=300_000)
        self.decide_money_request(admin, big["id"], "decline")

        # A recipient suspended after submission blocks approval until reactivated.
        status, body, _ = customer.request(
            "POST", "/api/customer/send",
            {"accountId": checking["id"], "amountCents": 4_000, "email": "priya@futurebank.test"},
        )
        self.assertEqual(status, 200, body)
        send_request = self.pending_money_request(admin, kind="send", amount_cents=4_000)
        status, body, _ = admin.request(
            "PATCH", f"/api/admin/customers/{self.priya_id}", {"status": "suspended"}
        )
        self.assertEqual(status, 200, body)
        status, body, _ = admin.request(
            "POST", f"/api/admin/money-requests/{send_request['id']}", {"action": "approve"}
        )
        self.assertEqual(status, 400, body)
        self.assertIn("recipient", body["error"].lower())
        status, body, _ = admin.request(
            "PATCH", f"/api/admin/customers/{self.priya_id}", {"status": "active"}
        )
        self.assertEqual(status, 200, body)
        approved = self.decide_money_request(admin, send_request["id"])
        self.assertEqual(approved["status"], "completed")
        self.assert_neutral_notifications(self.overview(customer))

    def test_declined_requests_release_holds_with_neutral_copy(self):
        customer = self.customer()
        admin = self.admin()
        data = self.overview(customer)
        checking = self.find_account(data, "Everyday Checking")
        start = checking["balanceCents"]
        available = checking["availableCents"]

        # Payment decline.
        status, body, _ = customer.request(
            "POST", "/api/customer/payments",
            {"accountId": checking["id"], "amountCents": 2_500, "kind": "pay",
             "counterparty": "City Power & Light", "pin": "5678"},
        )
        self.assertEqual(status, 200, body)
        request = self.pending_money_request(admin, kind="payment", amount_cents=2_500)
        declined = self.decide_money_request(admin, request["id"], "decline")
        self.assertEqual(declined["status"], "declined")
        after = self.overview(customer)
        self.assertEqual(self.find_account(after, "Everyday Checking")["balanceCents"], start)
        self.assertEqual(self.find_account(after, "Everyday Checking")["availableCents"], available)
        note = next(n for n in after["notifications"] if n["title"] == "Payment not completed")
        self.assertIn("No money left your account.", note["body"])
        self.assertFalse(any(t["status"] == "pending" for t in after["transactions"]))

        # Send decline does not credit the recipient.
        priya_before = sum(
            a["balanceCents"]
            for a in admin.request("GET", "/api/admin/accounts?q=priya%40futurebank.test")[1]["accounts"]
        )
        status, body, _ = customer.request(
            "POST", "/api/customer/send",
            {"accountId": checking["id"], "amountCents": 4_000, "email": "priya@futurebank.test"},
        )
        self.assertEqual(status, 200, body)
        request = self.pending_money_request(admin, kind="send", amount_cents=4_000)
        self.decide_money_request(admin, request["id"], "decline")
        after = self.overview(customer)
        self.assertTrue(any(
            n["title"] == "Transfer not completed" and "Priya Shah" in n["body"]
            for n in after["notifications"]
        ))
        priya_after = sum(
            a["balanceCents"]
            for a in admin.request("GET", "/api/admin/accounts?q=priya%40futurebank.test")[1]["accounts"]
        )
        self.assertEqual(priya_after, priya_before)

        # External transfer decline.
        status, body, _ = customer.request(
            "POST", "/api/customer/external-accounts",
            {"bankName": "River Bank", "nickname": "Rainy day", "accountLast4": "7788"},
        )
        self.assertEqual(status, 201, body)
        external = body["externalAccount"]
        status, body, _ = customer.request(
            "POST", "/api/customer/external-transfer",
            {"accountId": checking["id"], "externalId": external["id"], "amountCents": 5_000},
        )
        self.assertEqual(status, 200, body)
        request = self.pending_money_request(admin, kind="external", amount_cents=5_000)
        self.decide_money_request(admin, request["id"], "decline")
        after = self.overview(customer)
        self.assertTrue(any(
            n["title"] == "Transfer not completed" and "River Bank" in n["body"]
            for n in after["notifications"]
        ))
        self.assertEqual(self.find_account(after, "Everyday Checking")["availableCents"], available)

        # Scheduled payment decline.
        status, body, _ = customer.request(
            "POST", "/api/customer/scheduled",
            {"accountId": checking["id"], "payeeName": "Late Fee Utility", "amountCents": 1_800,
             "nextDate": "2020-01-01T00:00:00Z", "cadence": "once"},
        )
        self.assertEqual(status, 201, body)
        data = self.overview(customer)
        self.assertEqual(
            self.find_account(data, "Everyday Checking")["availableCents"], available - 1_800
        )
        request = self.pending_money_request(admin, kind="scheduled", amount_cents=1_800)
        self.decide_money_request(admin, request["id"], "decline")
        after = self.overview(customer)
        self.assertEqual(self.find_account(after, "Everyday Checking")["balanceCents"], start)
        self.assertEqual(self.find_account(after, "Everyday Checking")["availableCents"], available)
        self.assertTrue(any(n["title"] == "Scheduled payment not completed" for n in after["notifications"]))

        # Loan repayment decline leaves the loan unchanged.
        status, body, _ = customer.request(
            "POST", "/api/customer/loans",
            {"accountId": checking["id"], "amountCents": 60_000, "termMonths": 6,
             "purpose": "Equipment"},
        )
        self.assertEqual(status, 201, body)
        loan = body["loan"]
        status, body, _ = admin.request(
            "POST", f"/api/admin/loans/{loan['id']}", {"action": "approve"}
        )
        self.assertEqual(status, 200, body)
        funded = start + 60_000
        status, body, _ = customer.request("POST", f"/api/customer/loans/{loan['id']}/repay", {})
        self.assertEqual(status, 200, body)
        request = self.pending_money_request(admin, kind="loan_repay", amount_cents=10_000)
        self.decide_money_request(admin, request["id"], "decline")
        after = self.overview(customer)
        loan_after = next(item for item in after["loans"] if item["id"] == loan["id"])
        self.assertEqual(loan_after["status"], "approved")
        self.assertEqual(loan_after["balanceCents"], 60_000)
        self.assertEqual(self.find_account(after, "Everyday Checking")["balanceCents"], funded)
        self.assertEqual(self.find_account(after, "Everyday Checking")["availableCents"], funded)
        self.assertTrue(any(n["title"] == "Loan payment not completed" for n in after["notifications"]))
        self.assert_neutral_notifications(after)

    def test_audit_log_records_admin_actions(self):
        admin = self.admin()
        admin.request("POST", "/api/admin/accounts/1/status", {"status": "frozen"})
        status, body, _ = admin.request("GET", "/api/admin/audit")
        self.assertEqual(status, 200)
        self.assertTrue(any(entry["action"] == "froze account" for entry in body["audit"]))

    def test_health_and_unknown_route(self):
        status, body, _ = self.client.request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        status, body, _ = self.client.request("GET", "/api/nope")
        self.assertEqual(status, 404)


if __name__ == "__main__":
    unittest.main()
